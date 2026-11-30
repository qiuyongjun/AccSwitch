/**
 * 用量页的子 Tab 标识 —— **骨架（`UsagePage`）与各域视图页共用的唯一定义**。
 *
 * ## 为什么下沉到这里
 *
 * 这个联合类型原先只住在 `UsagePage.tsx` 里，视图页各自再写一份窄化版本
 * （`TokenUsageView` / `TraeUsageView`）。两边一旦不同步，`UsagePage` 传进来的
 * `view` 就会落到视图页的「兜底分支」—— 2026-11-30 审查实测：
 * WorkBuddy 与 Qoder 的「密钥」Tab 都因此渲染成了**趋势**视图，而 `tsc` 全绿
 * （`USAGE_PAGES` 当时用 `ElementType` 抹掉了 props 类型）。
 *
 * ⇒ 类型只有这一份；`USAGE_PAGES.tokens` 用 {@link UsageTokenView} 约束，
 * 「声明了 Tab 却没有渲染分支」改由门禁 `check-scope-registry.cjs` 拦住。
 *
 * ## 两个类型的边界
 *
 * - {@link UsageTab}：子 Tab 条上的**全部**取值（含 `credits`）；
 * - {@link UsageTokenView}：交给 Token 页的取值 —— **不含 `credits`**，
 *   因为积分是另一个页面（`CreditStatsPage` / `TraeCreditsPage` / `QoderCreditsPage`）。
 *
 * ⚠️ 新增一个 Tab = 这里加值 + `PLATFORM_TABS` 登记 + 对应视图页加分支 + 词表加文案，
 * 四处缺一即门禁红。不要靠「视图页兜底分支」接住新值（那正是死 Tab 的成因）。
 */

/** 用量页的子 Tab（与 `PLATFORM_TABS` 的取值一一对应）。 */
export type UsageTab = "trend" | "models" | "sessions" | "keys" | "credits";

/**
 * Token 页承载的视图 —— `UsageTab` 里除 `credits` 之外的全部取值。
 *
 * `trend` 同时是视图页的**默认分支**（`view = "trend"`），因此在渲染链里
 * 不需要 `view === "trend"` 的显式判断；其余取值必须有显式分支（门禁断言）。
 */
export type UsageTokenView = Exclude<UsageTab, "credits">;
