/**
 * Trae 账号页的**页内独立组件**（从 4200 行单文件拆出，2026-12-07 结构优化批次）。
 *
 * 只搬迁、不改行为：空态卡与「添加账号」对话框的 props / 文案 / 交互与拆分前逐字一致。
 * 与面板共享的状态一律走 props（本文件不引入页面级 hook / store）。
 */
import { useState } from "react";
import { AlertTriangle, Download, Loader2, QrCode, RefreshCw, Rocket } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import * as api from "@/lib/api";
import { useT } from "@/lib/i18n";
import type { TraeAccountsOverview, TraeVariantId } from "@/lib/trae-types";
import { useRefreshAction } from "@/lib/use-refresh-action";

/**
 * 空态卡：与 WorkBuddy 的 `EmptyRegionCard` 同构（可能原因 + 期望产物 + 动作）。
 *
 * ## 文案必须说实话：旧版说「登录一次即可自动识别」，那是错的
 *
 * 这张卡原先写着「Cloud-IDE-JWT 存放在该目录下，登录一次 Trae 后即可自动识别」，
 * 并把「从本机导入」作为**主**按钮。但实测 Trae 1.107.1 已改为**加密存储**凭据
 * （`storage.json` / `state.vscdb` / `Local Storage\leveldb` 里都搜不到明文
 * `Cloud-IDE-JWT`），本机导入在这条产品线上**注定失败**。
 *
 * 于是用户看到的正是那句文案：明明已经登录，却怎么都识别不到——这不是探测 bug，
 * 是我们给了一条走不通的路还写了包票。现在把 OAuth 登录提为主入口，
 * 并把本机导入的真实适用范围讲清楚。
 */

export function EmptyTraeCard({
  installed,
  dataDir,
  dataDirExists,
  storageJsonExists,
  onRecheck,
  onImport,
  onOAuth,
  onLaunch,
  importing,
  launching,
}: {
  installed: boolean;
  /**
   * **当前区域**的客户端数据目录（后端 `platform::select_data_dir_for`）。
   *
   * 不能传 `get_trae_env` 那份 —— 它走 `detect_data_dir()`（**横跨全部产品线**
   * 的全局探测），在区域页里会显示**另一条产品线**的目录名
   * （实测：国际版页签显示 `TRAE SOLO CN`），且本机一个候选都不存在时它会
   * 回落到候选表首项，把一个**根本不存在**的路径说成「已探测」。
   */
  dataDir: string | null;
  dataDirExists: boolean;
  /**
   * 该目录里是否真的有 `storage.json`（issue #136）。
   *
   * **必须与 `dataDirExists` 分开判**：真机现场 `%APPDATA%\Trae CN` 目录在（客户端跑过），
   * 但 `User\globalStorage\storage.json` 从未生成 ⇒ 旧代码把这种「空壳目录」
   * 也写成「已探测的登录态目录」，用户因此以为「文件在、只是读不出」，
   * 反复重启客户端却永远好不了。
   */
  storageJsonExists: boolean;
  onRecheck: () => void | Promise<void>;
  onImport: () => void;
  onOAuth: () => void;
  onLaunch: () => void;
  importing: boolean;
  launching: boolean;
}) {
  const t = useT();
  /**
   * 「登录态文件真的在那儿」——空态文案的唯一判据。
   *
   * 两个条件缺一不可：目录在（客户端跑过）**且** `storage.json` 在（它写出过设备凭证）。
   * 只用前者的后果见 `storageJsonExists` 的文档（issue #136）。
   */
  const sessionPresent = dataDirExists && storageJsonExists;
  /** 「重新检测」的进行中态（最小展示 500ms，本地探测快于 500ms 时也能看见转圈）。 */
  const { busy, run } = useRefreshAction();
  return (
    <Card className="gap-0 py-0">
      <div className="flex items-start gap-3 px-5 py-5">
        <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium">{t("trae.page.accounts.emptyTitle")}</h2>

          <div className="mt-3 text-sm text-muted-foreground">
            <p className="font-medium text-foreground/80">{t("trae.page.accounts.emptyReasons")}</p>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              <li>{t("trae.page.accounts.emptyReasonNotInstalled")}</li>
              {installed && <li>{t("trae.page.accounts.emptyReasonNoSession")}</li>}
              <li>
                <span className="text-foreground/80">{t("trae.page.accounts.emptyReasonEncryptedLead")}</span>
                {t("trae.page.accounts.emptyReasonEncryptedMid")}
                <code className="mx-1 rounded bg-muted/60 px-1 py-0.5 font-mono text-[11px]">storage.json</code>
                {t("trae.page.accounts.emptyReasonEncryptedTail")}
              </li>
              <li>{t("trae.page.accounts.emptyReasonEmpty")}</li>
            </ul>
          </div>

          <div className="mt-4 rounded-lg border border-border bg-muted/30 px-3.5 py-3">
            <p className="text-sm text-foreground/80">
              <span className="font-medium">{t("trae.page.accounts.emptyRecommendLabel")}</span>
              {t("trae.page.accounts.emptyRecommendBody")}
            </p>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Button size="sm" onClick={onOAuth}>
              <QrCode />
              {t("trae.page.accounts.oauthLogin")}
            </Button>
            {/* 启动客户端是「客户端从没启动过 ⇒ 没有设备凭证」的唯一解。
                放在这里而不是只放在 OAuth 弹窗里：本空态的「尝试从本机导入」
                同样依赖客户端数据目录，两个入口的前置条件是一样的。 */}
            <Button size="sm" variant="outline" onClick={onLaunch} disabled={launching}>
              {launching ? <Loader2 className="animate-spin" /> : <Rocket />}
              {t("trae.page.accounts.emptyLaunchClient")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void run(() => onRecheck())}
            >
              {busy ? <Loader2 className="animate-spin" /> : <RefreshCw />}
              {t("trae.page.accounts.emptyRecheck")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={onImport}
              disabled={importing}
              title={t("trae.page.accounts.emptyImportHint")}
            >
              {importing ? <Loader2 className="animate-spin" /> : <Download />}
              {t("trae.page.accounts.emptyImportTry")}
            </Button>
          </div>

          <div className="mt-4">
            {/* 只有「目录在 **且** storage.json 在」才配写「已探测的登录态目录」——
                目录存在只说明客户端跑过，不代表它写出过设备凭证（issue #136）。
                拿一个没有 storage.json 的空壳目录当「探测结果」，用户会读成
                「文件在、只是读不出」，于是反复重启客户端，永远解决不了。 */}
            <p className="text-sm font-medium text-foreground/80">
              {sessionPresent ? t("trae.page.accounts.emptyDetectedDir") : t("trae.page.accounts.emptyExpectedDir")}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <code className="min-w-0 break-all rounded-md border border-border bg-muted/40 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                {dataDir ? `${dataDir}\\User\\globalStorage\\storage.json` : t("trae.page.accounts.emptyNoDataDir")}
              </code>
              {!dataDirExists && (
                <span className="text-xs text-warning">
                  {t("trae.page.accounts.dataDirMissing")}
                </span>
              )}
              {/* 目录在、文件不在：必须单独说一句，否则与上一行的「预期位置」自相矛盾
                  （用户看着一个真实存在的目录，被告诉「预期位置」）。 */}
              {dataDirExists && !storageJsonExists && (
                <span className="text-xs text-warning">
                  {t("trae.page.accounts.storageJsonMissing")}
                </span>
              )}
            </div>
            {sessionPresent && (
              <p className="mt-1.5 text-xs text-muted-foreground">
                {t("trae.page.accounts.emptyDirNote")}
              </p>
            )}
          </div>
        </div>
      </div>
    </Card>
  );
}

/** 添加账号对话框：粘贴 JWT + 可选分组。 */
export function AddAccountDialog({
  open,
  onOpenChange,
  groups,
  variant,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  groups: TraeAccountsOverview["groups"];
  /** 写进哪个产品线的账号库。 */
  variant: TraeVariantId;
  onAdded: () => void;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [jwt, setJwt] = useState("");
  const [groupId, setGroupId] = useState<string>("");
  const [saving, setSaving] = useState(false);

  async function submit() {
    if (!jwt.trim()) {
      toast.error(t("trae.page.accounts.needJwt"));
      return;
    }
    setSaving(true);
    try {
      await api.traeAddAccount(name.trim(), jwt.trim(), groupId || null, variant);
      toast.success(t("trae.page.accounts.accountAdded"));
      setName("");
      setJwt("");
      setGroupId("");
      onOpenChange(false);
      onAdded();
    } catch (e) {
      toast.error(t("trae.page.accounts.addFailed"), { description: api.asError(e) });
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("trae.page.accounts.addDialogTitle")}</DialogTitle>
          <DialogDescription>
            {t("trae.page.accounts.addDialogDesc")}
            <br />
            <span className="text-foreground/80">
              {t("trae.page.accounts.addDialogNote")}
            </span>
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="trae-jwt">JWT</Label>
            <Input
              id="trae-jwt"
              value={jwt}
              onChange={(event) => setJwt(event.target.value)}
              placeholder="Cloud-IDE-JWT eyJ…"
              autoComplete="off"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="trae-name">{t("trae.page.accounts.addDialogName")}</Label>
            <Input id="trae-name" value={name} onChange={(event) => setName(event.target.value)} placeholder={t("trae.page.accounts.addDialogNamePlaceholder")} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="trae-group">{t("trae.page.accounts.addDialogGroup")}</Label>
            <Select value={groupId} onValueChange={setGroupId}>
              <SelectTrigger id="trae-group" className="w-full">
                <SelectValue placeholder={t("trae.page.accounts.ungroupedPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {groups.map((group) => (
                  <SelectItem key={group.id} value={group.id}>
                    {group.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            {t("trae.page.accounts.cancel")}
          </Button>
          <Button onClick={() => void submit()} disabled={saving}>
            {saving && <Loader2 className="animate-spin" />}
            {t("trae.page.accounts.add")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
