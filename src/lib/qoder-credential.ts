/**
 * Qoder 凭据恢复判定（卡片 / 页面 / 抽屉 / 侧栏共用同一份口径）。
 *
 * ## 为什么「登录时间过期」不等于「需要重新登录」
 *
 * `expiresAt` 只表示当前 access token 的到期时刻。Qoder 账号库里的账号通常同时带
 * `refresh_token`（`drt-` / `jrt-`）或长期 PAT（`pt-`）：后端在签到、状态查询、额度
 * 查询前会经 `ensure_access_for` 自动续期（必要时 `refresh_for` 换新令牌回写账号库）。
 * 若前端仅凭 `expiresAt < now` 就判定「登录已过期」并禁用签到，会把本可自动恢复的
 * 账号拦在门外，用户只能被引导去重新登录 —— 而实际上一次签到请求就能恢复。
 *
 * ⇒ 只有「已过期且**没有任何可自动续期的材料**」才属于需要人工重新登录的失效态。
 * 带续期材料的过期账号应先放行请求，由后端尝试自动恢复；恢复失败时后端会在错误里
 * 说明「自动续期失败 / 需要重新登录」，界面再如实展示。
 */
import type { QoderAccountView } from "@/lib/api/qoder-gateway";

/** 账号是否仍持有可自动续期的材料（刷新令牌或长期 PAT）。 */
export function qoderCredentialRenewable(
  account: Pick<QoderAccountView, "hasRefreshToken" | "hasPersonalToken">,
): boolean {
  return account.hasRefreshToken || account.hasPersonalToken;
}

/**
 * 登录态是否已失效且**无法自动恢复**（需要用户重新登录）。
 *
 * `expiresAt` 已由 core 归一成 Unix 毫秒，`null` = 到期未知（不判失效）。
 */
export function qoderCredentialNeedsRelogin(
  account: Pick<QoderAccountView, "expiresAt" | "hasRefreshToken" | "hasPersonalToken">,
  now = Date.now(),
): boolean {
  return (
    typeof account.expiresAt === "number" &&
    account.expiresAt < now &&
    !qoderCredentialRenewable(account)
  );
}
