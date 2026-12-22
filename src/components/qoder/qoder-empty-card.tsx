/**
 * Qoder 账号页的首屏空态卡（「这个区域还没有账号」）。
 *
 * 从 `QoderAccountsPage` 拆出（2026-12-05）：页面本身仍是单巨型组件，先把
 * 无状态耦合的叶子件挪出来 —— 与 `qoder-local-source-row.tsx` 同一收纳方式。
 *
 * 照原型 `emptyBlock`（标题 / 说明 / 出口按钮），出口 = 「添加账号」抽屉；并附
 * **本机来源四态**（`missing / unreadable / empty / ready` 对应四种不同的用户动作：
 * 去装 / 去客户端重新登录 / 换个来源 / 直接导入 —— 压成一个「未检测到」就会给错引导）。
 * 有来源处于 `ready` 时额外给出直达「从本机导入」的主按钮：一键显式导入，
 * 同时保留「不静默采用」的探测/导入分离纪律（仍由用户主动点击）。
 * 失败信息也在这里兜底展示（工作台在首屏空态时会整块替换，含 notices 槽）。
 */

import { Loader2, Plus, RefreshCw, ShieldAlert, Upload, UserRound } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty-state";
import { QoderLocalSourceRow } from "@/components/qoder/qoder-local-source-row";
import type { QoderLocalSourcesView } from "@/lib/api";
import { useT } from "@/lib/i18n";
import { useRefreshAction } from "@/lib/use-refresh-action";

/** 展示名走卡片模块的**唯一回落链**（页面、卡片、抽屉、toast 同一份）。 */
export function QoderEmptyCard({
  error,
  sources,
  onAdd,
  onImportLocal,
  importing = false,
  onReload,
}: {
  error: string;
  sources: QoderLocalSourcesView | null;
  onAdd: () => void;
  /** 任一来源为 `ready` 时的直达导入入口（显式点击，不静默落库）。 */
  onImportLocal?: () => void;
  importing?: boolean;
  onReload: () => Promise<void>;
}) {
  const t = useT();
  const { busy, run } = useRefreshAction();
  const importable = (sources?.sources ?? []).some((source) => source.state === "ready");
  return (
    <Card className="gap-0 py-0">
      {error ? (
        <div className="flex flex-wrap items-center gap-2.5 border-b px-4 py-3.5">
          <ShieldAlert className="size-4 shrink-0 text-destructive" />
          <div className="min-w-0 grow text-[12.5px]">{error}</div>
          <Button size="sm" variant="outline" onClick={() => void run(() => onReload())} disabled={busy}>
            {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("qoder.page.accounts.recheck")}
          </Button>
        </div>
      ) : null}
      <EmptyState
        icon={UserRound}
        title={t("qoder.page.accounts.empty.title")}
        description={t("qoder.page.accounts.empty.description")}
        action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            {importable && onImportLocal ? (
              <Button onClick={onImportLocal} disabled={importing}>
                {importing ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
                {t("qoder.page.accounts.empty.importLocal")}
              </Button>
            ) : null}
            <Button variant={importable && onImportLocal ? "outline" : "default"} onClick={onAdd}>
              <Plus className="size-4" />
              {t("qoder.page.accounts.empty.action")}
            </Button>
          </div>
        }
      />
      {sources ? (
        <div className="border-t">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-4 pb-1 pt-3">
            <span className="text-[12.5px] font-[550]">{t("qoder.page.accounts.empty.sources")}</span>
            <span className="text-[11px] text-muted-foreground">
              {t("qoder.page.accounts.import.description")}
            </span>
          </div>
          {sources.sources.map((source) => (
            <QoderLocalSourceRow key={source.kind} source={source} />
          ))}
        </div>
      ) : null}
    </Card>
  );
}
