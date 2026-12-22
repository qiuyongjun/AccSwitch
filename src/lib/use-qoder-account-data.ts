/**
 * 把 [`createQoderAccountData`] 接进组件。
 *
 * ## 分工
 *
 * - **控制器**（`qoder-account-data.ts`）：新鲜窗口、三路并行、请求序号、
 *   快照合并 —— 纯逻辑，可用假 loader 直接测。
 * - **本 hook**：把回调接到 React state；负责卸载时 `dispose()`，让在途批次的
 *   回调不再写状态。
 *
 * ## 三个页面侧回调
 *
 * - `onCheckin` / `onCheckinFailed`：交给 `useQoderCheckinModel`（读数与「已尝试」标记）。
 *   控制模块**不 import** 签到模型：反向依赖会让两边初始化顺序互相牵制。
 * - `onCreditsLoaded`：写跨重启展示缓存（`localStorage`）。
 *
 * ## 为什么 controller 是懒创建
 *
 * StrictMode 会在挂载后立刻 cleanup 再重放 effect。若在 render 时创建 controller、
 * 由 cleanup `dispose()`，重放后 ref 里留下的是**已销毁**的实例，之后所有 load 都
 * 静默失效。改成「effect 只负责销毁、首次使用时才创建」，重放后拿到的自然是新实例。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";

import * as api from "@/lib/api";
import type { QoderCheckinRow, QoderCreditsRow, QoderProgramStatus } from "@/lib/api/qoder";
import { fetchQoderCreditsView } from "@/lib/qoder-credits-cache";
import type { Scope } from "@/lib/scope";
import {
  createQoderAccountData,
  peekQoderEnrichment,
  type QoderAccountDataController,
} from "@/lib/qoder-account-data";

export interface UseQoderAccountDataOptions {
  scope: Scope;
  /** 签到整批成功（读数交给签到模型）。 */
  onCheckin(rows: Record<string, QoderCheckinRow>, unavailable: boolean): void;
  /** 签到失败或签到通道新鲜窗口命中时调用 —— 两者的「已尝试」语义相同。 */
  onCheckinFailed(): void;
  /** 额度原始行（页面据此写跨重启展示缓存）。 */
  onCreditsLoaded(rows: readonly QoderCreditsRow[]): void;
}

export interface UseQoderAccountDataResult {
  credits: Record<string, QoderCreditsRow>;
  programs: QoderProgramStatus[] | null;
  /** 三路是否在飞（页头「正在同步」判据之一）。 */
  loading: boolean;
  /** 读一次三路；`force` 绕过新鲜窗口（额度统一 TTL 15 分钟 / 签到 30 秒）。 */
  load: (options?: { force?: boolean }) => Promise<void>;
  /** 作废新鲜窗口（手动刷新写入新读数后调用）。 */
  invalidate: () => void;
  /** 清空展示层状态（空账号库时调用；不动跨挂载快照）。 */
  reset: () => void;
  /** 页面局部改写（单账号刷新 / 批量刷新后的乐观更新）。 */
  setCredits: Dispatch<SetStateAction<Record<string, QoderCreditsRow>>>;
  /** 切换模型会就地更新程序位（关窗 / 重启后的 running 态）。 */
  setPrograms: Dispatch<SetStateAction<QoderProgramStatus[] | null>>;
}

export function useQoderAccountData({
  scope,
  onCheckin,
  onCheckinFailed,
  onCreditsLoaded,
}: UseQoderAccountDataOptions): UseQoderAccountDataResult {
  // 首屏占位：跨挂载快照里上一次成功的结果（没有则空）。
  const [credits, setCredits] = useState<Record<string, QoderCreditsRow>>(
    () => peekQoderEnrichment(scope)?.credits ?? {},
  );
  const [programs, setPrograms] = useState<QoderProgramStatus[] | null>(
    () => peekQoderEnrichment(scope)?.programs ?? null,
  );
  const [loading, setLoading] = useState(false);

  // 回调每次渲染都可能是新函数；用 ref 转发，避免重建 controller（会丢请求序号）。
  const callbacksRef = useRef({ onCheckin, onCheckinFailed, onCreditsLoaded });
  callbacksRef.current = { onCheckin, onCheckinFailed, onCreditsLoaded };

  const controllerRef = useRef<QoderAccountDataController | null>(null);
  const getController = useCallback(() => {
    if (!controllerRef.current) {
      controllerRef.current = createQoderAccountData({
        loaders: {
          loadPrograms: (target) => api.qoderProgramStatus(target),
          /* 整区额度走账号页 ↔ 积分页共用的视图缓存：TTL 内另一页刚取过就直接复用，
             `force` 透传保证强制回读仍打上游。 */
          loadCredits: (target, options) => fetchQoderCreditsView(target, options),
          loadCheckin: (target) => api.qoderCheckinStatus(target),
        },
        callbacks: {
          onPrograms: setPrograms,
          onCredits: setCredits,
          onCreditsLoaded: (rows) => callbacksRef.current.onCreditsLoaded(rows),
          onCheckin: (rows, unavailable) => callbacksRef.current.onCheckin(rows, unavailable),
          onCheckinFailed: () => callbacksRef.current.onCheckinFailed(),
          // 签到通道窗口命中：本轮未重取签到，但「已尝试」的契约同样成立。
          onCheckinWindowHit: () => callbacksRef.current.onCheckinFailed(),
          onLoadingChange: setLoading,
        },
      });
    }
    return controllerRef.current;
  }, []);

  useEffect(
    () => () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    },
    [],
  );

  const load = useCallback(
    (options?: { force?: boolean }) => getController().load(scope, options),
    [getController, scope],
  );

  const invalidate = useCallback(() => {
    getController().invalidate(scope);
  }, [getController, scope]);

  const reset = useCallback(() => {
    setCredits({});
    setPrograms(null);
    setLoading(false);
  }, []);

  return {
    credits,
    programs,
    loading,
    load,
    invalidate,
    reset,
    setCredits,
    setPrograms,
  };
}
