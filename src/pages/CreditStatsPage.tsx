/**
 * 「用量」工作台 · **积分视图**（P3 重做）。
 *
 * ## 与旧页面的差别
 *
 * 旧页是「官方请求明细 + 按模型分类 + 资源包」三块拼接；本版按原型**积分四视图**重做：
 * 统计 tile（可用 / 入账 / 消耗 / 即将过期）+ 每日收支柱 + 余额曲线 + 到期分布 + 积分流水。
 * 视图参数（范围 + 合并态）由 `UsagePage` **页面级**持有并传入（`UsageViewProps`）。
 *
 * ## ★ 关键取舍（P3-ARCH §6）
 *
 * - **#1 逐条入账可得、逐日聚合仍不可得**：签到流水**逐条**已能显示「+N」
 *   （`events[].amount`，来自上游签到状态额度；取不到时显示 `—`，不猜）；但后端
 *   `daily[]` 只由余额快照推导（**只有消耗侧**）⇒ 每日收支柱仍**只画消耗侧**（单向），
 *   「区间入账」tile 仍显示 `—` 并注明原因；
 * - **#2 账号 Token 占比环形 → 不渲染**（`TokenStatsSource` 无按账号 Token 分组）；
 * - **#3 网关状态码分布环形 → 不渲染**（用量页不持有该数据源）。
 *   即：原型积分页的两个环形**都不画**（数据不支持就不画）。
 *
 * ## 白屏防线
 *
 * 资源包名回落链（`packageName || packageCode`）过 `displayText` —— 后端可能吐对象，
 * 对象当 React 子节点会卸载整棵树（issue #2）。
 */

import { useMemo } from "react";
import { CalendarDays, CircleAlert, Coins, Loader2, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import { useShallow } from "zustand/react/shallow";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFrame } from "@/components/usage/chart-frame";
import { CreditBalanceArea } from "@/components/usage/credit-balance-area";
import { CreditDivergingBar } from "@/components/usage/credit-diverging-bar";
import { CreditExpiryBars } from "@/components/usage/credit-expiry-bars";
import { formatCredits } from "@/components/usage/format";
import { StatTiles, type StatTile } from "@/components/usage/stat-tiles";
import { useUsageWindowLabel, type UsageViewProps } from "@/components/usage/view-param-bar";
import * as api from "@/lib/api";
import { balanceCaption, singleSideCaption } from "@/lib/chart-caption";
import { displayText } from "@/lib/display-text";
import { formatDate } from "@/lib/format";
import { useLocale, useT } from "@/lib/i18n";
import type { CreditExpiry, CreditResource, RegionFilter } from "@/lib/types";
import { useCachedResource } from "@/lib/use-cached-resource";
import { creditRegions, creditResourcesByAccount } from "@/lib/usage-credit-resources";
import { useRefreshAction } from "@/lib/use-refresh-action";
import { useScope } from "@/lib/use-scope";
import { balanceCurve, creditDailyBars, expiryBuckets } from "@/lib/usage-charts";
import {
  dateKey,
  isWidestUsageWindow,
  usageWindowEndsToday,
  usageWindowKeys,
  usageWindowWidest,
} from "@/lib/usage-window";
import { selectRegionSlice, useAccountsStore } from "@/stores/accounts";
import { useResourceStore } from "@/stores/resources";

/**
 * 非强制加载时等待积分快照落盘的上限（ms）。
 *
 * 上游慢 / 挂起时（每次过期查询自带 30s 超时且会重试）不能让统计首屏被一批请求整体阻塞；
 * 到上限先取统计（快照稍后写入，下次读取 / 手动同步即可看到）。正常网络下远低于此值。
 */
const CREDIT_SNAPSHOT_WAIT_MS = 20_000;

/** 手动刷新先更新资源包，再读入新余额快照；普通访问只补缺失项。 */
async function loadCreditStats(region: RegionFilter, force: boolean) {
  const store = useAccountsStore.getState();
  await Promise.all(creditRegions(region).map(async (target) => {
    await store.reconcileAccounts(target);
    const slice = selectRegionSlice(useAccountsStore.getState(), target);
    const ids = slice.accounts.map((account) => account.id);
    /* ★ 必须等 `ensureCredits`：它会触发 `get_credit_expiry`，后者在后端写积分快照；
       `get_credit_statistics` 读的正是这份快照。此前用 `void` 提前返回，首次加载
       统计可能先于快照写入 ⇒ 柱图 / 余额曲线显示为空，且之后 creditMap 已有 ok 条目
       不再重取，只能靠手动刷新恢复。
       ⚠️ 但等待必须有上限：上游挂起时不能把统计页首屏一起拖住（到上限先取统计）。 */
    if (force) await store.refreshCredits(ids, { region: target });
    else {
      const creditsReady = store.ensureCredits(ids, target).catch(() => {});
      /* 与 `ensureCredits` 竞速：到上限先取统计，不等挂起的上游请求（也清掉定时器）。 */
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CREDIT_SNAPSHOT_WAIT_MS);
        void creditsReady.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }));
  return api.getCreditStatistics(force, region);
}

/** 资源包名回落链 —— **必须**过 `displayText`（对象当 React 子节点 ⇒ 白屏，issue #2）。 */
function resourceName(resource: CreditResource): string | null {
  return displayText(resource.packageName) || displayText(resource.packageCode) || null;
}

function formatDateTime(timestamp: number | null | undefined, locale: string): string {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleString(locale === "en" ? "en-US" : "zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** 当前区域与合并视图各自持有统计快照。 */
export default function CreditStatsPage({
  viewWindow,
  combineAll,
  onViewWindowChange,
}: UsageViewProps) {
  const t = useT();
  const locale = useLocale();
  const windowLabel = useUsageWindowLabel();
  const [scopeRegion] = useScope("workbuddy");
  const region: RegionFilter = combineAll ? "all" : scopeRegion;
  const key = `wb:usage-credits:${region}`;
  const { data: stats, loading, pending, error } = useCachedResource(key, () => loadCreditStats(region, false));
  const { busy, run } = useRefreshAction();

  /** 手动刷新需要同时绕过前端快照和统计接口自身的缓存。 */
  function refreshCredits() {
    return useResourceStore.getState().load(key, () => loadCreditStats(region, true), { force: true });
  }

  const refreshButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={busy || pending}
      title={t("wbStats.usage.refresh.upstreamHint")}
      onClick={() => void run(refreshCredits)}
    >
      {busy || pending ? <Loader2 className="animate-spin" /> : <RefreshCw />}
      {busy || pending
        ? t("wbStats.usage.refresh.upstreamBusy")
        : t("wbStats.usage.refresh.upstream")}
    </Button>
  );

  const { creditMap, globalCreditMap } = useAccountsStore(
    useShallow((state) => ({
      creditMap: region === "global" ? undefined : state.creditMap,
      globalCreditMap: region === "cn" ? undefined : state.global.creditMap,
    })),
  );
  const creditByAccount = useMemo(
    () => creditResourcesByAccount(region, stats?.accounts ?? [], creditMap ?? {}, globalCreditMap ?? {}),
    [region, stats, creditMap, globalCreditMap],
  );

  /* ★ 窗口直接进 `creditDailyBars`（**按日历日对齐、缺失日补 0**）。
     改造前是 `bars.slice(-range)` —— 那是「最后 N 个**有数据的**日子」，不是
     「最后 N 个**日历日**」：某段没消耗的日子会被静默跳过，窗口悄悄变长。
     加「自定义时间」后 `slice` 更是无法表达（窗口锚在过去的某一段上）。 */
  const bars = useMemo(
    () => (stats ? creditDailyBars(stats, viewWindow) : []),
    [stats, viewWindow],
  );
  const totalOut = bars.reduce((sum, bar) => sum + bar.outAmt, 0);

  const balancePoints = useMemo(
    () => (stats ? balanceCurve(bars, stats.summary.currentRemaining) : []),
    [bars, stats],
  );
  /**
   * 窗口内没有快照的天数（`creditDailyBars` 会按 0 消耗补齐 ⇒ 回推曲线出现平直段，图注披露）。
   * 必须用后端给出的真实快照日期：`stats.daily` 对缺失日也补 0，不能反推无快照天。
   * 旧后端没有 `snapshotDays` 时退回按 `daily` 日期差估算（只能覆盖快照起点之前的天数）。
   */
  const missingSnapshotDays = useMemo(() => {
    if (!stats) return 0;
    const have = new Set(
      stats.snapshotDays?.length
        ? stats.snapshotDays
        : stats.daily.map((point) => point.date),
    );
    return usageWindowKeys(viewWindow).filter((key) => !have.has(key)).length;
  }, [stats, viewWindow]);

  /** 到期分布数据源：把各账号的资源包并成一份（`CreditExpiry` 形状）。 */
  const { mergedExpiry, failedAccounts } = useMemo(() => {
    const resources: CreditResource[] = [];
    let failedAccounts = 0;
    for (const entry of creditByAccount.values()) {
      if (!entry.ok) failedAccounts += 1;
      else if (entry.resources) resources.push(...entry.resources);
    }
    const mergedExpiry: CreditExpiry = { ok: true, resources };
    return { mergedExpiry, failedAccounts };
  }, [creditByAccount]);

  const buckets = useMemo(() => expiryBuckets(mergedExpiry), [mergedExpiry]);
  const hasExpiry = buckets.some((bucket) => bucket.value > 0);
  /* ★ 2026-11-30：「即将过期」统一为 **7 天**口径，且数值与 hint **同源**。
     此前数值取 `expiringSoonRemaining`（后端 7 天），hint 却取 30 天轴的首个到期日
     ⇒ 会出现「0 · D+20」。现在两处都从 30 天轴的前 7 格派生。 */
  const soonBuckets = buckets.slice(0, 7);
  const expiringTotal = soonBuckets.reduce((sum, bucket) => sum + bucket.value, 0);
  const soonestDay = soonBuckets.find((bucket) => bucket.value > 0)?.day;

  /** 流水与图表同窗口：后端只保留最近一段历史，但参数条选了 7 天就只展示 7 天。 */
  const windowEvents = useMemo(() => {
    if (!stats) return [];
    const keys = new Set(usageWindowKeys(viewWindow));
    return stats.events.filter((event) => keys.has(dateKey(new Date(event.ts))));
  }, [stats, viewWindow]);

  const accountCount = stats?.accounts.length ?? 0;
  /** 真实快照时刻（`generatedAt` 是本次查询时刻，用它会把「未同步」显示成「刚刚更新」）。 */
  const lastSnapshotAt = useMemo(
    () =>
      (stats?.accounts ?? []).reduce(
        (max, account) => Math.max(max, account.lastSnapshotAt ?? 0),
        0,
      ),
    [stats],
  );
  const regionByAccountId = useMemo(() => {
    const map = new Map<string, string>();
    for (const account of stats?.accounts ?? []) {
      if (account.region) map.set(account.accountId, account.region);
    }
    return map;
  }, [stats]);
  /** 合并视图下同名账号要标出区域归属（与 Trae 积分流水同一口径）。 */
  const regionLabel = (target?: string | null) =>
    region === "all" && (target === "cn" || target === "global")
      ? ` · ${t(target === "cn" ? "shared.region.version.cn" : "shared.region.version.global")}`
      : "";
  const hasDailyFlow = bars.some((bar) => bar.inAmt > 0 || bar.outAmt > 0);
  const hasHistoricalUsage = Boolean(stats?.daily.some((point) => point.usage > 0));
  const hasWindowEvents = windowEvents.length > 0;
  const hasHistoricalEvents = (stats?.events.length ?? 0) > 0;
  const showFilteredEmpty =
    !hasDailyFlow && !hasWindowEvents && (hasHistoricalUsage || hasHistoricalEvents);

  const tiles: StatTile[] = [
    {
      icon: Coins,
      label: t("wbStats.usage.credits.available"),
      value: formatCredits(stats?.summary.currentRemaining),
      hint: t("wbStats.usage.credits.accountsHint", { count: accountCount }),
    },
    {
      icon: TrendingUp,
      label: t("wbStats.usage.credits.in"),
      value: "—",
      hint: t("wbStats.usage.credits.inHint"),
    },
    {
      icon: TrendingDown,
      label: t("wbStats.usage.credits.out"),
      value: totalOut > 0 ? `-${formatCredits(totalOut)}` : formatCredits(0),
    },
    {
      icon: CalendarDays,
      label: t("wbStats.usage.credits.expiring"),
      value: formatCredits(expiringTotal),
      hint: soonestDay
        ? t("wbStats.usage.credits.expiringHint", { days: soonestDay })
        : t("wbStats.usage.credits.expiringNone"),
    },
  ];

  const balanceCaptionText =
    balancePoints.length > 0
      ? balanceCaption(
          t,
          balancePoints[0].value,
          balancePoints[balancePoints.length - 1].value,
          balancePoints[0].baseline,
          usageWindowEndsToday(viewWindow),
          missingSnapshotDays,
        )
      : "";

  const widenButton = isWidestUsageWindow(viewWindow) ? undefined : (
    <Button
      size="sm"
      variant="outline"
      onClick={() => onViewWindowChange(usageWindowWidest())}
    >
      {t("wbStats.usage.empty.viewAll")}
    </Button>
  );

  return (
    /* ⚠️ 页头 / 子 Tab / **视图参数条**都由**上层** `UsagePage` 统一渲染
       （原型 `viewUsage` 只有一个「用量」页头、一条参数条）⇒ 本页只渲染视图内容。 */
    <div className="min-w-0">
      {error && (
        <Alert variant="destructive" className="mb-5">
          <CircleAlert />
          <AlertTitle>{t("wbStats.credit.loadFailed")}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            <span>{error}</span>
            {refreshButton}
          </AlertDescription>
        </Alert>
      )}

      {loading && !stats ? (
        <div className="space-y-4" aria-busy="true">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-56 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : !stats ? (
        !error && (
          <EmptyState
            icon={CircleAlert}
            title={t("wbStats.usage.empty.credits")}
            description={t("wbStats.usage.empty.creditsHint")}
            action={refreshButton}
          />
        )
      ) : (
        <div className="min-w-0 space-y-6">
          {/* 积分页顶部条（原型 `creditsHeadBar`）：说明 + 更新时间 + 上游同步入口。 */}
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="text-xs text-muted-foreground">{t("wbStats.credit.headBarHint")}</span>
            {lastSnapshotAt > 0 && (
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {t("wbStats.usage.refresh.updatedAt", { time: formatDate(lastSnapshotAt) })}
              </span>
            )}
            <div className="grow" />
            {!error && refreshButton}
          </div>

          {failedAccounts > 0 && (
            <Alert variant="warning">
              <CircleAlert />
              <AlertDescription>
                {t("wbAccounts.toast.quickRefreshCreditsFailed", { failed: failedAccounts })}
              </AlertDescription>
            </Alert>
          )}

          <StatTiles tiles={tiles} ariaLabel={t("wbStats.credit.overviewAria")} />

          {hasDailyFlow ? (
            <ChartFrame
              title={t("wbStats.usage.credits.dailyTitle")}
              caption={singleSideCaption(t)}
              ariaLabel={t("wbStats.usage.credits.dailyAria")}
              exportRange={windowLabel(viewWindow)}
            >
              <CreditDivergingBar bars={bars} />
            </ChartFrame>
          ) : !hasWindowEvents ? (
            /* 有待过期积分时页面并非空页（下方会渲染到期图），不能再摆一块「没有消耗」空态。 */
            hasExpiry ? null : showFilteredEmpty ? (
              <EmptyState
                icon={Coins}
                title={t("wbStats.usage.empty.filtered")}
                description={t("wbStats.usage.empty.filteredHint")}
                action={widenButton}
              />
            ) : (
              <EmptyState
                icon={Coins}
                title={
                  accountCount === 0
                    ? t("wbStats.usage.empty.credits")
                    : t("wbStats.usage.credits.noUsageTitle")
                }
                description={
                  accountCount === 0
                    ? t("wbStats.usage.empty.creditsHint")
                    : t("wbStats.usage.credits.noUsageHint")
                }
                action={refreshButton}
              />
            )
          ) : null}

          {hasDailyFlow || hasExpiry ? (
            <div className="grid min-w-0 gap-6 lg:grid-cols-2">
              {hasDailyFlow && balancePoints.length > 0 ? (
                <ChartFrame
                  title={t("wbStats.usage.credits.balanceTitle")}
                  caption={balanceCaptionText}
                  ariaLabel={t("wbStats.usage.credits.balanceTitle")}
                  exportRange={windowLabel(viewWindow)}
                >
                  <CreditBalanceArea points={balancePoints} />
                </ChartFrame>
              ) : null}
              {hasExpiry ? (
                <ChartFrame
                  title={t("wbStats.usage.credits.expiryTitle")}
                  caption={t("wbStats.usage.credits.expiryDesc")}
                  ariaLabel={t("wbStats.usage.credits.expiryAria")}
                >
                  <CreditExpiryBars buckets={buckets} />
                </ChartFrame>
              ) : null}
            </div>
          ) : null}

          {windowEvents.length > 0 ? (
            <section className="min-w-0 space-y-2.5" aria-labelledby="credit-ledger-title">
              <div className="px-1">
                <h2 id="credit-ledger-title" className="text-[13px] font-medium leading-5">
                  {t("wbStats.usage.credits.flowTitle")}
                </h2>
                <p className="text-[11px] text-muted-foreground">
                  {stats.retentionDays > 0
                    ? t("wbStats.usage.credits.flowNoteRetained", { days: stats.retentionDays })
                    : t("wbStats.usage.credits.flowNote")}
                </p>
              </div>
              <Card className="min-w-0 gap-0 overflow-hidden rounded-xl py-0 shadow-none">
                <div className="min-w-0 overflow-x-auto">
                  <table className="w-full min-w-[560px] text-left text-xs">
                    <thead className="bg-muted/45 text-muted-foreground">
                      <tr>
                        <th scope="col" className="px-4 py-2.5 font-medium">
                          {t("wbStats.usage.credits.colTime")}
                        </th>
                        <th scope="col" className="px-3 py-2.5 font-medium">
                          {t("wbStats.usage.credits.colAccount")}
                        </th>
                        <th scope="col" className="px-3 py-2.5 text-right font-medium">
                          {t("wbStats.usage.credits.colAmount")}
                        </th>
                        <th scope="col" className="px-4 py-2.5 font-medium">
                          {t("wbStats.usage.credits.colNote")}
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {windowEvents.map((event, index) => {
                        const account =
                          (displayText(event.accountName) ||
                            t("wbStats.usage.credits.unknownAccount")) +
                          regionLabel(
                            event.accountId ? regionByAccountId.get(event.accountId) : null,
                          );
                        if (event.kind === "usage") {
                          return (
                            <tr key={`usage-${event.ts}-${index}`} className="border-t border-border/60">
                              <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                                {formatDateTime(event.ts, locale)}
                              </td>
                              <td className="max-w-[160px] truncate px-3 py-2.5" title={account}>
                                {account}
                              </td>
                              <td className="px-3 py-2.5 text-right tabular-nums text-warning">
                                -{formatCredits(event.amount)}
                              </td>
                              <td className="px-4 py-2.5 text-muted-foreground">
                                {t("wbStats.usage.credits.usageNote")}
                              </td>
                            </tr>
                          );
                        }
                        const note =
                          event.result === "success"
                            ? t("wbStats.usage.credits.checkinSuccess")
                            : event.result === "already"
                              ? t("wbStats.usage.credits.checkinAlready")
                              : t("wbStats.usage.credits.checkinError");
                        // 逐条「+N」：拿到上游额度才显示，拿不到保持「—」（不猜、不摆「+0」）。
                        const reward =
                          typeof event.amount === "number" && event.amount > 0 ? event.amount : null;
                        return (
                          <tr key={`checkin-${event.ts}-${index}`} className="border-t border-border/60">
                            <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                              {formatDateTime(event.ts, locale)}
                            </td>
                            <td className="max-w-[160px] truncate px-3 py-2.5" title={account}>
                              {account}
                            </td>
                            <td
                              className={
                                reward === null
                                  ? "px-3 py-2.5 text-right tabular-nums text-muted-foreground"
                                  : "px-3 py-2.5 text-right tabular-nums text-success"
                              }
                            >
                              {reward === null ? "—" : `+${formatCredits(reward)}`}
                            </td>
                            <td className="px-4 py-2.5 text-muted-foreground">
                              {note}
                              {displayText(event.error) ? ` · ${displayText(event.error)}` : ""}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </Card>
            </section>
          ) : hasDailyFlow && stats.events.length > 0 ? (
            /* 有流水、但都不在当前窗口 ⇒ 说明「被窗口筛没」并给出口；无每日消耗时上方已统一展示空态。 */
            <EmptyState
              icon={Coins}
              title={t("wbStats.usage.empty.filtered")}
              description={t("wbStats.usage.empty.filteredHint")}
              action={widenButton}
            />
          ) : null}

          {accountCount > 0 ? (
            <section className="min-w-0 space-y-2.5" aria-labelledby="credit-resource-title">
              <h2 id="credit-resource-title" className="px-1 text-[13px] font-medium leading-5">
                {t("wbStats.credit.creditDetailTitle")}
              </h2>
              <Card className="min-w-0 gap-0 overflow-hidden rounded-xl py-0 shadow-none">
                <div className="divide-y divide-border/60">
                  {stats.accounts.map((account) => {
                    const entry = creditByAccount.get(account);
                    const resources = entry?.resources ?? [];
                    const name =
                      (displayText(account.accountName) || account.accountId) +
                      regionLabel(account.region);
                    return (
                      <div key={`${account.region ?? region}:${account.accountId}`} className="min-w-0 px-4 py-3 sm:px-5">
                        <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate font-medium" title={name}>
                            {name}
                          </span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {formatCredits(account.currentRemaining)}
                          </span>
                        </div>
                        {entry?.ok === false ? (
                          <p className="text-[11px] text-warning">{t("wbAccounts.card.creditFailed")}</p>
                        ) : resources.length === 0 ? (
                          <p className="text-[11px] text-muted-foreground">
                            {t("wbStats.credit.noCurrentResource")}
                          </p>
                        ) : (
                          <ul className="space-y-1">
                            {resources.map((resource, index) => {
                              const ratio =
                                resource.total > 0
                                  ? Math.min(100, Math.max(0, (resource.remaining / resource.total) * 100))
                                  : 0;
                              return (
                                <li key={`${resource.packageCode ?? resource.packageName ?? "res"}-${index}`} className="min-w-0">
                                  <div className="flex min-w-0 items-center justify-between gap-2 text-[11px]">
                                    <span className="min-w-0 truncate">
                                      {resourceName(resource) ?? t("wbStats.credit.unnamedResource")}
                                    </span>
                                    <span className="shrink-0 tabular-nums text-muted-foreground">
                                      {formatCredits(resource.remaining)} / {formatCredits(resource.total)}
                                    </span>
                                  </div>
                                  <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                                    <div className="h-full rounded-full bg-primary/75" style={{ width: `${ratio}%` }} />
                                  </div>
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    );
                  })}
                </div>
              </Card>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
