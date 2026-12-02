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
書き出したら、表示された「いちばん暗い点・いちばん明るい点」を docs/ASSETS.md の表に写す
（test/unit/theme.test.js がその値で、文字の色を変えたときの配色比を見張る）。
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
MIN_RATIO = 4.5  # WCAG AA
TEXT_COLORS = ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-danger', '--color-accent-ink']
LUMA = np.array([0.2126, 0.7152, 0.0722], np.float32)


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
    return c @ [0.2126, 0.7152, 0.0722]


def contrast(a, b):
    la, lb = sorted([srgb_lum(a), srgb_lum(b)], reverse=True)
    return (la + 0.05) / (lb + 0.05)


def theme_vars(theme):
    """css/styles.css のテーマのブロックから、色の変数を読む"""
    css = open(os.path.join(ROOT, 'css', 'styles.css'), encoding='utf-8').read()
    head = ':root, html[data-theme="kaki"]{' if theme == 'kaki' else 'html[data-theme="dark"]{'
    block = css[css.index(head):]
    block = block[:block.index('\n}')]
    return dict(re.findall(r'(--color-[a-z0-9-]+):(#[0-9A-Fa-f]{6})', block))


def worst_contrast(pixels, colors):
    """和紙のいちばん暗い点・いちばん明るい点の上で、ページの文字の配色比がいちばん低いもの"""
    lum = srgb_lum(pixels)
    dark, light = pixels[np.argmin(lum)], pixels[np.argmax(lum)]
    r, name = min((min(contrast(hexc(colors[n]), dark), contrast(hexc(colors[n]), light)), n) for n in TEXT_COLORS)
    return r, name, dark, light


def render(theme, dev):
    """1テーマ分の WebP を作り、書き出す前に確かめる。(WebP のバイト列, 通ったか) を返す"""
    colors = theme_vars(theme)
    body = colors['--color-background-body']
    out = np.clip(hexc(body) + dev * FIBER[theme], 0, 255)
    buf = io.BytesIO()
    Image.fromarray(np.round(out).astype(np.uint8), 'RGB').save(buf, 'WEBP', quality=QUALITY, method=6)
    data = buf.getvalue()
    back = np.asarray(Image.open(io.BytesIO(data)).convert('RGB'), np.float32)
    pixels = back.reshape(-1, 3)
    ok = True
    size_note = ''
    if len(data) >= LIMIT_BYTES:
        ok = False
        size_note = f'  ← 上限 {LIMIT_BYTES} バイトを超えています'
    print(f'washi-{theme}.webp: {back.shape[1]}x{back.shape[0]} {len(data)} バイト{size_note}')
    r, name, dark, light = worst_contrast(pixels, colors)
    print(f'  平均 {to_hex(np.round(pixels.mean(0)))}（地の色 {body}）・いちばん暗い点 {to_hex(dark)}・いちばん明るい点 {to_hex(light)}')
    edge_report(back, f'  washi-{theme}.webp')
    print(f'  文字の配色比（和紙のいちばん悪い点）：いちばん低いのは {name} の {r:.2f}')
    if r < MIN_RATIO:
        ok = False
    return data, ok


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


def main(src, check_dir=None):
    tile = make_tile(src)
    edge_report(tile, '加工後（薄くする前）')
    dev = soft_clip(tile - tile.reshape(-1, 3).mean(0))
    results, ok = {}, True
    for theme in FIBER:
        data, passed = render(theme, dev)
        results[theme] = data
        ok = ok and passed
    if check_dir:
        write_checks(check_dir, results, dev)
    if not ok:
        print(f'※ 基準（配色比 {MIN_RATIO} 以上・{LIMIT_BYTES} バイト未満）を満たさないテーマがあります。'
              'FIBER（繊維の濃さ）か CLIP を下げてください。assets/texture/ は書き換えていません')
        sys.exit(1)
    for theme, data in results.items():
        with open(os.path.join(OUT, f'washi-{theme}.webp'), 'wb') as f:
            f.write(data)
    print('assets/texture/ に書き出しました。いちばん暗い点・いちばん明るい点を docs/ASSETS.md の表に写してください')


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
