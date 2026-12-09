// 原有总览图纸的缩放反馈探针：在导入队列工作期间持续向总览画布派发真实 wheel 事件，
// 测量“事件派发 -> TileView 下一帧实际绘制回调”的时延（与 metrics 同一 performance 时钟）。
// 验收阈值：120ms 内必须有画面反馈。

import { metrics } from '../metrics';

export interface ZoomSample {
  t: number; // 派发时刻（performance.now）
  ms: number | null; // 到下一帧绘制的毫秒数；null 表示 300ms 内未见帧
}

export interface ZoomProbeSummary {
  running: boolean;
  count: number;
  timeouts: number;
  maxMs: number;
  p95Ms: number;
  over120: number;
  samples: ZoomSample[];
}

const PROBE_INTERVAL_MS = 260;
const FRAME_WAIT_MS = 300;

class ZoomProbe {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private samples: ZoomSample[] = [];
  private seq = 0;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.samples = [];
    this.seq = 0;
    this.tick();
  }

  stop(): ZoomProbeSummary {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    return this.summary();
  }

  isRunning(): boolean {
    return this.running;
  }

  getSamples(): ZoomSample[] {
    return this.samples;
  }

  summary(): ZoomProbeSummary {
    const ms = this.samples.map((s) => s.ms).filter((v): v is number => v !== null).sort((a, b) => a - b);
    const p95 = ms.length ? ms[Math.min(ms.length - 1, Math.ceil(0.95 * ms.length) - 1)] : 0;
    return {
      running: this.running,
      count: this.samples.length,
      timeouts: this.samples.filter((s) => s.ms === null).length,
      maxMs: ms.length ? Math.round(ms[ms.length - 1] * 10) / 10 : 0,
      p95Ms: Math.round(p95 * 10) / 10,
      over120: ms.filter((v) => v > 120).length + this.samples.filter((s) => s.ms === null).length,
      samples: this.samples.map((s) => ({ ...s })),
    };
  }

  private tick = (): void => {
    if (!this.running) return;
    const el = document.querySelector('.overview-col .tile-wrap') as HTMLElement | null;
    if (el) this.probeOnce(el);
    this.timer = setTimeout(this.tick, PROBE_INTERVAL_MS);
  };

  private probeOnce(el: HTMLElement): void {
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const frameBefore = metrics.getLastFrameAt('overview');
    const t0 = performance.now();
    // 交替放大/缩小，避免相机顶到极限后画面不再变化
    const deltaY = this.seq++ % 2 === 0 ? -140 : 140;
    el.dispatchEvent(new WheelEvent('wheel', {
      deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true,
    }));

    const waitStart = performance.now();
    const check = () => {
      const f = metrics.getLastFrameAt('overview');
      if (f >= t0 - 0.5 && f > frameBefore - 0.5) {
        this.samples.push({ t: Math.round(t0), ms: Math.round((f - t0) * 10) / 10 });
      } else if (performance.now() - waitStart < FRAME_WAIT_MS) {
        setTimeout(check, 4);
      } else {
        this.samples.push({ t: Math.round(t0), ms: null });
      }
    };
    setTimeout(check, 4);
  }
}

export const zoomProbe = new ZoomProbe();
