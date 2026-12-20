/**
 * 「用量」工作台 · **Token 四视图**（趋势 / 模型 / 会话 / 密钥）—— P3 重做。
 *
 * ## 为什么重写
 *
 * 改造前本页是**旧实现**：4 组视图参数散在页内（来源切片 / 范围 / 区域 / 合并）、
 * 图表张数与图注口径都不是原型的四视图（COVERAGE-REPORT §2.12，12 条 ⚠️）。
 * 本版改为「**装配数据 → 渲染四视图组件**」：视图参数收敛为**一条** `ViewParamBar`
 * （范围 + 合并），图表逻辑全部下沉到 `components/usage/*` 与纯函数 `lib/usage-charts.ts`。
 *
 * ★ 2026-11-30：「密钥」视图（issue #76 / U4）在本页**接上渲染分支**。此前
 * `PLATFORM_TABS.workbuddy` 早已声明该 Tab，但本页的 `view` 类型不含 `keys`
 * ⇒ 点击落到 `TrendView`（死 Tab）。它读的是**网关请求日志**（`get_gateway_logs`），
 * 与趋势/模型/会话的客户端会话日志是两条独立数据源，因此分支放在数据守卫**之前**：
 * 客户端统计为空或失败时，密钥排行仍然可用。
 *
 * ## 数据装配（关键决策）
 *
 * 原型「一个作用域 = 一份用量」⇒ 本页把当前范围下的**全部来源**
 * （workbuddy / codebuddy-cli / codebuddy-ide / workbuddy-ai）用 `mergeSources` 聚合成**一份**。
 * 合并作用域（`region === "all"`）时后端同时下发两版来源，一并求和 —— 因此
 * **图表数据（模型 / 热力图）真的跟着变多**（契约 12），不是只换 days。
 *
 * ## 网关逐日图（2026-10-15 新增，独立小图）
 *
 * 主堆叠柱的数据源是 `token_stats`（扫客户端日志）；**网关用量走另一条源**：
 * `get_gateway_token_trend`（读 `token_daily` 的 90 天落库历史）。它渲染成趋势视图里的
 * **独立小图**而不是并进主柱，两条理由（详见 `TrendView` 内注释）：
 * ① 主柱的「末柱 = 概览统计块 = 账号卡今日合计」是**跨视图一致性契约**，并进去会静默改口径；
 * ② 客户端与网关是**两条独立记录**（配置重叠时同一请求两处各记一次），求和会把重复计数藏起来。
 * 小图图注**恒披露覆盖率** —— 历史只覆盖「App 运行过」的日子，未记录日**不是 0**。
 *
 * ## 平台
 *
 * 本页只服务 WorkBuddy（`useScope("workbuddy")`）。Trae 侧的 Token 统计数据源形状不同
 * （`TraeTokenStatistics`），由 `TraeTokenStatsPage` 承担 —— 见 UsagePage 的平台映射。
 *
 * ## 契约（详见 `docs/specs/P3-ARCH.md`）
 *
 * - ★ **视图参数是受控的**（`range` / `combineAll` / `onRangeChange` 由 `UsagePage` 传入）：
 *   本页**不持有**范围与合并态 —— 原型 `viewUsage` 的 `state.range` / `state.merge`
 *   是页面级的，切子 Tab 不重置（见 `UsagePage` 文件头）。参数条也由 `UsagePage` 渲染一次。
 * - 空数组**不渲染**该图；整视图空 ⇒ 区块级 `EmptyState`（含出口）；
 * - 区分「真的没有」与「被视图参数筛没」；
 * - 所有展示字段过 `displayText`（白屏防线）；
 * - ★ **四个视图都必须消费 `viewWindow`**（趋势 / 模型 / 积分接口不变，会话是
 *   2026-10-15 补的口径）：会话此前吃全时数据、切时间纹丝不动（用户报障），
 *   现在按 `sessions[].daily`（后端逐日拆分）在 `sessionPoints` 里按窗口求和；
 * - ★ **会话视图只渲染前 `SESSION_RENDER_LIMIT` 个**（**有意偏离** P3 契约 8
 *   「排行条数 = 气泡数 = 会话数」—— 会话数可达 1.5 万，全量渲染要等数秒；
 *   截断由渲染层显式说明「共 M 个」，统计 tile 仍按全量算。理由见该常量注释）。
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, Coins, Gauge, Loader2, MessagesSquare, RefreshCw, Server, Sparkles, TrendingUp, Users } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFrame } from "@/components/usage/chart-frame";
import { CumulativeArea } from "@/components/usage/cumulative-area";
import { compactTokens, exactTokens } from "@/components/usage/format";
import { KeysView } from "@/components/usage/key-ranking";
import { ModelDonut } from "@/components/usage/model-donut";
import { ModelRanking } from "@/components/usage/model-ranking";
import { SessionRanking } from "@/components/usage/session-ranking";
import { SessionScatter } from "@/components/usage/session-scatter";
import { StackedDailyBar } from "@/components/usage/stacked-daily-bar";
import { StatTiles, type StatTile } from "@/components/usage/stat-tiles";
import { UsageHeatmap } from "@/components/usage/usage-heatmap";
import { useUsageWindowLabel, type UsageViewProps } from "@/components/usage/view-param-bar";
import * as api from "@/lib/api";
import { cumulativeCaption, gatewayTrendCaption, scatterAxisCaption } from "@/lib/chart-caption";
import { formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n";
import type { ApiKeyRecord, GatewayTokenTrend, Region, RegionFilter, TokenStatistics, TokenStatsSource } from "@/lib/types";
import { useRefreshAction } from "@/lib/use-refresh-action";
import { useScope } from "@/lib/use-scope";
import type { UsageTokenView } from "@/lib/usage-tabs";
import {
  SESSION_RENDER_LIMIT,
  calendarWindowKeys,
  dailyModelSeries,
  gatewayCoverage,
  gatewayDailyColumns,
  heatmapMatrix,
  mergeGatewayTrends,
  mergeSources,
  modelSlices,
  sessionPoints,
} from "@/lib/usage-charts";
import {
  isWidestUsageWindow,
  usageWindowDays,
  usageWindowWidest,
  type UsageWindow,
} from "@/lib/usage-window";

/** 本页承载的视图（积分视图在 `CreditStatsPage`）。类型定义在 `lib/usage-tabs.ts`。 */
export type TokenUsageView = UsageTokenView;

/**
 * 「按密钥」取数（WorkBuddy：网关请求日志 + 密钥名）。
 *
 * 模块级 ⇒ 引用稳定：`KeysView` 的 effect 依赖 `loader` 身份，写成内联函数会
 * 每次渲染都重读一遍日志。
 *
 * 密钥名读不到时**降级为空表**（`catch`）——聚合层会把取不到名字的 id 显示成短 id，
 * 这比因为密钥列表失败而让整个排行不可用要好。
 */
async function loadWorkbuddyKeyUsage() {
  const [raw, keys] = await Promise.all([
    api.getGatewayLogs(),
    api.listApiKeys().catch(() => ({ keys: [] as ApiKeyRecord[] })),
  ]);
  return {
    entries: raw.logs ?? [],
    keyNames: new Map((keys.keys ?? []).map((key) => [key.id, key.name] as const)),
  };
}

/** 会话级缓存：切走再切回不重取（与 `CreditStatsPage` 同一约定）。 */
const statisticsCache: Partial<Record<RegionFilter, TokenStatistics>> = {};

/**
 * 网关逐日趋势的**分 region 缓存**（与 `statisticsCache` 同约定）。
 *
 * 值可以是 `null`（该 region 没有落库历史 / 读取失败）—— 缓存 `null` 与「没取过」
 * 用 `has` 区分，避免每次切回都重发一次注定失败的请求。
 */
const gatewayTrendCache = new Map<RegionFilter, GatewayTokenTrend | null>();

/**
 * 「被窗口筛没」的统一空态（四要素：icon + title + description + 出口）。
 * 出口跳到可查询的最宽窗口；当前窗口已经是最大范围时不再给一个点了没反应的按钮。
 */
function ViewEmpty({
  icon,
  title,
  description,
  viewWindow,
  onViewWindowChange,
}: {
  icon: typeof MessagesSquare;
  title: string;
  description: string;
  viewWindow: UsageWindow;
  onViewWindowChange: (next: UsageWindow) => void;
}) {
  const t = useT();
  return (
    <EmptyState
      icon={icon}
      title={title}
      description={description}
      action={
        isWidestUsageWindow(viewWindow) ? undefined : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onViewWindowChange(usageWindowWidest())}
          >
            {t("wbStats.usage.empty.viewAll")}
          </Button>
        )
      }
    />
  );
}

/* ────────────────────────────── 趋势 ────────────────────────────── */

function TrendView({
  source,
  viewWindow,
  onViewWindowChange,
  onRefresh,
  gatewayTrend,
}: {
  source: TokenStatsSource;
  viewWindow: UsageWindow;
  onViewWindowChange: (next: UsageWindow) => void;
  onRefresh: () => void | Promise<void>;
  gatewayTrend: GatewayTokenTrend | null;
}) {
  const t = useT();
  const windowLabel = useUsageWindowLabel();
  const { busy: refreshBusy, run: runRefresh } = useRefreshAction();
  const columns = useMemo(() => dailyModelSeries(source, viewWindow), [source, viewWindow]);
  const matrix = useMemo(() => heatmapMatrix(source.hours), [source]);
  const slices = useMemo(() => modelSlices(source, viewWindow), [source, viewWindow]);
  /**
   * 网关逐日图（**独立小图**，刻意不并进上面的主堆叠柱）：
   *
   * ① 主柱的「末柱 = 概览统计块 = 账号卡今日合计」是跨视图一致性契约，并进去会静默改口径；
   * ② 客户端与网关是**两条独立记录**（配置重叠时同一请求两处各记一次），求和会把重复
   *    计数藏起来 —— 分开画 + 图注披露覆盖率，比一个「加起来正好」的数字诚实。
   */
  const gatewayColumns = useMemo(
    () => gatewayDailyColumns(gatewayTrend, viewWindow),
    [gatewayTrend, viewWindow],
  );
  const gatewayCoverageInfo = useMemo(
    () => gatewayCoverage(gatewayTrend, viewWindow),
    [gatewayTrend, viewWindow],
  );
  /** 窗口内**一天有网关用量**才出图（全 0 / 全未记录 ⇒ 没有可画的值）。 */
  const gatewayHasBars = gatewayColumns.some((column) => column.segments.length > 0);
  const heatmapHasData = useMemo(
    () => matrix.cells.some((row) => row.some((value) => value > 0)),
    [matrix],
  );

  const rangeRecords = useMemo(
    () => {
      // ★ A1：窗口按**日历日**取（与 `dailyModelSeries` 同源），不再 `slice(-range)`
      //   —— 稀疏数组下那会取到窗口外的历史天。
      const inWindow = new Set(calendarWindowKeys(viewWindow));
      return source.daily.reduce(
        (sum, point) => (inWindow.has(point.key) ? sum + point.records : sum),
        0,
      );
    },
    [source.daily, viewWindow],
  );
  const total = columns.reduce((sum, column) => sum + column.total, 0);
  /* ★ A1-3：日均的分母是**窗口天数**，不是「有数据的天数」。
     旧实现除以 `columns.length`（补 0 前 = 有数据的天数）⇒ 实测 1500 Token / 5 天
     显示「日均 300」，而真实 30 天日均应为 50 —— 与 `wbStats.zh.ts` 里
     「按自然日平均」的说明**互相矛盾**。
     ★ 换成「今天」时窗口就是 1 天 ⇒ 日均 == 当日总量，这是**对的**：
     一天的日均就是它自己。 */
  const average = Math.round(total / usageWindowDays(viewWindow));
  const peak = columns.reduce(
    (best, column) => (column.total > best.total ? column : best),
    columns[0] ?? { day: "", label: "", total: 0, segments: [] },
  );
  const cumulative = useMemo(() => {
    let running = 0;
    return columns.map((column) => {
      running += column.total;
      return { label: column.label, value: running };
    });
  }, [columns]);
  const peakDelta = columns.reduce((max, column) => Math.max(max, column.total), 0);

  /**
   * 窗口内网关用量（与下面那张网关小图**同源同窗**，两处必须对齐）。
   *
   * ⚠️ **必须在 `filtered` 早退之前**（issue #45）：hook 放在条件 `return` 之后，
   * 「今天无请求 ⇒ filtered=true」时这一轮少调一个 hook、恢复时又多调一个 ⇒
   * React #300（rendered more hooks than during the previous render），整个
   * Token 统计页被错误边界接住。**任何新增 hook 都放这个位置以上。**
   */
  const gatewayTotal = useMemo(
    () => gatewayColumns.reduce((sum, column) => sum + column.total, 0),
    [gatewayColumns],
  );
  /**
   * 「被视图参数筛没」：全时段有客户端或网关历史，但当前窗口内二者都为 0。
   * ⚠️ 必须把网关历史算进来，否则网关-only 用户在空窗口会被误报成「没有用量」。
   */
  const hasClientHistory = source.summary.records > 0;
  const hasGatewayHistory = gatewayTrend?.days.some((day) => day.total > 0) ?? false;
  const filtered =
    (hasClientHistory || hasGatewayHistory) && rangeRecords === 0 && gatewayTotal === 0;
  const zeroTokens =
    !filtered && rangeRecords > 0 && total === 0 && gatewayTotal === 0;

  if (filtered) {
    return (
      <ViewEmpty
        icon={MessagesSquare}
        title={t("wbStats.usage.empty.filtered")}
        description={t("wbStats.usage.empty.filteredHint")}
        viewWindow={viewWindow}
        onViewWindowChange={onViewWindowChange}
      />
    );
  }

  if (zeroTokens) {
    return (
      <EmptyState
        icon={MessagesSquare}
        title={t("wbStats.usage.empty.zeroTokens")}
        description={t("wbStats.usage.empty.zeroTokensHint")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={refreshBusy}
            title={t("wbStats.usage.refresh.localHint")}
            onClick={() => void runRefresh(() => onRefresh())}
          >
            {refreshBusy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("wbStats.usage.refresh.local")}
          </Button>
        }
      />
    );
  }

  const tiles: StatTile[] = [
    { icon: MessagesSquare, label: t("wbStats.usage.trend.total"), value: compactTokens(total), hint: windowLabel(viewWindow), title: t("wbStats.usage.trend.totalTitle") },
    { icon: TrendingUp, label: t("wbStats.usage.trend.avg"), value: compactTokens(average), hint: t("wbStats.usage.trend.avgHint") },
    { icon: Gauge, label: t("wbStats.usage.trend.peak"), value: compactTokens(peak.total), hint: peak.label || undefined },
    /* 网关量单独成 tile 且**不与上面求和**：客户端与网关是两条独立记录（配置重叠时
       同一请求两处各记一次），求和的数字好看但藏起重复计数。
       网关趋势读取失败（`gatewayTrend === null`）时显示 `—`，不拿 0 冒充「没有用量」。 */
    { icon: Server, label: t("wbStats.usage.trend.gatewayTokens"), value: gatewayTrend ? compactTokens(gatewayTotal) : "—", hint: t("wbStats.usage.trend.gatewayTokensHint"), title: t("wbStats.usage.trend.gatewayTokensTitle") },
    { icon: Coins, label: t("wbStats.usage.trend.models"), value: exactTokens(slices.length) },
  ];

  return (
    <div className="min-w-0 space-y-6">
      <StatTiles tiles={tiles} ariaLabel={t("wbStats.usage.view.trend")} />
      {total > 0 ? (
        <ChartFrame
          title={t("wbStats.usage.trend.stackedTitle")}
          caption={t("wbStats.usage.trend.stackedDesc")}
          ariaLabel={t("wbStats.usage.trend.stackedAria")}
          exportRange={windowLabel(viewWindow)}
        >
          <StackedDailyBar columns={columns} />
        </ChartFrame>
      ) : null}
      {gatewayHasBars ? (
        <ChartFrame
          title={t("wbStats.usage.trend.gatewayTitle")}
          caption={gatewayTrendCaption(
            t,
            gatewayCoverageInfo.recorded,
            gatewayCoverageInfo.total,
            gatewayCoverageInfo.truncated,
          )}
          ariaLabel={t("wbStats.usage.trend.gatewayAria")}
          exportRange={windowLabel(viewWindow)}
        >
          <StackedDailyBar columns={gatewayColumns} />
        </ChartFrame>
      ) : null}
      {total > 0 || slices.length > 0 ? (
        <div className="grid min-w-0 gap-6 lg:grid-cols-2">
          {total > 0 && cumulative.length > 0 ? (
            <ChartFrame
              title={t("wbStats.usage.trend.cumulativeTitle")}
              caption={cumulativeCaption(t, cumulative[cumulative.length - 1].value, peakDelta)}
              ariaLabel={t("wbStats.usage.trend.cumulativeTitle")}
              exportRange={windowLabel(viewWindow)}
            >
              <CumulativeArea points={cumulative} />
            </ChartFrame>
          ) : null}
          {slices.length > 0 ? (
            <ChartFrame
              title={t("wbStats.usage.trend.donutTitle")}
              caption={`${exactTokens(slices.length)} · ${compactTokens(total)}`}
              ariaLabel={t("wbStats.usage.trend.donutTitle")}
              exportRange={windowLabel(viewWindow)}
            >
              <ModelDonut slices={slices} size={150} />
            </ChartFrame>
          ) : null}
        </div>
      ) : null}
      {heatmapHasData ? (
        <ChartFrame
          title={t("wbStats.usage.trend.heatmapTitle")}
          /* 后端 `hours` 只有「周 × 小时」槽位、没有逐日维度 ⇒ 本图是**全时段**聚合，
             不随参数条窗口变化。不写明会被读成「当前窗口的时段分布」。 */
          caption={t("wbStats.usage.trend.heatmapDescAll")}
          ariaLabel={t("wbStats.usage.trend.heatmapAria")}
          exportable={false}
        >
          <UsageHeatmap matrix={matrix} />
        </ChartFrame>
      ) : null}
    </div>
  );
}

/* ────────────────────────────── 模型 ────────────────────────────── */

function ModelsView({
  source,
  viewWindow,
  onViewWindowChange,
  onRefresh,
}: {
  source: TokenStatsSource;
  viewWindow: UsageWindow;
  onViewWindowChange: (next: UsageWindow) => void;
  onRefresh: () => void | Promise<void>;
}) {
  const t = useT();
  const windowLabel = useUsageWindowLabel();
  const { busy, run } = useRefreshAction();
  const slices = useMemo(() => modelSlices(source, viewWindow), [source, viewWindow]);
  const total = slices.reduce((sum, slice) => sum + slice.value, 0);
  const top = slices[0];

  if (slices.length === 0) {
    /* 区分「真的没有模型维度」与「被时间窗口筛没」：
       后者全时段有模型明细、只是当前窗口为 0 ⇒ 给「看近 30 天」出口，
       不能与「从来没有模型数据」共用一句「暂无用量」（会谎报）。 */
    const filtered = Object.values(source.dailyByModel ?? {}).some((points) =>
      points.some((point) => point.total > 0),
    );
    if (filtered) {
      return (
        <ViewEmpty
          icon={Server}
          title={t("wbStats.usage.empty.filtered")}
          description={t("wbStats.usage.empty.filteredHint")}
          viewWindow={viewWindow}
          onViewWindowChange={onViewWindowChange}
        />
      );
    }
    /* 区块级空态（§1.6）——**四要素含出口**：缺出口等于把用户丢在原地。 */
    return (
      <EmptyState
        icon={Server}
        title={t("wbStats.usage.empty.models")}
        description={t("wbStats.usage.empty.modelsHint")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => onRefresh())}
          >
            {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("wbStats.usage.refresh.local")}
          </Button>
        }
      />
    );
  }

  const tiles: StatTile[] = [
    { icon: Server, label: t("wbStats.usage.models.count"), value: exactTokens(slices.length) },
    {
      icon: Sparkles,
      label: t("wbStats.usage.models.top"),
      value: top?.name ?? "—",
      hint: top ? `${((top.value / total) * 100).toFixed(0)}%` : undefined,
    },
    { icon: MessagesSquare, label: t("wbStats.usage.models.total"), value: compactTokens(total) },
    { icon: Gauge, label: t("wbStats.usage.models.avg"), value: compactTokens(Math.round(total / slices.length)) },
  ];

  return (
    <div className="min-w-0 space-y-6">
      <StatTiles tiles={tiles} ariaLabel={t("wbStats.usage.view.models")} />
      <ChartFrame
        title={t("wbStats.usage.models.donutTitle")}
        caption={`${exactTokens(slices.length)} · ${compactTokens(total)}`}
        ariaLabel={t("wbStats.usage.models.donutTitle")}
        exportRange={windowLabel(viewWindow)}
      >
        <ModelDonut slices={slices} />
      </ChartFrame>
      <ChartFrame
        title={t("wbStats.usage.models.rankTitle")}
        caption={t("wbStats.usage.models.rankDesc")}
        ariaLabel={t("wbStats.usage.models.rankTitle")}
        exportable={false}
      >
        <ModelRanking slices={slices} />
      </ChartFrame>
    </div>
  );
}

/* ────────────────────────────── 会话 ────────────────────────────── */

function SessionsView({
  source,
  viewWindow,
  onViewWindowChange,
  onRefresh,
}: {
  source: TokenStatsSource;
  viewWindow: UsageWindow;
  onViewWindowChange: (next: UsageWindow) => void;
  onRefresh: () => void | Promise<void>;
}) {
  const t = useT();
  const windowLabel = useUsageWindowLabel();
  const { busy, run } = useRefreshAction();
  /**
   * **统计口径**：窗口内的全量点 —— tile 的「会话数 / 总 Token / 均值 / 最高消耗」按它算。
   *
   * ★ 2026-10-15：改为**窗口口径**（`sessionPoints(source, viewWindow)`）——
   * 用户报障「切换时间没有变化」之前，这里吃的是全时数据，切窗口时四个 tile 与两张图
   * 都不动。素材是后端下发的 `sessions[].daily`（逐日拆分），与趋势 / 模型视图同构。
   */
  const points = useMemo(() => sessionPoints(source, viewWindow), [source, viewWindow]);
  /**
   * **渲染口径**：只画前 `SESSION_RENDER_LIMIT` 个。
   *
   * ⚠️ 这是**有意偏离**原型契约 8（「排行条数 = 气泡数 = 会话数」）：会话数可达 1.5 万
   * （一个 jsonl 一条），全量渲染 = 2×N 个 DOM 节点 + N 个散点 ⇒ 切页要等数秒。
   * 取舍与「为什么不虚拟滚动」见 `SESSION_RENDER_LIMIT` 的注释。
   *
   * 两个图**共用同一个切片**，所以契约 8 里「排行与散点同源、同一批会话」仍成立。
   */
  const visible = useMemo(() => points.slice(0, SESSION_RENDER_LIMIT), [points]);
  const total = points.reduce((sum, point) => sum + point.value, 0);
  /** 截断说明。**只在真的截断时出现** —— 没截断还写「共 N 个」是句废话。 */
  const capNote =
    points.length > visible.length
      ? t("wbStats.usage.sessions.shownOf", { shown: visible.length, total: points.length })
      : null;

  if (points.length === 0) {
    /* 两种空态必须分开（同趋势视图的「筛没 / 真没有」判据）：
       - 全时有会话、当前窗口为 0 ⇒ 「筛没」：给「看近 30 天」这个**出口**；
       - 全时也没有 ⇒ 「还没有产生会话」，只留刷新。
       把两者合成一个「暂无会话记录」会**谎报**——用户明明有会话，只是不在这个窗口里。 */
    const hasAnySession = source.sessions.some(
      (session) => session.total > 0 || session.records > 0,
    );
    if (hasAnySession) {
      return (
        <ViewEmpty
          icon={Users}
          title={t("wbStats.usage.empty.filtered")}
          description={t("wbStats.usage.empty.filteredHint")}
          viewWindow={viewWindow}
          onViewWindowChange={onViewWindowChange}
        />
      );
    }
    /* 区块级空态（§1.6）——**四要素含出口**。 */
    return (
      <EmptyState
        icon={Users}
        title={t("wbStats.usage.empty.sessions")}
        description={t("wbStats.usage.empty.sessionsHint")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void run(() => onRefresh())}
          >
            {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("wbStats.usage.refresh.local")}
          </Button>
        }
      />
    );
  }

  const tiles: StatTile[] = [
    /* 「会话数」的 hint 用**当前窗口**标签（原型同款语义：区间内活跃）——
       没有它，用户看不出这个数字随参数条变化。 */
    { icon: Users, label: t("wbStats.usage.sessions.count"), value: exactTokens(points.length), hint: windowLabel(viewWindow) },
    { icon: MessagesSquare, label: t("wbStats.usage.sessions.total"), value: compactTokens(total), hint: windowLabel(viewWindow) },
    { icon: Gauge, label: t("wbStats.usage.sessions.avg"), value: compactTokens(Math.round(total / points.length)) },
    { icon: TrendingUp, label: t("wbStats.usage.sessions.max"), value: compactTokens(points[0].value), hint: points[0].title },
  ];

  return (
    <div className="min-w-0 space-y-6">
      <StatTiles tiles={tiles} ariaLabel={t("wbStats.usage.view.sessions")} />
      <div className="grid min-w-0 gap-6 lg:grid-cols-2">
        <ChartFrame
          title={t("wbStats.usage.sessions.rankTitle")}
          caption={capNote ?? `${exactTokens(points.length)} · ${compactTokens(total)}`}
          ariaLabel={t("wbStats.usage.sessions.rankTitle")}
          exportable={false}
        >
          <SessionRanking points={visible} total={total} />
        </ChartFrame>
        <ChartFrame
          title={t("wbStats.usage.sessions.scatterTitle")}
          /* 轴语义（记录数）**必须留**（「图不能撒谎」红线，门禁断言）；截断说明接在后面。 */
          caption={`${scatterAxisCaption(t)} · ${t("wbStats.usage.sessions.scatterDesc")}${capNote ? ` · ${capNote}` : ""}`}
          ariaLabel={t("wbStats.usage.sessions.scatterAria")}
          exportRange={windowLabel(viewWindow)}
        >
          <SessionScatter points={visible} />
        </ChartFrame>
      </div>
    </div>
  );
}

/* ────────────────────────────── 页面 ────────────────────────────── */

export default function TokenStatsPage({
  view = "trend",
  viewWindow,
  combineAll,
  onViewWindowChange,
}: { view?: UsageTokenView } & UsageViewProps) {
  const t = useT();
  /* P1：`cn` / `global` 统一走 `useScope`（URL 优先 + localStorage 记忆）。
     ⚠️ 只取值、不取 setter —— 切区域的动作在**侧栏**（`ScopeSwitch`），页内不再有区域选择器。 */
  const [scopeRegion] = useScope("workbuddy");
  const region: RegionFilter = combineAll ? "all" : scopeRegion;
  const [stats, setStats] = useState<TokenStatistics | null>(() => statisticsCache[region] ?? null);
  const [loading, setLoading] = useState(() => !statisticsCache[region]);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  /** 最近一次**已完成**统计取数对应的 `${region}:${reload}`（用于跳过重复取数，见下方 effect）。 */
  const fetchedKeyRef = useRef<string | null>(null);
  /** 当前 `stats` 已落定到的区域（快速来回切区域时防止误跳过回填）。 */
  const hydratedRegionRef = useRef<RegionFilter | null>(null);
  /** 最近一次**已落定**网关趋势取数对应的 `${region}:${reload}`（与统计各自独立守卫，见下方 effect）。 */
  const gatewayFetchedKeyRef = useRef<string | null>(null);
  /* 三处「重试 / 刷新」出口（错误 Alert、两种空态）共用同一个 reload 触发 ⇒ 共用一个实例。 */
  const { busy: reloadBusy, run: runReload } = useRefreshAction();
  const [gatewayTrend, setGatewayTrend] = useState<GatewayTokenTrend | null>(
    () => gatewayTrendCache.get(region) ?? null,
  );

  // region 是页面级数据源：切换即重新取数。
  useEffect(() => {
    /* ★「密钥」走独立数据源（`KeysView` 自己的 loader）⇒ 不需要客户端全量统计。
       此前本 effect 无条件执行：在密钥 Tab 点页头刷新会重挂本页并白扫一遍所有会话文件。 */
    if (view === "keys") return;
    /* 已有同一 `region:reload` 的完整结果时不重取：子 Tab 之间来回切（`view` 变）不会
       反复触发全量扫描。`reload` / `region` 变了才重新取；进行中被卸载则不强记（见 finally）。 */
    const requestKey = `${region}:${reload}`;
    /* 必须同时确认「当前 state 已落定到该区域」：切到 B（effect 把 state 置为 B 的缓存/空）
       但 B 取数未完成时切回 A，`fetchedKeyRef` 仍是 A 的旧键；只比键会误跳过 A 的回填
       ⇒ 页面停在 B 的空态 / 骨架屏。此时重新回填缓存并取数。 */
    if (fetchedKeyRef.current === requestKey && hydratedRegionRef.current === region) return;
    let disposed = false;
    /* ★ 2026-11-30：切区域时**先落定该区域自己的快照**。此前无论有没有缓存都保留
       旧区域 `stats`，而页头 `ScopeChip` 已经显示新作用域 —— 加载中甚至失败时，
       图表一直以新作用域标签展示旧数据。有缓存则秒开，没有则走骨架屏。 */
    const cachedStats = statisticsCache[region];
    hydratedRegionRef.current = region;
    setStats(cachedStats ?? null);
    setLoading(!cachedStats);
    setError(null);
    api
      .getTokenStatistics(undefined, region)
      .then((result) => {
        if (disposed) return;
        statisticsCache[region] = result;
        setStats(result);
      })
      .catch((cause) => {
        if (!disposed) setError(api.asError(cause));
      })
      .finally(() => {
        if (disposed) return;
        fetchedKeyRef.current = requestKey;
        setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [region, reload, view]);

  /* 网关逐日趋势与统计**并行**取（互不依赖）：单 region 命令，`all` 时前端分区取再合并
     （与 `mergeSources` 同哲学）。单区失败只让该区缺席（`.catch(() => null)`）——
     整条失败 ⇒ trend 为 null ⇒ 网关小图不渲染（渐进增强，不弹错噪屏）。
     ⚠️ 老服务端没有这条路由时会 404：同样按「不出图」处理，不影响主统计。

     ★ 必须与统计拆成**两个 effect**：统计的 `fetchedKeyRef` 守卫会在子 Tab 切换时早退；
     若共用一个 effect，「统计已返回、网关请求仍在途」时切 `view` 会把网关响应按
     `disposed` 丢弃，新一轮又被统计守卫早退 ⇒ 网关趋势**永远缺失**（小图消失，
     `trulyEmpty` 也少一半判据）。本 effect 用独立的 `gatewayFetchedKeyRef` 守卫：
     同键未落定就重取，不会吞掉在途结果。 */
  useEffect(() => {
    /* 「密钥」Tab 不展示趋势，也不为此发网关趋势请求。 */
    if (view === "keys") return;
    const requestKey = `${region}:${reload}`;
    /* 已有同一 `region:reload` 的结果时不重取：子 Tab 之间来回切不重复请求。 */
    if (gatewayFetchedKeyRef.current === requestKey) return;
    let disposed = false;
    /* 切区域时先落定该区域自己的缓存快照，避免以新作用域标签展示旧区域趋势。 */
    setGatewayTrend(gatewayTrendCache.get(region) ?? null);
    const gatewayRegions: Region[] = region === "all" ? ["cn", "global"] : [region];
    Promise.all(
      gatewayRegions.map((gatewayRegion) =>
        api.getGatewayTokenTrend(gatewayRegion).catch(() => null),
      ),
    )
      .then((results) => {
        if (disposed) return;
        const merged = mergeGatewayTrends(results);
        gatewayFetchedKeyRef.current = requestKey;
        gatewayTrendCache.set(region, merged);
        setGatewayTrend(merged);
      })
      .catch(() => {
        if (!disposed) setGatewayTrend(null);
      });
    return () => {
      disposed = true;
    };
  }, [region, reload, view]);

  const source = useMemo(() => (stats ? mergeSources(stats.sources) : null), [stats]);
  const hasSource = (stats?.sources.length ?? 0) > 0;
  /**
   * 有来源但**两个数据源都从未翻出用量** ⇒ 整页空态。
   * 两处都用「全量历史」判定：窗口内为空由各视图展示「被视图参数筛没」，
   * 不能把网关-only 用户在空窗口误报成「还没有产生用量」。
   * `gatewayTrend === null`（读取失败 / 尚未返回）时不判定为空，避免谎报无数据。
   */
  const clientHasRecords = (source?.summary.records ?? 0) > 0;
  const gatewayHasHistory = gatewayTrend?.days.some((day) => day.total > 0) ?? false;
  const trulyEmpty =
    Boolean(source) && !clientHasRecords && gatewayTrend !== null && !gatewayHasHistory;

  /* ★ 2026-11-30：「密钥」是**独立数据源**（网关请求日志），必须在客户端统计的
     错误 / 空态守卫**之前**返回 —— 客户端会话日志读不到时，按密钥排行仍然可用。
     放在守卫之后会让「密钥」再次变成「客户端没数据就看不到」的死 Tab。 */
  if (view === "keys") {
    return (
      <KeysView
        window={viewWindow}
        selfScope="wb"
        loader={loadWorkbuddyKeyUsage}
        /* 单作用域时排掉另一区域的网关日志（合并态才看全部）。 */
        accept={combineAll ? undefined : (entry) => entry.region === scopeRegion}
        title={t("wbStats.usage.keys.title")}
        caption={t("wbStats.usage.keys.caption")}
        emptyTitle={t("wbStats.usage.keys.empty")}
        emptyHint={t("wbStats.usage.keys.emptyHint")}
      />
    );
  }

  return (
    /* ⚠️ 页头 / 子 Tab / **视图参数条**都由**上层** `UsagePage` 统一渲染
       （原型 `viewUsage` 只有一个「用量」页头、一条参数条）⇒ 本页只渲染视图内容。
       `view` 决定画趋势 / 模型 / 会话哪一个（密钥已在上方早退）。 */
    <div className="min-w-0">
      {error && (
        <Alert variant="destructive" className="mb-5">
          <CircleAlert />
          <AlertTitle>{t("wbStats.token.loadFailed")}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-3">
            <span>{error}</span>
            <Button
              size="sm"
              variant="outline"
              disabled={reloadBusy}
              onClick={() => void runReload(() => setReload((value) => value + 1))}
            >
              {reloadBusy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbStats.usage.refresh.local")}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {stats && stats.generatedAt > 0 && !loading ? (
        <p className="mb-3 px-1 text-[11px] tabular-nums text-muted-foreground">
          {t("wbStats.usage.refresh.updatedAt", { time: formatDate(stats.generatedAt) })}
        </p>
      ) : null}

      {loading && !stats ? (
        <div className="space-y-4" aria-busy="true">
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-64 w-full" />
          <Skeleton className="h-40 w-full" />
        </div>
      ) : !hasSource || !source ? (
        <EmptyState
          icon={CircleAlert}
          title={t("wbStats.usage.empty.noSource")}
          description={t("wbStats.usage.empty.noSourceHint")}
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={reloadBusy}
              onClick={() => void runReload(() => setReload((value) => value + 1))}
            >
              {reloadBusy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbStats.usage.refresh.local")}
            </Button>
          }
        />
      ) : trulyEmpty ? (
        <EmptyState
          icon={MessagesSquare}
          title={t("wbStats.usage.empty.noData")}
          description={t("wbStats.usage.empty.noDataHint")}
          action={
            <Button
              size="sm"
              variant="outline"
              disabled={reloadBusy}
              onClick={() => void runReload(() => setReload((value) => value + 1))}
            >
              {reloadBusy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbStats.usage.refresh.local")}
            </Button>
          }
        />
      ) : view === "models" ? (
        <ModelsView
          source={source}
          viewWindow={viewWindow}
          onViewWindowChange={onViewWindowChange}
          onRefresh={() => setReload((value) => value + 1)}
        />
      ) : view === "sessions" ? (
        <SessionsView
          source={source}
          viewWindow={viewWindow}
          onViewWindowChange={onViewWindowChange}
          onRefresh={() => setReload((value) => value + 1)}
        />
      ) : (
        <TrendView
          source={source}
          viewWindow={viewWindow}
          onViewWindowChange={onViewWindowChange}
          onRefresh={() => setReload((value) => value + 1)}
          gatewayTrend={gatewayTrend}
        />
      )}
    </div>
  );
}
