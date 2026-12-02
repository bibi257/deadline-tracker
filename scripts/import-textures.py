#!/usr/bin/env python3
"""探してきた素材（PNG・JPG・WebP）を、期日帳で使う形の WebP に変換して assets/texture/ に置くスクリプト。

使い方（手順と各素材の条件は docs/ASSETS.md の「素材を差し替える」）：
  python3 -m pip install pillow numpy
  python3 scripts/import-textures.py <素材を入れたフォルダ>

フォルダの中のファイル名（拡張子は .png・.jpg・.jpeg・.webp のどれでもよい）で、何の素材かを決める：
  grain   紙の繊維（不透明でよい）        → paper-grain.webp
  tape    マスキングテープ               → tape-mask.webp
  fold    付箋の右下の折れ                → fold-kaki.webp・fold-dark.webp
          （透明な PNG なら折り返しの形、不透明な画像なら付箋の右下の角を正方形に切り抜いたもの）
  blob-a  背景の水彩の円（大）            → deco-blob-a.webp
  blob-b  背景の水彩の円（小。無ければ blob-a を使う） → deco-blob-b.webp
  dots    背景の筆の点                   → deco-dots.webp
  star    背景の ✦                      → deco-star.webp
無いものは今の画像のまま残す。色は捨てて形（透明度）だけを使う（色は CSS の変数が付ける）。
背景が透明な素材は透明度を、透明でない素材（白地に描いたもの）は暗さを、形として使う。
"""
import os
import sys
import numpy as np
from PIL import Image

OUT = os.path.join(os.path.dirname(__file__), '..', 'assets', 'texture')
EXTS = ('.png', '.jpg', '.jpeg', '.webp')
# 文字の読みやすさのため、紙の繊維の濃さの上限（make-textures.py と同じ。docs/ASSETS.md の計算の前提）
# test/unit/theme.test.js が GRAIN_DARK = 数・rgba[dark, :3] = (r, g, b) の書き方のまま読むので、書き方を変えるときはテストも直す（繊維の色の行も同じ）
GRAIN_DARK = 0.07
GRAIN_LIGHT = 0.035
# テーマの色（css/styles.css の --color-background-body・--color-sticky-fold と同じ値にする）
THEMES = {'kaki': ('#F3F0EA', '#EBD6B0'), 'dark': ('#191511', '#463C30')}


def find(src, key):
    for ext in EXTS:
        p = os.path.join(src, key + ext)
        if os.path.exists(p):
            return p
    return None


def shape(path, size):
    """素材から形（0〜1 の透明度）を取り出し、縦横比を保って size に収め、余白は透明にする"""
    im = Image.open(path)
    im.load()
    rgba = im.convert('RGBA')
    a = np.asarray(rgba, np.float32)
    if a[..., 3].min() < 250:  # 背景が透明 → 透明度をそのまま形にする
        m = a[..., 3] / 255
    else:  # 白地 → 暗いところほど濃い形
        lum = (a[..., 0] * 0.2126 + a[..., 1] * 0.7152 + a[..., 2] * 0.0722) / 255
        m = np.clip((1 - lum) / max(1e-6, 1 - lum.min()), 0, 1)
    mim = Image.fromarray((m * 255).astype(np.uint8), 'L')
    box = mim.getbbox() or (0, 0, *mim.size)
    mim = mim.crop(box)
    mim.thumbnail(size, Image.LANCZOS)
    canvas = Image.new('L', size, 0)
    canvas.paste(mim, ((size[0] - mim.width) // 2, (size[1] - mim.height) // 2))
    return np.asarray(canvas, np.float32) / 255


def save(arr, name, mode, lossless=False, q=85):
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode)
    path = os.path.join(OUT, name)
    im.save(path, 'WEBP', quality=q, method=6, lossless=lossless)
    kb = os.path.getsize(path) / 1024
    print(f'{name}: {im.size[0]}x{im.size[1]} {kb:.1f}KB' + ('  ← 40KB を超えています（テストが落ちます）' if kb >= 39 else ''))


def mask_file(m, name):
    rgba = np.zeros((*m.shape, 4), np.float32)
    rgba[..., :3] = 255
    rgba[..., 3] = m * 255
    save(rgba, name, 'RGBA')


def hexc(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32)


def fold_from_flap(p, F):
    """透明な PNG（折り返しの形だけ）：右下の三角を地の色、素材の形を折り返しの裏の色で塗る（素材の明暗は陰として残す）"""
    m = shape(p, (F, F))
    lum = np.asarray(Image.open(p).convert('L').resize((F, F), Image.LANCZOS), np.float32) / 255
    yy, xx = np.mgrid[0:F, 0:F]
    cut = xx + yy >= F - 1
    for theme, (body, flap) in THEMES.items():
        rgba = np.zeros((F, F, 4), np.float32)
        rgba[cut, :3] = hexc(body)
        rgba[cut, 3] = 255
        shade = 0.85 + 0.15 * lum
        rgba[~cut, :3] = (hexc(flap)[None, :] * shade[..., None])[~cut]
        rgba[~cut, 3] = (m * 255)[~cut]
        save(rgba, f'fold-{theme}.webp', 'RGBA', q=90)


def fold_from_corner(im, F):
    """不透明な画像（付箋の右下の角を正方形に切り抜いたもの。左上が付箋の面、めくれて欠けた外側は白）：
    面に近い色は透明（カードの色が出る）、白は地の色、それ以外（折り返し）は折り返しの裏の色で塗る"""
    a = np.asarray(im.convert('RGB').resize((F * 4, F * 4), Image.LANCZOS), np.float32)
    face = np.median(a[:F // 2, :F // 2].reshape(-1, 3), 0)
    white = np.array([255, 255, 255], np.float32)
    dist = lambda c: np.linalg.norm(a - c, axis=2)
    other = np.minimum(dist(face), dist(white)) > 30
    flap = np.median(a[other], 0) if other.any() else face * 0.9
    w = np.stack([np.exp(-(dist(c) / 18) ** 2) for c in (face, white, flap)], -1) + 1e-6
    w /= w.sum(-1, keepdims=True)
    for theme, (body, fl) in THEMES.items():
        cov = w[..., 1] + w[..., 2]
        col = (w[..., 1:2] * hexc(body) + w[..., 2:3] * hexc(fl)) / np.maximum(cov[..., None], 1e-6)
        rgba = np.concatenate([col, cov[..., None] * 255], -1)
        rgba = np.asarray(Image.fromarray(np.clip(rgba, 0, 255).astype(np.uint8), 'RGBA').resize((F, F), Image.LANCZOS), np.float32)
        save(rgba, f'fold-{theme}.webp', 'RGBA', q=90)


def main(src):
    done = []
    p = find(src, 'grain')
    if p:  # 紙の繊維：明るさのむらを、暗い繊維・明るい繊維の薄い透明度に置き換える
        g = Image.open(p).convert('L').resize((256, 256), Image.LANCZOS)
        v = np.asarray(g, np.float32)
        v = v - v.mean()
        v = v / (np.abs(v).max() + 1e-6)
        rgba = np.zeros((256, 256, 4), np.float32)
        dark = v < 0
        rgba[dark, :3] = (96, 72, 48)  # 繊維の色。この2行は test/unit/theme.test.js が読む
        rgba[~dark, :3] = (255, 248, 236)
        rgba[..., 3] = np.where(dark, -v * GRAIN_DARK, v * GRAIN_LIGHT) * 255
        save(rgba, 'paper-grain.webp', 'RGBA', lossless=True)
        print('  ※ 紙の繊維は、継ぎ目なく並べられる（シームレスな）素材でないと、128px ごとに継ぎ目が見えます')
        done.append('grain')
    p = find(src, 'tape')
    if p:
        mask_file(shape(p, (112, 36)), 'tape-mask.webp')
        done.append('tape')
    p = find(src, 'fold')
    if p:
        F = 48
        im = Image.open(p)
        im.load()
        if im.mode in ('RGBA', 'LA', 'PA') or 'transparency' in im.info:
            fold_from_flap(p, F)
        else:
            fold_from_corner(im, F)
        done.append('fold')
    pa = find(src, 'blob-a')
    if pa:
        mask_file(shape(pa, (252, 252)), 'deco-blob-a.webp')
        done.append('blob-a')
    pb = find(src, 'blob-b') or pa
    if pb:
        mask_file(shape(pb, (180, 180)), 'deco-blob-b.webp')
        done.append('blob-b')
    p = find(src, 'dots')
    if p:
        mask_file(shape(p, (64, 64)), 'deco-dots.webp')
        done.append('dots')
    p = find(src, 'star')
    if p:
        mask_file(shape(p, (96, 96)), 'deco-star.webp')
        done.append('star')
    if not done:
        sys.exit('素材が見つかりません。ファイル名（grain・tape・fold・blob-a・blob-b・dots・star）を確かめてください')
    print('差し替えた素材:', ', '.join(done))
    print('次に docs/ASSETS.md の出典の表を書き、npm test と npm run build を通してください')


if __name__ == '__main__':
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
