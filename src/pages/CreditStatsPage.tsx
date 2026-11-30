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

import { useCallback, useEffect, useMemo, useState } from "react";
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
import { useT } from "@/lib/i18n";
import type { CreditExpiry, CreditResource, CreditStatistics, RegionFilter } from "@/lib/types";
import { useRefreshAction } from "@/lib/use-refresh-action";
import { useScope } from "@/lib/use-scope";
import { balanceCurve, creditDailyBars, expiryBuckets } from "@/lib/usage-charts";
import { dateKey, usageWindowEndsToday, usageWindowKeys } from "@/lib/usage-window";
import { useAccountsStore } from "@/stores/accounts";

/** 会话级缓存：切走再切回不重取。 */
const statisticsCache: Partial<Record<RegionFilter, CreditStatistics>> = {};

/** 资源包名回落链 —— **必须**过 `displayText`（对象当 React 子节点 ⇒ 白屏，issue #2）。 */
function resourceName(resource: CreditResource): string | null {
  return displayText(resource.packageName) || displayText(resource.packageCode) || null;
}

function formatDateTime(timestamp: number | null | undefined): string {
  if (!timestamp) return "—";
  return new Date(timestamp).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function CreditStatsPage({
  viewWindow,
  combineAll,
  onViewWindowChange,
}: UsageViewProps) {
  const t = useT();
  const windowLabel = useUsageWindowLabel();
  const [scopeRegion] = useScope("workbuddy");
  const region: RegionFilter = combineAll ? "all" : scopeRegion;
  const [stats, setStats] = useState<CreditStatistics | null>(() => statisticsCache[region] ?? null);
  const [loading, setLoading] = useState(() => !statisticsCache[region]);
  const [error, setError] = useState<string | null>(null);
  /* 三处「刷新积分」出口（错误重试 / 空态 / 顶部条）共用同一个 `load(region, true)`。 */
  const { busy, run } = useRefreshAction();

  /* ★ 必须带 selector（本页含图表，store 的高频刷新不该牵动整页重渲染）。 */
  const { creditMap, globalCreditMap, fetchAllRegions } = useAccountsStore(
    useShallow((state) => ({
      creditMap: state.creditMap,
      globalCreditMap: state.global.creditMap,
      fetchAllRegions: state.fetchAllRegions,
    })),
  );
  /**
   * 两个区域的读数合起来看：`region === "all"` 时下面的到期分布 / 资源明细会按
   * 后端返回的账号逐条取数，只读 CN 表会让国际版账号恒显示「—」。
   * 账号 id 是上游 uid，跨区不重名；万一重名，CN 覆盖 global（先展开 global）。
   */
  const creditByAccount = useMemo(
    () => ({ ...globalCreditMap, ...creditMap }),
    [globalCreditMap, creditMap],
  );

  const load = useCallback(
    async (target: RegionFilter, refresh = false) => {
      if (!refresh && statisticsCache[target]) {
        setStats(statisticsCache[target]!);
        setLoading(false);
        setError(null);
        return;
      }
      setLoading(true);
      setError(null);
      /* ★ 切到一个**没有缓存**的区域时先清空旧区域的 stats：页头 `ScopeChip` 已经显示
         新作用域，继续挂着旧区域的图表等于用新标签展示旧数据（失败时更甚）。
         同区域手动刷新（`refresh=true`）不清 —— 那是「原地刷」，保留旧值避免闪白。 */
      if (!refresh && !statisticsCache[target]) setStats(null);
      try {
        // 资源包（到期分布数据源）来自 store；统计来自后端。
        await fetchAllRegions();
        const next = await api.getCreditStatistics(refresh, target);
        statisticsCache[target] = next;
        setStats(next);
      } catch (cause) {
        setError(api.asError(cause));
      } finally {
        setLoading(false);
      }
    },
    [fetchAllRegions],
  );

  useEffect(() => {
    void load(region);
  }, [load, region]);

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
   * 资源包数据源：本页三块（到期分布 / 临期积分 / 资源明细）都读 `creditByAccount`，
   * 而 `fetchAllRegions` **只拉状态与账号**，不发积分请求。
   *
   * ★ 2026-11-10：此前这两块靠 App 层「30 分钟静默刷新」兜着；那个定时器已按 spec §12.6
   * 取消 ⇒ 从不进账号页的用户会看到空分布。这里按区域补一次 `ensureCredits`
   * （只补未取到 / 上次失败的条目，走积分单航班与 3 路有界并发，不会重复打上游）。
   * 用 id 串订阅而不是账号数组：`reconcileAccounts` 每次都换新数组，依赖数组会重放。
   */
  const cnAccountIds = useAccountsStore((s) => s.accounts.map((account) => account.id).join(","));
  const globalAccountIds = useAccountsStore((s) =>
    s.global.accounts.map((account) => account.id).join(","),
  );
  useEffect(() => {
    const state = useAccountsStore.getState();
    /* 不阻塞主路径：统计与图表先渲染，积分回来后 `creditByAccount` 触发一次重算。 */
    if (cnAccountIds) void state.ensureCredits(cnAccountIds.split(","), "cn").catch(() => {});
    if (globalAccountIds) {
      void state.ensureCredits(globalAccountIds.split(","), "global").catch(() => {});
    }
  }, [cnAccountIds, globalAccountIds]);

  /** 到期分布数据源：把各账号的资源包并成一份（`CreditExpiry` 形状）。 */
  const mergedExpiry = useMemo<CreditExpiry>(() => {
    const resources: CreditResource[] = [];
    for (const entry of Object.values(creditByAccount)) {
      if (entry?.resources) resources.push(...entry.resources);
    }
    return { ok: true, resources };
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
  const hasAnyData =
    Boolean(stats) &&
    (bars.some((bar) => bar.outAmt > 0) || hasExpiry || (stats?.events.length ?? 0) > 0);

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
      hint: t("wbStats.usage.caption.singleSide"),
    },
    { icon: TrendingDown, label: t("wbStats.usage.credits.out"), value: `-${formatCredits(totalOut)}` },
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
        )
      : "";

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
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => load(region, true))}
            >
              {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbStats.credit.retry")}
            </Button>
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
        <EmptyState
          icon={CircleAlert}
          title={t("wbStats.usage.empty.credits")}
          description={t("wbStats.usage.empty.creditsHint")}
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => load(region, true))}
            >
              {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbStats.usage.empty.refresh")}
            </Button>
          }
        />
      ) : (
        <div className="min-w-0 space-y-6">
          {/* 积分页顶部条（原型 `creditsHeadBar`）：说明 + 「刷新积分」入口。 */}
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="text-xs text-muted-foreground">{t("wbStats.credit.headBarHint")}</span>
            <div className="grow" />
            <Button
              size="sm"
              variant="outline"
              onClick={() => void run(() => load(region, true))}
              disabled={busy || loading}
            >
              {busy || loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbStats.credit.refreshCredits")}
            </Button>
          </div>

          <StatTiles tiles={tiles} ariaLabel={t("wbStats.credit.overviewAria")} />

          {bars.length > 0 ? (
            <ChartFrame
              title={t("wbStats.usage.credits.dailyTitle")}
              caption={singleSideCaption(t)}
              ariaLabel={t("wbStats.usage.credits.dailyAria")}
              exportRange={windowLabel(viewWindow)}
            >
              <CreditDivergingBar bars={bars} />
            </ChartFrame>
          ) : null}

          <div className="grid min-w-0 gap-6 lg:grid-cols-2">
            {balancePoints.length > 0 ? (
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
                        const account = displayText(event.accountName) || t("wbStats.usage.credits.unknownAccount");
                        if (event.kind === "usage") {
                          return (
                            <tr key={`usage-${event.ts}-${index}`} className="border-t border-border/60">
                              <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                                {formatDateTime(event.ts)}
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
                              {formatDateTime(event.ts)}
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
          ) : stats.events.length > 0 ? (
            /* 有流水、但都不在当前窗口 ⇒ 与 Trae 口径一致地说明「被窗口筛没」，给出口。 */
            <EmptyState
              icon={Coins}
              title={t("wbStats.usage.empty.filtered")}
              description={t("wbStats.usage.empty.filteredHint")}
              action={
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onViewWindowChange({ kind: "preset", days: 30 })}
                >
                  {t("wbStats.usage.empty.viewAll")}
                </Button>
              }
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
                    const entry = creditByAccount[account.accountId];
                    const resources = entry?.resources ?? [];
                    const name = displayText(account.accountName) || account.accountId;
                    return (
                      <div key={account.accountId} className="min-w-0 px-4 py-3 sm:px-5">
                        <div className="mb-1.5 flex min-w-0 items-center justify-between gap-2 text-xs">
                          <span className="min-w-0 truncate font-medium" title={name}>
                            {name}
                          </span>
                          <span className="shrink-0 tabular-nums text-muted-foreground">
                            {formatCredits(account.currentRemaining)}
                          </span>
                        </div>
                        {resources.length === 0 ? (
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

          {!hasAnyData ? (
            <EmptyState
              icon={Coins}
              title={t("wbStats.usage.empty.credits")}
              description={t("wbStats.usage.empty.creditsHint")}
              action={
                <Button size="sm" variant="outline" onClick={() => void load(region, true)}>
                  {t("wbStats.usage.empty.refresh")}
                </Button>
              }
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
