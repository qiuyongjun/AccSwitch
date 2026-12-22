/**
 * 「用量 · 积分」· Qoder 分区 —— **实时余额快照**（不是逐日用量）。
 *
 * ## 为什么这张视图与「趋势」是两个口径
 *
 * 趋势读的是**本机客户端的会话记录**（我们转发/客户端自己花的每一笔都在里面，逐日可加总）；
 * 这张读的是**上游额度接口**（每个账号现在还剩多少）。两者的数据源、时间语义、
 * 甚至失败模式都不同 —— 合成一张图必然要在一个地方撒谎，所以分成两个子视图，
 * 并在底部把口径写清楚。
 *
 * ## 三条诚实性约束（与账号页的额度视图同源）
 *
 * 1. **部分失败如实报**：某个账号 401 时只有那一行 `读取失败 + 原因`，其余照常显示；
 *    汇总只累加成功的行，并同时给出「可用 / 失败」账号数（不把部分失败伪装成全额）。
 * 2. **超额要给徽标**：上游明确说 `isExceeded` 时才标「已超额」，不靠 `remaining === 0` 猜。
 * 3. **没有账号就明说**：空态指向「账号」页，不摆一张空表。
 *
 * ⚠️ 与 WB / Trae 的积分页**刻意不同形**：那两个平台有「每日积分收支 / 到期分布」的
 * 本地账本（签到奖励、逐日消耗），Qoder 侧没有等价数据源 ⇒ 只做**余额**这一件事，
 * 不画一条贴地的 0 线冒充趋势。
 */

import { useMemo } from "react";
import { AlertTriangle, Coins, Hash, RefreshCw, Users } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { ChartFrame } from "@/components/usage/chart-frame";
import { StatTiles, type StatTile } from "@/components/usage/stat-tiles";
import * as api from "@/lib/api";
import { formatCredits } from "@/components/usage/format";
import { CREDIT_FRESHNESS_TTL_MS } from "@/lib/credit-freshness";
import { displayText } from "@/lib/display-text";
import { formatDate } from "@/lib/format";
import { primeQoderCreditsFor } from "@/lib/qoder-account-data";
import { useT } from "@/lib/i18n";
import { platformOfPath } from "@/lib/platforms/registry";
import { resourceKeys } from "@/lib/resource-keys";
import { scopeOf } from "@/lib/scope";
import { useLocation, useNavigate } from "react-router-dom";
import { useScope } from "@/lib/use-scope";
import { useRefreshAction } from "@/lib/use-refresh-action";
import { useCachedResource } from "@/lib/use-cached-resource";

/**
 * 会话级缓存：切 Tab / 切区域回来先渲染快照。
 *
 * TTL 取三平台统一的积分新鲜度窗口 `CREDIT_FRESHNESS_TTL_MS`（15 分钟）：
 * 窗口内直接复用、不打上游；超过窗口才在后台重取；手动「同步上游积分」走 force。
 * 不再按固定分钟定时轮询 —— 积分页的统一契约是「缓存 + 手动同步」。
 */
export default function QoderCreditsPage() {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const product = platformOfPath(location.pathname);
  const [region] = useScope(product);
  const scope = scopeOf(product, region);

  /* 与账号页共用同一把键（`qoder-credits-cache.ts`）：谁先取到整区视图谁写回，
     TTL 内另一页直接复用，不再各打一轮上游。 */
  const { data: snapshot, error, pending, refresh } = useCachedResource<{
    data: api.QoderCreditsView;
    at: number;
  }>(
    resourceKeys.qoder.usageCredits(scope),
    async () => {
      const view = await api.qoderCredits(scope);
      /* 积分页刚取到整区视图：同时推进账号页控制器的额度快照 / 时间戳，
         否则 15 分钟窗口内进账号页会按自己更早那一轮判定「还新鲜」而不更新。 */
      primeQoderCreditsFor(
        scope,
        Object.fromEntries(view.accounts.map((row) => [row.uid, row])),
      );
      return { data: view, at: Date.now() };
    },
    { freshMs: CREDIT_FRESHNESS_TTL_MS },
  );
  const data = snapshot?.data;
  const lastRefreshAt = snapshot?.at ?? 0;
  const { busy, run } = useRefreshAction();
  const refreshButton = (
    <Button
      size="sm"
      variant="outline"
      disabled={busy || pending}
      title={t("wbStats.usage.refresh.upstreamHint")}
      onClick={() => void run(refresh)}
    >
      <RefreshCw className={busy || pending ? "animate-spin" : undefined} />
      {busy || pending
        ? t("wbStats.usage.refresh.upstreamBusy")
        : t("wbStats.usage.refresh.upstream")}
    </Button>
  );

  const tiles = useMemo<StatTile[]>(() => {
    if (!data) return [];
    /* 一个账号都没读成功时，后端汇总的 remaining / total 是按「成功账号求和」得到的 0，
       不能把它当成「余额确实为 0」—— 显示 `—`，由「读取失败」tile 说明原因。 */
    const noOkAccount = data.summary.okAccounts === 0;
    return [
      {
        icon: Coins,
        label: t("qoder.page.usage.creditsView.remaining"),
        value: noOkAccount ? "—" : formatCredits(data.summary.remaining),
        hint: t("qoder.page.usage.unit.credits"),
      },
      {
        icon: Hash,
        label: t("qoder.page.usage.creditsView.total"),
        value: noOkAccount ? "—" : formatCredits(data.summary.total),
      },
      {
        icon: Users,
        label: t("qoder.page.usage.creditsView.okAccounts"),
        value: String(data.summary.okAccounts),
      },
      {
        icon: AlertTriangle,
        label: t("qoder.page.usage.creditsView.failedAccounts"),
        /* 0 个失败是「正常」而不是「未知」⇒ 照实显示 0（这里不该用 `—`）。 */
        value: String(data.summary.failedAccounts),
        tone: data.summary.failedAccounts > 0 ? "warn" : undefined,
      },
    ];
  }, [data, t]);

  const errorBanner = error ? (
    <Alert variant="destructive">
      <AlertTriangle />
      <AlertTitle>{t("qoder.page.usage.creditsView.loadFailed")}</AlertTitle>
      <AlertDescription>
        <span>{error}</span>
      </AlertDescription>
    </Alert>
  ) : null;

  /* 刷新失败但已有旧快照 ⇒ **保留旧数据**并在上方给错误条（与 `TraeCreditsPage` /
     `useCachedResource` 的 stale-while-revalidate 约定一致），不能把仍有效的余额整页替换掉。 */
  if (!data) {
    if (errorBanner) {
      return (
        <Alert variant="destructive">
          <AlertTriangle />
          <AlertTitle>{t("qoder.page.usage.creditsView.loadFailed")}</AlertTitle>
          <AlertDescription>
            <span>{error}</span>
            <div className="mt-2">{refreshButton}</div>
          </AlertDescription>
        </Alert>
      );
    }
    return <Skeleton className="h-32" />;
  }

  if (data.accounts.length === 0) {
    return (
      <div className="flex min-w-0 flex-col gap-4">
        {errorBanner}
        <Card className="gap-0 py-0">
          <EmptyState
            icon={Coins}
            title={t("qoder.page.usage.creditsView.empty")}
            description={t("qoder.page.usage.creditsView.note")}
            action={
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => navigate(`/s/${scope}/accounts`)}>
                  {t("qoder.page.pending.action")}
                </Button>
                {refreshButton}
              </div>
            }
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {errorBanner}
      <div className="flex min-w-0 flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
        {lastRefreshAt > 0 && (
          <span className="tabular-nums">
            {t("wbStats.usage.refresh.updatedAt", { time: formatDate(lastRefreshAt) })}
          </span>
        )}
        <div className="ml-auto">{refreshButton}</div>
      </div>

      <StatTiles tiles={tiles} ariaLabel={t("qoder.page.usage.creditsView.overviewAria")} />

      <ChartFrame
        title={t("qoder.page.usage.creditsView.perAccount")}
        ariaLabel={t("qoder.page.usage.creditsView.perAccount")}
        exportable={false}
      >
        <div className="space-y-3">
          {data.accounts.map((row) => {
            const name = displayText(row.name) || row.uid;
            if (!row.ok) {
              return (
                <div key={row.uid} className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-medium" title={name}>
                      {name}
                    </div>
                    <div className="mt-0.5 text-[11px] text-destructive">
                      {t("qoder.page.usage.creditsView.rowFailed", {
                        error: row.error ?? "—",
                      })}
                    </div>
                  </div>
                  <Badge variant="destructive" className="shrink-0">
                    {t("qoder.page.usage.creditsView.failedAccounts")}
                  </Badge>
                </div>
              );
            }
            const remaining = row.remaining ?? 0;
            const total = row.total ?? 0;
            const ratio = total > 0 ? Math.min(100, Math.max(0, (remaining / total) * 100)) : 0;
            return (
              <div key={row.uid} className="min-w-0">
                <div className="flex min-w-0 items-baseline gap-3 text-xs">
                  <span className="min-w-0 flex-1 truncate font-medium" title={name}>
                    {name}
                  </span>
                  {row.plan ? (
                    <span className="shrink-0 text-[11px] text-muted-foreground">
                      {t("qoder.page.usage.creditsView.plan", { plan: row.plan })}
                    </span>
                  ) : null}
                  {row.isExceeded ? (
                    <Badge variant="warning" className="shrink-0">
                      {t("qoder.page.usage.creditsView.exceeded")}
                    </Badge>
                  ) : null}
                  <span className="shrink-0 tabular-nums">
                    {t("qoder.page.usage.creditsView.value", {
                      remaining: formatCredits(remaining),
                      total: formatCredits(total),
                    })}
                  </span>
                </div>
                <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-foreground/[0.06]">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${ratio}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </ChartFrame>

      <Alert>
        <AlertDescription>
          {data.summary.failedAccounts > 0
            ? `${t("qoder.page.usage.creditsView.partial", {
                n: String(data.summary.failedAccounts),
              })} `
            : ""}
          {t("qoder.page.usage.creditsView.note")}
        </AlertDescription>
      </Alert>
    </div>
  );
}
