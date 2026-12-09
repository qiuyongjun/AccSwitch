/**
 * 把 [`createBatchTaskController`] 接进组件。
 *
 * ## 为什么不直接在页面里 `useRef(createBatchTaskController())`
 *
 * 1. **卸载即 `dispose`**：在途批次的 `onProgress` 必须在卸载后立刻停止写状态，
 *    而不是依赖「React 会忽略卸载后的 setState」；
 * 2. **StrictMode 安全**：controller 在 effect 里创建、cleanup 里销毁。若把
 *    `dispose()` 过的实例留在 ref 里，开发模式下 effect 重放后整个页面将**再也
 *    跑不了批量任务**（`run` 永久返回全 `undefined`）；
 * 3. 页面只关心 `progress / run / cancel`，不需要知道令牌与 AbortController。
 */
import { useCallback, useEffect, useRef, useState } from "react";

import {
  createBatchTaskController,
  type BatchTaskController,
  type BatchTaskProgress,
} from "@/lib/batch-task";

export interface UseBatchTaskOptions {
  concurrency?: number;
  gapMs?: number;
}

export interface UseBatchTask {
  /** 当前批次进度；`null` = 没有在跑的批次。 */
  progress: BatchTaskProgress | null;
  /** 跑一批，返回同序同长、未开始项为 `undefined` 的结果。 */
  run: BatchTaskController["run"];
  /** 中止当前批次（只拦未开始项）。 */
  cancel: () => void;
}

export function useBatchTask(options: UseBatchTaskOptions = {}): UseBatchTask {
  const { concurrency, gapMs } = options;
  const [progress, setProgress] = useState<BatchTaskProgress | null>(null);
  const controllerRef = useRef<BatchTaskController | null>(null);

  useEffect(() => {
    const controller = createBatchTaskController({ concurrency, gapMs, onProgress: setProgress });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      // 只清理自己这一个：effect 重放时新实例已经就位，不能被旧 cleanup 抹掉。
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, [concurrency, gapMs]);

  const run = useCallback<BatchTaskController["run"]>(
    (targets, worker) => {
      // 正常路径下 effect 已建好实例；兜底是为了「挂载后立刻触发」的极端时序，
      // 不把 null 抛给调用方。
      const controller =
        controllerRef.current ??
        (controllerRef.current = createBatchTaskController({
          concurrency,
          gapMs,
          onProgress: setProgress,
        }));
      return controller.run(targets, worker);
    },
    [concurrency, gapMs],
  );

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  return { progress, run, cancel };
}
