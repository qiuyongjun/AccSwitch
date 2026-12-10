import { useEffect, useRef, useState } from "react";
import { Loader2, Rocket, TriangleAlert } from "lucide-react";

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
import * as api from "@/lib/api";
import { useT } from "@/lib/i18n";
import type { TraeVariantId } from "@/lib/trae-types";

/** 轮询间隔：本机读文件，2 秒足够，且不会给页面带来压力。 */
const POLL_INTERVAL_MS = 2000;
/** 连续多少次轮询都「完整可保存」才自动继续：给客户端落盘留一个稳定窗口。 */
const READY_CONFIRM_POLLS = 2;
/** 检测到登录后的自动继续倒计时（秒）。 */
const AUTO_CONTINUE_SECONDS = 3;

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  userId: string;
  /** 账号展示名（toast / 卡片上的名字，可能为空）。 */
  accountName: string;
  variant: TraeVariantId;
  /** 程序位展示名（后端 `TraeProgramStatus.label`，禁止前端反推）。 */
  clientLabel: string;
  /** 用户确认继续：由页面执行原有切换（含关闭客户端 / 保存快照 / 恢复）。 */
  onContinue: (restart: boolean) => void;
  /** 改用登录态迁移包（打开现有导入对话框）。 */
  onUseCarrierImport: () => void;
  /**
   * 实验性：用账号库凭据在本机**重建**登录态并切换（不必先在客户端登录）。
   *
   * 由页面执行（后端先重建槽位、再走同一套切换）；本组件只负责确认与报错。
   * 不传则该入口不显示 —— 老调用点行为不变。
   */
  onRebuild?: (restart: boolean) => Promise<void>;
}

/**
 * 「先在客户端登录该账号」引导框。
 *
 * ## 它解决什么
 *
 * 账号库里有凭据，但本机没有该账号的客户端登录态 —— 切换必须有一次真实登录。
 * 本组件只负责**把登录之后的手工步骤串起来**：
 * 打开客户端 → 轮询本机登录态 → 检测到「完整可保存」→ 倒计时 → 交给页面切换。
 *
 * ## 边界（与后端的分工）
 *
 * - **不写任何客户端文件**：关闭客户端、保存快照、恢复登录态全部在
 *   `switch_account` 里完成；本组件只读 `trae_login_readiness`。
 * - **不把 uid 匹配当登录完成**：必须等 `clientStateComplete`（写侧目录 +
 *   `iCubeServerData` 都在），否则客户端正写到一半时触发切换会被后端完整性守卫挡下。
 * - 轮询按 `userId + variant` 校验响应，弹窗关闭 / 卸载时清理 timer。
 */
export function TraeClientLoginGuideDialog({
  open,
  onOpenChange,
  userId,
  accountName,
  variant,
  clientLabel,
  onContinue,
  onUseCarrierImport,
  onRebuild,
}: Props) {
  const t = useT();
  const [phase, setPhase] = useState<"waiting" | "ready" | "error">("waiting");
  const [error, setError] = useState("");
  const [launching, setLaunching] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  /** 手动「我已登录，开始检测」：递增后让轮询 effect 立即重跑一轮。 */
  const [pollNonce, setPollNonce] = useState(0);
  /** 「切换后自动重开客户端」，默认勾选（与 RestartConfirmDialog 一致）。 */
  const [autoReopen, setAutoReopen] = useState(true);
  /** 实验性重建：二次确认 → 执行中 → 失败原因。 */
  const [rebuildConfirm, setRebuildConfirm] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildError, setRebuildError] = useState("");
  /**
   * 重建失败后**冻结**自动流程（评审 P2，2026-12-10）。
   *
   * 失败点可能在「槽位已写好、切换阶段才失败」：此时 `hasSnapshot` 为真，轮询会把
   * phase 推到 ready 并启动 3 秒倒计时 ⇒ 用户什么都没点，客户端又被切了一次。
   * 冻结后不再轮询、不再自动继续，错误保留到用户显式动作（重试 / 重新检测 / 直接切换）。
   */
  const [autoBlocked, setAutoBlocked] = useState(false);

  /** 连续满足「完整可保存」的次数。 */
  const stableRef = useRef(0);
  /** 自动继续只允许触发一次（React StrictMode 会重复执行 effect）。 */
  const continuedRef = useRef(false);
  /**
   * 当前错误是否来自「轮询读取失败」。
   *
   * 只有轮询错误能被下一次成功读取清掉；启动失败必须保留到用户手动重试 ——
   * 否则「客户端没打开」的提示会在 2 秒后被一次正常读取悄悄抹掉。
   */
  const pollErrorRef = useRef(false);
  /** 回调走 ref：调用方常传内联箭头，不能让倒计时因父级重渲染而重置。 */
  const onContinueRef = useRef(onContinue);
  onContinueRef.current = onContinue;
  const onRebuildRef = useRef(onRebuild);
  onRebuildRef.current = onRebuild;

  // 每次打开复位：上一次的 ready / 倒计时 / 错误不能穿到新一次引导。
  useEffect(() => {
    if (!open) return;
    setPhase("waiting");
    setError("");
    setLaunching(false);
    setCountdown(null);
    setAutoReopen(true);
    setRebuildConfirm(false);
    setRebuilding(false);
    setRebuildError("");
    setAutoBlocked(false);
    stableRef.current = 0;
    continuedRef.current = false;
    pollErrorRef.current = false;
  }, [open]);

  // 轮询客户端登录态。只在 waiting 阶段、且**不在重建中 / 未被失败冻结**时运行：
  // 一旦 ready，effect 随 phase 变化清理。
  //
  // ★ 重建期间必须暂停（评审 P2，2026-12-10）：重建会关闭并重开客户端，此刻读到的
  //   「完整现场」可能属于切换前的另一个账号；继续轮询会把 phase 推到 ready 并启动
  //   倒计时，在重建尚未结束时触发一次普通切换 —— 用户看到的是框自己关了、什么也没发生
  //   （`doSwitchTo` 的 busy 分支只返回错误，`onContinue` 不读返回值）。
  useEffect(() => {
    if (!open || phase !== "waiting" || rebuilding || autoBlocked) return;
    let cancelled = false;
    let timer: number | undefined;
    stableRef.current = 0;

    const tick = async () => {
      try {
        const next = await api.traeLoginReadiness(userId, variant);
        if (cancelled) return;
        // 旧响应（切了账号 / 切了产品线）不得落进本次引导。
        if (next.userId !== userId) return;
        if (next.verdict === "unknown_account") {
          setPhase("error");
          setError(t("trae.comp.loginGuide.error.unknownAccount"));
          return;
        }
        // 只清掉「轮询读取失败」这类瞬时错误；启动失败要留到用户手动重试。
        if (pollErrorRef.current) {
          pollErrorRef.current = false;
          setError("");
        }
        /*
          ★ 只认 `clientStateComplete`（写侧目录口径），不再叠加 `clientLoggedIn`：
          后者取「最近活跃候选目录」，真机上可能与写侧目录不同源；叠加会让
          「写侧已属于目标账号且完整」被一个无关目录里的另一个登录态挡成永久等待。
        */
        const ready = next.hasSnapshot || next.clientStateComplete;
        stableRef.current = ready ? stableRef.current + 1 : 0;
        if (stableRef.current >= READY_CONFIRM_POLLS) {
          setPhase("ready");
          setCountdown(AUTO_CONTINUE_SECONDS);
          return;
        }
      } catch (e) {
        // 单次读取失败不终止等待：客户端可能正写入 storage.json。
        if (!cancelled) {
          pollErrorRef.current = true;
          setError(
            t("trae.comp.loginGuide.error.readFailed", { error: api.asError(e) }),
          );
        }
      }
      if (!cancelled) timer = window.setTimeout(() => void tick(), POLL_INTERVAL_MS);
    };
    void tick();

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [open, phase, userId, variant, pollNonce, rebuilding, autoBlocked, t]);

  // ready 后的自动继续倒计时。
  //
  // `rebuilding` 参与判据是第二道保险：正常路径下重建入口只在 waiting 可见、倒计时
  // 尚未启动；但轮询与重建是两条异步链，不能靠「入口可见性」来保证互斥。
  useEffect(() => {
    if (!open || phase !== "ready" || countdown === null || rebuilding || autoBlocked) return;
    if (countdown <= 0) {
      if (!continuedRef.current) {
        continuedRef.current = true;
        onContinueRef.current(autoReopen);
      }
      return;
    }
    const timer = window.setTimeout(
      () => setCountdown((value) => (value === null ? null : value - 1)),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [open, phase, countdown, autoReopen, rebuilding, autoBlocked]);

  function continueNow() {
    if (continuedRef.current) return;
    continuedRef.current = true;
    onContinueRef.current(autoReopen);
  }

  /**
   * 实验性重建：**必须二次确认**。
   *
   * 它会轮换该账号的 refresh token（后端事务写回）并在本机生成登录态槽位；
   * 槽位已存在时后端会拒绝（只增不改），所以失败原因是可操作的。
   */
  async function rebuildNow() {
    if (!onRebuildRef.current || rebuilding) return;
    /* 先掐掉自动继续：重建一旦开始，普通切换就必须让位（页面侧有 busy 拦，
       但这里不让倒计时把框关掉，用户才看得到重建的进度与失败原因）。 */
    setCountdown(null);
    setRebuilding(true);
    setRebuildError("");
    setAutoBlocked(false);
    try {
      await onRebuildRef.current(autoReopen);
    } catch (e) {
      setRebuildError(
        t("trae.comp.loginGuide.rebuild.failed", { error: api.asError(e) }),
      );
      setRebuilding(false);
      setRebuildConfirm(false);
      /* 冻结自动流程：失败点可能在槽位已建好之后，此时 hasSnapshot 会让轮询
         把 phase 推到 ready 并自动再切一次 —— 用户没有点过任何东西。 */
      setAutoBlocked(true);
    }
  }

  async function launchClient() {
    setLaunching(true);
    pollErrorRef.current = false;
    setError("");
    try {
      await api.launchTraeClient(variant);
    } catch (e) {
      setError(
        t("trae.comp.loginGuide.error.launchFailed", {
          client: clientLabel,
          error: api.asError(e),
        }),
      );
    } finally {
      setLaunching(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        /* 重建进行中不允许关框（评审 P2，2026-12-10）：`onRebuild` 还在等后端，
           它可能已经轮换凭据。关框会让它的 catch 失去渲染目标 —— 失败原因与
           重试入口一起消失，用户只看到框没了。 */
        if (!next && rebuilding) return;
        onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("trae.comp.loginGuide.title", { client: clientLabel })}</DialogTitle>
          <DialogDescription>
            {t("trae.comp.loginGuide.desc", { name: accountName, client: clientLabel })}
          </DialogDescription>
        </DialogHeader>

        <Alert variant="warning">
          <TriangleAlert aria-hidden="true" />
          <AlertDescription>
            {t("trae.comp.loginGuide.warningBody", { client: clientLabel })}
          </AlertDescription>
        </Alert>

        {phase === "waiting" ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm">
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              <span>
                {t("trae.comp.loginGuide.waiting", { client: clientLabel, name: accountName })}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {t("trae.comp.loginGuide.waitHint", { client: clientLabel })}
            </p>
            <Button
              variant="outline"
              className="w-full"
              onClick={() => void launchClient()}
              disabled={launching || rebuilding}
            >
              <Rocket aria-hidden="true" />
              {launching
                ? t("trae.comp.loginGuide.launchBusy", { client: clientLabel })
                : t("trae.comp.loginGuide.launch", { client: clientLabel })}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="w-full"
              disabled={rebuilding}
              onClick={() => {
                pollErrorRef.current = false;
                /* 用户显式「重新检测」= 解除失败冻结；否则点了没有任何反应。 */
                setAutoBlocked(false);
                setError("");
                setPollNonce((value) => value + 1);
              }}
            >
              {t("trae.comp.loginGuide.checkNow")}
            </Button>

            {onRebuild ? (
              <div className="space-y-2 rounded-md border border-dashed px-3 py-2.5">
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("trae.comp.loginGuide.rebuild.hint", { client: clientLabel })}
                </p>
                {rebuildConfirm ? (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => void rebuildNow()}
                      disabled={rebuilding}
                    >
                      {rebuilding
                        ? t("trae.comp.loginGuide.rebuild.busy")
                        : t("trae.comp.loginGuide.rebuild.confirm")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setRebuildConfirm(false)}
                      disabled={rebuilding}
                    >
                      {t("trae.comp.loginGuide.cancel")}
                    </Button>
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => {
                      setRebuildError("");
                      setRebuildConfirm(true);
                    }}
                    disabled={rebuilding}
                  >
                    {t("trae.comp.loginGuide.rebuild.action")}
                  </Button>
                )}
                {rebuildError ? (
                  <div className="space-y-2">
                    <p className="break-all text-xs leading-relaxed text-destructive">
                      {rebuildError}
                    </p>
                    {/* 失败点可能在「槽位已建好、切换阶段才失败」：此时重试重建会被
                        「已有快照」拒绝，用户真正需要的是再切一次。 */}
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      onClick={continueNow}
                    >
                      {t("trae.comp.loginGuide.rebuild.continueAnyway")}
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {phase === "ready" ? (
          <div className="space-y-2">
            <p className="text-sm font-medium">
              {t("trae.comp.loginGuide.ready", { name: accountName })}
            </p>
            {countdown !== null ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{t("trae.comp.loginGuide.countdown", { seconds: countdown })}</span>
                <Button variant="link" size="sm" onClick={() => setCountdown(null)}>
                  {t("trae.comp.loginGuide.cancelCountdown")}
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <p className="break-all text-xs leading-relaxed text-destructive">{error}</p>
        ) : null}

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

        <DialogFooter className="flex-wrap gap-2">
          <Button
            variant="ghost"
            disabled={rebuilding}
            onClick={() => onUseCarrierImport()}
          >
            {t("trae.comp.loginGuide.useCarrier")}
          </Button>
          <Button
            variant="outline"
            disabled={rebuilding}
            onClick={() => onOpenChange(false)}
          >
            {t("trae.comp.loginGuide.cancel")}
          </Button>
          <Button onClick={continueNow} disabled={phase !== "ready" || rebuilding}>
            {t("trae.comp.loginGuide.continueNow")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
