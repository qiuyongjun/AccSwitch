/**
 * WorkBuddy 账号页的**页内独立组件**（从 4100+ 行单文件拆出，2026-12-07 结构优化批次）。
 *
 * 只搬迁、不改行为：空态卡的 props / 文案 / 交互与拆分前逐字一致。
 */
import { AlertTriangle, Download, Loader2, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { copyText } from "@/lib/clipboard";
import { useT } from "@/lib/i18n";
import { regionDescriptor } from "@/lib/region";
import type { Region } from "@/lib/types";
import { useRefreshAction } from "@/lib/use-refresh-action";

/** 该版本未安装 / 未登录时的空态卡片（PRD §3.3.1）。 */
export function EmptyRegionCard({
  region,
  installed,
  expectedAuthFile,
  onRecheck,
  onImport,
  importing,
}: {
  region: Region;
  installed: boolean;
  expectedAuthFile: string;
  onRecheck: () => void | Promise<void>;
  onImport: () => void;
  importing: boolean;
}) {
  const descriptor = regionDescriptor(region);
  const t = useT();
  const { busy, run } = useRefreshAction();
  return (
    <Card className="gap-0 py-0">
      <div className="flex items-start gap-3 px-5 py-5">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          {/*
            ⚠️ 标题必须按 `installed` 分叉：客户端已安装、只是没有登录态时说「未检测到」，
            用户会读成「应用认为我没装」（2026-09-24 报障），而且与页签上那句
            「未登录」自相矛盾。原因列表同理 —— 已安装时不该再列「未安装客户端」。
          */}
          <h2 className="text-sm font-medium">
            {installed
              ? t("wbAccounts.empty.notLoggedInTitle", { version: descriptor.versionLabel })
              : t("wbAccounts.empty.notDetected", { version: descriptor.versionLabel })}
          </h2>

          <div className="mt-3 text-sm text-muted-foreground">
            <p className="font-medium text-foreground/80">{t("wbAccounts.empty.possibleReasons")}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {!installed && (
                <li>{t("wbAccounts.empty.reasonNotInstalled", { version: descriptor.versionLabel })}</li>
              )}
              <li>{t("wbAccounts.empty.reasonNoLogin")}</li>
              {installed && <li>{t("wbAccounts.empty.reasonNoSession")}</li>}
            </ul>
          </div>

          <div className="mt-4">
            <p className="text-sm font-medium text-foreground/80">{t("wbAccounts.empty.expectedAuthFile")}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <code className="min-w-0 break-all rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                {expectedAuthFile}
              </code>
              <Button variant="ghost" size="sm" onClick={() => void copyText(expectedAuthFile, t("wbAccounts.empty.copyPathToast"))}>
                {t("wbAccounts.empty.copyPath")}
              </Button>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => onRecheck())}
            >
              {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("wbAccounts.empty.recheck")}
            </Button>
            <Button size="sm" onClick={onImport} disabled={importing}>
              {importing ? <Loader2 className="animate-spin" /> : <Download />}
              {t("wbAccounts.empty.importLocal")}
            </Button>
          </div>
        </div>
      </div>
    </Card>
  );
}