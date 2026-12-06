import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FileJson2,
  HardDriveDownload,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
} from "lucide-react";

import { DemoAction } from "@/components/demo-action";
import { SettingsFieldRow } from "@/components/settings-primitives";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import * as api from "@/lib/api";
import { useT } from "@/lib/i18n";
import type { TranslationKey } from "@/locales/zh";
import type {
  ClientSettingsBackupsResponse,
  ClientSettingsDiffResponse,
  ClientSettingsFingerprint,
  ClientSettingsProxyGroup,
  ClientSettingsReadResponse,
  ClientSettingsSlot,
} from "@/lib/types";
import { cn } from "@/lib/utils";

/**
 * **上游客户端 settings.json 统一托管** —— 侧栏底部应用级入口。
 *
 * ## 管的是什么（**极易与相邻功能混淆**）
 *
 * 本面板读写的是**被本工具代理的上游客户端**（WorkBuddy 两版 + Trae 四个程序位）
 * 自己的 `settings.json`，**不是**本工具自己的设置：
 *
 * - `SettingsPage` / `TraeSettingsPage` 里的 `proxy*` / `traePath*` 是本工具**自己**的
 *   代理设置（落在 `~/.buddy-switch/**`），与本面板**两个不同的文件**，只是名字撞车；
 * - `SkillManagerEntry` 是另一套应用级资产（skills 目录）。
 *
 * ## 三条纪律（与后端 core `client_settings` 一一对应）
 *
 * 1. **路径由后端唯一决定**：槽位路径来自 `list_client_settings_slots`，前端**不拼路径**。
 * 2. **写前判进程**：客户端运行中写入会被其内存态覆盖 ⇒ 后端直接拒绝（错误码
 *    `client.settings.process_running`），前端只如实呈现，不做「仍尝试写入」。
 * 3. **格式保持 + 自动备份**：顶层值直接就地编辑，保存仍走点号路径 patch；后端按原
 *    排版只改目标键并在写前备份；本面板**不提供**「整文件覆盖」入口
 *    （那会抹掉用户手改的排版）。
 *
 * ## 形态与 `SkillManagerDialog` 同构
 *
 * **受控 Dialog**（`open` / `onOpenChange`，由顶栏 ⚙ 菜单驱动）：**懒挂载**，
 * 不开就不取数（读盘 + 判进程都有成本）。演示模式下写操作（patch / restore）
 * 由 `DemoAction` 遮罩，只读命令走 fixture。
 */
export function ClientSettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 页头固定、正文滚到底（同全局设置弹框）：避免内层滚动区下方留白，
          也避免正文把弹框撑出视口后底部被裁。 */}
      <DialogContent
        flush
        className="grid max-h-[86vh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-3xl"
      >
        <DialogHeader className="border-b border-border px-5 py-4 pr-12">
          <DialogTitle>{t("clientSettings.title")}</DialogTitle>
          <DialogDescription>{t("clientSettings.description")}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto px-5 py-4">
          {/* Dialog 内容默认卸载 ⇒ 面板内的取数只在打开时发生（懒挂载）。 */}
          <ClientSettingsPanel />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 面板内的一次性提示（写入 / 恢复 / 比对的结果与错误）。 */
type Notice = { type: "ok" | "err"; text: string };

/** 顶层值一律完整展开：对象/数组缩进，标量保持单行 JSON 原文。 */
function prettyRawValue(value: unknown, compact: string): string {
  return typeof value === "object" && value !== null
    ? JSON.stringify(value, null, 2)
    : compact;
}

type ParsedRawValue =
  | { ok: true; value: unknown }
  | { ok: false; reason: string };

/** 空文本按旧编辑器语义视为空字符串；其余必须是合法 JSON。 */
function parseRawValue(text: string): ParsedRawValue {
  if (text.trim() === "") return { ok: true, value: "" };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (cause) {
    return { ok: false, reason: api.asError(cause) };
  }
}

/** 槽位展示名：后端只给 i18n 键（`displayKey`），文案在词表里。 */
function slotLabel(t: ReturnType<typeof useT>, slot: { displayKey: string }): string {
  return t(slot.displayKey as TranslationKey);
}

/** 把格式指纹翻译成一句人话（缩进风格 + 换行符）。 */
function formatLabel(t: ReturnType<typeof useT>, fp: ClientSettingsFingerprint | null): string {
  if (!fp) return "—";
  const indent = fp.indent;
  let style: string;
  if (indent === null) {
    style = t("clientSettings.format.compact");
  } else if (indent === "") {
    style = t("clientSettings.format.flat");
  } else if (indent === "\t") {
    style = t("clientSettings.format.tab");
  } else if (/^ +$/.test(indent)) {
    style = t("clientSettings.format.spaces", { n: indent.length });
  } else {
    style = t("clientSettings.format.other", { indent: JSON.stringify(indent) });
  }
  const newline = fp.newline === "\r\n" ? "CRLF" : "LF";
  return `${style} · ${newline}`;
}

function ClientSettingsPanel() {
  const t = useT();
  const [slots, setSlots] = useState<ClientSettingsSlot[] | null>(null);
  const [slotsError, setSlotsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const [read, setRead] = useState<ClientSettingsReadResponse | null>(null);
  const [readLoading, setReadLoading] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState(false);

  /** 未保存的行内草稿（键 → JSON 文本）；缺省表示沿用文件里的值。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  /** 行内保存结果（成功/失败都贴在对应键下方，避免提示跑到弹窗底部看不见）。 */
  const [rowNotice, setRowNotice] = useState<{
    key: string;
    type: "ok" | "err";
    text: string;
  } | null>(null);

  const [backups, setBackups] = useState<ClientSettingsBackupsResponse | null>(null);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const [diffA, setDiffA] = useState<string | null>(null);
  const [diffB, setDiffB] = useState<string | null>(null);
  const [diffResult, setDiffResult] = useState<ClientSettingsDiffResponse | null>(null);
  const [diffing, setDiffing] = useState(false);

  const [notice, setNotice] = useState<Notice | null>(null);

  // 竞态防护：切槽位 / 刷新时旧请求可能后到，用序号丢弃过期响应。
  const requestSeq = useRef(0);
  /**
   * 当前槽位的**同步**镜像。
   *
   * 仅靠 `requestSeq` 不够：保存请求在途时切槽，旧槽的响应仍可能被当成新槽的结果，
   * 甚至用旧槽数据刷新展示。所有异步回调都必须再核对一次「槽位有没有变」。
   */
  const selectedRef = useRef<string | null>(null);
  /**
   * 比对请求代次：切槽 / 更换比较目标后，旧响应不得回填到新目标上。
   * （`requestSeq` 只管「读当前槽内容」，比对的是两个任意槽位，需要独立代次。）
   */
  const diffSeq = useRef(0);

  const loadSlots = useCallback(async () => {
    setSlotsError(null);
    try {
      const next = await api.listClientSettingsSlots();
      setSlots(next.slots);
      // 首次进入：优先选中第一个已安装槽位；都未安装则选第一个（仍可看路径）。
      if (!selectedRef.current) {
        const first = next.slots.find((s) => s.installed)?.key ?? next.slots[0]?.key ?? null;
        selectedRef.current = first;
        setSelected(first);
      }
    } catch (cause) {
      setSlotsError(api.asError(cause));
    }
  }, []);

  /** 切槽位：立即作废在途读取并清空旧槽内容，避免加载期间还能看到 / 编辑旧槽。 */
  const selectSlot = useCallback((slot: string) => {
    if (selectedRef.current === slot) return;
    selectedRef.current = slot;
    requestSeq.current += 1;
    diffSeq.current += 1;
    setSelected(slot);
    setRead(null);
    setReadError(null);
    setReadLoading(true);
    setDrafts({});
    setRowNotice(null);
    setNotice(null);
    setShowRaw(false);
    setBackups(null);
    setDiffResult(null);
  }, []);

  useEffect(() => {
    void loadSlots();
  }, [loadSlots]);

  const loadBackups = useCallback(async (slot: string) => {
    // ★ 切槽后旧调用（保存 / 恢复的收尾）不得再把 loading 置真：它的 finally 因
    //   槽位不符不会复位，会把新槽的备份面板永久停在骨架态（读取失败时尤其明显）。
    if (selectedRef.current !== slot) return;
    setBackupsLoading(true);
    try {
      const next = await api.listClientSettingsBackups(slot);
      if (selectedRef.current !== slot) return;
      setBackups(next);
    } catch {
      if (selectedRef.current !== slot) return;
      // 备份列表读失败不阻断主视图：置空即可（面板顶部已有错误位）。
      setBackups(null);
    } finally {
      if (selectedRef.current === slot) setBackupsLoading(false);
    }
  }, []);

  const loadRead = useCallback(
    async (slot: string) => {
      // ★ 切槽后旧调用不得再占用序号：否则会把新槽的在途读取作废，
      //   且 loading 因槽位不符无人复位（主面板骨架永久卡住）。
      if (selectedRef.current !== slot) return;
      const seq = ++requestSeq.current;
      setReadLoading(true);
      setReadError(null);
      setNotice(null);
      setShowRaw(false);
      try {
        const next = await api.readClientSettings(slot);
        if (seq !== requestSeq.current || selectedRef.current !== slot) return;
        setRead(next);
        // 新数据到达即丢弃旧草稿，避免把上一份文件的行内修改带过去。
        setDrafts({});
        setRowNotice(null);
      } catch (cause) {
        if (seq !== requestSeq.current || selectedRef.current !== slot) return;
        setRead(null);
        setReadError(api.asError(cause));
      } finally {
        if (seq === requestSeq.current && selectedRef.current === slot) setReadLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!selected) return;
    void loadRead(selected);
    void loadBackups(selected);
  }, [selected, loadRead, loadBackups]);

  const currentSlot = useMemo(
    () => slots?.find((slot) => slot.key === selected) ?? null,
    [slots, selected],
  );

  /** 顶层键 → 值（`values` 已被后端 BTreeMap 排序，按 `keyOrder` 还原原顺序）。 */
  const topLevel = useMemo(() => {
    const values = read?.values;
    if (!values || typeof values !== "object" || Array.isArray(values)) return [];
    const obj = values as Record<string, unknown>;
    const keys = read && read.keyOrder.length > 0 ? read.keyOrder : Object.keys(obj);
    return keys.map((key) => ({ key, value: obj[key] }));
  }, [read]);

  async function saveValue(key: string, draftText: string) {
    if (!selected || savingKey) return;
    // ★ 草稿属于发起保存时的槽位；切槽后旧草稿既不可见，也不得写进新槽。
    const slot = selected;
    if (selectedRef.current !== slot) return;
    const parsed = parseRawValue(draftText);
    if (!parsed.ok) {
      setRowNotice({
        key,
        type: "err",
        text: t("clientSettings.edit.invalidJson", { message: parsed.reason }),
      });
      return;
    }
    setSavingKey(key);
    setNotice(null);
    setRowNotice(null);
    try {
      const result = await api.patchClientSettings(slot, { [key]: parsed.value });
      // 写后核对：期间切了槽 ⇒ 本次结果不属于当前展示的槽位。
      if (selectedRef.current !== slot) return;
      let message: string;
      if (!result.changed) {
        message = t("clientSettings.edit.unchanged");
      } else {
        const backupText = result.backup
          ? t("clientSettings.edit.backup", { path: result.backup })
          : t("clientSettings.edit.noBackup");
        message = `${t("clientSettings.edit.done", { keys: result.keys.join(", ") })} · ${backupText}`;
      }
      await loadRead(slot);
      await loadBackups(slot);
      if (selectedRef.current !== slot) return;
      // 放在重载之后：`loadRead` 会清空行内提示。
      setRowNotice({ key, type: "ok", text: message });
    } catch (cause) {
      if (selectedRef.current !== slot) return;
      setRowNotice({
        key,
        type: "err",
        text: t("clientSettings.edit.failed", { message: api.asError(cause) }),
      });
    } finally {
      setSavingKey(null);
    }
  }

  async function onRestore(id: string) {
    if (!selected || restoringId) return;
    const slot = selected;
    if (selectedRef.current !== slot) return;
    setRestoringId(id);
    setNotice(null);
    try {
      await api.restoreClientSettingsBackup(slot, id);
      if (selectedRef.current !== slot) return;
      setNotice({ type: "ok", text: t("clientSettings.backups.done", { id }) });
      await loadRead(slot);
      await loadBackups(slot);
    } catch (cause) {
      if (selectedRef.current !== slot) return;
      setNotice({
        type: "err",
        text: t("clientSettings.backups.failed", { message: api.asError(cause) }),
      });
    } finally {
      setRestoringId(null);
    }
  }

  async function onDiff() {
    if (!diffA || !diffB || diffing) return;
    const seq = ++diffSeq.current;
    setDiffing(true);
    setNotice(null);
    try {
      const result = await api.diffClientSettings(diffA, diffB);
      // 期间切槽 / 换了比较目标 ⇒ 这份结果不属于当前目标，丢弃。
      if (seq !== diffSeq.current) return;
      setDiffResult(result);
    } catch (cause) {
      if (seq !== diffSeq.current) return;
      setDiffResult(null);
      setNotice({ type: "err", text: t("clientSettings.diff.failed", { message: api.asError(cause) }) });
    } finally {
      setDiffing(false);
    }
  }

  if (slotsError) {
    return <p className="text-sm text-destructive">{t("clientSettings.error", { message: slotsError })}</p>;
  }

  if (!slots) {
    return (
      <div className="space-y-2">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-14 w-full rounded-lg" />
        ))}
      </div>
    );
  }

  const installed = read?.installed ?? currentSlot?.installed ?? false;
  const running = read?.running ?? false;

  return (
    <div className="space-y-4">
      {/* webui 直连远程服务端：明确标注「操作的是服务端机器上的文件」。 */}
      {api.isWebui() && !api.isDemoMode() ? (
        <Alert variant="warning">
          <AlertDescription>{t("clientSettings.webuiNote")}</AlertDescription>
        </Alert>
      ) : null}

      {/* 槽位选择器 + 状态 */}
      <div className="flex flex-wrap items-center gap-3">
        <Select
          value={selected ?? undefined}
          onValueChange={selectSlot}
        >
          <SelectTrigger className="w-[240px]" aria-label={t("clientSettings.title")}>
            <SelectValue placeholder={t("clientSettings.loading")} />
          </SelectTrigger>
          <SelectContent>
            {(["workbuddy", "trae"] as const).map((product) => {
              const group = slots.filter((slot) => slot.product === product);
              if (group.length === 0) return null;
              return (
                <SelectGroup key={product}>
                  <SelectLabel>{t(`clientSettings.product.${product}` as TranslationKey)}</SelectLabel>
                  {group.map((slot) => (
                    <SelectItem key={slot.key} value={slot.key}>
                      {slotLabel(t, slot)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              );
            })}
          </SelectContent>
        </Select>

        {currentSlot ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={installed ? "success" : "secondary"}>
              {installed
                ? t("clientSettings.status.installed")
                : t("clientSettings.status.notInstalled")}
            </Badge>
            {installed ? (
              <Badge variant={running ? "warning" : "secondary"}>
                {running ? t("clientSettings.status.running") : t("clientSettings.status.stopped")}
              </Badge>
            ) : null}
          </div>
        ) : null}

        <div className="ml-auto flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              void loadSlots();
              if (selected) {
                void loadRead(selected);
                void loadBackups(selected);
              }
            }}
            disabled={readLoading}
          >
            {readLoading ? <Loader2 className="animate-spin" /> : <RefreshCw />}
            {t("clientSettings.reload")}
          </Button>
        </div>
      </div>

      {/* 路径 + 排版指纹 */}
      {currentSlot ? (
        <Card className="gap-0 overflow-hidden rounded-xl py-0 shadow-none">
          <SettingsFieldRow label={t("clientSettings.path")}>
            <span className="max-w-full truncate font-mono text-xs text-muted-foreground" title={currentSlot.path ?? ""}>
              {currentSlot.path ?? "—"}
            </span>
          </SettingsFieldRow>
          {installed ? (
            <SettingsFieldRow className="border-b-0" label={t("clientSettings.format")}>
              <span className="text-xs text-muted-foreground">
                {formatLabel(t, read?.fingerprint ?? null)}
              </span>
            </SettingsFieldRow>
          ) : null}
        </Card>
      ) : null}

      {/* 未安装：结构化空态，不伪造成功 */}
      {!installed ? (
        <EmptyState
          icon={FileJson2}
          title={t("clientSettings.notInstalled.title")}
          description={t("clientSettings.notInstalled.description")}
        />
      ) : readError ? (
        <p className="text-sm text-destructive">
          {t("clientSettings.error", { message: readError })}
        </p>
      ) : readLoading && !read ? (
        <Skeleton className="h-40 w-full rounded-xl" />
      ) : read ? (
        <>
          {/* 当前键值（顶层）：一律完整展开，就地编辑 */}
          <section className="min-w-0 space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-[13px] font-medium leading-5">{t("clientSettings.raw")}</h3>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t("clientSettings.keys", { n: topLevel.length })}
              </span>
            </div>
            <p className="px-1 text-xs leading-4 text-muted-foreground/75">
              {t("clientSettings.raw.hint")}
            </p>
            <Card className="gap-0 overflow-hidden rounded-xl py-0 shadow-none">
              {topLevel.length === 0 ? (
                <p className="px-4 py-3 text-xs text-muted-foreground">
                  {t("clientSettings.keys", { n: 0 })}
                </p>
              ) : (
                topLevel.map((entry, index) => {
                  const initialText = prettyRawValue(entry.value, JSON.stringify(entry.value));
                  const valueText = drafts[entry.key] ?? initialText;
                  const dirty = valueText !== initialText;
                  const parsed = dirty ? parseRawValue(valueText) : null;
                  const invalid = parsed !== null && !parsed.ok;
                  const rowSaving = savingKey === entry.key;
                  const result = rowNotice?.key === entry.key ? rowNotice : null;
                  return (
                    <SettingsFieldRow
                      key={entry.key}
                      stacked
                      className={cn(index === topLevel.length - 1 && "border-b-0")}
                      label={<span className="break-all font-mono text-xs">{entry.key}</span>}
                    >
                      <div className="w-full min-w-0 space-y-1.5">
                        <Textarea
                          value={valueText}
                          onChange={(event) => {
                            setDrafts((prev) => ({ ...prev, [entry.key]: event.target.value }));
                            setRowNotice((prev) => (prev?.key === entry.key ? null : prev));
                          }}
                          aria-label={entry.key}
                          aria-invalid={invalid || undefined}
                          className="min-h-9 resize-none rounded-lg border-border bg-muted/40 px-2.5 py-2 font-mono text-xs leading-5 shadow-none"
                          spellCheck={false}
                          autoComplete="off"
                          disabled={savingKey !== null}
                        />
                        {parsed && !parsed.ok ? (
                          <p className="text-xs leading-4 text-destructive">
                            {t("clientSettings.edit.invalidJson", { message: parsed.reason })}
                          </p>
                        ) : null}
                        {dirty || result ? (
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              {result ? (
                                <p
                                  className={cn(
                                    "break-words text-xs leading-4",
                                    result.type === "err" ? "text-destructive" : "text-success",
                                  )}
                                >
                                  {result.text}
                                </p>
                              ) : null}
                            </div>
                            {dirty ? (
                              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 px-2 text-xs text-muted-foreground"
                                  disabled={savingKey !== null}
                                  onClick={() => {
                                    setDrafts((prev) => {
                                      const next = { ...prev };
                                      delete next[entry.key];
                                      return next;
                                    });
                                    setRowNotice((prev) =>
                                      prev?.key === entry.key ? null : prev,
                                    );
                                  }}
                                >
                                  {t("clientSettings.raw.reset")}
                                </Button>
                                <DemoAction>
                                  <Button
                                    size="sm"
                                    className="h-7 px-2 text-xs"
                                    disabled={invalid || savingKey !== null}
                                    onClick={() => void saveValue(entry.key, valueText)}
                                  >
                                    {rowSaving ? (
                                      <Loader2 className="animate-spin" />
                                    ) : (
                                      <Save />
                                    )}
                                    {rowSaving
                                      ? t("clientSettings.edit.saving")
                                      : t("clientSettings.edit.save")}
                                  </Button>
                                </DemoAction>
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    </SettingsFieldRow>
                  );
                })
              )}
            </Card>
            <div className="px-1">
              <Button
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={() => setShowRaw((prev) => !prev)}
              >
                {showRaw ? t("clientSettings.raw.hide") : t("clientSettings.raw.show")}
              </Button>
            </div>
            {showRaw && read.text ? (
              <pre className="max-h-56 overflow-auto rounded-xl border border-border bg-muted/40 p-3 text-xs leading-5">
                {read.text}
              </pre>
            ) : null}
          </section>

          {/* 备份点 + 恢复 */}
          <section className="min-w-0 space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-[13px] font-medium leading-5">{t("clientSettings.backups.title")}</h3>
              {backups ? (
                <span className="text-xs text-muted-foreground tabular-nums">
                  {t("clientSettings.backups.count", { n: backups.backups.length })}
                </span>
              ) : null}
            </div>
            {backupsLoading && !backups ? (
              <Skeleton className="h-14 w-full rounded-lg" />
            ) : !backups || backups.backups.length === 0 ? (
              <p className="px-1 text-xs text-muted-foreground">{t("clientSettings.backups.empty")}</p>
            ) : (
              <Card className="gap-0 overflow-hidden rounded-xl py-0 shadow-none">
                {backups.backups.map((entry, index) => (
                  <SettingsFieldRow
                    key={entry.id}
                    className={cn(index === backups.backups.length - 1 && "border-b-0")}
                    operational
                    label={<span className="font-mono text-xs">{entry.id}</span>}
                    description={`${entry.size} B`}
                  >
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void onRestore(entry.id)}
                      disabled={restoringId !== null}
                    >
                      {restoringId === entry.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                      {restoringId === entry.id
                        ? t("clientSettings.backups.restoring")
                        : t("clientSettings.backups.restore")}
                    </Button>
                  </SettingsFieldRow>
                ))}
              </Card>
            )}
          </section>

          {/* 差异比对 */}
          <section className="min-w-0 space-y-2">
            <div className="px-1">
              <h3 className="text-[13px] font-medium leading-5">{t("clientSettings.diff.title")}</h3>
              <p className="mt-0.5 text-xs leading-4 text-muted-foreground/75">
                {t("clientSettings.diff.hint")}
              </p>
            </div>
            <Card className="min-w-0 gap-0 overflow-hidden rounded-xl p-4 shadow-none">
              <div className="flex flex-wrap items-end gap-3">
                <SlotPicker
                  label={t("clientSettings.diff.a")}
                  value={diffA}
                  slots={slots}
                  onChange={(value) => {
                    diffSeq.current += 1;
                    setDiffResult(null);
                    setDiffA(value);
                  }}
                />
                <SlotPicker
                  label={t("clientSettings.diff.b")}
                  value={diffB}
                  slots={slots}
                  onChange={(value) => {
                    diffSeq.current += 1;
                    setDiffResult(null);
                    setDiffB(value);
                  }}
                />
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void onDiff()}
                  disabled={diffing || !diffA || !diffB || diffA === diffB}
                >
                  {diffing ? <Loader2 className="animate-spin" /> : <HardDriveDownload />}
                  {diffing ? t("clientSettings.diff.running") : t("clientSettings.diff.run")}
                </Button>
              </div>
              {diffResult ? <DiffSummary result={diffResult} /> : null}
            </Card>
          </section>
        </>
      ) : null}

      {notice ? (
        <Alert variant={notice.type === "err" ? "destructive" : "default"}>
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}

interface SlotPickerProps {
  label: string;
  value: string | null;
  slots: ClientSettingsSlot[];
  onChange: (value: string) => void;
}

/** 比对用的槽位下拉（与顶部选择器同源，但各自独立）。 */
function SlotPicker({ label, value, slots, onChange }: SlotPickerProps) {
  const t = useT();
  return (
    <div className="min-w-0 space-y-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Select value={value ?? undefined} onValueChange={onChange}>
        <SelectTrigger className="w-[220px]" size="sm" aria-label={label}>
          <SelectValue placeholder={t("clientSettings.diff.a")} />
        </SelectTrigger>
        <SelectContent>
          {slots.map((slot) => (
            <SelectItem key={slot.key} value={slot.key}>
              {slotLabel(t, slot)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** 比对结果：三类分组 + 计数 + 跨产品归并出的代理语义组。 */
function DiffSummary({ result }: { result: ClientSettingsDiffResponse }) {
  const t = useT();
  const total = result.counts.onlyA + result.counts.onlyB + result.counts.different;
  const hasProxy = result.proxyGroups.length > 0;

  if (total === 0 && !hasProxy) {
    return <p className="mt-3 text-xs text-muted-foreground">{t("clientSettings.diff.empty")}</p>;
  }

  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {t("clientSettings.diff.onlyA")} {result.counts.onlyA}
        </span>
        <span className="font-medium text-foreground">
          {t("clientSettings.diff.onlyB")} {result.counts.onlyB}
        </span>
        <span className="font-medium text-foreground">
          {t("clientSettings.diff.different")} {result.counts.different}
        </span>
        <span>{t("clientSettings.diff.same", { n: result.counts.same })}</span>
      </div>

      {/* 跨产品：代理字段按语义映射表归并成一组（不落进三类）。 */}
      {result.proxyGroups.map((group) => (
        <ProxyGroupRows key={group.semantic} group={group} />
      ))}

      {result.onlyA.length > 0 ? (
        <DiffGroup title={t("clientSettings.diff.onlyA")} rows={result.onlyA.map((e) => `${e.path} = ${JSON.stringify(e.value)}`)} />
      ) : null}
      {result.onlyB.length > 0 ? (
        <DiffGroup title={t("clientSettings.diff.onlyB")} rows={result.onlyB.map((e) => `${e.path} = ${JSON.stringify(e.value)}`)} />
      ) : null}
      {result.different.length > 0 ? (
        <DiffGroup
          title={t("clientSettings.diff.different")}
          rows={result.different.map((e) => `${e.path}: ${JSON.stringify(e.a)} → ${JSON.stringify(e.b)}`)}
        />
      ) : null}
    </div>
  );
}

/** 一个代理语义组：两侧字段并列（A 侧在上、B 侧在下），并标注是否等价。 */
function ProxyGroupRows({ group }: { group: ClientSettingsProxyGroup }) {
  const t = useT();
  const label = (field: ClientSettingsProxyGroup["a"][number]) =>
    `${field.path} = ${field.present ? JSON.stringify(field.value) : t("clientSettings.diff.proxyAbsent")}`;
  const rows = [
    ...group.a.map((field) => `A · ${label(field)}`),
    ...group.b.map((field) => `B · ${label(field)}`),
  ];
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-foreground">
        {t("clientSettings.diff.proxy")}
        <span className="ml-2 font-normal text-muted-foreground">
          {group.same ? t("clientSettings.diff.proxySame") : t("clientSettings.diff.proxyDifferent")}
        </span>
      </p>
      <ul className="space-y-0.5 rounded-lg border border-border bg-muted/40 p-2">
        {rows.map((row) => (
          <li key={row} className="break-all font-mono text-xs text-muted-foreground">
            {row}
          </li>
        ))}
      </ul>
    </div>
  );
}

function DiffGroup({ title, rows }: { title: string; rows: string[] }) {
  return (
    <div className="space-y-1">
      <p className="text-xs font-medium text-foreground">{title}</p>
      <ul className="max-h-40 space-y-0.5 overflow-auto rounded-lg border border-border bg-muted/40 p-2">
        {rows.map((row) => (
          <li key={row} className="break-all font-mono text-xs text-muted-foreground">
            {row}
          </li>
        ))}
      </ul>
    </div>
  );
}