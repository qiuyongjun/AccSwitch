/**
 * `trae` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { t } from "../i18n";
import { scopeOf } from "../scope";
import { fetchCheckinStatusMapInBatches } from "../checkin-status-batch";
import { traeRegionOf } from "../trae-types";
import { call } from "./core";
import type { TraeAccount, TraeAccountsOverview, TraeCapabilities, TraeCheckinReport, TraeCheckinStatus, TraeCreditsOverview, TraeDeviceResetReport, TraeEnvStatus, TraeExportRecord, TraeGroup, TraeImportPreview, TraeLegacyMergeReport, TraeLogQuery, TraeLogsResponse, TraeOAuthPollResult, TraeOAuthStartResult, TraeProfilesOverview, TraeSettings, TraeSwitchOutcome, TraeSwitchPreflight, TraeTokenScope, TraeTokenStatistics, TraeVariantId, TraeVariantsStatus } from "../trae-types";
import type { AccountTokenTodayResponse } from "../types";
import type { CheckinStatusEntry } from "./checkin";

// ---------------------------------------------------------------------------
// Trae 模块
// ---------------------------------------------------------------------------
//
// 每个 wrapper 都必须以裸 `call(…)` 形式发起调用（字符串字面量为命令名）：
// `scripts/check-api-contract.cjs` 正是据此扫描出调用点，再校验
// 「ROUTES 条目 ←→ Tauri invoke_handler 登记 ←→ server 路由」三方一致。
// 注意不要在注释里写出形如 `call(` 加引号命令名的字样——那会被扫描器当成真实调用点。
// 演示模式（demoModeEnabled）下这些命令不在 DEMO_READ_COMMANDS 中，会统一抛出
// 「演示模式不可用」，页面侧按空态/提示处理即可。

/**
 * 把可选的 `variant` 组装成调用参数（`undefined` 表示「不传」）。
 *
 * 不传与传 `null` 对 Rust 侧**是同一件事**（`Option<String>` 都反序列化成 `None`），
 * 但少传一个键能让请求体更干净、也让「老调用点行为不变」这件事在代码里显式可见。
 * 因此**统一走本函数**，不要在各 wrapper 里重复这段判断。
 */
export function variantArgs(variant?: TraeVariantId | null): Record<string, unknown> | undefined {
  if (!variant) return undefined;
  return { variant };
}

/** Trae 客户端安装/运行/数据目录状态（**自动挑中的那一条**，单一视角）。
 *
 * `force = true` 让后端**清空安装探测缓存**后再探测 —— 「重新检测」按钮必须走它，
 * 否则 30 秒 TTL 会让刚装好的客户端仍显示「未检测到」。 */
export function getTraeEnv(force = false): Promise<TraeEnvStatus> {
  return call("get_trae_env", force ? { refresh: true } : undefined);
}

/**
 * **全部** Trae 产品线的独立环境状态（并排视角）。
 *
 * 与 [`getTraeEnv`] 的分工：`getTraeEnv` 回答「自动挑中的是哪一条」（用于页面标题、
 * 诊断文案）；本函数回答「每条各自是什么状态」，用于**并排**渲染多个产品图标
 * （对齐 WorkBuddy 右上角三个独立产品图标）。
 *
 * `force = true` 语义同 [`getTraeEnv`]（清缓存后重探）。
 * 演示模式下该命令会抛错，调用方按空数组处理即可。
 */
export function getTraeVariants(force = false): Promise<TraeVariantsStatus> {
  return call("get_trae_variants", force ? { refresh: true } : undefined);
}

/** 当前平台的能力与受限项说明。 */
export function getTraeCapabilities(): Promise<TraeCapabilities> {
  return call("get_trae_capabilities");
}

/** 账号 + 分组 + 计数（`variant` 决定读哪个区域库）。
 *
 * P5 T03：改调参数化命令 `accounts_list`；`variant` 先按**区域**折叠成 `scope`
 * （Trae 账号数据是**区域纯**的：区域内两条程序位共用同一本库）。
 */
export function getTraeAccounts(variant?: TraeVariantId | null): Promise<TraeAccountsOverview> {
  /* P5 T03：参数化命令 `accounts_list` 只认 `scope`（平台 + 区域），
     所以要把 Trae 的 `variant`（区域 × 程序位）先**折叠成区域** —— 账号数据是区域纯的。
     ⚠️ `?? "cn"` 与 WorkBuddy 侧同款（那边是 `region ?? "cn"`）：调用方不传时落国内库。
     这不是「猜」，而是**两平台一致的既有默认**；真实调用方（两个 Trae 页面）都会显式传 variant。 */
  return call("accounts_list", { scope: scopeOf("trae", traeRegionOf(variant ?? "cn")) });
}

/** 最近一次签到摘要与冷却明细（`variant` 决定读哪条产品线的数据）。
 *
 * P5 T03：改调参数化命令 `checkin_status`；`variant` 先按**区域**折叠成 `scope`
 * （签到数据是**区域纯**的：区域内两条程序位共用同一份签到缓存）。
 * 旧 `get_trae_checkin_status` 保留为别名（见 `ALIASES`）。
 */
export function getTraeCheckinStatus(variant?: TraeVariantId | null): Promise<TraeCheckinStatus> {
  return call("checkin_status", { scope: scopeOf("trae", traeRegionOf(variant ?? "cn")) });
}

/** 剩余积分、签到明细与每日趋势（`variant` 决定读哪条产品线的数据）。
 *
 * P5 T03：改调参数化命令 `credits`；`variant` 先按**区域**折叠成 `scope`
 * （积分数据是**区域纯**的：区域内两条程序位共用同一份积分缓存）。
 */
export function getTraeCredits(variant?: TraeVariantId | null): Promise<TraeCreditsOverview> {
  return call("credits", { scope: scopeOf("trae", traeRegionOf(variant ?? "cn")) });
}

/**
 * Token 统计（聚合本机 Trae 网关请求日志）。
 *
 * `days` 为统计窗口天数；不传或传 `<= 0` 表示全部历史。
 * `scope` 为**变体范围**筛选维度：`work` / `cn` / `unlabeled` / `all`（不传 = `all`）。
 * 只统计**经过本网关**的调用——直接在 Trae IDE 里对话不产生记录。
 */
export function getTraeTokenStatistics(
  days?: number,
  scope?: TraeTokenScope,
): Promise<TraeTokenStatistics> {
  const args: Record<string, unknown> = {};
  if (days !== undefined) args.days = days;
  if (scope !== undefined) args.scope = scope;
  return call("get_trae_token_statistics", Object.keys(args).length > 0 ? args : undefined);
}

/**
 * 逐账号「今日 Token」（`get_trae_account_token_today`；issue #47）。
 *
 * ⚠️ **与 WB 同构、但客户端一档不可得**：Trae 没有可解析的客户端会话落盘，所以响应带
 * `clientSource: "unavailable"` —— 客户端那一档是「没测到」，**不是**「没用」（见
 * {@link AccountTokenTodayResponse} 的边界 5）。`accounts` 里缺席的账号同样显示「—」。
 */
export function getTraeAccountTokenToday(
  variant: TraeVariantId | null | undefined,
  force = false,
): Promise<AccountTokenTodayResponse> {
  return call("get_trae_account_token_today", {
    scope: scopeOf("trae", traeRegionOf(variant ?? "cn")),
    force,
  });
}

/**
 * 逐账号「今日签到状态」（`get_trae_checkin_status_map`；issue #47）。
 *
 * 形状与 WB 的 `get_checkin_status_map` 同构（`uid → 条目`）。三条边界：
 * ① 未知 uid **不进** map ⇒ 显示「—」；② `ok:false` ⇒ 显示「读不到」而不是「未签到」；
 * ③ `source: "ledger"` 表示上游没给明确答案、回落到本地台账（tooltip 用得上）。
 *
 * `accountIds` 以**逗号串**下发（见 `ROUTES` 里同名条目的注释）。
 */
export function getTraeCheckinStatusMap(
  variant: TraeVariantId | null | undefined,
  accountIds: string[],
): Promise<Record<string, CheckinStatusEntry>> {
  if (accountIds.length === 0) return Promise.resolve({});
  // 后端单次最多 50 个、超出部分静默截断 ⇒ 这里统一分批，调用方无需自己切。
  return fetchCheckinStatusMapInBatches(accountIds, (batch) =>
    call<Record<string, CheckinStatusEntry>>("get_trae_checkin_status_map", {
      scope: scopeOf("trae", traeRegionOf(variant ?? "cn")),
      accountIds: batch.join(","),
    }),
  );
}

/**
 * 运行日志（系统日志页的「运行日志」标签页）。
 *
 * 只读本机 `logs/` 下的纯文本日志（app / checkin / switcher）；文件不存在时返回空列表，
 * 不抛错——新装用户三个文件都还没有。
 */
export function getTraeLogs(query?: TraeLogQuery): Promise<TraeLogsResponse> {
  const args: Record<string, unknown> = {};
  if (query?.kind && query.kind !== "all") args.kind = query.kind;
  if (query?.date) args.date = query.date;
  if (query?.keyword) args.keyword = query.keyword;
  if (query?.checkinUserId) args.checkinUserId = query.checkinUserId;
  if (query?.limit) args.limit = query.limit;
  if (query?.variant) args.variant = query.variant;
  return call("get_trae_logs", Object.keys(args).length > 0 ? args : undefined);
}

/** 登录态快照总览（按产品线分家）。 */
export function getTraeProfiles(variant?: TraeVariantId | null): Promise<TraeProfilesOverview> {
  return call("get_trae_profiles", variantArgs(variant));
}

/** Trae 模块设置。 */
export function getTraeSettings(): Promise<TraeSettings> {
  return call("get_trae_settings");
}

/** 局部更新设置：只需提交要改的键。 */
export function saveTraeSettings(patch: Partial<TraeSettings>): Promise<TraeSettings> {
  return call("save_trae_settings", { patch: patch as Record<string, unknown> });
}

/** 手动添加账号（粘贴 JWT）。`variant` 决定写进哪个账号库。 */
export function traeAddAccount(
  name: string,
  jwt: string,
  groupId?: string | null,
  variant?: TraeVariantId | null,
): Promise<{ userId: string; accounts: TraeAccount[] }> {
  return call("trae_add_account", {
    name,
    jwt,
    groupId: groupId ?? null,
    variant: variant ?? null,
  });
}

/** 改名 / 换 JWT。 */
export function traeUpdateAccount(
  userId: string,
  patch: { name?: string; jwt?: string },
  variant?: TraeVariantId | null,
): Promise<{ accounts: TraeAccount[] }> {
  return call("trae_update_account", {
    userId,
    name: patch.name ?? null,
    jwt: patch.jwt ?? null,
    variant: variant ?? null,
  });
}

/**
 * 设置账号备注（**字段级**更新）。
 *
 * 传空串即清空备注（后端会删掉账号库里的 `remark` 键，而不是写一个空串）。
 * 与 {@link traeUpdateAccount} 分开：那条的 `name` 是「空串＝不动」，
 * 而备注必须支持「清空」—— 两种语义挤进同一个参数位迟早静默错一边。
 */
export function traeSetAccountRemark(
  userId: string,
  remark: string,
  variant?: TraeVariantId | null,
): Promise<{ accounts: TraeAccount[] }> {
  return call("trae_set_account_remark", { userId, remark, variant: variant ?? null });
}

/** 删除账号（可选一并删除登录态快照）。 */
export function traeDeleteAccount(
  userId: string,
  deleteProfile = false,
  variant?: TraeVariantId | null,
): Promise<{ deleted: string; profileDeleted: boolean; accounts: TraeAccount[] }> {
  return call("trae_delete_account", { userId, deleteProfile, variant: variant ?? null });
}

/**
 * 从 Trae 客户端登录态导入当前账号（对齐 WorkBuddy 的「导入本机账号」）。
 *
 * 客户端已登录时读 `Cloud-IDE-JWT`：账号已存在则**覆盖刷新 JWT**（保留名字与分组），
 * 不存在则新建。因此重复点击是安全的，不会产生重复条目。
 *
 * `variant` 决定读**哪条产品线**的 userData（`"trae_work"` / `"trae_cn"`）：
 * Trae 多条产品线可同机并存，不指定时后端按默认变体处理（保持向后兼容）。
 * 分区页会把当前管理的产品线传进来，避免「在 Trae Work 分区导入却读了 Trae CN」。
 */
export function traeImportLocalAccount(variant?: TraeVariantId | null): Promise<{
  userId: string;
  name: string;
  accounts: TraeAccount[];
}> {
  // P5 T03：改调参数化命令 `accounts_import_local`；`variant` 先按**区域**折叠成 `scope`。
  // 旧 `trae_import_local_account` 保留为别名（见 `ALIASES`）。
  return call("accounts_import_local", { scope: scopeOf("trae", traeRegionOf(variant ?? "cn")) });
}

// ---------------------------------------------------------------------------
// Trae OAuth 登录（浏览器授权 + 本地回调监听）
// ---------------------------------------------------------------------------
//
// 与 WorkBuddy 的 `oauthStart` / `oauthStatus` 同构，但**不带 region 参数**：
// Trae 只有一套账号库与一套上游，加 region 会是永远被忽略的假参数。

/**
 * 发起登录：后端在本机 `127.0.0.1` 起临时回调监听并返回授权 URL。
 *
 * **本函数不会打开浏览器**——调用方拿到 `verificationUri` 后自行打开。
 * 分开的理由：webui 场景没有系统浏览器可开，只能把链接展示给用户点。
 *
 * ## `variant` 是**必填**（编译期护栏）
 *
 * 两条产品线各有自己的客户端、数据目录与账号库，授权页也因此不同。
 * 漏传 = 后端按默认变体（`Trae Work`）处理，于是「在 Trae CN 页面点登录」
 * 实际会发起 Trae Work 的登录，账号还会落到 Trae Work 的账号库 ——
 * 用户看到的是「登录成功了但 Trae CN 的列表还是空的」。
 *
 * 这里**必填**是有意的：漏传从「运行时静默走错产品线」变成「编译不过」。
 * 变体的唯一来源是 {@link useTraeVariant}（URL `?line=` 承载），它**永远**返回
 * 一个变体，所以必填不会让任何调用点写不出来。
 *
 * ## 为什么只在这一层必填
 *
 * Tauri 命令（`src-tauri/src/commands.rs`）与 server 路由仍收 `Option<String>`：
 * 那是**跨进程线协议**，老版本客户端可能不传，收紧会破坏兼容。
 * **「编译期护栏」与「wire 兼容」是两个层次，不要一起改。**
 */
export function traeOAuthStart(variant: TraeVariantId): Promise<TraeOAuthStartResult> {
  return call("trae_oauth_start", variantArgs(variant));
}

/**
 * 轮询登录结果。
 *
 * **永不抛错**：`{ done: false }` 表示「还没好」，前端据此继续轮询。
 * 终态时后端会把会话摘掉，再轮询会得到 `done: true` + `error: 不存在或已过期`。
 */
/**
 * 手工提交 Trae 授权回调链接（issue #62，远程部署）。
 *
 * 授权页把回调打到固定 `127.0.0.1:17388`；容器部署时用户的浏览器在另一台机器上，
 * 那条回调回不到服务端。用户把地址栏整串粘进来，后端用**与监听路径同一套**逻辑
 * （解析 / CSRF / 兑换 / 落库）补完。
 *
 * ★ 与轮询不同，本函数**会抛错**：用户此刻正盯着这个动作，
 * 静默等待（`{done:false}`）只会被当成「卡住」。
 */
export function traeOAuthSubmitCallback(
  loginId: string,
  callbackUrl: string,
): Promise<TraeAccount> {
  return call<TraeAccount>("trae_oauth_submit_callback", { loginId, callbackUrl });
}

export function traeOAuthStatus(loginId: string): Promise<TraeOAuthPollResult> {
  return call("trae_oauth_status", { loginId });
}

/** 取消登录（用户关掉对话框），后端随即释放监听端口。 */
export function traeOAuthCancel(loginId: string): Promise<{ cancelled: boolean }> {
  return call("trae_oauth_cancel", { loginId });
}

/** 导出勾选账号的完整记录（含 JWT），由前端落盘。 */
export function traeExportAccounts(
  userIds: string[],
  variant?: TraeVariantId | null,
): Promise<{ accounts: TraeExportRecord[] }> {
  // P5 T03：改调参数化命令 `accounts_export`；`variant` 先按**区域**折叠成 `scope`
  // （导出只按区域读账号库，不触碰客户端 / 程序位）。旧 `trae_export_accounts` 保留为别名。
  return call("accounts_export", {
    scope: scopeOf("trae", traeRegionOf(variant ?? "cn")),
    accountIds: userIds,
  });
}

/** 桌面端：把完整记录写入用户选择的路径（系统保存对话框产物）。 */
export function traeExportAccountsToPath(
  userIds: string[],
  path: string,
  variant?: TraeVariantId | null,
): Promise<{ path: string; count: number }> {
  // P5 T03：改调参数化命令 `accounts_export_to_path`（同上，按区域折叠）。
  return call("accounts_export_to_path", {
    scope: scopeOf("trae", traeRegionOf(variant ?? "cn")),
    accountIds: userIds,
    path,
  });
}

/** 解析导入文件并回传脱敏预览（不含 JWT 明文，只报有无）。 */
export function traePreviewImportAccounts(fileText: string): Promise<TraeImportPreview> {
  return call("trae_preview_import_accounts", { fileText });
}

/** 按选中索引导入账号，返回计数与最新账号列表。 */
export function traeImportAccounts(
  fileText: string,
  indexes: number[],
  variant?: TraeVariantId | null,
): Promise<{ imported: number; skipped: number; overwritten: number; accounts: TraeAccount[] }> {
  // P5 T03：改调参数化命令 `accounts_import`（按区域折叠 `variant`）。旧命令保留为别名。
  return call("accounts_import", {
    scope: scopeOf("trae", traeRegionOf(variant ?? "cn")),
    fileText,
    indexes,
  });
}

/**
 * 判定某账号「现在能不能不登录就切过去」（只读）。
 *
 * 三种可行来源：`snapshot`（本机已有快照）/ `live_client`（客户端正登录着它，
 * 切换会自动补存）/ `needs_carrier`（要导迁移包，否则只能重新登录一次）。
 */
export interface TraeLoginReadiness {
  userId: string;
  verdict: "snapshot" | "live_client" | "needs_carrier" | "unknown_account";
  reason: string;
  hasSnapshot: boolean;
  clientLoggedIn: boolean;
  /** 客户端此刻的登录态属于该账号、完整，**且能过实际保存守卫**（写侧目录口径）。 */
  clientStateComplete: boolean;
  canCaptureHere: boolean;
}

export function traeLoginReadiness(
  userId: string,
  variant?: TraeVariantId | null,
): Promise<TraeLoginReadiness> {
  return call("trae_login_readiness", { userId, variant: variant ?? null });
}

/** 迁移包导出结果（**不含凭据**，只有计数与脱敏设备号）。 */
export interface TraeCarrierSummary {
  userId: string;
  deviceIdMasked: string;
  sourceApp: string;
  keyCount: number;
  fileCount: number;
  bytes: number;
  hasSessionDb: boolean;
  path: string;
}

/**
 * 导出登录态迁移包 —— 与「导出账号」不是一回事。
 *
 * 账号导出只带 JWT + refresh_token，目标机导入后仍要重新登录一次；
 * 迁移包带的是客户端登录态本体（含设备身份与会话库），落地即可用。
 * 需要客户端已关闭、且当前登录的就是该账号。
 */
export function traeCarrierExport(
  userId: string,
  path: string,
  variant?: TraeVariantId | null,
): Promise<TraeCarrierSummary> {
  return call("trae_carrier_export", { userId, path, variant: variant ?? null });
}

/** 迁移包导入结果：落地槽位 + 落地后的就绪判定。 */
export function traeCarrierImport(
  text: string,
  variant?: TraeVariantId | null,
): Promise<{
  ok: boolean;
  /** 账号库里原本没有这条记录、本次补建了一条（切换只认 uid，但卡片来自账号库）。 */
  createdAccount: boolean;
  materialized: { userId: string; slot: string; skipped: boolean; fileCount: number; bytes: number };
  readiness: TraeLoginReadiness;
}> {
  return call("trae_carrier_import", { text, variant: variant ?? null });
}

/** 分组操作：`create` / `update` / `delete` / `move`。 */
export function traeGroupOp(
  action: "create" | "update" | "delete" | "move",
  params: Record<string, unknown>,
  variant?: TraeVariantId | null,
): Promise<{ id?: string; groups?: TraeGroup[]; accounts?: TraeAccount[] }> {
  return call("trae_group_op", { action, params, variant: variant ?? null });
}

/**
 * 批量签到。
 *
 * 桌面端会同时派发 `trae-checkin-progress` 事件（逐账号进度）；webui 只在结束时
 * 拿到完整报告。两端的**返回值形状相同**。
 *
 * `variant` 包在 `options` 里（而不是像其他 wrapper 那样放顶层）：
 * 签到的入参本就整体是一个 options 对象，后端也按这个契约解析，
 * 再单独加一个顶层字段会让两条通道的契约分叉。
 */
export function traeCheckin(options?: {
  scope?: "all" | "selected" | `group:${string}`;
  userIds?: string[];
  skipCheckedIn?: boolean;
  skipExpired?: boolean;
  retry?: number;
  variant?: TraeVariantId | null;
  /** 本批任务 id：与 [`traeCheckinCancel`] 配对，用于协作式取消。 */
  taskId?: string;
}): Promise<TraeCheckinReport> {
  return call("trae_checkin", { options: options ?? {} });
}

/**
 * 取消一次批量签到（协作式：只拦**尚未开始**的账号，在途请求会跑完）。
 *
 * 与 `traeCheckin({ taskId })` 配对。取消后报告只含已执行账号 ⇒
 * 前端必须按 `total - results.length` 报「N 个未处理」，不能报全部成功。
 */
export function traeCheckinCancel(taskId: string): Promise<{ ok: boolean }> {
  return call("trae_checkin_cancel", { taskId });
}

/** 刷新剩余积分（不传 userId 即刷新该产品线全部）。
 *
 * ★ 2026-10-27：批量作用域额外回 `total` / `failed`，与既有的 `refreshed` 并存 ——
 * 只回成功数时，「部分失败」与「全部成功」在返回值上完全同形，页面无法如实提示。
 * 单账号作用域（`scope: "single"`）没有这两个字段（单账号失败会直接抛错）。
 */
export function traeRefreshCredits(
  userId?: string,
  variant?: TraeVariantId | null,
): Promise<{
  scope: "single" | "all";
  userId?: string;
  credits?: number;
  refreshed: number;
  /** 批量作用域：本轮尝试刷新的账号数。 */
  total?: number;
  /** 批量作用域：失败（跳过）的账号数。 */
  failed?: number;
  /** 批量作用域：失败账号的 `(userId, 错误消息)`，供页面如实提示原因。 */
  failures?: { userId: string; error: string }[];
}> {
  return call("trae_refresh_credits", { userId: userId ?? null, variant: variant ?? null });
}

/** 用 refresh_token 换新 JWT。 */
export function traeRefreshJwt(
  userId: string,
  variant?: TraeVariantId | null,
): Promise<{ userId: string; jwt: string; jwtExpHours: number | null; accounts: TraeAccount[] }> {
  return call("trae_refresh_jwt", { userId, variant: variant ?? null });
}

/** 清除冷却（不传 userId 即清除该产品线全部）。 */
export function traeClearCooldown(
  userId?: string,
  variant?: TraeVariantId | null,
): Promise<{ scope: "single" | "all"; userId?: string; cleared?: number }> {
  return call("trae_clear_cooldown", { userId: userId ?? null, variant: variant ?? null });
}

/**
 * 把旧「产品线」账号库并入**国内版**区域账号库（幂等）。
 *
 * 无参数：输入是磁盘上的旧库文件，输出是合并报告。**无旧库或已并完时 `changed`
 * 为 false**，因此页面加载时调一次是安全且廉价的。合并前后端会先把目标库
 * 备份到 `trae/backups/region-merge/<utc>/`，路径随 `backup` 回传。
 */
export function traeMergeLegacyRegions(): Promise<TraeLegacyMergeReport> {
  return call("trae_merge_legacy_regions");
}

/**
 * 切换前预检：目标快照的凭据与账号库是同一代吗（`trae_switch_preflight`）。
 *
 * 纯本地读，不关客户端、不写文件。`state === "stale"` 时说明快照比账号库旧，
 * 直接切换会恢复较旧凭据，可能需要重新登录；页面据此在
 * 统一重启确认框里给出警示，并把 `allowStaleSnapshot` 传给 {@link traeSwitchAccount}。
 */
export function traeSwitchPreflight(
  userId: string,
  variant?: TraeVariantId | null,
): Promise<TraeSwitchPreflight> {
  return call("trae_switch_preflight", { userId, variant: variant ?? null });
}

/**
 * 切换账号（含「先保存当前登录态」的兜底）。
 *
 * `variant` 决定读/写哪条产品线的快照与客户端目录。它是**数据维度**，
 * 故与其他可选参数同层放在 `options` 里，由后端 `parse_switch_options` 一并解析。
 *
 * ⚠️ **整包必须嵌在 `options` 键下**：桌面端命令签名是
 * `trae_switch_account(app, options: Value)`（单个 `Value` 参数），Tauri 按参数名
 * 取值，平铺传参会直接报 `missing required key options` —— 只有 webui 通道
 * （`api_trae_switch` 里 `body.get("options").unwrap_or(body)`）能容忍平铺。
 * 与 `traeCheckin` 同形；`scripts/check-api-contract.cjs` 的「单 Value 参数」规则
 * 会守住这条不变式。
 *
 * ## ★ 失败必须**抛错**，不能把 `success:false` 当正常返回值交出去
 *
 * 后端 `switch_account` 的失败是**正常返回**一份带 `steps` 的报告（`success:false`），
 * 不是传输错误。于是「Promise resolve 了」与「切换成功了」被混为一谈：页面在 resolve
 * 之后无条件弹「{label}完成」，用户在绿勾里看到的是**一句谎话**。
 *
 * 真机现场（2026-09-29 报障「切换成功但程序没打开、标记也没变」）：TraeCode 的目标
 * 账号没有登录态快照，后端在预检查就 return，`success:false` +「目标快照不存在」，
 * 而界面弹的是「切换TraeCode账号完成」—— 客户端当然没启动，当前账号标记当然没变。
 *
 * 所以在此收口，对齐 WorkBuddy 侧 `switch_account`（走 `Result`：失败即 `Err`，
 * 前端 `catch` 报错、`toast.success` 只在成功路径上）。**本函数是 Trae 侧唯一入口**，
 * 在这里判一次，未来新增调用点自动被覆盖，不必指望每个页面都记得看 `success`。
 */
export async function traeSwitchAccount(options: {
  userId: string;
  launch?: boolean;
  proxyPort?: number | null;
  resetDevice?: boolean;
  variant?: TraeVariantId | null;
  /**
   * 用户已确认「快照凭据比账号库旧，仍然切换」。
   *
   * 缺省 `false`：后端在关闭客户端之前拒绝，避免未经确认恢复较旧凭据。
   */
  allowStaleSnapshot?: boolean;
  /**
   * 缺快照时是否本地重建登录态（实验，`docs/specs/CLIENTLESS-AUTH-PLAN.md` §2.1）。
   *
   * 缺省 `false`：保留自动补存，失败只报告原因。`true` 时后端先重建槽位再切换，
   * 调用方必须已取得用户的重建确认（会轮换 refresh token）。
   */
  rebuildMissingSnapshot?: boolean;
  /**
   * 本次切换必须走「保存当前客户端登录态」的路径，而不是恢复既有快照。
   *
   * 失效账号的恢复场景传入：执行期若目标快照已出现（导入 / 并发保存）后端会中止，
   * 补存出的新凭据也必须成功采纳进账号库，否则切换不报成功。
   */
  requireLiveSave?: boolean;
}): Promise<TraeSwitchOutcome> {
  const outcome = await call<TraeSwitchOutcome>("trae_switch_account", {
    options: {
      userId: options.userId,
      launch: options.launch ?? true,
      proxyPort: options.proxyPort ?? null,
      resetDevice: options.resetDevice ?? false,
      allowStaleSnapshot: options.allowStaleSnapshot ?? false,
      rebuildMissingSnapshot: options.rebuildMissingSnapshot ?? false,
      requireLiveSave: options.requireLiveSave ?? false,
      variant: options.variant ?? null,
    },
  });
  if (!outcome?.success) {
    // 优先用后端给的 `error`（预检查失败时它已是可操作的一整句），
    // 退一步取最后一步的说明，两者都缺才用通用兜底。
    const last = outcome?.steps?.[outcome.steps.length - 1];
    throw new Error(
      outcome?.error ?? last?.message ?? t("trae.page.accounts.switchIncomplete"),
    );
  }
  return outcome;
}

/** 保存当前登录态到指定账号槽位。 */
export function traeSaveLogin(
  userId: string,
  variant?: TraeVariantId | null,
): Promise<{ userId: string; fileCount: number }> {
  return call("trae_save_login", { userId, variant: variant ?? null });
}

/**
 * 自动补存登录态快照：把「客户端此刻登录着、但还没有快照」的账号补存一份。
 *
 * 幂等，无需参数；没有可补的账号时返回空列表。自动保存失败只落在 `errors`，
 * 调用方应静默忽略（用户仍可手动保存）。
 */
export function traeAutosaveLogin(): Promise<{
  saved: Array<{
    variant: string;
    variantLabel: string;
    userId: string;
    name: string | null;
    fileCount: number;
  }>;
  /** 客户端运行中时，只把旧快照槽位收敛到账号库当前一代的账号（没有整目录复制）。 */
  refreshed?: Array<{
    variant: string;
    variantLabel: string;
    userId: string;
    name: string | null;
    fileCount: number;
  }>;
  errors: string[];
}> {
  return call("trae_autosave_login");
}

/** 备份当前登录态到槽位。 */
export function traeBackupProfile(
  slot: string,
  variant?: TraeVariantId | null,
): Promise<{ slot: string; fileCount: number }> {
  return call("trae_backup_profile", { userId: slot, variant: variant ?? null });
}

/** 用槽位快照覆盖客户端登录态（高级操作，应在客户端关闭时使用）。 */
export function traeRestoreProfile(
  slot: string,
  variant?: TraeVariantId | null,
): Promise<{ slot: string; fileCount: number }> {
  return call("trae_restore_profile", { userId: slot, variant: variant ?? null });
}

/** 删除登录态快照。 */
export function traeDeleteProfile(
  slot: string,
  variant?: TraeVariantId | null,
): Promise<{ slot: string }> {
  return call("trae_delete_profile", { slot, variant: variant ?? null });
}

/** 重置 6 层设备标识。 */
export function traeResetDevice(variant?: TraeVariantId | null): Promise<TraeDeviceResetReport> {
  return call("trae_reset_device", variantArgs(variant));
}
