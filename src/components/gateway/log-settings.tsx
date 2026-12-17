/**
 * WorkBuddy 网关的请求日志设置（保留条数 / 记录正文）。
 *
 * ## 为什么放在「请求日志」分区
 *
 * 这两项配置此前只存在于设置页的网关卡片，与网关页概览的开关 / 地址 / 端口形成两套
 * 重复配置入口（同一份配置两处可改）。网关配置现在统一由网关页承载：监听参数在概览，
 * 日志参数在请求日志分区；设置页只保留指向网关页的入口。
 */
import { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import * as api from "@/lib/api";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { GatewayConfig } from "@/lib/types";
import { useGatewayStore } from "@/stores/gateway";

export function GatewayLogSettings({ className }: { className?: string }) {
  const t = useT();
  const config = useGatewayStore((s) => s.config);
  const configLoaded = useGatewayStore((s) => s.configLoaded);
  const configError = useGatewayStore((s) => s.configError);
  const loadConfig = useGatewayStore((s) => s.loadConfig);
  const saveConfig = useGatewayStore((s) => s.saveConfig);
  const [keepDraft, setKeepDraft] = useState(String(config.log_keep));
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);

  useEffect(() => setKeepDraft(String(config.log_keep)), [config.log_keep]);

  async function reloadConfig() {
    setReloading(true);
    try {
      await loadConfig();
    } finally {
      setReloading(false);
    }
  }

  async function persist(next: Partial<GatewayConfig>) {
    if (!configLoaded) return;
    setSaving(true);
    try {
      await saveConfig({ ...config, ...next });
      toast.success(t("wbSettings.gateway.saved"));
    } catch (e) {
      toast.error(t("wbStats.gateway.saveFail"), { description: api.asError(e) });
    } finally {
      setSaving(false);
    }
  }

  function commitKeep() {
    const parsed = Number.parseInt(keepDraft, 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 10000) {
      toast.error(t("wbSettings.gateway.invalidKeep"));
      setKeepDraft(String(config.log_keep));
      return;
    }
    if (parsed !== config.log_keep) void persist({ log_keep: parsed });
  }

  const controlsDisabled = saving || !configLoaded;

  return (
    <Card className={cn("mb-6 gap-0 py-0", className)}>
      <div className="border-b border-border/60 px-5 py-3">
        <span className="text-sm font-semibold">{t("wbStats.gateway.logSettingsTitle")}</span>
      </div>
      {!configLoaded && (
        <div className="border-b border-border/60 px-5 py-3">
          {configError ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center gap-3">
                <span>{t("wbSettings.gateway.loadFailed")}</span>
                <span className="min-w-0 break-words text-xs">{configError}</span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={reloading}
                  onClick={() => void reloadConfig()}
                >
                  {reloading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                  {t("wbSettings.gateway.retry")}
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <p className="text-sm text-muted-foreground">{t("wbSettings.common.loading")}</p>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/60 px-5 py-3">
        <div className="min-w-0">
          <div className="text-sm">{t("wbSettings.gateway.keepLabel")}</div>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("wbSettings.gateway.keepDesc")}</p>
        </div>
        <Input
          className="h-8 w-28"
          inputMode="numeric"
          value={keepDraft}
          disabled={controlsDisabled}
          onChange={(event) => setKeepDraft(event.target.value)}
          onBlur={commitKeep}
          onKeyDown={(event) => {
            if (event.key === "Enter") commitKeep();
          }}
          aria-label={t("wbSettings.gateway.keepLabel")}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
        <div className="min-w-0">
          <div className="text-sm">{t("wbSettings.gateway.bodiesLabel")}</div>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("wbSettings.gateway.bodiesDesc")}</p>
        </div>
        <Switch
          checked={config.log_bodies}
          disabled={controlsDisabled}
          onCheckedChange={(checked) => void persist({ log_bodies: checked })}
          aria-label={t("wbSettings.gateway.bodiesLabel")}
        />
      </div>
    </Card>
  );
}
