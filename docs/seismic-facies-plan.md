> **状态：已实施完成（2026-09 复核）**
> 本文为实施前的设计方案与阶段记录，主体已合入 `main`。**实现细节以代码为准**，本文保留用于追溯决策依据。

# 地震相可视化与标注功能——移植计划与实现说明

> 移植自 `F:\paleo_work\hpAI\PaleolithoSystem`（岩相古地理多模态数据智能标注系统，FastAPI + NumPy + React）。
> 本文档即实现依据（代码注释以 §N 引用本文），记录架构决策、线协议契约与验证结论。

## 0. 范围

移植内容（用户确认三维体视图为最高优先级，允许引入 three.js）：

| 功能 | 来源 | 状态 |
|---|---|---|
| SEG-Y 解析（IBM/IEEE/int16/int8、几何自动探测、散布回退） | `registration/segy.py` + `cube.py` | ✅ §2 |
| 多属性通道（瞬时振幅/频率/相位/相干/带宽/能量/甜度/ln频率） | `attributes.py`（Hilbert） | ✅ §3 |
| 剖面 K-means 无监督分类 + 观察属性建议词（圈相预填） | `cluster.py` | ✅ §4 |
| 受控词表（振幅/连续性/反射结构必填 + 频率/外形可选） | `SEISMIC_FACETS` | ✅ §5 shared |
| 2D 剖面（inline/xline/任意测线，texel-center 契约） | `SectionView.tsx` | ✅ §12 |
| **三维体视图**（三正交可拖动切片 + LUT 换色 + 帷幕剖面） | `Volume3D.tsx` | ✅ §11 |
| 平面图（il/xl 域，剖面重定 + 任意测线绘制） | `MapView.tsx` | ✅ §12（去井位） |
| 矢量标注（点/线/多边形/完备区 + 双置信度 + draft/confirmed） | `SectionAnnotate.tsx` + `annotations_api.py` | ✅ §6/§12 |

未移植（源项目有、本平台无对应数据模型，留作扩展）：

- 层位叠合（SMI .dat）、井轨迹/井震走廊、时深表——平台未定义井位坐标与 TD 数据上传。
- 沉积环境概念级联解释——平台无本体库（ontology）。
- 训练导出（masks.zip/patches.zip）——依赖完备区语义，可在完备区标注积累后按 `training_export.py` 契约补齐。
- 比例锁定（源 G2d）、井标注 interval 逻辑——与剖面标注无关。

## 1. 总体架构

```
浏览器 ── /api/seismic/* ── Express(seismic.ts) ── CubeReader(segyCore.ts) ── data01/seismic-cache/<sha1>/cube.f32
              ↑ 流式上传(.sgy 走 /api/datasets/dizhen 专用分支)
              解析与 K-means 在 worker_threads（seismicCube.worker.ts），剖面读取/属性计算在主线程（单剖面几十 ms）
```

- SEG-Y 解析为一次性任务：`seismic_cubes` 表记录状态（parsing 进度 / ready / error），前端轮询。
- 缓存键 = 文件内容 sha1（`data01/seismic-cache/<sha1>/`），重传同名不同内容不会复用旧体；
  删除地震数据文件时级联删除 cube 行、标注与缓存目录（`deleteFileDatasetScoped`）。
- RBAC：一切查询先 `findFileDatasetScoped('dizhen', name, scope)`，不可见 → 404 隐藏存在性。

## 2. SEG-Y 解析核心（server/segyCore.ts）

- 字节级语义与源项目一致：卷头字段（3217 dt / 3221 ns / 3225 格式码 / 3505 扩展头）、
  道头 115/117/109/215 兜底、dt 推断规则与 segyio 1.9 对齐（矛盾回退 4000μs）。
- `ibmToF32`：尾数（24 位整数）× 2^(4E-280)，位运算精确；尾数全 0 → 0（IBM 硬件语义，不复刻 segyio bug）。
- (il,xl) 字节位候选 [189/193 标准, 9/21, 17/21]：第一个构成规整体的入选；多测线缺道 → 有效道最多的
  散布回退（缺道补零，`meta.scatter=true`）。**二维单测线**：nIl 或 nXl 为 1 即标记
  `dimension='2d'`；道头没有可用 Inline/Crossline（全 0 或整条线复用同一组线号、道数对不上网格）时
  按物理道序回退（`traceOrdered=true`，内部存为 1×nTraces，横向道序 1..N，不覆盖重复线号的道）。
- 两遍按道界对齐分块扫描（A 遍道头探测 / B 遍解码写 cube），不整卷载入内存；`cube.f32`
  形状 [n_il, n_xl, n_samp] 小端 float32，tmp→rename 原子落盘。
- `CubeReader`：inlineSection/xlineSection/timeSlice/pathSection（双线性，逐段等距铺列仅末段含终点）/
  globalClip（中部 slab ~2M 样点分位裁剪，按 pct 缓存）。
- 自测：`npm run test:segy`（87 项：IBM 往返、ns 回退、候选探测、散布、双线性、钳边、幂等，
  及二维单测线有/无 Inline/Crossline 道头、同线号重复道按道序保留）。

## 3. 属性计算（server/seismicAttr.ts）

- 手写 radix-2 FFT + Hilbert 解析信号（DC/Nyquist 权 1、正频率权 2，与 scipy.signal.hilbert 一致）。
- 9 通道与源 `ATTRS` 一致；`signed` 标志决定前端灰阶映射（raw/phase 对称，其余 0..p99）。
- 相似系数相干（5×5 钳边窗）、9 样点滑窗能量（前缀和）。
- 自测：`npm run test:seismic-attr`（16 项：解析信号幅相、瞬时频率≈理论值、相干/能量、有限性）。

## 4. 无监督分类（server/seismicKmeans.ts）

- 特征 = raw/amp/freq/cont 标准化向量；kmeans++ 初始化（mulberry32 确定性种子）+
  子采样 6 万点拟合 + 全图分块预测。
- 逐类统计（amp/freq/cont 均值）+ `_suggest_facets` 建议词（高/中/低振幅、高/中/低频、连续/较连续/断续）。
- 结果缓存 `<cache>/kmeans/<key>.bin|.json`（key = sha1(spec,k,seed)）。

## 5. 受控词表（shared/seismicFacets.ts，前后端共享）

- `SEISMIC_FACETS` 五 facet 与源一致；`SF_REQUIRED = (amplitude, continuity, config)`。
- `checkSeismicFacets(sf, requireAll)`：未知键拒绝、值必须在词表、必填非空——服务端校验与
  前端面板共用同一实现。

## 6. API（server/seismic.ts，挂载 `/api/seismic`，requireAuth）

| 端点 | 说明 |
|---|---|
| `POST /cubes {name}` | 触发解析（幂等：parsing 返回进度、ready 且缓存完好直接复用） |
| `GET /cubes?name=` | 状态轮询：{status: none/parsing/ready/error, progress, meta, error} |
| `GET /info?name=` | il/xl/时间范围、采样、格式（三维视图初始化） |
| `GET /section.bin?name=&il=\|xl=&attr=&fixed=1` | 剖面 int16（§7 线协议） |
| `GET /timeslice.bin?name=&tMs=` | 时间切片 [nIl, nXl] |
| `GET /path_section.bin?name=&points=il,xl;…&attr=` | 任意测线（双线性 + X-Cols-Il/X-Cols-Xl） |
| `GET /section.sgy?name=&il=\|xl=` / `GET /path_section.sgy?name=&points=` | 当前 2D 剖面的 SEG-Y（原始振幅、SEG-Y rev1 IBM 浮点，供标注导出伴生 .sgy） |
| `GET /kmeans.bin?name=&il=\|xl=\|points=&k=&seed=` | uint8 标签 + X-Meta 统计（\u 转义中文） |
| `GET/POST /annotations`、`PATCH/DELETE /annotations/:id` | 标注 CRUD（§6.1） |

DB（db.ts）：`seismic_cubes`（filename, sha1, status, progress, meta, error, …）、
`seismic_annotations`（filename, kind, section JSON, geometry JSON, sf JSON, confidence,
certainty, status, …）+ 索引；写操作走 `enqueue()` 单写者队列。

### 6.1 标注校验（服务端兜底，自测 `npm run test:seismic-anno` 35 项）

- kind ∈ point/line/polygon/roi；点数 point=1、line≥2、polygon≥3、roi=2（对角两点）。
- 非 roi 必填三项词表；certainty ∈ 确定/较确定/存疑，**系统不代填**；status=confirmed 前必填且 PATCH 不得清空。
- 同剖面（sectionKey 相等）完备区矩形不得相交（边贴边允许）。

## 7. 二进制线协议（与源项目逐字段一致）

- 小端 int16、C 序 rows×cols；真实值 = raw × X-Scale（`clip=p99|globalClip, scale=clip/32000`；
  signed=0 时值域 0..32000；NaN→0；全零剖面 clip=1 守护）。
- 响应头：`X-Rows/X-Cols/X-Scale/X-Signed/X-Attr/X-Kind/X-Pos/X-Trace-Axis/X-Time-Axis/X-Cols-Il/X-Cols-Xl/X-Sampling`
  + `Access-Control-Expose-Headers: *`。X-Meta（kmeans 统计）中中文 \u 转义（HTTP 头 latin-1 限制）。

## 8. 上传（server/index.ts §7）

- `.sgy/.segy/.seg` 按扩展名在 `/api/datasets/dizhen` 拦截为**流式写盘 + 字节计数**
  （默认上限 `SEGY_MAX_MB=2048`，超限 413 并清理 .part 临时文件）；非 SEG-Y `next()` 走通用 express.raw 路径。
- 仍登记 `file_dataset(dizhen)`，数据管理页地震数据标签无需改动即可见。
- 地震数据上传仅接受二维/三维 SEG-Y（`.sgy/.segy/.seg`）与剖面图片（`.png/.jpg/.jpeg`）；
  「数据与样本管理 → 地震数据」的工具栏下方与导入选项目弹窗中给出可导入类型提示，文件选择器同白名单过滤。

## 9. 前端结构（seismic/ 模块，仿 welllog/ 自包含布局）

```
seismic/
├── types.ts        # SeismicPanelData / SectionSel / SeismicAnnotation / KmeansResult / SeismicInfo
├── colormaps.ts    # 色标插值表 + 256 级 LUT + renderToCanvas 离屏烘焙 + toIndexR8 + KM_PALETTE（§9 移植）
├── geo.ts          # texel-center 坐标契约（makePanelGeom）+ sectionKey + niceTicks
└── components/
    ├── Volume3D.tsx         # §11 三维体视图
    ├── SectionCanvas.tsx    # 2D 剖面画布 + SVG overlay + 标注绘制/编辑 + HUD
    ├── SectionAttrPanel.tsx # 观察属性面板（词表下拉 + 双置信度 + 保存/确认/删除）
    ├── MapPanel.tsx         # il/xl 平面图（剖面重定 + 任意测线绘制 + 十字线投影）
    └── SectionWorkbench.tsx # 状态枢纽（工具栏 + 2D/3D 切换 + K-means 图例/圈相）
```

- `services/seismic.ts`：`fetchSeismicBin`（X-* 头解析）、状态轮询、kmeans、标注 CRUD（safe 模式）。
- 页面 `pages/SeismicFacies.tsx`（路由 `/seismic`，侧栏「地震相标注」）：数据集列表
  （解析状态徽章 + 进度 + 打开）→ 工作台。
- three.js 为显式引入的第三方依赖（`three-vendor` 独立 chunk 按需加载）；其余仍零 npm 依赖
  （Canvas 2D / SVG 为浏览器原生 API）。
- 注意：`tailwind.config.cjs` 的 content 已加入 `seismic/` 目录（新增前端目录须同步，否则样式类不生成）。

## 10. 坐标契约（显示 ↔ 存储 ↔ 校验三方一致）

- 存储坐标：`pts = [[traceX, twtMs], …]`，traceX = xline 号（il 剖面）/ inline 号（xl 剖面）/ 道序号（path），
  twt 保留 1 位小数。
- texel-center：列 c 中心 ↔ traceAxis[0] + (c-0.5)·step；行 r 中心 ↔ yAxis[0] + (r-0.5)·step
  （`seismic/geo.ts makePanelGeom`，HUD 读值/绘制落点/形状回放共用）。
- 剖面绑定：`sectionKey = il:pos | xl:pos | path:[[il,xl]…]`（前后端各一份同语义实现）。

## 11. 三维体视图（seismic/components/Volume3D.tsx）

- three.js + OrbitControls；`/info` 初始化几何盒（nx=xline 数, nz=inline 数, TY=ns×0.45）+ 测网线框 + 轴标注。
- 切片纹理 = 单通道 R8 归一索引（toIndexR8 行序翻转适配 flipY）+ 片元着色器查 256×1 LUT——
  **换色标只 updateLutTexture（零网络零重传）**；数据 250ms 去抖拉取。
- 按住切片面直接拖动（Raycaster + 面向相机的 dragPlane，松手恢复轨道旋转）；滑杆精确定位。
- 帷幕剖面：store 有 path 时沿折线逐段 PlaneGeometry，UV 重映射到 path_section 纹理列区间
  （半像素居中，列心对齐），顶部洋红指引线；开关只切 visible。

## 12. 2D 剖面与标注交互

- 位图：整幅离屏烘焙（renderToCanvas）→ `drawImage` 视窗裁剪缩放；K-means 类别图
  `globalAlpha=0.38 + imageSmoothing=false` 叠加（硬边界）；DPR 感知。
- 交互：滚轮光标锚定缩放、查看模式拖拽平移、Fit；工具 查看/点/线(双击完成≥2)/面(≥3)/完备区(两点直落库)。
- HUD：`XL/I n · TWT n ms · <属性> <真实值> · 类 n`；十字线经 crosshair 投影到平面图。
- 属性面板：词表下拉（必填*标注）+ 置信度滑块 + 把握度三档（无默认，确认按钮未选时 disabled）+
  备注；K-means「圈相」按类建议预填（反射结构留人工）。
- 已存形状：点=圆、线/面=路径（面填充 0.22），颜色按 id 8 色循环，标签 = sfLabel；点击重开面板编辑。

## 13. 页面接入（v2：并入数据标注页）

入口收敛：地震相标注不再有独立侧栏页（旧 `/seismic` 路由已移除），统一挂在**数据标注页「地震数据」页签**，
管理方式与单井数据完全同构（`seismic/components/SeismicAnnotationTab.tsx`）：

- 列表：项目分组折叠 + 与单井一致的列结构（名称/格式/大小/创建日期/状态/操作）；数据源
  `GET /api/seismic/overview`（文件元数据 + anno_status + cube 解析状态 + 标注统计，单请求聚合；
  parsing 时 2s 轮询）。
- 状态机对齐单井（复用 STATUS_*）：进入标注抽屉 → 2 工作中，退出 → 1 未完成，完成标注 → 3 已完成
  （`PATCH /api/seismic/anno-status {name, status∈1|2|3}`；`file_dataset.anno_status` 列，仅 dizhen 使用）。
  未解析文件附小徽章（未解析/解析中 x%/解析失败）；非 sgy/segy/seg 行禁用标注/预览。
- 操作：预览（只读工作台，mode='view' 隐藏绘制工具与圈相、形状不可点）/ 标注（未解析自动触发解析，
  就绪后进入）/ 导出（按 name 下载）/ 删除（级联清理 cube/标注/缓存）。
- 标注抽屉/预览抽屉：全屏接管，布局对齐单井编辑/预览抽屉（顶栏 退出 + 状态徽章 + 完成标注）。
- **不引入单井的编辑锁/心跳**：剖面标注为逐形状即时保存（无批量未保存窗口），无并发冲突面；
  仅取单井的状态语义与视觉。

## 14. 验证结论（2026-08-23）

- 自测：segyCore 58 / seismicAttr 16 / seismicAnno 35 全通过；`typecheck:server`、`tsc && vite build` 全绿。
- 端到端（独立 DATA_DIR + 真实数据）：
  - 合成小体：上传→解析→剖面对值全对；词表/必填/把握度/ROI 相交/RBAC 404/级联删除全部符合预期。
  - 真实 966MB 体（200P_seismic，411×641×901 @2ms，标准 189/193 规整体）：
    流式上传 3.6s、worker 解析 ~40s、剖面 0.27s、属性通道 0.33s、时间切片 0.48s、
    K-means 首次 0.56s / 缓存 0.24s。
  - 浏览器 UI：登录→列表→工作台→HUD 读值→点标注全流程（入库 + 形状回放）→三维切片渲染
    （像素统计验证灰阶/红白蓝换色）→滑杆拖动→任意测线绘制→3D 帷幕（洋红指引线像素验证）。

## 15. 后续扩展方向

- 层位叠合与井轨迹：需先定义井位坐标/时深数据上传格式（可复用 file_dataset 加类别）。
- 训练导出：按源 `training_export.py` 契约（完备区 → mask/npy + manifest，行列换算与本 §10 契约一致）。
- 比例锁定、多剖面并排、导出图片等 UX 增强。

## 16. 标注导出（地震数据标注结果）JSON 契约 v5：坐标尺度 + 2D 剖面 SEG-Y 对齐

工作台「导出标注数据」把当前剖面成组写入「地震数据标注结果」（`qiepian`）：
`<源名>__<剖面片段>.png`（全幅剖面图）+ `.json`（FeatureCollection + metadata），
SEG-Y 来源剖面另带 `<源名>__<剖面片段>.sgy`（2D 剖面 SEG-Y，图片剖面不生成），
同一剖面再次导出即覆盖。结构与纯函数实现见 `seismic/annoGeoJson.ts`
（自测 `npm run test:seismic-export`）。

**v1 的问题**：metadata 只有首末像素中心值（`traceAxis` / `yAxis`）加一段散文公式，
每像素/每道增量、采样间隔、反向轴方向都得自己推，任意测线的道序号也无法还原成实际线号，
图片剖面丢了配准。**v2 起显式给出坐标尺度**（v1 字段全部保留，旧文件仍可读）：

| 字段 | 含义 |
|---|---|
| `scale.x` / `scale.y` | 单轴尺度：`from`/`to`（首末像素中心的线号/TWT）、`pixels`、`dataSteps`（道数/采样数）、`perPixel`（每像素增量，带符号，负 = 随像素递减）、`perDataStep`（每道/每采样增量）、`toValue{a,b}`（value = a·x + b）、`toPixel{a,b}`（反算） |
| `scale.sampleIntervalMs` | 纵向采样间隔（SEG-Y 即 dt，= \\|`y.perDataStep`\\|） |
| `scale.pixelsPerCol` / `scale.pixelsPerRow` | 1 道 / 1 采样在 PNG 上占的像素跨度（按显示比例重采样时 ≠ 1，取 patch 窗用） |
| `pathColumns` | 任意测线剖面逐道 (Inline, Xline)，来自 `X-Cols-Il`/`X-Cols-Xl` 头；il/xl 剖面的线号由 `traceAxis` 直接给出 |
| `registration` | 图片剖面：配准记录（原图尺寸、标定点、裁切框、边缘轴值）+ 原图像素 → 线号/TWT 的仿射 |
| `sgy` / `sgyInfo` | 配对 2D 剖面 SEG-Y 文件名；`sgyInfo` 给出格式（rev1、大端、IBM float32 码 1）、道头字节位、`traces`/`samplesPerTrace`/`sampleIntervalUs`/`t0Ms`、逐道 `traceColumns`（Inline/Xline）与道序号/采样序号换算公式（均 0-based）；v5 另有 `traceOrdered` / `lineHeaderMode` |

坐标约定不变（GIS 栅格：左上原点，x 向右 y 向下，像素中心在 `i+0.5`）。`metadata.pixelCoord`
里的两步公式与 `scale.*.toValue` 严格等价（自测逐点对拍）；用真实剖面（200P_seismic il 1380）
重新导出，要素像素坐标与 v1 偏差 0.0000 px。前端列表/预览用 `sliceScaleText()` 显示
`1 px = 0.319 Xline · 1.55 ms`；v1 旧文件没有 `scale`，列表与预览都按端点值现算同一尺度
（`resolveExportScale`），因此老数据无需重导也能带尺标。

预览（地震数据标注结果 →「预览」，`SliceExportViewer.tsx`）按同一份尺度画**坐标尺标**：左侧 TWT 轴占位
56 px（与工作台剖面同款刻度/轴名），顶部横轴条（Xline/Inline/道序号，半透明白底）叠在图上；
刻度由 `axisRulerTicks()` 按当前 viewBox 与绘图区尺寸实时换算，缩放/平移后自动重算，光标移动时
左下角给出「线号 · TWT ms」读数（自测保证刻度位置 → 像素 → 物理值可复原）。v1 旧文件由
`resolveExportScale()` 用端点值现算同一尺度，尺标照常显示（与 v2 刻度逐点重合）。

**v3（2D 剖面 SEG-Y）**：导出当前标注数据时，工作台额外调用服务端
`GET /api/seismic/section.sgy?name=&il=|xl=`（任意测线为 `GET /api/seismic/path_section.sgy?name=&points=`）。
服务端从 `CubeReader` 取该剖面的原始振幅（不是浏览器展示用的 int16 量化/99% 裁剪数据），写成单卷
SEG-Y rev1（大端、4 字节 IBM 浮点）：3600 B 卷头 + 每道 240 B 道头 + 每样值 4 B；文本卷头写明来源、
剖面名、道数、采样数、采样间隔与起始时间；道头标准字节位写入 Inline（189–192）/ Crossline
（193–196）、采样数（115–116）、采样间隔（117–118，μs）、延迟（109–110，ms）。任意折线的线号按四舍五入
写入 int32 道头（原始分数值仍见 JSON 的 `pathColumns`/`sgyInfo.traceColumns`）。metadata 增加 `sgy`
字段记录伴生文件名；v4 起另有 `sgyInfo` 把 JSON 与 SEG-Y 严格对齐：

- `sgyInfo.traces = metadata.dataCols` ⇔ SEG-Y 道数；`sgyInfo.samplesPerTrace = metadata.dataRows` ⇔ 每道采样数；
- `sgyInfo.sampleIntervalUs = round(metadata.scale.sampleIntervalMs × 1000)` ⇔ 卷头/道头采样间隔；
  `sgyInfo.t0Ms = round(metadata.yAxis[0])` ⇔ 道头延迟记录时间；
- `sgyInfo.traceColumns.inline/xline[c]` 是 SEG-Y 第 c 道（0-based）的精确 Inline/Xline（il/xl 整数相当于
  `traceAxis` 线性插值；path 为分数线号，道头取整方式见 `traceHeaderRounding`）；
- `sectionCoords=[traceX,twt]` → 道序号/采样序号：il/xl 用
  `(traceX - traceAxis[0]) / scale.x.perDataStep`，path 的 `traceX` 即道序号；
  `twt` 用 `(twt - yAxis[0]) / scale.sampleIntervalMs`，再按需四舍五入到最近样点。

自测用同一份数据/参数写出 SEG-Y 后按上述公式定位道/采样并核对道头与样值；真实四个 `il` 切面的
`sgyInfo` 与 `openSegyHeader` 读出的头、全部 641 道 Inline/Xline 和所有标注顶点的样值已逐项对拍通过。

**v5（二维单测线的 JSON ↔ SEG-Y 对齐）**：二维单测线可能有真实 Inline/Crossline，也可能没有。
为避免把内部虚拟的 `ilines=[1]` / `xlines=[1..N]` 当成真实线号，元数据显式区分两种来源：

- **有真实线号的二维线**（以及三维剖面）：`metadata.traceOrdered=false`，`sgyInfo.traceOrdered=false`、
  `lineHeaderMode='actual'`；`traceColumns` 逐道给出真实 IL/XL，导出的 SEG-Y 道头与其逐道一致。
- **无 Inline/Crossline 道头的二维线**：`metadata.traceOrdered=true`，横轴改称 `道号`（`scale.x.unit='道'`），
  `sgyInfo.traceOrdered=true`、`lineHeaderMode='zero'`、`traceHeaderRounding='none'`，**不输出 `traceColumns`**
  （没有真实线号可写）；导出的 SEG-Y 189–196 字节位清零，文本卷头写明 `2D TRACE-ORDERED PROFILE`，
  道序与源剖面物理道序一致，JSON/SEG-Y 共用 `traceIndex = (traceX - traceAxis[0]) / scale.x.perDataStep`
  与 `sampleIndex = (twt - yAxis[0]) / scale.sampleIntervalMs` 定位。
- 工作台的 `/section.bin` 响应带 `X-Trace-Ordered: 1|0`，导出时写入 JSON；服务端写出器读取同一
  `CubeMeta.traceOrdered`，因此 JSON 的声明与 `.sgy` 文件实际写出必然同源。
- 自测 `npm run test:seismic-2d-export` 真实生成四类二维源文件（无道头 / IL 固定 / XL 固定 / 同线号重复道），
  走完整导入解析 → JSON → `buildSectionSegy` 导出流程，并按 JSON 公式逐道读取导出的 SEG-Y
  校验道头与样值，44 项全部通过。

结果列表与预览页提供 PNG / JSON / SEG-Y 分别下载；删除时同组文件一并删除（图片剖面无原始地震道，
界面显示 SEG-Y 不可用，旧版导出重新导出后补齐）。已标注的 SEG-Y 切面 il 1380 / 1400 / 1442 / 1520
已批量补齐 PNG + JSON(v5) + SEG-Y（各 641 道 × 901 采样，2 ms，2,467,604 B）；自测
`npm run test:segy-write`（写出器/IBM 浮点/道头）与 `npm run test:seismic-export`（元数据与配对）覆盖。

## 17. 二维 SEG-Y 单测线导入

地震数据导入支持三类来源：剖面图片、三维 SEG-Y、二维 SEG-Y（单条测线）。
数据管理页「地震数据」页签给出格式说明，按钮选择器与后端上传路由都按同一白名单校验：
`.sgy / .segy / .seg`、`.png / .jpg / .jpeg`。

- **有 Inline/Crossline 的二维线**：一条轴固定（nIl=1 或 nXl=1）、另一轴随道变化时，
  沿用标准 (il,xl) 探测并按真实线号存为单行/单列网格；`meta.dimension='2d'`，`traceOrdered=false`。
- **没有 Inline/Crossline 的二维线**：道头候选全为无效线号（常见为 0），或整条线复用同一组
  Inline/Crossline 且道数对不上网格时，不再报「无法解读 (il,xl) 网格」，而是按文件中的物理道序
  回退为 1×N 单条剖面（`meta.dimension='2d'`、`traceOrdered=true`、虚拟 `ilines=[1]`、
  `xlines=[1..N]`）；每一道都会被保留，同线号重复道不会互相覆盖。
- **工作台表现**：`GET /api/seismic/info` 返回 `dimension` 与 `traceOrdered`。二维文件只显示一条
  剖面，不显示三维切片按钮与工区平面图；Xline 固定时默认选 Xline 剖面（否则选 Inline 剖面），
  无道头回退时 HUD/轴标题以「道号」显示横轴，避免把虚拟线号误读为真实 Inline/Xline。
- **验证**：`npm run test:segy` 覆盖无道头回退、IL 固定、XL 固定、同线号重复道四种单测线情况；
  二维数据仍可正常标注；导出时 JSON v5 与 2D SEG-Y 按道序/真实线号对齐（无道头时 SEG-Y 的 IL/XL 清零，
  不伪造线号），见 §16 与 `npm run test:seismic-2d-export`。

## 18. 数据标注页：三个页签批量导出

「数据标注」页的三个页签均支持多选批量导出，勾选框统一放在每行最右侧的「选择」列：

- 工具栏/卡片头部提供「全选当前列表」「清空选择」与「批量导出（N）」；未选择时禁用，打包中显示
  「打包中…」并禁用选择，成功后清空选择并提示条数。刷新/切换项目/删除后自动剔除失效选择。
- **单井数据**：勾选要导出的单井数据（按 id 选择，重名数据的复选框标签用 id 区分），
  「批量导出」下载选中数据的 xlsx 原文件 ZIP。服务端接口 `POST /api/datasets/batch/zip`
  `{key:'danjing', ids:[...]}`，逐条走 `getDanjingExportMetaScoped` 项目范围校验；ZIP 内用友好名
  `<名称>.xlsx`，重名时追加 `(<id>)`。
- **地震数据**：勾选要导出的原始地震数据（SEG-Y 或剖面图片），下载原始文件 ZIP。
  同一接口 `{key:'dizhen', names:[...]}`，逐条 `findFileDatasetScoped('dizhen', ...)` 校验；
  ZIP 内为该数据原始文件名。ZIP 流式写出，不在服务端整包装载大 SEG-Y。
- **地震数据标注结果**：接口 `POST /api/seismic/exports/zip`，请求体 `{names: [结果基名]}`。
  每个基名逐文件用 `findFileDatasetScoped('qiepian', filename, scope)` 校验：必须同时存在 PNG + JSON，
  `<基名>.sgy` 存在才加入（图片剖面/旧导出不会伪造 SEG-Y）。ZIP 内每条结果一个独立文件夹：
  `<基名>/<基名>.png`、`.json`，有 SEG-Y 时再带 `.sgy`。
- 两个接口均一次最多 200 条，名称校验拒绝 `..`/斜杠/反斜杠；结果 ZIP 名
  `seismic-annotation-results-YYYYMMDD-HHmmss.zip`，源数据 ZIP 名 `danjing-export-…` / `dizhen-export-…`。
- ZIP 写出器为自研纯 Node 流式实现（`server/zipWrite.ts`，store 不压缩、UTF-8 文件名、ZIP32）：
  先计算 CRC32/大小（用于 `Content-Length`），再以异步生成器流式输出本地头 + 数据 + 中央目录 + EOCD，
  不把整包或大 SEG-Y 载入内存；总内容超过 4GB 返回 413 并提示分批选择。结果与源数据下载共用
  `server/zipDownload.ts` 的 `sendZipDownload`。
- 验证：`npm run test:zip-write`（28 项：CRC32 标准向量、UTF-8 名称、内存/磁盘条目、中央目录、
  长度一致、非法路径与 ZIP32 上限）；页面端到端实际在三个页签分别导出：
  单井 2 条 xlsx、ZIP 2 条；地震 4 个原始文件（含 SEG-Y/PNG/XML）、ZIP 4 条；
  标注结果「1 条带 SEG-Y + 1 条图片剖面（无 SEG-Y）」、ZIP 5 个文件。解包校验每个条目 SHA-256 与源文件一致；
  勾选框均位于最右列，空选择/未知数据/非法名称等接口校验返回 400/404/400；全选 39/5/6 条与清空选择状态正常。
