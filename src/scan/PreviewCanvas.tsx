import { useEffect, useRef } from 'react';
import { scanImport } from './importQueue';

/**
 * 把管理器持有的离屏预览缓冲（corner/full）拷贝到页面可见 canvas。
 * 拷贝由管理器的逐分块 paint 事件驱动（不经过 React 状态），
 * 因此预览高频推进不会触发整棵队列树重渲染。
 */
export function PreviewCanvas(props: {
  uid: string;
  layer: 'corner' | 'full';
  testid?: string;
  className?: string;
  style?: React.CSSProperties;
  ariaLabel?: string;
}) {
  const { uid, layer, testid, className, style, ariaLabel } = props;
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const copy = () => {
      const item = scanImport.getItem(uid);
      const src = item?.buffers[layer];
      if (!src || src.width === 0) return;
      if (cv.width !== src.width) cv.width = src.width;
      if (cv.height !== src.height) cv.height = src.height;
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, cv.width, cv.height);
      ctx.drawImage(src, 0, 0);
    };
    copy();
    const offPaint = scanImport.onPaint((paintedUid) => {
      if (paintedUid === uid) copy();
    });
    const offChange = scanImport.subscribe(copy);
    return () => {
      offPaint();
      offChange();
    };
  }, [uid, layer]);

  return (
    <canvas
      ref={canvasRef}
      data-testid={testid}
      className={className}
      aria-label={ariaLabel}
      style={{ width: '100%', height: 'auto', display: 'block', ...style }}
    />
  );
}
