pub mod account;
// 账号写操作的跨宿主服务层（E06）：桌面端与 webui 共用一份备注逻辑。
pub mod account_service;
// 账号库「读 → 改 → 写」的事务边界（进程内互斥 + 跨进程乐观校验）—— Qoder / Trae 共用。
// 放在 `account` 之后、`activity` 之前：它只依赖 std，被各账号模块引用。
pub mod accounts_txn;
pub mod activity;
// L0 应用级偏好里**宿主也要读**的那一类（如「关闭窗口是否隐藏到托盘」）——
// 纯渲染层的偏好留在 `localStorage`，别搬进来（见模块头）。
pub mod app_prefs;
// 旧版「会话监听」（P15，已删除）残留 hook 的一次性清理：客户端配置里的
// `... hook --source ...` 若不剔除，每次工具调用都会把本程序拉起来。
pub mod agent_hook_cleanup;
pub mod at_rest;
pub mod auth_file;
// D59 · 自动反向恢复：客户端登出而本机仍有有效材料时，自动写回客户端文件（不启动客户端）。
pub mod auto_restore;
pub mod backup;
pub mod backup_sections;
// P5 §2.2 · 后台任务注册表（`TaskKind` + `TaskSpec` + `TASKS`）—— 两宿主共用的唯一事实来源。
pub mod background;
// P12 T03 · 业务转发的**路径白名单**（本地路由）—— 放在 core 是因为**两侧都要用**：
// `gateway` 拿它做 404 判定，`proxy.rs` 拿它暴露给面板（**避免两侧各写一份**）。
pub mod biz_allowlist;
pub mod cache;
pub mod capability;
pub mod cat;
pub mod catalog;
pub mod checkin;
// 客户端限流可视化（账号 × 模型 × 恢复时刻）—— **纯只读**三表 join。
pub mod client_limits;
// 上游客户端 settings.json 统一托管（读 · 编辑 · 备份 · 恢复 · 差异比对）——
// 覆盖 WorkBuddy/Trae 的 CN/Global 全部程序位，**外科式文本编辑**保留原排版。
pub mod client_settings;
// 账号云同步（WebDAV，手动上传 / 下载）：只同步六个作用域的账号，云端加密存储。
pub mod cloud_sync;
pub mod codebuddy_cli;
pub mod codebuddy_cn_ide;
pub mod config;
pub mod connector;
// Q1 · 诊断包导出（只读、复用备份的凭据剥离键集；不含会话正文与路径）。
pub mod diagnostics;
// E1 · 代理 KPI 台账的只读视图（core 只读 gateway 写的台账，不引入反向依赖）。
pub mod credit_usage;
pub mod credits;
pub mod cst;
// 成长任务中心：任务列表 / 报名 / 行为事件链点亮 / 领奖（纯事件类任务，零对话消耗）。
// 与 `cat`（夜猫子）、`school`（校园季）、`travel`（猫猫旅行）并列且**互不重叠**。
pub mod error_code;
pub mod export_import;
// 按**文件路径**分键的进程内写闸门（备份导入 / 管理面 / 密钥库共用同一把）——
// 与 `accounts_txn` 的分工见模块头：后者管账号库的「整库读改写 + 跨进程重试」。
pub mod file_gate;
pub mod growth_tasks;
pub mod identity;
pub mod proxy_kpi_view;
// JetBrains IDE（IDEA / PyCharm）内 CodeBuddy 插件账号切换（secret-storage.xml）。
pub mod jetbrains;
pub mod memory;
pub mod migrate;
pub mod net;
pub mod oauth;
pub mod official_usage;
// 操作关联日志（E07）：一次写操作的开始 / 阶段 / 收尾共用一个编号。
pub mod operation_log;
pub mod process;
pub mod product;
// P5 §2.5 · WorkBuddy 程序位表（`ProgramSpec` + `ProgramAdapter` trait）—— 表驱动 + 统一操作面。
pub mod programs;
// P12 · C 路（base URL 重定向）的**本地状态** —— 只记标记，**不改任何系统设置**
// （T02 定的是**引导式**：应用只显示要设的 env，由用户手动设；见 `P12-ARCH.md`）。
pub mod proxy;
// Qoder（第三个产品线）：双区账号管理。与 WorkBuddy / Trae 平行，**不复用**彼此的区域表。
pub mod qoder;
pub mod refresh;
pub mod refresh_gate;
pub mod region;
// 统一网关的**模型命名空间**（`wb-cn:` / `trae-global:` 前缀）——
// 派生层由 `Scope::all()` 生成 ⇒ 新增平台时命名空间自动出现；详见模块头。
pub mod gateway_namespace;
pub mod rotate;
// 本工具**自身**的运行日志（纯文本、按日分片；设置页「日志」读它）。
pub mod runtime_log;
pub mod schedule;
pub mod scheduler;
pub mod school;
pub mod session;
// 追加型 jsonl 的尾部窗口读取（token_daily / client_limits 共用的唯一实现）。
pub(crate) mod jsonl_tail;
// Skill 管理（cc-switch 式）：清单 + 启停 + 跨区搬迁 + 本地导入 —— 目录即 SSOT。
pub mod skill;
pub mod switch;
// 每日 Token 记录（账号 × 来源 × 本地日）—— 持久化「今日 Token」，供 UI 展示。
pub mod token_daily;
pub mod token_stats;
pub mod trae;
pub mod travel;
pub mod update;
pub mod upstream;
// VS Code 内 CodeBuddy 扩展（tencent-cloud.coding-copilot）账号切换。
pub mod vscode_cn_inject;
pub mod vscode_ext;
/// VS Code 插件 / CodeBuddy IDE 的**会话仓**（P14 S4a · 只读半）。
pub mod vscode_session;
