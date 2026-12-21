/**
 * 「用量」· Qoder 分区（趋势 / 密钥）。
 *
 * ## ★★ 为什么这里的单位是 **credits**，不是 Token
 *
 * Qoder 与另两个平台的计费口径**根本不同**：Qoder CN 客户端按 **credits** 计费，
 * 而它三处本地存储里的 **token 计数恒为 0**（已取证）：
 *
 * | 来源 | 证据 |
 * |:--|:--|
 * | 会话 jsonl（`~/.qoder-cn/projects/**`） | `usage.input_tokens/output_tokens = 0`，同一对象里 `credits` **有真值** |
 * | 运行日志（`~/.qoder-cn/logs/**`） | `input_tokens=0 output_tokens=0`（全量统计只有 0） |
 * | 客户端 SQLite（`main.sqlite`） | `snapshot_json` 自己写着 `"tokenCountsAvailable":false` |
 *
 * ⇒ 画一张「逐日 Token」的图**只能得到一根贴地的 0 线**，那是**编造**。
 * 本页因此换成一个**诚实的单位**：credits（并如实标注来源与局限，见页面底部的说明条）。
 *
 * ## 与另两个平台的用量页的差异**只在数据与单位**
 *
 * 骨架（四统计卡 → 逐日柱 → 按模型拆分 → 来源说明）与 WB / Trae 同款；
 * 差异是 Qoder 没有「会话」视图（客户端会话记录里没有账号 uid，反查不到人）；
 * 「模型」数据已有（逐日 `byModel`，本页趋势已含按模型拆分）但未单开 Tab。
 *
 * ## 视图参数是**受控**的
 *
 * `viewWindow` 由 `UsagePage` 传入（参数条也在那边渲染）—— 本页**不持有**窗口状态，
 * 也**不放**任何页内选择器（与 `TraeTokenStatsPage` 同一条纪律）。
 *
 * ## 为什么「按模型拆分」没有复用 `ModelRanking`
 *
 * 那个共用原语的数字格式与 tooltip **写死了 Token 单位**（`compactTokens` +
 * `` `${…} Token` ``）。在 credits 视图里复用它会让图注与 tooltip **谎报单位** ——
 * 宁可这里写一段 20 行的自有列表，也不要一个说错单位的共用组件。
 */

import { useCallback, useMemo } from "react";
import { AlertTriangle, Coins, Hash, Layers, MessagesSquare, RefreshCw } from "lucide-react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFrame } from "@/components/usage/chart-frame";
import { KeysView } from "@/components/usage/key-ranking";
import { StatTiles, type StatTile } from "@/components/usage/stat-tiles";
import type { UsageViewProps } from "@/components/usage/view-param-bar";
import * as api from "@/lib/api";
import { creditTrendCaption } from "@/lib/chart-caption";
import { formatCredits } from "@/components/usage/format";
import { formatDate } from "@/lib/format";
import { useT } from "@/lib/i18n";
import { platformOfPath } from "@/lib/platforms/registry";
import { normalizeQoderApiKeys, normalizeQoderGatewayLogs } from "@/lib/qoder-gateway";
import { scopeOf } from "@/lib/scope";
import { useLocation } from "react-router-dom";
import { useScope } from "@/lib/use-scope";
import { useCachedResource } from "@/lib/use-cached-resource";
import { useRefreshAction } from "@/lib/use-refresh-action";
import type { UsageTokenView } from "@/lib/usage-tabs";
import {
  isWidestUsageWindow,
  usageWindowKeys,
  usageWindowSpanDays,
  usageWindowWidest,
} from "@/lib/usage-window";

/**
 * 「按密钥」取数（Qoder：网关请求日志 + 密钥名）。
 *
 * 与趋势视图**两条独立数据源**：趋势读本机客户端会话记录，这里读网关日志。
 * 模块级常量 ⇒ `KeysView` 的 effect 依赖稳定，不会每次渲染重读日志。
 */
async function loadQoderKeyUsage() {
  const [raw, keysRaw] = await Promise.all([
    api.getQoderGatewayLogs(),
    api.listQoderApiKeys().catch(() => null),
  ]);
  return {
    entries: normalizeQoderGatewayLogs(raw),
    keyNames: new Map(normalizeQoderApiKeys(keysRaw).map((key) => [key.id, key.name] as const)),
  };
}

interface Props extends UsageViewProps {
  /**
   * 视图：趋势 / 密钥（积分在 `QoderCreditsPage`）。
   *
   * ⚠️ `viewWindow` / `combineAll` / `onViewWindowChange` 来自 `UsageViewProps`：
   * 窗口是趋势的取数依据；`combineAll` 只用于「密钥」视图的区域过滤（`UsagePage`
   * 对 `mergeScopes:false` 的平台会传有效值 false），「切窗口」出口本页用不到
   * （没有「被参数筛没」的兜底按钮），但**按契约接收** —— 视图页的 props 形状统一，
   * `UsagePage` 才能用同一段代码渲染所有子页。
   */
  view?: UsageTokenView;
}

export default function QoderUsagePage({
  view = "trend",
  viewWindow,
  combineAll,
  onViewWindowChange,
}: Props) {
  const t = useT();
  const location = useLocation();
  const product = platformOfPath(location.pathname);
  const [region] = useScope(product);
  const scope = scopeOf(product, region);

  /**
   * 取数跨度：后端 `days` 的语义是「**含今天**的回看窗口」（`usage::usage_view_for`），
   * 而 `custom` 的 `to` 可以落在过去 ⇒ 单靠 `days` 会多取一段。
   * ⚠️ 前端因此**再按窗口键切一刀**（下面 `windowDays`），否则图与统计会**多说一段数据**
   *   —— 参数条回执写着 A~B，图上却是 A~今天。
   */
  const days = usageWindowSpanDays(viewWindow);
  const load = useCallback(() => api.qoderUsage(scope, days), [scope, days]);

  /**
   * 走统一缓存：同 scope + 跨度复用快照（切窗口回来不再全量扫 jsonl），
   * 后台仍会 revalidate（`useCachedResource` 挂载即取数）。
   * 密钥视图不读这份数据 ⇒ key 为 null，避免为一屏用不上的图表扫日志。
   */
  const {
    data: cached,
    error: loadError,
    updatedAt,
    refresh,
  } = useCachedResource<api.QoderUsageView>(
    view === "keys" ? null : `qoder:usage:${scope}:${days}`,
    load,
  );
  const data = cached ?? null;
  const error = loadError ?? "";
  const { busy, run } = useRefreshAction();
  const recheckButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      title={t("wbStats.usage.refresh.localHint")}
      onClick={() => void run(() => refresh())}
    >
      {busy ? <RefreshCw className="animate-spin" /> : <RefreshCw />}
      {t("wbStats.usage.refresh.local")}
    </Button>
  );

  /** 窗口键集合（`today` / 档位 / 自定义三态统一口径）。 */
  const windowKeys = useMemo(() => new Set(usageWindowKeys(viewWindow)), [viewWindow]);
  /** 真正落在窗口内的逐日数据（★ 与 `data.days` 同源，切的是**窗口**不是**数据**）。 */
  const windowDays = useMemo(
    () => (data?.days ?? []).filter((day) => windowKeys.has(day.date)),
    [data, windowKeys],
  );
  /** 窗口内按模型汇总（逐日 `byModel` 跨天相加；与后端 `totals.credits` 同源同窗）。 */
  const windowByModel = useMemo(() => {
    const merged = new Map<string, number>();
    for (const day of windowDays) {
      for (const row of day.byModel ?? []) {
        merged.set(row.model, (merged.get(row.model) ?? 0) + row.credits);
      }
    }
    return [...merged.entries()]
      .map(([model, credits]) => ({ model, credits }))
      .sort((left, right) => right.credits - left.credits);
  }, [windowDays]);
  /**
   * 窗口内合计。⚠️ `sessions` **刻意不给数**：
   * 后端的 `sessions` 是「窗口内**去重**的会话 id 个数」，而逐日数据里没有会话列表 ——
   * 自定义区间下前端**算不出**这个去重值，与其猜一个（按天相加会把跨天会话重复计数）
   * 不如显示 `—`（同「概览」页未知即 `—` 的纪律）。
   */
  const windowTotals = useMemo(
    () => ({
      credits: windowDays.reduce((sum, day) => sum + day.credits, 0),
      requests: windowDays.reduce((sum, day) => sum + day.requests, 0),
      models: windowByModel.length,
      /** 后端窗口与前端窗口**完全一致**时（today / 档位）才可直接引用去重会话数。 */
      sessionsExact: !data || windowDays.length === data.days.length,
      sessions: data?.totals.sessions ?? 0,
    }),
    [windowDays, windowByModel, data],
  );

  const tiles = useMemo<StatTile[]>(() => {
    if (!data) return [];
    return [
      {
        icon: Coins,
        label: t("qoder.page.usage.totals.credits"),
        value: formatCredits(windowTotals.credits),
        hint: t("qoder.page.usage.unit.credits"),
      },
      {
        icon: Hash,
        label: t("qoder.page.usage.totals.requests"),
        value: formatCredits(windowTotals.requests),
      },
      {
        icon: MessagesSquare,
        label: t("qoder.page.usage.totals.sessions"),
        /* 自定义区间下算不出「去重会话数」⇒ 显示 `—`，不拿「按天相加」冒充。 */
        value: windowTotals.sessionsExact
          ? formatCredits(windowTotals.sessions)
          : "—",
        hint: windowTotals.sessionsExact
          ? undefined
          : t("qoder.page.usage.totals.sessionsCustomHint"),
      },
      {
        icon: Layers,
        label: t("qoder.page.usage.totals.models"),
        value: formatCredits(windowTotals.models),
      },
    ];
  }, [data, windowTotals, t]);

  /* 逐日柱按**窗口日历日**补 0（与 WB / Trae 同口径）：后端 `days` 只含有记录的日子，
     直接画会跳格；`label` 截成 `MM-DD` 当横轴标签（完整 ISO 太长，会把轴挤满）。 */
  const bars = useMemo(() => {
    const byDate = new Map(windowDays.map((day) => [day.date, day.credits]));
    return usageWindowKeys(viewWindow).map((key) => ({
      label: key.slice(5),
      credits: byDate.get(key) ?? 0,
    }));
  }, [windowDays, viewWindow]);
  const peak = useMemo(
    () => bars.reduce((max, bar) => Math.max(max, bar.credits), 0),
    [bars],
  );
  /** 按模型排行的占比分母（循环内重复 reduce 是 O(n²)，提出来只算一次）。 */
  const windowModelTotal = useMemo(
    () => windowByModel.reduce((sum, item) => sum + item.credits, 0),
    [windowByModel],
  );

  /* ★ 2026-11-30：「密钥」是**独立数据源**（网关请求日志），在趋势的
     错误 / 缺目录 / 空窗口守卫**之前**返回。此前 Qoder 的「密钥」Tab 没有
     渲染分支，`UsagePage` 也不传 `view` ⇒ 点击后看到的是趋势内容（死 Tab）。
     它同时不受 `data.source.exists` 影响：只用网关的人（不装客户端）也应能看排行。 */
  if (view === "keys") {
    return (
      <KeysView
        window={viewWindow}
        selfScope="qoder"
        loader={loadQoderKeyUsage}
        /* 单作用域时排掉另一区域的网关日志（合并态才看全部）。 */
        accept={combineAll ? undefined : (entry) => entry.region === region}
        title={t("wbStats.usage.keys.title")}
        caption={t("wbStats.usage.keys.caption")}
        emptyTitle={t("wbStats.usage.keys.empty")}
        emptyHint={t("wbStats.usage.keys.emptyHint")}
      />
    );
  }

  /* 有旧快照时保留页面内容并只在上方提示错误（stale-while-revalidate），
     只有完全没有可渲染数据时才用整页错误替换。 */
  const errorBanner = error ? (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>{t("qoder.page.usage.loadFailed")}</AlertTitle>
      <AlertDescription>
        <span>{error}</span>
        <div className="mt-2">{recheckButton}</div>
      </AlertDescription>
    </Alert>
  ) : null;

  if (!data) {
    if (errorBanner) return errorBanner;
    return <Skeleton className="h-32" />;
  }

  /* ★ 两种空态**绝不混用**：目录不存在（去装客户端 / 去对话）与
     「有目录但这段时间没有记录」（去换个窗口）是两种不同的用户动作。
     ⚠️ 两处都**必须带出口**（§1.6 四要素：icon + title + description + action）——
     没有出口等于把用户丢在原地，2026-10-18 接回入口时补上。 */
  if (!data.source.exists) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {errorBanner}
        <Card className="gap-0 py-0">
          <EmptyState
            icon={MessagesSquare}
            title={t("qoder.page.usage.missing.title")}
            description={t("qoder.page.usage.missing.description", {
              path: data.source.paths[0] ?? "~/.qoder-cn/projects",
            })}
            action={recheckButton}
          />
        </Card>
      </div>
    );
  }

  if (windowDays.length === 0) {
    /* 区分「取数跨度里有数据、只是被当前窗口筛没」与「确实没有任何记录」：
       两种需要用户做的事不同（换窗口 vs 去用客户端），合成一句会谎报。 */
    const filteredByWindow = (data.days ?? []).length > 0;
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {errorBanner}
        <Card className="gap-0 py-0">
          <EmptyState
            icon={MessagesSquare}
            title={
              filteredByWindow
                ? t("wbStats.usage.empty.filtered")
                : t("qoder.page.usage.empty.title")
            }
            description={
              filteredByWindow
                ? t("wbStats.usage.empty.filteredHint")
                : t("qoder.page.usage.empty.description")
            }
            action={
              filteredByWindow && !isWidestUsageWindow(viewWindow) ? (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onViewWindowChange(usageWindowWidest())}
                >
                  {t("wbStats.usage.empty.viewAll")}
                </Button>
              ) : (
                recheckButton
              )
            }
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {errorBanner}
      {updatedAt > 0 && (
        <p className="px-1 text-[11px] tabular-nums text-muted-foreground">
          {t("wbStats.usage.refresh.updatedAt", { time: formatDate(updatedAt) })}
        </p>
      )}
      <StatTiles tiles={tiles} />

      <ChartFrame
        title={t("qoder.page.usage.trend")}
        caption={creditTrendCaption(t, windowTotals.credits, peak)}
        ariaLabel={t("qoder.page.usage.trend")}
        exportable={false}
      >
        <ChartContainer
          config={{
            credits: { label: t("qoder.page.usage.unit.credits"), color: "var(--primary)" },
          }}
          className="h-[200px] w-full"
        >
          <BarChart data={bars} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} strokeDasharray="3 3" />
            <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={48}
              tickFormatter={(value) => formatCredits(Number(value))}
            />
            <ChartTooltip
              cursor={{ fill: "var(--muted)", opacity: 0.4 }}
              content={<ChartTooltipContent indicator="dot" />}
            />
            <Bar
              dataKey="credits"
              fill="var(--color-credits)"
              radius={[3, 3, 0, 0]}
              isAnimationActive={false}
            />
          </BarChart>
        </ChartContainer>
      </ChartFrame>

      {/* 按模型拆分：**自有列表**（不复用 `ModelRanking` —— 它的单位写死了 Token，见文件头）。 */}
      <ChartFrame
        title={t("qoder.page.usage.byModel")}
        ariaLabel={t("qoder.page.usage.byModel")}
        exportable={false}
      >
        <div className="space-y-2.5">
          {windowByModel.map((row, index) => {
            const total = windowModelTotal;
            const ratio = total > 0 ? (row.credits / total) * 100 : 0;
            return (
              <div key={row.model} className="min-w-0">
                <div className="flex min-w-0 items-baseline gap-3 text-xs">
                  <span className="w-5 shrink-0 font-mono text-muted-foreground">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium" title={row.model}>
                    {row.model}
                  </span>
                  <span className="shrink-0 tabular-nums">
                    {t("qoder.page.usage.creditsValue", { value: formatCredits(row.credits) })}
                  </span>
                </div>
                <div className="mt-1 ml-8 h-1.5 overflow-hidden rounded-full bg-foreground/[0.06]">
                  <div className="h-full rounded-full bg-primary" style={{ width: `${ratio}%` }} />
                </div>
              </div>
            );
          })}
        </div>
      </ChartFrame>

      {/* ★ 来源说明**必须展示**：用户看到「数字比预期小」时，唯一能解释的就是这一条
          （它统计的是**本机客户端会话记录**，不含其它设备、也不含经网关的第三方调用）。 */}
      <Alert>
        <AlertDescription>{data.source.note}</AlertDescription>
      </Alert>
    </div>
  );
}
