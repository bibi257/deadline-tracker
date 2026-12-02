#!/usr/bin/env python3
"""期日帳の画像素材（付箋の紙・テープ・折れ・背景の飾り）を作るスクリプト。

外部の素材は使わず、乱数（固定の種）から描く。出力は assets/texture/ の WebP。
ビルド（scripts/build.mjs）とは無関係で、素材を作り直すときだけ手で動かす：
  python3 -m pip install pillow numpy
  python3 scripts/make-textures.py
色は styles.css の変数と同じ値を使う（折れだけはテーマの色を焼き込むので2枚。ほかはマスクか灰色の模様で、色は CSS が付ける）。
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


# 3) 右下の折れ（テーマの色を焼き込む）。表示 18×18 の2倍
def fold(name, body, flap, edge):
    F = 48
    yy, xx = np.mgrid[0:F, 0:F]
    rgba = np.zeros((F, F, 4), np.float32)
    cut = xx + yy >= F - 1  # 右下の三角＝欠けた角（地の色）
    rgba[cut, :3] = body
    rgba[cut, 3] = 255
    # 左上の三角＝折り返した裏。対角線に向かって少し暗くなる（めくれた影）
    t = (xx + yy) / (F - 1)
    for c in range(3):
        rgba[~cut, c] = (flap[c] * (1 - 0.10 * t) + edge[c] * 0.10 * t)[~cut]
    rgba[~cut, 3] = 255
    # 折り返しの外側（左上の辺）は付箋の地に溶かす：左上に向かって透明に
    fade = np.clip((t - 0.0) / 0.35, 0, 1)
    rgba[~cut, 3] = (255 * fade)[~cut]
    # 折り目の線（対角線）にごく淡い影
    line = np.abs(xx + yy - (F - 1)) <= 1
    rgba[line & ~cut, :3] = rgba[line & ~cut, :3] * 0.92
    save(np.clip(rgba, 0, 255), name, 'RGBA', q=90)


hexc = lambda h: np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32)
fold('fold-kaki.webp', hexc('#F3F0EA'), hexc('#EBD6B0'), hexc('#B89A6A'))
fold('fold-dark.webp', hexc('#191511'), hexc('#463C30'), hexc('#0E0B08'))


# 4) 背景の飾り（水彩の円・点・手描きの ✦）。白＋透明度のマスク。色は CSS の --color-deco・--color-deco-2
def blob(name, R, seed):
    r = np.random.default_rng(seed)
    N = R * 2 + 16
    yy, xx = np.mgrid[0:N, 0:N] - N / 2
    ang = np.arctan2(yy, xx)
    rad = np.hypot(xx, yy)
    wob = R * (1 + 0.05 * np.sin(3 * ang + r.uniform(0, 6)) + 0.03 * np.sin(5 * ang + r.uniform(0, 6)) + 0.02 * np.sin(9 * ang + r.uniform(0, 6)))
    inside = np.clip((wob - rad) / 1.5, 0, 1)
    edge = np.exp(-((wob - rad) / (R * 0.08)) ** 2)  # 水彩のふち（にじみが溜まって少し濃い）
    noise = blur_wrap(r.normal(size=(N, N)), R * 0.12)
    noise = norm(noise)
    a = inside * (0.72 + 0.12 * noise) + edge * 0.25 * inside
    rgba = np.zeros((N, N, 4), np.uint8)
    rgba[..., :3] = 255
    rgba[..., 3] = np.clip(a * 255, 0, 255).astype(np.uint8)
    save(rgba, name, 'RGBA', q=80)


blob('deco-blob-a.webp', 118, 1)
blob('deco-blob-b.webp', 82, 2)

# 点の並び（ななめに3つ、筆の点）
D = 64
im = Image.new('L', (D, D), 0)
d = ImageDraw.Draw(im)
for i, (cx, cy) in enumerate([(12, 12), (32, 30), (52, 48)]):
    rr = 5.2 + rng.uniform(-0.6, 0.6)
    d.ellipse([cx - rr, cy - rr * 0.92, cx + rr, cy + rr * 0.92], fill=255)
im = im.filter(ImageFilter.GaussianBlur(0.7))
rgba = np.zeros((D, D, 4), np.uint8)
rgba[..., :3] = 255
rgba[..., 3] = np.asarray(im)
save(rgba, 'deco-dots.webp', 'RGBA', q=85)

# 手描きの ✦（四芒星。辺を内側に反らせ、筆のゆらぎを足す）
P = 96
pts = []
for k in range(4):
    a0 = k * np.pi / 2 - np.pi / 2
    tip = (P / 2 + np.cos(a0) * 44, P / 2 + np.sin(a0) * 44)
    pts.append(tip)
    a1 = a0 + np.pi / 4
    pts.append((P / 2 + np.cos(a1) * 9 + rng.uniform(-1, 1), P / 2 + np.sin(a1) * 9 + rng.uniform(-1, 1)))
big = Image.new('L', (P * 4, P * 4), 0)
ImageDraw.Draw(big).polygon([(x * 4, y * 4) for x, y in pts], fill=255)
star = big.resize((P, P), Image.LANCZOS).filter(ImageFilter.GaussianBlur(0.5))
sa = np.asarray(star, np.float32) * (0.9 + 0.1 * norm(blur_wrap(rng.normal(size=(P, P)), 3)))
rgba = np.zeros((P, P, 4), np.uint8)
rgba[..., :3] = 255
rgba[..., 3] = np.clip(sa, 0, 255).astype(np.uint8)
save(rgba, 'deco-star.webp', 'RGBA', q=85)
