# 泵站图册（Pump Station Atlas）

面向泵站班组的浏览器图册，包含两套协同能力：

1. **双窗图纸缩放（既有）**：总览窗沿管线连续缩放/平移，局部窗可固定核对某个阀号；两窗独立、确认记录与图纸/图层一一对应。
2. **扫描件导入甄别（feature-5 新增）**：档案员把扫描 TIFF 拖入图册，**仅在本机读取**；队列逐份解析分块 TIFF，先出可看清页角阀号与方向标签的预览，做完整完整性校验后才开放【采用原件】；支持批次取消、第二批导入与回到第一批重选；迟到预览受代际令牌隔离，截断坏件永远不能成为可用原件。导入全程，现场人员已打开的总览图纸照常缩放且反馈 ≤120 ms。

纯前端 React 18 + TypeScript + Vite 5，无后端、无登录、无上传。

---

## 一、扫描导入队列（feature-5）

### 1. 题目场景与剧本

档案员把扫描件拖进图册，先看清**方向**和**页角阀号**，再决定采用哪份原件；与此同时现场人员已打开的图纸要能照常缩放。演练 `tests/import-drill.mjs` 在 **1024×768 Chromium** 中完整执行：

1. 装载图册、预热并锚定一张已开图纸（`drawing-a / V-1101`），启动全程缩放反馈探针；
2. 导入**第一批** 3 个样本：两份**同名**有效 16000×11000 分块 TIFF（`V-7001` 正向 / `V-7002` 带方向标签 6 需顺时针 90° 校正）+ 一份**后部截断**但开头可出预览的 `V-7003`；
3. 首张有效预览（`b1-a / V-7001`）在 **1.2 s 内**完成页角渲染，并用画布墨迹统计 + 截图人工核对角标可辨；
4. 趁第一批全图预览仍在流式生成时点击【取消本批】；断言批次状态、缓冲冻结与迟到分块丢弃计数；
5. 导入**第二批**（2019 更早旧图 `V-6001`）；断言新批次区块/甄别舞台只显示第二批、色调可区分、第一批迟到预览不串批；
6. 回到第一批，**先选第一张** `b1-a`，记录“预览出现 / 原件可用”时间（flow=`first-select-first`）；
7. **快速跨文件改选** `b1-b`，记录同样两个时间（flow=`quick-reselect`），并断言上一文件在跑预览被代际令牌中断；
8. 真实点击 `b1-b` 的【采用原件】→ 打开全屏原件查看器 → 点【定位页角阀号】，截图确认方向校正后 **V-7002 正向可读**；
9. 断言截断件 C 的采用按钮禁用、API 直接采用被拒、采用台账恰好 1 条且为 `b1-b/V-7002/方向6`；取消批次与截断件均未被接受；
10. 全程缩放探针：原有总览 `wheel → 下一帧绘制` 最大时延 ≤ **120 ms**；浏览器进程树 RSS 相对导入前基线峰值增量 ≤ **230 MiB**。

### 2. 样本语料（脚本可复现生成）

`scripts/generate_sample_tiffs.py` 用 Pillow 绘制画面、用内置最小 TIFF 写入器直接写**小端、未压缩、RGB、512×512 平铺** TIFF（固定随机种子，重复生成内容一致），并产出 `samples/sample-manifest.json` 预言机：

| 预言机 fileId | 路径（samples/ 下） | 大小 | 尺寸(存储) | Orientation | 页角阀号 | 完整性 | 角色 |
| --- | --- | ---: | --- | ---: | --- | --- | --- |
| `b1-a` | `batch1/pack-a/阀位扫描件.tif` | 528.0 MiB（553,654,224 B） | 16000×11000 | 1（正向） | **V-7001** | valid，704 分块 | 第一批有效件①，与 B **同名** |
| `b1-b` | `batch1/pack-b/阀位扫描件.tif` | 528.0 MiB | 16000×11000 | **6（显示顺时针 90°）** | **V-7002** | valid，704 分块 | 第一批有效件②，与 A 同名；规范竖图逆时针 90° 存入，应用按标签校正还原 |
| `b1-c` | `batch1/pack-c/阀位扫描件-后部截断.tif` | 220.0 MiB（由 528 MiB 截断） | 16000×11000 | 1 | V-7003 | **truncated** | IFD 与开头分块完好（可出预览），尾部 TileOffsets/ByteCounts 越界（首个坏块 #293） |
| `b2-old` | `batch2/old/旧版总图-2019.tif` | 288.0 MiB（301,993,408 B） | 12000×8000 | 1 | **V-6001** | valid，384 分块 | 第二批：做旧色调 + “2019 旧版存档”水印的更早旧图 |

两份有效原件均为 **528 MiB ≥ 150 MiB**；A/B 文件名完全相同（位于不同目录），靠页角阀号与方向标签甄别。TIFF 的 `ImageDescription(270)` 写入结构化 `atlasScan` 元数据（fileId/batchId/cornerValve/orientation），界面同时展示“TIFF 描述角标”和**渲染出来的画面角标**（决策以画面为准）。

生成方式（本容器已用 `/opt/python-3.12` 建的 `.venv` + Pillow 13 生成，耗时约 27 s）：

```bash
python3 -m venv .venv
. .venv/bin/activate
pip install pillow -i https://pypi.tuna.tsinghua.edu.cn/simple
npm run generate:samples   # 等价于 .venv/bin/python scripts/generate_sample_tiffs.py
# 或直接：.venv/bin/python scripts/generate_sample_tiffs.py
```

> `samples/` 约 1.6 GiB，已在 `.gitignore` / `.dockerignore` 排除；演练脚本发现 `samples/sample-manifest.json` 缺失时会自动用 `.venv/bin/python`（或 `python3`）调用生成器。

### 3. 实现要点（`src/scan/`）

- **`tiff.ts`**：`BlobRangeReader` 只用 `File.slice(offset,length)` 按区间读头部/IFD/元数据/单个分块，**从不把整文件读入内存**；解析经典 TIFF 标签（256/257/274/322–325 等）；`validateIntegrity` 逐个分块检查 `[offset, offset+count)` 是否落在 EOF 内并实际回读末尾分块——截断件在块 #293 即被判 invalid；`decodeTile` 解码未压缩 RGB 分块；`orientationMatrix` 给出 1/3/6/8 等方向的存储→显示仿射，预览与原件查看器都把旋转写进 Canvas 变换（不能只映射包围盒后原样绘制，否则旋转件的文字仍侧向）；`renderTiffPreview` 页角模式只解显示左上角 5×2 个分块且按离角距离优先、逐块 `yieldToMain`，全图模式渐进铺画。
- **`importQueue.ts`**：批次/条目状态机（`ScanBatch`/`ScanItem`）、单例管理器 + `useSyncExternalStore`；每次导入/选择建立**代际令牌 `RenderToken`**，取消批次或快速改选置位旧令牌，渲染循环在解码后、绘制前检查并计数 `lateDiscarded`，迟到帧绝不绘制；批次与条目缓冲按 uid 隔离，新批次不会写到旧批缓冲；完整性 valid 才允许 `adopt`，拒绝记录入台账；全图渲染全局串行；选择切换无条件取消上一舞台条目；采用后停止队列预览并由查看器接管。
- **`ImportDock.tsx` / `PreviewCanvas.tsx`**：右侧 424 px 固定导入坞（工具栏【扫描导入队列】打开，整窗也支持拖放）；调档单 R-17605 明示目标 `V-7002`；拖放区 + 隐藏 `<input type=file multiple accept=".tif,.tiff">`（演练用 `setInputFiles` 走真实本机文件路径）；批次分组、条目卡片（页角大预览 + 全图小预览、方向/完整性/角标徽章、流耗时、迟到丢弃计数）、取消本批、重新预览/选择、采用按钮（invalid 禁用）、选中大预览舞台、采用台账与拒绝列表、底部计数器。预览像素拷贝走 `onPaint` 事件，不触发整树 React 重渲染。
- **`ScanOriginalViewer.tsx`**：采用后全屏打开的原件审阅器，方向校正后的显示坐标相机，滚轮以光标为中心缩放/拖拽平移，【定位页角阀号】一键框取角标区；分块按需解码，**有界加载器**（并发 3、队列去重、相机移走的过期键跳过、LRU 32 张），且屏幕上分块边长 < 64 px 时只用 600 px 全图兜底——避免“全图适配时 704 块同时解码”的内存风暴（该问题曾使渲染进程 RSS 冲到 1.25 GiB、缩放反馈劣化到秒级，已修复并经诊断对比验证）。
- **`zoomProbe.ts` + `metrics.ts`**：导入全程每 260 ms 向 `.overview-col .tile-wrap` 派发真实 wheel，测量事件到总览 TileView 下一帧 `markFrame` 的时延并给 p95/max/超时统计。
- **`drillApi.ts`**：暴露 `window.__importAtlas`（getState/cancelBatch/selectItem/setPendingFlow/adopt/zoomProbe/canvasStats）供演练与自检，与既有 `window.__atlas` 并列。

### 4. 本地启动

```bash
npm ci                      # 依赖（registry 已配 npmmirror）；Playwright 浏览器见下
npm run generate:samples    # 生成 samples/（见上，需 Pillow；已生成可跳过）

# 开发服务器（推荐用于开发，改 src 后重启 npm run dev；本挂载 inotify 不可靠）
npm run dev                 # http://localhost:5173

# 发布版（演练口径）
npm run build
npm run preview             # http://localhost:8080
```

Docker 一键启动（镜像内安装字体与 Pillow、生成瓦片与扫描样本、构建并由 nginx 托管）：

```bash
docker compose up --build   # http://localhost:8080
```

> 说明：当前验证容器内没有 `docker` CLI/守护进程，因此 Docker 镜像未在本环境实际构建；Dockerfile/compose 已按上述生成器依赖更新，应用本身已用 `npm run build` + `vite preview` + Playwright 实测。

### 5. 测试账号

**本系统是纯前端图册，没有账号/鉴权/后端，打开即用，无需测试账号。** 导入的扫描件只存在于浏览器本机内存与 File 对象中，刷新即清空；采用台账保存在页面会话（React 状态）内。

### 6. 验证方式与实测结果

```bash
# 首次安装 Playwright Chromium（本机已缓存 chromium-1255 / Playwright 1.65.2）
npx playwright install chromium
# 启动发布版后（:8080）：
npm run drill:import        # = node tests/import-drill.mjs
# 可选：ATLAS_URL=http://127.0.0.1:5173 npm run drill:import 打开发开发服务器
```

演练条件：**1024×768 视口、无头 Chromium 159（Playwright 1.65.2 自带 chromium-1255）**；导入为本机 File，不走网络节流；同一脚本内同时跑缩放探针与 RSS 采样（`ps` 统计 Chromium 进程树 RSS，基线为导入前同页面 5 次中位数）。产物：

- `test-results/import-drill-report.json`：全部断言、两个流程的时间记录、缩放样本、RSS 时间线/进程归因、台账/拒绝、计数器、错误；
- `test-results/import-00..10-*.png`：打开图册、首张 V-7001 角标、批次取消、第二批 V-6001、流1/流2 角标、选中舞台、原件全图/页角等截图；
- `test-results/import-drill-report-run1.json` / `import-drill-run1.log`：连续两次正式运行的第一次归档。

**连续两次发布版（`vite preview` :8080，最终构建 `dist/assets/index-BF9f5dW0.js`）均 30/30 断言通过、无页面运行时错误：**

| 指标（阈值） | run1 | run2（`import-drill-report.json`） |
| --- | ---: | ---: |
| 首张有效预览 b1-a 页角出现（≤1200 ms，从导入计） | **415 ms** | **487 ms** |
| 流1 先选第一张 b1-a：预览出现 / 原件可用 | **293 / 26 ms** | **287 / 29 ms** |
| 流2 快速改选 b1-b：预览出现 / 原件可用 | **561 / 24 ms** | **408 / 30 ms** |
| 总览缩放反馈 max / p95（≤120 ms） | 14.1 / 13.7 ms（n=33，0 超限） | **14.1 / 11.6 ms**（n=32，0 超限、0 超时） |
| 浏览器进程树 RSS 增量（≤230 MiB） | **192.6 MiB**（基 496.1 / 峰 688.7） | **207.6 MiB**（基 496.7 / 峰 704.2） |
| 断言 | 30/30 | **30/30** |

关键正确性证据（断言 + 截图 + 台账）：

- 正确原件：采用台账仅 `C01 → b1-b / V-7002 / Orientation=6`；`import-10-viewer-B-corner.png` 中查看器【定位页角阀号】显示**方向校正后正向、可清晰辨认的 V-7002** 与“方向标签 ORIENTATION=6（显示顺时针 90°）· 第一批 B 包”，HUD 显示校正后显示尺寸 11000×16000。
- 取消语义：第一批批次状态 `cancelled`；沉降后三个条目 `paintCount` 冻结（10/12/19，不再写入）；取消/改选共计数迟到丢弃分块；流1 记录在流2 改选后 `aborted=true`。
- 批次隔离：第二批区块只含 `scan-4(b2-old)`、不含 b1-a；导入第二批后甄别舞台 `selectedUid=scan-4`；旧图角标 `V-6001`（471/392 ms）且做旧色调 R−B=31 vs 第一批 A 的 14（Δ=17，像素可区分）。
- 坏文件闸门：b1-c 判 `invalid`，原因“文件后部截断：分块 #293（tile 5,9）数据范围 230430652+786432 超出文件大小 230686720”；其页角预览仍 `ready`（开头可见）；卡片与舞台【采用】按钮 `disabled`；`__importAtlas.adopt(uidC)` 返回 `{ok:false}` 并写入采用拒绝台账。
- 首次开发过程中曾发现方向变换只映射包围盒导致旋转件文字侧向、以及查看器全图适配时 704 块并发解码导致渲染进程 RSS 1.25 GiB / 缩放秒级卡顿；两者均已修复，修复后经 `_diag` 式分阶段 RSS/画布普查与上述两轮正式演练验证（临时诊断脚本已删除）。

既有双窗演练 `npm run drill`（`tests/run-drill.mjs`，8 Mbps/80 ms 节流、缓存禁用、1024×768）在最终构建上回归 **13/13 通过**：总览交互帧间隔 p95 最差 17.3 ms（阈值 50），局部锚定→可辨认首次 244 ms / 回查 393 ms（阈值 1500），进程树 RSS 增量 154 MiB（阈值 260）。

---

## 二、既有双窗管网图册（feature-4，保留能力）

面向泵站班组两人共用平板的浏览器图册：**总览窗**沿管线连续缩放/平移查隔离范围，**局部窗**固定到某个阀位读阀号。两张窗独立工作——总览切到另一张图纸时，已固定的局部窗仍核对原图；只有用户明确让局部“跟随到新图”，且新图该位置阀号已能辨认时才允许确认。

- React 18 + TypeScript + Vite 5；自研多尺度瓦片金字塔（Canvas 2D + LRU + 高/低优先级调度 + 代际令牌）。
- Python 3 + Pillow 生成 3 张 16384×12288 合成图纸（底图/管线两图层 × 8 级 512 px 瓦片，固定种子 17601/17602/17603，字节级可复现），产物在 `public/tiles/`（已提交产物，`npm run generate` 可重建）。
- 三张图含同名阀 `V-2048`（drawing-a 中部 / drawing-b 右下边缘）；drawing-a 的 `V-1101/V-1102` 中心距 220 px，邻近 `V-1103`。
- 操作：总览滚轮以光标为中心缩放、拖拽平移、双击放大、点击阀位送局部窗；局部窗可固定/跟随、切图层、缩放、按“阀体+阀号标签”包围框自动取景；确认记录绑定编号/阶段/图纸/阀号/模式/图层/坐标/选定→可辨认耗时。
- 旧演练剧本（`tests/run-drill.mjs`）：三个紧邻位置 → 跨图边缘同名阀（含“局部未到齐即跨图”）→ 回查 P1；度量帧 p95、局部就绪耗时、资源分阶段统计、进程树内存；产物 `test-results/drill-report.json` 与 `01..07-*.png`。
- 工程约束：瓦片 LRU 90 张（≈90 MiB 解码）、局部锚定 `holdLowPriority()` 让出连接、确认闸门以就绪态锁定按钮、V8 堆上限与 cgroup 1.5 GiB 适配。

## 目录结构

```
.
├── src/
│   ├── App.tsx                # 双窗状态机 + 导入坞/查看器挂载 + window.__atlas
│   ├── tile/store.ts          # HTTP 瓦片 LRU/优先级/限流/代际
│   ├── tile/TileView.tsx      # 多尺度瓦片画布（祖先兜底、rAF）
│   ├── scan/
│   │   ├── tiff.ts            # 本机分块 TIFF 解析/完整性/解码/方向矩阵/渐进渲染/墨迹统计
│   │   ├── importQueue.ts     # 批次-条目状态机、代际令牌、取消/隔离、串行全图、采用台账
│   │   ├── ImportDock.tsx     # 导入队列坞（拖放/批次/卡片/舞台/台账）
│   │   ├── PreviewCanvas.tsx  # 离屏缓冲→可见 canvas 的事件驱动拷贝
│   │   ├── ScanOriginalViewer.tsx # 采用后的原件审阅器（有界分块加载/缩放/页角取景）
│   │   ├── zoomProbe.ts       # 既有图纸 wheel→帧反馈探针（120 ms 口径）
│   │   └── drillApi.ts        # window.__importAtlas 演练句柄
│   ├── metrics.ts geo.ts types.ts main.tsx styles.css
├── scripts/
│   ├── generate_drawings.py      # 双窗 3 图瓦片金字塔
│   └── generate_sample_tiffs.py   # feature-5 四个 TIFF 样本 + sample-manifest.json
├── tests/
│   ├── run-drill.mjs          # 双窗演练（13 断言）
│   └── import-drill.mjs       # 扫描导入演练（30 断言 + 时间/内存/缩放记录）
├── samples/                   # 生成的 1.6 GiB 样本（gitignore，不进构建上下文）
├── public/tiles/             # 双窗瓦片产物
├── Dockerfile docker-compose.yml docker/nginx.conf
└── package.json                # dev/build/preview/generate/generate:samples/drill/drill:import
```

## 本地开发与验证备忘

- 容器内运行时固定：Node 22.14（`/opt/node-22/bin`）、Python 3.12.10（`/opt/python-3.12/bin/python3`，项目 `.venv` 已装 Pillow）；npm 源 `registry.npmmirror.com`、pip 源清华镜像均已配置。
- 本挂载文件系统 inotify 不可靠：改 `src` 后重启 `npm run dev`；发布验证一律用 `npm run build && npm run preview`。
- 所有验证结论均来自本容器内实际执行的命令与 `test-results/` 报告/截图；未执行的 Docker 构建已如实标注。
