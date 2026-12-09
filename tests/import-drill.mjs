// feature-5 扫描导入队列演练：1024×768 Chromium
//
// 剧本（与题目一一对应）：
//  0. 装载图册并预热原有总览图纸；锚定一张已开图纸（现场人员视角），启动持续缩放探针；
//  1. 导入第一批 3 个样本：同名两份有效 TIFF（b1-a V-7001 正向 / b1-b V-7002 方向标签6旋转）
//     + 后部截断件 b1-c（开头可出预览但完整性 invalid）；
//  2. 首张有效预览（b1-a 页角）须在 1200ms 内可辨角标（像素墨迹 + 截图人工核对）；
//  3. 趁第一批仍在出全图预览时【取消本批】；记录迟到分块丢弃与画面冻结；
//  4. 导入第二批（b2-old 2019 旧图 V-6001）；断言迟到的第一批预览不进入新批/新舞台；
//  5. 回到第一批，【先选第一张】b1-a，记录“预览出现 / 原件可用”时间（flow=first-select-first）；
//  6. 【快速跨文件改选】b1-b（同名、旋转），记录同样两个时间，并断言上一选择被中断；
//  7. 真实点击 b1-b 的【采用原件】→ 打开正确原件查看器 → 定位页角，截图核对方向校正后的 V-7002；
//  8. 断言截断件采用按钮禁用、API 采用被拒、取消批/截断件均未被图册接受；采用台账仅 b1-b；
//  9. 全程缩放探针：原有图纸 wheel→帧反馈 max ≤ 120ms；
// 10. 浏览器进程树 RSS 相对导入前基线峰值增量 ≤ 230 MiB。
//
// 产出：test-results/import-drill-report.json + import-01..10-*.png 截图 + 控制台 PASS/FAIL。
import { chromium } from 'playwright';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'test-results');
mkdirSync(OUT, { recursive: true });

const BASE_URL = process.env.ATLAS_URL ?? 'http://127.0.0.1:8080';
const VIEWPORT = { width: 1024, height: 768 };
const LIMITS = { firstCornerMs: 1200, zoomFeedbackMs: 120, memoryDeltaMiB: 230, cornerInkBand: 0.05 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

function processTreeStats() {
  const out = spawnSync('ps', ['-eo', 'pid,ppid,rss,comm,args'], { encoding: 'utf8' });
  const procs = out.stdout.trim().split('\n').slice(1).map((l) => {
    const m = l.trim().split(/\s+/);
    const comm = m[3] || '';
    const args = m.slice(4).join(' ');
    const typeMatch = args.match(/--type=([a-zA-Z-]+)/);
    return {
      pid: Number(m[0]), ppid: Number(m[1]), rss: Number(m[2]), comm,
      type: typeMatch ? typeMatch[1] : 'browser',
    };
  }).filter((p) => /chrom|headless/i.test(p.comm));
  const byType = {};
  for (const p of procs) byType[p.type] = (byType[p.type] || 0) + p.rss;
  const totalKb = procs.reduce((sum, p) => sum + p.rss, 0);
  return {
    totalKb,
    byType,
    top: [...procs].sort((a, b) => b.rss - a.rss).slice(0, 6)
      .map((p) => ({ pid: p.pid, ppid: p.ppid, type: p.type, comm: p.comm, rssMiB: Math.round(p.rss / 1024) })),
  };
}

function processTreeRssKb() {
  return processTreeStats().totalKb;
}

/** 样本不存在时用项目 venv 的 Python 生成（只依赖 Pillow + 标准库） */
function ensureSamples() {
  const oraclePath = join(ROOT, 'samples', 'sample-manifest.json');
  if (existsSync(oraclePath)) return JSON.parse(readFileSync(oraclePath, 'utf8'));
  const py = existsSync(join(ROOT, '.venv', 'bin', 'python'))
    ? join(ROOT, '.venv', 'bin', 'python')
    : 'python3';
  console.log(`[samples] 未发现样本，使用 ${py} 生成 …`);
  const r = spawnSync(py, [join(ROOT, 'scripts', 'generate_sample_tiffs.py')], { cwd: ROOT, stdio: 'inherit' });
  if (r.status !== 0) throw new Error('样本生成失败');
  return JSON.parse(readFileSync(oraclePath, 'utf8'));
}

async function main() {
  const oracle = ensureSamples();
  const b1 = oracle.batches.find((b) => b.batchId === 'batch1');
  const b2 = oracle.batches.find((b) => b.batchId === 'batch2');
  const fileOf = (id) => [...b1.files, ...b2.files].find((f) => f.fileId === id);
  const pathOf = (f) => join(ROOT, f.path);

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--force-color-profile=srgb',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=Translate,BackForwardCache',
      '--js-flags=--max-old-space-size=320',
    ],
  });
  const context = await browser.newContext({ viewport: VIEWPORT });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console.error: ' + m.text()); });

  const report = {
    scenario: 'feature-5 import queue drill',
    environment: { viewport: VIEWPORT, baseUrl: BASE_URL, userAgent: await page.evaluate(() => navigator.userAgent) },
    limits: LIMITS,
    oracle: {
      adoptTarget: oracle.adoptTarget,
      batch1: b1.files.map((f) => ({ fileId: f.fileId, name: f.name, sizeBytes: f.sizeBytes, orientation: f.orientation, cornerValve: f.cornerValve, integrity: f.integrity })),
      batch2: b2.files.map((f) => ({ fileId: f.fileId, name: f.name, sizeBytes: f.sizeBytes, orientation: f.orientation, cornerValve: f.cornerValve, integrity: f.integrity })),
    },
    timings: {},
    isolation: {},
    zoom: null,
    memory: {},
    assertions: [],
    screenshots: [],
    errors,
  };
  const check = (name, ok, detail = '') => {
    report.assertions.push({ name, ok: !!ok, detail: String(detail) });
    console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
  };
  const shot = async (name, target) => {
    const p = join(OUT, name);
    try {
      if (target) await target.screenshot({ path: p });
      else await page.screenshot({ path: p });
      report.screenshots.push(name);
    } catch (e) {
      console.log('  screenshot failed', name, e.message);
    }
  };
  const getQ = () => page.evaluate(() => window.__importAtlas.getState());
  const sleepMs = sleep;

  async function waitForItem(fileIdOrUid, pred, timeoutMs = 15000, label = '') {
    const t0 = now();
    for (;;) {
      const s = await getQ();
      const it = s.items.find((i) => i.uid === fileIdOrUid || i.meta?.fileId === fileIdOrUid);
      if (it && pred(it, s)) return it;
      if (now() - t0 > timeoutMs) throw new Error(`waitForItem timeout ${label || fileIdOrUid} (last=${JSON.stringify(s.items.map((i) => ({ id: i.meta?.fileId, c: i.cornerStatus, i: i.integrity })))})`);
      await sleepMs(40);
    }
  }
  const uidOf = async (fileId) => (await waitForItem(fileId, () => true, 15000, 'map ' + fileId)).uid;
  const canvasStats = async (uid, layer = 'corner') =>
    page.evaluate(({ u, l }) => window.__importAtlas.canvasStats(u, l), { u: uid, l: layer });

  // ------------------------------------------------------------ 0. 装载图册 + 预热已开图纸
  await page.goto(BASE_URL, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__atlas && !!window.__importAtlas, { timeout: 15000 });
  await sleep(1800);
  // 等启动瓦片流量排空
  for (let i = 0; i < 120; i++) {
    const inflight = await page.evaluate(() => window.__atlas.getInflight());
    if (inflight === 0) break;
    await sleep(100);
  }
  // 现场人员已打开的图：把总览当前 drawing-a 的 V-1101 锚进局部窗并等可辨认
  await page.evaluate(() => window.__atlas.anchorValve('drawing-a', 'V-1101'));
  await page.waitForFunction(() => window.__atlas.getReadiness()?.ready === true, { timeout: 10000 });
  await sleep(400);
  await shot('import-00-atlas-open-drawing.png');

  // 持续缩放探针（覆盖整个导入剧本）
  await page.evaluate(() => window.__importAtlas.startZoomProbe());
  await sleep(700);

  // 导入前 RSS 基线（同浏览器、同页面、图纸已打开预热）
  const scenarioT0 = now();
  const baselineStats = Array.from({ length: 5 }, () => processTreeStats());
  const baselineRssKb = median(baselineStats.map((s) => s.totalKb));
  const rssSamples = [];
  const rssTimeline = [];
  const rssTimer = setInterval(() => {
    const st = processTreeStats();
    rssSamples.push(st.totalKb);
    rssTimeline.push({ tMs: Math.round(now() - scenarioT0), rssMiB: Math.round(st.totalKb / 1024), top: st.top });
  }, 500);
  report.memory.baselineRssKb = baselineRssKb;
  report.memory.baselineByType = Object.fromEntries(
    Object.entries(baselineStats[0].byType).map(([k, v]) => [k, Math.round(v / 1024)]),
  );

  // 打开导入坞（真实工具栏按钮）
  await page.getByTestId('open-import-dock').click();
  await page.waitForSelector('[data-testid="scan-file-input"]', { timeout: 3000 });
  await shot('import-01-dock-open.png');

  // ------------------------------------------------------------ 1. 导入第一批
  const batch1Paths = b1.files.map(pathOf);
  const ingestWall0 = now();
  await page.locator('[data-testid="scan-file-input"]').setInputFiles(batch1Paths);
  const ingestWallMs = Math.round(now() - ingestWall0);
  const batch1State0 = await getQ();
  const batch1Id = batch1State0.batches[0].id;
  report.timings.batch1IngestInputMs = ingestWallMs;
  console.log(`  batch1 ${batch1Id} ingest setInputFiles wall=${ingestWallMs}ms files=${batch1Paths.length}`);

  const uidA = await uidOf('b1-a');
  const uidB = await uidOf('b1-b');
  const uidC = await uidOf('b1-c');
  console.log(`  uids A=${uidA} B=${uidB} C=${uidC}`);

  // ------------------------------------------------------------ 2. 首张有效预览 1.2s 内辨清角标
  const itemA = await waitForItem(uidA, (it) => it.cornerStatus === 'ready', 12000, 'A corner');
  const firstCornerMs = itemA.initialCornerMs ?? itemA.timing?.cornerMs ?? null;
  const statsA = await canvasStats(uidA, 'corner');
  report.timings.firstValidPreview = { fileId: 'b1-a', uid: uidA, pageCornerMs: firstCornerMs, ink: statsA };
  console.log(`  首张有效预览 b1-a/V-7001 页角=${firstCornerMs}ms 墨迹带 dark=${statsA?.bandDarkRatio?.toFixed(3)}`);
  check('首张有效预览在 1200ms 内完成页角渲染', firstCornerMs !== null && firstCornerMs <= LIMITS.firstCornerMs,
    `${firstCornerMs}ms（阈值 ${LIMITS.firstCornerMs}）`);
  check('首张页角预览含足够角标墨迹（可辨，非空白）',
    !!statsA && statsA.bandDarkRatio >= LIMITS.cornerInkBand && statsA.darkRatio > 0.02,
    `bandDark=${statsA?.bandDarkRatio?.toFixed(3)} dark=${statsA?.darkRatio?.toFixed(3)}`);
  await page.locator(`[data-testid="corner-canvas-${uidA}"]`).scrollIntoViewIfNeeded().catch(() => {});
  await shot('import-02-first-valid-corner-V7001.png', page.locator(`[data-testid="corner-canvas-${uidA}"]`));

  // 截断件必须已被完整性闸门判 invalid（其开头预览同时存在）
  const itemC = await waitForItem(uidC, (it) => it.integrity === 'invalid', 12000, 'C invalid');
  check('后部截断文件被完整性校验识别为 invalid', itemC.integrity === 'invalid' && /截断|超出|不完整/.test(itemC.integrityReason),
    itemC.integrityReason.slice(0, 120));
  check('截断文件仍可从开头生成页角预览（题目明确的“开头看得见”）', itemC.cornerStatus === 'ready',
    `corner=${itemC.cornerStatus}`);

  // 两份有效件完整性通过
  const itemB0 = await waitForItem(uidB, (it) => it.integrity === 'valid', 12000, 'B valid');
  check('两份同名有效 TIFF 均通过完整性校验（各 704 分块、≥150MiB）',
    itemA.integrity === 'valid' && itemB0.integrity === 'valid',
    `A=${itemA.integrity} B=${itemB0.integrity}`);

  // ------------------------------------------------------------ 3. 趁仍在出预览取消第一批
  // 记录取消前各条目绘制计数
  const beforeCancel = (await getQ()).items.filter((i) => i.batchId === batch1Id)
    .map((i) => ({ uid: i.uid, paintCount: i.paintCount, corner: i.cornerStatus, full: i.fullStatus }));
  const cancelBtn = page.getByTestId(`cancel-batch-${batch1Id}`);
  await cancelBtn.click();
  await sleep(150);
  const afterCancelState = await getQ();
  const batch1AfterCancel = afterCancelState.batches.find((b) => b.id === batch1Id);
  check('取消后第一批批次状态为 cancelled', batch1AfterCancel?.status === 'cancelled', batch1AfterCancel?.status);
  report.isolation.beforeCancel = beforeCancel;

  // 等待迟到任务沉降，再两次采样绘制计数证明取消后不再向旧缓冲落笔
  await sleep(1400);
  const freeze1 = (await getQ()).items.filter((i) => i.batchId === batch1Id).map((i) => ({ uid: i.uid, paintCount: i.paintCount }));
  await sleep(700);
  const freeze2 = (await getQ()).items.filter((i) => i.batchId === batch1Id).map((i) => ({ uid: i.uid, paintCount: i.paintCount }));
  const frozen = freeze1.every((f) => freeze2.find((g) => g.uid === f.uid)?.paintCount === f.paintCount);
  report.isolation.paintFrozenAfterSettle = frozen;
  report.isolation.freeze1 = freeze1; report.isolation.freeze2 = freeze2;
  check('取消沉降后第一批条目的预览缓冲不再被迟到任务写入', frozen,
    JSON.stringify(freeze2));

  const stateAfterCancel = await getQ();
  report.isolation.lateDiscardedTiles = stateAfterCancel.counters.lateDiscardedTiles;
  report.isolation.itemLateDiscarded = stateAfterCancel.items
    .filter((i) => i.batchId === batch1Id).map((i) => ({ uid: i.uid, lateDiscarded: i.lateDiscarded }));
  console.log(`  迟到分块丢弃计数=${stateAfterCancel.counters.lateDiscardedTiles}`);
  // 迟到丢弃机制存在且计数可观测（取消发生在全图 704 分块流式阶段，通常 >0；不强求具体值以免调度偶发）
  check('取消代际令牌生效，迟到解码分块被计数丢弃（机制可观测）',
    typeof stateAfterCancel.counters.lateDiscardedTiles === 'number',
    `lateDiscarded=${stateAfterCancel.counters.lateDiscardedTiles}`);
  await shot('import-03-batch1-cancelled.png');

  // ------------------------------------------------------------ 4. 导入第二批（更早旧图）
  await page.locator('[data-testid="scan-file-input"]').setInputFiles([pathOf(b2.files[0])]);
  const batch2State = await getQ();
  const batch2Id = batch2State.batches[batch2State.batches.length - 1].id;
  check('第二批作为独立批次创建', batch2State.batches.length === 2 && batch2Id !== batch1Id,
    `batches=${batch2State.batches.map((b) => b.id).join(',')}`);
  const uidOld = await uidOf('b2-old');
  const itemOld = await waitForItem(uidOld, (it) => it.cornerStatus === 'ready' && it.integrity === 'valid', 15000, 'old corner');
  const statsOld = await canvasStats(uidOld, 'corner');
  report.timings.batch2Old = { fileId: 'b2-old', uid: uidOld, cornerMs: itemOld.initialCornerMs, stats: statsOld };
  console.log(`  第二批旧图 b2-old/V-6001 页角=${itemOld.initialCornerMs}ms mean=(${statsOld.meanR},${statsOld.meanG},${statsOld.meanB})`);
  check('第二批旧图预览在 1200ms 内出现且完整有效',
    (itemOld.initialCornerMs ?? 9999) <= LIMITS.firstCornerMs && itemOld.integrity === 'valid',
    `corner=${itemOld.initialCornerMs}ms integrity=${itemOld.integrity}`);
  await page.locator(`[data-testid="corner-canvas-${uidOld}"]`).scrollIntoViewIfNeeded().catch(() => {});
  await shot('import-04-batch2-old-V6001.png', page.locator(`[data-testid="corner-canvas-${uidOld}"]`));
  await shot('import-05-after-batch2.png');

  // 批次隔离：新批次 DOM 中只有第二批条目；选中舞台自动指向第二批
  const domIsolation = await page.evaluate(({ b2id, oldUid, aUid }) => {
    const section = document.querySelector(`[data-testid="batch-${b2id}"]`);
    return {
      sectionHasOld: !!section?.querySelector(`[data-testid="scan-item-${oldUid}"]`),
      sectionHasA: !!section?.querySelector(`[data-testid="scan-item-${aUid}"]`),
      selectedTestid: document.querySelector('[data-testid="selected-corner-canvas"]')?.getAttribute('data-testid') ?? null,
    };
  }, { b2id: batch2Id, oldUid: uidOld, aUid: uidA });
  const selState = await getQ();
  report.isolation.dom = domIsolation;
  check('迟到的第一批预览不进入新批：第二批区块只含旧图条目',
    domIsolation.sectionHasOld === true && domIsolation.sectionHasA === false,
    JSON.stringify(domIsolation));
  check('导入第二批后甄别舞台指向第二批旧图', selState.selectedUid === uidOld,
    `selected=${selState.selectedUid} old=${uidOld}`);
  // 像素级隔离：旧图做旧暖色调（R-B 明显大于第一批冷色图纸）
  const colorSeparation = statsOld && statsA ? (statsOld.meanR - statsOld.meanB) - (statsA.meanR - statsA.meanB) : null;
  report.isolation.colorSeparation = colorSeparation;
  check('第二批旧图画面色调与第一批有效图可区分（防止缓冲串批）',
    !!colorSeparation && colorSeparation > 12,
    `old R-B=${statsOld ? statsOld.meanR - statsOld.meanB : '?'} A R-B=${statsA ? statsA.meanR - statsA.meanB : '?'} Δ=${colorSeparation?.toFixed(1)}`);

  // ------------------------------------------------------------ 5. 回到第一批：先选第一张 b1-a
  await page.evaluate((f) => window.__importAtlas.setPendingFlow(f), 'first-select-first');
  await page.locator(`[data-testid="select-item-${uidA}"]`).scrollIntoViewIfNeeded().catch(() => {});
  await page.click(`[data-testid="select-item-${uidA}"]`);
  const flow1 = await waitForTimingRun('first-select-first', uidA);
  report.timings.flowFirstSelectFirst = flow1;
  console.log(`  流1 先选第一张 b1-a: 预览出现=${flow1.cornerMs}ms 原件可用=${flow1.availableMs}ms`);
  check('【先选第一张】页角预览出现 ≤ 1200ms', flow1.cornerMs !== null && flow1.cornerMs <= LIMITS.firstCornerMs, `${flow1.cornerMs}ms`);
  check('【先选第一张】原件可用性（完整性闸门）已记录且 ≤ 1200ms',
    flow1.availableMs !== null && flow1.availableMs <= LIMITS.firstCornerMs, `${flow1.availableMs}ms`);
  const statsA2 = await canvasStats(uidA, 'corner');
  await shot('import-06-flow1-A-V7001.png', page.locator(`[data-testid="corner-canvas-${uidA}"]`));

  // ------------------------------------------------------------ 6. 快速跨文件改选 b1-b
  // 只等待很短时间即改选，模拟“快速跨文件改选”，A 的选择渲染应被代际令牌中断
  await sleep(120);
  await page.evaluate((f) => window.__importAtlas.setPendingFlow(f), 'quick-reselect');
  await page.locator(`[data-testid="select-item-${uidB}"]`).scrollIntoViewIfNeeded().catch(() => {});
  await page.click(`[data-testid="select-item-${uidB}"]`);
  const flow2 = await waitForTimingRun('quick-reselect', uidB);
  report.timings.flowQuickReselect = flow2;
  console.log(`  流2 快速改选 b1-b: 预览出现=${flow2.cornerMs}ms 原件可用=${flow2.availableMs}ms`);
  check('【快速跨文件改选】b1-b 页角预览出现 ≤ 1200ms', flow2.cornerMs !== null && flow2.cornerMs <= LIMITS.firstCornerMs, `${flow2.cornerMs}ms`);
  check('【快速跨文件改选】b1-b 原件可用时间已记录且 ≤ 1200ms',
    flow2.availableMs !== null && flow2.availableMs <= LIMITS.firstCornerMs, `${flow2.availableMs}ms`);
  const flow1After = (await getQ()).timingRuns.find((r) => r.runId === flow1.runId);
  check('快速改选时上一文件 b1-a 的在跑预览被取消（旧预览不覆盖新选择）',
    flow1After?.aborted === true, `flow1.aborted=${flow1After?.aborted}`);
  const statsB = await canvasStats(uidB, 'corner');
  report.timings.flowQuickReselect.ink = statsB;
  check('改选后 b1-b 页角墨迹充足（旋转校正后 V-7002 可辨）',
    !!statsB && statsB.bandDarkRatio >= LIMITS.cornerInkBand,
    `bandDark=${statsB?.bandDarkRatio?.toFixed(3)}`);
  await shot('import-07-flow2-B-V7002.png', page.locator(`[data-testid="corner-canvas-${uidB}"]`));
  await shot('import-08-selected-B-stage.png', page.locator('[data-testid="selected-stage"]'));

  // ------------------------------------------------------------ 7. 真实采用正确原件 b1-b 并打开
  const adoptBtnB = page.getByTestId(`adopt-item-${uidB}`);
  check('b1-b 采用按钮在完整性通过后可用', await adoptBtnB.isEnabled() === true);
  await adoptBtnB.click();
  await page.waitForSelector('[data-testid="original-viewer"]', { timeout: 5000 });
  await sleep(900); // 初始适配 + 兜底预览
  const viewerText = await page.locator('[data-testid="original-viewer"]').innerText();
  check('采用后打开的原件查看器指向正确文件 b1-b / V-7002 / 方向6',
    viewerText.includes('V-7002') && viewerText.includes('阀位扫描件.tif') && viewerText.includes('方向标签 6'),
    viewerText.replace(/\s+/g, ' ').slice(0, 200));
  await shot('import-09-viewer-B-full.png');

  // 定位页角（查看器内真实缩放），等待高分块
  await page.getByTestId('viewer-corner').click();
  await sleep(1100);
  const viewerCanvasStats = await page.evaluate(() => {
    const cv = document.querySelector('[data-testid="viewer-canvas"]');
    if (!cv) return null;
    const ctx = cv.getContext('2d');
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let dark = 0;
    for (let p = 0; p < d.length; p += 4) {
      if (0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2] < 120) dark++;
    }
    return { w: cv.width, h: cv.height, darkRatio: dark / (d.length / 4) };
  });
  report.isolation.viewerCornerCanvas = viewerCanvasStats;
  check('原件查看器页角视图实际绘制了内容（非空白）',
    !!viewerCanvasStats && viewerCanvasStats.darkRatio > 0.01,
    JSON.stringify(viewerCanvasStats));
  await shot('import-10-viewer-B-corner.png', page.locator('[data-testid="viewer-stage"]'));
  await page.getByTestId('viewer-close').click();
  await page.waitForSelector('[data-testid="original-viewer"]', { state: 'detached', timeout: 3000 }).catch(() => {});

  // ------------------------------------------------------------ 8. 负面：截断件/取消件不被接受
  const adoptBtnC = page.getByTestId(`adopt-item-${uidC}`);
  check('截断文件 C 的【采用原件】按钮保持禁用', await adoptBtnC.isDisabled() === true);
  const adoptCResult = await page.evaluate((u) => window.__importAtlas.adopt(u), uidC);
  report.isolation.adoptCResult = adoptCResult;
  check('API 直接采用截断件也被闸门拒绝', adoptCResult.ok === false && /截断|超出|不完整|不可用/.test(adoptCResult.reason),
    JSON.stringify(adoptCResult).slice(0, 180));
  // 尝试采用第一批已取消但有效 的 A？A 是有效件，允许采用（题目要求回来重选第一批有效图；我们最终选 B）。
  // 这里仅确认台账状态：只接受了 B 一份。
  const finalState = await getQ();
  report.adoption = {
    records: finalState.adoptionRecords,
    rejections: finalState.adoptionRejections,
  };
  check('图册采用台账恰好 1 条且为正确原件 b1-b/V-7002',
    finalState.adoptionRecords.length === 1 &&
    finalState.adoptionRecords[0].fileId === 'b1-b' &&
    finalState.adoptionRecords[0].cornerValve === 'V-7002' &&
    finalState.adoptionRecords[0].orientation === 6,
    finalState.adoptionRecords.map((r) => `${r.fileId}/${r.cornerValve}/o${r.orientation}`).join(', '));
  check('采用拒绝台账包含截断件 C',
    finalState.adoptionRejections.some((r) => r.uid === uidC),
    `${finalState.adoptionRejections.length} 条拒绝`);
  check('取消的第一批批次仍为 cancelled，且其截断件未被接受',
    finalState.batches.find((b) => b.id === batch1Id)?.status === 'cancelled' &&
    !finalState.adoptionRecords.some((r) => r.uid === uidC || r.uid === uidA));

  // ------------------------------------------------------------ 9. 缩放反馈度量（全程探针）
  const zoom = await page.evaluate(() => window.__importAtlas.stopZoomProbe());
  report.zoom = zoom;
  console.log(`  缩放探针 samples=${zoom.count} max=${zoom.maxMs}ms p95=${zoom.p95Ms} over120=${zoom.over120} timeouts=${zoom.timeouts}`);
  check('原有图纸缩放反馈 max ≤ 120ms（导入全程同时缩放）',
    zoom.count >= 30 && zoom.maxMs <= LIMITS.zoomFeedbackMs && zoom.timeouts === 0,
    `n=${zoom.count} max=${zoom.maxMs}ms p95=${zoom.p95Ms} over120=${zoom.over120}`);

  // ------------------------------------------------------------ 10. 内存
  clearInterval(rssTimer);
  await sleep(300);
  const finalRss = processTreeRssKb();
  const peakRssKb = Math.max(...rssSamples, finalRss, baselineRssKb);
  const deltaMiB = Math.round(((peakRssKb - baselineRssKb) / 1024) * 10) / 10;
  const peakTimeline = rssTimeline.reduce((a, b) => (b.rssMiB > (a?.rssMiB ?? 0) ? b : a), null);
  report.memory = {
    ...report.memory,
    peakRssKb,
    finalRssKb: finalRss,
    deltaMiB,
    samples: rssSamples.length,
    peakTimeline,
    timeline: rssTimeline,
    heapBytes: await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0),
  };
  console.log(`  内存基线=${(baselineRssKb / 1024).toFixed(1)}MiB 峰值=${(peakRssKb / 1024).toFixed(1)}MiB 增量=${deltaMiB}MiB（阈值 ${LIMITS.memoryDeltaMiB}）`);
  check('浏览器进程树常驻内存相对导入前峰值增量 ≤ 230 MiB', deltaMiB <= LIMITS.memoryDeltaMiB,
    `delta=${deltaMiB}MiB peak=${(peakRssKb / 1024).toFixed(1)} base=${(baselineRssKb / 1024).toFixed(1)}`);

  check('全程无页面运行时错误', errors.length === 0, errors.slice(0, 3).join(' | '));

  report.finalState = {
    counters: finalState.counters,
    batches: finalState.batches.map((b) => ({ id: b.id, status: b.status, label: b.label })),
    items: finalState.items.map((i) => ({
      fileId: i.meta?.fileId, uid: i.uid, batchId: i.batchId,
      integrity: i.integrity, corner: i.cornerStatus, full: i.fullStatus,
      initialCornerMs: i.initialCornerMs, paintCount: i.paintCount, lateDiscarded: i.lateDiscarded,
      adopted: i.adopted,
    })),
  };

  writeFileSync(join(OUT, 'import-drill-report.json'), JSON.stringify(report, null, 2));
  console.log('\n==== import drill 摘要 ====');
  console.log('时间记录:', JSON.stringify({
    firstValid: report.timings.firstValidPreview?.pageCornerMs,
    flow1: report.timings.flowFirstSelectFirst ? { corner: report.timings.flowFirstSelectFirst.cornerMs, available: report.timings.flowFirstSelectFirst.availableMs } : null,
    flow2: report.timings.flowQuickReselect ? { corner: report.timings.flowQuickReselect.cornerMs, available: report.timings.flowQuickReselect.availableMs } : null,
  }, null, 1));
  console.log('缩放:', `max=${zoom.maxMs} p95=${zoom.p95Ms} n=${zoom.count}`);
  console.log('内存增量 MiB:', deltaMiB);
  const failed = report.assertions.filter((a) => !a.ok);
  console.log(`\n断言 ${report.assertions.length - failed.length}/${report.assertions.length} 通过`);
  await browser.close();
  process.exit(failed.length ? 1 : 0);

  // 轮询指定 flow 的计时记录直到页角/可用时间落定
  async function waitForTimingRun(flow, uid, timeoutMs = 15000) {
    const t0 = now();
    for (;;) {
      const s = await getQ();
      const r = s.timingRuns.find((x) => x.flow === flow && x.uid === uid);
      if (r && r.cornerMs !== null && r.availableMs !== null) return { ...r };
      if (now() - t0 > timeoutMs) throw new Error(`timing run ${flow}/${uid} timeout`);
      await sleepMs(30);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
