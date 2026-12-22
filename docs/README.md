# docs/ 文档地图

**这里是文档的唯一入口。** 找不到东西时先看这张表，不要靠翻目录。

`docs/` 按**生命周期**分区，不按文件类型：**会跟着代码一起改的**放 `specs/`，**改完就封存的**放 `history/`，**给使用者的**放 `guides/`。

| 目录 | 里面是什么 | 会不会更新 |
|:--|:--|:--|
| [`guides/`](guides/) | 怎么装、怎么开发、客户端怎么接网关 | 跟着版本更新 |
| [`policies/`](policies/) | 许可与免责声明（README 引用它们） | 极少 |
| [`specs/`](specs/) | 现行架构与决策：改代码前该读的依据 | **随代码一起改** |
| [`history/`](history/) | 已完结的一次性报告：审计、探针、外部调研、旧方案 | **只读，不再改** |
| [`prototype/`](prototype/) | 可点原型 + JSDOM 校验套件（门禁读这里的文件） | 新增交互先进这里 |
| [`releases/`](releases/) | 每版人工措辞的发布说明（`gen-release-notes.mjs` 约定路径） | 每版一篇 |
| [`images/`](images/) | README 与文档用的截图（浅/深两套）；`brand/logo.png` 是**图标生成源图**（可编辑源为 `brand/logo.svg`），`brand/tray-mark.png` 是托盘符号源图；`scripts/gen-icons.mjs` 默认读这两份 | 换 UI / 换 logo 时更新 |

---

## 按任务找文档

| 我要做的事 | 先读 |
|:--|:--|
| 本地跑起来 / 出安装包 / 发版 | [`guides/DEVELOPMENT.md`](guides/DEVELOPMENT.md) |
| 用 Docker 部署服务端 | [`guides/DOCKER.md`](guides/DOCKER.md) |
| 服务器上没有客户端，怎么登录 / 能不能开网关 | [`specs/CLIENTLESS-AUTH-PLAN.md`](specs/CLIENTLESS-AUTH-PLAN.md) |
| 改善 Trae 切换可靠性、自动保存和重建确认 | [`specs/trae-parity-design.md`](specs/trae-parity-design.md) §12；一次检查后的确认流程与剩余人工验收见 [`CLIENTLESS-AUTH-PLAN.md §2.1`](specs/CLIENTLESS-AUTH-PLAN.md) |
| 把 Codex / Claude Code / 其它客户端接到网关 | [`guides/GATEWAY-CLIENT-INTEGRATION.md`](guides/GATEWAY-CLIENT-INTEGRATION.md) |
| 改网关（路由 / 换号 / 错误信封 / 命名空间） | [`specs/UNIFIED-GATEWAY-ARCH.md`](specs/UNIFIED-GATEWAY-ARCH.md) + [`specs/P11-ARCH.md`](specs/P11-ARCH.md) + [`specs/P12-ARCH.md`](specs/P12-ARCH.md) |
| 改前端某个页面 | [`specs/PLAN.md`](specs/PLAN.md) 对应 §3.x + 该期 `P*-ARCH.md` |
| 加一个可自动完成的成长任务 / 改事件链 | [`specs/GROWTH-TASKS.md`](specs/GROWTH-TASKS.md) |
| 新增一个平台 / 产品线 | [`specs/P5-ARCH.md`](specs/P5-ARCH.md) + [`specs/UNIFIED-GATEWAY-ARCH.md`](specs/UNIFIED-GATEWAY-ARCH.md) §11 |
| 改账号库的读写 / 续期回写 / 软删除 | [`specs/ACCOUNTS-TXN.md`](specs/ACCOUNTS-TXN.md)（**写路径必须进事务**） |
| 用词拿不准（region / scope / 作用域…） | [`specs/VOCABULARY.md`](specs/VOCABULARY.md)（**冻结，不许自创**） |
| 想知道某功能当初为什么这么做 | [`specs/DECISIONS.md`](specs/DECISIONS.md)（D1–D63） |
| 继续做工程收敛（测试、模块拆分、接口、诊断、发布） | [`specs/PLAN.md §9`](specs/PLAN.md#9-工程收敛实施计划2026-12-09)（E01–E10，已交付；人工发布验收待补） |
| 加新交互（先原型、后代码） | [`prototype/`](prototype/) → `index.html` 可直接打开 |
| 查这版改了什么 | [`releases/`](releases/) |

---

## `specs/` — 现行架构与决策

这些是**活的**文档：代码里大量注释直接引它们作为设计依据（`P5-ARCH.md §2.3` 这种引用是真的会去查的）。**改行为时同步改这里，别让它变成谎话。**

### 总纲

| 文档 | 内容 | 状态 |
|:--|:--|:--|
| [`PLAN.md`](specs/PLAN.md) | 架构与交互重构总方案 v2.8；§9 工程收敛实施计划（E01–E10，文件、依赖、验收、估算） | 现行 · P0–P16 已落地（P9/P15 于 2026-11-24 下线）；§9 实施完成（E01–E10 已交付；人工发布验收待补） |
| [`DECISIONS.md`](specs/DECISIONS.md) | 决策清单 D1–D63，逐条有结论 | 现行 · 已拍板 |
| [`VOCABULARY.md`](specs/VOCABULARY.md) | 词汇表（P0 冻结）。**新代码只许用「新词汇」** | 现行 · 冻结 |
| [`COVERAGE-REPORT.md`](specs/COVERAGE-REPORT.md) | 原型 112 条行为 vs 真实应用的覆盖度实测 | 现行 · 随原型更新 |
| [`ACCOUNTS-TXN.md`](specs/ACCOUNTS-TXN.md) | 账号库写事务：并发丢更新 / 跨进程覆盖 / 容错读抹库的收敛与使用纪律 | 现行 · 2026-10-28 落地 |
| [`P5-P12-TASKS.md`](specs/P5-P12-TASKS.md) | P5–P12 的执行级任务清单 | 现行 |
| [`UPDATE-NOTES-ARCH.md`](specs/UPDATE-NOTES-ARCH.md) | 升级前说明弹窗（版本内容）：四阶段交互、数据契约、发布侧产出与切片口径 | 现行 · 2026-10-17 落地 |

### 分期架构（P3–P15）

| 文档 | 内容 |
|:--|:--|
| [`P3-ARCH.md`](specs/P3-ARCH.md) | 用量图表四视图（原「概览今日用量摘要」部分已于 2026-10-28 随概览页移除而作废） |
| [`P4-ARCH.md`](specs/P4-ARCH.md) | 账号详情抽屉 + 卡片瘦身 + 程序位常显 |
| [`P4-MIGRATION-ARCH.md`](specs/P4-MIGRATION-ARCH.md) | 跨作用域迁移向导（三步抽屉） |
| [`P4-TOOLBAR-ARCH.md`](specs/P4-TOOLBAR-ARCH.md) | 搜索 / 排序 / 分组 / 卡片·表格视图 |
| [`P5-ARCH.md`](specs/P5-ARCH.md) | 后端收敛：`ProductSpec` + 命令面参数化 + 网关宿主泛化 |
| [`P6-ARCH.md`](specs/P6-ARCH.md) | 加速器：⌘K 命令面板 / 撤销 toast / 首次引导（作用域快捷键已移除） |
| [`P7-ARCH.md`](specs/P7-ARCH.md) | 全局备份与恢复（envelope 契约） |
| [`P8-ARCH.md`](specs/P8-ARCH.md) | 会话工作台（树 / 关联图 / 状态筛选） |
| [`P9-ARCH.md`](specs/P9-ARCH.md) | 桌面悬浮窗（独立窗口 + 托盘 + 只读订阅）—— **已下线 2026-11-24，仅存档** |
| [`P9-KEYBOARD-CHECKLIST.md`](specs/P9-KEYBOARD-CHECKLIST.md) | 悬浮窗键盘可达性手测清单 —— **已下线 2026-11-24，仅存档** |
| [`P10-ARCH.md`](specs/P10-ARCH.md) | 网关接入与模型自动识别（三级来源 / 三陷阱） |
| [`P11-ARCH.md`](specs/P11-ARCH.md) | 模型禁用与接入说明；错误信封按类别分流 |
| [`P12-ARCH.md`](specs/P12-ARCH.md) | 请求代理与无缝切号（改走本地路由） |
| [`P12-SPIKE-RESULTS.md`](specs/P12-SPIKE-RESULTS.md) | P12 技术可行性结论（A/C 两路出局的过程记录） |
| [`P13-REFERENCE-PARITY.md`](specs/P13-REFERENCE-PARITY.md) | 参考实现对齐：把可纳入的能力排进期次 |
| [`P14-TASKS.md`](specs/P14-TASKS.md) | 会话跨客户端 + 关联表升级（取证版任务拆分） |
| [`P15-SPIKE-RESULTS.md`](specs/P15-SPIKE-RESULTS.md) | 外部 Agent 会话监听 spike 结论 —— **已下线 2026-11-24，仅存档** |
| [`GROWTH-TASKS.md`](specs/GROWTH-TASKS.md) | 成长任务中心：客户端指纹矩阵 / 逐任务判据 / 点亮→回读→领奖流程 |

### 产品线与平台

| 文档 | 内容 |
|:--|:--|
| [`UNIFIED-GATEWAY-ARCH.md`](specs/UNIFIED-GATEWAY-ARCH.md) | 统一网关：单入口 + 命名空间模型（含新增平台契约 §11） |
| [`UNIFIED-GATEWAY-UI.md`](specs/UNIFIED-GATEWAY-UI.md) | 统一入口的交互规格：三张卡 / 状态矩阵 / 危险动作分档 |
| [`KEY-PERMISSION-UI-DESIGN.md`](specs/KEY-PERMISSION-UI-DESIGN.md) | 密钥访问权限管理（issue #76）：每把 Key 的配额与账号白名单，数据契约见 §6–§8 |
| [`QODER-PLATFORM.md`](specs/QODER-PLATFORM.md) | Qoder 平台事实与建模决策 |
| [`QODER-INTEGRATION-PLAN.md`](specs/QODER-INTEGRATION-PLAN.md) | Qoder 集成的模块 / 接口 / 依赖梳理 |
| [`trae-parity-design.md`](specs/trae-parity-design.md) | Trae / Qoder 对齐 WorkBuddy；§11 账号界面修复；§12 切换可靠性、一次检查与显式重建确认（已实现，9 项专项验证通过；12-12 部分真机确认及剩余边界见 `CLIENTLESS-AUTH-PLAN.md` §2.1） |
| [`trae-parity-matrix.md`](specs/trae-parity-matrix.md) | Trae 差距矩阵与需求池（带 `文件:行号` 证据） |

### 专题方案（已落地，保留作设计依据）

| 文档 | 内容 | 状态 |
|:--|:--|:--|
| [`MODEL-LIMIT-PROBE-PLAN.md`](specs/MODEL-LIMIT-PROBE-PLAN.md) | 账号池 × 模型限流探测的完整方案 | **已落地**（`model_probe.rs` + `probe_start/status/cancel`；Trae 只探测不回填） |
| [`POOL-PICK-EXCLUDE-PLAN.md`](specs/POOL-PICK-EXCLUDE-PLAN.md) | 账号池选号 Bug + 「排除账号」方案 | **已落地**（2026-10-17；三平台排除入口 + 选号修复） |
| [`CLIENTLESS-AUTH-PLAN.md`](specs/CLIENTLESS-AUTH-PLAN.md) | 无客户端部署（issue #62）；§2.1 本机重建、确认流程及分列的真机 / 隔离验证记录 | 12-12 补 LF 重建、真实保存、注入缓存选择性清理、Tauri 最小窗口普通 / 保存确认、未保存编辑取消保护、手动保存文件重开后保留及两账号对话；自然旧库缓存、V4 自然续期与并发 / 重新授权等边界待验，保持实验性 |

---

## `history/` — 只读历史

**这里的文档不再维护。** 它们记录「当时怎么想的 / 当时实测发现了什么」，结论已经被 `specs/` 吸收或推翻。要改行为别照这里抄。

| 文档 | 为什么在历史区 |
|:--|:--|
| [`overview.md`](history/overview.md) | 2026-10-09 的多区域 + 网关改造总览，已被 README 与 `specs/` 取代 |
| [`ia-redesign-proposal.md`](history/ia-redesign-proposal.md) | v1 信息架构方案，被 `specs/PLAN.md`（v2）取代 |
| [`ia-prototype.html`](history/ia-prototype.html) | v1 方案的静态原型，体验请用 [`prototype/index.html`](prototype/index.html) |
| [`GAP-ANALYSIS.md`](history/GAP-ANALYSIS.md) | 2026-10-04 的差距快照，P0–P16 落地后大部分判定已过期 |
| [`MODEL-IDENTITY-ARCH.md`](history/MODEL-IDENTITY-ARCH.md) | 已被 `specs/UNIFIED-GATEWAY-ARCH.md` 取代（同日改走命名空间） |
| [`ALIGN-2026-10-10.md`](history/ALIGN-2026-10-10.md) | 原型 ↔ 实现 14 项差异，**已全部处理完毕** |
| [`VISUAL-ALIGN-2026-10-10.md`](history/VISUAL-ALIGN-2026-10-10.md) | 视觉 1:1 对齐的改造记录，已完结 |
| [`UNIFIED-GATEWAY-UX-REVIEW.md`](history/UNIFIED-GATEWAY-UX-REVIEW.md) | 统一网关交互体检，建议已吸收 |
| [`perf-audit-2026-09-24.md`](history/perf-audit-2026-09-24.md) | 性能审计报告（代码注释仍引它作为「为什么这么改」的证据） |
| [`perf-audit-2026-09-24-review.md`](history/perf-audit-2026-09-24-review.md) | 上者的逐条复核（第二遍） |
| [`trae-login-materialize-probe-2026-09-29.md`](history/trae-login-materialize-probe-2026-09-29.md) | 探针实测：账号库凭据无法忠实写入 Trae 客户端 |
| [`trae-import-without-login-2026-11-13.md`](history/trae-import-without-login-2026-11-13.md) | 逆向调研：`account`/`iCubeServerData` 两个缺口可解，导入账号可免重新登录（待真机验证 E1–E3） |
| [`reference-changexbc-workbuddy-switch.md`](history/reference-changexbc-workbuddy-switch.md) | 外部同产品实现的调研记录 |
| [`reference-workbuddy-manager.md`](history/reference-workbuddy-manager.md) | 外部同栈项目的调研记录 |
| [`CLEANUP-2026-10-13.md`](history/CLEANUP-2026-10-13.md) | 上一轮工作区清理报告（含当时的引用扫描证据） |
| [`upstream-triage-2026-11-02.md`](history/upstream-triage-2026-11-02.md) | 上游 254 提交的分流结论：挑了哪 17 个、哪些要手工移植、哪些明确不取 |
| [`upstream-merge-closure-2026-11-02.md`](history/upstream-merge-closure-2026-11-02.md) | 本轮合并的收尾记录：收尾判据、69 个提交覆盖了什么、剩余项为何不做、以后从哪起 |

---

## `prototype/` — 原型与校验套件

| 文件 | 用途 |
|:--|:--|
| `index.html` | 可直接双击打开的交互原型（多视图演示） |
| `buddy-switch-prototype.html` | 单文件原型（视觉基准，`check:scope` 会读它） |
| `demo-app.js` `demo-data.js` `demo.css` | 原型的逻辑 / 演示数据 / 样式 |
| `verify-*.cjs` | JSDOM 驱动的原型行为校验（`verify-behaviors.cjs` 是 112 条断言那一套） |

> ⚠️ **`scripts/check-scope-registry.cjs` 会直接读这里的文件**（不是注释引用）。改名或移动必须同步改脚本，否则门禁红。

---

## `releases/` — 发布说明

| 文档 | 内容 | 状态 |
|:--|:--|:--|
| [`v2026.12.221758.md`](releases/v2026.12.221758.md) | 本次发布：统一三平台积分刷新节奏、Qoder 账号页与积分页共享额度视图缓存、Trae 自动识别本机登录账号与首屏引导优化 | 发布版本（2026-12-22） |
| [`v2026.12.221205.md`](releases/v2026.12.221205.md) | 上一发布版本：Trae 运行中自动收敛旧快照、切换进度统一由页头状态条呈现、Qoder 用量与额度修正、备份导出脱敏、Release 资产精简与下载指引 | 已发布 |
| [`v2026.12.202010.md`](releases/v2026.12.202010.md) | 上一发布版本：WorkBuddy 切换收敛为统一确认框、用量页刷新语义与口径修正、网关密钥台账与统一网关加固 | 已发布 |
| [`v2026.12.191502.md`](releases/v2026.12.191502.md) | 上一发布版本：移除客户端限流台账、Skill 管理与客户端设置托管，精简通用设置、备份恢复与作用域快捷键 | 已发布 |
| [`v2026.12.171745.md`](releases/v2026.12.171745.md) | 上一发布版本：网关配置保存与请求日志设置调整、备份恢复重试、签到与用量修复、账号界面精简 | 已发布 |
| [`v2026.12.111744.md`](releases/v2026.12.111744.md) | 上一发布版本：Trae 失效恢复守卫与确认保护、WorkBuddy 兼容与回滚；12-12 实机验收和后续改进 | 已发布；重建保持实验性 |
| [`v2026.12.111611.md`](releases/v2026.12.111611.md) | 前一验收版本：Trae 重建与确认简化、旧库缓存清理、设备取钥容错、WorkBuddy 5.13 兼容及回滚改进 | 旧版验收记录，未发布；后续验收使用 `v2026.12.111744` |

---

## 新文档放哪（四条规则）

1. **先问「它会不会跟着代码一起变」**：会 → `specs/`；不会（一次性结论、审计、调研、旧方案）→ `history/`；是给人上手用的步骤 → `guides/`。
2. **文件名说清性质**：一次性文档带日期（`xxx-2026-10-17.md`）；分期架构用 `P{n}-ARCH.md` / `P{n}-TASKS.md`；不要出现 `notes.md`、`tmp.md`、`新文档.md`。
3. **首段必须有状态行**（一行 `>` 引用即可）：
   - `specs/` → `> 状态：现行（YYYY-MM-DD）` / `待拍板` / `实施中`
   - `history/` → `> 状态：只读历史（不再更新）` + 一句「被谁取代 / 已完结」
4. **新增文档后回来更新本文件的表格。** 索引和文件不同步，比没有索引更坏。
