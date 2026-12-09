// 仅在本机读取的最小分块 TIFF 解码器。
//
// 设计约束（对应 feature-5 验收）：
// - 绝不把整个 File 读进内存：IFD / 元数据 / 单个分块都用 Blob.slice 按区间读取；
// - 只支持样本生成器写出的经典 TIFF：小端、未压缩(Compression=1)、RGB、512×512 平铺；
// - 方向标签(274) 在这里统一换算成“显示坐标”，预览与原件查看器共用同一套映射；
// - 完整性校验基于 IFD 中全部 TileOffsets/TileByteCounts 与文件大小的边界检查，
//   并实际回读末尾分块；后部截断的文件即使开头能出预览，也会被判为 invalid。

export interface AtlasScanMeta {
  fileId?: string;
  batchId?: string;
  role?: string;
  cornerValve?: string;
  orientation?: number;
  sameNameGroup?: string | null;
}

export interface TiffInfo {
  name: string;
  fileSize: number;
  littleEndian: boolean;
  width: number; // ImageWidth（存储像素）
  height: number; // ImageLength（存储像素）
  orientation: number; // Orientation 标签，缺省 1
  tileWidth: number;
  tileLength: number;
  cols: number;
  rows: number;
  tileOffsets: number[];
  tileByteCounts: number[];
  compression: number;
  photometric: number;
  samplesPerPixel: number;
  bitsPerSample: number[];
  description: string;
  meta: AtlasScanMeta | null;
}

export type IntegrityResult =
  | { ok: true; tileCount: number; rearReadBytes: number }
  | { ok: false; reason: string; badTile: number; offset: number; end: number; fileSize: number };

export interface RenderToken {
  cancelled: boolean;
}

export const CORNER_CROP = { w: 2560, h: 1024 }; // 显示坐标中的页角标牌+阀号区域（恰好 5×2 个 512 分块）

/** 按区间读取 File 的轻量读取器（每次只取需要的字节） */
export class BlobRangeReader {
  constructor(private readonly blob: Blob) {}

  get size(): number {
    return this.blob.size;
  }

  async readAt(offset: number, length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    const buf = await this.blob.slice(offset, offset + length).arrayBuffer();
    return new Uint8Array(buf);
  }

  async readU8(offset: number): Promise<number> {
    const b = await this.readAt(offset, 1);
    return b[0];
  }
}

class BinReader {
  private dv: DataView;
  constructor(private bytes: Uint8Array, private little: boolean) {
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u16(at: number): number {
    return this.dv.getUint16(at, this.little);
  }
  u32(at: number): number {
    return this.dv.getUint32(at, this.little);
  }
  ascii(at: number, len: number): string {
    return new TextDecoder('utf-8').decode(this.bytes.subarray(at, at + len)).replace(/\0+$/, '');
  }
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8 };

/** 解析 TIFF 头与 IFD（不读取任何分块像素） */
export async function parseTiff(file: File): Promise<TiffInfo> {
  const reader = new BlobRangeReader(file);
  const head = await reader.readAt(0, 8);
  if (head.length < 8) throw new Error('文件过小，不是有效 TIFF');
  const bo = String.fromCharCode(head[0], head[1]);
  const little = bo === 'II';
  if (bo !== 'II' && bo !== 'MM') throw new Error(`无法识别的 TIFF 字节序标记 ${bo}`);
  const hr = new BinReader(head, little);
  const magic = hr.u16(2);
  if (magic !== 42) throw new Error(`不支持的 TIFF 魔数 ${magic}（仅支持经典 TIFF）`);
  const ifdOffset = hr.u32(4);

  const ifdHead = await reader.readAt(ifdOffset, 2);
  const ifdCount = new BinReader(ifdHead, little).u16(0);
  if (ifdCount <= 0 || ifdCount > 256) throw new Error(`IFD 条目数异常：${ifdCount}`);
  const ifdBytes = await reader.readAt(ifdOffset + 2, 12 * ifdCount + 4);
  const ir = new BinReader(ifdBytes, little);

  const tags = new Map<number, { type: number; count: number; valueBytes: Uint8Array; raw4: Uint8Array }>();
  for (let i = 0; i < ifdCount; i++) {
    const e = i * 12;
    const tag = ir.u16(e);
    const type = ir.u16(e + 2);
    const count = ir.u32(e + 4);
    const raw4 = ifdBytes.subarray(e + 8, e + 12);
    const typeSize = TYPE_SIZE[type] ?? 1;
    const total = typeSize * count;
    let valueBytes: Uint8Array;
    if (total <= 4) {
      valueBytes = raw4.slice(0, total);
    } else {
      const valueOffset = new BinReader(raw4, little).u32(0);
      valueBytes = await reader.readAt(valueOffset, total);
    }
    tags.set(tag, { type, count, valueBytes, raw4 });
  }

  const u16Tag = (tag: number, fallback = 0): number => {
    const t = tags.get(tag);
    if (!t) return fallback;
    const r = new BinReader(t.valueBytes, little);
    return t.type === 3 ? r.u16(0) : r.u32(0);
  };
  const u32ArrayTag = (tag: number): number[] => {
    const t = tags.get(tag);
    if (!t) return [];
    const r = new BinReader(t.valueBytes, little);
    const out: number[] = [];
    if (t.type === 4) for (let i = 0; i < t.count; i++) out.push(r.u32(i * 4));
    else if (t.type === 3) for (let i = 0; i < t.count; i++) out.push(r.u16(i * 2));
    return out;
  };
  const asciiTag = (tag: number): string => {
    const t = tags.get(tag);
    if (!t) return '';
    return new TextDecoder('utf-8').decode(t.valueBytes).replace(/\0+$/, '');
  };

  const width = u16Tag(256);
  const height = u16Tag(257);
  const orientation = u16Tag(274, 1) || 1;
  const tileWidth = u16Tag(322);
  const tileLength = u16Tag(323);
  const tileOffsets = u32ArrayTag(324);
  const tileByteCounts = u32ArrayTag(325);
  const compression = u16Tag(259, 1);
  const photometric = u16Tag(262, 2);
  const samplesPerPixel = u16Tag(277, 3);
  const bitsRaw = u32ArrayTag(258);
  const description = asciiTag(270);

  if (!width || !height) throw new Error('缺少 ImageWidth/ImageLength');
  if (!tileWidth || !tileLength || tileOffsets.length === 0) {
    throw new Error('不是平铺(Tiled) TIFF，本图册仅接受分块扫描件');
  }
  const cols = Math.ceil(width / tileWidth);
  const rows = Math.ceil(height / tileLength);
  const expectedTiles = cols * rows;
  if (tileOffsets.length !== expectedTiles || tileByteCounts.length !== expectedTiles) {
    throw new Error(
      `分块目录数量不符：期望 ${expectedTiles}（${cols}×${rows}），` +
      `偏移 ${tileOffsets.length} / 字节数 ${tileByteCounts.length}`,
    );
  }
  if (compression !== 1) throw new Error(`暂不支持的 TIFF 压缩方式 Compression=${compression}（仅未压缩）`);
  if (photometric !== 2) throw new Error(`暂不支持的光度解释 Photometric=${photometric}（仅 RGB）`);
  if (samplesPerPixel !== 3) throw new Error(`SamplesPerPixel=${samplesPerPixel}，仅支持 RGB 三通道`);

  let meta: TiffInfo['meta'] = null;
  if (description) {
    try {
      const parsed = JSON.parse(description) as { atlasScan?: AtlasScanMeta };
      if (parsed.atlasScan) meta = parsed.atlasScan;
    } catch {
      // ImageDescription 不是结构化标签时忽略（画面角标仍可人工辨认）
    }
  }

  return {
    name: file.name,
    fileSize: file.size,
    littleEndian: little,
    width, height, orientation,
    tileWidth, tileLength, cols, rows,
    tileOffsets, tileByteCounts,
    compression, photometric, samplesPerPixel,
    bitsPerSample: bitsRaw.length ? bitsRaw : [8, 8, 8],
    description, meta,
  };
}

/**
 * 完整性校验：逐个分块检查 [offset, offset+count) 是否落在文件内，
 * 并实际回读最后一个分块确认尾部数据可读。返回结构化结论供 UI 与演练断言。
 */
export async function validateIntegrity(info: TiffInfo, reader: BlobRangeReader): Promise<IntegrityResult> {
  for (let i = 0; i < info.tileOffsets.length; i++) {
    const off = info.tileOffsets[i];
    const cnt = info.tileByteCounts[i];
    const end = off + cnt;
    if (!Number.isFinite(off) || off < 0 || cnt <= 0 || end > info.fileSize) {
      const ty = Math.floor(i / info.cols);
      const tx = i % info.cols;
      return {
        ok: false,
        reason: `文件后部截断：分块 #${i}（tile ${tx},${ty}）数据范围 ${off}+${cnt} 超出文件大小 ${info.fileSize}`,
        badTile: i, offset: off, end, fileSize: info.fileSize,
      };
    }
  }
  // 回读末尾分块（真实 I/O），确认尾部不是只在目录里“声明”完整
  const last = info.tileOffsets.length - 1;
  const rear = await reader.readAt(info.tileOffsets[last], info.tileByteCounts[last]);
  if (rear.length !== info.tileByteCounts[last]) {
    return {
      ok: false,
      reason: `末尾分块回读不完整：期望 ${info.tileByteCounts[last]} B，实得 ${rear.length} B`,
      badTile: last,
      offset: info.tileOffsets[last],
      end: info.tileOffsets[last] + info.tileByteCounts[last],
      fileSize: info.fileSize,
    };
  }
  return { ok: true, tileCount: info.tileOffsets.length, rearReadBytes: rear.length };
}

/** 解码单个分块到可绘制画布（复用调用方传入的 tileCanvas 以减少 GC） */
export async function decodeTile(
  info: TiffInfo,
  reader: BlobRangeReader,
  tx: number,
  ty: number,
  tileCanvas: HTMLCanvasElement,
): Promise<HTMLCanvasElement> {
  const i = ty * info.cols + tx;
  const off = info.tileOffsets[i];
  const cnt = info.tileByteCounts[i];
  const bytes = await reader.readAt(off, cnt);
  const tw = info.tileWidth;
  const th = info.tileLength;
  if (tileCanvas.width !== tw) tileCanvas.width = tw;
  if (tileCanvas.height !== th) tileCanvas.height = th;
  const ctx = tileCanvas.getContext('2d', { willReadFrequently: true })!;
  const image = ctx.createImageData(tw, th);
  const dst = image.data;
  const need = tw * th * 3;
  const src = bytes.length >= need ? bytes : bytes;
  for (let p = 0, s = 0; p < tw * th; p++, s += 3) {
    dst[p * 4] = src[s] ?? 0;
    dst[p * 4 + 1] = src[s + 1] ?? 0;
    dst[p * 4 + 2] = src[s + 2] ?? 0;
    dst[p * 4 + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return tileCanvas;
}

/** 方向校正后的显示尺寸（6/5/7/8 会交换宽高） */
export function displaySize(info: TiffInfo): { w: number; h: number } {
  const o = info.orientation;
  if (o === 5 || o === 6 || o === 7 || o === 8) return { w: info.height, h: info.width };
  return { w: info.width, h: info.height };
}

/**
 * 把“存储像素坐标系”中的轴对齐矩形映射到“方向校正后的显示坐标系”。
 * 仅处理 90° 倍数旋转/镜像；样本使用 1 与 6（6 的映射已用生成器互逆测试验证）。
 */
export function mapStoredRectToDisplay(
  info: TiffInfo,
  sx: number, sy: number, sw: number, sh: number,
): { dx: number; dy: number; dw: number; dh: number } {
  const W = info.width;
  const H = info.height;
  const o = info.orientation;
  const mapPoint = (x: number, y: number): [number, number] => {
    switch (o) {
      case 2: return [W - 1 - x, y]; // 水平镜像
      case 3: return [W - 1 - x, H - 1 - y]; // 180°
      case 4: return [x, H - 1 - y]; // 垂直镜像
      case 5: return [y, x]; // 转置
      case 6: return [H - 1 - y, x]; // 显示时顺时针 90°（已与生成器互逆验证）
      case 7: return [y, W - 1 - x]; // 横向转置
      case 8: return [y, W - 1 - x]; // 显示时逆时针 90°
      default: return [x, y]; // 1
    }
  };
  const pts: Array<[number, number]> = [
    [sx, sy], [sx + sw - 1, sy], [sx, sy + sh - 1], [sx + sw - 1, sy + sh - 1],
  ];
  const mapped = pts.map(([x, y]) => mapPoint(x, y));
  const xs = mapped.map((p) => p[0]);
  const ys = mapped.map((p) => p[1]);
  const dx = Math.min(...xs);
  const dy = Math.min(...ys);
  return { dx, dy, dw: Math.max(...xs) - dx + 1, dh: Math.max(...ys) - dy + 1 };
}

/**
 * 存储坐标 -> 方向校正显示坐标的仿射矩阵（Canvas setTransform 系数约定：
 * x' = a*x + c*y + e；y' = b*x + d*y + f）。
 * 关键：旋转必须作用在 drawImage 的变换上，不能只映射分块包围盒后原样绘制，
 * 否则旋转标签的文件里每个分块内容仍是侧向的。
 */
export function orientationMatrix(info: TiffInfo): { a: number; b: number; c: number; d: number; e: number; f: number } {
  const W = info.width;
  const H = info.height;
  switch (info.orientation) {
    case 2: return { a: -1, b: 0, c: 0, d: 1, e: W, f: 0 }; // 水平镜像
    case 3: return { a: -1, b: 0, c: 0, d: -1, e: W, f: H }; // 180°
    case 4: return { a: 1, b: 0, c: 0, d: -1, e: 0, f: H }; // 垂直镜像
    case 5: return { a: 0, b: 1, c: 1, d: 0, e: 0, f: 0 }; // 转置
    case 6: return { a: 0, b: 1, c: -1, d: 0, e: H, f: 0 }; // 顺时针 90°（样本 B）
    case 7: return { a: 0, b: -1, c: -1, d: 0, e: H, f: W }; // 反对角转置
    case 8: return { a: 0, b: -1, c: 1, d: 0, e: 0, f: W }; // 逆时针 90°
    default: return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; // 1 正向
  }
}

export function yieldToMain(): Promise<void> {
  return new Promise((resolve) => {
    const sched = globalThis as { scheduler?: { yield?: () => Promise<void> } };
    if (sched.scheduler && typeof sched.scheduler.yield === 'function') {
      sched.scheduler.yield().then(resolve, () => setTimeout(resolve, 0));
    } else {
      setTimeout(resolve, 0);
    }
  });
}

export interface RenderOptions {
  info: TiffInfo;
  reader: BlobRangeReader;
  mode: 'corner' | 'full';
  outWidth: number;
  token: RenderToken;
  /** 每个分块绘制到离屏画布后回调（用于把离屏缓冲拷贝到可见 canvas / 计数） */
  onTilePainted?: (done: number, total: number) => void;
}

export interface RenderResult {
  aborted: boolean;
  tilesDrawn: number;
  /** 分块像素已解码完成、却在绘制前发现令牌已取消的迟到任务数 */
  lateDiscarded: number;
  outWidth: number;
  outHeight: number;
}

/**
 * 渐进式把 TIFF 渲染到调用方提供的输出画布（方向已校正）。
 * corner 模式只画显示左上角页角区域涉及的分块并优先绘制，保证 1.2s 内可辨角标；
 * full 模式遍历全部分块，每块之间让出主线程，避免阻塞已开图纸的缩放帧。
 */
export async function renderTiffPreview(
  out: HTMLCanvasElement,
  opts: RenderOptions,
): Promise<RenderResult> {
  const { info, reader, mode, outWidth, token } = opts;
  const disp = displaySize(info);
  const crop = mode === 'corner'
    ? { x: 0, y: 0, w: Math.min(CORNER_CROP.w, disp.w), h: Math.min(CORNER_CROP.h, disp.h) }
    : { x: 0, y: 0, w: disp.w, h: disp.h };
  const scale = outWidth / crop.w;
  const outHeight = Math.max(1, Math.round(crop.h * scale));
  out.width = outWidth;
  out.height = outHeight;
  const ctx = out.getContext('2d')!;
  ctx.fillStyle = '#ece7da';
  ctx.fillRect(0, 0, outWidth, outHeight);

  // 选出与裁剪区相交的存储分块，并换算到显示坐标
  interface Job { tx: number; ty: number; dx: number; dy: number; dw: number; dh: number; prio: number }
  const jobs: Job[] = [];
  for (let ty = 0; ty < info.rows; ty++) {
    for (let tx = 0; tx < info.cols; tx++) {
      const m = mapStoredRectToDisplay(info, tx * info.tileWidth, ty * info.tileLength,
        info.tileWidth, info.tileLength);
      const ix0 = Math.max(m.dx, crop.x);
      const iy0 = Math.max(m.dy, crop.y);
      const ix1 = Math.min(m.dx + m.dw, crop.x + crop.w);
      const iy1 = Math.min(m.dy + m.dh, crop.y + crop.h);
      if (ix1 <= ix0 || iy1 <= iy0) continue;
      jobs.push({
        tx, ty, ...m,
        prio: Math.hypot(m.dx - crop.x, m.dy - crop.y),
      });
    }
  }
  // 页角优先：离显示左上角越近的分块越先画；full 模式保持行序即可（这里也按优先级，无害）
  jobs.sort((a, b) => a.prio - b.prio);

  // 存储坐标 -> 输出像素的完整仿射（含方向旋转 + 裁剪 + 缩放）。
  // 必须让旋转进入画布变换，drawImage 才能把分块内容随方向标签一起转正。
  const M = orientationMatrix(info);
  ctx.setTransform(
    scale * M.a, scale * M.b, scale * M.c, scale * M.d,
    scale * (M.e - crop.x), scale * (M.f - crop.y),
  );

  const tileCanvas = document.createElement('canvas');
  let drawn = 0;
  let lateDiscarded = 0;
  for (const job of jobs) {
    if (token.cancelled) return { aborted: true, tilesDrawn: drawn, lateDiscarded, outWidth, outHeight };
    try {
      await decodeTile(info, reader, job.tx, job.ty, tileCanvas);
    } catch {
      // 单个分块读取/解码失败不阻断其余预览；完整性校验才是采用闸门
      continue;
    }
    if (token.cancelled) {
      // 该分块已经解码（产生了实际 I/O 与内存），但取消在先：绝不绘制到新画面
      lateDiscarded++;
      return { aborted: true, tilesDrawn: drawn, lateDiscarded, outWidth, outHeight };
    }
    // 目标矩形用存储网格坐标；方向/裁剪/缩放全部由上面的变换完成
    ctx.drawImage(
      tileCanvas, 0, 0, info.tileWidth, info.tileLength,
      job.tx * info.tileWidth, job.ty * info.tileLength, info.tileWidth, info.tileLength,
    );
    drawn++;
    opts.onTilePainted?.(drawn, jobs.length);
    // 每块让出主线程：blob 读取本身也会异步让出，这里再保证 rAF/输入能插入
    await yieldToMain();
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return { aborted: false, tilesDrawn: drawn, lateDiscarded, outWidth, outHeight };
}

/** 读取离屏预览画布的粗略像素统计（演练用于断言角标有墨迹、批次间画面不同） */
export function canvasInkStats(canvas: HTMLCanvasElement): {
  width: number; height: number; meanR: number; meanG: number; meanB: number; darkRatio: number;
  bandDarkRatio: number;
} {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { width: canvas.width, height: canvas.height, meanR: 0, meanG: 0, meanB: 0, darkRatio: 0, bandDarkRatio: 0 };
  const w = canvas.width;
  const h = canvas.height;
  const data = ctx.getImageData(0, 0, w, h).data;
  let r = 0, g = 0, b = 0, dark = 0;
  // 角标大字在标牌纵向约 35%–95% 区间（生成器布局），统计该带状区深墨像素
  const bandY0 = Math.floor(h * 0.35);
  const bandY1 = Math.floor(h * 0.95);
  let bandDark = 0;
  let bandTotal = 0;
  const px = w * h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const rr = data[p], gg = data[p + 1], bb = data[p + 2];
      r += rr; g += gg; b += bb;
      const lum = 0.299 * rr + 0.587 * gg + 0.114 * bb;
      if (lum < 110) dark++;
      if (y >= bandY0 && y < bandY1) {
        bandTotal++;
        if (lum < 120) bandDark++;
      }
    }
  }
  return {
    width: w, height: h,
    meanR: Math.round(r / px), meanG: Math.round(g / px), meanB: Math.round(b / px),
    darkRatio: dark / px,
    bandDarkRatio: bandTotal ? bandDark / bandTotal : 0,
  };
}
