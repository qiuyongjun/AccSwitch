/**
 * 文案域：**Trae 产品线 · 组件**（英文）。
 *
 * ⚠️ 不写类型注解：键名合法性由 `src/locales/en.ts` 单点校验。域文件保持零依赖。
 * 键必须与 `traeComponents.zh.ts` **一一对应**（缺哪条就回落中文）。
 */
export const en = {
  // =====================================================================
  // trae-types.ts —— program / variant display names
  // =====================================================================
  // Brand names are identical in both locales; they still go through the word list
  // so that adding a program triggers a compile-time reminder to add the key.
  // ★★ Naming rule (user-confirmed, corrected 2026-10-13): the **CN build carries a
  // ` CN` suffix, the international build carries none**. All six names are verbatim
  // the client's own strings (`nameAlias` / `nameShort`, measured from `product.json`),
  // so none of them is invented:
  //   TraeWork CN / TraeWork · TraeCode CN / TraeCode · Trae CN / Trae
  // (The earlier "international gets an `AI` suffix" rule was wrong: it invented names
  // the client never uses, and `Trae AI` matched both international TraeCode and the
  // international merged client.)
  // Merged client (issue #20): the client is literally named `Trae CN` / `Trae`.
  // They are **separate variants** (`trae_merged` / `global_trae_merged`) — the ids
  // and snapshot dirs differ from `traeCode*`.
  "trae.program.trae": "Trae",
  "trae.program.traeCn": "Trae CN",
  "trae.program.traeGlobal": "Trae",

  // Trae-side **region names** (user-confirmed 2026-10-13: use the client's own
  // product name — `Trae CN` for the CN build, `Trae` for the international one).
  // Distinct from `shared.region.version.*`, which is the cross-platform region
  // *word* used in **composed** labels (`scope-chip.tsx` = product + region word)
  // and is also read by WorkBuddy — so it must not become a Trae product name.
  "trae.region.cn": "Trae CN",
  "trae.region.global": "Trae",

  // =====================================================================
  // trae-account-card.tsx —— Trae account card
  // =====================================================================
  // ---- JWT status ----
  // 2026-10-29: countdown wording (`hours.*`, `jwt.valid` / `warn` / `expired` / `validTip`)
  // removed to match WB / Qoder — status words come from `shared.stat.*`, expiry time
  // comes from the credential-expiry row.
  "trae.comp.card.jwt.unparsable": "Unparsable",

  // ---- Expiry ----
  "trae.comp.card.expiry.permanent": "No expiry",
  "trae.comp.card.expiry.short": "Due {date}",
  // 2026-10-12: the in-card "big number row + expiring packages list" was removed to match
  // the prototype card, so the related keys are gone.

  // ---- Body row labels ----
  "trae.comp.card.label.device": "Device",
  "trae.comp.card.label.jwtExpiry": "JWT expiry",
  "trae.comp.card.label.addedAt": "Added",
  "trae.comp.card.label.updatedAt": "Last updated",
  "trae.comp.card.label.group": "Group",

  // ---- Status chips ----
  "trae.comp.card.chip.checked": "Checked in",
  "trae.comp.card.chip.expired": "Credentials expired",
  "trae.comp.card.chip.needRelogin": "Needs re-login",
  // 2026-10-26: the six `chip.expiring*` keys were removed — the expiry is no longer a chip
  // but a text segment in the metrics row, rendered by the shared `nextExpiryLabel` /
  // `expiryTooltipLines` (identical wording to WorkBuddy).
  "trae.comp.card.chip.unchecked": "Not checked in today",
  "trae.comp.card.chip.cooling": "Cooling down",
  "trae.comp.card.chip.jwtAuto": "Auto-refresh JWT",
  "trae.comp.card.chip.jwtManual": "JWT refreshable",
  "trae.comp.card.cooldown.until": " · until {time}",
  "trae.comp.card.cooldown.fallback": "Cooling down ({type})",
  "trae.comp.card.chip.authRejected": "Credential rejected (self-healing)",
  "trae.comp.card.chip.snapshotStale": "Older snapshot",
  "trae.comp.card.snapshotStaleTip":
    "The client login snapshot (saved {time}) has older credentials than the account library. This does not mean the current client sign-in is invalid. Switching may require signing in again; check this account's sign-in state in the Trae client and save the login state first.",
  "trae.comp.card.chip.snapshotDivergent": "Different session",
  "trae.comp.card.snapshotDivergentTip":
    "The client login snapshot (saved {time}) and the account library belong to different sign-in sessions, so their order cannot be determined. Switching may require signing in again; check this account's sign-in state in the Trae client and save the login state first.",
  "trae.comp.card.chip.snapshotMissing": "No login snapshot",
  "trae.comp.card.snapshotMissingTip":
    "No login snapshot for this account yet. Click Switch to try rebuilding it locally from the account credentials (experimental). If rebuilding is unavailable, sign in to this account in the matching client, quit it completely, then return to this page — it is saved automatically and can then be switched to.",
  "trae.comp.card.chip.snapshotUnverifiable": "Sign-in state unknown",
  "trae.comp.card.snapshotUnverifiableTip":
    "The client sign-in state cannot be read (the client may be running or its files are locked). Quit the client and press Refresh to retry; you can still switch, but the client may ask you to sign in again.",
  // ---- Cooldown state → user action (single source, see src/lib/trae-cooldown.ts) ----
  "trae.comp.card.cooldown.hint.sessionDead":
    "The upstream invalidated this session (12153). Sign in again; the marker clears itself once the credential changes. You can also use \"Clear cooldown\" in the menu.",
  "trae.comp.card.cooldown.hint.authRejected":
    "The upstream rejected this access token but did not invalidate the session — usually expiry. The keep-alive refresh recovers it in about 60 seconds.",
  "trae.comp.card.cooldown.hint.planLimit": "Plan quota exhausted. Wait for the reset or use another account.",
  "trae.comp.card.cooldown.hint.transient":
    "Rate limited or upstream hiccup. Recovers when the cooldown expires; the first successful request clears it immediately.",
  "trae.comp.card.cooldown.age.justNow": "just now",
  "trae.comp.card.cooldown.age.minutes": "{minutes} min ago",
  "trae.comp.card.cooldown.age.hours": "{minutes} h ago",
  "trae.comp.card.cooldown.age.days": "{minutes} d ago",

  // ---- Program switch controls ----
  "trae.comp.card.currentOf": "Current account in {label}",
  "trae.comp.card.switch.tip": "Switch to this account in {label} (restarts {label})",
  "trae.comp.card.switch.missing": "{label} not detected",
  "trae.comp.card.switch.noDataDir": "{label} has no client data directory yet — start {label} once and sign in, then save the login state",
  "trae.comp.card.switch.aria": "Switch to {label}",
  "trae.comp.card.switch.ariaBusy": "Switching to {label}",
  "trae.comp.card.switch.busy": "Switching…",
  // 2026-10-10: the cross-region "switch region first" strings were deleted — the CN scope
  // no longer renders global program buttons at all (user request).

  // ---- Action menu ----
  "trae.comp.card.manage.aria": "Manage account {name}",
  "trae.comp.card.manage.title": "More account actions",
  "trae.comp.card.selectAria": "Select account {name}",
  "trae.comp.card.menu.save": "Save login state",
  "trae.comp.card.menu.refreshJwt": "Refresh JWT",
  "trae.comp.card.menu.refreshCredits": "Refresh credits",
  "trae.comp.card.menu.checkin": "Check in manually",
  "trae.comp.card.menu.thaw": "Clear cooldown",
  "trae.comp.card.menu.delete": "Delete account",

  // ---- Credits section ----
  "trae.comp.card.credits.remaining": "Credits left",
  "trae.comp.card.credits.notQueried": "No credits fetched yet",
  "trae.comp.card.credits.refresh": "Refresh credits",
  "trae.comp.card.section.info": "Account info",
  "trae.comp.card.package.fallback": "Credit package",
  // P4: "used / expiry" text for the drawer `DetailPack` (mirrors the WorkBuddy drawer).
  "trae.comp.card.package.used": "Used {n}",
  "trae.comp.card.package.expired": "Expired",

  // ---- Action explanations (used as menu-item titles) ----
  // P4: the footer "Save login state" / "Refresh JWT" buttons moved back into the menu;
  // their explanations live on as menu-item titles so the "why disabled" is not lost.
  "trae.comp.card.action.saveTip": "Save the client's current login state under this account (used to restore when switching); the client will be closed and reopened first",
  "trae.comp.card.action.saveNoLogin": "This account is not signed in on any Trae client — sign in on the client first, then save",
  "trae.comp.card.action.refreshJwtTip": "Exchange the refresh token for a new JWT",
  "trae.comp.card.action.refreshCreditsTip": "Re-query credits for this account only — no need to select all accounts and refresh in bulk",
  "trae.comp.card.footer.updatedAt": "Updated {time}",
  "trae.comp.card.footer.noUpdate": "No update time recorded",

  // ---- Card head + metrics row (prototype `.acct-top` / `.acct-metrics`) ----
  // Same names and meaning as the WorkBuddy card: both product areas render one card shape.
  "trae.comp.card.currentLogin": "Current login",
  "trae.comp.card.metric.credits": "Credits",
  "trae.comp.card.priority": "Priority",
  "trae.comp.card.priorityTip": "Recommended priority",
  "trae.comp.card.expiryOn": "Expires {date}",
  "trae.comp.card.expiryOnTip": "Credit expiry (package breakdown not fetched yet, so no amount)",

  // ---- Detail drawer sections (assembled by TraeAccountsPage) ----
  // 2026-10-27: the overview keeps one "Account" section only; keys for the removed
  // credits / credential sections went with them.
  "trae.comp.card.detail.section.account": "Account",

  // ---- Details (P4: carried by the shared drawer `account-detail-drawer.tsx`) ----
  // (2026-10-27: the menu's "View details" entry was removed; details open by clicking
  //  the card itself, so the key went with it.)
  // (2026-10-29: the drawer subtitle now comes from `shared.drawer.subtitleUid` — UID only —
  //  so `trae.comp.card.detail.subtitle` is gone.)
  "trae.comp.card.detail.jwtExpiry": "Credential expiry",
  "trae.comp.card.detail.jwtAutoRefresh": "Auto-refresh JWT",
  "trae.comp.card.detail.deviceId": "Device ID",
  "trae.comp.card.detail.cooldown": "Cooldown",
  "trae.comp.card.detail.none": "None",
  "trae.comp.card.detail.jwtAutoOn": "Due for renewal",
  "trae.comp.card.detail.jwtAutoOff": "Auto-renews before expiry",
  "trae.comp.card.detail.jwtAutoDisabled": "Off (manual refresh only)",
  "trae.comp.card.detail.noRefreshToken": "No refresh token",

  // =====================================================================
  // trae-oauth-login-dialog.tsx —— OAuth web login
  // =====================================================================
  "trae.comp.oauth.title": "OAuth web login · {variant}",
  "trae.comp.oauth.desc.lead": "Sign in to",
  "trae.comp.oauth.desc.mid": "in your browser and authorize. The app catches the callback automatically and adds the account to",
  "trae.comp.oauth.desc.tail": "'s account library — no token pasting needed.",
  "trae.comp.oauth.error.fallback": "Sign-in failed",
  "trae.comp.oauth.error.timeout": "Timed out waiting for authorization ({seconds}s). Confirm that you finished authorizing in the browser; if you did and it still timed out, the authorization page usually failed to send the callback back to the local listening port (see the port below). Close this dialog and try again; if it keeps timing out, make sure port 17388 on this machine is not taken by another program. You can also use “Import local accounts” instead.",
  "trae.comp.oauth.start": "Start {variant} web sign-in",
  "trae.comp.oauth.startBusy": "Starting sign-in for {variant}…",
  "trae.comp.oauth.waiting": "Waiting for authorization; please finish signing in in your browser…",
  "trae.comp.oauth.remaining": "{time} left",
  "trae.comp.oauth.callback": "Local callback listener: ",
  "trae.comp.oauth.result": "Account added: {name}",
  "trae.comp.oauth.close": "Close",
  "trae.comp.oauth.done": "Done",
  "trae.comp.oauth.retry": "Restart sign-in",
  "trae.comp.oauth.retryBusy": "Starting sign-in…",
  "trae.comp.oauth.launch": "Launch the {variant} client",
  "trae.comp.oauth.launchBusy": "Launching the {variant} client…",
  // ---- Remote / client-less deployment (issue #62): the authorize page probes 127.0.0.1:17388 ----
  "trae.comp.oauth.tunnel.title": "Remote deployment needs one extra step: the authorize page probes local port {port}",
  "trae.comp.oauth.tunnel.desc": "While stuck on \"authorizing\", the Trae authorize page probes 127.0.0.1:{port} to confirm the client is online. A server has no such port, and the browser you click in runs on your own machine — open a port forward there first, and keep the terminal open:",
  "trae.comp.oauth.tunnel.copy": "Copy command",
  "trae.comp.oauth.tunnel.copied": "Copied",
  "trae.comp.oauth.pasteCallback.title": "Callback never arrived? Paste the address bar here",
  "trae.comp.oauth.pasteCallback.hint": "After approving, the browser jumps to 127.0.0.1:{port}/authorize?… and fails to load — copy that whole URL here and the server finishes the exchange.",
  "trae.comp.oauth.pasteCallback.placeholder": "http://127.0.0.1:{port}/authorize?authCodeInfo=…",
  "trae.comp.oauth.pasteCallback.submit": "Submit callback",
  "trae.comp.oauth.pasteCallback.busy": "Exchanging…",
  "trae.comp.oauth.keyNote": "Also: Trae signs token exchange and refresh with the icube device private key stored in the client's storage.json. Without a client on this machine there is no such key — copy storage.json from the machine that has the client to the same path here, or use \"Import backup\" (backups carry no private key, so refresh will fail and the account only lasts until the access_token expires).",
  "trae.comp.oauth.launchOk": "The {variant} client has been launched. Wait for it to write its device credential (a first launch also shows a sign-in page — sign in there once), then click “Restart sign-in”.",

  // =====================================================================
  // trae-import-accounts-dialog.tsx —— Import accounts
  // =====================================================================
  "trae.comp.import.title": "Import accounts",
  "trae.comp.import.desc": "Choose a Trae account backup JSON, then select the accounts to import. A normal backup does not contain the client sign-in state, so you may need to sign in again after moving to another machine.",
  "trae.comp.import.uid": "UID · {uid}",
  "trae.comp.import.item": "Item {index}",
  "trae.comp.import.chooseFile": "Choose file",
  "trae.comp.import.parsing": "Parsing…",
  "trae.comp.import.summary": "{count} of {total} accounts selected",
  "trae.comp.import.selectAll": "Select all",
  "trae.comp.import.deselectAll": "Deselect all",
  "trae.comp.import.missingJwt": "Missing JWT",
  "trae.comp.import.cancel": "Cancel",
  "trae.comp.import.busy": "Importing…",
  "trae.comp.import.submit": "Import selected",

  // =====================================================================
  // Login-state carrier (trae-import-accounts-dialog / trae-export-accounts-dialog)
  //
  // Not the same as "export accounts": that only carries JWT + refresh_token and
  // still needs one sign-in on the target machine. The carrier carries the client
  // login state itself (including device identity), so it is switchable right away.
  // =====================================================================
  "trae.comp.carrier.detected": "Login-state carrier detected (account {uid})",
  "trae.comp.carrier.meta": "From {app} · exported {time}",
  "trae.comp.carrier.explain": "Importing stores this account's login state as a snapshot on this machine; you can then try clicking Switch. Cross-machine behaviour has not been verified yet.",
  "trae.comp.carrier.noSessionDb": "This carrier has no session database (state.vscdb). If another account was ever signed in here, the client may treat the state as inconsistent and sign out — consider re-exporting on the source machine.",
  "trae.comp.carrier.import": "Import login state",
  "trae.comp.carrier.importing": "Importing…",
  "trae.comp.carrier.done": "Imported — try clicking Switch to verify",
  "trae.comp.carrier.skipped": "A snapshot for this account already exists; left untouched (add-only)",
  "trae.comp.carrier.doneBtn": "Done",
  "trae.comp.carrier.createdAccount": "Added this account to the account library (credentials taken from the carrier)",
  "trae.comp.export.packLogin": "Also pack the login state (cross-machine behaviour not verified yet)",
  "trae.comp.export.packLoginHint": "Close the Trae client first; only the account that is currently signed in can be packed. Select exactly one account.",
  "trae.comp.export.carrierPacked": "Login state packed (device {device} · {files} files)",

  // =====================================================================
  // trae-client-login-guide-dialog.tsx — sign-in guide when no snapshot exists
  //
  // Only automates the steps after sign-in: open the client, poll the local
  // login state, then hand off to switch_account (close / save / restore).
  // The frontend never writes client files.
  // =====================================================================
  "trae.comp.loginGuide.title": "Sign in to this account in {client} first",
  "trae.comp.loginGuide.desc":
    "Account {name} is in the account library, but this machine has no client login state for it. Sign in to the account in {client}; once the complete state is detected, it will be saved and the switch will continue automatically.",
  "trae.comp.loginGuide.launch": "Open {client} and sign in",
  "trae.comp.loginGuide.launchBusy": "Starting {client}…",
  "trae.comp.loginGuide.waiting": "Waiting for {client} to sign in as {name}…",
  "trae.comp.loginGuide.waitHint":
    "You do not need to close the client manually; once sign-in is detected it will be closed and saved automatically. Save any unsaved work in the client first.",
  "trae.comp.loginGuide.checkNow": "I have signed in — check now",
  "trae.comp.loginGuide.ready": "Complete login state for {name} detected",
  "trae.comp.loginGuide.countdown": "Continuing automatically in {seconds}s",
  "trae.comp.loginGuide.cancelCountdown": "Cancel auto-continue",
  "trae.comp.loginGuide.continueNow": "Continue now",
  "trae.comp.loginGuide.warningBody":
    "Continuing will gracefully close {client}, save the current login state, then restore the target account's login state. Unsaved files may be lost; save them first.",
  "trae.comp.loginGuide.useCarrier": "Use a login-state carrier instead",
  "trae.comp.loginGuide.cancel": "Cancel",
  "trae.comp.loginGuide.error.unknownAccount":
    "This account is no longer in the account library (it may have been deleted). Refresh and try again.",
  "trae.comp.loginGuide.error.launchFailed": "Failed to start {client}: {error}",
  "trae.comp.loginGuide.error.readFailed": "Failed to read the client login state: {error}",
  "trae.comp.loginGuide.rebuild.hint":
    "Experimental: rebuild the login state locally from the credentials in your account library, without signing in through the client. Fully quit {client} first (including the tray icon) — the rebuild rotates the account's refresh token; the following switch closes the client, and whether it reopens is controlled by the \"Reopen\" checkbox below. It only works while the account has no snapshot yet.",
  "trae.comp.loginGuide.rebuild.action": "Rebuild login state locally (experimental)",
  "trae.comp.loginGuide.rebuild.confirm": "Rebuild and switch",
  "trae.comp.loginGuide.rebuild.busy": "Rebuilding login state…",
  "trae.comp.loginGuide.rebuild.continueAnyway": "Continue switching (without rebuilding)",
  "trae.comp.loginGuide.rebuild.failed":
    "Rebuild and switch did not complete: {error}. Retry the rebuild, or continue switching directly if the snapshot was created.",
  "trae.comp.loginGuide.rebuild.blocked":
    "Another operation is still running. Try again in a moment.",

  // =====================================================================
  // trae-export-accounts-dialog.tsx —— Export accounts
  // =====================================================================
  "trae.comp.export.title": "Export accounts",
  "trae.comp.export.desc": "Select the Trae accounts to export into a JSON file. A normal backup does not contain the client sign-in state, so you may need to sign in again after moving to another machine.",
  "trae.comp.export.uid": "UID · {uid}",
  "trae.comp.export.reveal.windows": "Show in File Explorer",
  "trae.comp.export.reveal.linux": "Show in file manager",
  "trae.comp.export.reveal.mac": "Show in Finder",
  "trae.comp.export.saveTitle": "Export Trae accounts",
  "trae.comp.export.warningTitle": "Security notice",
  "trae.comp.export.warningBody": "The exported file contains a Cloud-IDE-JWT, which is equivalent to a password. Do not upload it to cloud storage or send it to anyone.",
  "trae.comp.export.empty": "There are no accounts to export.",
  "trae.comp.export.summary": "{count} of {total} accounts selected",
  "trae.comp.export.selectAll": "Select all",
  "trae.comp.export.deselectAll": "Deselect all",
  "trae.comp.export.successTitle": "Export complete",
  "trae.comp.export.done": "Done",
  "trae.comp.export.cancel": "Cancel",
  "trae.comp.export.submit": "Export selected",
};
