#!/usr/bin/env python3
"""Adobe Stock の元画像から、import-textures.py に渡す素材を切り出すスクリプト（2026-12-02 の差し替えで使ったもの）。

元画像はライセンスの都合でリポジトリに入れない。手元に元画像（ファイル名に asset_id を含む JPEG）を置いたフォルダを渡すと、
切り出した素材（tape・fold・blob-a・blob-b・dots・star）を出力先のフォルダに書く。そのあと import-textures.py を動かす。

  python3 scripts/prep-adobe-stock.py <元画像のフォルダ> <出力先のフォルダ>
  python3 scripts/import-textures.py <出力先のフォルダ>

切り出す位置は、元画像を横 1200px（水彩の円だけ 1400px）に縮めたときの座標で書いてある。別の素材に替えるときは位置を書き直す。
"""
import glob
import os
import sys
import numpy as np
from PIL import Image, ImageFilter

Image.MAX_IMAGE_PIXELS = None


def open_asset(src, asset_id):
    hits = glob.glob(os.path.join(src, f'*{asset_id}*'))
    if not hits:
        print(f'  {asset_id} が見つからないので飛ばします')
        return None
    return Image.open(hits[0]).convert('RGB')


def sat(a):
    return a.max(2) - a.min(2)


def scaled(im, box, base=1200):
    s = im.width / base
    return im.crop(tuple(int(v * s) for v in box))


def tape(src, out):  # 2245966508：右列4本目（紫）。焼き込まれた市松模様は彩度で落とし、3.1:1 に整える
    im = open_asset(src, '2245966508')
    if im is None:
        return
    c = scaled(im, (630, 347, 905, 422))
    alpha = np.clip((sat(np.asarray(c, np.float32)) - 20) / 40, 0, 1)
    m = Image.fromarray((alpha * 255).astype(np.uint8), 'L')
    box = m.getbbox()
    rgba = c.crop(box).convert('RGBA')
    rgba.putalpha(m.crop(box))
    rgba.resize((rgba.width, round(rgba.width / 3.11)), Image.LANCZOS).save(os.path.join(out, 'tape.png'))


def fold(src, out):  # 2069828868：上段中央（黄色）の付箋の右下の角を正方形に。市松模様は白に
    im = open_asset(src, '2069828868')
    if im is None:
        return
    s = im.width / 1200
    a = np.asarray(im, np.float32)
    y = int(200 * s)
    xs = np.where(sat(a[y:y + 1])[0] > 60)[0]
    right = xs[(xs > 400 * s) & (xs < 800 * s)].max() + 1
    x = int(600 * s)
    ys = np.where(sat(a[:, x:x + 1])[:, 0] > 60)[0]
    bottom = ys[ys < 420 * s].max() + 1
    side = int(167 * s)
    c = np.asarray(im.crop((right - side, bottom - side, right, bottom)), np.float32)
    w = np.clip((40 - sat(c)) / 25, 0, 1)[..., None]
    Image.fromarray((c * (1 - w) + 255 * w).astype(np.uint8), 'RGB').save(os.path.join(out, 'fold.png'))


def dots(src, out):  # 2035413639：20番（筆の点）から3つを、右下がりに並べる
    im = open_asset(src, '2035413639')
    if im is None:
        return
    strip = np.asarray(scaled(im.convert('L'), (612, 515, 1115, 542)), np.float32)
    ink = strip < 160
    cols = np.where(ink.any(0))[0]
    groups = np.split(cols, np.where(np.diff(cols) > 8)[0] + 1)
    canvas = Image.new('L', (420, 420), 255)
    for g, (x, y, k) in zip(groups[1:4], [(40, 40, 1.15), (175, 165, 1.35), (310, 300, 1.0)]):
        x0, x1 = g[0] - 4, g[-1] + 5
        rows = np.where(ink[:, x0:x1].any(1))[0]
        d = Image.fromarray(strip[rows[0] - 4:rows[-1] + 5, x0:x1].astype(np.uint8), 'L')
        d = d.resize((int(d.width * k * 1.6), int(d.height * k * 1.6)), Image.LANCZOS)
        under = np.asarray(canvas.crop((x, y, x + d.width, y + d.height)))
        canvas.paste(Image.fromarray(np.minimum(under, np.asarray(d))), (x, y))
    canvas.save(os.path.join(out, 'dots.png'))


def star(src, out):  # 2218143763：1段目の左端の四芒星
    im = open_asset(src, '2218143763')
    if im is None:
        return
    scaled(im, (105, 80, 200, 172)).save(os.path.join(out, 'star.png'))


def blobs(src, out):  # 639106142：3段目の右端（大）と1段目の4番目（小）。細い点線・斜線の飾りは消す
    im = open_asset(src, '639106142')
    if im is None:
        return
    for box, name in (((1170, 435, 1360, 635), 'blob-a.png'), ((700, 30, 880, 220), 'blob-b.png')):
        c = np.asarray(scaled(im, box, 1400), np.float32)
        m = Image.fromarray(np.clip(255 - c.min(2), 0, 255).astype(np.uint8), 'L')  # 白からの離れ具合（淡い水彩でも拾える）
        med = np.asarray(m.filter(ImageFilter.MedianFilter(21)), np.float32)
        v = np.asarray(m, np.float32)
        v = np.where(np.abs(v - med) > 22, med, v)  # 周りと濃さが違う細い線を、周りの濃さで埋める
        v = np.asarray(Image.fromarray(v.astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.5)), np.float32)
        v = np.clip((v - 8) / (np.percentile(v, 99.5) - 8), 0, 1)
        rgba = np.zeros((*v.shape, 4), np.uint8)
        rgba[..., :3] = 255
        rgba[..., 3] = (v * 255).astype(np.uint8)
        Image.fromarray(rgba, 'RGBA').save(os.path.join(out, name))


if __name__ == '__main__':
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    os.makedirs(sys.argv[2], exist_ok=True)
    for f in (tape, fold, dots, star, blobs):
        f(sys.argv[1], sys.argv[2])
    print('切り出しました。次に python3 scripts/import-textures.py', sys.argv[2])
