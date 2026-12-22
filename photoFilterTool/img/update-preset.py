# -*- coding: utf-8 -*-
"""
update-preset.py — 把预设图重新生成内嵌 base64。

处理两处：
  1) img/landscape.jpg  ->  WebContent/js/preset-image.js   (window.PRESET_IMAGE_DATA，单张兜底)
  2) img/preview/*.jpg   ->  WebContent/js/preview-images.js (window.PREVIEW_IMAGES，多张数组)

用法：
    python update-preset.py

说明：
    - 若安装了 Pillow：缩放到 MAX_W 宽、压缩为 JPEG（控制体积）；
      否则直接对原图 base64（不缩放）。
    - 如果 img/preview 目录为空，则 PREVIEW_IMAGES 回退为 [landscape 那张]。
    换图后运行一次本脚本（或双击 更新预设图.bat）即可。
"""
import base64
import glob
import io
import os
import re
import sys

# 图片处理参数：宽度上限与 JPEG 质量（数值越大越清晰、体积越大）
MAX_W = 1600
QUALITY = 90


def encode_data_url(path):
    """把图片转成 data:image/jpeg;base64,...，尽量用 Pillow 缩放压缩。"""
    data = None
    used_pillow = False
    try:
        from PIL import Image  # noqa: F401
        im = Image.open(path).convert('RGB')
        w, h = im.size
        if w > MAX_W:
            nw = MAX_W
            nh = max(1, round(h * MAX_W / w))
            im = im.resize((nw, nh), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, format='JPEG', quality=QUALITY, optimize=True)
        data = buf.getvalue()
        used_pillow = True
    except ImportError:
        pass
    except Exception as e:  # noqa: BLE001
        print('[提示] Pillow 处理失败(%s)，将直接 base64 原图' % e)

    if data is None:
        with open(path, 'rb') as f:
            data = f.read()

    return 'data:image/jpeg;base64,' + base64.b64encode(data).decode('ascii'), used_pillow


def natural_key(path):
    """按文件名中的数字做自然排序（1, 2, ..., 10, 11），无数字则按字母序。"""
    name = os.path.basename(path)
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r'(\d+)', name)]


def main():
    here = os.path.dirname(os.path.abspath(__file__))          # .../img
    jsdir = os.path.normpath(os.path.join(here, '..', 'WebContent', 'js'))
    os.makedirs(jsdir, exist_ok=True)

    # 1) 单张兜底 landscape.jpg
    landscape = os.path.join(here, 'landscape.jpg')
    landscape_url = None
    if os.path.exists(landscape):
        landscape_url, used = encode_data_url(landscape)
        with open(os.path.join(jsdir, 'preset-image.js'), 'w', encoding='utf-8') as f:
            f.write('// preset-image.js — 由 img/update-preset.py 自动生成\n')
            f.write("window.PRESET_IMAGE_DATA = '" + landscape_url + "';\n")
        print('[生成] preset-image.js  (Pillow: %s)' % used)

    # 2) 多张预览 img/preview/*
    preview_dir = os.path.join(here, 'preview')
    files = []
    if os.path.isdir(preview_dir):
        for ext in ('*.jpg', '*.jpeg', '*.png'):
            files.extend(glob.glob(os.path.join(preview_dir, ext)))
    files = sorted(set(files), key=natural_key)

    urls = []
    for p in files:
        u, used = encode_data_url(p)
        urls.append(u)
        print('[加入] %s (Pillow: %s)' % (os.path.basename(p), used))

    if not urls and landscape_url:
        urls = [landscape_url]

    with open(os.path.join(jsdir, 'preview-images.js'), 'w', encoding='utf-8') as f:
        f.write('// preview-images.js — 由 img/update-preset.py 自动生成\n')
        f.write('window.PREVIEW_IMAGES = [\n')
        for u in urls:
            f.write("  '" + u + "',\n")
        f.write('];\n')

    print('[完成] preview-images.js  共 %d 张预览图' % len(urls))


if __name__ == '__main__':
    main()
