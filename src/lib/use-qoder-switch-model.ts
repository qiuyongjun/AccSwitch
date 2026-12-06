/**
 * Qoder 切换域：切换目标 + 确认后执行（`useQoderSwitchModel`）。
 *
 * ## 为什么单独一层
 *
 * 「点一下切到这个账号」不是一次请求：要先弹统一重启确认（未保存文件风险 / CLI 例外），
 * 确认后后端关客户端 → 备份 → 写入 → 再拉起，前端还要跟进度、校验结果、区分
 * 「已切换但客户端没起来」。这段状态与编排此前夹在账号页的取数、筛选、批量之间，
 * 读一次切换要跨过整页。
 *
 * ## 边界
 *
 * - **持有状态**：`switchTarget`（待确认的账号 × 程序位）、`switchBusy`、
 *   `switchProgress`（页头状态条）；
 * - **持有动作**：`doSwitch` 是「写凭据 + 如实转述 + 启动等待」的唯一实现；
 * - **不持数据**：程序位快照由页面持有，切换成功后经 `loadEnrichment({ force: true })`
 *   重取，启动探测的回写经 `setPrograms` —— 本层不另存一份程序位。
 */

import { useCallback, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";

import type { DetailSwitchTarget } from "@/components/account-detail-drawer";
import { qoderAccountName } from "@/components/qoder/qoder-account-card";
import * as api from "@/lib/api";
import type { QoderAccountView, QoderProgramStatus } from "@/lib/api";
import type { Translate } from "@/lib/i18n";
import type { Scope } from "@/lib/scope";
import { useSwitchProgress, waitForClientRunning } from "@/lib/switch-progress";

/** 待确认的切换（账号 × 程序位）。 */
interface SwitchTarget {
  account: QoderAccountView;
  program: QoderProgramStatus;
}

/** [`useQoderSwitchModel`] 的输入：页面已有的值与回写通道（口径不在本层重写）。 */
export interface QoderSwitchModelDeps {
  /** 完整作用域（切换命令按作用域隔离）。 */
  scope: Scope;
  t: Translate;
  /** 本机程序位快照（`null` = 尚未探测）。 */
  programs: QoderProgramStatus[] | null;
  /** 启动探测拿到的新程序位回写（「运行中 / 当前登录」徽章跟着动）。 */
  setPrograms: (programs: QoderProgramStatus[]) => void;
  /** 切换改的是客户端登录态 ⇒ 由页面重取程序位快照。 */
  loadEnrichment: (options?: { force?: boolean }) => Promise<void>;
}

export function useQoderSwitchModel({
  scope,
  t,
  programs,
  setPrograms,
  loadEnrichment,
}: QoderSwitchModelDeps) {
  const [switchTarget, setSwitchTarget] = useState<SwitchTarget | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  /** 切换 / 启动客户端的长任务状态（页头状态条，见 `switch-progress-banner.tsx`）。 */
  const switchProgress = useSwitchProgress();

  /**
   * 卡片 / 抽屉里的「切换到此账号」目标（原型 :3480-3486）。
   *
   * ## 可用性判据（2026-10-31 改为与 WorkBuddy 同档）
   *
   * - 四态不是 `ready` ⇒ 没装 / 没登录 / 读不出来，切换无处可写，禁用；
   * - **桌面版在运行**不再禁用：确认框里勾选「自动重开」后，后端会先关掉客户端、
   *   写完再拉起（此前这里直接置灰，用户必须自己去退出客户端 —— 那正是
   *   「Qoder 切换不如 WorkBuddy 好用」的主因）；
   * - **CLI 在运行**仍然禁用：那是用户自己终端里的会话，本工具不替用户杀掉它
   *   （后端的守卫语义对 CLI 保持不变）。
   *
   * `current` 为真时不再重复切换（只读高亮）。
   */
  const switchTargetsFor = useCallback(
    (account: QoderAccountView): DetailSwitchTarget[] =>
      (programs ?? []).map((program) => {
        const cliRunning = program.id === "cli" && program.running;
        return {
          key: program.id,
          label: program.label,
          current: program.currentUid === account.uid,
          available: program.state === "ready" && !cliRunning,
          busy: switchBusy,
          onSwitch: () => setSwitchTarget({ account, program }),
        };
      }),
    [programs, switchBusy],
  );

  /** 卡片 / 抽屉点到某个程序位：先弹统一重启确认，不直接执行。 */
  function requestSwitch(account: QoderAccountView, program: QoderProgramStatus) {
    setSwitchTarget({ account, program });
  }

  /** 关闭确认框（用户取消 / 点击遮罩）。 */
  function cancelSwitch() {
    setSwitchTarget(null);
  }

  /** 确认框回调：先取走目标（框立即关闭），再执行切换。 */
  function confirmSwitch(restart: boolean) {
    const target = switchTarget;
    setSwitchTarget(null);
    if (target) void doSwitch(target.account, target.program, restart);
  }

  /**
   * 执行切换（把凭据写回指定程序位的登录态）。
   *
   * ## 与 WorkBuddy 对齐的三件事（2026-10-31）
   *
   * 1. **一键**：`restart=true` 时后端会自动关闭客户端、写完再拉起 —— 用户不再需要
   *    「先自己去退出 Qoder」；
   * 2. **有进度**：关闭客户端可能等好几秒，这里订阅后端的 `qoder-switch-progress`
   *    把每一步写进 loading toast（webui 没有事件通道，如实只显示一条「正在切换」）；
   * 3. **如实转述**：后端会在写后校验失败时还原备份、在启动失败时把原因放进
   *    `relaunchError` —— 前端不自己编「切换成功」，也不把「客户端没起来」说成失败
   *    （登录态确实已经换好了）。
   */
  async function doSwitch(account: QoderAccountView, program: QoderProgramStatus, restart: boolean) {
    if (switchBusy) return;
    const name = qoderAccountName(account);
    setSwitchBusy(true);
    /**
     * 页头状态条：从「开始切换」一直跟到「客户端进程真的在跑」。
     *
     * 接口返回时客户端往往**还没起来**（后端只是 `spawn` 了进程），此前 busy 态
     * 立刻清掉 ⇒ 卡片看起来已经恢复正常，用户以为没切成功或已经不在切了。
     */
    const op = switchProgress.begin(
      t("qoder.page.accounts.switch.loading", { name }),
      restart
        ? t("qoder.page.accounts.switch.loadingAuto", { program: program.label })
        : t("qoder.page.accounts.switch.loadingManual", { program: program.label }),
    );
    const toastId = toast.loading(t("qoder.page.accounts.switch.loading", { name }), {
      description: restart
        ? t("qoder.page.accounts.switch.loadingAuto", { program: program.label })
        : t("qoder.page.accounts.switch.loadingManual", { program: program.label }),
    });

    /* 进度事件（桌面端）：失败不影响主流程，切换本身的返回才是事实来源。 */
    let unlisten: (() => void) | undefined;
    /** 已进入「等待客户端启动」：后端收尾事件不该再把状态条改回「切换中」。 */
    let awaitingLaunch = false;
    if (!api.isWebui()) {
      try {
        unlisten = await listen<{ message: string }>("qoder-switch-progress", (event) => {
          if (awaitingLaunch) return;
          const message = event.payload?.message;
          if (!message) return;
          op.update({ detail: message });
          toast.loading(t("qoder.page.accounts.switch.loading", { name }), {
            id: toastId,
            description: message,
          });
        });
      } catch {
        /* 事件通道不可用（非 Tauri 环境）⇒ 只保留初始那条 loading。 */
      }
    }

    try {
      const result = await api.qoderSwitchAccount(scope, program.id, account.uid, restart);
      const backupNote = result.backupPath
        ? t("qoder.page.accounts.switch.backup", { path: result.backupPath })
        : undefined;

      if (result.relaunchError) {
        /* 启动失败**不改变**「切换是否成功」：登录态已写好并通过校验，只是客户端没起来。 */
        /* 切换改的是**客户端登录态**⇒ 重取程序位状态（「当前登录」徽章才会跟着动）。 */
        await loadEnrichment({ force: true });
        const description = t("qoder.page.accounts.switch.relaunchFailed", {
          error: result.relaunchError,
        });
        op.settle({
          phase: "warning",
          title: t("shared.switchProgress.switchedNotLaunched", { name, client: program.label }),
          detail: description,
        });
        /* toast 标题与状态条一致（switchedNotLaunched）：这里是警告分支，
           沿用「已切换到 {name}」会让人以为客户端也起来了。 */
        toast.warning(t("shared.switchProgress.switchedNotLaunched", { name, client: program.label }), {
          id: toastId,
          description,
        });
      } else if (restart && program.id === "desktop") {
        /* 自动重开：继续等客户端**真的跑起来**，而不是启动命令一发出去就报完成。
           先把状态条切到「正在启动」，再回读程序位（回读可能还要一两秒）。 */
        awaitingLaunch = true;
        op.update({
          phase: "launching",
          title: t("shared.switchProgress.launching", { client: program.label }),
          detail: t("shared.switchProgress.launchingDetail"),
        });
        toast.loading(t("shared.switchProgress.launching", { client: program.label }), {
          id: toastId,
          description: t("shared.switchProgress.launchingDetail"),
        });
        /* 切换改的是**客户端登录态**⇒ 重取程序位状态（「当前登录」徽章才会跟着动）。 */
        await loadEnrichment({ force: true });

        const started = await waitForClientRunning(
          async () => {
            const view = await api.qoderProgramStatus(scope);
            if (op.signal.aborted) return false;
            const next = view.programs ?? [];
            /* 顺手把程序位状态落地：客户端起来后胶囊上的「运行中」立刻跟着变。 */
            setPrograms(next);
            return next.some((item) => item.id === program.id && item.running);
          },
          { signal: op.signal },
        );
        if (op.signal.aborted) {
          /* 页面已卸载 / 新一轮切换已开始：别把 loading toast 永远挂在屏幕上。 */
          toast.dismiss(toastId);
          return;
        }

        if (started) {
          op.settle({
            phase: "done",
            title: t("shared.switchProgress.doneLaunched", { name, client: program.label }),
            detail: backupNote,
          });
          toast.success(t("qoder.page.accounts.switch.done", { name }), {
            id: toastId,
            description: [t("shared.switchProgress.clientStarted", { client: program.label }), backupNote]
              .filter(Boolean)
              .join(t("shared.punct.semicolon")),
          });
        } else {
          const description = t("shared.switchProgress.launchTimeout", {
            client: program.label,
          });
          op.settle({
            phase: "warning",
            title: t("shared.switchProgress.switchedNotLaunched", { name, client: program.label }),
            detail: description,
          });
          toast.warning(t("shared.switchProgress.switchedNotLaunched", { name, client: program.label }), {
            id: toastId,
            description: [description, backupNote].filter(Boolean).join(t("shared.punct.semicolon")),
          });
        }
      } else {
        /* 切换改的是**客户端登录态**⇒ 重取程序位状态（「当前登录」徽章才会跟着动）。 */
        await loadEnrichment({ force: true });
        op.settle({
          phase: "done",
          title: t("shared.switchProgress.done", { name }),
          detail: [backupNote, t("sessions.restart.resultNotRestarted", { client: program.label })]
            .filter(Boolean)
            .join(t("shared.punct.semicolon")),
        });
        toast.success(t("qoder.page.accounts.switch.done", { name }), {
          id: toastId,
          description: backupNote,
        });
      }
    } catch (e) {
      const description = api.asError(e);
      op.settle({
        phase: "failed",
        title: t("shared.switchProgress.failed"),
        detail: description,
      });
      toast.error(t("qoder.page.accounts.switch.failed"), {
        id: toastId,
        description,
      });
    } finally {
      unlisten?.();
      setSwitchBusy(false);
    }
  }

  return {
    /** 待确认的切换；`null` = 确认框关闭。 */
    switchTarget,
    /** 页头状态条（`SwitchProgressBanner` 的 `state`）。 */
    switchProgress,
    switchTargetsFor,
    requestSwitch,
    cancelSwitch,
    confirmSwitch,
  };
}
