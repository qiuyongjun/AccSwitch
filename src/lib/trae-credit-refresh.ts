/**
 * 「刷新 Trae 积分」的结果汇总（纯逻辑）。
 *
 * 后端 `trae_refresh_credits` 批量作用域会返回 `{ refreshed, total, failed, failures }`；
 * 前端必须按实际成功 / 失败数量提示，不能只要 Promise 没 reject 就报成功 ——
 * 所有账号都刷新失败时接口仍是正常返回（HTTP 200 / Tauri Ok）。
 */
export interface TraeCreditRefreshReport {
  scope?: string;
  refreshed?: number;
  total?: number;
  failed?: number;
  failures?: { userId?: string; error?: string }[];
}

export type TraeCreditRefreshRegionResult =
  | { ok: true; report: TraeCreditRefreshReport }
  | { ok: false; error: string };

export interface TraeCreditRefreshOutcome {
  level: "ok" | "partial" | "fail";
  ok: number;
  failed: number;
  /** 被 reject 的区域数（拿不到账号数，提示里与账号失败数分开说明）。 */
  rejected: number;
  /** 首个失败原因（凭据失效等，直接提示给用户）。 */
  error?: string;
}

/** 汇总各区域结果；`failed` 缺失时按 `total - refreshed` 推导。 */
export function summarizeTraeCreditRefresh(
  results: readonly TraeCreditRefreshRegionResult[],
): TraeCreditRefreshOutcome {
  let ok = 0;
  let failed = 0;
  let rejected = 0;
  let error: string | undefined;

  for (const result of results) {
    if (!result.ok) {
      rejected += 1;
      if (!error && result.error) error = result.error;
      continue;
    }
    const report = result.report ?? {};
    const refreshed = Math.max(0, Number(report.refreshed) || 0);
    const total = Number.isFinite(report.total)
      ? Math.max(0, Number(report.total))
      : undefined;
    const reportFailed = Number.isFinite(report.failed)
      ? Math.max(0, Number(report.failed))
      : total !== undefined
        ? Math.max(0, total - refreshed)
        : /* 连计数都没回、且一个都没刷新成功 ⇒ 不能当成功（保守按失败计）。 */
          refreshed === 0
          ? 1
          : 0;
    ok += refreshed;
    failed += reportFailed;
    if (!error) {
      const first = report.failures?.find((item) => item && typeof item.error === "string");
      if (first?.error) error = first.error;
    }
  }

  if (rejected > 0) {
    /* 被拒绝的区域拿不到账号数：只要没有任何账号刷新成功就是全失败，不能因为 ok/failed
       同时为 0 才判 fail（否则「一区全失败 + 另一区 reject」会误判成部分失败）。 */
    if (ok === 0) return { level: "fail", ok, failed, rejected, error };
    return { level: "partial", ok, failed, rejected, error };
  }
  if (failed > 0) {
    return {
      level: ok === 0 ? "fail" : "partial",
      ok,
      failed,
      rejected,
      error,
    };
  }
  return { level: "ok", ok, failed, rejected };
}
