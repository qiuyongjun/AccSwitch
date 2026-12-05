/**
 * `growth` —— 从 `src/lib/api.ts` 按业务动作拆出的模块（2026-12-05）。
 */
import { call } from "./core";

// ---------------------------------------------------------------------------
// 成长任务中心（仅 WorkBuddy · CN）
// ---------------------------------------------------------------------------
//
// 五个命令两宿主**同形**（桌面 `tauri::command` 与 webui `/api/growth-tasks/*` 返回同一
// 结构），故这里直接走统一 `call()`，不需要 `getCheckinStatusMap` 那种批量分叉。
//
// 语义要点（来自上游实测，读代码前先知道这三条）：
// 1. `accept` 只是报名，**不产生进度**；进度由行为事件上报点亮。
// 2. 上报 200 ≠ 计分，且计分异步 —— `growth_tasks_auto` 内部会轮询回读再领，
//    最坏耗时数十秒，调用方必须显示进行中状态并禁用重复点击。
// 3. 已有 `claimed` / 进度达标的任务会被跳过，重复点不会重复扣资源（幂等）。

/** 单个成长任务的视图（字段名与后端 `list_tasks_for` 输出逐字一致）。 */
export interface GrowthTaskItem {
  taskCode: string;
  title: string;
  description: string;
  /** 奖励积分。 */
  credit: number;
  /** 奖励能量。 */
  energy: number;
  target: number;
  current: number;
  /** 已格式化进度，如 `3/5` / `已领取` / `—`。 */
  progress: string;
  acceptStatus: string;
  locked: boolean;
  claimed: boolean;
  /** 进度达标且未领取 ⇒ 显示「领取」。 */
  claimable: boolean;
  /** 本工具能自动点亮（否则只展示进度）。 */
  autoable: boolean;
  /** 自动化的做法说明（`autoable` 时有值）。 */
  actionDesc: string;
}

export interface GrowthTasksView {
  ok: boolean;
  message?: string;
  tasks: GrowthTaskItem[];
  total?: number;
  claimable?: number;
  claimed?: number;
  autoable?: number;
  account?: string;
}

/** 单任务执行结果（`auto` / `claim_all` 的 `results[]`）。 */
export interface GrowthTaskRunResult {
  taskCode: string;
  title: string;
  /**
   * `claimed` 已领取 / `progressed` 已点亮但上游计分未落定 /
   * `skipped` 无需处理（已领 / 未解锁 / 同组事件已发过）/ `failed` 失败。
   */
  status: "claimed" | "progressed" | "skipped" | "failed";
  message: string;
  credit: number;
  energy: number;
}

export interface GrowthTaskAutoResult {
  ok: boolean;
  message?: string;
  account?: string;
  results: GrowthTaskRunResult[];
  claimed?: number;
  credit?: number;
  energy?: number;
}

export interface GrowthTaskClaimResult {
  ok: boolean;
  message: string;
  credit: number;
  energy: number;
  alreadyClaimed: boolean;
}

/** 拉取任务列表（只读）。 */
export function growthTasksList(scope: string, accountId: string): Promise<GrowthTasksView> {
  return call<GrowthTasksView>("growth_tasks_list", { scope, accountId });
}

/** 批量报名（不产生进度，只是把任务纳入「进行中」）。 */
export function growthTasksAccept(
  scope: string,
  accountId: string,
  codes: string[],
): Promise<{ ok: boolean; message: string }> {
  return call("growth_tasks_accept", { scope, accountId, codes });
}

/** 领取单个任务奖励。 */
export function growthTasksClaim(
  scope: string,
  accountId: string,
  code: string,
): Promise<GrowthTaskClaimResult> {
  return call<GrowthTaskClaimResult>("growth_tasks_claim", { scope, accountId, code });
}

/**
 * 只领不点亮：把当前所有「已达标未领取」的奖励一次收完。
 *
 * ★ 2026-10-23：UI 已把「领取全部」并进「一键完成」（抽屉任务页签只有一个总控按钮），
 * 且 `growth_tasks_auto`（见下）末尾也会收掉 `ACTIONS` 之外的可领任务 ⇒
 * 前端目前**没有**调用方，仅保留命令与 HTTP 路由（CLI / 脚本仍可用）。
 */
export function growthTasksClaimAll(scope: string, accountId: string): Promise<GrowthTaskAutoResult> {
  return call<GrowthTaskAutoResult>("growth_tasks_claim_all", { scope, accountId });
}

/**
 * 单账号「一键完成」：报名 → 逐任务点亮 → 回读 → 领奖 → **收尾领取剩余可领奖励**。
 *
 * ★ 2026-10-23：末尾多一步「收尾」—— 不在自动动作表里的手工任务若已达标未领，
 * 一并领掉。UI 据此把「领取全部」并进了「一键完成」：一个按钮 = 能领的全领 +
 * 能点亮的全点亮，用户不用再判断该点哪个（见 `GrowthTasksPanel.runAuto` 注释）。
 *
 * ⚠️ 耗时可观（含异步计分轮询）。UI 必须显示进行中并禁用重复点击 ——
 * 后端虽有同账号互斥闸兜底，但让用户等一个「点了没反应」的按钮更糟。
 */
export function growthTasksAuto(scope: string, accountId: string): Promise<GrowthTaskAutoResult> {
  return call<GrowthTaskAutoResult>("growth_tasks_auto", { scope, accountId });
}

/**
 * 单账号任务摘要（账号卡片上的「可领 / 可自动」提示标签）。
 *
 * 三个计数器**互斥**：可领的任务不同时算「可自动」。`idle` 为真时不挂标签。
 */
export interface GrowthTaskSummary {
  ok: boolean;
  total: number;
  claimable: number;
  autoable: number;
  claimed: number;
  /** 没有可领也没有可自动 ⇒ 卡片不挂标签。 */
  idle: boolean;
  /** `ok:false` 时的原因（凭证失效 / 企业号无成长体系等）。 */
  message?: string | null;
}

export interface GrowthTasksScanResult {
  ok: boolean;
  /** 本次是否直接命中了后端缓存（`true` = 零上游请求）。 */
  cached?: boolean;
  updatedAt?: number;
  /** 账号 id → 摘要。取不到的账号**不出现在这里**（不是 `ok:true` 的空摘要）。 */
  accounts: Record<string, GrowthTaskSummary>;
  message?: string;
}

/**
 * 扫描任务摘要。
 *
 * - 不传 `accountId` ⇒ 扫全部 CN 账号（首次较慢，账号间串行限速）；
 * - 传 `accountId` ⇒ **只刷这一个**（跑完任务后刷单卡，不为一张卡重扫全表）；
 * - `force=false` 且后端缓存未过期 ⇒ 零上游请求。
 */
export function growthTasksScan(
  scope: string,
  options?: { force?: boolean; accountId?: string },
): Promise<GrowthTasksScanResult> {
  const args: Record<string, unknown> = { scope };
  if (options?.force) args.force = true;
  if (options?.accountId) args.accountId = options.accountId;
  return call<GrowthTasksScanResult>("growth_tasks_scan", args);
}
