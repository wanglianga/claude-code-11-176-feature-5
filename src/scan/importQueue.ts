// 本机扫描导入队列：批次 / 条目状态机、代际令牌（取消与快速改选隔离）、
// 预览渐进渲染调度、完整性闸门与采用台账。全部数据只来自用户在本机选择/拖入的 File，
// 不发起任何网络上传。

import {
  BlobRangeReader,
  canvasInkStats,
  parseTiff,
  renderTiffPreview,
  validateIntegrity,
  type AtlasScanMeta,
  type IntegrityResult,
  type RenderToken,
  type TiffInfo,
} from './tiff';

export type BatchStatus = 'active' | 'cancelled';
export type IntegrityState = 'pending' | 'valid' | 'invalid';
export type PreviewStatus = 'idle' | 'running' | 'ready' | 'error' | 'cancelled';

export interface SelectionTiming {
  runId: number;
  flow: string; // ingest / first-select-first / quick-reselect / card-click ...
  uid: string;
  batchId: string;
  startedAt: number; // performance.now() 页面时钟
  cornerMs: number | null; // 从本次选择到页角预览完整可辨
  availableMs: number | null; // 从本次选择到完整性通过、原件可采用
  fullMs: number | null;
  aborted: boolean;
}

export interface CanvasStats {
  width: number; height: number; meanR: number; meanG: number; meanB: number;
  darkRatio: number; bandDarkRatio: number;
}

export interface ScanItem {
  uid: string;
  batchId: string;
  order: number;
  file: File;
  name: string;
  size: number;
  lastModified: number;
  ingestAt: number;
  info: TiffInfo | null;
  parseError: string | null;
  meta: AtlasScanMeta | null;
  integrity: IntegrityState;
  integrityReason: string;
  integrityDetail: IntegrityResult | null;
  cornerStatus: PreviewStatus;
  fullStatus: PreviewStatus;
  cornerAt: number | null;
  availableAt: number | null;
  fullAt: number | null;
  /** 首次（批量导入）页角预览耗时，供 1.2s 首张有效预览口径 */
  initialCornerMs: number | null;
  attempt: number;
  runToken: RenderToken | null;
  buffers: { corner: HTMLCanvasElement | null; full: HTMLCanvasElement | null };
  paintCount: number;
  lastPaintAt: number | null;
  lateDiscarded: number;
  adopted: boolean;
  adoptedAt: number | null;
  timing: SelectionTiming | null;
  cornerStats: CanvasStats | null;
  fullStats: CanvasStats | null;
}

export interface ScanBatch {
  id: string;
  label: string;
  source: 'picker' | 'drop';
  createdAt: number;
  startedAt: number;
  status: BatchStatus;
  cancelledAt: number | null;
  itemUids: string[];
}

export interface AdoptionRecord {
  seq: number;
  uid: string;
  fileId: string | undefined;
  name: string;
  size: number;
  cornerValve: string | undefined;
  orientation: number;
  batchId: string;
  adoptedAt: number;
  cornerMs: number | null;
  availableMs: number | null;
}

export interface AdoptionRejection {
  uid: string;
  name: string;
  at: number;
  reason: string;
}

export interface QueueCounters {
  ingestedFiles: number;
  parsedOk: number;
  parseFailed: number;
  integrityValid: number;
  integrityInvalid: number;
  cancelledBatches: number;
  lateDiscardedTiles: number;
  selectionRuns: number;
  adoptionAttempts: number;
  adoptionRejected: number;
  adoptions: number;
}

const CORNER_OUT_W = 640; // 页角预览 backing 宽（角标大字在 CSS 中仍 ≥40px，可辨）
const FULL_OUT_W = 600; // 全图渐进预览 backing 宽（仅作内容概览，高清靠原件查看器）

class ScanImportManager {
  private batches: ScanBatch[] = [];
  private items = new Map<string, ScanItem>();
  private batchSeq = 0;
  private uidSeq = 0;
  private timingSeq = 0;
  private adoptionSeq = 0;
  private version = 0;
  private changeListeners = new Set<() => void>();
  private paintListeners = new Set<(uid: string) => void>();
  private _selectedUid: string | null = null;
  private _adoptedUid: string | null = null;
  private pendingFlow: string | null = null;
  private timingRuns: SelectionTiming[] = [];
  private adoptionRecords: AdoptionRecord[] = [];
  private adoptionRejections: AdoptionRejection[] = [];
  // 全图渐进渲染全局串行链：任何时刻最多一个 704 分块全图循环，避免并发抢占主线程/内存
  private fullQueue: Promise<void> = Promise.resolve();
  readonly counters: QueueCounters = {
    ingestedFiles: 0, parsedOk: 0, parseFailed: 0, integrityValid: 0, integrityInvalid: 0,
    cancelledBatches: 0, lateDiscardedTiles: 0, selectionRuns: 0,
    adoptionAttempts: 0, adoptionRejected: 0, adoptions: 0,
  };

  // ------------------------------------------------------------ React 订阅
  subscribe = (fn: () => void): (() => void) => {
    this.changeListeners.add(fn);
    return () => this.changeListeners.delete(fn);
  };
  getVersion = (): number => this.version;
  onPaint = (fn: (uid: string) => void): (() => void) => {
    this.paintListeners.add(fn);
    return () => this.paintListeners.delete(fn);
  };
  private emitChange(): void {
    this.version++;
    for (const fn of this.changeListeners) fn();
  }
  private emitPaint(uid: string): void {
    for (const fn of this.paintListeners) fn(uid);
  }

  /** 把全图预览任务排到全局串行链上；任务内部仍需检查代际令牌 */
  private enqueueFull(job: () => Promise<void>): Promise<void> {
    const run = this.fullQueue.then(() => job());
    this.fullQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  get selectedUid(): string | null {
    return this._selectedUid;
  }
  get adoptedUid(): string | null {
    return this._adoptedUid;
  }
  getBatches(): ScanBatch[] {
    return this.batches;
  }
  getItem(uid: string): ScanItem | undefined {
    return this.items.get(uid);
  }
  getItems(): ScanItem[] {
    return [...this.items.values()];
  }
  getTimingRuns(): SelectionTiming[] {
    return this.timingRuns;
  }
  getAdoptionRecords(): AdoptionRecord[] {
    return this.adoptionRecords;
  }
  getAdoptionRejections(): AdoptionRejection[] {
    return this.adoptionRejections;
  }

  setPendingFlow(flow: string): void {
    this.pendingFlow = flow;
  }

  // ------------------------------------------------------------ 导入
  /** 仅接收用户本机 File；创建批次与条目后立即开始解析+预览（异步，不阻塞调用方） */
  ingest(files: File[], source: 'picker' | 'drop' = 'picker', label?: string): ScanBatch {
    const now = performance.now();
    const batchId = `batch-${++this.batchSeq}`;
    const batch: ScanBatch = {
      id: batchId,
      label: label ?? `第 ${this.batchSeq} 批导入`,
      source,
      createdAt: Date.now(),
      startedAt: now,
      status: 'active',
      cancelledAt: null,
      itemUids: [],
    };
    this.batches.push(batch);

    files.forEach((file, order) => {
      const uid = `scan-${++this.uidSeq}`;
      const item: ScanItem = {
        uid,
        batchId,
        order,
        file,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
        ingestAt: performance.now(),
        info: null,
        parseError: null,
        meta: null,
        integrity: 'pending',
        integrityReason: '',
        integrityDetail: null,
        cornerStatus: 'idle',
        fullStatus: 'idle',
        cornerAt: null,
        availableAt: null,
        fullAt: null,
        initialCornerMs: null,
        attempt: 0,
        runToken: null,
        buffers: { corner: null, full: null },
        paintCount: 0,
        lastPaintAt: null,
        lateDiscarded: 0,
        adopted: false,
        adoptedAt: null,
        timing: null,
        cornerStats: null,
        fullStats: null,
      };
      this.items.set(uid, item);
      batch.itemUids.push(uid);
      this.counters.ingestedFiles++;
      void this.runInitial(item);
    });

    // 新批次导入后，大预览舞台默认展示该批第一个条目（迟到的旧批预览只写旧条目缓冲）
    const firstUid = batch.itemUids[0];
    if (firstUid) this._selectedUid = firstUid;
    this.emitChange();
    return batch;
  }

  /** 批量导入阶段：解析 -> 完整性 -> 页角预览 -> 全图预览，受条目代际令牌控制 */
  private async runInitial(item: ScanItem): Promise<void> {
    const token: RenderToken = { cancelled: false };
    item.runToken = token;
    item.attempt = 1;
    const timing: SelectionTiming = {
      runId: ++this.timingSeq, flow: 'ingest', uid: item.uid, batchId: item.batchId,
      startedAt: item.ingestAt, cornerMs: null, availableMs: null, fullMs: null, aborted: false,
    };
    item.timing = timing;
    this.timingRuns.push(timing);
    await this.runPipeline(item, timing, token, { isInitial: true });
  }

  /** 取消整个批次：置位所有在跑代际令牌；已排队/在途的渲染在检查点放弃绘制 */
  cancelBatch(batchId: string): number {
    const batch = this.batches.find((b) => b.id === batchId);
    if (!batch || batch.status === 'cancelled') return 0;
    batch.status = 'cancelled';
    batch.cancelledAt = performance.now();
    this.counters.cancelledBatches++;
    let n = 0;
    for (const uid of batch.itemUids) {
      const item = this.items.get(uid);
      if (!item) continue;
      if (item.runToken && !item.runToken.cancelled) {
        item.runToken.cancelled = true;
        n++;
      }
      if (item.timing && item.timing.flow === 'ingest') item.timing.aborted = true;
    }
    this.emitChange();
    return n;
  }

  /**
   * 显式选择某个条目（队列卡片“预览/选择”或演练计时流）。
   * 会取消上一个被选条目的在跑预览（快速跨文件改选时旧预览不得覆盖新选择），
   * 并为本次选择建立全新代际与计时记录。
   */
  selectItem(uid: string, flow?: string): SelectionTiming | null {
    const item = this.items.get(uid);
    if (!item) return null;
    // 切换甄别对象：无条件取消上一个舞台条目在跑的预览代际（含批次导入的全图流），
    // 保证快速跨文件改选时旧渲染不再抢占主线程，迟到帧也不会写入旧缓冲/新舞台。
    if (this._selectedUid && this._selectedUid !== uid) {
      const prev = this.items.get(this._selectedUid);
      if (prev?.runToken) prev.runToken.cancelled = true;
      if (prev?.timing && prev.timing.uid === prev.uid) prev.timing.aborted = true;
    }
    this._selectedUid = uid;
    const flowLabel = flow ?? this.pendingFlow ?? 'card-click';
    this.pendingFlow = null;

    const token: RenderToken = { cancelled: false };
    item.runToken = token;
    item.attempt++;
    item.cornerAt = null;
    item.availableAt = null;
    item.fullAt = null;
    item.cornerStatus = 'running';
    item.fullStatus = 'idle';
    const timing: SelectionTiming = {
      runId: ++this.timingSeq, flow: flowLabel, uid, batchId: item.batchId,
      startedAt: performance.now(), cornerMs: null, availableMs: null, fullMs: null, aborted: false,
    };
    item.timing = timing;
    this.timingRuns.push(timing);
    this.counters.selectionRuns++;
    this.emitChange();
    void this.runPipeline(item, timing, token, { isInitial: false });
    return timing;
  }

  /** 解析 + 完整性 + 两段预览的共用流水线 */
  private async runPipeline(
    item: ScanItem,
    timing: SelectionTiming,
    token: RenderToken,
    opts: { isInitial: boolean },
  ): Promise<void> {
    try {
      // 1) 解析 IFD（只读取头部与目录区间）
      if (!item.info) {
        item.cornerStatus = 'running';
        const info = await parseTiff(item.file);
        if (token.cancelled) return;
        item.info = info;
        item.meta = info.meta;
        this.counters.parsedOk++;
        this.emitChange();
      }
      const info = item.info!;
      const reader = new BlobRangeReader(item.file);

      // 2) 完整性闸门（截断文件在此被判 invalid，但不阻止下面的“开头预览”）
      if (item.integrity === 'pending' || !opts.isInitial) {
        const res = await validateIntegrity(info, reader);
        if (token.cancelled) return;
        item.integrityDetail = res;
        if (res.ok) {
          item.integrity = 'valid';
          item.integrityReason = '';
          this.counters.integrityValid++;
        } else {
          item.integrity = 'invalid';
          item.integrityReason = res.reason;
          this.counters.integrityInvalid++;
        }
        item.availableAt = performance.now();
        timing.availableMs = Math.round(item.availableAt - timing.startedAt);
        this.emitChange();
      }

      // 3) 页角预览（优先、小块、快速可辨）
      if (!item.buffers.corner) item.buffers.corner = document.createElement('canvas');
      const cornerBuf = item.buffers.corner;
      item.cornerStatus = 'running';
      this.emitChange();
      const cornerRes = await renderTiffPreview(cornerBuf, {
        info, reader, mode: 'corner', outWidth: CORNER_OUT_W, token,
        onTilePainted: () => {
          item.paintCount++;
          item.lastPaintAt = performance.now();
          this.emitPaint(item.uid);
        },
      });
      if (cornerRes.lateDiscarded) this.noteLateDiscarded(item.uid, cornerRes.lateDiscarded);
      if (cornerRes.aborted || token.cancelled) {
        item.cornerStatus = 'cancelled';
        timing.aborted = true;
        this.emitChange();
        return;
      }
      item.cornerStatus = 'ready';
      item.cornerAt = performance.now();
      timing.cornerMs = Math.round(item.cornerAt - timing.startedAt);
      if (opts.isInitial && item.initialCornerMs === null) {
        item.initialCornerMs = Math.round(item.cornerAt - item.ingestAt);
      }
      item.cornerStats = canvasInkStats(cornerBuf);
      this.emitChange();
      this.emitPaint(item.uid);

      // 4) 全图渐进预览（全局串行，避免多个 704 分块循环并发；取消令牌在任务内检查）
      if (!item.buffers.full) item.buffers.full = document.createElement('canvas');
      const fullBuf = item.buffers.full;
      await this.enqueueFull(async () => {
        if (token.cancelled) {
          item.fullStatus = 'cancelled';
          return;
        }
        item.fullStatus = 'running';
        this.emitChange();
        const fullRes = await renderTiffPreview(fullBuf, {
          info, reader, mode: 'full', outWidth: FULL_OUT_W, token,
          onTilePainted: (done) => {
            item.paintCount++;
            item.lastPaintAt = performance.now();
            if (done % 12 === 0) this.emitPaint(item.uid);
          },
        });
        if (fullRes.lateDiscarded) this.noteLateDiscarded(item.uid, fullRes.lateDiscarded);
        if (fullRes.aborted || token.cancelled) {
          item.fullStatus = 'cancelled';
          timing.aborted = true;
          this.emitChange();
          return;
        }
        item.fullStatus = 'ready';
        item.fullAt = performance.now();
        timing.fullMs = Math.round(item.fullAt - timing.startedAt);
        item.fullStats = canvasInkStats(fullBuf);
        this.emitChange();
        this.emitPaint(item.uid);
      });
    } catch (e) {
      item.parseError = e instanceof Error ? e.message : String(e);
      if (item.cornerStatus === 'running') item.cornerStatus = 'error';
      if (item.fullStatus === 'running') item.fullStatus = 'error';
      this.counters.parseFailed++;
      this.emitChange();
    }
  }

  /** 渲染器报告“解码完成后才发现已取消”的迟到分块（由 UI 层在结果里汇总） */
  noteLateDiscarded(uid: string, n: number): void {
    const item = this.items.get(uid);
    if (!item || n <= 0) return;
    item.lateDiscarded += n;
    this.counters.lateDiscardedTiles += n;
  }

  // ------------------------------------------------------------ 采用
  /** 采用入口的唯一闸门：只有完整性 valid 的原件可被采用并打开 */
  adopt(uid: string): { ok: true; record: AdoptionRecord } | { ok: false; reason: string } {
    const item = this.items.get(uid);
    this.counters.adoptionAttempts++;
    if (!item) return { ok: false, reason: '条目不存在' };
    if (!item.info) return { ok: false, reason: '文件尚未解析完成' };
    if (item.integrity !== 'valid') {
      const reason = item.integrityReason || '原件未通过完整性校验，不能作为有效原件采用';
      this.counters.adoptionRejected++;
      this.adoptionRejections.push({ uid, name: item.name, at: Date.now(), reason });
      this.emitChange();
      return { ok: false, reason };
    }
    if (!item.adopted) {
      item.adopted = true;
      item.adoptedAt = Date.now();
      this.counters.adoptions++;
      const rec: AdoptionRecord = {
        seq: ++this.adoptionSeq,
        uid,
        fileId: item.meta?.fileId,
        name: item.name,
        size: item.size,
        cornerValve: item.meta?.cornerValve,
        orientation: item.info.orientation,
        batchId: item.batchId,
        adoptedAt: item.adoptedAt,
        cornerMs: item.timing?.cornerMs ?? null,
        availableMs: item.timing?.availableMs ?? null,
      };
      this.adoptionRecords.push(rec);
    }
    // 采用后由原件查看器直接分块渲染；停止该条目仍在跑的队列预览，释放主线程/内存
    if (item.runToken) item.runToken.cancelled = true;
    this._adoptedUid = uid;
    this.emitChange();
    const rec = this.adoptionRecords[this.adoptionRecords.length - 1];
    return { ok: true, record: rec };
  }

  closeViewer(): void {
    this._adoptedUid = null;
    this.emitChange();
  }

  /** 演练/自检用可序列化快照 */
  getState() {
    return {
      batches: this.batches.map((b) => ({ ...b })),
      items: this.getItems().map((it) => ({
        uid: it.uid,
        batchId: it.batchId,
        order: it.order,
        name: it.name,
        size: it.size,
        lastModified: it.lastModified,
        ingestAt: it.ingestAt,
        hasInfo: !!it.info,
        parseError: it.parseError,
        meta: it.meta,
        orientation: it.info?.orientation ?? null,
        width: it.info?.width ?? null,
        height: it.info?.height ?? null,
        tileCount: it.info?.tileOffsets.length ?? 0,
        integrity: it.integrity,
        integrityReason: it.integrityReason,
        cornerStatus: it.cornerStatus,
        fullStatus: it.fullStatus,
        cornerAt: it.cornerAt,
        availableAt: it.availableAt,
        fullAt: it.fullAt,
        initialCornerMs: it.initialCornerMs,
        attempt: it.attempt,
        paintCount: it.paintCount,
        lastPaintAt: it.lastPaintAt,
        lateDiscarded: it.lateDiscarded,
        adopted: it.adopted,
        adoptedAt: it.adoptedAt,
        timing: it.timing ? { ...it.timing } : null,
        cornerStats: it.cornerStats ? { ...it.cornerStats } : null,
        fullStats: it.fullStats ? { ...it.fullStats } : null,
      })),
      selectedUid: this._selectedUid,
      adoptedUid: this._adoptedUid,
      timingRuns: this.timingRuns.map((t) => ({ ...t })),
      adoptionRecords: this.adoptionRecords.map((r) => ({ ...r })),
      adoptionRejections: this.adoptionRejections.map((r) => ({ ...r })),
      counters: { ...this.counters },
      version: this.version,
    };
  }
}

/** 应用级单例：队列生命周期与页面一致；所有方法只处理本机 File */
export const scanImport = new ScanImportManager();
