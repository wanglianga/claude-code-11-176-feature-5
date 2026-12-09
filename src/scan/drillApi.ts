// 供 Playwright 演练与页面自检使用的导入队列句柄（与既有 window.__atlas 并列）。
import { canvasInkStats } from './tiff';
import { scanImport } from './importQueue';
import { zoomProbe } from './zoomProbe';

export interface ImportAtlasApi {
  getState: () => ReturnType<typeof scanImport.getState>;
  cancelBatch: (batchId: string) => number;
  selectItem: (uid: string, flow?: string) => unknown;
  setPendingFlow: (flow: string) => void;
  adopt: (uid: string) => ReturnType<typeof scanImport.adopt>;
  closeViewer: () => void;
  startZoomProbe: () => void;
  stopZoomProbe: () => unknown;
  getZoomProbe: () => ReturnType<typeof zoomProbe.summary>;
  getZoomSamples: () => unknown;
  canvasStats: (uid: string, layer: 'corner' | 'full') => ReturnType<typeof canvasInkStats> | null;
}

declare global {
  interface Window {
    __importAtlas?: ImportAtlasApi;
  }
}

export function installImportApi(): void {
  window.__importAtlas = {
    getState: () => scanImport.getState(),
    cancelBatch: (id) => scanImport.cancelBatch(id),
    selectItem: (uid, flow) => scanImport.selectItem(uid, flow),
    setPendingFlow: (flow) => scanImport.setPendingFlow(flow),
    adopt: (uid) => scanImport.adopt(uid),
    closeViewer: () => scanImport.closeViewer(),
    startZoomProbe: () => zoomProbe.start(),
    stopZoomProbe: () => zoomProbe.stop(),
    getZoomProbe: () => zoomProbe.summary(),
    getZoomSamples: () => zoomProbe.getSamples(),
    canvasStats: (uid, layer) => {
      const item = scanImport.getItem(uid);
      const canvas = layer === 'corner' ? item?.buffers.corner : item?.buffers.full;
      return canvas ? canvasInkStats(canvas) : null;
    },
  };
}
