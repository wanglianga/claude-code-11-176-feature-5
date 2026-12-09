#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
feature-5 扫描件样本生成器（可复现）。

产出（默认写入 samples/，可用环境变量 SAMPLES_OUT 改目录）：

  batch1/pack-a/阀位扫描件.tif          有效原件 A：16000×11000 分块 TIFF，
                                        无方向旋转（Orientation=1），页角阀号 V-7001，
                                        未压缩 RGB 全 512 分块，文件 ≈ 516 MiB（≥150 MiB）。
  batch1/pack-b/阀位扫描件.tif          有效原件 B：与 A 同名，页角阀号 V-7002，
                                        图纸按 Orientation=6（显示时顺时针 90°）标签旋转；
                                        存储像素为“正向竖图逆时针 90°”，应用方向标签后还原。
  batch1/pack-c/阀位扫描件-后部截断.tif 坏文件：IFD/开头分块完好（可从开头出预览），
                                        但文件尾部被截断，后部 TileOffsets/ByteCounts 指向 EOF 之外，
                                        完整性校验必须判为不可采用。
  batch2/old/旧版总图-2019.tif          第二批：一份更早的旧图（12000×8000，做旧色调，
                                        页角阀号 V-6001，带 2019 旧版水印）。
  sample-manifest.json                  演练预言机：批次/路径/阀号/方向/完整性/采用目标。

容器格式由本脚本直接写最小可用的经典 TIFF（小端、未压缩、RGB、512×512 平铺），
不依赖 libtiff；画面用 Pillow 绘制，固定随机种子，重复执行内容字节一致。
"""
from __future__ import annotations

import json
import os
import random
import struct
import time
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

TILE = 512
VALID_W, VALID_H = 16000, 11000
MIN_VALID_BYTES = 150 * 1024 * 1024  # 题目要求每份有效原文件至少 150 MiB
TRUNCATE_CUT_BYTES = 220 * 1024 * 1024  # 截断件保留前 220 MiB（约 43% 分块）

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(os.environ.get("SAMPLES_OUT", str(ROOT / "samples")))

FONT_BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
FONT_REG = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
FONT_CJK = "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"


def font(size: int, bold: bool = False, cjk: bool = False) -> ImageFont.FreeTypeFont:
    path = FONT_CJK if cjk else (FONT_BOLD if bold else FONT_REG)
    return ImageFont.truetype(path, size)


# ---------------------------------------------------------------- 画面绘制
def draw_scan_sheet(
    w: int,
    h: int,
    *,
    seed: int,
    tint: tuple[int, int, int],
    corner_code: str,
    corner_note: str,
    title: str,
    legacy: bool = False,
) -> Image.Image:
    """绘制一张扫描图纸（规范正向：页角标牌在显示左上角）。"""
    rng = random.Random(seed)
    img = Image.new("RGB", (w, h), tint)
    d = ImageDraw.Draw(img)

    # 细网格（512）
    grid = tuple(max(0, c - 16) for c in tint)
    for x in range(0, w, 512):
        d.line([(x, 0), (x, h)], fill=grid, width=2)
    for y in range(0, h, 512):
        d.line([(0, y), (w, y)], fill=grid, width=2)

    # 街区地块
    for _ in range(70 if w >= 16000 else 40):
        x0 = rng.randint(0, w - 1200)
        y0 = rng.randint(0, h - 1000)
        x1 = x0 + rng.randint(450, 1500)
        y1 = y0 + rng.randint(380, 1200)
        shade = tuple(max(0, min(255, c + rng.randint(-12, 10))) for c in tint)
        d.rectangle([x0, y0, x1, y1], fill=shade, outline=(178, 184, 178), width=3)

    # 道路
    for _ in range(12):
        pts = [(rng.randint(0, w), rng.randint(0, h))]
        for _ in range(rng.randint(2, 4)):
            pts.append((rng.randint(0, w), rng.randint(0, h)))
        d.line(pts, fill=(214, 210, 200) if not legacy else (196, 182, 152),
               width=42, joint="curve")
        d.line(pts, fill=(228, 225, 217) if not legacy else (214, 202, 172),
               width=30, joint="curve")

    # 管线 + 若干阀（装饰性，位置固定由种子决定）
    pipe_color = (46, 78, 128) if not legacy else (96, 70, 44)
    valve_color = (176, 52, 52) if not legacy else (120, 60, 40)
    nodes = [(rng.randint(900, w - 900), rng.randint(1400, h - 700)) for _ in range(14)]
    for i in range(len(nodes) - 1):
        p1, p2 = nodes[i], nodes[i + 1]
        mx, my = (p1[0] + p2[0]) // 2 + rng.randint(-200, 200), \
                 (p1[1] + p2[1]) // 2 + rng.randint(-200, 200)
        d.line([p1, (mx, my), p2], fill=(150, 164, 182), width=26, joint="curve")
        d.line([p1, (mx, my), p2], fill=pipe_color, width=15, joint="curve")
    for x, y in nodes[::3]:
        s = 56
        d.polygon([(x - s, y - s), (x, y), (x - s, y + s)], fill=valve_color,
                  outline=(80, 24, 24))
        d.polygon([(x + s, y - s), (x, y), (x + s, y + s)], fill=valve_color,
                  outline=(80, 24, 24))
        d.ellipse([x - 20, y - s - 60, x + 20, y - s - 20], fill=(90, 96, 110))

    # 少量扫描噪点（确定性，稀疏）
    for _ in range(26000):
        x = rng.randint(0, w - 1)
        y = rng.randint(0, h - 1)
        v = rng.randint(0, 40)
        d.point((x, y), fill=(tint[0] - v, tint[1] - v, tint[2] - v))

    # 图框
    frame = (70, 78, 72) if not legacy else (96, 74, 48)
    d.rectangle([24, 24, w - 24, h - 24], outline=frame, width=10)

    # 指北针（右上角）
    nx, ny = w - 300, 260
    f_n = font(170, bold=True)
    d.text((nx - 60, ny - 120), "N", font=f_n, fill=frame)
    d.line([(nx, ny + 260), (nx, ny + 60)], fill=frame, width=14)
    d.polygon([(nx, ny + 10), (nx - 42, ny + 90), (nx + 42, ny + 90)],
              fill=(176, 60, 60))

    # ---------------------------------------------------------- 页角阀号标牌
    # 这是档案员辨方向、读阀号、决定采用哪份原件的关键证据，必须足够大。
    plate_x0, plate_y0 = 220, 200
    plate_x1, plate_y1 = 3060, 1280
    d.rounded_rectangle(
        [plate_x0, plate_y0, plate_x1, plate_y1], radius=28,
        fill=(255, 255, 255), outline=(176, 52, 52), width=14,
    )
    f_corner_label = font(104, cjk=True)
    d.text((plate_x0 + 70, plate_y0 + 44), "页角阀号 · CORNER VALVE TAG",
           font=f_corner_label, fill=(90, 20, 20))
    f_code = font(430, bold=True)
    code_bbox = d.textbbox((0, 0), corner_code, font=f_code)
    code_w = code_bbox[2] - code_bbox[0]
    code_x = plate_x0 + 70
    code_y = plate_y0 + 250
    d.text((code_x, code_y), corner_code, font=f_code, fill=(150, 26, 26))
    # 方向/批次注记
    f_note = font(78, cjk=True)
    d.text((plate_x0 + 70, plate_y1 - 150), corner_note, font=f_note,
           fill=(60, 60, 70))

    # 标题栏（右下角）
    f_title = font(128, cjk=True)
    tb = d.textbbox((0, 0), title, font=f_title)
    tw = tb[2] - tb[0]
    d.rounded_rectangle(
        [w - tw - 220, h - 360, w - 120, h - 120], radius=18,
        fill=(255, 255, 255, 235), outline=frame, width=6,
    )
    d.text((w - tw - 170, h - 320), title, font=f_title, fill=frame)
    f_date = font(72, bold=True)
    d.text((120, h - 200), "SCAN 16000×11000 · TILED TIFF · 固定种子 17605",
           font=f_date, fill=frame)

    if legacy:
        # 旧图做旧：叠加一层暖色半透明 + 边框印章
        overlay = Image.new("RGB", (w, h), (196, 168, 110))
        img = Image.blend(img, overlay, 0.10)
        d = ImageDraw.Draw(img)
        f_stamp = font(260, bold=True, cjk=True)
        d.text((w // 2 - 1300, h // 2 - 200), "2019 旧版存档", font=f_stamp,
               fill=(150, 60, 40))
        d.rectangle([w // 2 - 1360, h // 2 - 260, w // 2 + 1500, h // 2 + 360],
                    outline=(150, 60, 40), width=18)
    return img


# ---------------------------------------------------------------- 最小 TIFF 写入器
class MetaBuilder:
    """按绝对文件偏移放置 IFD 之外的元数据块（自动对齐），并保留数组占位。"""

    def __init__(self, meta_base: int) -> None:
        self.meta_base = meta_base
        self.buf = bytearray()

    def _align(self, align: int) -> None:
        while (self.meta_base + len(self.buf)) % align != 0:
            self.buf.append(0)

    def place(self, blob: bytes, align: int = 1) -> int:
        self._align(align)
        off = self.meta_base + len(self.buf)
        self.buf.extend(blob)
        return off

    def reserve(self, nbytes: int, align: int = 4) -> int:
        self._align(align)
        off = self.meta_base + len(self.buf)
        self.buf.extend(b"\x00" * nbytes)
        return off

    def patch_u32_array(self, off: int, values: list[int]) -> None:
        pos = off - self.meta_base
        self.buf[pos:pos + 4 * len(values)] = struct.pack("<%dI" % len(values), *values)


def write_tiled_tiff(
    path: Path,
    img: Image.Image,
    *,
    orientation: int,
    description: dict,
    tile: int = TILE,
) -> dict:
    """
    写小端、未压缩、RGB、平铺 TIFF。所有分块按 tile×tile 全尺寸写（边缘补底色），
    因而 TileByteCounts 全部相等、浏览器侧解码与内存有界。
    返回 {sizeBytes, tileCount, tileDataBytes, ifdOffset, tileDataStart}。
    """
    w, h = img.size
    assert img.mode == "RGB"
    cols = (w + tile - 1) // tile
    rows = (h + tile - 1) // tile
    n_tiles = cols * rows

    desc_bytes = (json.dumps(description, ensure_ascii=False, separators=(",", ":")) + "\0").encode("utf-8")
    software = b"pump-atlas-sample-generator/1.0\0"
    datetime_s = b"2026:12:09 12:00:00\0"
    bps = struct.pack("<HHH", 8, 8, 8)
    sample_fmt = struct.pack("<HHH", 1, 1, 1)
    xres = struct.pack("<II", 300, 1)
    yres = struct.pack("<II", 300, 1)

    # IFD 固定在偏移 8；条目数 18（tag 升序）
    tags = [256, 257, 258, 259, 262, 270, 274, 277, 282, 283, 296, 305, 306,
            322, 323, 324, 325, 339]
    n_entries = len(tags)
    ifd_offset = 8
    ifd_len = 2 + 12 * n_entries + 4  # count + entries + next IFD offset
    meta_base = ifd_offset + ifd_len

    mb = MetaBuilder(meta_base)
    off_bps = mb.place(bps)
    off_sfmt = mb.place(sample_fmt)
    off_xres = mb.place(xres, 4)
    off_yres = mb.place(yres, 4)
    off_desc = mb.place(desc_bytes)
    off_soft = mb.place(software)
    off_dt = mb.place(datetime_s)
    off_tile_offsets = mb.reserve(4 * n_tiles, 4)
    off_tile_counts = mb.reserve(4 * n_tiles, 4)
    tile_data_start = meta_base + len(mb.buf)

    def entry_inline(tag: int, typ: int, count: int, raw4: bytes) -> bytes:
        return struct.pack("<HHI", tag, typ, count) + raw4.ljust(4, b"\x00")[:4]

    def entry_offset(tag: int, typ: int, count: int, off: int) -> bytes:
        return struct.pack("<HHII", tag, typ, count, off)

    entries: list[bytes] = [
        entry_inline(256, 4, 1, struct.pack("<I", w)),                       # ImageWidth
        entry_inline(257, 4, 1, struct.pack("<I", h)),                       # ImageLength
        entry_offset(258, 3, 3, off_bps),                                    # BitsPerSample
        entry_inline(259, 3, 1, struct.pack("<H", 1)),                        # Compression=raw
        entry_inline(262, 3, 1, struct.pack("<H", 2)),                       # Photometric=RGB
        entry_offset(270, 2, len(desc_bytes), off_desc),                     # ImageDescription
        entry_inline(274, 3, 1, struct.pack("<H", orientation)),              # Orientation
        entry_inline(277, 3, 1, struct.pack("<H", 3)),                       # SamplesPerPixel
        entry_offset(282, 5, 1, off_xres),                                    # XResolution
        entry_offset(283, 5, 1, off_yres),                                    # YResolution
        entry_inline(296, 3, 1, struct.pack("<H", 2)),                       # ResolutionUnit=inch
        entry_offset(305, 2, len(software), off_soft),                       # Software
        entry_offset(306, 2, len(datetime_s), off_dt),                        # DateTime
        entry_inline(322, 3, 1, struct.pack("<H", tile)),                    # TileWidth
        entry_inline(323, 3, 1, struct.pack("<H", tile)),                    # TileLength
        entry_offset(324, 4, n_tiles, off_tile_offsets),                     # TileOffsets
        entry_offset(325, 4, n_tiles, off_tile_counts),                      # TileByteCounts
        entry_offset(339, 3, 3, off_sfmt),                                   # SampleFormat
    ]
    assert len(entries) == n_entries

    header = b"II" + struct.pack("<H", 42) + struct.pack("<I", ifd_offset)
    ifd = struct.pack("<H", n_entries) + b"".join(entries) + struct.pack("<I", 0)

    # 逐分块编码原始像素（边缘块补角落底色），记录偏移
    pad_color = img.getpixel((2, 2))
    tile_payloads: list[bytes] = []
    for ty in range(rows):
        for tx in range(cols):
            box = (tx * tile, ty * tile, min((tx + 1) * tile, w), min((ty + 1) * tile, h))
            crop = img.crop(box)
            block = Image.new("RGB", (tile, tile), pad_color)
            block.paste(crop, (0, 0))
            payload = block.tobytes()
            assert len(payload) == tile * tile * 3
            tile_payloads.append(payload)

    tile_offsets = [0] * n_tiles
    tile_counts = [tile * tile * 3] * n_tiles
    off = tile_data_start
    for i, payload in enumerate(tile_payloads):
        tile_offsets[i] = off
        off += len(payload)
    total_size = off

    mb.patch_u32_array(off_tile_offsets, tile_offsets)
    mb.patch_u32_array(off_tile_counts, tile_counts)

    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as f:
        f.write(header)
        f.write(ifd)
        f.write(bytes(mb.buf))
        for payload in tile_payloads:
            f.write(payload)

    return {
        "sizeBytes": total_size,
        "tileCount": n_tiles,
        "tileDataBytes": sum(len(p) for p in tile_payloads),
        "ifdOffset": ifd_offset,
        "tileDataStart": tile_data_start,
    }


def fixed_mtime(path: Path, ts: float) -> None:
    os.utime(path, (ts, ts))


# ---------------------------------------------------------------- 主流程
def main() -> None:
    t0 = time.time()
    if OUT.exists():
        import shutil
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True, exist_ok=True)

    oracle_batches: list[dict] = []

    # ---- 第一批 A：有效，正向，V-7001，同名件之一
    print("[samples] batch1 A (valid, orientation=1, V-7001) ...", flush=True)
    a_dir = OUT / "batch1" / "pack-a"
    a_path = a_dir / "阀位扫描件.tif"
    img_a = draw_scan_sheet(
        VALID_W, VALID_H, seed=1760501, tint=(238, 242, 236),
        corner_code="V-7001", corner_note="方向标签 ORIENTATION=1（正向）· 第一批 A 包",
        title="一号泵站扫描原件 · A 包",
    )
    info_a = write_tiled_tiff(a_path, img_a, orientation=1, description={
        "atlasScan": {"fileId": "b1-a", "batchId": "batch1", "role": "valid-first",
                      "cornerValve": "V-7001", "orientation": 1, "sameNameGroup": "same-阀位扫描件"},
    })
    img_a.close()
    fixed_mtime(a_path, 1765200000)  # 2026-12-08 附近固定时间
    print(f"    -> {a_path} {info_a['sizeBytes']/1024/1024:.1f} MiB tiles={info_a['tileCount']}", flush=True)
    assert info_a["sizeBytes"] >= MIN_VALID_BYTES, "有效原件 A 不足 150 MiB"

    # ---- 第一批 B：有效，同名，V-7002，按 Orientation=6 旋转
    print("[samples] batch1 B (valid, orientation=6, V-7002, rotated) ...", flush=True)
    b_dir = OUT / "batch1" / "pack-b"
    b_path = b_dir / "阀位扫描件.tif"  # 与 A 完全同名，位于不同目录
    canon_b = draw_scan_sheet(
        11000, 16000, seed=1760502, tint=(236, 240, 246),
        corner_code="V-7002", corner_note="方向标签 ORIENTATION=6（显示顺时针 90°）· 第一批 B 包",
        title="一号泵站扫描原件 · B 包（侧向进扫）",
    )
    # 规范正向竖图 -> 逆时针 90° 存入 16000×11000 画布；应用端按 tag6 顺时针校正还原
    img_b = canon_b.transpose(Image.Transpose.ROTATE_90)
    canon_b.close()
    assert img_b.size == (VALID_W, VALID_H), img_b.size
    info_b = write_tiled_tiff(b_path, img_b, orientation=6, description={
        "atlasScan": {"fileId": "b1-b", "batchId": "batch1", "role": "valid-rotated",
                      "cornerValve": "V-7002", "orientation": 6, "sameNameGroup": "same-阀位扫描件"},
    })
    img_b.close()
    fixed_mtime(b_path, 1765286400)  # 比 A 晚一天，便于队列区分同名文件
    print(f"    -> {b_path} {info_b['sizeBytes']/1024/1024:.1f} MiB tiles={info_b['tileCount']}", flush=True)
    assert info_b["sizeBytes"] >= MIN_VALID_BYTES, "有效原件 B 不足 150 MiB"

    # ---- 第一批 C：后部截断坏文件（开头分块完好，可出预览）
    print("[samples] batch1 C (rear-truncated, V-7003) ...", flush=True)
    c_dir = OUT / "batch1" / "pack-c"
    c_path = c_dir / "阀位扫描件-后部截断.tif"
    img_c = draw_scan_sheet(
        VALID_W, VALID_H, seed=1760503, tint=(242, 238, 232),
        corner_code="V-7003", corner_note="方向标签 ORIENTATION=1（正向）· 第一批 C 包（待完整性校验）",
        title="一号泵站扫描原件 · C 包",
    )
    info_c_full = write_tiled_tiff(c_path, img_c, orientation=1, description={
        "atlasScan": {"fileId": "b1-c", "batchId": "batch1", "role": "truncated",
                      "cornerValve": "V-7003", "orientation": 1, "sameNameGroup": None},
    })
    img_c.close()
    full_size = c_path.stat().st_size
    with open(c_path, "r+b") as f:
        f.truncate(TRUNCATE_CUT_BYTES)
    fixed_mtime(c_path, 1765372800)
    c_size = c_path.stat().st_size
    print(f"    -> {c_path} full={full_size/1024/1024:.1f} MiB cut={c_size/1024/1024:.1f} MiB", flush=True)
    assert c_size < info_c_full["tileDataStart"] + info_c_full["tileCount"] * TILE * TILE * 3

    # ---- 第二批：更早的旧图
    print("[samples] batch2 legacy old drawing (V-6001, 2019) ...", flush=True)
    d2_dir = OUT / "batch2" / "old"
    d2_path = d2_dir / "旧版总图-2019.tif"
    img_d2 = draw_scan_sheet(
        12000, 8000, seed=1760504, tint=(232, 222, 196),
        corner_code="V-6001", corner_note="旧版存档 · 1998 初版 / 2019 扫描 · ORIENTATION=1",
        title="二号泵站旧版管网总图（2019 扫描）", legacy=True,
    )
    info_d2 = write_tiled_tiff(d2_path, img_d2, orientation=1, description={
        "atlasScan": {"fileId": "b2-old", "batchId": "batch2", "role": "legacy-old",
                      "cornerValve": "V-6001", "orientation": 1, "sameNameGroup": None},
    })
    img_d2.close()
    fixed_mtime(d2_path, 1577836800)  # 2020-01-01
    print(f"    -> {d2_path} {info_d2['sizeBytes']/1024/1024:.1f} MiB tiles={info_d2['tileCount']}", flush=True)

    def rel(p: Path) -> str:
        return str(p.relative_to(ROOT))

    oracle = {
        "schema": "pump-atlas-samples/v1",
        "generatedBy": "scripts/generate_sample_tiffs.py",
        "tileSize": TILE,
        "validSpec": {"width": VALID_W, "height": VALID_H, "minBytes": MIN_VALID_BYTES,
                      "compression": "raw", "photometric": "RGB", "tiled": True},
        "adoptTarget": {
            "fileId": "b1-b",
            "cornerValve": "V-7002",
            "orientation": 6,
            "reason": "调档单 R-17605：两份同名扫描中采用页角阀号 V-7002、且带方向标签(6)需校正的有效原件",
        },
        "batches": [
            {
                "batchId": "batch1",
                "label": "第一批扫描件",
                "files": [
                    {"fileId": "b1-a", "batchId": "batch1", "role": "valid-first",
                     "path": rel(a_path), "name": a_path.name,
                     "sizeBytes": a_path.stat().st_size,
                     "width": VALID_W, "height": VALID_H, "orientation": 1,
                     "cornerValve": "V-7001", "integrity": "valid",
                     "sameNameGroup": "same-阀位扫描件", "mtime": 1765200000},
                    {"fileId": "b1-b", "batchId": "batch1", "role": "valid-rotated",
                     "path": rel(b_path), "name": b_path.name,
                     "sizeBytes": b_path.stat().st_size,
                     "width": VALID_W, "height": VALID_H, "orientation": 6,
                     "cornerValve": "V-7002", "integrity": "valid",
                     "sameNameGroup": "same-阀位扫描件", "rotatedByTag": True, "mtime": 1765286400},
                    {"fileId": "b1-c", "batchId": "batch1", "role": "truncated",
                     "path": rel(c_path), "name": c_path.name,
                     "sizeBytes": c_path.stat().st_size,
                     "fullSizeBytes": full_size, "truncateAtBytes": TRUNCATE_CUT_BYTES,
                     "width": VALID_W, "height": VALID_H, "orientation": 1,
                     "cornerValve": "V-7003", "integrity": "truncated",
                     "sameNameGroup": None, "mtime": 1765372800},
                ],
            },
            {
                "batchId": "batch2",
                "label": "第二批（更早旧图）",
                "files": [
                    {"fileId": "b2-old", "batchId": "batch2", "role": "legacy-old",
                     "path": rel(d2_path), "name": d2_path.name,
                     "sizeBytes": d2_path.stat().st_size,
                     "width": 12000, "height": 8000, "orientation": 1,
                     "cornerValve": "V-6001", "integrity": "valid",
                     "sameNameGroup": None, "legacy": True, "mtime": 1577836800},
                ],
            },
        ],
    }
    (OUT / "sample-manifest.json").write_text(
        json.dumps(oracle, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[samples] oracle -> {OUT / 'sample-manifest.json'}  (elapsed {time.time()-t0:.1f}s)",
          flush=True)


if __name__ == "__main__":
    main()
