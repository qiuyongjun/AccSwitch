/**
 * `schedule` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call, normalizeAccountMeta, regionArg } from "./core";
import type { AccountMeta, Region, RotateLog, RotateStatus, ScheduleConfig, ScheduleRunResult } from "../types";

// ---------------------------------------------------------------------------
// 定时任务排程（六类任务，全局单份，无需 region）
// ---------------------------------------------------------------------------

export function getScheduleConfig(): Promise<ScheduleConfig> {
  return call("get_schedule_config");
}

export function saveScheduleConfig(config: ScheduleConfig): Promise<ScheduleConfig> {
  return call("save_schedule_config", {
    config: config as unknown as Record<string, unknown>,
  });
}

/** 立即执行某一类定时任务（不等排程到点），用于保存排程后当场自证是否生效。 */
export function runScheduleTask(task: string): Promise<ScheduleRunResult> {
  return call("run_schedule_task", { task });
}

export function getRotateStatus(): Promise<RotateStatus> {
  return call("rotate_status");
}

export function runRotate(): Promise<{ status: string; reason?: string; error?: string; to?: string }> {
  return call("run_rotate");
}

export function getRotateLogs(): Promise<{ logs: RotateLog[] }> {
  return call("get_rotate_logs");
}

export function refreshAccountToken(accountId: string, region?: Region): Promise<AccountMeta> {
  return call<AccountMeta>("refresh_account_token", { accountId, ...regionArg(region) }).then(
    normalizeAccountMeta,
  );
}
