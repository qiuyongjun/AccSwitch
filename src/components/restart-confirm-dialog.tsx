/**
 * 统一重启确认流程（PLAN §3.15.3 / P8 T03）。
 *
 * ## 为什么是**一条**流程
 *
 * 切换「需要先关再开」的客户端（CodeBuddy IDE / TraeWork / TraeCode / WorkBuddy 桌面）时，
 * 用户必须先被告知**未保存文件的风险**；而 CodeBuddy CLI 是**例外** —— 它**不重开**客户端，
 * 但**当前 CLI 会话会中断**。若每个程序位各写一套确认，文案与勾选默认值必然漂移
 * （§3.15.3「不要各写一套」）⇒ 这里收敛成**唯一**实现，跨程序位复用。
 *
 * ## ★ 诚实文案（§3.5 红线）
 *
 * CLI **不会**自动重开 ⇒ CLI 分支**禁止**出现「自动重开」字样，必须**如实**写
 * 「当前 CLI 会话会中断」。把这条钉在**纯函数** {@link restartConfirmCopy} 上：
 * 它按 `isCli` 决定**是否渲染「自动重开」勾选**以及用哪组文案键 —— 门禁可对该函数
 * 直接断言（改文案即变红），不依赖渲染。
 *
 * ## 状态语言（§3.6）
 *
 * 本组件是**纯确认**（无异步加载、无列表）：没有区块加载态 / 空态可言 ——
 * 切换进行中的进度由调用方接到页头状态条（`SwitchProgressBanner`）呈现，
 * 因此这里**刻意不摆**一个永远转不起来的假 spinner。
 */

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useT } from "@/lib/i18n";
import type { TranslationKey } from "@/locales/zh";

/** 一次重启确认要用到的文案键与结构开关（**纯数据**，便于门禁断言）。 */
export interface RestartConfirmCopy {
  titleKey: TranslationKey;
  descriptionKey: TranslationKey;
  /** 风险提示键；无风险提示时为 `null`。 */
  warningKey: TranslationKey | null;
  /**
   * 是否渲染「自动重开」勾选。
   *
   * ★ CLI 恒 `false` —— CLI **不重开**，因此**不是**「默认不勾」，而是**根本不出现**这个勾选
   * （§3.15.3 CLI 例外；出现即暗示「可以自动重开」= 假承诺）。
   */
  autoReopen: boolean;
  confirmKey: TranslationKey;
}

/**
 * 按 `isCli` 给出确认框的**文案键 + 结构开关**。
 *
 * ⚠️ **CLI 分支不得写「自动重开」**：CLI 切换只更新认证配置、**不重开**客户端，
 * 但**当前 CLI 会话会中断**（`programs.rs` 的 CLI 适配器忽略 `restart`）。
 */
export function restartConfirmCopy(isCli: boolean): RestartConfirmCopy {
  if (isCli) {
    return {
      titleKey: "sessions.restart.cliTitle",
      descriptionKey: "sessions.restart.cliDescription",
      warningKey: "sessions.restart.cliWarning",
      autoReopen: false,
      confirmKey: "sessions.restart.cliConfirm",
    };
  }
  return {
    titleKey: "sessions.restart.title",
    descriptionKey: "sessions.restart.description",
    warningKey: "sessions.restart.unsavedWarning",
    autoReopen: true,
    confirmKey: "sessions.restart.confirm",
  };
}

export interface RestartConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 需要（或不需要）重启的客户端显示名，如「CodeBuddy IDE」「CodeBuddy CLI」「WorkBuddy」。 */
  clientLabel: string;
  /** CLI 例外：`true` ⇒ 不渲染「自动重开」、文案如实写「当前 CLI 会话会中断」。 */
  isCli: boolean;
  /**
   * 调用方补充的警示内容（如「目标账号的登录快照已过期」）。
   *
   * 只负责渲染位置与顺序：文案与样式由调用方决定，本组件不猜业务。
   */
  notice?: ReactNode;
  /** 非 CLI 动作可替换确认文案，继续复用关闭风险提示与自动重开选择。 */
  copy?: Pick<RestartConfirmCopy, "titleKey" | "descriptionKey" | "warningKey" | "confirmKey">;
  /**
   * 弹窗宽度档位：默认 `default`（420px）；`notice` 里嵌了可展开的迁移面板等
   * 内容型区块时由调用方传 `wide`（620px），避免把会话树挤成窄条。
   */
  width?: "default" | "wide";
  /**
   * 「自动重开」勾选的初值（每次打开时套用；默认 `true`）。
   * 权限失败重开确认框时传入用户上次实际选择，避免勾选框显示默认值与自动重试口径不一致。
   * CLI 例外（`copy.autoReopen === false`）忽略此值：不渲染勾选、`restart` 恒为 false。
   */
  defaultAutoReopen?: boolean;
  /**
   * 用户确认。`restart` 为最终选择（**CLI 恒 `false`**）。
   *
   * 调用方拿到后**先关闭本框**再执行切换 —— 切换进行中的进度由调用方自己的遮罩承担。
   */
  onConfirm: (restart: boolean) => void;
}

/**
 * 统一重启确认框。
 *
 * - **默认勾选「自动重开」**（符合预期，§3.15.3）；
 * - **必须显式提示**「未保存的文件可能丢失，请先保存」；
 * - **CLI 例外**：无勾选、文案写「当前 CLI 会话会中断」。
 *
 * ⚠️ **单客户端** ⇒ **不渲染任何「看起来能切」的控件**（无客户端 Tab / 选择器）：
 * 目标客户端由调用方在 `clientLabel` 里给定，本框只确认「要不要重启」。
 */
export function RestartConfirmDialog({
  open,
  onOpenChange,
  clientLabel,
  isCli,
  notice,
  copy: customCopy,
  width = "default",
  defaultAutoReopen = true,
  onConfirm,
}: RestartConfirmDialogProps) {
  const t = useT();
  const copy = { ...restartConfirmCopy(isCli), ...(!isCli ? customCopy : undefined) };
  /** 「自动重开」勾选；非 CLI 场景每次打开按 `defaultAutoReopen` 复位。 */
  const [autoReopen, setAutoReopen] = useState(true);

  // 每次打开都按调用方给的初值复位：默认 true；权限失败重开时是用户上次的真实选择，
  // 保证勾选框与「授权恢复后自动重试」使用的 restart 口径一致。
  useEffect(() => {
    if (open) setAutoReopen(defaultAutoReopen);
  }, [open, defaultAutoReopen]);

  // CLI 不重开 ⇒ restart 恒 false；非 CLI 由勾选决定。
  const restart = copy.autoReopen ? autoReopen : false;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 长内容（如 WorkBuddy 展开的迁移面板 / 会话树）在视口内滚动，标题与动作条不被顶出屏幕。 */}
      <DialogContent width={width} className="max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t(copy.titleKey, { client: clientLabel })}</DialogTitle>
          <DialogDescription>{t(copy.descriptionKey, { client: clientLabel })}</DialogDescription>
        </DialogHeader>

        {copy.warningKey ? (
          <Alert variant="warning">
            <TriangleAlert aria-hidden="true" />
            <AlertDescription>{t(copy.warningKey, { client: clientLabel })}</AlertDescription>
          </Alert>
        ) : null}

        {notice}

        {/* ★ CLI 分支**不渲染**勾选（`copy.autoReopen === false`）—— 出现即暗示「可自动重开」。 */}
        {copy.autoReopen ? (
          <label className="flex cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2.5">
            <Checkbox
              checked={autoReopen}
              onCheckedChange={(value) => setAutoReopen(value === true)}
              aria-label={t("sessions.restart.autoReopen", { client: clientLabel })}
            />
            <span className="min-w-0 flex-1 text-sm">
              {t("sessions.restart.autoReopen", { client: clientLabel })}
            </span>
          </label>
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t("sessions.restart.cancel")}
          </Button>
          <Button onClick={() => onConfirm(restart)}>{t(copy.confirmKey)}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
