import { useCallback, useEffect, useRef } from 'react';
import type { Camera } from '../types';
import { clamp, clampCamera, zoomAt } from '../geo';
import {
  BlobRangeReader,
  CORNER_CROP,
  decodeTile,
  displaySize,
  mapStoredRectToDisplay,
  orientationMatrix,
} from './tiff';
import { scanImport, type ScanItem } from './importQueue';
import { orientationText } from './ImportDock';

const TILE_CACHE_MAX = 32; // 32 × 512²×4B ≈ 33MiB 解码上限
const LOAD_CONCURRENCY = 3; // 分块解码并发上限，约束瞬时原生内存
const TILE_SCREEN_PX = 64; // 分块在屏幕上小于该边长时只用低清全图兜底，不申请原分块

/**
 * 采用后打开的“原件审阅”器：直接对本机 File 做分块解码，
 * 所有相机几何都在方向校正后的显示坐标中进行；
 * 低分辨率全图缓冲作为兜底底图，目标分块按需解码并 LRU 缓存。
 */
export default function ScanOriginalViewer({ item, onClose }: { item: ScanItem; onClose: () => void }) {
  const info = item.info!;
  const disp = displaySize(info);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hudRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const camRef = useRef<Camera>({ x: disp.w / 2, y: disp.h / 2, scale: 0.05 });
  const fittedRef = useRef(false);
  const rafRef = useRef(0);
  const aliveRef = useRef(true);
  const readerRef = useRef<BlobRangeReader | null>(null);
  const tileCacheRef = useRef<Map<number, HTMLCanvasElement>>(new Map());
  // 有界分块加载器：待取队列 / 去重集合 / 并发计数 / 当前相机需要的键
  const queueRef = useRef<number[]>([]);
  const queuedRef = useRef<Set<number>>(new Set());
  const activeLoadsRef = useRef(0);
  const wantedRef = useRef<Set<number>>(new Set());

  if (!readerRef.current) readerRef.current = new BlobRangeReader(item.file);

  const updateHud = useCallback(() => {
    if (hudRef.current) {
      hudRef.current.textContent = `倍率 ${(camRef.current.scale * 100).toFixed(1)}% · 显示尺寸 ${disp.w}×${disp.h}（方向已校正）`;
    }
  }, [disp.w, disp.h]);

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const { w, h, dpr } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const cam = camRef.current;

    // 背景（CSS 像素坐标系 + dpr）
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0e121b';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;

    const offX = w / 2 - cam.x * cam.scale;
    const offY = h / 2 - cam.y * cam.scale;

    // 兜底：管理器已生成的方向校正全图小预览（本身就是显示坐标方向）
    const fb = item.buffers.full;
    if (fb) {
      ctx.setTransform(dpr * cam.scale, 0, 0, dpr * cam.scale, dpr * offX, dpr * offY);
      ctx.drawImage(fb, 0, 0, fb.width, fb.height, 0, 0, disp.w, disp.h);
    }

    // 目标分块：存储坐标 -> 方向矩阵(含旋转) -> 相机 -> 设备像素，变换一次性写入，
    // drawImage 直接用存储网格矩形，保证方向标签旋转被正确应用。
    const M = orientationMatrix(info);
    ctx.setTransform(
      dpr * cam.scale * M.a, dpr * cam.scale * M.b,
      dpr * cam.scale * M.c, dpr * cam.scale * M.d,
      dpr * (cam.scale * (M.e - cam.x) + w / 2),
      dpr * (cam.scale * (M.f - cam.y) + h / 2),
    );
    const cache = tileCacheRef.current;
    const wanted = new Set<number>();
    const missing: number[] = [];
    for (let ty = 0; ty < info.rows; ty++) {
      for (let tx = 0; tx < info.cols; tx++) {
        // 视口裁剪仍用方向校正后的显示包围盒
        const m = mapStoredRectToDisplay(
          info, tx * info.tileWidth, ty * info.tileLength, info.tileWidth, info.tileLength,
        );
        const sx = (m.dx - cam.x) * cam.scale + w / 2;
        const sy = (m.dy - cam.y) * cam.scale + h / 2;
        const sw = m.dw * cam.scale;
        const sh = m.dh * cam.scale;
        if (sx + sw < 0 || sy + sh < 0 || sx > w || sy > h) continue;
        // 缩得太小时低清全图兜底已足够，不申请原分分块（避免全图适配时 704 块解码风暴）
        if (sw < TILE_SCREEN_PX) continue;
        const key = ty * info.cols + tx;
        wanted.add(key);
        const cached = cache.get(key);
        if (cached) {
          cache.delete(key);
          cache.set(key, cached); // LRU 触达
          ctx.drawImage(
            cached, 0, 0, info.tileWidth, info.tileLength,
            tx * info.tileWidth, ty * info.tileLength, info.tileWidth, info.tileLength,
          );
        } else {
          missing.push(key);
        }
      }
    }
    // 先更新“当前需要集合”，再把缺失键入队并由有界调度器解码
    wantedRef.current = wanted;
    for (const key of missing) enqueueTile(key);
    pumpLoads();

    // 图纸边框（显示坐标；线宽按缩放补偿以保持约 2 CSS px）
    ctx.setTransform(dpr * cam.scale, 0, 0, dpr * cam.scale, dpr * offX, dpr * offY);
    ctx.strokeStyle = 'rgba(120,170,255,0.55)';
    ctx.lineWidth = 2 / cam.scale;
    ctx.strokeRect(0, 0, disp.w, disp.h);
    updateHud();
    // 注意：draw 闭包内调用后声明的 ensureTile（仅在 rAF 执行时才访问），
    // 不把它放进依赖数组，避免 useCallback 依赖数组在声明前求值造成 TDZ。
  }, [info, disp.w, disp.h, item.buffers.full, updateHud]);

  const schedule = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      draw();
    });
  }, [draw]);

  /** 把缺失分块加入去重队列（不立即解码） */
  const enqueueTile = (key: number) => {
    if (tileCacheRef.current.has(key) || queuedRef.current.has(key)) return;
    queuedRef.current.add(key);
    queueRef.current.push(key);
  };

  /** 按并发上限解码队列；相机已移走的过期键直接跳过，避免无效解码与原生内存堆积 */
  const pumpLoads = () => {
    while (activeLoadsRef.current < LOAD_CONCURRENCY && queueRef.current.length > 0) {
      const key = queueRef.current.shift()!;
      queuedRef.current.delete(key);
      if (!wantedRef.current.has(key) && !tileCacheRef.current.has(key)) continue;
      activeLoadsRef.current++;
      const tx = key % info.cols;
      const ty = Math.floor(key / info.cols);
      const tileCanvas = document.createElement('canvas');
      void decodeTile(info, readerRef.current!, tx, ty, tileCanvas)
        .then(() => {
          if (!aliveRef.current) return;
          const cache = tileCacheRef.current;
          cache.set(key, tileCanvas);
          while (cache.size > TILE_CACHE_MAX) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
          }
          schedule();
        })
        .catch(() => { // 单块失败保留兜底底图
        })
        .finally(() => {
          activeLoadsRef.current--;
          pumpLoads();
        });
    }
  };

  const fitView = useCallback(() => {
    const { w, h } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const scale = clamp(Math.min(w / disp.w, h / disp.h) * 0.98, 1 / 128, 4);
    camRef.current = { x: disp.w / 2, y: disp.h / 2, scale };
    schedule();
  }, [disp.w, disp.h, schedule]);

  const frameCorner = useCallback(() => {
    const { w, h } = sizeRef.current;
    if (w === 0 || h === 0) return;
    const scale = clamp(Math.min(w / CORNER_CROP.w, h / CORNER_CROP.h) * 0.96, 0.05, 4);
    camRef.current = { x: CORNER_CROP.w / 2, y: CORNER_CROP.h / 2, scale };
    schedule();
  }, [schedule]);

  const zoomBy = useCallback((factor: number) => {
    const { w, h } = sizeRef.current;
    const cam = camRef.current;
    camRef.current = clampCamera(
      zoomAt(cam, factor, w / 2, h / 2, w, h), disp.w, disp.h, w, h,
    );
    schedule();
  }, [disp.w, disp.h, schedule]);

  // 尺寸监听 + 首次适配
  useEffect(() => {
    aliveRef.current = true;
    const wrap = wrapRef.current!;
    const canvas = canvasRef.current!;
    const ro = new ResizeObserver(() => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      sizeRef.current = { w: rect.width, h: rect.height, dpr };
      canvas.width = Math.round(rect.width * dpr);
      canvas.height = Math.round(rect.height * dpr);
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
      if (!fittedRef.current) {
        fittedRef.current = true;
        fitView();
      } else {
        schedule();
      }
    });
    ro.observe(wrap);
    const offPaint = scanImport.onPaint((uid) => {
      if (uid === item.uid) schedule();
    });
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => {
      aliveRef.current = false;
      ro.disconnect();
      offPaint();
      window.removeEventListener('keydown', onKey);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      queueRef.current.length = 0;
      queuedRef.current.clear();
      wantedRef.current.clear();
      tileCacheRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.uid]);

  // 非被动 wheel：以光标为中心缩放
  useEffect(() => {
    const el = wrapRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      const { w, h } = sizeRef.current;
      const cam = camRef.current;
      camRef.current = clampCamera(
        zoomAt(cam, factor, e.clientX - rect.left, e.clientY - rect.top, w, h),
        disp.w, disp.h, w, h,
      );
      schedule();
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [disp.w, disp.h, schedule]);

  const dragRef = useRef<{ x: number; y: number; cam: Camera } | null>(null);
  const onPointerDown = (e: React.PointerEvent) => {
    try { (e.target as Element).setPointerCapture?.(e.pointerId); } catch { /* 合成事件捕获可能失败 */ }
    dragRef.current = { x: e.clientX, y: e.clientY, cam: { ...camRef.current } };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d) return;
    const rect = wrapRef.current!.getBoundingClientRect();
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    camRef.current = clampCamera(
      { ...d.cam, x: d.cam.x - dx / d.cam.scale, y: d.cam.y - dy / d.cam.scale },
      disp.w, disp.h, rect.width, rect.height,
    );
    schedule();
  };
  const onPointerUp = () => { dragRef.current = null; };

  return (
    <div className="viewer-modal" data-testid="original-viewer" role="dialog" aria-modal="true" aria-label="扫描原件审阅">
      <div className="viewer-bar">
        <div className="viewer-title">
          <span className="viewer-file" title={item.name}>{item.name}</span>
          <span className="badge corner-tag">角标 {item.meta?.cornerValve ?? '?'}</span>
          <span className="badge">{orientationText(info.orientation)}</span>
          <span className="badge ready">有效原件 · 完整性通过</span>
        </div>
        <div className="viewer-tools">
          <button data-testid="viewer-corner" onClick={frameCorner}>定位页角阀号</button>
          <button data-testid="viewer-full" onClick={fitView}>全图</button>
          <button onClick={() => zoomBy(1.25)}>放大</button>
          <button onClick={() => zoomBy(1 / 1.25)}>缩小</button>
          <button className="good" data-testid="viewer-close" onClick={onClose}>关闭原件</button>
        </div>
      </div>
      <div
        ref={wrapRef}
        className="viewer-stage"
        data-testid="viewer-stage"
        style={{ touchAction: 'none', cursor: 'grab' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <canvas ref={canvasRef} data-testid="viewer-canvas" />
        <div className="viewer-hud" ref={hudRef} />
        <div className="viewer-hint">滚轮以光标为中心缩放 · 拖拽平移 · 方向标签已按 {info.orientation} 校正 · 本机读取</div>
      </div>
    </div>
  );
}
