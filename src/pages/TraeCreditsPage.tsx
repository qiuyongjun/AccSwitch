/**
 * 「用量」· **积分视图**（Trae 分区）—— 严格按原型实现（用户 2026-10-12 要求）。
 *
 * ## 原型块序（`docs/prototype/demo-app.js:916-996`）
 *
 * 1. 顶部说明条 + 「刷新积分」；
 * 2. 4 统计卡：可用积分合计 / 区间入账 / 区间消耗 / 即将过期；
 * 3. `每日积分收支`（双向柱）；
 * 4. g2：`积分余额变化`（面积曲线）| `积分到期分布`（30 天柱）；
 * 5. g2：`账号 Token 占比`（环形）| `网关状态码分布`（环形）；
 * 6. `积分流水`表（时间 / 账号 / 变动 / 说明）。
 *
 * 改造前本页是 Trae 自建的一套（近 N 日折线 + 账号积分明细表）—— 与原型不符：
 * 折线换成了双向柱，账号明细表换成了原型真正有的**积分流水**。
 *
 * ## 与 WorkBuddy 的差异**只在数据**
 *
 * | 维度 | WorkBuddy | Trae（本页） |
 * |:--|:--|:--|
 * | 每日收支柱 | **单向**（入账不可得 ⇒ 只画消耗侧） | **双向**（每日快照两侧都有） |
 * | 两个环形（账号占比 / 状态码） | **无数据源** ⇒ 不渲染 | 有 `accounts` / `statuses` ⇒ 按原型渲染 |
 * | 合并态 | 后端 `RegionFilter=all` | 前端跨区域聚合（`lib/trae-credits-merge.ts`） |
 *
 * 图表一律走共用原语（`CreditDivergingBar` / `CreditBalanceArea` / `CreditExpiryBars` /
 * `ModelDonut`），单双向由**数据**决定（`CreditDivergingBar` 见 `inAmt > 0` 即画双向）。
 *
 * ## 白屏防线
 *
 * 账号名过 `displayText`（后端可能吐对象 ⇒ 对象当 React 子节点会卸载整棵树，issue #2）。
 */

import { useCallback, useMemo, useState } from "react";
import {
  AlertTriangle,
  CalendarDays,
  Coins,
  Loader2,
  RefreshCw,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CardHead } from "@/components/ui/card-head";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFrame } from "@/components/usage/chart-frame";
import { CreditBalanceArea } from "@/components/usage/credit-balance-area";
import { CreditDivergingBar } from "@/components/usage/credit-diverging-bar";
import { CreditExpiryBars } from "@/components/usage/credit-expiry-bars";
import { formatCredits } from "@/components/usage/format";
import { ModelDonut } from "@/components/usage/model-donut";
import { StatTiles, type StatTile } from "@/components/usage/stat-tiles";
import { useUsageWindowLabel, type UsageViewProps } from "@/components/usage/view-param-bar";
import * as api from "@/lib/api";
import { balanceCaption } from "@/lib/chart-caption";
import { displayText } from "@/lib/display-text";
import { formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { mergeTraeCredits, type TraeRegionSlice } from "@/lib/trae-credits-merge";
import {
  summarizeTraeCreditRefresh,
  type TraeCreditRefreshRegionResult,
} from "@/lib/trae-credit-refresh";
import {
  traeAccountSlices,
  traeCreditBars,
  traeCreditExpiry,
  traeStatusSlices,
} from "@/lib/trae-usage-charts";
import type { TraeRegionId, TraeTokenScope, TraeTokenStatistics } from "@/lib/trae-types";
import { useCachedResource } from "@/lib/use-cached-resource";
import { useRefreshAction } from "@/lib/use-refresh-action";
import { useTraeVariant } from "@/lib/use-trae-variant";
import { balanceCurve, expiryBuckets } from "@/lib/usage-charts";
import {
  isWidestUsageWindow,
  usageWindowEndsToday,
  usageWindowKeys,
  usageWindowSpanDays,
  usageWindowWidest,
} from "@/lib/usage-window";

/** 原型的两个环形只展示**前 6 名**账号（`accountShare.slice(0, 6)`）。 */
const ACCOUNT_SHARE_LIMIT = 6;

/**
 * 「用量 · 积分」视图（Trae 分区）。
 *
 * `range` / `combineAll` 由 `UsagePage` 传入（受控）；本页不放任何页内区域选择器。
 */
export default function TraeCreditsPage({ viewWindow, combineAll, onViewWindowChange }: UsageViewProps) {
  const t = useT();
  const windowLabel = useUsageWindowLabel();
  /** 当前区域（由路径作用域 / `?line=` 决定），决定默认读哪一份积分与账号数据。 */
  const [region] = useTraeVariant();
  const [refreshing, setRefreshing] = useState(false);
  const { busy: reloadBusy, run: runReload } = useRefreshAction();
  const scope: TraeTokenScope = combineAll ? "all" : region;
  /* ★ 同 `TraeTokenStatsPage`：拉**覆盖整个窗口**的跨度，再按日历日切片。
     窗口锚在过去时只拉「窗口天数」会让那段历史根本不在返回里。 */
  const spanDays = usageWindowSpanDays(viewWindow);

  /**
   * 积分与账号两份数据都按**区域**读：它们分家存放，混读会让「积分趋势」是国内版的、
   * 而「账号列表」是国际版的。合并态 ⇒ 两区各取一份，交给纯函数聚合。
   */
  const loadSnapshot = useCallback(async (): Promise<TraeRegionSlice[]> => {
    const regions: TraeRegionId[] = combineAll ? ["cn", "global"] : [region];
    return Promise.all(
      regions.map(async (target) => {
        const [credits, overview] = await Promise.all([
          api.getTraeCredits(target),
          api.getTraeAccounts(target),
        ]);
        return { region: target, credits, overview };
      }),
    );
  }, [combineAll, region]);

  const {
    data: snapshot,
    loading,
    error,
    refresh: loadAll,
  } = useCachedResource<TraeRegionSlice[]>(
    `trae:credits:${combineAll ? "all" : region}`,
    loadSnapshot,
  );

  /**
   * 原型的两个环形（账号 Token 占比 / 网关状态码分布）数据在 **Token 统计**里，
   * 不在积分载荷里 ⇒ 这里再读一次 token 统计。
   *
   * ⚠️ 缓存键与 Token 页**逐字相同** ⇒ 两页命中同一份快照，来回切不重复取数。
   * 取不到（或失败）时两个环形**不渲染** —— 积分页本身不受影响（不把配角的失败
   * 升级成整页错误）。
   */
  const loadTokens = useCallback(
    () => api.getTraeTokenStatistics(spanDays, scope),
    [spanDays, scope],
  );
  const { data: tokenStats } = useCachedResource<TraeTokenStatistics>(
    `trae:token-stats:${spanDays}:${scope}`,
    loadTokens,
  );

  /** 单区也走同一个聚合函数 ⇒ 只有一条渲染路径（见 `lib/trae-credits-merge.ts`）。 */
  const merged = useMemo(() => mergeTraeCredits(snapshot ?? []), [snapshot]);
  const credits = snapshot?.[0]?.credits ?? null;
  /** 上游同步时刻来自后端 `remaining.updated_at`（本地 ISO 时间），不是前端读取缓存的时刻。 */
  const syncedAt = useMemo(() => {
    if (!merged.updatedAt) return 0;
    const timestamp = Date.parse(merged.updatedAt);
    return Number.isFinite(timestamp) ? timestamp : 0;
  }, [merged.updatedAt]);

  const bars = useMemo(
    () => traeCreditBars(merged.daily, viewWindow),
    [merged.daily, viewWindow],
  );
  const balancePoints = useMemo(() => balanceCurve(bars, merged.total), [bars, merged.total]);
  const buckets = useMemo(() => expiryBuckets(traeCreditExpiry(merged.rows)), [merged.rows]);
  /** 窗口内没有快照的天数（补齐为 0 会让回推余额出现平直段，图注披露）。 */
  const missingSnapshotDays = useMemo(() => {
    const have = new Set(merged.daily.map((point) => point.date));
    return usageWindowKeys(viewWindow).filter((key) => !have.has(key)).length;
  }, [merged.daily, viewWindow]);
  const hasExpiry = buckets.some((bucket) => bucket.value > 0);
  /* ★ 2026-11-30：「即将过期」统一为 **7 天**口径（与账号卡的 `expiringSoon` 同源）。
     此前这里把 30 天轴全加总，而 WB 用后端的 7 天字段 ⇒ 同一标签跨域含义不同。 */
  const soonBuckets = buckets.slice(0, 7);
  const expiringTotal = soonBuckets.reduce((sum, bucket) => sum + bucket.value, 0);
  const soonestDay = soonBuckets.find((bucket) => bucket.value > 0)?.day ?? null;
  /** 流水表与图表同窗口：后端保留 30 天，但参数条选了 7 天就该只看 7 天。 */
  const windowRecords = useMemo(() => {
    const keys = new Set(usageWindowKeys(viewWindow));
    return merged.records.filter((record) => keys.has(record.date));
  }, [merged.records, viewWindow]);

  const inAmount = bars.reduce((sum, bar) => sum + bar.inAmt, 0);
  const outAmount = bars.reduce((sum, bar) => sum + bar.outAmt, 0);
  const net = inAmount - outAmount;
  const hasDailyFlow = bars.some((bar) => bar.inAmt > 0 || bar.outAmt > 0);
  const hasHistoricalUsage = merged.daily.some((point) => point.earned > 0 || point.consumed > 0);
  const hasWindowRecords = windowRecords.length > 0;
  const showFilteredEmpty =
    !hasDailyFlow && !hasWindowRecords && (hasHistoricalUsage || merged.records.length > 0);

  const allAccountSlices = useMemo(
    () => (tokenStats ? traeAccountSlices(tokenStats) : []),
    [tokenStats],
  );
  const accountSlices = useMemo(
    () => allAccountSlices.slice(0, ACCOUNT_SHARE_LIMIT),
    [allAccountSlices],
  );
  /** 环形只画前 6 名，但中心「合计」必须仍是全部账号的合计。 */
  const accountShareTotal = useMemo(
    () => allAccountSlices.reduce((sum, slice) => sum + slice.value, 0),
    [allAccountSlices],
  );
  const accountShareTruncated = allAccountSlices.length > ACCOUNT_SHARE_LIMIT;
  const statusSlices = useMemo(
    () => (tokenStats ? traeStatusSlices(tokenStats) : []),
    [tokenStats],
  );

  /** 账号名回表（流水表要给人看的名字）；行键带区域前缀，不会串。 */
  const nameByKey = useMemo(
    () => new Map(merged.rows.map((row) => [row.key, displayText(row.name) || row.userId])),
    [merged.rows],
  );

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

  const tiles: StatTile[] = [
    {
      icon: Coins,
      label: t("wbStats.usage.credits.available"),
      value: formatCredits(merged.total),
      hint: t("wbStats.usage.credits.accountsHint", { count: merged.rows.length }),
    },
    {
      icon: TrendingUp,
      label: t("wbStats.usage.credits.in"),
      value: inAmount > 0 ? `+${formatCredits(inAmount)}` : formatCredits(0),
      hint: t("trae.stats.credits.inHint"),
    },
    {
      icon: TrendingDown,
      label: t("wbStats.usage.credits.out"),
      value: outAmount > 0 ? `-${formatCredits(outAmount)}` : formatCredits(0),
      hint: t("trae.stats.credits.netHint", { net: `${net > 0 ? "+" : ""}${formatCredits(net)}` }),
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

  async function refreshCredits() {
    setRefreshing(true);
    try {
      /* 合并态 ⇒ 两区都同步；否则只同步当前区域（**不**给没在看的那一区发请求）。 */
      const regions: TraeRegionId[] = combineAll ? ["cn", "global"] : [region];
      /* 批量刷新接口失败时仍是正常返回（`refreshed=0, failed=N`）⇒ 必须看计数，
         不能只看 Promise 有没有 reject。 */
      const settled = await Promise.allSettled(
        regions.map((target) => api.traeRefreshCredits(undefined, target)),
      );
      const results: TraeCreditRefreshRegionResult[] = settled.map((entry) =>
        entry.status === "fulfilled"
          ? { ok: true, report: entry.value }
          : { ok: false, error: api.asError(entry.reason) },
      );
      const outcome = summarizeTraeCreditRefresh(results);
      if (settled.some((entry) => entry.status === "fulfilled")) await loadAll();
      if (outcome.level === "ok") {
        toast.success(t("trae.stats.credits.refreshDone"));
      } else if (outcome.level === "fail") {
        toast.error(t("trae.stats.credits.refreshFailed"), {
          description: outcome.error,
        });
      } else {
        toast.warning(
          t(
            outcome.rejected > 0
              ? "trae.stats.credits.refreshPartialRejected"
              : "trae.stats.credits.refreshPartial",
            {
              ok: String(outcome.ok),
              failed: String(outcome.failed),
              regions: String(outcome.rejected),
            },
          ),
          { description: outcome.error },
        );
      }
    } catch (e) {
      toast.error(t("trae.stats.credits.refreshFailed"), { description: api.asError(e) });
    } finally {
      setRefreshing(false);
    }
  }

  const syncButton = (
    <Button
      variant="outline"
      size="sm"
      disabled={refreshing}
      title={t("wbStats.usage.refresh.upstreamHint")}
      onClick={() => void refreshCredits()}
    >
      {refreshing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
      {refreshing ? t("wbStats.usage.refresh.upstreamBusy") : t("wbStats.usage.refresh.upstream")}
    </Button>
  );

  const reloadButton = (
    <Button
      variant="outline"
      size="sm"
      disabled={reloadBusy}
      title={t("wbStats.usage.refresh.localHint")}
      onClick={() => void runReload(() => loadAll())}
    >
      {reloadBusy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
      {t("wbStats.usage.refresh.local")}
    </Button>
  );

  const errorAlert = error ? (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>{t("trae.stats.credits.loadFailed")}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <span>{error}</span>
        <div>{reloadButton}</div>
      </AlertDescription>
    </Alert>
  ) : null;

  /* 完全没有快照时只给错误与重试 —— 不能把「读取失败」同时渲染成「尚无账号数据」。 */
  if (error && !snapshot) {
    return <div className="min-w-0">{errorAlert}</div>;
  }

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
    <div className="min-w-0 space-y-6">
      {/* 原型 `creditsHeadBar()`：说明 + 更新时间 + 上游同步入口。
          页头「重新读取」只重读本地快照，这里的「同步上游积分」才会真的请求上游。 */}
      <div className="flex min-w-0 flex-wrap items-center gap-3">
        <span className="text-[11px] text-muted-foreground">{t("trae.stats.credits.subtitle")}</span>
        {syncedAt > 0 && (
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {t("wbStats.usage.refresh.updatedAt", { time: formatDate(syncedAt) })}
          </span>
        )}
        <div className="grow" />
        {syncButton}
      </div>

      {errorAlert}

      {loading && !credits ? (
        <div className="space-y-6" aria-busy="true">
          <Skeleton className="h-[74px] w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : merged.rows.length === 0 && merged.daily.length === 0 ? (
        <EmptyState
          icon={Coins}
          title={t("trae.stats.credits.trendEmptyAccounts")}
          description={t("trae.stats.credits.trendEmptyData")}
          action={syncButton}
        />
      ) : (
        <>
          <StatTiles tiles={tiles} ariaLabel={t("trae.stats.credits.overviewAria")} />

          {/* 3 · 每日积分收支（**双向**：Trae 的入账可得）；无实际流量时不画空图。 */}
          {hasDailyFlow ? (
            <>
              <ChartFrame
                title={t("trae.stats.credits.dailyTitle")}
                caption={t("trae.stats.credits.dailyNote")}
                ariaLabel={t("trae.stats.credits.dailyAria")}
                exportRange={windowLabel(viewWindow)}
              >
                <CreditDivergingBar bars={bars} />
              </ChartFrame>

              {/* 4 · 余额曲线 | 到期分布 */}
              {balancePoints.length > 0 || hasExpiry ? (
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
              ) : null}
            </>
          ) : !hasWindowRecords ? (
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
                title={t("wbStats.usage.credits.noUsageTitle")}
                description={t("wbStats.usage.credits.noUsageHint")}
                action={syncButton}
              />
            )
          ) : null}

          {!hasDailyFlow && hasExpiry ? (
            <ChartFrame
              title={t("wbStats.usage.credits.expiryTitle")}
              caption={t("wbStats.usage.credits.expiryDesc")}
              ariaLabel={t("wbStats.usage.credits.expiryAria")}
            >
              <CreditExpiryBars buckets={buckets} />
            </ChartFrame>
          ) : null}

          {/* 5 · 账号 Token 占比 | 网关状态码分布（无数据不渲染空框） */}
          {accountSlices.length > 0 || statusSlices.length > 0 ? (
            <div className="grid min-w-0 gap-6 lg:grid-cols-2">
              {accountSlices.length > 0 ? (
                <ChartFrame
                  title={t("trae.stats.credits.accountShareTitle")}
                  caption={
                    accountShareTruncated
                      ? t("trae.stats.credits.shareNoteTop", {
                          days: spanDays,
                          limit: ACCOUNT_SHARE_LIMIT,
                        })
                      : t("trae.stats.credits.shareNote", { days: spanDays })
                  }
                  ariaLabel={t("trae.stats.credits.accountShareAria")}
                >
                  <ModelDonut
                    slices={accountSlices}
                    size={150}
                    total={accountShareTotal}
                  />
                </ChartFrame>
              ) : null}
              {statusSlices.length > 0 ? (
                <ChartFrame
                  title={t("trae.stats.credits.statusTitle")}
                  caption={t("trae.stats.credits.statusNote", { days: spanDays })}
                  ariaLabel={t("trae.stats.credits.statusAria")}
                >
                  <ModelDonut slices={statusSlices} size={150} />
                </ChartFrame>
              ) : null}
            </div>
          ) : null}

          {/* 6 · 积分流水（原型：时间 / 账号 / 变动 / 说明）—— 与图表同窗口 */}
          {windowRecords.length > 0 ? (
            <Card className="min-w-0 gap-0 overflow-hidden rounded-lg py-0 shadow-none">
              <CardHead
                title={t("wbStats.usage.credits.flowTitle")}
                caption={
                  merged.historyDays > 0
                    ? t("trae.stats.credits.flowNoteRetained", { days: merged.historyDays })
                    : t("trae.stats.credits.flowNote")
                }
              />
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
                    {windowRecords.map((record) => {
                      const name = nameByKey.get(`${record.region}:${record.userId}`) ?? record.userId;
                      /* `delta === 0` 是「今日已签到、无新增」（后端明确写入的记录），
                         不是入账 —— 不能染成绿色 +0。 */
                      const gained = record.delta > 0;
                      const spent = record.delta < 0;
                      return (
                        <tr key={record.key} className="border-t border-border/60">
                          <td className="whitespace-nowrap px-4 py-2.5 text-muted-foreground">
                            {record.date}
                          </td>
                          <td className="max-w-[200px] truncate px-3 py-2.5" title={name}>
                            {name}
                            {/* 合并态下同名账号可能来自两个区域 ⇒ 标出归属。 */}
                            {combineAll
                              ? ` · ${t(record.region === "cn" ? "shared.region.version.cn" : "shared.region.version.global")}`
                              : ""}
                          </td>
                          <td
                            className={
                              gained
                                ? "px-3 py-2.5 text-right tabular-nums text-success"
                                : spent
                                  ? "px-3 py-2.5 text-right tabular-nums text-warning"
                                  : "px-3 py-2.5 text-right tabular-nums text-muted-foreground"
                            }
                          >
                            {gained ? "+" : ""}
                            {formatCredits(record.delta)}
                          </td>
                          <td className="px-4 py-2.5 text-muted-foreground">
                            {gained
                              ? t("trae.stats.credits.recordEarned")
                              : spent
                                ? t("trae.stats.credits.recordSpent")
                                : t("trae.stats.credits.recordNeutral")}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </Card>
          ) : hasDailyFlow && merged.records.length > 0 ? (
            /* 有流水、但都不在当前窗口 ⇒ 与图表口径一致地说明「被窗口筛没」，给出口。 */
            <EmptyState
              icon={Coins}
              title={t("wbStats.usage.empty.filtered")}
              description={t("wbStats.usage.empty.filteredHint")}
              action={widenButton}
            />
          ) : null}
        </>
      )}
    </div>
  );
}
