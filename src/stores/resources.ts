import { create } from "zustand";

/**
 * 跨挂载存活的「只读快照」缓存（stale-while-revalidate）。
 *
 * ## 为什么需要它
 *
 * 侧栏的产品分区（WorkBuddy / TraeWork）切换是靠**路由跳转**实现的，路由一跳，
 * 整棵页面组件就卸载重建。WorkBuddy 侧的页面数据放在 `stores/accounts.ts`
 * （模块级 zustand store，跨挂载存活），重挂载时数据还在，所以切回来是瞬时的；
 * Trae 侧的数据原本全挂在页面组件的 `useState` 上，卸载即丢 ⇒ 每次切回来都要
 * 重走一遍「骨架屏 + `Promise.all` 全套请求」，用户看到的就是「整个模块重新加载」。
 *
 * 本模块把「只读快照」的持有权从组件搬到 store：
 *
 * - **有缓存** ⇒ 重挂载**立刻**渲染真数据（不出骨架），同时在后台重新校验；
 * - **无缓存** ⇒ 照旧走骨架，语义与改造前完全一致；
 * - **`refresh()`**（`force: true`）供变更操作绕过缓存，拿到变更后的结果。
 *
 * ## 与 `stores/accounts.ts` 的分工
 *
 * `accounts.ts` 是**领域 store**：它知道账号、积分、region 的业务含义，还带乐观
 * 删除、积分请求去重等业务动作。本模块是**通用基础设施**：它只认「键 → 异步取数」，
 * 不含任何 Trae / WorkBuddy 的业务知识。领域 store 将来要接缓存也走这里。
 *
 * ## 键的约定
 *
 * 键必须**编码所有会影响结果的入参**（如 Trae 的产品线 `variant`）。键不同 = 快照
 * 不同，因此「切到另一条产品线」绝不会渲染出上一条线的数据 —— 这是本模块最容易
 * 出错的点：把变体漏出键外，就会让两条产品线互相串味。
 */

/** 单个键的快照条目。 */
export interface ResourceEntry<T = unknown> {
  /** 最后一次**成功**取到的值；从未成功过则为 `undefined`。 */
  value: T | undefined;
  /** 最后一次失败的**原始**错误。刻意不在这里格式化：格式化要用 `api.asError`，
   *  那会把 Tauri 依赖拖进本模块，而本模块要能脱离浏览器环境独立验证（见 `load`）。 */
  error: unknown;
  /** 是否有请求在飞。 */
  pending: boolean;
  /** 最后一次成功写入的时刻（ms）。 */
  at: number;
}

const EMPTY: ResourceEntry = { value: undefined, error: null, pending: false, at: 0 };

/** 同键在飞请求：重挂载（含 StrictMode 双调用）与快速来回切都复用它，不再发第二轮。 */
const inFlight = new Map<string, Promise<ResourceLoadResult>>();

/**
 * 同键请求序号。
 *
 * 过期判据用**序号**而不是「在飞表里的身份」：`force` 刷新会覆盖在飞表，
 * 若按身份比较，那个更早发出、更晚返回的旧请求会把新请求刚写好的值又改回去
 * （症状是「点完签到，界面上又变回签到前的积分」）。
 */
const seqOf = new Map<string, number>();

/**
 * 条目上限。
 *
 * 有些键是**跟着筛选条件走的**（如运行日志的 `kind × date × keyword`），
 * 键的集合随用户操作增长。没有上限的缓存就是内存泄漏 —— 而且症状很隐蔽
 * （长时间用下来才慢慢变大）。超限时按「最后一次成功写入的时刻」淘汰最旧的，
 * **正在请求中的条目不淘汰**（它的结果马上要写回来，淘汰了等于白跑一趟）。
 */
const MAX_ENTRIES = 32;

/** 淘汰最旧的若干条，直到条目数回到上限内。 */
function pruneOldest(entries: Record<string, ResourceEntry>): Record<string, ResourceEntry> {
  const keys = Object.keys(entries);
  if (keys.length <= MAX_ENTRIES) return entries;

  const evictable = keys
    .filter((key) => !entries[key].pending)
    .sort((a, b) => entries[a].at - entries[b].at);
  const next = { ...entries };
  for (const key of evictable) {
    if (Object.keys(next).length <= MAX_ENTRIES) break;
    delete next[key];
    inFlight.delete(key);
    seqOf.delete(key);
  }
  return next;
}

export interface ResourceLoadOptions {
  /** 不复用同键在飞请求，强制发一次新请求。**变更操作之后必须用它**。 */
  force?: boolean;
  /**
   * 新鲜窗口（ms）：窗口内已有值就直接复用，**连请求都不发**。
   *
   * 默认 `0` = 每次挂载都后台重校验。这是刻意的：缓存只负责「立刻有东西可渲染」，
   * 不负责减少请求 —— 用窗口省请求会引入「数据陈旧」这个新问题，而新鲜度与改造前
   * 完全一致才是零风险的做法。
   *
   * 只有「值明显不敏感、但重挂载很频繁」的消费方才适合放宽（侧栏那颗运行状态圆点）。
   */
  freshMs?: number;
}

/**
 * 一次取数的**显式结果**。
 *
 * `load` 原先只回 `Promise<void>` —— 失败被静默写进条目，调用方无法区分「刚刷新成功」
 * 与「刷新失败但保留了旧值」。刷新按钮的「已更新」状态、以及需要按层汇总的部分失败
 * 提示，都必须拿到这个判定；否则错误 toast 旁边仍会亮着「已更新」。
 *
 * ## `superseded`：被后续请求取代
 *
 * 同键允许多个 `force` 请求并发。先发请求随后成功时，其结果会因序号过期**不被写入**
 * （缓存保留后发请求的结果 / 错误）。此时既不能说「成功」（写入的不是它），
 * 也不能说「失败」（它自己没失败）—— 必须让调用方知道「结果已被取代」，
 * 避免把过期结果当成本轮刷新结论去弹提示或点亮「已更新」。
 */
export interface ResourceLoadResult {
  /** 本次请求是否可视为「刷新成功并已写入缓存」。被取代时为 false。 */
  ok: boolean;
  /** 本次结果是否因更新的同键请求而作废（缓存里的不是它）。 */
  superseded: boolean;
  error: unknown;
}

interface ResourceState {
  entries: Record<string, ResourceEntry>;
  load: (
    key: string,
    loader: () => Promise<unknown>,
    opts?: ResourceLoadOptions,
  ) => Promise<ResourceLoadResult>;
  /**
   * 写入一份**由其他页面 / 同源请求顺带拿到**的最新成功快照（例：Qoder 账号页的
   * 整区额度视图，积分页共用同一把键）。
   *
   * 与 [`patch`] 的区别：`put` 代表一次更新的校验结果 —— 刷新 `at`、清掉旧错误、
   * 递增序号让更早的在飞请求作废（避免它晚到后把新值盖回旧值）。
   */
  put: (key: string, value: unknown) => void;
  /**
   * 作废某键的快照（连同在飞请求）：下一次读取必须重新取数。
   *
   * 用于「部分刷新拿到的不是整区视图」这类不能直接回写的场景 —— 留着旧整区快照
   * 会让另一个页面继续展示刷新前的数据。
   */
  invalidate: (key: string) => void;
  /**
   * 就地改写快照值（乐观更新）。刻意不动 `at`：它表达的是「上次校验时刻」。
   *
   * `updater` 返回 `undefined` 表示「当前没有可改的值，不改动」——
   * 直接写回 `undefined` 会**清掉**已有快照（界面瞬间变空态），比不改更坏。
   *
   * 入参用 `unknown` 而非泛型：泛型方法放进 `create<…>()` 的对象字面量里，
   * 实现侧的 `T` 会被实例化成 `unknown` 而无法自洽。类型安全由
   * `useCachedResource` 的 `patch` 包装层提供（那里 `T` 是确定的）。
   */
  patch: (key: string, updater: (current: unknown) => unknown) => void;
}

export const useResourceStore = create<ResourceState>((set, get) => ({
  entries: {},

  async load(key, loader, opts) {
    const force = opts?.force === true;
    const freshMs = opts?.freshMs ?? 0;

    if (!force) {
      const entry = get().entries[key];
      if (entry?.value !== undefined && freshMs > 0 && Date.now() - entry.at < freshMs) {
        /* 窗口内直接复用有效快照时，不能把上一次刷新失败的错误继续留在条目里：
           调用方按 error 优先渲染会隐藏仍有效的缓存值（重挂载后仍是一整页失败态）。 */
        if (entry.error != null) {
          set((s) => {
            const current = s.entries[key];
            if (!current || current.error == null) return s;
            return { entries: { ...s.entries, [key]: { ...current, error: null } } };
          });
        }
        return { ok: true, superseded: false, error: null };
      }
      const existing = inFlight.get(key);
      if (existing) return existing;
    }

    const mySeq = (seqOf.get(key) ?? 0) + 1;
    seqOf.set(key, mySeq);
    const isStale = () => seqOf.get(key) !== mySeq;

    set((s) => ({
      entries: { ...s.entries, [key]: { ...(s.entries[key] ?? EMPTY), pending: true } },
    }));

    const run = (async (): Promise<ResourceLoadResult> => {
      try {
        const value = await loader();
        // 过期结果**不写入**，并且不能回报成功：缓存里留的是后发请求的结果。
        if (isStale()) return { ok: false, superseded: true, error: null };
        set((s) => ({
          entries: pruneOldest({
            ...s.entries,
            [key]: { value, error: null, pending: false, at: Date.now() },
          }),
        }));
        return { ok: true, superseded: false, error: null };
      } catch (error) {
        if (isStale()) return { ok: false, superseded: true, error };
        set((s) => ({
          entries: {
            ...s.entries,
            // 失败**保留旧值**：界面继续显示上一次成功的数据、页头另给错误提示，
            // 比把已有内容换成空态友好（与改造前「setError 但不清数据」一致）。
            [key]: { ...(s.entries[key] ?? EMPTY), error, pending: false },
          },
        }));
        return { ok: false, superseded: false, error };
      } finally {
        // 只有「自己仍是最新那次请求」时才清在飞标记，否则会把新请求的标记一起清掉。
        if (seqOf.get(key) === mySeq) inFlight.delete(key);
      }
    })();

    inFlight.set(key, run);
    return run;
  },

  put(key, value) {
    /* 新快照 = 更新的一次写入：递增序号并摘掉在飞表，
       更早发出的请求晚到时会被 `isStale()` 判为已取代，不会把新值盖回旧值。 */
    const mySeq = (seqOf.get(key) ?? 0) + 1;
    seqOf.set(key, mySeq);
    inFlight.delete(key);
    set((s) => ({
      entries: pruneOldest({
        ...s.entries,
        [key]: { value, error: null, pending: false, at: Date.now() },
      }),
    }));
  },

  invalidate(key) {
    /* 删序号让旧的在飞请求在 `isStale()` 处被判过期；删在飞表使下一次读取必须重新发请求。 */
    seqOf.delete(key);
    inFlight.delete(key);
    set((s) => {
      if (!(key in s.entries)) return s;
      const next = { ...s.entries };
      delete next[key];
      return { entries: next };
    });
  },

  patch(key, updater) {
    set((s) => {
      const current = s.entries[key] ?? EMPTY;
      const next = updater(current.value);
      if (next === undefined) return s;
      return { entries: { ...s.entries, [key]: { ...current, value: next } } };
    });
  },
}));
