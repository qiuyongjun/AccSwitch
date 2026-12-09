/**
 * 批量任务的**生命周期控制器**：进度、取消、卸载。
 *
 * ## 为什么需要它
 *
 * Trae 与 Qoder 的账号页各写了一份几乎相同的 `runBatch`：建 `AbortController`、
 * 存进 ref、写进度、`finally` 清空。两份实现的差异只在并发档位，但**收尾逻辑**
 * 已经出过同一类问题：
 *
 * - 旧批次结束时无条件 `setProgress(null)`，会把**新批次**刚写下的进度清掉
 *   （界面上的进度条突然消失，或停在 0/N）；
 * - 卸载后仍在飞的批次继续 `setState`，React 虽忽略，但会掩盖「切区后旧批次
 *   还在写状态」这类真实缺陷。
 *
 * 控制器把「哪一批」变成显式的**批次令牌**（每次 `run` 递增），所有写回都先比对
 * 令牌；`dispose()` 把令牌作废并永久禁止再写。
 *
 * ## 与 `mapWithConcurrency` 的分工
 *
 * `lib/concurrency.ts` 仍是**唯一的 worker 执行器**（固定并发、协作式中止、
 * 同序同长的稠密结果）。本模块只加生命周期，不复制调度逻辑。
 *
 * ## 取消语义（与执行器一致，勿改）
 *
 * 取消**只阻止尚未开始的项**：已取号的请求一定会跑完，其结果**保留在返回数组里**。
 * 原因：那些请求已经产生了副作用（签到已领取、凭据已续期），把它们改记成
 * `undefined` 会让页面报「未处理」并在重试时**重复执行**。
 * 令牌只作废**进度写回**，不作废已发生的结果。
 */
import { mapWithConcurrency } from "@/lib/concurrency";

/** 进度快照；`null` 表示当前没有在跑的批次（或已收尾）。 */
export interface BatchTaskProgress {
  done: number;
  total: number;
}

export interface BatchTaskOptions {
  /** worker 数上限（默认 3，与积分刷新同一档）。 */
  concurrency?: number;
  /** 每个 worker 两次任务之间的间隔（毫秒，默认 150）。 */
  gapMs?: number;
  /** 进度回调：开始/每完成一项/收尾（`null`）各一次。 */
  onProgress?: (progress: BatchTaskProgress | null) => void;
}

export interface BatchTaskController {
  /**
   * 跑一批。
   *
   * 返回与入参**同序同长**；被取消而没轮到的项是 `undefined`（缺席 ≠ 失败）。
   * `dispose()` 之后调用直接返回全 `undefined`，不执行 worker。
   */
  run<T, R>(
    targets: readonly T[],
    worker: (item: T, index: number) => Promise<R>,
  ): Promise<(R | undefined)[]>;
  /** 中止**当前**批次：只拦尚未开始的项，在途请求跑完且结果保留。 */
  cancel(): void;
  /** 作废当前批次并永久禁用：之后不再写进度、不再执行 worker。 */
  dispose(): void;
}

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_GAP_MS = 150;

export function createBatchTaskController(options: BatchTaskOptions = {}): BatchTaskController {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const gapMs = options.gapMs ?? DEFAULT_GAP_MS;

  /** 批次令牌：每次 `run` 递增；`dispose` 也递增，使在途批次立即过期。 */
  let seq = 0;
  let disposed = false;
  let currentAbort: AbortController | null = null;

  return {
    async run(targets, worker) {
      if (disposed) return targets.map(() => undefined);

      const mySeq = ++seq;
      const isCurrent = () => !disposed && seq === mySeq;
      const abort = new AbortController();
      currentAbort = abort;

      const emit = (progress: BatchTaskProgress | null) => {
        if (isCurrent()) options.onProgress?.(progress);
      };

      emit({ done: 0, total: targets.length });
      try {
        return await mapWithConcurrency(targets, worker, {
          concurrency,
          gapMs,
          signal: abort.signal,
          // 过期批次的进度直接丢弃：否则新批次会被旧批次的计数覆盖。
          onProgress: (done, total) => emit({ done, total }),
        });
      } finally {
        // 只有**自己仍是当前批次**时才清空：旧批次的收尾不得清掉新批次的进度。
        if (isCurrent()) {
          currentAbort = null;
          options.onProgress?.(null);
        }
      }
    },

    cancel() {
      currentAbort?.abort();
    },

    dispose() {
      disposed = true;
      // 令牌自增 ⇒ 在途批次的 `isCurrent()` 立刻为假，收尾不再写进度。
      seq += 1;
      currentAbort?.abort();
      currentAbort = null;
    },
  };
}
