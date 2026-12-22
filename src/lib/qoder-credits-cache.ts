/**
 * Qoder **整区额度视图**的共享缓存（账号页 ↔ 积分页）。
 *
 * ## 为什么要共用一份
 *
 * 两个页面取的是同一条 `qoder_credits`（整区）：账号页要逐账号行，积分页要同一份
 * 视图的汇总。此前各持一套内存缓存 + 各自的窗口（账号页 30 秒 / 积分页 60 秒），
 * 统一积分新鲜度 TTL 后若仍分两份，会有两个后果：
 *
 * 1. 先访问账号页再进积分页（TTL 内）仍会再打一轮上游；
 * 2. 账号页单账号 / 批量刷新只改自己的状态，积分页缓存（15 分钟）继续显示旧视图。
 *
 * 现在两者落到 `stores/resources` 的同一把键 `qoder:usage-credits:<scope>`：
 * - **整区取数**（账号页控制器 / 积分页 loader）成功后写回；
 * - 账号页非强制额度取数在 TTL 内直接复用（[`fetchQoderCreditsView`]）；
 * - **部分刷新**（单账号 / 勾选批量）拿不到整区汇总，成功后 [`invalidateQoderCreditsView`]
 *   作废旧视图 —— 积分页下次进入重新取一份权威视图，不拿局部行冒充整区 summary。
 *
 * 本模块不持有第二份状态：值的形状与积分页 `useCachedResource` 约定一致
 * （`{ data: QoderCreditsView, at }`），新鲜度判定读条目的 `at`（成功写入时刻）。
 */
import * as api from "@/lib/api";
import type { QoderCreditsView } from "@/lib/api/qoder";
import { CREDIT_FRESHNESS_TTL_MS } from "@/lib/credit-freshness";
import { resourceKeys } from "@/lib/resource-keys";
import type { Scope } from "@/lib/scope";
import { useResourceStore } from "@/stores/resources";

/** 积分页 `useCachedResource` 的缓存值形状。 */
export interface QoderCreditsViewSnapshot {
  data: QoderCreditsView;
  at: number;
}

function viewKey(scope: Scope): string {
  return resourceKeys.qoder.usageCredits(scope);
}

/** 读一份 TTL 内的整区额度视图；缓存缺失 / 已过期 / 形状不符 ⇒ null。 */
export function peekFreshQoderCreditsView(scope: Scope): QoderCreditsView | null {
  const entry = useResourceStore.getState().entries[viewKey(scope)];
  const value = entry?.value as Partial<QoderCreditsViewSnapshot> | undefined;
  if (!entry || !value?.data || typeof entry.at !== "number") return null;
  if (Date.now() - entry.at >= CREDIT_FRESHNESS_TTL_MS) return null;
  return value.data;
}

/** 写入一份刚取到的整区额度视图（账号页与积分页共用这条缓存）。 */
export function writeQoderCreditsView(scope: Scope, view: QoderCreditsView): void {
  const snapshot: QoderCreditsViewSnapshot = { data: view, at: Date.now() };
  useResourceStore.getState().put(viewKey(scope), snapshot);
}

/**
 * 作废整区额度视图缓存。
 *
 * 用于**部分刷新**（单账号 / 勾选批量）：结果不是整区视图（summary 仍属整区），
 * 不能直接回写；作废后积分页下次进入重新取一份权威视图。
 */
export function invalidateQoderCreditsView(scope: Scope): void {
  useResourceStore.getState().invalidate(viewKey(scope));
}

/**
 * 账号页的整区额度取数：非 `force` 且缓存仍在统一 TTL 内 ⇒ 直接复用
 * （另一页刚取过就不再打一轮上游）；否则请求上游并写回共享缓存。
 *
 * ⚠️ `force` 必须透传：控制器在切换账号 / 写操作后的强制回读要绕过 TTL 拿新值，
 * 共享缓存不能把 `force` 当普通读取吞掉。
 */
export async function fetchQoderCreditsView(
  scope: Scope,
  options?: { force?: boolean },
): Promise<QoderCreditsView> {
  if (!options?.force) {
    const cached = peekFreshQoderCreditsView(scope);
    if (cached) return cached;
  }
  const view = await api.qoderCredits(scope);
  writeQoderCreditsView(scope, view);
  return view;
}
