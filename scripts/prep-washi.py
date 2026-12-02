#!/usr/bin/env python3
"""和紙の写真から、ページの背景に敷く継ぎ目のないタイル（柿・墨の2枚）を作るスクリプト。

使い方（出典・ライセンスと、なぜこう加工するかは docs/ASSETS.md の「和紙の背景」）：
  python3 -m pip install pillow numpy
  python3 scripts/prep-washi.py <和紙の写真（BEIZ の和紙 00037 の JPEG）> [確認用の画像を書き出すフォルダ]

やること：
  1. 縮小し、写真のむら（大きな明暗の波）をならす。並べたときに同じ染みが目立って繰り返さないように
  2. 右端と左端、下端と上端が、隣の画素どうしのように繋がる形にする（継ぎ目のないタイル）。
     端の帯で、端の向こう側の画素と、なめらかに混ぜる。混ぜた帯で模様が薄くならないよう、ばらつきを補正する
  3. 明るく薄くする。紙の色（平均）はテーマの地の色（css/styles.css の --color-background-body を読む）にそろえ、
     繊維の濃淡だけを小さく残す（FIBER）
  4. 非可逆の WebP にする（各 LIMIT_BYTES 未満）
  5. 和紙のいちばん暗い点・いちばん明るい点の上で、ページの文字が 4.5 以上かを確かめる。
     両テーマとも通ったときだけ assets/texture/washi-kaki.webp・washi-dark.webp を書き換える（通らなければ何も書かない）
確認用のフォルダを渡すと、2×2 に並べた画像（継ぎ目の確認用）も書き出す。
書き出すと、docs/ASSETS.md の「和紙の背景」の表（地・いちばん暗い点・いちばん明るい点・いちばん低い配色比）も書き換える
（test/unit/theme.test.js がその表を読んで、文字の色を変えたときの配色比を見張る）。
"""
import io
import os
import re
import sys
import numpy as np
from PIL import Image

ROOT = os.path.join(os.path.dirname(__file__), '..')
OUT = os.path.join(ROOT, 'assets', 'texture')
# 縮小後の大きさ（元は 3072×2048）と、タイルの大きさ・端で混ぜる帯の幅（縮小後の画素）
SCALED = (1152, 768)
TILE = (1024, 640)
BAND = 128
FLATTEN_SIGMA = 48  # 写真のむらをならす強さ（これより大きい明暗の波を消す）
# テーマごとの繊維の濃さ（元の写真の濃淡に掛ける割合）。地の色は css から読む
FIBER = {
    'kaki': 0.16,
    'dark': 0.06,
}
QUALITY = 90  # WebP の品質。これより下げると繊維がならされて消える
LIMIT_BYTES = 40000  # 1枚の大きさの上限（test/unit/theme.test.js と同じ。バイト）
CLIP = 2.2  # 濃淡の外れ値（黒い粒・濃い繊維の塊）を、標準偏差のこの倍までに抑える（文字の下で濃い点にならないように）
# 和紙の上で見張る文字の色と基準（test/unit/theme.test.js の「和紙のいちばん暗い点・いちばん明るい点の上でも」のテストと同じ）
MIN_RATIO = 4.5  # WCAG AA
TEXT_COLORS = {
    '--color-text-primary': '本文',
    '--color-text-secondary': '副次の文字',
    '--color-text-tertiary': '3番目の文字',
    '--color-danger': '赤',
    '--color-accent-ink': '今日の印',
}
# docs/ASSETS.md の「和紙の背景」の表の行の名前。行の形（名前・地・いちばん暗い点・いちばん明るい点・配色比の列の順）は
# render() が作り、test/unit/theme.test.js の「和紙のいちばん暗い点・いちばん明るい点の上でも」のテストが読む（変えるときは両方を直す）
THEME_LABEL = {'kaki': '柿', 'dark': '墨'}
DOC_SECTION = '## 和紙の背景'
DOC = os.path.join(ROOT, 'docs', 'ASSETS.md')
LUMA = np.array([0.2126, 0.7152, 0.0722], np.float32)  # 濃淡の処理（soft_clip）用
LUMA_EXACT = np.array([0.2126, 0.7152, 0.0722], np.float64)  # 配色比の計算用（test/unit/theme.test.js と同じ係数）


def hexc(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32)


def to_hex(c):
    return '#' + ''.join(f'{int(v):02X}' for v in c)


def blur(a, sigma):
    """周期的な（端が反対の端に繋がる）ガウスぼかし。チャンネルごと（make-textures.py の blur_wrap と同じ考え方）"""
    h, w = a.shape[:2]
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.fftfreq(w)[None, :]
    g = np.exp(-2 * (np.pi * sigma) ** 2 * (fx ** 2 + fy ** 2))
    return np.stack([np.real(np.fft.ifft2(np.fft.fft2(a[..., c]) * g)) for c in range(a.shape[2])], -1)


def flatten(a, sigma):
    """大きな明暗の波を消す（端は鏡写しで延ばしてからぼかす）"""
    p = int(sigma * 3)
    ext = np.pad(a, ((p, p), (p, p), (0, 0)), mode='reflect')
    low = blur(ext, sigma)[p:-p, p:-p]
    return a - low + a.reshape(-1, 3).mean(0)


def seamless_axis(a, size, band, axis):
    """axis 方向に size の長さの継ぎ目のないタイルにする。a はその方向に size + band 以上あること。
    0〜band の帯は、元の 0〜band（重み w）と size〜size+band（重み 1-w）を混ぜる。
    こうすると、タイルの最後（size-1）の次＝タイルの先頭は、ほぼ元の size の画素になり、元の写真どおりに繋がる"""
    a = np.moveaxis(a, axis, 0)
    out = a[:size].copy()
    mean = a.reshape(-1, a.shape[-1]).mean(0)
    t = (np.arange(band, dtype=np.float32) + 0.5) / band
    w = 0.5 - 0.5 * np.cos(np.pi * t)  # 0→1 のなめらかな重み
    w = w.reshape((band,) + (1,) * (a.ndim - 1))
    head = a[:band] - mean
    tail = a[size:size + band] - mean
    mixed = head * w + tail * (1 - w)
    mixed /= np.sqrt(w ** 2 + (1 - w) ** 2)  # 混ぜると濃淡が薄まる分を戻す（模様が無関係とみなした補正）
    out[:band] = mixed + mean
    return np.moveaxis(out, 0, axis)


def make_tile(src):
    im = Image.open(src).convert('RGB').resize(SCALED, Image.LANCZOS)
    a = np.asarray(im, np.float32)
    a = flatten(a, FLATTEN_SIGMA)
    a = seamless_axis(a, TILE[0], BAND, axis=1)
    a = a[:TILE[1] + BAND]
    a = seamless_axis(a, TILE[1], BAND, axis=0)
    return a


def soft_clip(dev):
    """濃淡の外れ値を、CLIP×標準偏差でなめらかに頭打ちにする。
    まず明るさの偏りで、色の向きを保ったまま縮め、次に色の向きの外れ（黄色い皮の筋の青の欠け）もチャンネルごとにそろえる"""
    ldev = dev @ LUMA
    lim = CLIP * ldev.std()
    big = np.abs(ldev) > 1e-6
    scale = np.ones_like(ldev)
    scale[big] = lim * np.tanh(ldev[big] / lim) / ldev[big]
    dev = dev * scale[..., None]
    return lim * np.tanh(dev / lim)


def edge_report(t, name):
    """継ぎ目の段差：端どうし（右端→左端、下端→上端）の差と、ふつうの隣の画素どうしの差を比べる"""
    lr = np.abs(t[:, 0] - t[:, -1]).mean()
    tb = np.abs(t[0] - t[-1]).mean()
    adj_x = np.abs(t[:, 1:] - t[:, :-1]).mean()
    adj_y = np.abs(t[1:] - t[:-1]).mean()
    print(f'{name}: 端の差 左右 {lr:.2f}・上下 {tb:.2f} ／ 隣どうしの差 横 {adj_x:.2f}・縦 {adj_y:.2f}')


def srgb_lum(c):
    c = np.asarray(c, np.float64) / 255
    c = np.where(c <= 0.03928, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    return c @ LUMA_EXACT


def contrast(a, b):
    la, lb = sorted([srgb_lum(a), srgb_lum(b)], reverse=True)
    return (la + 0.05) / (lb + 0.05)


def theme_vars(theme):
    """css/styles.css のテーマのブロックから、変数を読む。
    test/unit/theme.test.js の THEME_BLOCKS と同じ読み方（先に css 全体からコメントを除き、ブロックを探して、`名前:値;` を値全体で読む）。
    同じ名前が2回あるときは、テストのように後のものを採らず、止める"""
    css = re.sub(r'/\*.*?\*/', '', open(os.path.join(ROOT, 'css', 'styles.css'), encoding='utf-8').read(), flags=re.S)
    head = ':root, html[data-theme="kaki"]{' if theme == 'kaki' else 'html[data-theme="dark"]{'
    if css.count(head) != 1:
        sys.exit(f'{theme}: css/styles.css にテーマのブロック {head} が1つだけ見つかりません')
    block = css[css.index(head):]
    block = block[:block.index('\n}')]
    found = {}
    for name, value in re.findall(r'(--[a-z0-9-]+):([^;]+);', block):
        if name in found:
            sys.exit(f'{theme}: css/styles.css のテーマのブロックに {name} が2回あります')
        found[name] = value.strip()
    for name in ['--color-background-body', *TEXT_COLORS]:
        if not re.fullmatch(r'#[0-9A-Fa-f]{6}', found.get(name, '')):
            sys.exit(f'{theme}: {name} が #RRGGBB の形で見つかりません（{found.get(name)}）')
    return found


def worst_contrast(pixels, colors):
    """和紙のいちばん暗い点・いちばん明るい点の上で、ページの文字の配色比がいちばん低いもの"""
    lum = srgb_lum(pixels)
    dark, light = pixels[np.argmin(lum)], pixels[np.argmax(lum)]
    r, name = min((min(contrast(hexc(colors[n]), dark), contrast(hexc(colors[n]), light)), n) for n in TEXT_COLORS)
    return r, name, dark, light


def render(theme, dev):
    """1テーマ分の WebP を作り、書き出す前に確かめる。(WebP のバイト列, 表の行, 落ちた基準の一覧) を返す"""
    colors = theme_vars(theme)
    body = colors['--color-background-body']
    out = np.clip(hexc(body) + dev * FIBER[theme], 0, 255)
    buf = io.BytesIO()
    Image.fromarray(np.round(out).astype(np.uint8), 'RGB').save(buf, 'WEBP', quality=QUALITY, method=6)
    data = buf.getvalue()
    back = np.asarray(Image.open(io.BytesIO(data)).convert('RGB'), np.float32)
    pixels = back.reshape(-1, 3)
    failed = []
    size_note = ''
    if len(data) >= LIMIT_BYTES:
        failed.append('size')
        size_note = f'  ← 上限 {LIMIT_BYTES} バイトを超えています'
    print(f'washi-{theme}.webp: {back.shape[1]}x{back.shape[0]} {len(data)} バイト{size_note}')
    r, name, dark, light = worst_contrast(pixels, colors)
    print(f'  平均 {to_hex(np.round(pixels.mean(0)))}（地の色 {body}）・いちばん暗い点 {to_hex(dark)}・いちばん明るい点 {to_hex(light)}')
    edge_report(back, f'  washi-{theme}.webp')
    ratio_note = ''
    if r < MIN_RATIO:
        failed.append('contrast')
        ratio_note = f'  ← {MIN_RATIO} を下回っています'
    print(f'  文字の配色比（和紙のいちばん悪い点）：いちばん低いのは {name} の {r:.2f}{ratio_note}')
    # 配色比の列は書き出したときの記録（文字の色を変えると古くなるので、色の値は書かない）
    row = f'| {THEME_LABEL[theme]} | `{body.upper()}` | `{to_hex(dark)}` | `{to_hex(light)}` | {r:.2f}（{TEXT_COLORS[name]}） |'
    return data, row, failed


def write_checks(check_dir, results, dev):
    os.makedirs(check_dir, exist_ok=True)
    for theme, data in results.items():
        dec = Image.open(io.BytesIO(data)).convert('RGB')
        grid = Image.new('RGB', (dec.size[0] * 2, dec.size[1] * 2))
        for x in (0, dec.size[0]):
            for y in (0, dec.size[1]):
                grid.paste(dec, (x, y))
        grid.save(os.path.join(check_dir, f'washi-{theme}-2x2.png'))
    # 濃さを上げて継ぎ目だけを見やすくした 2×2（実際の画像ではない）
    strong = np.clip(128 + dev, 0, 255).astype(np.uint8)
    Image.fromarray(np.tile(strong, (2, 2, 1)), 'RGB').save(os.path.join(check_dir, 'washi-strong-2x2.png'))


def doc_section(doc):
    """docs/ASSETS.md の「和紙の背景」の節の（始め, 終わり）を返す。見出しは行全体が「## 和紙の背景」の行だけを数え、
    終わりは、その次の行頭の「## 」の見出し（コードの囲み ``` の中は除く）。節が1つでなければ ValueError"""
    lines = doc.splitlines(keepends=True)
    starts, pos, fenced, heads = [], 0, False, []
    for line in lines:
        text = line.rstrip('\r\n')
        if text.startswith('```'):
            fenced = not fenced
        elif not fenced and text.startswith('## '):
            heads.append(pos)
            if text == DOC_SECTION:
                starts.append(pos)
        pos += len(line)
    if len(starts) != 1:
        raise ValueError(f'docs/ASSETS.md に「{DOC_SECTION}」の見出しの行が1つだけ見つかりません')
    start = starts[0]
    end = next((h for h in heads if h > start), len(doc))
    return start, end


def updated_doc(rows):
    """docs/ASSETS.md の「和紙の背景」の節の表で、テーマごとの行を書き換えた全文を返す（ファイルには書かない）。
    行は「| 柿 | `#RRGGBB` |」で始まるものを、節の中だけで探す（同じファイルの紙の繊維の表に当たらないように）。
    節か行が見つからなければ ValueError。main() は、画像も表も書く前にこれを呼ぶ"""
    doc = open(DOC, encoding='utf-8').read()
    start, end = doc_section(doc)
    section = doc[start:end]
    for theme, row in rows.items():
        pattern = re.compile(r'^\| ' + THEME_LABEL[theme] + r' \| `#[0-9A-Fa-f]{6}` \|.*$', re.M)
        if len(pattern.findall(section)) != 1:
            raise ValueError(f'docs/ASSETS.md の「{DOC_SECTION}」の表に、「| {THEME_LABEL[theme]} | `#RRGGBB` |」で始まる行が1つだけ見つかりません。'
                             f'行の始めが崩れていたら、その形に戻してください（行の残りはこのスクリプトが書く）')
        section = pattern.sub(lambda _: row, section)
    return doc[:start] + section + doc[end:]


def main(src, check_dir=None):
    tile = make_tile(src)
    edge_report(tile, '加工後（薄くする前）')
    dev = soft_clip(tile - tile.reshape(-1, 3).mean(0))
    results, rows, failed = {}, {}, set()
    for theme in FIBER:
        results[theme], rows[theme], theme_failed = render(theme, dev)
        failed.update(theme_failed)
    if check_dir:
        write_checks(check_dir, results, dev)
    if failed:
        print('※ 基準を満たさないテーマがあります。assets/texture/ と docs/ASSETS.md は書き換えていません')
        if 'contrast' in failed:
            print(f'  配色比が {MIN_RATIO} 未満：FIBER（繊維の濃さ）か CLIP を下げる')
        if 'size' in failed:
            print(f'  {LIMIT_BYTES} バイト以上：FIBER を下げる（繊維が薄いほど小さくなる。QUALITY は下げると繊維が消える）')
        sys.exit(1)
    try:
        doc = updated_doc(rows)  # 画像も表も、ここより前には書かない
    except ValueError as e:
        sys.exit(f'{e}\nassets/texture/ と docs/ASSETS.md は書き換えていません')
    for theme, data in results.items():
        with open(os.path.join(OUT, f'washi-{theme}.webp'), 'wb') as f:
            f.write(data)
    with open(DOC, 'w', encoding='utf-8') as f:
        f.write(doc)
    print('assets/texture/ と docs/ASSETS.md の表を書き換えました')


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
