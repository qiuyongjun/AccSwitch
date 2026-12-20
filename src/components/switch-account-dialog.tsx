/**
 * WorkBuddy 账号切换：**默认简单确认 + 可选的「同时迁移内容」折叠区**。
 *
 * ## 形态（2026-12-19 用户决定，方案 A）
 *
 * 此前是「抽屉内三步迁移向导（来源 → 迁移内容 → 确认）」，但绝大多数切换只是换登录态、
 * 不迁移任何内容 —— 三步向导把简单操作拖长，也让它与 Trae / Qoder 的「一次确认」
 * 体验不一致。现在：
 *
 * 1. 打开即是一枚**统一重启确认框**（`RestartConfirmDialog`，与 Trae / Qoder 同一个），
 *    默认只显示目标账号与重启风险；
 * 2. 迁移收进默认**收起**的「同时迁移内容（可选）」折叠区；展开后才出现来源作用域、
 *    会话树、记忆 / 连接器开关与如实汇总。不展开 ⇒ 不请求任何迁移、也不带会话复制；
 * 3. 「复制会话常开」配置只在**第一次展开迁移区**时套用默认勾选与全选会话，不再影响普通切换。
 *
 * ## 保留的既有行为（不许因简化而弄丢）
 *
 * - `doSwitch`：先 `migrateAccountData`（记忆 / 连接器）再 `switchAccount`（会话复制）；
 * - **统一重启确认**（`RestartConfirmDialog`，`isCli={false}`）—— WorkBuddy 桌面是「需重启」客户端；
 * - **权限自愈**：结构化错误码 `permission.denied` ⇒ 每 2s 轮询授权状态并自动恢复；
 * - **进度统一在账号页主界面**：确认后本弹窗立即关闭，迁移 / 切换 / 启动 / 结果全部走
 *   `SwitchProgressBanner`（见 `lib/switch-progress.ts`），弹窗内不再有进度遮罩；
 * - **权限失败重开**：带着原迁移展开状态、勾选与会话选择重开确认框展示授权引导，
 *   授权恢复后自动重试原选择。
 *
 * ## 能力边界（`P4-MIGRATION-ARCH.md` §1.3 / §3.5 红线）
 *
 * 会话复制的来源 = 源 region 的**当前登录账号**（后端 `switchAccount` 无 `sourceAccountId`）；
 * 跨产品（WB→Trae）会话复制**后端不支持** ⇒ 来源只列各作用域**当前账号**，
 * 跨产品来源 **disabled + 原因**，**不写任何假承诺**。
 */

import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ExternalLink, Inbox } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { accountIdentity, accountDisplayName, identityDisplayName } from "@/components/account-card";
import { RestartConfirmDialog } from "@/components/restart-confirm-dialog";
import { MigrationSummary } from "@/components/switch-account/migration-summary";
import { SessionTree } from "@/components/switch-account/session-tree";
import {
  scopeLabel,
  SourceAccountPicker,
  type SourceOption,
} from "@/components/switch-account/source-account-picker";
import * as api from "@/lib/api";
import { decodeError } from "@/lib/error-code";
import { hasCapability } from "@/lib/platforms/registry";
import { REGIONS, regionLabel } from "@/lib/region";
import { SCOPES, scopeOf, scopeParts, type Scope } from "@/lib/scope";
import { useT, type Translate } from "@/lib/i18n";
import {
  buildSessionTree,
  selectAll as selectAllInTree,
  toggleDir,
  toggleType,
  treeSelectionStats,
  type SessionDirNode,
  type SessionTypeNode,
} from "@/lib/session-tree";
import type { AccountMeta, MigrateResult, Region, Session } from "@/lib/types";
import {
  waitForClientRunning,
  type SwitchProgressController,
  type SwitchProgressHandle,
} from "@/lib/switch-progress";

/** WorkBuddy 桌面客户端的显示名（商标，中英写法相同 ⇒ 不放进词表）。 */
const WORKBUDDY_LABEL = "WorkBuddy";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 目标账号 */
  account: AccountMeta | null;
  /** 切换完成后刷新列表 */
  onDone?: () => void;
  /** 目标版本；缺省为国内版。 */
  region?: Region;
  /**
   * 「复制会话常开」（设置页 → 账号切换）。
   *
   * 只在用户**首次展开**「同时迁移内容」时决定「复制会话」的初值（并全选会话）；
   * 默认不迁移时完全不生效。
   */
  copySessionsByDefault?: boolean;
  /**
   * 页面级切换状态条控制器（`useSwitchProgress`）。
   *
   * 确认切换后弹窗立即关闭，**所有阶段**（迁移 / 关闭客户端 / 写入 / 启动 / 结果）
   * 都由账号页主界面的这条状态条呈现（与 Trae / Qoder 一致）。
   */
  switchProgress?: SwitchProgressController;
  /** 轮询确认 WorkBuddy 进程已启动后调用（页面据此刷新顶栏运行态）。 */
  onClientStarted?: () => void;
}

/** 可选迁移区的折叠状态与默认值在每次**全新打开**时复位；权限失败重开则原样保留。 */
export function SwitchAccountDialog({
  open,
  onOpenChange,
  account,
  onDone,
  region,
  copySessionsByDefault = false,
  switchProgress,
  onClientStarted,
}: Props) {
  const t = useT();
  const [migrationOpen, setMigrationOpen] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [copySessions, setCopySessions] = useState(false);
  /** 把来源账号的长期记忆合并进目标账号（带去重）。 */
  const [migrateMemory, setMigrateMemory] = useState(false);
  /**
   * 把来源账号的连接器配置合并进目标账号（带去重）。
   *
   * 刻意与 `migrateMemory` 做成两个**平级**独立开关，而**不是**「主开关 + 两个子开关」：
   * 嵌套结构会引入「主开关开着、两个子项都关」的退化状态，需要额外为其定义语义；
   * 两个平级独立开关天然不存在该状态。二者都关时见 `doSwitch` —— 不发起迁移请求。
   */
  const [migrateConnectors, setMigrateConnectors] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /** 展开的节点：类型 / 目录。默认全部展开（三层都可见）。 */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [currentUid, setCurrentUid] = useState<string | null>(null);
  /** 「自动重开」勾选初值：全新打开默认 true；权限失败重开时对齐用户上次选择。 */
  const [defaultAutoReopen, setDefaultAutoReopen] = useState(true);
  /* ★ 权限自愈的**自动重试**：记住用户上次选的 `restart`（它来自确认框回调、**不是 state**），
     授权恢复后**自动重试那次切换** —— 原型 P3 要求「恢复即自动重试」，否则用户得手动再点一次。
     ⚠️ `permissionRetriedRef` 保证**只重试一次**：否则重试又失败 ⇒ 又触发轮询 ⇒ **无限循环**。 */
  const lastRestartRef = useRef<boolean | null>(null);
  const permissionRetriedRef = useRef(false);
  /** 当前切换操作的句柄：进度事件（桌面）与轮询（webui）都写同一份页面状态条。 */
  const opRef = useRef<SwitchProgressHandle | null>(null);
  /** 同步防重入：确认框回调同一帧连点两次时，`switchProgress.state` 尚未更新，靠 ref 拦住。 */
  const switchingRef = useRef(false);
  /** 指向最新一次渲染的 `doSwitch`：授权轮询 effect 只依赖 `[error, t]`，不能捕获旧选择闭包。 */
  const doSwitchRef = useRef<((restart: boolean) => Promise<void>) | null>(null);
  /** 已进入「等待客户端启动」：后端收尾事件不该再把状态条改回「切换中」。 */
  const launchingRef = useRef(false);
  /**
   * 权限失败后**重开确认框**的标记：切换一开始弹窗就关闭（进度统一在账号页状态条），
   * 权限失败则带着原选择重开并展示授权引导；重开时不能走全新打开的复位
   * （否则已选的迁移项与会话勾选会被清掉，授权恢复后的自动重试就少迁移了内容）。
   */
  const reopenAtConfirmRef = useRef(false);
  /** 本次打开是否已套用过「复制会话常开」初值（只在首次展开迁移区时套用一次）。 */
  const migrationOpenedRef = useRef(false);
  /** 首次展开后会话列表回来时是否补一次全选（消费后置 false，避免切来源版本被悄悄恢复全选）。 */
  const pendingSelectAllRef = useRef(false);
  /** 当前 `sessions` / `selected` 已成功加载所对应的来源版本；null = 尚未为任何版本加载完成（收起再展开只是复用，不重取）。 */
  const sessionsRegionRef = useRef<Region | null>(null);
  /** 降级 / 异常提示（索引库不可读、扫描结果不完整）。普通场景为 null。 */
  const [sessionWarning, setSessionWarning] = useState<string | null>(null);
  /**
   * 会话列表的来源：`db` / `scan` / `empty` / `no-dir`（见 `api.listSessions`）。
   *
   * `no-dir` 必须与 `empty` 分开显示 —— 前者是**数据目录空了**（客户端刚重装 / 重置），
   * 后者才是**账号没有会话**；混为一谈会把用户引向错误结论（2026-09-23 现场）。
   */
  const [sessionSource, setSessionSource] = useState<string | null>(null);
  /**
   * 数据**来源**版本（会话 / 记忆 / 连接器取自哪一版的当前登录账号）。
   * 缺省等于目标 `region` —— 即同版本内迁移，行为与改造前完全一致。
   */
  const [sourceRegion, setSourceRegion] = useState<Region>(region ?? "cn");
  /** 「从其他作用域选择…」开关。关时只列当前作用域。 */
  const [crossScope, setCrossScope] = useState(false);
  /** 各 region 的**当前登录账号**展示名（来源账号选择用）。 */
  const [scopeCurrent, setScopeCurrent] = useState<Record<Region, string | null>>({
    cn: null,
    global: null,
  });
  /** 权限自检结果文字（授权引导区用）。 */
  const [permCheck, setPermCheck] = useState<string | null>(null);

  // 监听后端切换进度：桌面端走 Tauri 事件，webui 走 HTTP 轮询
  useEffect(() => {
    if (api.isWebui()) {
      const timer = setInterval(() => {
        void api.switchProgress().then((p) => {
          if (p.progress && !launchingRef.current) {
            opRef.current?.update({ detail: p.progress });
          }
        });
      }, 600);
      return () => clearInterval(timer);
    }
    let unlisten: (() => void) | undefined;
    listen<{ message: string }>("switch-progress", (e) => {
      if (launchingRef.current) return;
      opRef.current?.update({ detail: e.payload.message });
    }).then((fn) => {
      unlisten = fn;
    });
    return () => {
      unlisten?.();
    };
  }, []);

  /**
   * 打开时复位一次性状态。
   *
   * ★ **`sourceRegion` 绝不能出现在本 effect 的依赖里**：本 effect 会把来源版本重置成
   * 目标版本，一旦被 `sourceRegion` 触发，用户刚点的「国际版」会在下一帧被弹回
   * 「国内版」—— 症状是「点了没反应」，于是跨版本迁移整条路都走不通
   * （2026-09-24 用户报障现场）。复位只发生在「打开」这一刻，之后来源版本由用户掌控。
   */
  useEffect(() => {
    if (!open) return;
    if (reopenAtConfirmRef.current) {
      // 权限失败后的重开：保留迁移展开状态、勾选与会话选择，只展示错误引导。
      return;
    }
    setMigrationOpen(false);
    setCopySessions(false);
    setMigrateMemory(false);
    setMigrateConnectors(false);
    setSelected(new Set());
    setExpanded(new Set());
    setError("");
    setCrossScope(false);
    setSourceRegion(region ?? "cn");
    setSessionSource(null);
    setSessionWarning(null);
    setSessions([]);
    setCurrentUid(null);
    setPermCheck(null);
    migrationOpenedRef.current = false;
    pendingSelectAllRef.current = false;
    sessionsRegionRef.current = null;
    setDefaultAutoReopen(true);
    /* 全新打开：清掉上一次确认留下的重启选择 / 重试标记，避免本次会话列表等
       别的 `permission.denied` 错误误触发对旧操作的自动重试。权限失败重开时上面已提前 return。 */
    lastRestartRef.current = null;
    permissionRetriedRef.current = false;
  }, [open, account, region]);

  // 加载会话：迁移区首次展开或改来源版本才取；收起后再展开复用已加载结果，保留已选会话。
  useEffect(() => {
    if (!open || !account) return;
    if (reopenAtConfirmRef.current) {
      // 权限失败重开：不清空已选会话、也不重新套默认值；消费掉标记。
      reopenAtConfirmRef.current = false;
      return;
    }
    if (!migrationOpen) return;
    // 同一来源版本已经加载完成 ⇒ 收起再展开不能清空已选会话或重取列表（否则「复制会话」开着却悄悄不复制）。
    if (sessionsRegionRef.current === sourceRegion) return;
    sessionsRegionRef.current = null;
    // 换了来源版本后，已勾选的 id 属于**另一个版本**的数据，必须清空
    // （否则会拿 A 版的会话 id 去 B 版复制）；旧版本的会话列表也不能留着——
    // 若本次加载失败，残留的旧列表会被误当成新来源的可选项。
    setSelected(new Set());
    setSessions([]);
    setCurrentUid(null);
    setSessionWarning(null);
    setSessionSource(null);
    setLoadingSessions(true);
    let cancelled = false;
    api
      .listSessions(sourceRegion)
      .then((res) => {
        if (cancelled) return;
        sessionsRegionRef.current = sourceRegion;
        setSessions(res.sessions);
        setCurrentUid(res.current);
        setSessionWarning(res.warning ?? null);
        setSessionSource(res.source ?? null);
        // 默认全部展开：类型层与目录层一次可见，用户一眼看到「三层」结构。
        const tree = buildSessionTree(res.sessions, t);
        setExpanded(new Set(tree.flatMap((node) => [node.key, ...node.dirs.map((dir) => dir.key)])));
        // 「复制会话常开」：首次展开后的第一份会话列表默认全选，用户仍可逐条取消。
        if (pendingSelectAllRef.current) {
          pendingSelectAllRef.current = false;
          setSelected(new Set(res.sessions.map((session) => session.id)));
        }
      })
      .catch((e) => {
        if (!cancelled) setError(api.asError(e));
      })
      .finally(() => {
        if (!cancelled) setLoadingSessions(false);
      });
    return () => {
      cancelled = true;
    };
    // 刻意**不**把 `copySessionsByDefault` 放进依赖：它决定的是「首次展开的初值」，
    // 任何在面板开着时发生的值变化都不该反过来改动用户当前的选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, account, sourceRegion, migrationOpen]);

  // 权限错误状态下用户主动关闭确认框：清掉错误 ⇒ 停止授权轮询，避免「取消后仍自动重试」。
  // （切换开始时由 doSwitch 自己关框，此时 error 已是空串，这里不会介入。）
  useEffect(() => {
    if (!open && error) {
      setError("");
      setPermCheck(null);
    }
  }, [open, error]);

  /**
   * 取「各 region 当前登录账号」的展示名（只在迁移区展开时才需要）。
   *
   * 只读 `getStatus`：**来源账号 = 该 region 的当前登录账号**（§1.3 结论 1）——
   * 因此这里**只**需要当前账号的名字，不需要账号库列表（也就不会出现「让用户任选账号」的误导）。
   * 跨作用域开关打开时顺带取另一个 WB region；Trae 侧不可选，无需取名。
   */
  useEffect(() => {
    if (!open || !migrationOpen) return;
    let cancelled = false;
    const regions: Region[] = crossScope ? [...REGIONS] : [region ?? "cn"];
    void Promise.all(
      regions.map(async (r): Promise<[Region, string | null]> => {
        try {
          const status = await api.getStatus(r);
          const name = identityDisplayName(status.current) || null;
          return [r, name];
        } catch {
          return [r, null];
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      setScopeCurrent((prev) => {
        const next = { ...prev };
        for (const [r, name] of entries) next[r] = name;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [open, migrationOpen, crossScope, region]);

  /* ── 派生值 ───────────────────────────────────────────────── */

  const targetRegion: Region = region ?? "cn";
  const crossRegion = sourceRegion !== targetRegion;
  const tree = buildSessionTree(sessions, t);
  const stats = treeSelectionStats(tree, selected);
  const sessionsEmpty = !loadingSessions && sessions.length === 0;
  const needsPermission = permissionDenied(error);
  // 空列表的成因必须分开说，否则会把用户引向错误结论：
  //   no-dir → 该版本的数据目录空了（客户端刚重装 / 重置）；empty → 该版本账号确实没有会话。
  const sourceLabel = regionLabel(sourceRegion);
  const copyHint = loadingSessions
    ? t("wbAccounts.dialog.copyHintLoading")
    : error && sessionsEmpty
      ? t("wbAccounts.dialog.copyHintErrorEmpty")
      : sessionsEmpty
        ? currentUid
          ? sessionSource === "no-dir"
            ? t("wbAccounts.dialog.copyHintNoData", { region: sourceLabel })
            : t("wbAccounts.dialog.copyHintEmptyCurrent", { region: sourceLabel })
          : t("wbAccounts.dialog.copyHintNoCurrent")
        : crossRegion
          ? t("wbAccounts.dialog.copyHintCross", {
              from: regionLabel(sourceRegion),
              to: regionLabel(targetRegion),
            })
          : t("wbAccounts.dialog.copyHintSame");

  const currentScope: Scope = scopeOf("workbuddy", targetRegion);
  const candidateScopes: readonly Scope[] = crossScope ? SCOPES : [currentScope];
  const sourceOptions: SourceOption[] = candidateScopes.map((scope) => {
    const parts = scopeParts(scope);
    return {
      scope,
      accountName: scopeCurrent[parts.region] ?? null,
      supportsSessionCopy: hasCapability(parts.product, "sessionCopy"),
    };
  });
  const selectedScope: Scope = scopeOf("workbuddy", sourceRegion);
  const programLabel = t("wbAccounts.wizard.programWorkbuddy");

  /* ── 交互 ─────────────────────────────────────────────────── */

  function toggleMigrationOpen() {
    const next = !migrationOpen;
    setMigrationOpen(next);
    if (next && !migrationOpenedRef.current) {
      migrationOpenedRef.current = true;
      if (copySessionsByDefault) {
        setCopySessions(true);
        pendingSelectAllRef.current = true;
      }
    }
  }

  function toggleSession(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleExpanded(key: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function handleToggleType(node: SessionTypeNode) {
    setSelected((prev) => toggleType(node, prev));
  }

  function handleToggleDir(node: SessionDirNode) {
    setSelected((prev) => toggleDir(node, prev));
  }

  function handleSelectAll(on: boolean) {
    setSelected(selectAllInTree(tree, on));
  }

  /** 选来源作用域：只接受支持会话复制的产品（跨产品来源已被禁用，这里再兜一层）。 */
  function pickSource(scope: Scope) {
    const parts = scopeParts(scope);
    if (!hasCapability(parts.product, "sessionCopy")) return;
    setSourceRegion(parts.region);
  }

  function toggleCross() {
    const next = !crossScope;
    setCrossScope(next);
    // 关闭跨作用域时回到当前作用域 —— 否则会留下一个「看不见却仍生效」的来源（假状态）。
    if (!next) setSourceRegion(targetRegion);
  }

  async function doSwitch(restart: boolean) {
    if (!account) return;
    /* 同一时刻只允许一轮切换：弹窗关闭后页面仍可操作，防止两轮异步切换互相覆盖
       `opRef` / `launchingRef` 与页面状态条（页面入口已拦，这里再兜一层）。 */
    const activePhase = switchProgress?.state?.phase;
    if (switchingRef.current || activePhase === "switching" || activePhase === "launching") return;
    switchingRef.current = true;
    const nickname = accountDisplayName(account);
    /* 迁移区收起 ⇒ 视为什么都不迁移（即使此前展开勾选过又折叠回去）；
       勾了「复制会话」但一个会话都没选 ⇒ 不发送复制参数。 */
    const wantSessions = migrationOpen && copySessions && selected.size > 0;
    const wantMemory = migrationOpen && migrateMemory;
    const wantConnectors = migrationOpen && migrateConnectors;
    launchingRef.current = false;
    setError("");
    /**
     * 页面级状态条：从「开始切换」一直跟到「客户端进程真的在跑」。
     *
     * ★ 切换进度**统一显示在账号页主界面**（与 Trae / Qoder 同一条 `SwitchProgressBanner`）：
     * 确认切换后弹窗立即关闭，页面状态条接管全部阶段，用户始终看着账号列表就知道切到哪一步。
     */
    const op =
      switchProgress?.begin(
        t("shared.switchProgress.switchingTo", { name: nickname }),
        t("shared.switchProgress.preparing"),
      ) ?? null;
    opRef.current = op;
    onOpenChange(false);
    const parts: string[] = [];
    const warnings: string[] = [];
    try {
      // 先迁移记忆与连接器：迁移目标是**非登录账号**的文件，且只碰普通文件，
      // 不需要（也不应该）提前关闭当前登录中的 WorkBuddy；
      // 且目标账号此刻不是登录账号，其文件不会被占用，故在切换前做最安全。
      // 至少勾选一个迁移范围时才发请求：后端对空范围返回 400「未指定任何迁移范围」，
      // 两者都关时**完全不要调用**，否则用户会看到一个莫名其妙的错误。
      if (wantMemory || wantConnectors) {
        op?.update({ detail: t("wbAccounts.dialog.migrateProgress") });
        // 只请求勾选的分区；未请求的分区不会出现在响应里（见 summarizeMigration）。
        const mig = await api.migrateAccountData(account.id, {
          region,
          sourceRegion,
          memory: wantMemory,
          connectors: wantConnectors,
        });
        parts.push(...summarizeMigration(mig, warnings, t));
      }

      op?.update({
        phase: "switching",
        detail: t("wbAccounts.dialog.switchProgress"),
      });
      const res = await api.switchAccount({
        accountId: account.id,
        region,
        // 由统一重启确认框决定（§3.15.3）：勾选时 true；取消勾选时 false。
        // 无论勾选与否，后端都会先关闭 WorkBuddy（运行中写入会被客户端判为
        // 存储被篡改并登出）；`restart=false` 只是切换完成后不再自动拉起。
        restart,
        // 只有「跨版本」且迁移区展开时才显式带来源版本：同版本 / 收起迁移区时由后端按目标
        // region 处理，避免「折叠前点过的来源」在看不见的情况下继续生效。
        sourceRegion: migrationOpen && sourceRegion !== region ? sourceRegion : undefined,
        copySessionIds: wantSessions ? [...selected] : undefined,
      });
      if (res.sessionCopy?.copied.length) {
        parts.push(t("wbAccounts.dialog.copiedSessions", { n: res.sessionCopy.copied.length }));
      }
      if (res.sessionCopy?.skipped?.length) {
        parts.push(t("wbAccounts.dialog.skippedSessions", { n: res.sessionCopy.skipped.length }));
      }
      // 收集复制阶段每条副本的降级警告（如「索引不可写，已复制正文」）。
      const sessionWarnings = (res.sessionCopy?.copied ?? [])
        .map((c) => c.warning)
        .filter((w): w is string => Boolean(w));
      if (sessionWarnings.length) {
        warnings.push(...sessionWarnings);
      }
      if (res.backup) parts.push(t("wbAccounts.dialog.backup", { path: res.backup }));

      const separator = t("wbAccounts.dialog.listSeparator");
      if (restart) {
        /* ★ 自动拉起：接口返回只代表「已发起启动」，客户端窗口可能还要十几秒才出现。
           列表先刷新，状态条继续显示「正在启动」，直到进程探测确认真的在跑。 */
        const launchText = t("shared.switchProgress.launching", { client: WORKBUDDY_LABEL });
        const launchDetail = t("shared.switchProgress.launchingDetail");
        launchingRef.current = true;
        op?.update({ phase: "launching", title: launchText, detail: launchDetail });
        const toastId = toast.loading(launchText, { description: launchDetail });
        onDone?.();

        const started = await waitForClientRunning(
          async () => (await api.getStatus(targetRegion)).running,
          { signal: op?.signal },
        );
        if (op?.signal.aborted) {
          /* 页面已卸载 / 新一轮切换已开始：别把 loading toast 永远挂在屏幕上。 */
          toast.dismiss(toastId);
          return;
        }

        if (started) {
          onClientStarted?.();
          op?.settle({
            phase: "done",
            title: t("shared.switchProgress.doneLaunched", {
              name: nickname,
              client: WORKBUDDY_LABEL,
            }),
            detail: parts.join(separator) || undefined,
          });
          const restartNote = t("wbAccounts.dialog.switchedDefault");
          const description = [restartNote, ...parts].join(separator);
          if (warnings.length) {
            toast.warning(t("wbAccounts.dialog.switchedWarn", { name: nickname }), {
              id: toastId,
              description: `${warnings.join(separator)}${t("shared.punct.period")}${description}`,
            });
          } else {
            toast.success(t("wbAccounts.dialog.switchedOk", { name: nickname }), {
              id: toastId,
              description,
            });
          }
        } else {
          const timeoutText = t("shared.switchProgress.launchTimeout", {
            client: WORKBUDDY_LABEL,
          });
          op?.settle({
            phase: "warning",
            title: t("shared.switchProgress.switchedNotLaunched", {
              name: nickname,
              client: WORKBUDDY_LABEL,
            }),
            detail: timeoutText,
          });
          toast.warning(
            t("shared.switchProgress.switchedNotLaunched", {
              name: nickname,
              client: WORKBUDDY_LABEL,
            }),
            {
              id: toastId,
              description: [timeoutText, ...warnings, ...parts].join(separator),
            },
          );
        }
        return;
      }

      // ★ 明确结果（§3.15.3）：把「是否重启」放在最前，再列迁移 / 复制细节 ——
      // 用户取消勾选时，绝不能沿用「已重启」的说法（那是假承诺）。
      const restartNote = t("sessions.restart.resultNotRestarted", { client: WORKBUDDY_LABEL });
      const description = [restartNote, ...parts].join(separator);
      op?.settle({
        phase: "done",
        title: t("shared.switchProgress.done", { name: nickname }),
        detail: description,
      });
      if (warnings.length) {
        // 部分迁移失败但未阻断切换：明确降级为警告，避免用户误以为全部成功。
        toast.warning(t("wbAccounts.dialog.switchedWarn", { name: nickname }), {
          description: `${warnings.join(separator)}${t("shared.punct.period")}${description}`,
        });
      } else {
        toast.success(t("wbAccounts.dialog.switchedOk", { name: nickname }), { description });
      }
      onDone?.();
    } catch (e) {
      const description = api.asError(e);
      op?.settle({
        phase: "failed",
        title: t("shared.switchProgress.failed"),
        detail: description,
      });
      setError(description);
      if (permissionDenied(description)) {
        /* 弹窗在切换开始时已关闭；权限失败要让用户看到授权引导（并保留原选择，
           授权恢复后按原样自动重试）⇒ 重新打开确认框并保留迁移区展开状态。 */
        setDefaultAutoReopen(lastRestartRef.current ?? true);
        reopenAtConfirmRef.current = true;
        onOpenChange(true);
      } else {
        /* 弹窗已关闭，失败不能只写在弹窗里 —— 主界面状态条 + toast 同时给出。 */
        toast.error(t("shared.switchProgress.failed"), { description });
      }
    } finally {
      launchingRef.current = false;
      opRef.current = null;
      switchingRef.current = false;
    }
  }

  // 始终指向本次渲染的 doSwitch（含最新的迁移展开 / 勾选 / 来源选择），供授权轮询重试使用。
  doSwitchRef.current = doSwitch;

  /** 打开系统设置授权面板（默认完全磁盘访问），供小白一键跳转。 */
  async function openPermissionSettings() {
    try {
      await api.openPermissionSettings("all_files");
    } catch (e) {
      // 打开失败时退化为提示
      setError(api.asError(e));
    }
  }

  /** 权限自检：确认完全磁盘访问是否生效。 */
  async function runPermissionCheck() {
    setPermCheck(t("wbAccounts.dialog.permissionChecking"));
    try {
      const res = await api.checkAuthPermission();
      setPermCheck(
        res.ok
          ? `✓ ${res.message}`
          : t("wbAccounts.dialog.permissionFailDir", { error: res.error ?? "", dir: res.dir ?? "" }),
      );
    } catch (e) {
      setPermCheck(t("wbAccounts.dialog.permissionFail", { error: api.asError(e) }));
    }
  }

  /**
   * 判定「是否因缺少完全磁盘访问权限而失败」。
   *
   * ⚠️ **不能按当前界面语言去找中文关键词**：文案会随语言切换，一旦变成英文，
   * `error.includes("无权限")` 永远为假 ⇒ 授权引导整块**静默失效**。
   * 因此以**结构化错误码**（`permission.denied`，见 `lib/error-code.ts`）为准，
   * 中文子串只作为**旧版本后端**的兼容兜底。
   */
  function permissionDenied(raw: string): boolean {
    const decoded = decodeError(raw);
    return decoded.code === "permission.denied" || decoded.text.includes("无权限");
  }

  // 出现「无权限」错误时，自动每 2s 轮询一次授权状态；用户拖入 app 授权成功后自动恢复
  useEffect(() => {
    if (!permissionDenied(error)) return;
    let cancelled = false;
    let timer: number | undefined;
    const check = async () => {
      try {
        const res = await api.checkAuthPermission();
        if (res.ok) {
          if (!cancelled) {
            setPermCheck(t("wbAccounts.dialog.permissionOk"));
            setError("");
            /* ★ 授权恢复 ⇒ **自动重试上次的切换**（原型 P3 要求「恢复即自动重试」；
               此前只清错误、不重试 ⇒ 用户还得手动再点一次，与文件头注释的描述不符）。
               只重试**一次**（`permissionRetriedRef`），否则重试再失败 ⇒ 又进轮询 ⇒ **无限循环**。 */
            if (!permissionRetriedRef.current && lastRestartRef.current !== null) {
              permissionRetriedRef.current = true;
              void doSwitchRef.current?.(lastRestartRef.current);
            }
          }
          return;
        }
      } catch {
        /* 忽略中间态 */
      }
      if (!cancelled) timer = window.setTimeout(check, 2000);
    };
    check();
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [error, t]);

  const targetName =
    account ? accountDisplayName(account) : t("wbAccounts.common.unknownAccount");

  const permissionGuide =
    error && needsPermission ? (
      <Alert variant="warning" className="min-w-0 break-all">
        <AlertDescription className="min-w-0 break-all">
          <div className="min-w-0 break-all">{error}</div>
          <div className="mt-2 space-y-2">
            <div className="rounded-md border bg-muted/60 p-3 text-xs text-muted-foreground">
              <p className="mb-1 font-medium text-foreground">
                {t("wbAccounts.dialog.permissionTitle")}
              </p>
              <ol className="list-decimal space-y-1 pl-4">
                <li>{t("wbAccounts.dialog.permissionStep1")}</li>
                <li>{t("wbAccounts.dialog.permissionStep2")}</li>
                <li>{t("wbAccounts.dialog.permissionStep3")}</li>
              </ol>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={openPermissionSettings}>
                <ExternalLink />
                {t("wbAccounts.dialog.openFullDisk")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void api.revealAppInFinder()}
              >
                {t("wbAccounts.dialog.showInFinder")}
              </Button>
              <Button variant="secondary" size="sm" onClick={runPermissionCheck}>
                {t("wbAccounts.dialog.checkNow")}
              </Button>
            </div>
          </div>
          {permCheck && <div className="mt-2 text-xs">{permCheck}</div>}
        </AlertDescription>
      </Alert>
    ) : null;

  const notice = (
    <div className="space-y-3">
      {permissionGuide}
      {/* 会话列表加载等弹窗内错误（非权限）：必须可见，不能只靠底部提示猜原因。 */}
      {error && !needsPermission ? (
        <Alert variant="destructive" className="min-w-0 break-all">
          <AlertDescription className="min-w-0 break-all">{error}</AlertDescription>
        </Alert>
      ) : null}

      {/* 目标账号：默认（迁移收起）时也让用户一眼确认切到谁。 */}
      <div className="rounded-md border px-3 py-2.5">
        <div className="text-xs text-muted-foreground">{t("wbAccounts.wizard.confirmTarget")}</div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="text-sm font-medium">{targetName}</span>
          {account ? (
            <span className="min-w-0 break-all text-xs text-muted-foreground">
              {accountIdentity(account)}
            </span>
          ) : null}
        </div>
      </div>

      {/* 可选迁移区：默认收起，不展开就完全不迁移。 */}
      <div className="rounded-md border">
        <button
          type="button"
          data-act="wiz-migration-toggle"
          aria-expanded={migrationOpen}
          onClick={toggleMigrationOpen}
          className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm hover:bg-accent/40"
        >
          {migrationOpen ? (
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="min-w-0 flex-1 font-medium">
            {t("wbAccounts.wizard.migrationToggle")}
          </span>
          {!migrationOpen ? (
            <span className="shrink-0 text-xs text-muted-foreground">
              {t("wbAccounts.wizard.migrationOff")}
            </span>
          ) : null}
        </button>

        {migrationOpen && account ? (
          <div className="space-y-4 border-t p-3">
            <SourceAccountPicker
              options={sourceOptions}
              selectedScope={selectedScope}
              crossScope={crossScope}
              programLabel={programLabel}
              onPick={pickSource}
              onToggleCross={toggleCross}
            />

            <section className="space-y-2">
              <h4 className="text-sm font-medium">{t("wbAccounts.wizard.contentTitle")}</h4>
              <div className="space-y-1.5">
                <MigrateOption
                  active={copySessions}
                  disabled={loadingSessions || sessions.length === 0}
                  dataAct="wiz-opt|sessions"
                  title={t("wbAccounts.dialog.copySessions")}
                  desc={copyHint}
                  warn={sessionsEmpty}
                  onToggle={() => setCopySessions((v) => !v)}
                />
                <MigrateOption
                  active={migrateMemory}
                  dataAct="wiz-opt|memory"
                  title={t("wbAccounts.dialog.migrateMemory")}
                  desc={
                    crossRegion
                      ? t("wbAccounts.dialog.migrateMemoryDescCross", {
                          from: regionLabel(sourceRegion),
                          to: regionLabel(targetRegion),
                        })
                      : t("wbAccounts.dialog.migrateMemoryDescSame")
                  }
                  onToggle={() => setMigrateMemory((v) => !v)}
                />
                <MigrateOption
                  active={migrateConnectors}
                  dataAct="wiz-opt|connectors"
                  title={t("wbAccounts.dialog.migrateConnectors")}
                  desc={
                    crossRegion
                      ? t("wbAccounts.dialog.migrateConnectorsDescCross", {
                          from: regionLabel(sourceRegion),
                          to: regionLabel(targetRegion),
                        })
                      : t("wbAccounts.dialog.migrateConnectorsDescSame")
                  }
                  onToggle={() => setMigrateConnectors((v) => !v)}
                />
              </div>
              {/* 降级警告：索引库不可读 / 不完整。仍允许勾选（降级扫描已列出
                  projects 下的 jsonl），但必须明确告诉用户数据可能缺失。 */}
              {sessionWarning && <div className="text-xs text-warning">{sessionWarning}</div>}
            </section>

            {copySessions && (
              <section>
                {loadingSessions ? (
                  /* 区块加载 ⇒ 骨架（不是「加载中」文字）。 */
                  <div className="space-y-2" aria-busy="true">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-5/6" />
                  </div>
                ) : sessions.length === 0 ? (
                  /* 空态四要素（含出口）：出口 = 「跳过会话复制」，即用户此刻能做的下一步。 */
                  <EmptyState
                    icon={Inbox}
                    title={
                      currentUid
                        ? t("wbAccounts.dialog.noSessionsCurrent")
                        : t("wbAccounts.dialog.noSessionsNoCurrent")
                    }
                    description={copyHint}
                    action={
                      <Button variant="outline" size="sm" onClick={() => setCopySessions(false)}>
                        {t("wbAccounts.wizard.emptyExit")}
                      </Button>
                    }
                  />
                ) : (
                  <div className="max-h-64 overflow-y-auto pr-1">
                    <SessionTree
                      tree={tree}
                      selected={selected}
                      expanded={expanded}
                      stats={stats}
                      onToggleSession={toggleSession}
                      onToggleType={handleToggleType}
                      onToggleDir={handleToggleDir}
                      onToggleExpanded={toggleExpanded}
                      onSelectAll={handleSelectAll}
                    />
                  </div>
                )}
              </section>
            )}

            <MigrationSummary
              target={account}
              targetIdentity={accountIdentity(account)}
              sourceName={scopeCurrent[sourceRegion] ?? null}
              sourceScopeLabel={scopeLabel(selectedScope, t)}
              programLabel={programLabel}
              stats={stats}
              migrate={{
                sessions: copySessions,
                memory: migrateMemory,
                connectors: migrateConnectors,
              }}
            />
          </div>
        ) : null}
      </div>
    </div>
  );

  return (
    <RestartConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      clientLabel={WORKBUDDY_LABEL}
      isCli={false}
      width={migrationOpen ? "wide" : "default"}
      defaultAutoReopen={defaultAutoReopen}
      notice={notice}
      onConfirm={(restart) => {
        // ★ 记住这次的选择 + 重置「已自动重试」标记 ⇒ 授权恢复后可自动重试这一回。
        lastRestartRef.current = restart;
        permissionRetriedRef.current = false;
        void doSwitch(restart);
      }}
    />
  );
}

/** 一个「迁移内容」平级开关（会话 / 记忆 / 连接器）。 */
function MigrateOption({
  active,
  disabled = false,
  title,
  desc,
  warn = false,
  dataAct,
  onToggle,
}: {
  active: boolean;
  disabled?: boolean;
  title: string;
  desc: string;
  warn?: boolean;
  dataAct: string;
  onToggle: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{title}</div>
        <div
          className={
            warn ? "text-xs text-warning" : "text-xs text-muted-foreground"
          }
        >
          {desc}
        </div>
      </div>
      <Switch
        checked={active}
        onCheckedChange={() => onToggle()}
        disabled={disabled}
        data-act={dataAct}
      />
    </div>
  );
}

/** 区分「计数对象」与「`{ error }`」两种分区结果。 */
function hasError(
  section: { error: string } | object | undefined,
): section is { error: string } {
  return !!section && typeof section === "object" && "error" in section;
}

/** 无需迁移时的静默分区（源账号本来就没有这类数据）。 */
function isNoop(section: { changed?: boolean; skipped?: boolean } | undefined): boolean {
  if (!section) return true;
  return section.changed === false || section.skipped === true;
}

/**
 * 把迁移报告压成一行可读摘要，并把分区级失败追加进 `warnings`。
 *
 * 分区失败（如只读文件、JSON 损坏）不影响切换本身，因此在界面降级为警告而非错误。
 */
function summarizeMigration(mig: MigrateResult, warnings: string[], t: Translate): string[] {
  const parts: string[] = [];

  if (hasError(mig.memory)) {
    warnings.push(t("wbAccounts.dialog.memoryFail", { error: mig.memory.error }));
  } else if (!isNoop(mig.memory) && mig.memory) {
    const { appended, skippedDuplicate } = mig.memory;
    parts.push(
      skippedDuplicate > 0
        ? t("wbAccounts.dialog.migratedMemory", { n: appended, d: skippedDuplicate })
        : t("wbAccounts.dialog.migratedMemorySimple", { n: appended }),
    );
  }

  if (hasError(mig.connectors)) {
    warnings.push(t("wbAccounts.dialog.connectorFail", { error: mig.connectors.error }));
  } else if (!isNoop(mig.connectors) && mig.connectors) {
    const { addedKeys, droppedDuplicateElements } = mig.connectors;
    parts.push(
      droppedDuplicateElements > 0
        ? t("wbAccounts.dialog.migratedConnectors", { k: addedKeys, d: droppedDuplicateElements })
        : t("wbAccounts.dialog.migratedConnectorsSimple", { k: addedKeys }),
    );
  }

  // 备份路径较长，只在确实产生备份时给出，供用户回滚。
  const backups: string[] = [];
  for (const section of [mig.memory, mig.connectors]) {
    if (section && !hasError(section) && section.backup) backups.push(section.backup);
  }
  if (backups.length) {
    parts.push(t("wbAccounts.dialog.backup", { path: backups.join(" / ") }));
  }

  return parts;
}
