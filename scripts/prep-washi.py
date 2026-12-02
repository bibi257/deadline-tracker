#!/usr/bin/env python3
"""和紙の写真から、ページの背景に敷く継ぎ目のないタイル（柿・墨の2枚）を作るスクリプト。

使い方（出典・ライセンスと、なぜこう加工するかは docs/ASSETS.md の「和紙の背景」）：
  python3 -m pip install pillow numpy
  python3 scripts/prep-washi.py <和紙の写真（BEIZ の和紙 00037 の JPEG）> [確認用の画像を書き出すフォルダ]

やること：
  1. 縮小し、写真のむら（大きな明暗の波）をならす。並べたときに同じ染みが目立って繰り返さないように
  2. 右端と左端、下端と上端が、隣の画素どうしのように繋がる形にする（継ぎ目のないタイル）。
     端の帯で、端の向こう側の画素と、なめらかに混ぜる。混ぜた帯で模様が薄くならないよう、ばらつきを補正する
  3. 明るく薄くする。紙の色（平均）はテーマの地の色（--color-background-body）にそろえ、
     繊維の濃淡だけを小さく残す（AMOUNT）。文字の配色比は docs/ASSETS.md と test/unit/theme.test.js で見張る
  4. 非可逆の WebP にして assets/texture/washi-kaki.webp・washi-dark.webp に置く（各 40KB 未満）
確認用のフォルダを渡すと、2×2 に並べた画像（継ぎ目の確認用）も書き出す。
"""
import os
import re
import sys
import numpy as np
from PIL import Image

OUT = os.path.join(os.path.dirname(__file__), '..', 'assets', 'texture')
# 縮小後の大きさ（元は 3072×2048）と、タイルの大きさ・端で混ぜる帯の幅（縮小後の画素）
SCALED = (1152, 768)
TILE = (1024, 640)
BAND = 128
FLATTEN_SIGMA = 48  # 写真のむらをならす強さ（これより大きい明暗の波を消す）
# テーマごとの地の色（css/styles.css の --color-background-body と同じ値）と、繊維の濃さ（元の写真の濃淡に掛ける割合）
THEMES = {
    'kaki': ('#F3F0EA', 0.16),
    'dark': ('#191511', 0.06),
}
QUALITY = {'kaki': 90, 'dark': 90}
CLIP = 2.2  # 濃淡の外れ値（黒い粒・濃い繊維の塊）を、標準偏差のこの倍までに抑える（文字の下で濃い点にならないように）


def hexc(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32)


def blur(a, sigma):
    """周期的な（端が反対の端に繋がる）ガウスぼかし。チャンネルごと"""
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


TEXT_COLORS = ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-danger', '--color-accent-ink']


def theme_vars(theme):
    """css/styles.css のテーマのブロックから、色の変数を読む"""
    css = open(os.path.join(os.path.dirname(__file__), '..', 'css', 'styles.css'), encoding='utf-8').read()
    head = ':root, html[data-theme="kaki"]{' if theme == 'kaki' else 'html[data-theme="dark"]{'
    block = css[css.index(head):]
    block = block[:block.index('\n}')]
    return dict(re.findall(r'(--color-[a-z0-9-]+):(#[0-9A-Fa-f]{6})', block))


def contrast(a, b):
    la, lb = sorted([srgb_lum(a), srgb_lum(b)], reverse=True)
    return (la + 0.05) / (lb + 0.05)


def main(src, check_dir=None):
    ok = True
    tile = make_tile(src)
    edge_report(tile, '加工後（薄くする前）')
    dev = tile - tile.reshape(-1, 3).mean(0)
    # 外れ値を抑える：明るさの偏りが CLIP×標準偏差を超える画素は、色の向きを保ったまま縮める（なめらかに頭打ち）
    ldev = dev @ np.array([0.2126, 0.7152, 0.0722], np.float32)
    lim = CLIP * ldev.std()
    scale = np.where(np.abs(ldev) > 1e-6, lim * np.tanh(ldev / lim) / np.where(np.abs(ldev) > 1e-6, ldev, 1), 1)
    dev = dev * scale[..., None]
    # 色の向きの外れ（黄色い皮の筋の青の欠け）も、チャンネルごとに同じ頭打ちにそろえる
    dev = lim * np.tanh(dev / lim)
    for theme, (body, amount) in THEMES.items():
        out = np.clip(hexc(body) + dev * amount, 0, 255)
        img = Image.fromarray(np.round(out).astype(np.uint8), 'RGB')
        path = os.path.join(OUT, f'washi-{theme}.webp')
        img.save(path, 'WEBP', quality=QUALITY[theme], method=6)
        kb = os.path.getsize(path) / 1024
        back = np.asarray(Image.open(path).convert('RGB'), np.float32)
        lum = srgb_lum(back.reshape(-1, 3))
        lo, hi = np.argmin(lum), np.argmax(lum)
        to_hex = lambda c: '#' + ''.join(f'{int(v):02X}' for v in c)
        mean = back.reshape(-1, 3).mean(0)
        print(f'washi-{theme}.webp: {img.size[0]}x{img.size[1]} {kb:.1f}KB' + ('  ← 40KB を超えています（テストが落ちます）' if kb >= 39 else ''))
        print(f'  平均 {to_hex(np.round(mean))}（地の色 {body}）・いちばん暗い点 {to_hex(back.reshape(-1, 3)[lo])}・いちばん明るい点 {to_hex(back.reshape(-1, 3)[hi])}')
        edge_report(back, f'  washi-{theme}.webp')
        # 文字の読みやすさ：和紙のいちばん暗い点・いちばん明るい点の上でも、ページの文字が 4.5 以上か
        v = theme_vars(theme)
        assert v['--color-background-body'].upper() == body.upper(), f'{theme}: 地の色が css/styles.css（{v["--color-background-body"]}）と違う'
        worst = []
        for name in TEXT_COLORS:
            fg = hexc(v[name])
            r = min(contrast(fg, back.reshape(-1, 3)[lo]), contrast(fg, back.reshape(-1, 3)[hi]))
            worst.append((r, name))
        r, name = min(worst)
        print(f'  文字の配色比（和紙のいちばん悪い点）：いちばん低いのは {name} の {r:.2f}')
        if r < 4.5:
            ok = False
        if check_dir:
            os.makedirs(check_dir, exist_ok=True)
            grid = Image.new('RGB', (img.size[0] * 2, img.size[1] * 2))
            dec = Image.open(path).convert('RGB')
            for x in (0, img.size[0]):
                for y in (0, img.size[1]):
                    grid.paste(dec, (x, y))
            grid.save(os.path.join(check_dir, f'washi-{theme}-2x2.png'))
    if not ok:
        print('※ 4.5 を下回るテーマがあります。AMOUNT か CLIP を下げてください')
        sys.exit(1)
    if check_dir:  # 濃さを上げて継ぎ目だけを見やすくした 2×2（実際の画像ではない）
        strong = np.clip(128 + dev * 1.0, 0, 255).astype(np.uint8)
        g = np.tile(strong, (2, 2, 1))
        Image.fromarray(g, 'RGB').save(os.path.join(check_dir, 'washi-strong-2x2.png'))


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    main(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
