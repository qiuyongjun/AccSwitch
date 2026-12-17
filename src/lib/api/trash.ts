/**
 * `trash` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { demoModeEnabled, demoUnavailableMessage } from "../demo-mode";
import { t } from "../i18n";
import { scopeOf } from "../scope";
import { call, isWebui, normalizeAccountMeta, regionArg } from "./core";
import type { Scope } from "../scope";
import type { AccountMeta, AccountRecord, AccountTokenTodayResponse, AutoBackupConfig, AutoBackupEntry, BackupConflictPolicy, CacheCategoryId, CacheClearResult, CacheScanReport, ClientLimitsResponse, CopyResult, ExtClientId, ExtCopyItem, ExtCopyResponse, ExtDiffResponse, ExtSessionsResponse, ExtSyncResponse, GatewayTokenTrend, ImportPreview, ImportPreviewAccount, ImportResult, ImportSummary, MigrateResult, OAuthPollResult, OAuthStartResult, Region, RuntimeLogClearResult, RuntimeLogQuery, RuntimeLogsResponse, Session, SessionReplicaResponse, SwitchConfig, SwitchResult, SyncConfigView, SyncSessionReplicaItem, SyncSessionReplicaResponse, SyncUploadResult, TrashList, UnifySessionReplicaItem, UnifySessionReplicaResponse } from "../types";

// ---------------------------------------------------------------------------
// P5 §2.7 · 回收站 4 命令（**全新命令**，非参数化、无别名）
// ---------------------------------------------------------------------------
//
// 与既有「平台专属 wrapper」不同：回收站对 WB / Trae **同构**（列 / 恢复 / 永久删除 / 清空），
// 且**按 scope 隔离**（`wb-cn` 与 `trae-global` 互不可见）。故这里统一收 `Scope`，由调用方
// （账号页工具栏）传入**当前作用域**。scope 非法时后端 4xx（fail-closed，§2.7 硬约束 1）。

/** 读取某作用域的回收站（按删除时间倒序，最新在前）。 */
export function accountTrashList(scope: Scope): Promise<TrashList> {
  return call<TrashList>("account_trash_list", { scope });
}

/** 从回收站恢复账号（`key` 取自 `TrashEntry.key`）。 */
export function accountRestore(scope: Scope, key: string): Promise<{ ok: boolean }> {
  return call("account_restore", { scope, key });
}

/** 永久删除回收站条目（**唯一不可逆步**，调用方须先走 danger 二次确认 Dialog）。 */
export function accountPurge(scope: Scope, key: string): Promise<{ ok: boolean }> {
  return call("account_purge", { scope, key });
}

/** 清空某作用域回收站（**不可逆**），返回被删除的条数（供二次确认明示条数）。 */
export function accountTrashClear(scope: Scope): Promise<{ ok: boolean; removed: number }> {
  return call("account_trash_clear", { scope });
}

export function oauthStart(region?: Region): Promise<OAuthStartResult> {
  return call("oauth_start", region ? { region } : undefined);
}

export function oauthStatus(loginId: string, region?: Region): Promise<OAuthPollResult> {
  return call<OAuthPollResult>("oauth_status", { loginId, ...regionArg(region) }).then((poll) =>
    poll.result ? { ...poll, result: normalizeAccountMeta(poll.result) } : poll,
  );
}

export function importLocal(region?: Region): Promise<{ ok: boolean; account: AccountMeta }> {
  // P5 T03：改调参数化命令 `accounts_import_local`（`scope` 决定平台与区域）。旧 `import_local`
  // 保留为别名（见 `ALIASES`），桌面端仍登记、webui 仍路由。
  return call<{ ok: boolean; account: AccountMeta }>("accounts_import_local", {
    scope: scopeOf("workbuddy", region ?? "cn"),
  }).then((result) => ({ ...result, account: normalizeAccountMeta(result.account) }));
}

/**
 * 只读扫描数据目录的各类缓存体积（**不清任何东西**）。
 *
 * 与 `src-tauri/src/commands.rs::cache_scan` / `server::api_cache_scan` 一一对应；
 * 无 `scope` 参数 —— `~/.buddy-switch` 是全局单目录。
 */
export function cacheScan(): Promise<CacheScanReport> {
  return call<CacheScanReport>("cache_scan");
}

/**
 * 按类别清除缓存（**不可逆**）。
 *
 * 返回 `{ freedBytes, errors[] }`：**部分失败必须原样带回**，页面据此区分
 * 「全清干净」与「清了但有几项失败」—— 一律报成功就是在骗用户。
 */
export function cacheClear(categories: CacheCategoryId[]): Promise<CacheClearResult> {
  return call<CacheClearResult>("cache_clear", { categories });
}

/**
 * 粘贴授权凭据（issue #62，无客户端部署）。
 *
 * 服务器 / 容器里没有客户端目录，「从本机导入」无从读起；把另一台机器上
 * `auth/workbuddy-desktop-ai.info` 的内容整段粘过来即可入库。
 *
 * 只接 WorkBuddy：另两家各有专用入口（Qoder 粘贴 PAT、Trae 粘贴 JWT）。
 * 后端对这两家返回**明确指引**而不是静默失败。
 */
export function accountsPasteCredential(
  scope: Scope,
  text: string,
): Promise<{ ok: boolean; account: AccountMeta }> {
  return call<{ ok: boolean; account: AccountMeta }>("accounts_paste_credential", {
    scope,
    text,
  }).then((result) => ({ ...result, account: normalizeAccountMeta(result.account) }));
}

export function exportAccounts(
  accountIds: string[],
  scope?: Scope,
): Promise<{ ok: boolean; accounts: AccountRecord[] }> {
  // P5 T03：改调参数化命令 `accounts_export`（`scope` 决定平台与区域）。旧 `export_accounts`
  // 保留为别名（见 `ALIASES`），桌面端仍登记、webui 仍路由。
  //
  // ⚠️ 2026-10-15：参数由 `region` 升为 `scope` —— 三个平台的账号库互不相通，
  // `region` 只能表达 WB/Trae 的区域轴，Qoder 的 `qoder-cn` 与 WB 的 `cn` 会撞车。
  // 缺省仍是 `wb-cn`（旧调用点未传时行为不变）。
  return call("accounts_export", { scope: scope ?? scopeOf("workbuddy", "cn"), accountIds });
}

/** 桌面端：把完整记录写入用户选择的路径（系统保存对话框产物）。 */
export function exportAccountsToPath(
  accountIds: string[],
  path: string,
  scope?: Scope,
): Promise<{ ok: boolean; path: string }> {
  // P5 T03：改调参数化命令 `accounts_export_to_path`。旧 `export_accounts_to_path` 保留为别名。
  // 参数由 `region` 升为 `scope`（理由同 `exportAccounts`）。
  return call("accounts_export_to_path", {
    scope: scope ?? scopeOf("workbuddy", "cn"),
    accountIds,
    path,
  });
}

export function previewImportAccounts(
  fileText: string,
  scope?: Scope,
): Promise<{ accounts: ImportPreviewAccount[]; total: number }> {
  // ⚠️ 2026-10-15：参数由 `region` 升为 `scope`。预览本身是纯函数，但 Qoder 的预览要按
  // **区域**判「归属不符」（跨区条目导入时会被拒）—— 而 `region=cn` 无法区分 `wb-cn` 与
  // `qoder-cn`。不传则走后端既有的「纯解析、不做归属诊断」分支（旧行为不变）。
  return call("preview_import_accounts", {
    fileText,
    scope: scope ?? scopeOf("workbuddy", "cn"),
  });
}

export function importAccounts(fileText: string, indexes: number[], scope?: Scope): Promise<ImportResult> {
  // P5 T03：改调参数化命令 `accounts_import`。旧 `import_accounts` 保留为别名。
  // 参数由 `region` 升为 `scope`（理由同 `exportAccounts`）。
  return call("accounts_import", {
    scope: scope ?? scopeOf("workbuddy", "cn"),
    fileText,
    indexes,
  });
}

/**
 * 导出勾选（三态：scope 头 + 账号 / 配置 / 网关三个分区）。
 *
 * 与后端 `backup::BackupSelection` 同源（camelCase）。`scopes` 缺某作用域即该作用域
 * 默认全选（D14）；`includesCredentials` 默认关（D15）。
 */
export interface BackupSelectionState {
  scopes: Partial<Record<Scope, { accounts: boolean; config: boolean; gateway: boolean }>>;
  includesCredentials: boolean;
  /** `appSettings` 的 localStorage 段（语言 / 外观 / 上次作用域）；缺省即不含。 */
  appSettings?: Record<string, unknown>;
}

/** 备份 envelope（导出产物；字段与后端 `backup.rs` 同源）。 */
export interface BackupEnvelope {
  kind: string;
  formatVersion: number;
  appVersion: string;
  exportedAt: string;
  includesCredentials: boolean;
  scopes: Record<string, Record<string, unknown>>;
  appSettings: Record<string, unknown>;
}

/**
 * ★ P7 T01：导出**全局备份** envelope（跨 4 作用域的账号 / 配置 / 网关）。
 *
 * ## 文案红线（§1.3 / §3.5）
 *
 * **不得**写「备份完整」；必须写「凭据不含在内，导入后需重新登录」——信封剥离后本就
 * 不完整，说「完整」即假承诺。凭据开关默认关（D15）。
 *
 * ## 凭据
 *
 * 后端按 `CREDENTIAL_KEYS` 逐条剥离凭据（备份文件里不得含凭据）；`includesCredentials`
 * 为 `false` 时账号导入后需重新登录。
 */
export function exportBackup(selection: BackupSelectionState): Promise<BackupEnvelope> {
  return call<BackupEnvelope>("export_backup", { selection });
}

/**
 * ★ P7 T02：导入**预览**（**只读安全阀**）—— 逐 scope 计数 + 需重新登录数 + 覆盖配置项。
 *
 * **不写盘**：预览只 dry-run 合并，绝不改动本地数据（§1.7）。`policy` 决定「覆盖计数」与
 * 「将被覆盖的配置项」的口径（`keepLocal` 下不覆盖任何配置项）。
 */
export function previewImportBackup(
  fileText: string,
  policy: BackupConflictPolicy,
  selection: BackupSelectionState,
  onlyScopes: readonly string[] = [],
): Promise<ImportPreview> {
  return call<ImportPreview>("preview_import_backup", {
    fileText,
    policy,
    selection,
    onlyScopes: [...onlyScopes],
  });
}

/**
 * ★ P7 T02：导入全局备份（**先快照** → 逐 scope 合并 → 汇总）。
 *
 * 默认冲突策略**保留本地**（D16）⇒ 连导两次第二次全「跳过」（幂等）。结果走**部分失败态**
 * （`failed` / `retryableScopes` + 逐 scope 明细），**不许**只提示「导入完成」（§3.5 文案红线）。
 *
 * ★ C1 `onlyScopes`：非空 ⇒ **只导入这些 scope**，即「只重试失败项」——
 * 把上次结果的 `retryableScopes` 原样回传即可，**不需要重新选择文件**。
 * 失败单元就是 scope（后端逐 scope 事务），因此这是最细的诚实粒度。
 */
export function importBackup(
  fileText: string,
  policy: BackupConflictPolicy,
  selection: BackupSelectionState,
  onlyScopes: readonly string[] = [],
): Promise<ImportSummary> {
  return call<ImportSummary>("import_backup", {
    fileText,
    policy,
    selection,
    onlyScopes: [...onlyScopes],
  });
}

/** P7 T02：列出自动备份 / 导入前快照（最新在前）。 */
export function listAutoBackups(): Promise<{ backups: AutoBackupEntry[] }> {
  return call<{ backups: AutoBackupEntry[] }>("list_auto_backups");
}

/**
 * Q1：导出**诊断包**（只读）。
 *
 * 后端在返回前已按 `CREDENTIAL_KEYS` 递归剥离并做**纯文本闸门**（命中即报错、
 * 不返回）⇒ 前端只负责落盘，**不得**在这里再拼内容或绕过该闸门。
 */
export function exportDiagnostic(): Promise<{ name: string; text: string }> {
  return call<{ name: string; text: string }>("export_diagnostic");
}

/**
 * 读取本工具**自身**的运行日志（设置页「日志」分区）。
 *
 * 与 `getTraeLogs` 的区别：那个读的是 **Trae 客户端**的日志；本函数读的是
 * **本工具**写的 `~/.buddy-switch/logs/runtime-*.log`。两者数据源互不相干。
 */
export function runtimeLogs(query?: RuntimeLogQuery): Promise<RuntimeLogsResponse> {
  const args: Record<string, unknown> = {};
  if (query?.level) args.level = query.level;
  if (query?.date) args.date = query.date;
  if (query?.keyword) args.keyword = query.keyword;
  if (query?.limit) args.limit = query.limit;
  return call("runtime_logs", Object.keys(args).length > 0 ? args : undefined);
}

/**
 * 清空运行日志（**不可逆**）。
 *
 * 只删本工具自己写的 `runtime-*.log`；同目录其它文件一律不碰。
 */
export function clearRuntimeLogs(): Promise<RuntimeLogClearResult> {
  return call("clear_runtime_logs");
}

/** 在文件管理器中打开日志目录（不存在则先创建）。 */
export function openRuntimeLogsDir(): Promise<{ ok: boolean; path: string }> {
  return call("open_runtime_logs_dir");
}

/** P7 T02：从自动备份 / 导入前快照**恢复**（覆盖策略；恢复本身也可撤销）。
 *
 * `onlyScopes` 非空 ⇒ 只恢复列出的 scope（「重试失败项」），与 {@link importBackup}
 * 同口径；重试必须仍指向**本次恢复的那份备份文件**。
 */
export function restoreAutoBackup(
  fileName: string,
  onlyScopes: readonly string[] = [],
): Promise<ImportSummary> {
  return call<ImportSummary>("restore_auto_backup", { fileName, onlyScopes: [...onlyScopes] });
}

/** P7 T02：读取自动备份配置（**默认开**、可在设置里关掉，§7 #7）。 */
export function getAutoBackupConfig(): Promise<AutoBackupConfig> {
  return call<AutoBackupConfig>("get_auto_backup_config");
}

/** P7 T02：保存自动备份配置（关掉后不再产生新备份，已产生的保留）。 */
export function saveAutoBackupConfig(config: AutoBackupConfig): Promise<AutoBackupConfig> {
  return call<AutoBackupConfig>("save_auto_backup_config", { config });
}

/** 云同步：读取 WebDAV 配置（**不含密码**）。 */
export function getSyncConfig(): Promise<SyncConfigView> {
  return call<SyncConfigView>("get_sync_config");
}

/**
 * 云同步：保存 WebDAV 配置。
 *
 * `password` / `syncPassword` 留空 = 沿用已保存的值（后端不回传密码，前端也不回显）。
 */
export function saveSyncConfig(config: {
  url: string;
  username: string;
  password: string;
  syncPassword: string;
}): Promise<SyncConfigView> {
  return call<SyncConfigView>("save_sync_config", { config });
}

/** 云同步：把六个作用域的账号加密后上传到 WebDAV。 */
export function syncUpload(): Promise<SyncUploadResult> {
  return call<SyncUploadResult>("sync_upload");
}

/**
 * 云同步：从 WebDAV 下载并合并账号。
 *
 * 合并语义：同 uid **覆盖**、缺失新增；写盘前自动快照（后端 D18）。
 */
export function syncDownload(): Promise<ImportSummary> {
  return call<ImportSummary>("sync_download");
}

export function switchAccount(args: {
  accountId: string;
  region?: Region;
  restart?: boolean;
  copySessionIds?: string[];
  /** 会话复制的**来源**版本；缺省与 `region` 相同（同版本内切换）。 */
  sourceRegion?: Region;
}): Promise<SwitchResult> {
  return call("switch_account", args as unknown as Record<string, unknown>);
}

/**
 * 设置账号备注（**字段级更新**）。
 *
 * 刻意**不**提供「整条账号写回」的口子：前端手上只有脱敏的 `AccountMeta`，
 * 整条写回会把 `access_token` / `refresh_token` 一并抹掉（账号当场失效且无报错）。
 * 传空串即清空备注。
 */
export function setAccountRemark(
  accountId: string,
  remark: string,
  region?: Region,
): Promise<AccountMeta> {
  return call<AccountMeta>("account_remark", {
    scope: scopeOf("workbuddy", region ?? "cn"),
    accountId,
    remark,
  }).then(normalizeAccountMeta);
}

/**
 * 设置账号自定义分组（**字段级更新**）。
 *
 * 与 {@link setAccountRemark} 同源：只改 `groupName` 一个键、绝不整条写回（那会把 token 抹掉）。
 * 传空串即移出分组（后端会删掉账号库里的 `groupName` 键，而不是写一个空串）。
 */
export function setAccountGroup(
  accountId: string,
  group: string,
  region?: Region,
): Promise<AccountMeta> {
  return call<AccountMeta>("set_account_group", {
    accountId,
    group,
    region: region ?? "cn",
  }).then(normalizeAccountMeta);
}

/**
 * 读取「今日 Token」按账号聚合（**只读**观测）。
 *
 * ## 数据来源与诚实边界（UI 渲染红线）
 *
 * 后端把**两路**用量合到一起：① 客户端自身 CLI 落盘的用量；② 经本网关的请求日志。
 * 四条边界（见 {@link AccountTokenTodayResponse}）：
 * - `accounts` 里**缺失**某账号 = 「今日无记录 / 未知」⇒ UI 渲染 **「—」**，**不得**当 0；
 * - 出现在 `accounts` 里的 `0` 是**真实 0**；
 * - `gatewayTruncated: true` ⇒ 网关的**今日**部分可能被裁 ⇒ 网关部分只是**下界**
 *   ⇒ UI 渲染 **`≥N`** 并说明（判据不是「日志到过上限」，见后端注释）；
 * - 两路是**独立记录**，客户端被指向本网关时同一请求会两处各记一次 ⇒ 合计**可能重复
 *   计数**，UI 明细须披露（后端无 join 键、不做去重）。
 *
 * @param force 强制重算（忽略后端当日缓存）；缺省 `false`。
 */
export function getAccountTokenToday(
  region?: Region,
  force = false,
): Promise<AccountTokenTodayResponse> {
  const args: Record<string, unknown> = {};
  if (region) args.region = region;
  if (force) args.force = true;
  return call<AccountTokenTodayResponse>(
    "get_account_token_today",
    Object.keys(args).length > 0 ? args : undefined,
  );
}

/**
 * 网关**逐日**用量趋势（只读 `token_daily` 的 90 天落库历史；不扫盘、不触发记录）。
 *
 * ⚠️ `days` **只含落库过的日子**（App 运行过 + 后台周期记录在跑）⇒ **缺日 = 未记录，
 * 不是 0**。`region: "all"`（合并作用域）时由前端分两区各取一次再求和
 * （与 `mergeSources` 同哲学；后端命令是单 region 的）。
 */
export function getGatewayTokenTrend(region?: Region): Promise<GatewayTokenTrend> {
  const args: Record<string, unknown> = {};
  if (region) args.region = region;
  return call<GatewayTokenTrend>(
    "get_gateway_token_trend",
    Object.keys(args).length > 0 ? args : undefined,
  );
}

/** 读取账号切换与账号列表展示配置（全局单份）。 */
export function getSwitchConfig(): Promise<SwitchConfig> {
  return call("get_switch_config");
}

export function saveSwitchConfig(config: SwitchConfig): Promise<SwitchConfig> {
  return call("save_switch_config", {
    config: config as unknown as Record<string, unknown>,
  });
}

/** 切换进度（webui 轮询用；桌面端走事件，此函数无副作用）。 */
export function switchProgress(): Promise<{ running: boolean; progress: string | null }> {
  return call("switch_progress");
}

export function listSessions(region?: Region): Promise<{
  sessions: Session[];
  current: string | null;
  /**
   * 会话来源：`db`=正常索引；`scan`=索引库不可读已降级扫描 projects 目录；
   * `empty`=库与 projects 皆空（账号确实没有会话）；
   * `no-dir`=数据目录里连 `workbuddy.db` / `projects/` 都不存在（客户端刚重装 / 重置过），
   * 必须与 `empty` 区分显示，否则会把「数据目录空了」误导成「账号没有会话」。
   */
  source?: "db" | "scan" | "empty" | "no-dir";
  /** 降级 / 异常提示（索引库不可读、扫描结果不完整等）。普通场景为 null。 */
  warning?: string | null;
}> {
  return call("list_sessions", region ? { region } : undefined);
}

/**
 * ★ P8 T02：只读「会话副本组」——把 copy ledger 连通成跨账号副本归属。
 *
 * 数据源是**内部去重账本**被提升为产品语义（见后端 `session::list_replica_groups_for` 的
 * 函数头注释）⇒ **只读当前 region**（P8 ✅ #2）。返回值**只含 ledger 里确有的字段**
 * （`accountUid` / `sessionId` / `region`）；`title` / `updatedAt` / `hasHistory`
 * 由 store 用 {@link listSessions} / 账号 store join 补齐。
 *
 * ⚠️ **不得**用 `updatedAt` 派生「落后 / 分叉」状态（§3.15.2「时间新 ≠ 内容新」）。
 */
export function listSessionReplicas(region?: Region): Promise<SessionReplicaResponse> {
  return call("list_session_replicas", region ? { region } : undefined);
}

/**
 * P8 · **安全同步（增量追加）** —— 把源副本里**目标还没有的尾部行**追加过去。
 *
 * ## 语义（`PLAN.md` §3.15.4）
 *
 * - **同步是加法**：只追加，**绝不删除 / 改写目标已有内容**（用户对「同步」最大的恐惧）；
 * - **只处理「落后」**：目标必须与源**逐字同前缀**；后端**独立复核**，不信任前端判断；
 * - **分歧 fail-closed**：公共前缀 < 较短一方 ⇒ 该条 `ok: false`，**一个字节都不写**；
 * - **方向由调用方给**：`sourceCid` 取**行数更多**的那份（`SessionGroupView.latestLineCount`
 *   对应的行），`targetCid` 取落后的那份。
 *
 * ## 为什么是批量
 *
 * 一次同步多个落后副本是**批量写操作** ⇒ 必须能表达**部分失败**（§3.6）：
 * 逐条返回 `ok` / `error`，调用方据此给「汇总条 + 只重试失败项」的出口。
 *
 * ⚠️ **写操作**：不进演示站的只读命令表（`DEMO_READ_COMMANDS`）。
 */
export function syncSessionReplicas(
  items: SyncSessionReplicaItem[],
  region?: Region,
): Promise<SyncSessionReplicaResponse> {
  return call("sync_session_replicas", { items, ...(region ? { region } : {}) });
}

/**
 * P8 · **分歧处理（覆盖式统一）** —— 把**用户选定保留的那一份**覆盖到其余副本。
 *
 * ## ⚠️ 这是本仓**唯一会丢弃会话内容**的写操作
 *
 * 分歧的定义是「双方在共同旧版之后**各自改过**」⇒ 加法**永远**合不到一起
 * （各自都有对方没有的内容）。`PLAN.md` §3.15.2 因此写死：
 * 「**有分叉时必须先选保留哪一份**才能统一（**不许静默覆盖**）」。
 *
 * ⇒ 调用方**必须**先二次确认，并把 `lostLines`（会丢几条）**如实**告诉用户；
 * 后端**覆盖前先备份**目标原文（`backup` 字段回传路径），备份不成功就**不覆盖**。
 *
 * ⚠️ **写操作**：不进演示站的只读命令表（`DEMO_READ_COMMANDS`）。
 */
export function unifySessionReplicas(
  items: UnifySessionReplicaItem[],
  region?: Region,
): Promise<UnifySessionReplicaResponse> {
  return call("unify_session_replicas", { items, ...(region ? { region } : {}) });
}

/**
 * P14 S4a · **插件侧会话仓**：列出某账号在 VS Code 插件 / CodeBuddy IDE 里的会话（**只读**）。
 *
 * ## 为什么是独立命令而不是给 `listSessions` 加 `client` 参数
 *
 * 桌面版会话是 `workbuddy.db` + **jsonl**，插件侧是 **JSON 记录仓**（目录 + 索引数组）
 * ⇒ 两套数据形状完全不同。挤进一个出口会让每个调用点都长出分支。
 *
 * `uid` **必填**：本仓不猜「插件当前登录的是哪个账号」——猜错就是去读**别人的**会话目录。
 *
 * `dataRoot === null` ⇒ **未检测到客户端**（与「该账号没有会话」是两件事，文案不同）。
 */
export function listExtSessions(client: ExtClientId, uid: string): Promise<ExtSessionsResponse> {
  return call("list_vscode_sessions", { client, uid });
}

/**
 * P14 S4a · 把插件侧会话复制给另一个账号。
 *
 * ## 语义（与桌面版的同步**不是一回事**）
 *
 * - **恒取新 id** ⇒ **加法**，**永不覆盖**目标已有会话；
 * - 消息 / 请求 id 会**递归精确重映射**（副本内部的互相引用跟着换，否则扩展显示空会话）；
 * - 逐条隔离 ⇒ 部分失败由 `errors[]` 如实表达。
 *
 * ⚠️ **写操作**：不进演示站的只读命令表（`DEMO_READ_COMMANDS`）。
 */
export function copyExtSessions(
  client: ExtClientId,
  sourceUid: string,
  targetUid: string,
  items: ExtCopyItem[],
): Promise<ExtCopyResponse> {
  return call("copy_vscode_sessions", { client, sourceUid, targetUid, items });
}

/**
 * P14 S4b · **记录级 diff（只读）**：这份会话能不能做增量追加。
 *
 * ★ 为什么插件侧需要先算 diff：桌面版的会话是 **jsonl**（追加**天然保序**），
 * 插件侧的顺序由 `index.json` 的 `messages[]` **数组次序**决定 ⇒ 目标缺的是**中间**几条时，
 * 追加会把会话读成**错乱的顺序** —— 而且是**静默**的（JSON 依然合法）。
 *
 * ⇒ **只有 `appendable === true` 才允许调 [`syncExtSession`]**；其余状态是**拒绝**，
 * `reason` 里会说清后果（不要自己改写文案，那是产品口径）。
 */
export function diffExtSession(
  client: ExtClientId,
  sourceUid: string,
  targetUid: string,
  workspaceHash: string,
  conversationId: string,
): Promise<ExtDiffResponse> {
  return call("diff_vscode_sessions", {
    client,
    sourceUid,
    targetUid,
    workspaceHash,
    conversationId,
  });
}

/**
 * P14 S4b · **增量追加**：把源尾部多出来的记录补到目标（**只加不改**）。
 *
 * ★★ 后端**不信任调用方**：进来先**自己重算** diff，只有 `appendable` 才真写
 * （调用方说「我算过了」不算数 —— 两件事之间源可能又变了）。
 * 目标已有的消息文件**一个字节都不碰**，索引也只替换 `messages` / `requests` 两条序列。
 *
 * ⚠️ **写操作**：不进演示站的只读命令表（`DEMO_READ_COMMANDS`）。
 */
export function syncExtSession(
  client: ExtClientId,
  sourceUid: string,
  targetUid: string,
  workspaceHash: string,
  conversationId: string,
): Promise<ExtSyncResponse> {
  return call("sync_vscode_sessions", {
    client,
    sourceUid,
    targetUid,
    workspaceHash,
    conversationId,
  });
}

/**
 * 客户端限流台账（**只读**观测）：账号 × 模型 × 恢复时刻。
 *
 * 从客户端自身落盘的三张只读表 join 得出 —— **不依赖网关、不代理客户端流量**：
 * ① `projects` 下递归的 `.jsonl`（限流错误本体）② `workbuddy.db` sessions（model + user_id，**只读**）
 * ③ 账号库（uid → nickname）。详见 core `client_limits.rs`。
 *
 * @param sinceDays `0` = 全量扫描；缺省 = 近 7 天（有界扫描，PRD R10）。
 */
export function clientLimits(
  region?: Region,
  sinceDays?: number,
): Promise<ClientLimitsResponse> {
  const args: Record<string, unknown> = {};
  if (region) args.region = region;
  if (typeof sinceDays === "number") args.sinceDays = sinceDays;
  return call("client_limits", Object.keys(args).length > 0 ? args : undefined);
}

export function copySessions(
  targetAccountId: string,
  sessionIds: string[],
  region?: Region,
  sourceRegion?: Region,
): Promise<{
  sourceUid: string;
  targetUid: string;
  copied: CopyResult[];
  skipped?: CopyResult[];
  errors?: { id: string; error: string }[];
}> {
  return call("copy_sessions", {
    targetAccountId,
    sessionIds,
    ...regionArg(region),
    ...(sourceRegion ? { sourceRegion } : {}),
  });
}

/**
 * 把源账号的 Memory / Connector 合并到目标账号（带去重）。
 *
 * 只处理普通文件，不触碰 `workbuddy.db`，因此无需关闭 WorkBuddy。
 * `sourceAccountId` 缺省时取当前登录账号；`memory` / `connectors` 缺省均为 true。
 */
export function migrateAccountData(
  targetAccountId: string,
  options?: {
    sourceAccountId?: string;
    memory?: boolean;
    connectors?: boolean;
    region?: Region;
    /** 数据来源版本；缺省与 `region` 相同（同版本内迁移）。 */
    sourceRegion?: Region;
  },
): Promise<MigrateResult> {
  const { region, sourceRegion, ...rest } = options ?? {};
  return call("migrate_account_data", {
    targetAccountId,
    ...rest,
    ...regionArg(region),
    ...(sourceRegion ? { sourceRegion } : {}),
  });
}

/** 打开系统设置授权面板（桌面端专用；webui 模式由服务进程权限决定，无操作）。 */
export function openPermissionSettings(
  target?: "app_management" | "all_files",
): Promise<void> {
  if (demoModeEnabled) return Promise.reject(new Error(demoUnavailableMessage()));
  if (isWebui()) return Promise.resolve();
  return call("open_permission_settings", { target: target ?? "app_management" });
}

/** 权限自检：桌面端写探针；webui 模式由服务进程权限决定。 */
export function checkAuthPermission(): Promise<{
  ok: boolean;
  message?: string;
  error?: string;
  dir?: string;
  hint?: string;
}> {
  if (demoModeEnabled) return Promise.reject(new Error(demoUnavailableMessage()));
  if (isWebui()) {
    return Promise.resolve({
      ok: true,
      message: t("shared.api.webuiPermissionByProcess"),
      hint: "",
    });
  }
  return call("check_auth_permission");
}

/** 在 Finder 中显示当前 App（桌面端专用；webui 无操作）。 */
export function revealAppInFinder(): Promise<void> {
  if (demoModeEnabled) return Promise.reject(new Error(demoUnavailableMessage()));
  if (isWebui()) return Promise.resolve();
  return call("reveal_app_in_finder");
}
