import { ArrowRight } from "lucide-react";
import type { ReactNode } from "react";

import { SettingsPlainSection } from "@/components/settings-primitives";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useT } from "@/lib/i18n";

/**
 * 顶栏 ⚙「应用设置」抽屉 —— 逐值对齐原型 `openDrawer(...)` 的齿轮分支
 *（`buddy-switch-prototype.html:4455-4461`、样式 `demo.css:476-491`）。
 *
 * ## 为什么必须是**抽屉**（而不是下拉菜单）
 *
 * 原型点 `#app-settings-btn` 是 `openDrawer(body, "应用设置")` —— **右侧抽屉**。
 * 本仓此前用的是 `DropdownMenu` + 四个 Dialog，形态与原型不同（同一个入口，两套交互）。
 * 本组件把它收回原型的形态：点齿轮 ⇒ 抽屉从右侧推入，标题「应用设置」。
 *
 * ## 为什么全局设置是「入口 + 弹框」而不是平铺
 *
 * 「通用」与「备份与恢复」对所有客户端生效，本来就不属于某个客户端的设置页；
 * 收成两行入口、点击开弹框，抽屉只负责导航。
 *
 * ## 为什么正文是 `.dsec` + `.srow`（不是卡片）
 *
 * 原型这一层**没有卡片**：`<div class="dsec"><h4>…</h4><div class="srow">…</div>×4</div>`，
 * 行直接贴在抽屉底色上。故走 `SettingsPlainSection`（见 `settings-primitives.tsx`）。
 *
 * ## 懒挂载
 *
 * Radix 的 Sheet 关闭时**卸载内容** ⇒ 抽屉不开就不取数（`UpdateCard` 会打
 * `getGithubConfig`、`StartupCard` 会打 `getLaunchAtLoginEnabled`），
 * 与原先「Dialog 懒挂载」同性能。
 */

/** `.srow`（`demo.css:382-386`）形状的**整行可点**入口：标签 + 说明 + 右侧箭头。 */
function EntryRow({
  label,
  description,
  onClick,
}: {
  label: string;
  description?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full min-w-0 items-center gap-3.5 border-b border-border px-4 py-[13px] text-left transition-colors last:border-b-0 hover:bg-accent"
    >
      <span className="min-w-0 flex-1">
        <b className="block text-[12.5px] font-[550] leading-4">{label}</b>
        {description ? (
          <span className="mt-0.5 block text-[11.5px] leading-4 text-muted-foreground">{description}</span>
        ) : null}
      </span>
      <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  );
}

export interface AppSettingsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenGeneralSettings: () => void;
  onOpenBackupRestore: () => void;
}

export function AppSettingsDrawer({
  open,
  onOpenChange,
  onOpenGeneralSettings,
  onOpenBackupRestore,
}: AppSettingsDrawerProps) {
  const t = useT();

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {/* 原型 `.drawer` = `width:min(460px,94vw)`（`demo.css:483`），与其余抽屉同宽。 */}
      <SheetContent side="right" className="w-full sm:max-w-[460px]" aria-describedby={undefined}>
        {/* 原型 `.drawer-head`：`padding:14px 16px` + `border-bottom`，标题 `14px/600`。 */}
        <SheetHeader className="border-b border-border px-4 py-3.5">
          <SheetTitle className="text-[14px] font-semibold">{t("topbar.appMenu")}</SheetTitle>
        </SheetHeader>

        {/* 原型 `.drawer-body`：`padding:16px` + `gap:16px`。 */}
        <div className="flex flex-col gap-4 overflow-y-auto p-4">
          <SettingsPlainSection id="app-settings-global" title={t("appSettings.drawer.global")}>
            <EntryRow
              label={t("appSettings.global.general")}
              description={t("appSettings.global.generalDesc")}
              onClick={onOpenGeneralSettings}
            />
            <EntryRow
              label={t("appSettings.global.backup")}
              description={t("appSettings.global.backupDesc")}
              onClick={onOpenBackupRestore}
            />
          </SettingsPlainSection>
        </div>
      </SheetContent>
    </Sheet>
  );
}
