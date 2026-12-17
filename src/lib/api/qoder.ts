/**
 * `qoder` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call, typedCall } from "./core";
import type { Scope } from "../scope";
import { fetchCheckinStatusMapInBatches } from "../checkin-status-batch";
import type { CheckinStatusEntry } from "./checkin";
import type { QoderAccountView, QoderAccountsView, QoderImportOutcome, QoderLocalSourcesView } from "./qoder-gateway";

// ---------------------------------------------------------------------------
// Qoder（第三个平台）
// ---------------------------------------------------------------------------
//
// ★ 全部命令**参数化 `scope`**：双区域是两本互不相通的账号库，缺 scope 就无从判断
//   该读哪本。`scope` 由 `resolve_scope_param` 在 core 侧 **fail-closed** 解析
//   （拼错即拒，绝不回落默认作用域）—— 前端这边只负责**如实传**。

/** Qoder 账号列表（按区域）。 */
export function getQoderAccounts(scope: Scope): Promise<QoderAccountsView> {
  return typedCall("get_qoder_accounts", { scope });
}

/** 本机凭据来源探测（只读；**不落库**）。 */
export function getQoderLocalSources(scope: Scope): Promise<QoderLocalSourcesView> {
  return typedCall("get_qoder_local_sources", { scope });
}

/** 从本机已登录的 Qoder 客户端导入账号。 */
export function qoderImportLocal(scope: Scope): Promise<QoderImportOutcome> {
  return call<QoderImportOutcome>("qoder_import_local", { scope });
}

/** 由 PAT 导入一条账号（纯本地，不访问上游）。 */
export function qoderImportPat(
  scope: Scope,
  pat: string,
  nickname?: string,
): Promise<QoderImportOutcome> {
  return call<QoderImportOutcome>("qoder_import_pat", { scope, pat, nickname: nickname ?? null });
}

/** 改备注（唯一的「只改一个字段」入口）。 */
export function qoderSetAccountRemark(
  scope: Scope,
  uid: string,
  remark: string | null,
): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("qoder_set_account_remark", { scope, uid, remark });
}

/** 删除一条账号。 */
export function qoderDeleteAccount(scope: Scope, uid: string): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("qoder_delete_account", { scope, uid });
}

/** 刷新一条 Qoder 账号的令牌（device / job / PAT 三路由；见 `qoder::refresh` 模块头）。 */
export interface QoderRefreshResult {
  ok: boolean;
  uid: string;
  /** `device` / `job` / `pat-exchange`。 */
  plan: string;
  accessTokenMasked: string;
  /** 新令牌过期时刻（毫秒时间戳）。 */
  expiresAt: number;
}

export function qoderRefreshAccount(scope: Scope, uid: string): Promise<QoderRefreshResult> {
  return call<QoderRefreshResult>("qoder_refresh_account", { scope, uid });
}

/** 一条账号的签到状态行（`ok=false` 时带 `error`；`unavailable` 是区域级结论）。 */
export interface QoderCheckinRow {
  uid: string;
  name: string;
  ok: boolean;
  error?: string;
  unavailable?: boolean;
  status?: string;
  active?: boolean;
  todayCheckedIn?: boolean;
  /** 今日签到窗口是否已开放（UTC+8 10:00）；`false` ⇒ 未开始，不能当「未签」。 */
  windowOpen?: boolean;
  nextWindowAt?: number;
  nextWindowText?: string;
  /** 列表落后于时钟（上游还没切到新一轮）—— 只有这一档才是「签到刷新中」。 */
  stale?: boolean;
  /** 上游答复里**没有**今日签到活动 ⇒ 按「不可签到」呈现（重试不会改变结果）。 */
  campaignMissing?: boolean;
  streakDays?: number;
  totalClaimDays?: number;
  rewardCredits?: number;
  totalRewardCredits?: number;
  nextClaimAt?: number;
  lastClaimedAt?: number;
}

/** 区域签到视图（国际版 `unavailable=true` + `reason`，不代表失败）。 */
export interface QoderCheckinStatusView {
  region: string;
  unavailable: boolean;
  reason: string | null;
  summary: { total: number; checked: number; claimable: number };
  accounts: QoderCheckinRow[];
}

export function qoderCheckinStatus(scope: Scope): Promise<QoderCheckinStatusView> {
  return call<QoderCheckinStatusView>("qoder_checkin_status", { scope });
}

/**
 * 逐账号「今日签到状态」（`qoder_checkin_status_map`；issue #47）。
 *
 * 与 Trae 侧、WB 侧**同一个条目形状**（`CheckinStatusEntry`），前端共用一套渲染。
 * 边界：未知 uid 不进 map（显示「—」）；`ok:false` ⇒ 「读不到」；国际版接口不存在时
 * 条目带上游原因，前端据此显示「本区域未开放」而不是「未签到」。
 */
export function qoderCheckinStatusMap(
  scope: Scope,
  accountIds: string[],
): Promise<Record<string, CheckinStatusEntry>> {
  if (accountIds.length === 0) return Promise.resolve({});
  // 后端单次最多 50 个、超出部分静默截断 ⇒ 这里统一分批，调用方无需自己切。
  return fetchCheckinStatusMapInBatches(accountIds, (batch) =>
    call<Record<string, CheckinStatusEntry>>("qoder_checkin_status_map", {
      scope,
      accountIds: batch.join(","),
    }),
  );
}

/** 单账号签到结果（状态驱动：`already` 幂等 / `disabled` 活动未开放）。 */
export interface QoderCheckinClaimResult {
  ok: boolean;
  uid: string;
  already?: boolean;
  disabled?: boolean;
  /**
   * `disabled` 的成因：上游活动列表里**没有签到类活动**（`campaignMissing`）。
   *
   * ★ 2026-11-19：这一档是「上游没发」而不是「接口坏了」，回执据此补一句原因，
   *   避免用户反复点签到。
   * ★ 2026-11-20 纠正：发不发由**账号侧**资格（试用 / 套餐状态）决定，与设备无关 ——
   *   同一设备同一天，两个账号可各自领到（`docs/specs/QODER-PLATFORM.md` §4）。
   */
  campaignMissing?: boolean;
  /**
   * 今日窗口还没开（每日 10:00 前）或活动尚未刷新：**未发起领取**。
   * 既不是成功也不是失败，前端不得计入失败 / 重试。
   */
  notStarted?: boolean;
  /** 窗口已按上游时间开启，但活动列表仍是上一轮：稍后刷新，同样不计失败。 */
  refreshing?: boolean;
  /** 下一个窗口（未开始时给出，便于界面提示「10:00 后再试」）。 */
  nextAvailableAt?: number;
  nextAvailableNote?: string;
  rewardCredits?: number;
  status?: string;
  rechecked?: boolean;
}

export function qoderCheckinClaim(scope: Scope, uid: string): Promise<QoderCheckinClaimResult> {
  return call<QoderCheckinClaimResult>("qoder_checkin_claim", { scope, uid });
}

/** 一个额度桶（套餐 / 资源包）的三标量。 */
export interface QoderQuotaBucket {
  remaining: number;
  used: number;
  total: number;
}

/** 一条账号的额度行（`ok=false` 时带 `error`；部分失败不被伪装成全额）。 */
export interface QoderCreditsRow {
  uid: string;
  name: string;
  ok: boolean;
  error?: string;
  remaining?: number;
  used?: number;
  total?: number;
  isExceeded?: boolean;
  /**
   * 当前**套餐/额度**的刷新时刻（Unix **毫秒**，Qoder SDK 的 `expiresAt` 口径）；
   * 缺值 ⇒ null。⚠️ 它只描述套餐桶：资源包逐包独立到期，不能拿它套在聚合余额上。
   */
  expiresAt?: number | null;
  /**
   * 上游哨兵「9999-12-31」= **不过期**（此时 `expiresAt` 为 null）。
   * 界面写「长期有效」，不把哨兵渲染成日期。
   */
  expiresForever?: boolean;
  /** 套餐内额度（上游 `userQuota`）；上游没给这个键 ⇒ 缺省 / null。 */
  planQuota?: QoderQuotaBucket | null;
  /** 加购资源包汇总（上游 `addOnQuota`）；没有加购额度 ⇒ 缺省 / null。 */
  addOnQuota?: QoderQuotaBucket | null;
  plan?: string | null;
  raw?: unknown;
}

/** 区域额度 / 套餐视图。 */
export interface QoderCreditsView {
  region: string;
  summary: { okAccounts: number; failedAccounts: number; remaining: number; total: number };
  accounts: QoderCreditsRow[];
}

/**
 * 区域额度 / 套餐视图。
 *
 * ★ 2026-10-27：`accountIds` 是**可选账号筛选**。省略 ⇒ 全区域（旧行为）；
 * 显式传空数组 ⇒ 没有目标账号（不发出上游请求，**不退化为全量**）。
 * 单账号刷新只传那一个 uid —— 上游请求在 core 里按筛选结果发出，前端不做过滤。
 */
export function qoderCredits(scope: Scope, accountIds?: string[]): Promise<QoderCreditsView> {
  return call<QoderCreditsView>("qoder_credits", {
    scope,
    ...(accountIds !== undefined ? { accountIds } : {}),
  });
}

// ---------------------------------------------------------------------------
// issue #111 · Qoder 网页端逐资源包明细
// ---------------------------------------------------------------------------
//
// ⚠️ 这些命令**仅桌面端可用**：逐包数据在网页端私有接口，只认浏览器登录后的会话
// Cookie，而只有 Tauri 的 `Webview::cookies()` 能读到它。headless 形态（Docker /
// npm CLI / 裸二进制）调用会得到结构化的「仅桌面端可用」错误 —— 那**不是**「该账号
// 没有资源包」，两者不得混为一谈。

/** 逐包探针结果（认领会话 + 取一次明细；`raw` 是上游原始响应，不含 Cookie）。 */
export interface QoderWebCreditProbe {
  /** 是否拿到了会话（`window` 现读 / `staged` 关窗前暂存 / `stored` 缓存）。 */
  hasSession: boolean;
  /** 会话来源：登录窗现读 / 关窗前暂存 / 本地缓存 / 无。 */
  source?: "window" | "staged" | "stored" | "none";
  cookieCount: number;
  /** 只给名称，**不含值**（Cookie 等价于完整身份凭据）。 */
  cookieNames: string[];
  /** 会话归属者是否与 `uid` 一致；不一致 ⇒ 明细必须丢弃。 */
  uidMatches?: boolean;
  /** 响应形状摘要（分组名 / 行数 / 行内键名），不含额度数值。 */
  shape?: unknown;
  /** 解析后的资源包（字段映射由真样本锚定）。 */
  packs?: QoderCreditPack[];
  /** 上游原始响应（仅探针返回）。 */
  raw?: unknown;
  message?: string;
}

/** 打开（或前置）Qoder 网页端登录窗，供用户登录一次。 */
export function qoderWebLoginOpen(
  scope: Scope,
): Promise<{ opened: boolean; url: string }> {
  return call<{ opened: boolean; url: string }>("qoder_web_login_open", { scope });
}

/** 关闭 Qoder 网页端登录窗（已关闭 ⇒ `closed=false`，不报错）。 */
export function qoderWebLoginClose(): Promise<{ closed: boolean }> {
  return call<{ closed: boolean }>("qoder_web_login_close", {});
}

/** 收割会话 Cookie 并探一次逐包接口（取证；命中即缓存，供下次免登录）。 */
export function qoderWebCreditPacksProbe(
  scope: Scope,
  uid: string,
): Promise<QoderWebCreditProbe> {
  return call<QoderWebCreditProbe>("qoder_web_credit_packs_probe", { scope, uid });
}

/** 网页会话状态（前端据此决定显示「登录」还是「已登录 / 需重新登录」）。 */
export interface QoderWebSessionStatus {
  /** 有新鲜且 uid 匹配的会话。 */
  hasSession: boolean;
  /** 有缓存但已过期或换过账号 ⇒ 该引导重新登录，而非当作「已登录」。 */
  expired: boolean;
  /**
   * 有会话但**还没被 uid 认领**（关窗前刚收割到）。
   *
   * ★ 这是「登录完关窗、还没探过一次」这个真实时刻的状态：此时 `hasSession` 仍是 false，
   * 但用户已经登录了 —— 界面必须给「读取逐包」而不是再说一次「去登录」。
   */
  pending?: boolean;
  source: "window" | "staged" | "stored" | "none";
  cookieNames: string[];
  savedAtMs: number;
  verifiedAtMs: number;
}

/**
 * 登录窗里现有的 Cookie（**只有名称 / 条数 / 指纹，没有值**）。
 *
 * 用途：前端轮询它来判断「用户是否已经在窗口里登录完」。为什么不轮询 probe ——
 * probe 一旦拿到非空 Cookie 就会真打上游，未登录时的匿名 Cookie 换来 401，
 * 401 又会清缓存，40 次轮询就是一串注定失败的请求 + 反复抹掉刚写的缓存。
 */
export interface QoderWebWindowCookies {
  /** 登录窗当前是否开着。 */
  windowOpen: boolean;
  cookieCount: number;
  cookieNames: string[];
  /** 集合指纹（不可逆）；空串 = 窗口没开 / 还没读到。变了即「登录态可能变了」。 */
  fingerprint: string;
}

/** 一个 Qoder 资源包（积分包）。字段名与上游 snake_case 逐字对应。 */
export interface QoderCreditPack {
  group: string;
  id?: string;
  source?: string;
  status?: string;
  limit: number;
  used: number;
  remaining: number;
  unit?: string;
  usagePercentage: number;
  isActive: boolean;
  /** 毫秒；缺省 = 无到期时间（上游 `expires_at = 0`）。 */
  expiresAtMs?: number;
}

/** 逐包汇总（后端算好，前端只显示）。 */
export interface QoderPackSummary {
  /** 有额度的包数（`limit > 0`）。 */
  count: number;
  /** 额度为 0 的占位条目数（套餐条目）。 */
  zeroCount: number;
  limit: number;
  used: number;
  remaining: number;
}

/** 「拿不到逐包」的原因 —— 前端按它选文案，不要统一显示「出错了」。 */
export type QoderPacksUnavailableReason =
  | "no_session"
  | "session_expired"
  | "session_mismatch"
  | "upstream";

export interface QoderWebCreditPacks {
  available: boolean;
  reason?: QoderPacksUnavailableReason;
  message?: string;
  packs: QoderCreditPack[];
  summary?: QoderPackSummary;
  verifiedAtMs?: number;
}

/** 读已缓存的网页会话取逐包明细（不弹登录窗；拿不到时给结构化原因）。 */
export function qoderWebCreditPacks(
  scope: Scope,
  uid: string,
): Promise<QoderWebCreditPacks> {
  return call<QoderWebCreditPacks>("qoder_web_credit_packs", { scope, uid });
}

/** 查询网页会话状态（只读）。 */
export function qoderWebSessionStatus(
  scope: Scope,
  uid: string,
): Promise<QoderWebSessionStatus> {
  return call<QoderWebSessionStatus>("qoder_web_session_status", { scope, uid });
}

/** 逐包取数的出站代理配置（两个区域各一个 URL；空 = 直连）。 */
export interface QoderWebProxyConfig {
  /** 国内版。缺省直连，一般不用填。 */
  cn: string;
  /** 国际版。国内网络直连会被上游按 IP 拦下 ⇒ 通常要填。 */
  global: string;
}

/** 读逐包出站代理配置（只读）。 */
export function qoderWebProxyGet(): Promise<QoderWebProxyConfig> {
  return call<QoderWebProxyConfig>("qoder_web_proxy_get", {});
}

/** 保存逐包出站代理配置（两个 URL 都先过后端形状校验）。 */
export function qoderWebProxySet(
  config: QoderWebProxyConfig,
): Promise<{ ok: boolean; config: QoderWebProxyConfig }> {
  return call("qoder_web_proxy_set", { config });
}

/**
 * 读登录窗里现有的 Cookie **名称与条数**（只读、不打上游）。
 *
 * 登录窗开着时轮询它：`fingerprint` 变化 ⇒ 用户在窗口里登录完了 ⇒ 再调一次
 * {@link qoderWebCreditPacksProbe} 认领会话。
 */
export function qoderWebWindowCookies(scope: Scope): Promise<QoderWebWindowCookies> {
  return call<QoderWebWindowCookies>("qoder_web_window_cookies", { scope });
}

/** 清除本地网页会话（「退出网页登录」；幂等）。 */
export function qoderWebSessionLogout(scope: Scope): Promise<{ cleared: boolean }> {
  return call<{ cleared: boolean }>("qoder_web_session_logout", { scope });
}

/**
 * 发起 Qoder 设备授权登录（PKCE S256）。
 *
 * ★ 形状与 WB 的 `oauthStart` **逐字同构**（`{loginId, verificationUri, expiresIn}`），
 * 因为前端复用同一套「发起 → 打开浏览器 → 轮询」的交互壳。差异只有一处：**必须带 scope**
 * —— 双区域各有自己的授权页与 `client_id`，缺 scope 无从判断该发哪一区的登录。
 */
export function qoderOauthStart(scope: Scope): Promise<QoderOAuthStartResult> {
  return call<QoderOAuthStartResult>("qoder_oauth_start", { scope });
}

/** 轮询一次 Qoder 登录结果（`{done, result?, error?}`；形状同 WB 的 `oauthStatus`）。 */
export function qoderOauthStatus(scope: Scope, loginId: string): Promise<QoderOAuthPollResult> {
  return call<QoderOAuthPollResult>("qoder_oauth_status", { scope, loginId });
}

/** OAuth 发起结果（与 `OAuthStartResult` 同形，独立命名以便按平台演进）。 */
export interface QoderOAuthStartResult {
  loginId: string;
  verificationUri: string;
  expiresIn: number;
}

/** OAuth 轮询结果：`result` 是**下发形态**的账号视图（不含令牌明文）。 */
export interface QoderOAuthPollResult {
  done: boolean;
  result?: QoderAccountView;
  error?: string;
}

/**
 * 一个程序位的状态（只读）。
 *
 * ★ `state` 是**四态**（`ready` / `missing` / `unreadable` / `empty`），不是布尔 ——
 * 四种状态对应四种不同的用户动作，压成「未检测到」会把用户引去重装一个装好的客户端。
 * ★ `running` 单独给：客户端在跑时不能切换（退出时内存态会覆盖我们写的）。
 */
export interface QoderProgramStatus {
  id: string;
  label: string;
  state: string;
  detail: string | null;
  running: boolean;
  /** 该程序位当前登着的账号 uid（`null` = 读不到）。 */
  currentUid: string | null;
}

export interface QoderProgramsView {
  region: string;
  programs: QoderProgramStatus[];
}

/** 切换结果（**不含令牌明文**，只有掩码与写入目标）。 */
export interface QoderSwitchResult {
  ok: boolean;
  program: string;
  region: string;
  uid: string;
  backupPath: string | null;
  written: { path: string; form: string; tokenMasked: string };
  /** 这次切换是否**关掉了**客户端（`restart` 且它本来在跑）。 */
  closedClient?: boolean;
  /** 是否已**重新拉起**客户端（`restart` 且启动成功）。 */
  relaunched?: boolean;
  /** 启动失败的原因（**切换本身已成功**，只是客户端没起来）。 */
  relaunchError?: string | null;
}

/** 程序位状态（只读）。 */
export function qoderProgramStatus(scope: Scope): Promise<QoderProgramsView> {
  return typedCall("qoder_program_status", { scope });
}

/**
 * 切换账号：把该账号的凭据**写回**指定程序位的登录态。
 *
 * ## `restart`（2026-10-31 · 对齐 WorkBuddy 的一键换号）
 *
 * - `true`：客户端在跑时**先关、写完再重开** —— 与 WorkBuddy 切换同体验；
 * - `false`：保留进程守卫（客户端在跑即拒绝），需要用户先自己退出客户端。
 *
 * ⚠️ 写客户端文件 + 可能关闭客户端 ⇒ 调用前必须已拿到用户的显式确认
 * （统一重启确认框），不要把 `restart` 默认成 `true` 直接调。
 */
export function qoderSwitchAccount(
  scope: Scope,
  program: string,
  uid: string,
  restart = false,
): Promise<QoderSwitchResult> {
  return call<QoderSwitchResult>("qoder_switch_account", { scope, program, uid, restart });
}

/** 改自定义分组（与备注同构；`null` / 空串 = 未分组）。 */
export function qoderSetAccountGroup(
  scope: Scope,
  uid: string,
  group: string | null,
): Promise<{ ok: boolean }> {
  return call<{ ok: boolean }>("qoder_set_account_group", { scope, uid, group });
}

/** 逐日用量的一天（**单位是 credits，不是 token** —— 见 `qoder::usage` 模块头）。 */
export interface QoderUsageDay {
  date: string;
  credits: number;
  requests: number;
  byModel: Array<{ model: string; credits: number }>;
}

/** 逐日用量视图。`unit` 恒为 `"credits"`；`source` 说明数据来源与局限（要展示给用户）。 */
export interface QoderUsageView {
  region: string;
  unit: string;
  days: QoderUsageDay[];
  totals: { credits: number; requests: number; sessions: number; models: number };
  byModel: Array<{ model: string; credits: number }>;
  source: {
    kind: string;
    paths: string[];
    sessions: number;
    exists: boolean;
    tokenCountsAvailable: boolean;
    note: string;
  };
}

/**
 * 逐日用量（`days` = 回看窗口，含今天；缺省由调用方决定）。
 *
 * ★ 单位是 **credits**：Qoder 客户端按 credits 计费，token 计数恒为 0 ⇒ 不伪造 token。
 */
export function qoderUsage(scope: Scope, days?: number): Promise<QoderUsageView> {
  // ⚠️ 实参必须是**对象字面量**（`check:api` 第 8 条要静态读出顶层 `scope`）——
  // 写成三元表达式会让门禁无法校验，从而漏掉「参数化只做一半」。
  return call<QoderUsageView>("qoder_usage", { scope, days: days ?? null });
}
