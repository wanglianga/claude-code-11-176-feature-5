import { useRef, useState, useSyncExternalStore } from 'react';
import { scanImport, type ScanBatch, type ScanItem } from './importQueue';
import { PreviewCanvas } from './PreviewCanvas';

function formatMiB(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function formatDate(ms: number): string {
  try {
    return new Date(ms).toISOString().slice(0, 10);
  } catch {
    return '';
  }
}

export function orientationText(o: number | null | undefined): string {
  switch (o) {
    case 6: return '方向标签 6 · 显示顺时针 90° 校正';
    case 3: return '方向标签 3 · 180° 旋转';
    case 8: return '方向标签 8 · 显示逆时针 90° 校正';
    case 1: return '方向标签 1 · 正向';
    default: return `方向标签 ${o ?? '未知'}`;
  }
}

function integrityBadge(it: ScanItem): { text: string; cls: string; title?: string } {
  if (it.integrity === 'valid') {
    return { text: `完整性通过 · ${it.info?.tileOffsets.length ?? 0} 分块`, cls: 'ready' };
  }
  if (it.integrity === 'invalid') {
    return { text: '文件截断/损坏 · 禁止采用', cls: 'bad', title: it.integrityReason };
  }
  if (it.parseError) return { text: `解析失败：${it.parseError}`, cls: 'bad' };
  return { text: '完整性校验中…', cls: 'loading' };
}

function cornerStatusText(it: ScanItem): string {
  switch (it.cornerStatus) {
    case 'ready': return `页角预览就绪${it.initialCornerMs !== null && it.timing?.flow === 'ingest' ? ` · ${it.initialCornerMs}ms` : ''}`;
    case 'running': return '正在渲染页角预览…';
    case 'cancelled': return '预览已取消';
    case 'error': return '预览渲染失败';
    default: return '等待预览…';
  }
}

// ---------------------------------------------------------------- 导入坞
export default function ImportDock({ onClose }: { onClose: () => void }) {
  useSyncExternalStore(scanImport.subscribe, scanImport.getVersion);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);

  const batches = scanImport.getBatches();
  const selected = scanImport.selectedUid ? scanImport.getItem(scanImport.selectedUid) ?? null : null;
  const records = scanImport.getAdoptionRecords();
  const rejections = scanImport.getAdoptionRejections();
  const counters = scanImport.counters;

  const pickFiles = (files: FileList | File[] | null) => {
    const arr = files ? Array.from(files) : [];
    if (arr.length) scanImport.ingest(arr, 'picker');
    if (inputRef.current) inputRef.current.value = '';
  };

  return (
    <aside className="import-dock" data-testid="import-dock" aria-label="扫描导入队列">
      <header className="import-dock-head">
        <div>
          <div className="import-dock-title">扫描导入队列</div>
          <div className="import-dock-sub">仅在本机读取 File · 不经过服务器上传</div>
        </div>
        <button className="dock-close" data-testid="import-dock-close" onClick={onClose} title="收起导入队列">×</button>
      </header>

      <section className="task-sheet" data-testid="task-sheet">
        <div className="task-sheet-title">调档单 R-17605 · 甄别与采用</div>
        <p>
          第一批中有<b>两份同名</b>扫描件，页角阀号不同，其中一份带<b>方向标签</b>需旋转校正。
          请先看清方向与页角阀号，再决定采用哪份原件。
        </p>
        <p className="task-target">本次采用目标：页角阀号 <b>V-7002</b>（方向标签 6，校正后角标正向）的有效原件。</p>
        <p className="task-warn">后部截断件即使能从开头生成预览，完整性不通过也不得成为可用原件。</p>
      </section>

      <div
        className={`drop-zone${dragOver ? ' drag-over' : ''}`}
        data-testid="drop-zone"
        onClick={() => inputRef.current?.click()}
        onDragEnter={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragOver(false); }}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          pickFiles(e.dataTransfer.files);
        }}
        role="button"
        tabIndex={0}
      >
        <input
          ref={inputRef}
          type="file"
          accept=".tif,.tiff,image/tiff"
          multiple
          data-testid="scan-file-input"
          style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }}
          onChange={(e) => pickFiles(e.target.files)}
        />
        <div className="drop-zone-main">把扫描 TIFF 拖到这里，或点击选择</div>
        <div className="drop-zone-hint">支持 16000×11000 分块 TIFF（每份有效原件 ≥150 MiB）· 可多批导入</div>
      </div>

      <div className="import-scroll">
        {selected && <SelectedStage item={selected} />}

        {batches.length === 0 && (
          <div className="queue-empty">
            尚未导入扫描件。样本由 <code>npm run generate:samples</code> 生成于 <code>samples/</code>，
            可选择 <code>batch1/</code> 与 <code>batch2/</code> 中的 TIFF。
          </div>
        )}

        {batches.map((b) => (
          <BatchSection key={b.id} batch={b} />
        ))}

        <section className="adopt-ledger" data-testid="adopt-ledger">
          <h3>采用记录（图册已接受的原件）</h3>
          {records.length === 0 && <div className="empty-note">还没有采用任何扫描原件。</div>}
          {records.map((r) => (
            <div className="adopt-record" key={r.seq} data-testid={`adopt-record-${r.seq}`}>
              <span className="adopt-seq">#{String(r.seq).padStart(2, '0')}</span>
              <b className="adopt-valve">{r.cornerValve ?? '?'}</b>
              <span className="adopt-name" title={r.name}>{r.name}</span>
              <span className="badge ready">方向 {r.orientation}</span>
              <span className="adopt-time">
                角标 {r.cornerMs === null ? '—' : `${r.cornerMs}ms`} · 可用 {r.availableMs === null ? '—' : `${r.availableMs}ms`}
              </span>
            </div>
          ))}
          {rejections.length > 0 && (
            <div className="reject-list" data-testid="adoption-rejections">
              {rejections.slice(-3).map((r, i) => (
                <div className="reject-line" key={`${r.uid}-${i}`}>
                  ✕ 拒绝采用 {r.name}：{r.reason}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <footer className="import-dock-foot" data-testid="queue-counters">
        <span>文件 {counters.ingestedFiles}</span>
        <span>有效 {counters.integrityValid}</span>
        <span className={counters.integrityInvalid ? 'bad' : ''}>损坏 {counters.integrityInvalid}</span>
        <span>取消批次 {counters.cancelledBatches}</span>
        <span title="取消/改选后被丢弃的迟到分块数">迟到丢弃 {counters.lateDiscardedTiles}</span>
        <span className={counters.adoptionRejected ? 'bad' : ''}>采用拒绝 {counters.adoptionRejected}</span>
      </footer>
    </aside>
  );
}

// ---------------------------------------------------------------- 选中预览大舞台
function SelectedStage({ item }: { item: ScanItem }) {
  const badge = integrityBadge(item);
  const canAdopt = item.integrity === 'valid';
  return (
    <section className="selected-stage" data-testid="selected-stage">
      <div className="selected-stage-head">
        <span className="selected-label">当前甄别预览</span>
        <span className={`badge ${badge.cls}`} title={badge.title}>{badge.text}</span>
      </div>
      <div className="corner-preview-box large" data-testid="selected-corner-box">
        <PreviewCanvas uid={item.uid} layer="corner" testid="selected-corner-canvas" ariaLabel={`${item.name} 页角预览`} />
        <div className="corner-status">{cornerStatusText(item)}</div>
      </div>
      <div className="selected-meta">
        <div title={item.name}><b>文件：</b>{item.name}{item.meta?.fileId ? `（${item.meta.fileId}）` : ''}</div>
        <div><b>大小：</b>{formatMiB(item.size)}　<b>修改：</b>{formatDate(item.lastModified)}</div>
        <div>
          <b>尺寸：</b>{item.info ? `${item.info.width}×${item.info.height}` : '—'}
          <b>{orientationText(item.info?.orientation)}</b>
        </div>
        <div>
          <b>TIFF 描述角标：</b>
          <span className={item.meta?.cornerValve ? 'corner-code' : 'muted'}>
            {item.meta?.cornerValve ?? '（无结构化标签，请以画面角标为准）'}
          </span>
        </div>
        {item.integrity === 'invalid' && (
          <div className="integrity-reason" data-testid={`integrity-reason-${item.uid}`}>{item.integrityReason}</div>
        )}
        <div className="timing-line" data-testid={`timing-${item.uid}`}>
          本次选择：页角出现 <b className={item.timing?.cornerMs !== null && (item.timing?.cornerMs ?? 9999) <= 1200 ? 'ok' : 'warn'}>
            {item.timing?.cornerMs === null || item.timing?.cornerMs == null ? '…' : `${item.timing.cornerMs} ms`}
          </b>
          ｜ 原件可用 <b className={item.timing?.availableMs !== null && (item.timing?.availableMs ?? 9999) <= 1200 ? 'ok' : 'warn'}>
            {item.timing?.availableMs === null || item.timing?.availableMs == null ? '…' : `${item.timing.availableMs} ms`}
          </b>
          {item.timing?.aborted ? <span className="warn">（本次预览被改选/取消中断）</span> : null}
        </div>
      </div>
      <button
        className="good adopt-selected-btn"
        data-testid="adopt-selected"
        disabled={!canAdopt}
        onClick={() => scanImport.adopt(item.uid)}
        title={canAdopt ? '打开并采用这份本机原件' : item.integrityReason || '完整性未通过，不能采用'}
      >
        {canAdopt ? '采用这份原件并打开' : '原件不可用（完整性未通过）'}
      </button>
    </section>
  );
}

// ---------------------------------------------------------------- 批次分组
function BatchSection({ batch }: { batch: ScanBatch }) {
  const items = batch.itemUids
    .map((uid) => scanImport.getItem(uid))
    .filter((it): it is ScanItem => !!it);
  return (
    <section className={`batch-section${batch.status === 'cancelled' ? ' is-cancelled' : ''}`} data-testid={`batch-${batch.id}`}>
      <div className="batch-head">
        <div className="batch-head-text">
          <span className="batch-label">{batch.label}</span>
          <span className={`badge ${batch.status === 'cancelled' ? 'bad' : 'ready'}`}>
            {batch.status === 'cancelled' ? '本批已取消' : '导入/预览中'}
          </span>
          <span className="muted">{items.length} 个文件 · {batch.source === 'drop' ? '拖入' : '选择'}</span>
        </div>
        {batch.status === 'active' && (
          <button
            className="cancel-batch-btn"
            data-testid={`cancel-batch-${batch.id}`}
            onClick={() => scanImport.cancelBatch(batch.id)}
            title="取消本批仍在进行的预览；条目保留，可稍后重新选择"
          >取消本批</button>
        )}
      </div>
      {batch.status === 'cancelled' && (
        <div className="batch-cancel-note">
          已取消该批的预览生成（迟到的预览不会进入其他批次）。需要时在下方条目上点【重新预览】再甄别。
        </div>
      )}
      <div className="item-list">
        {items.map((it) => <ScanItemCard key={it.uid} item={it} batchCancelled={batch.status === 'cancelled'} />)}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 队列条目卡片
function ScanItemCard({ item, batchCancelled }: { item: ScanItem; batchCancelled: boolean }) {
  const badge = integrityBadge(item);
  const selected = scanImport.selectedUid === item.uid;
  const canAdopt = item.integrity === 'valid';
  const selectLabel = batchCancelled || item.attempt > 1 ? '重新预览 / 选择' : '选择并预览';
  return (
    <article
      className={`scan-item${selected ? ' selected' : ''}${item.integrity === 'invalid' ? ' invalid' : ''}`}
      data-testid={`scan-item-${item.uid}`}
    >
      <div className="scan-item-head">
        <span className="scan-item-name" title={`${item.name}｜${item.size} B｜${item.uid}`}>{item.name}</span>
        <span className="scan-item-size">{formatMiB(item.size)}</span>
      </div>
      <div className="scan-item-badges">
        <span className={`badge ${badge.cls}`} title={badge.title}>{badge.text}</span>
        {item.info && <span className="badge">{orientationText(item.info.orientation)}</span>}
        {item.meta?.cornerValve && <span className="badge corner-tag">角标 {item.meta.cornerValve}</span>}
      </div>

      <div className="card-preview-row">
        <div className="corner-preview-box" data-testid={`corner-box-${item.uid}`}>
          <PreviewCanvas uid={item.uid} layer="corner" testid={`corner-canvas-${item.uid}`} />
          <div className="corner-status small">{cornerStatusText(item)}</div>
        </div>
        <div className="full-preview-box" title="全图渐进预览">
          <PreviewCanvas uid={item.uid} layer="full" testid={`full-canvas-${item.uid}`} />
          <div className="corner-status small">全图 {item.fullStatus === 'ready' ? '就绪' : item.fullStatus === 'running' ? '出图中' : item.fullStatus === 'cancelled' ? '已取消' : '—'}</div>
        </div>
      </div>

      {item.integrity === 'invalid' && (
        <div className="integrity-reason card-reason" data-testid={`card-reason-${item.uid}`}>{item.integrityReason}</div>
      )}

      <div className="card-timing">
        {item.timing ? (
          <>
            <span>流：{item.timing.flow}</span>
            <span>页角 {item.timing.cornerMs === null ? '…' : `${item.timing.cornerMs}ms`}</span>
            <span>可用 {item.timing.availableMs === null ? '…' : `${item.timing.availableMs}ms`}</span>
            {item.lateDiscarded > 0 && <span className="warn">迟到丢弃 {item.lateDiscarded}</span>}
          </>
        ) : <span className="muted">排队等待解析</span>}
      </div>

      <div className="card-actions">
        <button
          data-testid={`select-item-${item.uid}`}
          onClick={() => scanImport.selectItem(item.uid)}
          title="在上方大预览舞台重新生成页角/全图预览并选为甄别对象"
        >{selectLabel}</button>
        <button
          className="good"
          data-testid={`adopt-item-${item.uid}`}
          disabled={!canAdopt}
          onClick={() => scanImport.adopt(item.uid)}
          title={canAdopt ? '采用该有效原件并打开审阅' : item.integrityReason || '完整性未通过，不能采用'}
        >{item.adopted ? '已采用 · 再次打开' : '采用原件'}</button>
      </div>
    </article>
  );
}
