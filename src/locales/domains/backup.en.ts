/**
 * 文案域：**全局备份与恢复**（英文）。
 *
 * ⚠️ 这里**不写类型注解**：键名合法性由组合入口 `src/locales/en.ts` 单点校验。
 *
 * ★ 红线（§7 #2）：`backup.credentials.notice` **不得**译成「backup complete」；
 * 必须如实说「凭据不含在内，导入后需重新登录」（Credentials are not included…）。
 */
export const en = {
  // ---- Export ----
  "backup.export.title": "Export backup",
  "backup.export.intro": "Export accounts, config and gateway by scope — all selected by default.",
  "backup.export.range.label": "Export range",
  "backup.export.range.all": "All scopes · accounts / config / gateway",
  "backup.export.range.custom": "{scopes} scopes · {parts} sections selected",
  "backup.export.range.none": "No sections selected",
  "backup.export.range.customize": "Customize",
  "backup.export.range.collapse": "Collapse",
  "backup.export.scopeAria": "Select all {scope}",
  "backup.export.partAria": "{part} of {scope}",
  "backup.export.part.accounts": "accounts",
  "backup.export.part.config": "config",
  "backup.export.part.gateway": "gateway",
  "backup.export.credsLabel": "Include sign-in credentials (tokens)",
  "backup.export.credsDesc": "Anyone with the file can sign in to your accounts",
  "backup.export.credsWarning":
    "The file will contain plaintext credentials. Keep it somewhere trusted and never send it over chat.",
  "backup.export.credsConfirmTitle": "Export a backup with credentials?",
  "backup.export.credsConfirmBody":
    "The file will contain plaintext tokens; anyone who has it can sign in to your accounts. Keep it somewhere trusted.",
  "backup.export.credsConfirmOk": "Export anyway",
  "backup.export.credsConfirmCancel": "Cancel",
  "backup.export.estimate":
    "About ~{size} KB · {accounts} accounts · {scopes} scopes · {parts} sections",
  "backup.export.button": "Export to file…",
  "backup.export.buttonCreds": "Export (with credentials)…",
  "backup.export.emptyHint": "Select at least one section to export",
  "backup.export.saved": "Exported to: {path}",
  "backup.export.error": "Export failed",

  // ---- ★ Credentials red line (§7 #2): never "backup complete" ----
  "backup.credentials.notice": "Credentials are not included; you'll need to sign in again after import",

  // ---- Import ----
  "backup.import.title": "Import backup",
  "backup.import.intro":
    "Pick a file to preview the added / overwritten / skipped counts before anything is written. A snapshot is taken automatically first.",
  "backup.import.choose": "Choose backup file…",
  "backup.import.reading": "Reading…",
  "backup.import.previewError": "Preview failed",
  "backup.import.error": "Import failed",
  "backup.import.preview.head": "Importing {kind}",
  "backup.import.preview.meta": "formatVersion {version} · {exportedAt} · {credentials}",
  "backup.import.preview.credentialsIncluded": "with credentials",
  "backup.import.preview.credentialsExcluded": "without credentials",
  "backup.import.preview.counts":
    "Added {added} · Overwritten {overwritten} · Skipped {skipped} · Conflicts {conflicts}",
  "backup.import.preview.rejected": "Section rejected (unknown scope)",
  "backup.import.preview.configs": "Config: {count} items will be overwritten ({items})",
  "backup.import.preview.relogin":
    "This file has no credentials ⇒ {count} accounts will need to sign in again after import.",
  "backup.import.preview.noScopes": "This file contains no scope sections.",
  "backup.import.conflict.label": "Conflict handling",
  "backup.import.conflict.desc": "What to do when an account (matched by uid) already exists",
  "backup.import.conflict.keepLocal": "Keep local",
  "backup.import.conflict.overwrite": "Overwrite",
  "backup.import.conflict.keepBoth": "Keep both",
  "backup.import.cancel": "Cancel",
  "backup.import.run": "Start import",
  "backup.import.result.title": "Import result",
  "backup.import.result.summary": "Added {added} · Overwritten {overwritten} · Skipped {skipped}",
  "backup.import.result.failed": "{count} sections failed to import",
  "backup.import.result.retry": "Retry failed items",
  "backup.import.result.retryDone": "Failed sections were retried",
  "backup.import.result.retryPartial": "{count} sections still failed to import",
  "backup.import.result.snapshot":
    "A snapshot of the pre-import state was taken; roll back from “Restore from auto backup”.",
  "backup.import.result.done": "Done",

  // ---- Auto backup ----
  "backup.auto.title": "Auto backup",
  "backup.auto.enableLabel": "Enable scheduled auto backup",
  "backup.auto.enableDesc":
    "Backs up once a day and keeps the latest 7. Turning it off stops new backups; existing ones are kept.",
  "backup.auto.listTitle": "Backup history",
  "backup.auto.empty": "No auto backups yet",
  "backup.auto.emptyBody":
    "Scheduled backup creates one a day, and a snapshot is taken before each import; they appear here once created.",
  "backup.auto.kind.auto": "Scheduled",
  "backup.auto.kind.preImport": "Pre-import",
  "backup.auto.kind.other": "Other",
  "backup.auto.restore": "Restore from this backup",
  "backup.auto.restoreTitle": "Restore from backup?",
  "backup.auto.restoreBody":
    "Restoring overwrites current data. A snapshot is taken before restoring, so you can roll back again.",
  "backup.auto.restoreOk": "Restore",
  "backup.auto.restoreCancel": "Cancel",
  "backup.auto.saved": "Auto backup setting saved",
  "backup.auto.saveFailed": "Save failed",
  "backup.auto.loadFailed": "Load failed",
  "backup.auto.restored": "Restored from backup",
  "backup.auto.restoreFailed": "Restore failed",
  "backup.auto.restoreResultTitle": "Restore result",
  "backup.auto.restorePartial": "{count} sections failed to restore",
  "backup.auto.restoreRetryDone": "Failed sections were retried",
  "backup.auto.restoreRetryPartial": "{count} sections still failed to restore",
  "backup.auto.restoreSnapshot":
    "A snapshot of the pre-restore state was taken; roll back from “Restore from auto backup”.",
  "backup.auto.refresh": "Refresh",

  // ---- Cloud sync (WebDAV, manual upload / download) ----
  "sync.title": "Cloud sync (WebDAV)",
  "sync.intro":
    "Syncs accounts and sign-in credentials across all six scopes only — no config or gateway data. The cloud file is encrypted with the sync password.",
  "sync.urlLabel": "WebDAV URL",
  "sync.urlDesc":
    "Full URL including the file name. A folder URL ending with / is also accepted: an AccSwitch subfolder is created automatically and accswitch-sync.enc is written into it.",
  "sync.urlPlaceholder": "https://dav.jianguoyun.com/dav/AccSwitch/accswitch-sync.enc",
  "sync.usernameLabel": "WebDAV account",
  "sync.usernamePlaceholder": "Nutstore sign-in email",
  "sync.passwordLabel": "WebDAV app password",
  "sync.passwordDesc":
    "Generated in Nutstore under Security → Add app. This is not your sign-in password.",
  // Masked placeholder when a password is already saved (2026-11-16 user feedback:
  // dots read better than a plain-text hint); the full "leave blank to keep"
  // semantics moved to the input's hover tooltip.
  "sync.passwordSavedMask": "●●●●●●●●",
  "sync.passwordSavedHint": "Saved; leave blank to keep",
  "sync.syncPasswordLabel": "Sync password",
  "sync.syncPasswordDesc":
    "Used to encrypt the cloud file. Both machines must use the same password; changing it requires uploading again.",
  "sync.syncPasswordSavedMask": "●●●●●●●●",
  "sync.syncPasswordSavedHint": "Saved; leave blank to keep",
  "sync.securityNote":
    "The WebDAV password and sync password are stored in the local config file; only encrypted account data is uploaded.",
  "sync.save": "Save config",
  "sync.saving": "Saving…",
  "sync.saved": "Sync config saved",
  "sync.saveFailed": "Save failed",
  "sync.loadFailed": "Failed to load sync config",
  "sync.upload": "Upload to cloud",
  "sync.uploading": "Uploading…",
  "sync.uploadSuccess": "Uploaded {count} accounts ({size} KB)",
  "sync.uploadSkipped": "{count} account records had no resolvable user ID and were skipped.",
  "sync.uploadFailed": "Upload failed",
  "sync.download": "Download from cloud",
  "sync.downloading": "Downloading…",
  "sync.downloadConfirmTitle": "Download and merge accounts?",
  "sync.downloadConfirmBody":
    "Cloud records with the same uid overwrite local ones; missing accounts are added. A snapshot is taken before writing and can be restored from “Restore from auto backup”.",
  "sync.downloadConfirmOk": "Download and merge",
  "sync.downloadConfirmCancel": "Cancel",
  "sync.downloadSuccess": "Accounts merged: added {added} · overwritten {overwritten} · skipped {skipped}",
  "sync.downloadPartial": "{count} scopes still failed",
  "sync.downloadFailed": "Download failed",
  "sync.lastUpload": "Last upload: {time}",
  "sync.lastDownload": "Last download: {time}",
  "sync.never": "Never",
  "sync.notConfigured": "Fill in and save the config before uploading or downloading",
  "sync.unsaved": "Config has unsaved changes; save it before uploading or downloading",
};
