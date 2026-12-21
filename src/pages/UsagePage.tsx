/**
 * 「用量」工作台（PLAN §3.9 / **P3**）—— **一级四视图**：趋势 / 模型 / 会话 / 积分。
 *
 * ## 为什么是四视图而不是「Token / 积分」两级
 *
 * 原型（`demo-app.js` 的 `viewUsage`）把用量页的**子 Tab 定为一级四视图**
 * （趋势 / 模型 / 会话 / 积分）。改造前这里是「Token 统计 / 积分统计」两个子 Tab，
 * 每个再复用一整页旧实现 —— 与原型不一致（P3-ARCH §6 #6）。
 *
 * ## ★ 本页是「用量」的**唯一页骨架**（页头 / 子 Tab / 视图参数条 / 视图内容）
 *
 * 原型 `viewUsage`（`demo.js:987-996`）的结构是
 * **`页头 → seg（子 Tab）→ params → body`**，其中 `state.range` / `state.merge`
 * 是**页面级**的 —— 切子 Tab 时范围**不重置**。
 *
 * 因此**视图参数条由本页渲染一次**（`ViewParamBar`），四个视图页只消费
 * `range` / `combineAll` 两个 prop。改造前两条都散在视图页里，导致：
 * ① 同一件事两份实现（必然漂移）；② 切子 Tab 范围被悄悄重置回 30 天。
 *
 * ## 平台差异以**数据**表达（§6 #5）
 *
 * - **WorkBuddy**：五个视图（趋势 / 模型 / 会话 / 密钥 / 积分）；
 * - **Trae**：Token 统计数据源形状不同、且**没有会话副本能力** ⇒
 *   **不渲染缺数据源的 Tab**（不画空壳）：趋势 / 模型 / 密钥 / 积分；
 * - **Qoder**：单位是 credits；「模型」数据已有（后端逐日 `byModel`，趋势页已含
 *   按模型拆分，只是未单开 Tab），「会话」视图缺数据源（会话记录没有账号 uid）⇒ 趋势 / 密钥 / 积分。
 *
 * ⚠️ 上表只是**当前快照**，真值在 `PLATFORM_TABS`（平台 → Tab）与
 * `USAGE_PAGES`（平台 → 子页面）。两张表不一致时，门禁
 * 「每个声明的 Tab 都有渲染分支」会红 —— 2026-11-30 之前这里缺的就是这道检查：
 * WorkBuddy / Qoder 声明了「密钥」却没有渲染分支，点击后静默显示趋势。
 *
 * 差异只体现在 `PLATFORM_TABS` / `USAGE_PAGES` 两张**数据表**上 ——
 * 本页**不写** `product === "workbuddy" ? … : …`，骨架（页头 / Tab 条 / 参数条）逐值相同。
 *
 * ## 为什么仍 lazy 这些页面
 *
 * 这些页面各自很重（含 recharts）；合并进一个目的地后若都静态引入，
 * 「用量」的首次加载会同时拉多页。分开 lazy 之后，切 Tab 才加载另一个。
 */

import { lazy, Suspense, useEffect, useState, type ComponentType } from "react";
import { Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useLocation } from "react-router-dom";

import { ScopeChip } from "@/components/scope-chip";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ViewParamBar, type UsageViewProps } from "@/components/usage/view-param-bar";
import { useT } from "@/lib/i18n";
import { type Product, platformOfPath } from "@/lib/platforms/registry";
import { scopeOf } from "@/lib/scope";
import { useRefreshAction } from "@/lib/use-refresh-action";
import { useScope } from "@/lib/use-scope";
import { readPreferredCombineAll, writePreferredCombineAll } from "@/lib/usage-params";
import type { UsageTab, UsageTokenView } from "@/lib/usage-tabs";
import { DEFAULT_USAGE_WINDOW, type UsageWindow } from "@/lib/usage-window";
import type { TranslationKey } from "@/locales/zh";

/* 类型**只有一份**（`lib/usage-tabs.ts`）：视图页也从那里取，不再各写窄化版本。
   这里 re-export 只为保持外部既有 import 路径不变（当前无人使用，但别让改路径
   变成一次全仓搜索）。 */
export type { UsageTab, UsageTokenView };

/* 每个视图页**各自 lazy**（见文件头注释）。 */
const TokenStatsPage = lazy(() => import("@/pages/TokenStatsPage"));
const CreditStatsPage = lazy(() => import("@/pages/CreditStatsPage"));
const TraeTokenStatsPage = lazy(() => import("@/pages/TraeTokenStatsPage"));
const TraeCreditsPage = lazy(() => import("@/pages/TraeCreditsPage"));
const QoderUsagePage = lazy(() => import("@/pages/QoderUsagePage"));
const QoderCreditsPage = lazy(() => import("@/pages/QoderCreditsPage"));

/** 一级视图（与原型 `tabs` 一一对应；`keys` 为 2026-10-22 新增的第五项）。 */
const TAB_LABEL: Record<UsageTab, TranslationKey> = {
  trend: "wbStats.usage.view.trend",
  models: "wbStats.usage.view.models",
  sessions: "wbStats.usage.view.sessions",
  // ★ issue #76 / U4：按密钥看用量（数据源是网关日志的 `keyId`）。
  keys: "wbStats.usage.view.keys",
  credits: "wbStats.usage.view.credits",
};

/**
 * 平台 → 可用视图。
 *
 * ⚠️ Trae **不渲染**「会话」：平台**无会话副本能力**，网关日志也没有稳定的会话标识
 * ⇒ 缺数据源就**不画空壳**（§6 #5）—— 空 Tab 会让用户以为「数据是 0」，
 * 而实际是「没有这个数据」。
 *
 * ★ 2026-10-12：Trae **补上「模型」**（原先也没有）。判据是**数据**而不是习惯：
 * Trae 的网关日志提供 `models` 与 `modelDaily`（逐模型 × 逐日），
 * 原型的「模型」视图（模型数 / 头部模型 / 环形 / 排行 + 迷你趋势线）**每一项都能算出来**
 * ⇒ 按「有数据就渲染」补齐，与 WorkBuddy 的模型视图**同一套组件**。
 * 当时那条「Trae 没有与 WB 同形的数据源」的判断只对**趋势**视图的会话维度成立。
 */
const PLATFORM_TABS: Record<Product, UsageTab[]> = {
  /* ★ issue #76 / U4：「按密钥」出现在 **WB / Trae / Qoder** —— 判据是**日志里有没有 `keyId`**：
       · WB：`RequestMeta.key_id`（`8f1a1c4`）；
       · Trae：`record_request` 的 `key_id` 参数；
       · Qoder：`record_request` 的 `key_id` 参数（日志同样带归属 `keyScope`）；
       · 统一网关：中继未接，日志没有 keyId。
     ★ 2026-11-30：三个域的 keys 视图**都已接线**（此前 WB / Qoder 只有 Tab，
        没有渲染分支 —— 点击落在趋势视图上）。
     缺数据源就**不画空壳**（§6 #5）—— 一张全是「无密钥调用」的表比没有这一页更糟。 */
  workbuddy: ["trend", "models", "sessions", "keys", "credits"],
  trae: ["trend", "models", "keys", "credits"],
  /* ⚠️ Qoder 的「趋势」与「密钥」早就有数据源；「积分」在 #111 落地后有了
     余额快照（`qoder_credits`）⇒ 现在开三项。「模型」数据已有（后端逐日
     `byModel`，趋势页已含按模型拆分），只是未单开 Tab；「会话」视图缺数据源
     （会话记录没有账号 uid，反查不到人），不画空壳。 */
  qoder: ["trend", "keys", "credits"],
};

/**
 * 平台 → 子页面（Token 页 / 积分页）。
 *
 * ⚠️ **`tokens` 必须是 `ComponentType<{ view?: UsageTokenView } & UsageViewProps>`**
 * （2026-11-30 收紧）。此前是 `ElementType`，它把子页的 props 类型整个抹掉 ——
 * `PLATFORM_TABS` 里声明了 `keys`、子页却没有对应分支时，`tsc` 依然全绿，
 * 运行时静默落到 `TrendView`（WorkBuddy / Qoder 的「密钥」Tab 就这样死过）。
 *
 * 收紧后：子页的 `view` 若不含某个已声明的取值，**编译期**就会报「类型不兼容」；
 * 「声明了但没写分支」由 `check-scope-registry.cjs` 的
 * 「每个声明的 Tab 都有渲染分支」断言兜住（类型只能保证收下，不能保证渲染）。
 */
const USAGE_PAGES: Record<
  Product,
  {
    tokens: ComponentType<{ view?: UsageTokenView } & UsageViewProps>;
    credits: ComponentType<UsageViewProps>;
    /** 该平台的数据源能否**跨区域合并**（决定参数条要不要渲染合并态控件）。 */
    mergeScopes: boolean;
    creditControls: { headerRefresh: boolean; dateFilter: boolean };
  }
> = {
  workbuddy: {
    tokens: TokenStatsPage,
    credits: CreditStatsPage,
    mergeScopes: true,
    creditControls: { headerRefresh: false, dateFilter: true },
  },
  trae: {
    tokens: TraeTokenStatsPage,
    credits: TraeCreditsPage,
    mergeScopes: true,
    creditControls: { headerRefresh: true, dateFilter: true },
  },
  /* Qoder：**单位是 credits，不是 Token**（客户端按 credits 计费、token 计数恒为 0，
     三处取证见 `QoderUsagePage` 文件头）。
     积分页用 `QoderCreditsPage`（实时余额快照），趋势页仍是本地会话记录。
     ★ 2026-11-30：`tokens` 也消费 `view`（趋势 / 密钥）—— 原来的 `tokenViews: false`
        让「密钥」Tab 永远拿到趋势内容（死 Tab）。
     ⚠️ `mergeScopes: false`（2026-10-18）：Qoder 用量来自**本机客户端会话记录**，
        只扫当前区域的目录 ⇒ 合并两个区域没有可合并的数据，参数条那枚控件是死的。 */
  qoder: {
    tokens: QoderUsagePage,
    credits: QoderCreditsPage,
    mergeScopes: false,
    creditControls: { headerRefresh: false, dateFilter: false },
  },
};

export default function UsagePage({ defaultTab = "trend" }: { defaultTab?: UsageTab } = {}) {
  const t = useT();
  /* 平台从**路由**推：`/s/trae-cn/usage` 里就带着平台。 */
  const location = useLocation();
  const product = platformOfPath(location.pathname);
  const [region] = useScope(product);
  const scope = scopeOf(product, region);
  const tabs = PLATFORM_TABS[product];
  const [tab, setTab] = useState<UsageTab>(defaultTab);
  /* 切换平台时重置子 Tab：否则旧平台的 `tab` 状态会残留，切回原平台时又恢复成上次那个
     Tab —— 用户看到的是「点了别的平台再回来，定位没变但也没落在默认视图」。 */
  useEffect(() => {
    setTab(defaultTab);
  }, [product, defaultTab]);
  /* 平台切换后若旧 Tab 在新平台不可用（如从 WB 的「模型」切到 Trae），回落到首个可用视图。 */
  const active = tabs.includes(tab) ? tab : tabs[0];

  /**
   * ★ **页面级**视图参数（原型 `state.range` / `state.rangeMode` / `state.merge`）。
   *
   * 放在这里而不是各视图页里，是为了「切子 Tab 不重置」这条原型交互 ——
   * 也是「一条参数条」的实现前提（放在子页里就必然变成四条）。
   *
   * ⚠️ 局部变量**不叫 `window`**：那会屏蔽全局 `window`（`localStorage`、事件、
   * 未来任何一处 `window.*` 都会静默指向这个对象，`tsc` 也不报错）。
   *
   * `combineAll` 的初始值读**历史偏好键**（`readPreferredCombineAll`，兼容老用户），
   * 之后每次选择写入独立的新键（`writePreferredCombineAll`）⇒ 刷新后保持，
   * 且不再回写「各页独立」的两份旧键。
   */
  const [viewWindow, setViewWindow] = useState<UsageWindow>(DEFAULT_USAGE_WINDOW);
  const [combineAll, setCombineAll] = useState(() => readPreferredCombineAll());

  /** 合并态是**页面级视图参数**：改即持久化（旧键只读不写，见 `lib/usage-params.ts`）。 */
  function handleCombineAllChange(next: boolean) {
    setCombineAll(next);
    writePreferredCombineAll(next);
  }

  const { tokens: TokenPage, credits: CreditPage, mergeScopes, creditControls } = USAGE_PAGES[product];
  /* 页头刷新：只重挂**当前视图**（`key` 变化 ⇒ 子页面重新取数）。
     ⚠️ 不做「全局刷新信号」：四个视图数据源不同，重挂当前视图是唯一不会
     让「另一个视图的空请求」也一起打的方案。 */
  const [reloadKey, setReloadKey] = useState(0);
  /* 页头刷新的**进行中态**：动作本身只是重挂当前视图（`setReloadKey`），
     真正的取数由子页面自身呈现 —— 按钮侧给「至少 500ms」的吸底反馈即可。 */
  const { busy, run } = useRefreshAction();

  /** 四个视图页共用的受控 props（骨架相同、数据不同）。 */
  const viewProps = {
    viewWindow,
    /* ★ 合并态是**有效值**：`mergeScopes === false` 的平台（Qoder）参数条不渲染该控件，
       但全局持久化偏好仍可能为 true —— 原样透传会让「密钥」视图在看另一区域的日志。 */
    combineAll: combineAll && mergeScopes,
    onViewWindowChange: setViewWindow,
  };

  return (
    <div className="mx-auto flex w-full max-w-[1240px] min-w-0 flex-col px-7 pt-[26px] pb-[60px]">
      {/* 页头（原型 `viewUsage`，`:2823-2828`）：28px 标题 + 作用域副标题 + 刷新 + 只读 scope-chip。
          `.page-head { margin-bottom: 20px }`（`demo.css:178`）⇒ `mb-5`。 */}
      <header className="mb-5 flex items-start gap-4">
        <div className="min-w-0">
          <h1 className="text-[28px] font-[640] tracking-[-0.02em]">{t("nav.usage")}</h1>
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted-foreground">
            <ScopeChip scope={scope} />
            <span>· {t("pageHead.usage")}</span>
          </p>
        </div>
        <div className="grow" />
        {(active !== "credits" || creditControls.headerRefresh) && (
          <Button
            className="shrink-0"
            variant="outline"
            size="default"
            disabled={busy}
            title={t("wbStats.usage.refresh.localHint")}
            onClick={() => void run(() => setReloadKey((value) => value + 1))}
          >
            {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("wbStats.usage.refresh.local")}
          </Button>
        )}
      </header>

      {/* 子 Tab 条：原型 `.seg` 自带 `margin-bottom:16px`（`demo.js:993`）⇒ `mb-4`。
          不再多套一层 `mt-4` —— 那会与页头的 `mb-5` 叠加成 36px。 */}
      <Tabs className="mb-4" value={active} onValueChange={(value) => setTab(value as UsageTab)}>
        <TabsList>
          {tabs.map((value) => (
            <TabsTrigger key={value} value={value}>
              {t(TAB_LABEL[value])}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {/* ★ 视图参数条：**整页唯一一条**，三个平台共用（WB / Trae / Qoder）。
          合并态控件由 `USAGE_PAGES[product].mergeScopes` 决定是否渲染 ——
          Qoder 只有单区域数据源，渲染它等于给一个死开关。 */}
      {(active !== "credits" || creditControls.dateFilter) && (
        <ViewParamBar
          viewWindow={viewWindow}
          onViewWindowChange={setViewWindow}
          combineAll={combineAll}
          onCombineAllChange={handleCombineAllChange}
          canMergeScopes={mergeScopes}
        />
      )}

      {/* ⚠️ 不在这里加 `overflow-auto`：子页面**各自有滚动容器**，再套一层会出双滚动条。 */}
      <div className="min-h-0 flex-1">
        <Suspense fallback={<Skeleton className="h-32" />}>
          {/*
            ⚠️ **不写 `product === "workbuddy" ? … : …`**（P2 收敛清单第 5 项）：
            「哪些视图存在」由 `PLATFORM_TABS` 给出、「用哪个页面」由 `USAGE_PAGES` 给出，
            两者都已是**按平台的数据**。这里再判一次平台就是**第三份**平台知识，
            新增平台时必漏改。
            ★ 2026-11-30：`view` **无条件传给 Token 页**。此前 Qoder 因为
            `tokenViews: false` 拿不到 `view`，它的「密钥」Tab 只能渲染趋势内容。
            收下之后是否真的有分支，由类型 + 门禁两侧保证（见 `USAGE_PAGES` 注释）。
          */}
          {active === "credits" ? (
            <CreditPage key={reloadKey} {...viewProps} />
          ) : (
            <TokenPage key={reloadKey} view={active} {...viewProps} />
          )}
        </Suspense>
      </div>
    </div>
  );
}
