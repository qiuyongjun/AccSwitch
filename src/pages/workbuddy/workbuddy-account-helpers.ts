/**
 * WorkBuddy 账号页的**纯逻辑助手**（从 4100+ 行单文件拆出，2026-12-07 结构优化批次）。
 *
 * 只搬迁、不改行为：常量 / 类型 / 纯函数与拆分前逐字一致，页面与测试共用同一份实现。
 */
import * as api from "@/lib/api";
import type { AccountRefreshKind } from "@/lib/account-refresh";
import { formatExpiry } from "@/lib/format";
import type { Translate } from "@/lib/i18n";
import type { AccountMeta, AppStatus, Region } from "@/lib/types";

/**
 * WorkBuddy 卡片 / 表格菜单的刷新项。
 *
 * 2026-10-26 用户要求：刷新菜单 = 积分 / 旅行 / 签到状态 / 凭证状态（+ 任务项，
 * 由 `onRefreshTasks` 注入）。「刷新今日 Token」已从所有刷新菜单移除 ——
 * 卡片与表格都不再展示今日 Token，菜单里留入口会让人以为有东西会变；
 * Token 的重读仍留在指标块（用量页 / 抽屉）与续期后的自动补齐里。
 *
 * ★ 2026-10-26 补 `travel`：旅行 chip 在卡片上可见，但此前只有「一键刷新」能更新它。
 */
export const WB_MENU_REFRESH_KINDS = ["credits", "travel", "checkin", "credential"] as const satisfies readonly AccountRefreshKind[];

/**
 * 本机编辑器 / 插件状态探测的**挂载延迟**（毫秒）。
 *
 * 这组探测（CodeBuddy CLI / CN IDE / VS Code 插件 / JetBrains 插件）在 Windows 上
 * 每次都要 spawn PowerShell（实测每个 ~1s）。它们此前与账号列表、`get_status`、
 * 积分请求同时起跑 —— 前 25ms 内 4–6 个 PowerShell 并发，和首屏抢 CPU / 磁盘，
 * 把「当前登录」等核心读数一起拖慢。
 *
 * 它们只服务卡片上的辅助芯片，晚 1.2 秒无感；显式的「重新检测」入口仍走
 * 各自函数，不受此延迟影响。
 */
export const LOCAL_PROBE_DEFER_MS = 1200;

/**
 * 需要走「统一重启确认」的客户端（PLAN §3.15.3）。
 *
 * - `cli`：**例外** —— 不重开客户端，但当前 CLI 会话会中断（确认框不渲染「自动重开」）；
 * - `ide` / `vscode` / `jetbrains`：都是「先关 → 写凭证 → 再开」⇒ 默认勾选自动重开，
 *   并显式提示未保存文件风险。
 */
export type SwitchClient = "cli" | "ide" | "vscode" | "jetbrains";

export function isWorkbuddyCurrent(account: AccountMeta, current: AppStatus["current"] | undefined): boolean {
  if (!current) return false;
  return Boolean(
    (current.uid && (account.uid === current.uid || account.id === current.uid)) ||
      (current.email && account.email === current.email),
  );
}

/**
 * 「凭据」的状态补充文案：有效 ⇒ **具体到期时刻**（`MM-DD HH:mm`）；
 * 没有到期时间 ⇒ 长期有效；过期 / 需重登 ⇒ 先重新登录。
 *
 * 指标块与「凭据」页签共用这一处，口径不漂移（2026-10-26 用户要求：
 * 「可正常使用」不携带信息，换成到期时间）。
 *
 * ⚠️ `expiresAt` 只认**正数毫秒**：`0` 过 `formatExpiry` 会变成「—」，
 * 拼出来是「有效至 —」，比不写更糟。
 */
export function credentialHintOf(
  account: Pick<AccountMeta, "expiresAt" | "needsRelogin">,
  t: Translate,
  now: number,
): string {
  if (account.needsRelogin || (typeof account.expiresAt === "number" && account.expiresAt < now)) {
    return t("shared.stat.credentialBadSub");
  }
  return typeof account.expiresAt === "number" && account.expiresAt > 0
    ? t("shared.stat.credentialValidUntil", { date: formatExpiry(account.expiresAt) })
    : t("wbAccounts.card.forever");
}

/**
 * 并行查询今日签到；失败的账号不写入，由调用方保留原值。
 *
 * ★ 必须走 `api.getCheckinStatusMap`（**批量**），不要在这里对每个账号调
 * `api.getCheckinStatus` —— webui 端那个端点是**整端点**，逐个调用会变成
 * N × N 次上游签到查询（详见 `api.ts` 里该函数的文档）。
 */
export async function fetchTodayCheckinMap(
  accountIds: string[],
  region: Region,
  isStale?: () => boolean,
): Promise<Record<string, boolean>> {
  const entries = await api.getCheckinStatusMap(accountIds, region);
  // 整批回来后统一判一次陈旧：过期的结果一条都不用。
  if (isStale?.()) return {};
  const next: Record<string, boolean> = {};
  for (const [id, entry] of Object.entries(entries)) {
    // 只有**明确布尔**才算读数：上游成功但没给「今天签没签」时是 `null` ⇒ 保持未知。
    if (entry.ok && typeof entry.todayCheckedIn === "boolean") {
      next[id] = entry.todayCheckedIn;
    }
  }
  return next;
}

/**
 * 并行查询各账号今日旅行状态；失败账号进 `failedIds`，由调用方保留原值。
 *
 * ★ 同上：必须走批量的 `api.queryTravelStatuses`。
 */
export async function fetchTravelMap(
  accountIds: string[],
  region: Region,
  isStale?: () => boolean,
): Promise<api.TravelStatusQuery> {
  const result = await api.queryTravelStatuses(accountIds, region);
  if (isStale?.()) return { statuses: {}, failedIds: [] };
  return result;
}

// ---------------------------------------------------------------------------
// 版本状态（Tab 徽标 / 空态判定）
// ---------------------------------------------------------------------------

export type RegionPresence = "logged-in" | "installed" | "absent";

/**
 * 判定某版本的展示状态：
 * - logged-in：该 region 有当前登录账号（status.current 非空）。
 * - installed：客户端已安装（后端 status.installed === true）或账号库非空但未登录。
 * - absent：未检测到该版本（后端 status.installed === false，或状态与账号库均为空）。
 */
export function regionPresence(status: AppStatus | null, accounts: AccountMeta[]): RegionPresence {
  if (status?.current) return "logged-in";
  if (status?.installed === false) return "absent";
  if (status?.installed === true || accounts.length > 0) return "installed";
  return "absent";
}

