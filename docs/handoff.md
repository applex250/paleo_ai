# 交接文档：单井井剖面可视化（数据标注 · 预览）

> 接手者（Codex 等）请先读本文，再读 `docs/welllog-cursor-readout.md`（光标读出框的可见曲线集合与性能）。
> 本期工作已提交并推送：`fcc611e feat(welllog): 单井井剖面可视化（预览）` + `3cea2e3 feat(auth): 预置 user1~user5`。
>
> **2026-09 复核**：第 6 节第 1 项「编辑抽屉」**已完成**——`welllog/components/WellLogEditor.tsx` 已接入 `pages/Annotation.tsx`，具备编辑锁 / 心跳 / 自动保存 / 区间增删改与 `finish` 回写。其余待完善项仍有效。本文其余部分已同步校正。

---

## 1. 项目背景

- **仓库**：`applex250/paleo_ai`（main 直推，个人项目）；本地 `F:\paleo_work\AILabeling-main`。
- **定位**：AI 服务底座 Web 平台。已有「数据与样本管理」+「数据标注/编辑」流程（**登录 + 编辑锁 + 四级状态机 + 自动续期**，提交 `639b06f` / `a52a6a6`）。
- **本期新增**：在「数据标注 → 单井数据 → **预览**」抽屉里，做一个 **井剖面（单井柱状图）可视化**，把隔壁桌面工具 `geo-viz-engine`（PySide6/Qt）的井剖面图搬到 web 端。

## 2. 技术栈与硬约束

| 项 | 值 / 说明 |
|---|---|
| 前端 | React 18 + TypeScript（strict）；Vite 5；Tailwind 3（**本地 PostCSS 构建链**，非 CDN） |
| 后端 | Express **:2999**；`node:sqlite`（`DatabaseSync`）；写串行队列 `server/queue.ts` 的 `enqueue` |
| 依赖 | **零新前端依赖**——用项目已有的 `xlsx`(SheetJS)、`lucide-react`；**不引入 ECharts/D3**，渲染用纯 React + SVG |
| importmap | 已移除。`index.html` 不再有 importmap，React/Recharts 等一律走 `node_modules` + Vite 打包（旧版 CDN 与 package.json 版本冲突的问题已不存在） |
| **安全** | `data01/` **已 gitignore**（内含 `metadata.db` 密码哈希 + 大 xlsx + sessions），**绝勿提交**；预置密码 `changeme123`/`12345` 仅占位 |

## 3. 功能点（预览抽屉现状）

入口：`pages/Annotation.tsx` 的 `previewing` 分支 → `<WellLogViewer fileId name />`（全屏只读层，无锁/无心跳/不写后端）。

- **测井曲线白名单解析**（预览与编辑共用 `welllog/transform.ts`）：仅 `CAL/BS/GR/RXO/RT/AC/TNPL/DEN/PE/DT/ZDEN` 中、表头存在且至少有一个有效数值的列；**保持测井 sheet 表头顺序**；`-9999/-999.25` → null。
- **离散曲线**：`离散曲线` sheet 中所有有效数值非保留列（排除井号/深度/TVD/TVDSS/道名/道）；与测井同名时**测井优先**（不论 workbook sheet 顺序）。
- **DT 与 AC、RT 与 RXO 独立列名**，不做别名折叠；`MLR1C/MLR4C` 不会仅因历史别名进入测井集。
- **非曲线轨道收敛**：仅解析 岩性（岩性道）· 组/段（地层单位道）· 微相/亚相/相（文本道）；`DEFAULT_TRACKS` 仅此六条；其它 sheet/道不渲染。
- **右侧曲线选择面板**：勾选主曲线显隐；**横轴范围 `[min,max]` 行内双击编辑**（校验/红闪/Esc）。
- **固定列宽 + 横向滚动**：track 永不被压缩（`effectiveWidth = max(naturalWidth, viewport)`，scale≥1）；**深度尺固定左侧**不随横向滚动。
- **深度交互**：滚轮 = 上下平移；**Ctrl+滚轮 = 缩放**（以光标深度为锚）；拖拽平移；十字光标读深度。
- **列头 ➕ 多曲线叠加**：每道可叠任意副曲线（无独占，同曲线可重复），**同道主+副共享主曲线量程**。
- **列头×2（112px）+ 线型示意**（实/虚/点）。
- **光标数值读出框**：跟随光标，线性插值显示各可见曲线在该深度的值。

## 4. 模块结构（`welllog/`，自包含）

```
welllog/
├── types.ts                 # TS 类型：CurveData/WellLogData/TrackConfig…（移植 models.py+config.py）
├── geo.ts                   # 纯几何：depthToY/yToDepth/niceGridInterval/valueToX(含对数)/
│                            #   downsampleMinMax(先按 null 分段)/buildCurveSegments/segmentsToPath/
│                            #   matchDict/interpAtDepth(二分+线性插值)
├── config.ts                # CURVE_META/CURVE_ALIASES/DISPLAY_RANGES/LOG_CURVES/
│                            #   getDisplayRange(子串查找+min/max)/TRACK_WIDTH/CURVE_FALLBACK_PALETTE/
│                            #   THEME(含 trackHeaderH=112)/DEFAULT_TRACKS(组/段/岩性/微相/亚相/相)/PATTERN 映射表
├── transform.ts             # SheetJS 矩阵→WellLogData（预览/编辑共用）；测井白名单+离散数值列；
│                            #   非曲线仅岩性/组/段/微相/亚相/相；hasTrackData/resolveTrackItems
├── transform.selftest.ts    # transform 收敛自测（npx tsx welllog/transform.selftest.ts）
├── intervalEdits.ts         # 区间编辑纯逻辑：岩性/微相区间的增删改校验与规范化
├── intervalEdits.selftest.ts
├── microPhaseRecommendations.ts  # 亚相→微相推荐
├── faciesColors.selftest.ts
├── useWellLogData.ts        # hook：apiFetch→XLSX.read→transform；按 fileId 模块级缓存
├── patterns.ts              # import.meta.glob('?raw') 取 18 个 SVG→dataURL（<image> 注入，规避命名空间）
├── patterns/*.svg           # 18 个岩性纹样（复制自 geo-viz-engine）
└── components/
    ├── WellLogViewer.tsx        # 只读预览容器 + 工具栏；持有 range/selected/curveRanges/secondaries/menu/cursor
    ├── WellLogEditor.tsx        # ★ 可编辑版：锁/心跳/自动保存/区间增删改/finish（接入 Annotation 的 editing 分支）
    ├── WellLogCanvas.tsx        # 布局(固定深度列+横向滚动)+交互(滚轮/拖拽/十字光标/onCursor)
    ├── CurveSelectionPanel.tsx  # 右侧面板：勾选 + 范围行内编辑
    ├── TrackHeaderDropdown.tsx  # 列头 ➕ 的副曲线下拉（HTML 浮层）
    ├── IntervalEditDialog.tsx       # 单区间编辑弹窗
    ├── IntervalBlockEditDialog.tsx  # 区间块编辑弹窗
    ├── CursorReadout.tsx        # 光标数值读出框
    └── tracks/
        ├── types.ts             # TrackProps（含 curveRange?/onOpenCurveMenu?）
        ├── DepthTrack / CurveTrack / IntervalTrack / LithologyTrack /
        ├── SystemsTractTrack / TextTrack.tsx
```

### 状态与数据流（`WellLogViewer` 为总枢）

```
右侧面板 selected      ┐
列头 ➕ secondaries    ├→ tracks(useMemo) → activeTracks(filter hasTrackData) → Canvas 布局
曲线范围 curveRanges   ┘                        ↓
                                          CurveTrack(共享 curveRange) → CurvePath(React.memo+useMemo)
鼠标移动 → Canvas.onCursor(depth,x,y) → Viewer.cursor → CursorReadout(interpAtDepth × 可见曲线)
```

- **可见曲线集合** = 所有曲线道 `curveNames` 去重 = 右侧主曲线 ∪ 各列副曲线（见 `docs/welllog-cursor-readout.md`）。
- **性能关键**：mousemove 只重算读出框；曲线 `<path>` 因 `React.memo`+`useMemo` 全部跳过（深度区间不变）。

## 5. GeoViz 对齐（参考源 `F:\paleo_work\geo-viz-engine-main`）

GeoViz 是 **Python/PySide6 桌面应用**，其 web 渲染器（ECharts）**源码已丢**（只剩压缩 `web_dist/assets/index.js`）。所以"移植"= **重写渲染器**，但照搬以下（都在 Python 侧，可读）：

| 关注点 | 照搬来源 | 我们的落点 |
|---|---|---|
| 数据模型 | `models.py` | `welllog/types.ts` |
| 几何数学 | `renderer/track_base.py`（depth↔Y、nice 网格）、`curve_track.py`（min/max 降采样、对数 valueToX） | `welllog/geo.ts` |
| display_range | `src/data/loaders.py:256-274`（子串查找 GR/AC/RT/…/CAL，未知→min/max） | `config.getDisplayRange` |
| track 宽度 | `qpainter_builder.py`（曲线 140/深度 60/岩性 80/地层 50；非废弃的 laolong1 ECharts 120） | `config.TRACK_WIDTH` |
| 横向布局 | `qpainter_widget.py`（QScrollArea，min宽=max(natural,viewport)） | `WellLogCanvas` |
| 纹样/颜色 | `pattern_map.py`、`configs/laolong1.py`（LITHOLOGY_MAPPING） | `config.ts` + `patterns/*.svg` |
| 光标读出 | `renderer/overlay.py:_collect_values`（二分+线性插值） | `geo.interpAtDepth` + `CursorReadout` |

## 6. ⚠️ 待完善 / 已知问题（**接手重点**）

按优先级：

1. ✅ **编辑抽屉已完成**（原最大缺口）：`welllog/components/WellLogEditor.tsx`（约 935 行）已接入 `pages/Annotation.tsx` 的 `editing` 分支。能力：
   - 经 `useAnnotationLock` 持有编辑锁 + `useActivityTracker` 活动检测 + 心跳续期；只读降级（`lock.readOnly`）时禁止写操作；
   - 岩性 / 沉积微相区间的增、删、改（`IntervalEditDialog` / `IntervalBlockEditDialog` + `welllog/intervalEdits.ts`）；
   - **自动保存 + 手动保存**：`save()` 只 POST create/delete 的 JSON 增量（绝不上传 xlsx/base64），由服务端持锁队列内的 worker 幂等写回 `<id>.xlsx`；
   - `finish` 提交推进状态机到「已完成」，`exit` 释放锁。
   → 后续可做：曲线值级双向编辑（当前区间为主）、track 拖拽排序。
2. **跨类型曲线叠加的量纲冲突**：同道共享主曲线量程时，把 RT(对数,0.1–2000) 叠进 GR(0–150) 道会让 RT 贴边/出界。→ 可加「每曲线独立量程」或「按曲线自身量程分道」选项。
3. **display_range 用原始 min/max**（与 GeoViz 一致）；未知曲线走数据 min/max。→ 可加「分位稳健量程（5–95%）」开关。
4. **列头 chip 是 SVG 行式**（非 flex-wrap）：副曲线多时截断 `+N`，下拉里看全量。→ 想要更丰富布局可换 `foreignObject`（注意命名空间/裁剪）。
5. **下拉锚点不跟随横向滚动**：`TrackHeaderDropdown` 打开时若横向滚动画布，位置不更新（v1 未处理，关后重开即可）。
6. **CurveSelectionPanel 仍是「色块+名」**：列头已加线型示意，右侧面板未加（可统一）。
7. **未做**：合并/拆分曲线道、track 拖拽排序（GeoViz 有）、SVG 矢量导出（`export_svg`）、多井同步对比（`SyncManager`/`ConnectionOverlay`）。
8. **小优化**：`visibleCurves` 的 `name→CurveData` 用 `.find`（O(C²)，曲线少时无感；曲线上百换 `Map`）；`WellLogCanvas` 未 `React.memo`（mousemove 时其 memo'd 子组件已跳过，影响很小）。
9. **自测**：`npx tsx welllog/transform.selftest.ts`（曲线白名单/离散/非曲线收敛）、`intervalEdits.selftest.ts`、`faciesColors.selftest.ts`；构建用 `npm run build` + `npm run typecheck:server`。

## 7. 运行与验证

```bash
npm install              # 首次
npm run dev:all          # web :5173 + api :2999（concurrently）
npm run build            # tsc + vite build（验证编译）
npm run typecheck:server # 后端 tsc
```

- 登录：`admin / changeme123` 或 `user1~user5 / 12345`。
- 路径：数据标注 → 单井数据 → 某行「预览」。
- **端口占用**（常见坑）：`netstat -ano | grep -E ':2999|:5173' | grep LISTENING` → `taskkill //PID <pid> //F`。
- 数据在 `data01/danjing/*.xlsx`（样本井 HZ19-1-1A，4 份相同副本）。

## 8. 单井 Excel 数据格式（新导入约定）

**导入 UI / 后端**：仅接受 **`.xls` / `.xlsx`**（不再支持 XML 导入）；一井一文件；校验失败返回具体原因，前端按文件名展示。

**必需 sheet**（名可带井号后缀，如 `测井曲线-HZ19`）：

| 分类 | 基名 | 用途 |
|---|---|---|
| measuredCurves | 测井曲线 | 测井白名单曲线 |
| lithology | 岩性道 | 岩性区间 |
| formation | 地层单位道 | 组 / 段（按道名） |
| text | 文本道 | 微相 / 亚相 / 相（按道名） |

**可选 sheet**：`离散曲线` — 全部有效数值非保留列。

- **测井展示白名单**：`CAL, BS, GR, RXO, RT, AC, TNPL, DEN, PE, DT, ZDEN`（表头交集 + 至少一有效数值；保表头序）。
- **DT/AC、RT/RXO** 为独立曲线名；视觉量程可共享语义键，但 **name 不改写**。
- **非曲线仅六轨**：组、段、岩性、微相、亚相、相；砂层组/体系域/层序/岩性描述等不解析、不渲染。
- 格式常量与校验逻辑：`shared/wellWorkbookSchema.ts`（前后端共用）；服务端校验：`server/convertCore.ts`。

## 9. 给 Codex 的切入建议

1. **先跑起来**：`dev:all` → 登录 → 预览，对照本文第 3 节逐项体验。
2. **读代码顺序**：`WellLogViewer.tsx`（状态总枢）→ `WellLogCanvas.tsx`（布局+交互）→ `tracks/CurveTrack.tsx`（多曲线叠加+共享量程+列头➕）→ `transform.ts`（解析）→ `geo.ts`（数学）。
3. **参考文档**：`docs/welllog-cursor-readout.md`（可见曲线集合+性能）、本文件。
4. **GeoViz 只读参考**：`F:\paleo_work\geo-viz-engine-main`（别改它，只对照逻辑；其 web 渲染器是压缩 JS，看 `renderer/*.py` 的 QPainter 实现更清晰）。
5. **最该做的**：第 6 节第 1 项（编辑抽屉接入可编辑版），能把"预览"升级为完整"标注/编辑"闭环。

## 10. 提交历史（baseline）

```
fcc611e feat(welllog): 单井井剖面可视化（预览）     ← 本期
3cea2e3 feat(auth): 预置 user1~user5 账号
a52a6a6 feat: 数据预览（只读）+ 同账号编辑互斥
639b06f feat: 前后端分离 + 数据编辑/标注（编辑锁 + 状态机 + 登录）
bc1be01 Initial commit
```
