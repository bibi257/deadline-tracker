#!/usr/bin/env python3
"""期日帳の画像素材（付箋の紙・テープ）を作るスクリプト。

外部の素材は使わず、乱数（固定の種）から描く。出力は assets/texture/ の WebP。
ビルド（scripts/build.mjs）とは無関係で、素材を作り直すときだけ手で動かす：
  python3 -m pip install pillow numpy
  python3 scripts/make-textures.py
色は styles.css の変数と同じ値を使う（マスクか灰色の模様で、色は CSS が付ける）。
"""
import os
import numpy as np
from PIL import Image, ImageFilter, ImageDraw

OUT = os.path.join(os.path.dirname(__file__), '..', 'assets', 'texture')
os.makedirs(OUT, exist_ok=True)
rng = np.random.default_rng(20261201)


def blur_wrap(a, r):
    """端がつながる（タイルにしても継ぎ目が出ない）ぼかし。FFT で周期的にたたみ込む"""
    h, w = a.shape
    fy = np.fft.fftfreq(h)[:, None]
    fx = np.fft.fftfreq(w)[None, :]
    g = np.exp(-2 * (np.pi ** 2) * (r ** 2) * (fx ** 2 + fy ** 2))
    return np.real(np.fft.ifft2(np.fft.fft2(a) * g))


def norm(a):
    a = a - a.mean()
    return a / (np.abs(a).max() + 1e-9)


# 繊維の最大の濃さ（透明度）。文字の読みやすさに効くので、上げるときは docs/ASSETS.md の計算をやり直す
# test/unit/theme.test.js が GRAIN_DARK = 数・rgba[dark, :3] = (r, g, b) の書き方のまま読むので、書き方を変えるときはテストも直す（繊維の色の行も同じ）
GRAIN_DARK = 0.07
GRAIN_LIGHT = 0.035


def save(arr, name, mode, q=82, lossless=False):
    im = Image.fromarray(arr.astype(np.uint8), mode)
    path = os.path.join(OUT, name)
    im.save(path, 'WEBP', quality=q, method=6, lossless=lossless)
    print(name, im.size, os.path.getsize(path), 'bytes')


# 1) 紙の繊維（暗い繊維と明るい繊維を、薄い透明度で描いた模様。地の色の上に普通に重ねるので、どのテーマでも使える）
S = 256
fine = norm(rng.normal(size=(S, S)))
cloud = norm(blur_wrap(rng.normal(size=(S, S)), 14))
fib = np.zeros((S, S))
for _ in range(320):  # 短い繊維（ほぼ横向きの細い線）
    x, y = rng.uniform(0, S, 2)
    ang = rng.normal(0, 0.5)
    ln = rng.uniform(6, 26)
    sign = rng.choice([-1, 1])
    for t in np.linspace(0, ln, int(ln * 2)):
        xi = int(x + np.cos(ang) * t) % S
        yi = int(y + np.sin(ang) * t) % S
        fib[yi, xi] += sign
fib = norm(blur_wrap(fib, 0.5))
v = norm(fine * 0.3 + cloud * 0.12 + fib * 0.7)
rgba = np.zeros((S, S, 4), np.float32)
dark = v < 0
rgba[dark, :3] = (96, 72, 48)       # 暗い繊維（明るい地で見える）。この2行は test/unit/theme.test.js が読む
rgba[~dark, :3] = (255, 248, 236)   # 明るい繊維（暗い地で見える）
rgba[..., 3] = np.where(dark, -v * GRAIN_DARK, v * GRAIN_LIGHT) * 255
save(np.clip(rgba, 0, 255), 'paper-grain.webp', 'RGBA', lossless=True)

# 2) マスキングテープ（形と透け具合のマスク。色は CSS の --color-tape）。表示 56×18 の2倍
TW, TH = 112, 36
alpha = np.full((TH, TW), 235.0)
alpha += norm(blur_wrap(rng.normal(size=(TH, TW)), 1.2)) * 14  # 和紙のむら
for x in range(TW):  # 縦の細い繊維のすじ
    if rng.random() < 0.18:
        alpha[:, x] -= rng.uniform(6, 16)
img = Image.fromarray(np.clip(alpha, 0, 255).astype(np.uint8), 'L')
shape = Image.new('L', (TW, TH), 0)
d = ImageDraw.Draw(shape)
# 両端は手でちぎったぎざぎざ
left = [(int(4 + rng.uniform(-3, 3)), y) for y in range(0, TH + 1, 3)]
right = [(int(TW - 5 + rng.uniform(-3, 3)), y) for y in range(TH, -1, -3)]
d.polygon(left + right, fill=255)
shape = shape.filter(ImageFilter.GaussianBlur(0.6))
tape = np.asarray(img, dtype=np.float32) * np.asarray(shape, dtype=np.float32) / 255
rgba = np.zeros((TH, TW, 4), np.uint8)
rgba[..., :3] = 255
rgba[..., 3] = np.clip(tape, 0, 255).astype(np.uint8)
save(rgba, 'tape-mask.webp', 'RGBA', q=85)


