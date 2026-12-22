/**
 * Qoder 账号页的**补充数据控制器**：额度 / 签到 / 程序位三路读取。
 *
 * ## 为什么从页面搬出来
 *
 * 这三路读取此前是 `QoderAccountsPage` 里的 100 行 `useCallback`：新鲜窗口、
 * 请求序号、分层落地、整批快照、失败保留旧值全部混在渲染函数里，任何一条语义
 * 都没有独立验证的入口。搬成「控制器（纯逻辑）+ hook（React 生命周期）」后：
 *
 * - 控制器可用假 loader 直接测时序与失败路径（见 `batch-task` 的同款做法）；
 * - 页面只保留列表筛选、动作与提示；
 * - 签到结果通过回调交给页面侧的 `useQoderCheckinModel`，**控制模块不反向依赖
 *   签到模型**（否则两边互相 import，谁先初始化都可能踩空）。
 *
 * ## 必须保住的四条语义（改动前逐条对着页面旧实现核过）
 *
 * 1. **三路并行、分层落地**：程序位是本机文件探测（毫秒级），额度 / 签到是上游
 *    请求（实测 ~4s）。谁先回来谁先回调，本地程序位绝不等慢上游。
 * 2. **单路失败保留旧值**：某一路失败时该路回调不触发，快照里的旧值原样保留；
 *    整批失败也不清缓存（清空会把「暂时取不到」显示成「没有额度」）。
 * 3. **两条新鲜窗口各管各的**（2026-12-22 统一积分契约）：额度走
 *    `CREDIT_FRESHNESS_TTL_MS`（15 分钟，与 WorkBuddy 账号页同一闸门），签到保留
 *    30 秒短窗口；每条通道**成功时**只写自己的时间戳，失败不写、下次重挂载仍会重试。
 * 4. **旧响应不覆盖当前**：按**作用域**维护请求序号；被取代的那一轮连回调都不发，
 *    收尾也不清「正在同步」。
 *
 * ## 快照为什么放在模块级 store
 *
 * 「切到别的页再切回来先渲染上次结果」依赖跨挂载存活。store 默认是模块级单例，
 * 测试可注入独立实例，避免用例之间互相污染。
 */
import type { Scope } from "@/lib/scope";
import { CREDIT_FRESHNESS_TTL_MS } from "@/lib/credit-freshness";
import type {
  QoderCheckinRow,
  QoderCreditsRow,
  QoderProgramStatus,
} from "@/lib/api/qoder";

/** 三路的上次成功快照（按作用域隔离）。 */
export interface QoderEnrichmentSnapshot {
  credits: Record<string, QoderCreditsRow>;
  checkinRows: Record<string, QoderCheckinRow>;
  checkinUnavailable: boolean;
  programs: QoderProgramStatus[] | null;
}

/** 控制器持有的三份表：快照 + 额度 / 签到各自的新鲜窗口时间戳。 */
export interface QoderEnrichmentStore {
  snapshots: Map<string, QoderEnrichmentSnapshot>;
  /** 各作用域额度上次成功读取时刻（长窗口：统一积分 TTL）。 */
  creditsFetchedAt: Map<string, number>;
  /** 各作用域签到上次成功读取时刻（短窗口：30 秒）。 */
  checkinFetchedAt: Map<string, number>;
}

export function createQoderEnrichmentStore(): QoderEnrichmentStore {
  return {
    snapshots: new Map(),
    creditsFetchedAt: new Map(),
    checkinFetchedAt: new Map(),
  };
}

/** 模块级默认 store：跨挂载 / 跨作用域复用，进程内唯一。 */
const defaultStore = createQoderEnrichmentStore();

/** 签到状态的新鲜窗口（非积分窗口，不随统一积分 TTL 改动）。 */
export const QODER_CHECKIN_FRESH_MS = 30_000;

/** 三路 loader 的最小返回形状（真实 API 函数结构兼容，测试可自由造假）。 */
export interface QoderProgramsSource {
  programs?: QoderProgramStatus[];
}
export interface QoderCreditsSource {
  accounts: QoderCreditsRow[];
}
export interface QoderCheckinSource {
  accounts: QoderCheckinRow[];
  unavailable: boolean;
}

export interface QoderAccountDataLoaders {
  loadPrograms(scope: Scope): Promise<QoderProgramsSource>;
  /**
   * `options.force` 与 `load(scope, { force })` 同源：控制器强制回读时 loader 也必须
   * 绕过自己的共享缓存（见 `fetchQoderCreditsView`），不能把 `force` 当普通读取吞掉。
   */
  loadCredits(
    scope: Scope,
    options?: { force?: boolean },
  ): Promise<QoderCreditsSource>;
  loadCheckin(scope: Scope): Promise<QoderCheckinSource>;
}

export interface QoderAccountDataCallbacks {
  /** 程序位先落地（本机探测，不等上游）。 */
  onPrograms?(programs: QoderProgramStatus[]): void;
  /** 额度整批成功时回调（按 uid 建好的 map）。 */
  onCredits?(rows: Record<string, QoderCreditsRow>): void;
  /** 额度原始行（供页面写跨重启展示缓存；失败行由页面自己过滤）。 */
  onCreditsLoaded?(rows: readonly QoderCreditsRow[]): void;
  /** 签到整批成功时回调。 */
  onCheckin?(rows: Record<string, QoderCheckinRow>, unavailable: boolean): void;
  /** 签到失败（页面据此标记「已尝试」，避免补取永久挂起）。 */
  onCheckinFailed?(): void;
  /** 签到通道因新鲜窗口未重取（同样算「已尝试」）。 */
  onCheckinWindowHit?(): void;
  /** 是否在飞（页头「正在同步」判据）。只在**当前批次**收尾时置回 false。 */
  onLoadingChange?(loading: boolean): void;
}

export interface QoderAccountDataOptions {
  loaders: QoderAccountDataLoaders;
  callbacks?: QoderAccountDataCallbacks;
  store?: QoderEnrichmentStore;
  /** 签到状态的新鲜窗口（默认 30 秒；测试可注入小值）。 */
  checkinFreshMs?: number;
  /** 额度的新鲜窗口（默认统一积分 TTL；测试可注入小值）。 */
  creditsFreshMs?: number;
  /** 可注入的时钟（测试用；默认 `Date.now`）。 */
  now?: () => number;
}

export interface QoderAccountDataController {
  /** 读一次三路（`force` 绕过新鲜窗口）。 */
  load(scope: Scope, options?: { force?: boolean }): Promise<void>;
  /** 作废该作用域的新鲜窗口（手动刷新写入新读数后调用）。 */
  invalidate(scope: Scope): void;
  /** 该作用域的当前快照（首屏占位用）。 */
  peek(scope: Scope): QoderEnrichmentSnapshot | undefined;
  /** 永久停用：在途批次的回调与收尾全部作废。 */
  dispose(): void;
}

export function createQoderAccountData(options: QoderAccountDataOptions): QoderAccountDataController {
  const { loaders, callbacks = {} } = options;
  const store = options.store ?? defaultStore;
  const checkinFreshMs = options.checkinFreshMs ?? QODER_CHECKIN_FRESH_MS;
  const creditsFreshMs = options.creditsFreshMs ?? CREDIT_FRESHNESS_TTL_MS;
  const now = options.now ?? Date.now;

  /** 每个作用域独立的请求序号：切区后的旧响应不得写新区的状态。 */
  const seqOf = new Map<string, number>();
  let disposed = false;

  return {
    async load(scope, loadOptions) {
      const force = loadOptions?.force === true;
      const snapshot = store.snapshots.get(scope);
      /* 两条窗口独立判定：额度长窗口（统一积分 TTL）、签到短窗口（30 秒）。
         「没有快照」或「没有该通道的成功时间戳」（含被 `invalidate` 清掉）一律视为过期；
         不能拿 `now() - 0 < TTL` 兜底 —— 注入小值时钟的测试里那会被误判成「还新鲜」。 */
      const creditsFetchedAt = store.creditsFetchedAt.get(scope);
      const checkinFetchedAt = store.checkinFetchedAt.get(scope);
      const creditsFresh =
        !force &&
        snapshot !== undefined &&
        creditsFetchedAt !== undefined &&
        now() - creditsFetchedAt < creditsFreshMs;
      const checkinFresh =
        !force &&
        snapshot !== undefined &&
        checkinFetchedAt !== undefined &&
        now() - checkinFetchedAt < checkinFreshMs;

      /* 签到窗口命中 ⇒ 本轮不重取签到，但仍要告诉页面「已尝试」（否则首屏签到补取
         会把「窗口内不重复请求」当成「没试过」，再逐账号补一轮上游）。 */
      if (checkinFresh) callbacks.onCheckinWindowHit?.();

      if (creditsFresh && checkinFresh) return;

      const mySeq = (seqOf.get(scope) ?? 0) + 1;
      seqOf.set(scope, mySeq);
      const isLive = () => !disposed && seqOf.get(scope) === mySeq;

      callbacks.onLoadingChange?.(true);

      // 三路独立结算：失败只吃掉自己那一路，不拖垮 / 不拖慢其它两路。
      // 窗口命中的通道本轮不发起请求（返回 null，快照合并时保留旧值）。
      const programTask = loaders.loadPrograms(scope).then(
        (view) => {
          if (!isLive()) return null;
          const next = view.programs ?? [];
          callbacks.onPrograms?.(next);
          return next;
        },
        () => null,
      );
      const creditTask: Promise<Record<string, QoderCreditsRow> | null> = creditsFresh
        ? Promise.resolve(null)
        : loaders.loadCredits(scope, { force }).then(
            (view) => {
              if (!isLive()) return null;
              const next = Object.fromEntries(view.accounts.map((row) => [row.uid, row]));
              callbacks.onCredits?.(next);
              callbacks.onCreditsLoaded?.(view.accounts);
              return next;
            },
            () => null,
          );
      const checkinTask: Promise<{
        rows: Record<string, QoderCheckinRow>;
        unavailable: boolean;
      } | null> = checkinFresh
        ? Promise.resolve(null)
        : loaders.loadCheckin(scope).then(
            (view) => {
              if (!isLive()) return null;
              const rows = Object.fromEntries(view.accounts.map((row) => [row.uid, row]));
              const unavailable = Boolean(view.unavailable);
              callbacks.onCheckin?.(rows, unavailable);
              return { rows, unavailable };
            },
            () => {
              if (isLive()) callbacks.onCheckinFailed?.();
              return null;
            },
          );

      const [nextPrograms, nextCredits, nextCheckin] = await Promise.all([
        programTask,
        creditTask,
        checkinTask,
      ]).finally(() => {
        // 只有当前批次收尾才清「正在同步」：被取代的一轮清掉会把新批次的指示一起关掉。
        if (isLive()) callbacks.onLoadingChange?.(false);
      });

      if (!isLive()) return;

      if (nextPrograms || nextCredits || nextCheckin) {
        const previous = store.snapshots.get(scope);
        store.snapshots.set(scope, {
          credits: nextCredits ?? previous?.credits ?? {},
          checkinRows: nextCheckin?.rows ?? previous?.checkinRows ?? {},
          checkinUnavailable: nextCheckin?.unavailable ?? previous?.checkinUnavailable ?? false,
          programs: nextPrograms ?? previous?.programs ?? null,
        });
      }
      /* 每条通道各自按「本轮是否真的成功」推进新鲜窗口；失败不写，下次重挂载仍重试。 */
      const at = now();
      if (nextCredits) store.creditsFetchedAt.set(scope, at);
      if (nextCheckin) store.checkinFetchedAt.set(scope, at);
    },

    invalidate(scope) {
      store.creditsFetchedAt.delete(scope);
      store.checkinFetchedAt.delete(scope);
    },

    peek(scope) {
      return store.snapshots.get(scope);
    },

    dispose() {
      disposed = true;
    },
  };
}

/** 读某作用域的快照（不创建控制器；供首屏占位与签到模型初值）。 */
export function peekQoderEnrichment(scope: Scope): QoderEnrichmentSnapshot | undefined {
  return defaultStore.snapshots.get(scope);
}

/**
 * 用别处（积分页 / 账号页一键刷新）刚取到的整区额度行写入默认快照。
 *
 * ## 为什么需要（共享视图缓存的**反向**同步，2026-12-22）
 *
 * 积分页刷新成功后若只写 `stores/resources` 的共享视图缓存，账号页控制器仍按自己的
 * `creditsFetchedAt`（更早的一轮）判定「还新鲜」⇒ 15 分钟窗口内进入账号页会跳过
 * 额度 loader、继续显示账号页那一轮旧读数 —— 用户刚点过「同步上游积分」却看不到新值。
 * 把同一份成功读数写进默认快照并推进额度时间戳，账号页首屏直接读到新行，
 * 也不会再为同一份数据多打一轮上游。
 *
 * 只更新 `credits` 与 `creditsFetchedAt`：签到 / 程序位沿用旧快照（没有旧快照时以空值
 * 占位，**不写签到时间戳** —— 下次进入账号页仍按 30 秒窗口重取签到）。
 */
export function primeQoderCreditsFor(
  scope: Scope,
  rows: Record<string, QoderCreditsRow>,
): void {
  const previous = defaultStore.snapshots.get(scope);
  defaultStore.snapshots.set(scope, {
    credits: rows,
    checkinRows: previous?.checkinRows ?? {},
    checkinUnavailable: previous?.checkinUnavailable ?? false,
    programs: previous?.programs ?? null,
  });
  defaultStore.creditsFetchedAt.set(scope, Date.now());
}
