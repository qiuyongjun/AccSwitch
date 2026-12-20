/**
 * 密钥 · **用量排行**（issue #76 / 规范 U4）。
 *
 * 「按密钥看用量」是 issue #76 的原始诉求之一：`key` 分给别人用之后，
 * 要能回答「**哪把 key 用掉了我多少额度**」。
 *
 * ## 数据源与判据
 *
 * 聚合的原料是**网关请求日志**（`get_gateway_logs`）的 `keyId` 字段 ——
 * 它在 `8f1a1c4` 才加进日志条目，所以：
 *
 * - `keyId == null` ⇒ 确实没有 Key 的调用（本地直连 / 管理面探测）；
 * - `keyId == undefined` ⇒ **升级前写入的老条目**（那时还没有这个键）。
 *
 * ★ 两者**分开统计**，不合并：把 `undefined` 并进「无 Key」会让历史数据凭空多出
 * 一批「匿名调用」，而这个数字一旦出现在排行里就会被当成真的。
 *
 * ## 为什么不用 `token_daily`
 *
 * 那个账本只有 client / gateway 两桶，gateway 桶的维度是模型 / 账号 / 端点 ——
 * **没有 key 维度**（规范 U4 的原话）。补 key 维度需要改账本 schema 与全部读写路径，
 * 而「按密钥看排行」是一次性的聚合查询，直接扫日志更直接、也不会让账本多一个
 * 只在某个页面用得上的维度。
 */

import { useEffect, useMemo, useState } from "react";
import { CircleAlert, KeyRound, Loader2, RefreshCw } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { asError } from "@/lib/api";
import { formatDate } from "@/lib/format";
import {
  aggregateByKey,
  SCOPE_LABELS,
  type KeyUsageLabels,
  type KeyUsageLogEntry,
  type KeyUsageSlice,
} from "@/lib/key-usage";
import { useT } from "@/lib/i18n";
import { dateKey, usageWindowKeys, type UsageWindow } from "@/lib/usage-window";

import { compactTokens, sharePercent } from "./format";
import { seriesColor } from "./palette";

export function KeyRanking({ slices }: { slices: KeyUsageSlice[] }) {
  const t = useT();
  if (slices.length === 0) return null;
  const total = slices.reduce((sum, slice) => sum + slice.tokens, 0);
  // token 全为 0（例如只有业务代理请求）⇒ 占比按**请求数**算，否则会全是「—」。
  const totalRequests = slices.reduce((sum, slice) => sum + slice.requests, 0);
  const useTokens = total > 0;

  return (
    <div className="space-y-3">
      {slices.map((slice, index) => {
        const value = useTokens ? slice.tokens : slice.requests;
        const denominator = useTokens ? total : totalRequests;
        const share = sharePercent(value, denominator);
        return (
          <div key={`${slice.scope ?? ""}:${slice.keyId ?? slice.name}`} className="min-w-0">
            <div className="flex min-w-0 items-center gap-3 text-xs">
              <span className="w-5 shrink-0 font-mono text-muted-foreground">
                {String(index + 1).padStart(2, "0")}
              </span>
              <span
                className="min-w-0 flex-1 truncate font-medium"
                title={slice.keyId ?? slice.name}
              >
                {slice.name}
              </span>
              <span className="shrink-0 tabular-nums" title={`${slice.tokens} Token`}>
                {compactTokens(slice.tokens)}
              </span>
              <span className="w-14 shrink-0 text-right text-muted-foreground tabular-nums">
                {t("wbStats.usage.keys.requests", { count: slice.requests })}
              </span>
              <span className="w-12 shrink-0 text-right text-muted-foreground tabular-nums">
                {share}
              </span>
            </div>
            <div className="ml-8 mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full"
                style={{
                  width: share === "—" ? "0%" : `${(value / denominator) * 100}%`,
                  backgroundColor: seriesColor(index),
                }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}


/** 视图取数：返回日志条目与 `id → Key 名` 映射。 */
export type KeyUsageLoader<E extends KeyUsageLogEntry = KeyUsageLogEntry> = () => Promise<{
  entries: readonly E[];
  keyNames: ReadonlyMap<string, string>;
}>;

/**
 * 「按密钥看用量」视图（**数据源注入**，WB / Trae 共用）。
 *
 * 为什么要注入而不是写死 `api.getGatewayLogs`：三条产品线的日志是**三套 API**
 * （`get_gateway_logs` / `get_trae_gateway_logs` / Qoder 的），但聚合与呈现逻辑
 * 完全一样 —— 写死一份就得复制三份，三份必然漂移。
 *
 * @param loader 取数函数（必须已含鉴权与错误处理语义）
 * @param window 时间窗口（用 `usageWindowKeys` + `dateKey` 过滤，与另三个视图同口径）
 */
export function KeysView<E extends KeyUsageLogEntry = KeyUsageLogEntry>({
  loader,
  accept,
  window,
  selfScope,
  emptyTitle,
  emptyHint,
  title,
  caption,
}: {
  loader: KeyUsageLoader<E>;
  /**
   * 作用域过滤（可选）：单区域视图要排掉**另一区域**的网关日志。
   *
   * 为什么由调用方给：三条产品线的日志字段不同（WB / Qoder 是 `region`，
   * Trae 是 `variant` 且取值不是 `cn` / `global`），在共用组件里判平台会把
   * 三套映射塞进一处。`combineAll` 时调用方传 `undefined`（合并 = 不过滤）。
   */
  accept?: (entry: E) => boolean;
  window: UsageWindow;
  /** 本页所属台账（跨台账的 Key 会标出归属）。 */
  selfScope: string;
  emptyTitle: string;
  emptyHint: string;
  title: string;
  caption: string;
}) {
  const t = useT();
  const [entries, setEntries] = useState<readonly E[] | null>(null);
  const [keyNames, setKeyNames] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);

  /**
   * 聚合文案（无密钥调用 / 升级前老条目 / 跨台账归属）—— 由本层本地化后注入
   * 纯函数 `aggregateByKey`：它拿不到 `useT()`，写死中文会让英文界面露出中文。
   */
  const labels = useMemo<KeyUsageLabels>(() => {
    /* `SCOPE_LABELS` 是纯函数默认值（中文）；`unified` 是唯一非产品名的台账，
       必须走词条，否则英文界面会露出「统一网关」。WB / Trae / Qoder 是品牌名，不译。 */
    const scopeLabel = (scope: string) =>
      scope === "unified"
        ? t("wbStats.usage.keys.scope.unified")
        : (SCOPE_LABELS[scope] ?? scope);
    return {
      anonymous: t("wbStats.usage.keys.anonymous"),
      legacy: t("wbStats.usage.keys.legacy"),
      crossScope: (scope, id) =>
        t("wbStats.usage.keys.crossScope", { scope: scopeLabel(scope), id }),
    };
  }, [t]);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setLoading(true);
    void (async () => {
      try {
        const result = await loader();
        if (cancelled) return;
        setEntries(result.entries);
        setKeyNames(result.keyNames);
        setUpdatedAt(Date.now());
      } catch (e) {
        /* 刷新失败保留已有快照（与全站 stale-while-revalidate 一致），由错误条说明。 */
        if (!cancelled) setError(asError(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loader, reload]);

  const slices = useMemo(() => {
    if (!entries) return [];
    /* 窗口过滤复用**同一个**日期键算法 —— 自己写 `toISOString().slice(0,10)`
       会按 UTC 切日，与另三个视图在时区边界上差一天。 */
    const inWindow = new Set(usageWindowKeys(window));
    const filtered = entries.filter(
      (entry) => (!accept || accept(entry)) && inWindow.has(dateKey(new Date(entry.ts))),
    );
    return aggregateByKey(filtered, keyNames, selfScope, labels);
  }, [entries, keyNames, window, selfScope, labels, accept]);

  const reloadAction = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={loading}
      title={t("wbStats.usage.refresh.localHint")}
      onClick={() => setReload((value) => value + 1)}
    >
      {loading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
      {t("wbStats.usage.refresh.local")}
    </Button>
  );

  const errorAlert = error ? (
    <Alert variant="destructive">
      <CircleAlert />
      <AlertTitle>{t("wbStats.usage.keys.loadFailed")}</AlertTitle>
      <AlertDescription className="flex flex-wrap items-center gap-3">
        <span>{error}</span>
        {reloadAction}
      </AlertDescription>
    </Alert>
  ) : null;

  /* 没有任何快照时错误才占整块；已有旧数据时保留内容、仅在顶部说明失败。 */
  if (error && !entries) {
    return (
      <EmptyState
        icon={CircleAlert}
        title={t("wbStats.usage.keys.loadFailed")}
        description={error}
        action={reloadAction}
      />
    );
  }
  if (!entries) {
    return <Skeleton className="h-[180px] w-full" />;
  }
  if (slices.length === 0) {
    return (
      <div className="space-y-3">
        {errorAlert}
        <EmptyState
          icon={KeyRound}
          title={emptyTitle}
          description={emptyHint}
          action={reloadAction}
        />
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {errorAlert}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium">{title}</span>
        {updatedAt > 0 && (
          <span className="text-[11px] tabular-nums text-muted-foreground">
            {t("wbStats.usage.refresh.updatedAt", { time: formatDate(updatedAt) })}
          </span>
        )}
      </div>
      <KeyRanking slices={slices} />
      <p className="text-[11.5px] leading-5 text-muted-foreground">{caption}</p>
    </div>
  );
}
