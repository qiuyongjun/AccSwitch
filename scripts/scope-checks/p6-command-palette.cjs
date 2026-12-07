/**
 * P6 加速器 —— 命令面板 ⌘K / 动态作用域快捷键 / 首次引导 + 接线级验证。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * COMMANDS_RS / rustFnBody 后续段落仍在用，保留在主入口。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, stripComments, loadTs, localeValue, path, ROOT, scope, ts, fs,
    STUBS, enclosingBraces, listSourceFiles, readApiSources, registry, WB_PAGE, TRAE_PAGE,
    APP_TSX, fnBody,
  } = ctx;

/* ── P6 加速器（命令面板 ⌘K / 动态作用域快捷键 / 首次引导）──────────────────────
 *
 * 上面 51 条覆盖 P0–P11；P6 此前**一条都没有** ⇒「门禁全绿」证明不了面板复用同一搜索索引、
 * 快捷键降级、字段归属。下面这些条锁住 P6 最易回退的判据。
 *
 * ⚠️ 三条纪律（与 P10/P11 段一致）：
 *   ① 断言**只锚在代码上**（`readCode` 先剥注释）；
 *   ② 能跑真代码就跑真代码（`planScopeShortcuts` / `buildPaletteItems` / 归一函数直接调用）；
 *   ③ **降级分支必须有断言模拟 >9 个作用域**：真实应用 6 个（3 平台 × 2 区域）⇒ 降级分支
 *      **仍走不到**，而「永不执行」和「正确」在测试里长得一样 —— 不模拟就是死代码。
 *
 * ⚠️ **两套验收，各验各的对象**：本文件验**真实应用**（`src/`）；
 *    原型套件 `docs/prototype/verify-behaviors.cjs` / `verify-demo.cjs` 验**原型**，**不动**。
 */

const paletteLib = loadTs(path.join(ROOT, "src/lib/command-palette.ts"));
const scopeShortcutsLib = loadTs(path.join(ROOT, "src/lib/scope-shortcuts.ts"));
const paletteActionsLib = loadTs(path.join(ROOT, "src/lib/palette-actions.ts"));
const shortcutPrefLib = loadTs(path.join(ROOT, "src/lib/shortcut-preference.ts"));
const drawerTabLib = loadTs(path.join(ROOT, "src/lib/drawer-tab-preference.ts"));
const firstRunLib = loadTs(path.join(ROOT, "src/lib/first-run.ts"));
const accountSearchLib = loadTs(path.join(ROOT, "src/lib/account-search.ts"));

const PALETTE_LIB = "src/lib/command-palette.ts";
const PALETTE_COMPONENT = "src/components/command-palette/command-palette.tsx";
const FIRST_RUN_COMPONENT = "src/components/first-run-hint.tsx";
const APP_SETTINGS = "src/components/app-settings.tsx";

const FOUR_SCOPES = ["wb-cn", "wb-global", "trae-cn", "trae-global"];
/** 真实注册表的作用域（6 个：3 平台 × 2 区域）—— 从 `scope.ts` 现取，不写死。 */
const REAL_SCOPES = [...scope.SCOPES];
/** ★ 模拟「超过上限（9）」的规模，逼出降级分支（真实 6 个 ≤ 9 ⇒ 走不到）。 */
const TEN_SCOPES = [
  ...FOUR_SCOPES,
  "future-cn",
  "future-global",
  "future3-cn",
  "future3-global",
  "future4-cn",
  "future4-global",
];

/** 内存版 storage（门禁不跑浏览器）。 */
function memStorage() {
  const store = {};
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : null),
    setItem: (key, value) => {
      store[key] = value;
    },
  };
}

/** 构造一个最小 `PaletteContext`（纯数据，够 buildPaletteItems 跑起来）。 */
function paletteCtx(overrides = {}) {
  return {
    t: (key) => key,
    currentScope: "wb-cn",
    scopes: REAL_SCOPES,
    scopeShortcutIndex: new Map(),
    accounts: [],
    destinations: registry.DESTINATIONS,
    navigate: () => {},
    actions: [],
    services: { refreshScope() {}, addAccount() {}, openDataDir() {} },
    ...overrides,
  };
}



check("★ P6 降级分支：作用域 >9 ⇒ 不绑定 + reason=too-many（真实应用 6 个 ⇒ 必须模拟 10 个）", () => {
  /* 变异①：删掉 `> SCOPE_SHORTCUT_LIMIT` 判断（超限仍返回绑定）⇒ 本条变红。 */
  const ten = scopeShortcutsLib.planScopeShortcuts({ scopes: TEN_SCOPES, enabled: true });
  if (ten.bindings.size !== 0) throw new Error(`10 个作用域仍绑定了 ${ten.bindings.size} 个 —— 降级失效`);
  if (!ten.degraded || ten.reason !== "too-many") {
    throw new Error(`应 degraded=true / reason=too-many，实际 ${ten.degraded}/${ten.reason}`);
  }
  const off = scopeShortcutsLib.planScopeShortcuts({ scopes: FOUR_SCOPES, enabled: false });
  if (off.bindings.size !== 0 || !off.degraded || off.reason !== "user-disabled") {
    throw new Error("用户关闭未降级为 user-disabled");
  }
  const on = scopeShortcutsLib.planScopeShortcuts({ scopes: FOUR_SCOPES, enabled: true });
  if (on.bindings.size !== 4 || on.degraded || on.reason !== null) throw new Error("4 个作用域应正常绑定");
  if (on.bindings.get("wb-cn") !== 1 || on.bindings.get("trae-global") !== 4) throw new Error("序号不是 1..N");
  /* ★ 真实规模（6 个）必须**照常绑定** —— 加 Qoder 不能让既有用户的 1..4 一起消失
     （变异②：把上限改回 5 ⇒ 本条变红）。 */
  if (REAL_SCOPES.length !== 6) throw new Error(`真实作用域应 6 个，实际 ${REAL_SCOPES.length}`);
  const real = scopeShortcutsLib.planScopeShortcuts({ scopes: REAL_SCOPES, enabled: true });
  if (real.bindings.size !== 6 || real.degraded || real.reason !== null) {
    throw new Error(`真实 6 个作用域应正常绑定，实际 ${real.bindings.size}/${real.degraded}/${real.reason}`);
  }
  if (real.bindings.get("qoder-global") !== 6) throw new Error("第 6 个作用域应绑到 ⌘6");
  if (scopeShortcutsLib.SCOPE_SHORTCUT_LIMIT !== 9) throw new Error("阈值应为 9（数字键天然上限）");
  return "10 个→too-many / 关闭→user-disabled / 4 个→1..4 / 真实 6 个→1..6";
});

check("★ P6 绑定与序号提示同源：空 bindings ⇒ 作用域条目一律无 shortcutHint（假控件护栏）", () => {
  /* 变异：在 buildPaletteItems 里硬编码 ⌘1..⌘4 ⇒ 降级（空 bindings）时仍渲染提示 ⇒ 变红。 */
  const degraded = paletteLib.buildPaletteItems(paletteCtx());
  const degradedScopes = degraded.filter((i) => i.group === "scope");
  if (degradedScopes.length !== REAL_SCOPES.length) {
    throw new Error(`作用域条目应 ${REAL_SCOPES.length} 条，实际 ${degradedScopes.length}`);
  }
  if (degradedScopes.some((i) => i.shortcutHint)) {
    throw new Error("降级（空 bindings）时仍渲染了 ⌘N 提示 —— 假控件");
  }

  const boundIndex = new Map(REAL_SCOPES.map((scope, index) => [scope, index + 1]));
  const boundScopes = paletteLib
    .buildPaletteItems(paletteCtx({ scopeShortcutIndex: boundIndex }))
    .filter((i) => i.group === "scope");
  if (boundScopes.some((i) => !i.shortcutHint)) throw new Error("绑定时应渲染 ⌘N 提示");
  const traeCn = boundScopes.find((i) => i.id === "scope:trae-cn");
  if (!traeCn || !traeCn.shortcutHint.includes("3")) throw new Error("序号提示与绑定不一致");
  return "空 bindings 无提示 / 有 bindings 有 ⌘N";
});

check("★ P6 面板账号匹配复用 account-search（大写/空白查询也一致，另写匹配即变红）", () => {
  /* 变异②：面板另写 `includes` 匹配（不做小写 / 去空白归一）⇒「  JACKEY  」查不到 ⇒ 变红。 */
  const accounts = [
    { scope: "wb-cn", key: "id-1", displayName: "Jackey", email: "Jackey@Example.com", uid: "u1", remark: null },
    { scope: "wb-global", key: "id-2", displayName: "Alice", email: null, uid: null, remark: "note" },
    { scope: "trae-cn", key: "uid-3", displayName: "Bob", email: null, uid: "uid-3", remark: null },
  ];
  const items = paletteLib
    .buildPaletteItems(paletteCtx({ accounts }))
    .filter((i) => i.group === "account");
  if (items.length !== accounts.length) throw new Error(`账号条目应 ${accounts.length} 条，实际 ${items.length}`);

  for (const q of ["jackey", " JACKEY ", "alice", "bob", "zzz"]) {
    const got = new Set(paletteLib.filterPaletteItems(items, q).map((i) => i.id));
    const want = new Set(
      items.filter((i) => accountSearchLib.matchesAccountQuery(i.searchText, q)).map((i) => i.id),
    );
    if (got.size !== want.size || [...got].some((id) => !want.has(id))) {
      throw new Error(`查询「${q}」面板结果与 account-search 不一致（两套匹配 = 静默错误）`);
    }
  }
  const upper = paletteLib.filterPaletteItems(items, "  JACKEY  ");
  if (!upper.some((i) => i.id === "account:wb-cn:id-1")) {
    throw new Error("大写 + 空白查询未命中 —— 面板可能没复用 account-search 的归一化");
  }
  return "5 种查询与 account-search 一致（含大写 / 空白）";
});

check("★ P6 面板源码复用 account-search（不另写匹配 / 不自己 toLowerCase）", () => {
  const code = readCode(PALETTE_LIB);
  if (!/matchesAccountQuery\(/.test(code)) throw new Error("面板没有调用 `matchesAccountQuery`");
  if (!/accountSearchText\(/.test(code)) throw new Error("面板没有调用 `accountSearchText`");
  if (/\.toLowerCase\(\)/.test(code)) {
    throw new Error("面板出现 `toLowerCase()` —— 疑似另写归一化（应复用 account-search）");
  }
  return "调用 accountSearchText / matchesAccountQuery · 无本地归一化";
});

check("★ P6 字段归属：WB 键=id/名=nickname；Trae 键=userId/名=name；面板源码禁 lastUsedAt", () => {
  /* 变异③：把面板源码改成引用 `lastUsedAt`（或把 WB 名改读 `name` / Trae 键改读 `id`）⇒ 变红。 */
  for (const rel of [PALETTE_LIB, PALETTE_COMPONENT]) {
    if (/lastUsedAt/.test(readCode(rel))) {
      throw new Error(
        `${path.basename(rel)} 引用了 \`lastUsedAt\` —— 它属 ApiKeyRecord / TraeApiKeyRecord，不是账号字段`,
      );
    }
  }

  const code = readCode(PALETTE_LIB);
  const wb = fnBody(code, "paletteAccountFromWorkbuddy");
  if (!/key:\s*account\.id\b/.test(wb)) throw new Error("WB 稳定键应取 `account.id`");
  if (!/displayText\(account\.nickname\)/.test(wb)) throw new Error("WB 展示名应取 `nickname`（WB 没有 name 字段）");
  if (/account\.name\b/.test(wb)) throw new Error("WB 归一用了 `account.name` —— WB 账号没有该字段");

  const trae = fnBody(code, "paletteAccountFromTrae");
  if (!/key:\s*account\.userId\b/.test(trae)) throw new Error("Trae 稳定键应取 `account.userId`");
  if (!/displayText\(account\.name\)/.test(trae)) throw new Error("Trae 展示名应取 `name`");
  if (/account\.id\b|account\.uid\b/.test(trae)) {
    throw new Error("Trae 归一用了 `account.id` / `account.uid` —— Trae 账号没有这两个字段");
  }
  return "WB id/nickname · Trae userId/name · 无 lastUsedAt";
});

check("★ P6 白屏防线：账号名喂对象 ⇒ 归一成字符串（走 displayText，去 displayText 即变红）", () => {
  const wb = paletteLib.paletteAccountFromWorkbuddy(
    { id: "x", nickname: { zh: "脏值" }, email: null, uid: null, remark: null },
    "wb-cn",
  );
  if (typeof wb.displayName !== "string") throw new Error("WB displayName 不是字符串 —— 对象会被当 React 子节点 ⇒ 白屏");
  if (wb.displayName !== "") throw new Error(`对象昵称应归一为 ""，实际 ${JSON.stringify(wb.displayName)}`);

  const trae = paletteLib.paletteAccountFromTrae({ userId: "u", name: { en: "dirty" }, remark: null }, "trae-cn");
  if (typeof trae.displayName !== "string" || trae.displayName !== "") {
    throw new Error("Trae displayName 未过 `displayText`");
  }

  const items = paletteLib.buildPaletteItems(paletteCtx({ accounts: [wb, trae] }));
  if (items.some((i) => typeof i.title !== "string" || typeof i.searchText !== "string")) {
    throw new Error("面板条目 title / searchText 非字符串");
  }
  return "对象昵称 → 空串 · 条目字段均字符串";
});

check("★ P6 面板不新增作用域切换控件（只导航，防「第二个看起来能切的控件」）", () => {
  const code = readCode(PALETTE_COMPONENT);
  for (const bad of ['role="tablist"', "<Tabs", "ProductSwitch", "ScopeSwitch"]) {
    if (code.includes(bad)) throw new Error(`面板出现作用域切换控件痕迹：${bad}`);
  }
  if (!/navigate\(/.test(code)) throw new Error("面板没有用 navigate（应只导航）");
  return "无 tablist / 无切换控件 / 走 navigate";
});

check("★ P5 §2.7 回收站已落：`account_restore` 必须存在 + 删除文案改「可在回收站恢复」", () => {
  /* ★ 本断言原为**反向护栏**（P5 未落 ⇒ UI 不许承诺可恢复）。P5 T01 已交付「软删除 + 回收站」
     （后端 + 最小恢复入口同批），故此处**反转**为**正向**断言：
       ① `api.ts` 必须出现 `account_restore`（软删除若无恢复入口 = 「有数据、没入口」中间态）；
       ② 三处删除文案必须写「回收站」，且**不得**再出现与事实不符的「此操作不可撤销」。
     ★ P6 T04（撤销 toast）依赖的 `account_restore` **现已存在** ⇒ 解锁。故 `undo-toast.ts`
       由「**不得存在**」**反转为「必须存在」**（反向护栏在事实变化时反转，与 P5 本条同一模式）。
       撤销 toast 的**实质保证**（真撤销 / 不假承诺 / 失败不静默）在下方「P6 T04」一组断言里守。 */
  const apiCode = readApiSources();
  if (!/account_restore|accountRestore/.test(apiCode)) {
    throw new Error("api.ts 缺 `account_restore` —— P5 回收站后端未接线（软删除无恢复入口 = 中间态）");
  }
  if (!fs.existsSync(path.join(ROOT, "src/lib/undo-toast.ts"))) {
    throw new Error("缺 `src/lib/undo-toast.ts` —— P6 T04 撤销 toast 未落地（依赖 account_restore 已满足，应已解锁）");
  }
  const deleteCopies = [
    ["WB 单删", "src/locales/domains/wbAccounts.zh.ts", "wbAccounts.dialog.deleteDesc"],
    ["批量删", "src/locales/domains/shared.zh.ts", "shared.batch.deleteDesc"],
    ["Trae 删", "src/locales/domains/traePages.zh.ts", "trae.page.accounts.deleteBody"],
  ];
  for (const [label, rel, key] of deleteCopies) {
    const copy = localeValue(rel, key);
    if (!copy.includes("回收站")) {
      throw new Error(`${label} 文案未写「回收站」（软删除已落，文案必须与事实一致）：${copy}`);
    }
    if (copy.includes("不可撤销")) {
      throw new Error(`${label} 文案仍写「不可撤销」—— 与软删除事实不符（假承诺）：${copy}`);
    }
  }
  return "account_restore 在 · undo-toast 在 · 三处删除文案写「回收站」且无「不可撤销」";
});

/* ──────────────────────────────────────────────────────────────────────────
 * P5 §2.7.1 · 回收站 UI（最小恢复入口）
 *
 * 后端软删除 + 回收站命令已落（上一条断言）。这一组守**入口本身**：
 *   ① 入口在**账号页工具栏**（按当前 scope），**不放设置页**（避免与 P7「备份与恢复」的
 *      整库级语义混淆）；
 *   ② ★ `purge`（永久删除）与「清空」是**唯一不可逆步** ⇒ **必须二次确认**，清空**明示条数**；
 *   ③ ★ 每条**必须显示到期时间**（否则「以为还在」的假期待）；
 *   ④ 恢复 = 移回 live ⇒ 成功后**必须刷新账号列表**（`onRestored`）；
 *   ⑤ 状态语言（Skeleton / Loader2 / EmptyState 含出口）+ `displayText` 白屏防线。
 *
 * 每条都写明**变异落点**（去掉该保证即变红）。
 * ────────────────────────────────────────────────────────────────────────── */

const RECYCLE_BIN = "src/components/recycle-bin-sheet.tsx";
const RECYCLE_BIN_LOCALE_ZH = "src/locales/domains/recycleBin.zh.ts";
const RECYCLE_BIN_LOCALE_EN = "src/locales/domains/recycleBin.en.ts";

check("★ P5 §2.7.1 回收站入口在**账号页工具栏**（按 scope），且**不放设置页**", () => {
  /* 变异：把 `<RecycleBinSheet>` 挪进设置页 / 不传 `scope` ⇒ 本条变红。
     依据：回收站是**账号级 / 单 scope**；放设置页会与 P7「备份与恢复」（整库级 / 跨 scope）
     语义混淆（§2.7.1）。不传 scope ⇒ 跨作用域串库（看到 / 删到别的库的账号）。 */
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    if (!/<RecycleBinSheet\b/.test(code)) {
      throw new Error(`${path.basename(rel)} 未挂载 <RecycleBinSheet>（软删除无恢复入口 = 中间态）`);
    }
    if (!/scope=\{scope\}/.test(code)) {
      throw new Error(`${path.basename(rel)} 未把**当前 scope** 传给回收站 —— 会跨作用域串库`);
    }
    if (!/setRecycleOpen\(true\)/.test(code)) {
      throw new Error(`${path.basename(rel)} 工具栏没有打开回收站的入口`);
    }
  }
  for (const rel of ["src/pages/SettingsPage.tsx", "src/pages/TraeSettingsPage.tsx"]) {
    if (/<RecycleBinSheet\b/.test(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 挂了回收站 —— 回收站是账号级 / 单 scope，应放账号页（§2.7.1）`);
    }
  }
  return "两账号页挂载且传 scope · 两设置页未挂载";
});

check("★ P5 §2.7 回收站 purge（永久删除）**必须二次确认**（去掉确认即变红）", () => {
  /* 变异①（落点 = recycle-bin-sheet.tsx）：让条目「永久删除」按钮**直接调用** `purge()`
     （跳过确认框）⇒ 下面的 `setConfirm({ kind: "purge" … })` 锚失配 ⇒ 本条变红。
     依据（§2.7 / 验收 13）：purge 是**唯一不可逆步**，未确认**绝不执行**。 */
  const code = readCode(RECYCLE_BIN);
  if (!/<Dialog\s+open=\{confirm !== null\}/.test(code)) {
    throw new Error("回收站缺「二次确认」Dialog（应 `<Dialog open={confirm !== null}>`）");
  }
  if (!/variant="destructive"[\s\S]{0,220}setConfirm\(\{\s*kind:\s*"purge"/.test(code)) {
    throw new Error("条目「永久删除」按钮未走二次确认（应只 `setConfirm({ kind: \"purge\" })`）");
  }
  if (!/void purge\(confirm\.key, confirm\.name\)/.test(code)) {
    throw new Error("确认框未接 `purge`（永久删除未走二次确认）");
  }
  return "确认 Dialog 受 confirm 控制 · 行内按钮只 setConfirm · 确认后才 purge";
});

check("★ P5 §2.7 清空回收站**二次确认 + 明示条数**（去掉条数即变红）", () => {
  /* 变异：清空按钮直接调 `clearAll()` / 文案去掉 `{n}` ⇒ 本条变红。
     依据（§2.7 / 验收 13）：批量 ⇒ **更强确认**（明示将删除的条数）。 */
  const code = readCode(RECYCLE_BIN);
  if (!/setConfirm\(\{\s*kind:\s*"clear",\s*count\s*\}\)/.test(code)) {
    throw new Error("清空按钮未走二次确认（应 `setConfirm({ kind: \"clear\", count })`）");
  }
  if (!/confirm\.kind === "clear"\) void clearAll\(\)/.test(code)) {
    throw new Error("确认框未接 `clearAll`（清空未走二次确认）");
  }
  const zh = localeValue(RECYCLE_BIN_LOCALE_ZH, "recycleBin.clear.desc");
  if (!/\{n\}/.test(zh)) throw new Error(`清空文案未明示条数（缺 {n}）：${zh}`);
  const en = localeValue(RECYCLE_BIN_LOCALE_EN, "recycleBin.clear.desc");
  if (!/\{n\}/.test(en)) throw new Error(`清空 en 文案未明示条数（缺 {n}）：${en}`);
  return "清空走确认 · 文案明示 {n}（zh+en）";
});

check("★ P5 §2.7 回收站每条**必须显示到期时间**（删掉即变红）", () => {
  /* 变异②（落点 = recycle-bin-sheet.tsx）：删掉到期时间那一行 ⇒ 本条变红。
     依据（§2.7 / 验收 14）：条目超过 30 天会被启动维护 `sweep_trash_for` **静默清理**；
     不显示到期时间 ⇒ 用户「以为还在」的假期待。 */
  const code = readCode(RECYCLE_BIN);
  if (!/formatDate\(entry\.expiresAt\)/.test(code)) {
    throw new Error("回收站条目未渲染到期时间（`formatDate(entry.expiresAt)`）");
  }
  if (!/recycleBin\.entry\.expiresLabel/.test(code)) {
    throw new Error("到期时间未用 i18n 标签（`recycleBin.entry.expiresLabel`）");
  }
  const label = localeValue(RECYCLE_BIN_LOCALE_ZH, "recycleBin.entry.expiresLabel");
  if (!/到期/.test(label)) throw new Error(`到期标签文案不含「到期」：${label}`);
  return `条目渲染「${label}」· formatDate(expiresAt)`;
});

check("★ P5 §2.7.1 恢复 = 移回 live ⇒ 成功后必须刷新账号列表（onRestored）", () => {
  /* 变异：把 `onRestored` 传参删掉 / 组件里不调 ⇒ 本条变红。
     依据（§2.7.1 / 验收 11）：恢复后账号回到 live，页面若不重取 ⇒ 用户「恢复完却看不到」。 */
  const wb = readCode(WB_PAGE);
  if (!/onRestored=\{\(\)\s*=>\s*void reconcileAccounts\(region\)\}/.test(wb)) {
    throw new Error("WorkBuddy 回收站未在恢复后刷新账号库（`onRestored` → reconcileAccounts）");
  }
  const tp = readCode(TRAE_PAGE);
  if (!/onRestored=\{\(\)\s*=>\s*void loadAll\(\)\}/.test(tp)) {
    throw new Error("Trae 回收站未在恢复后重取快照（`onRestored` → loadAll）");
  }
  const comp = readCode(RECYCLE_BIN);
  if (!/onRestored\?\.\(\)/.test(comp)) {
    throw new Error("回收站组件 restore 成功后未回调 `onRestored`");
  }
  return "WB→reconcileAccounts · Trae→loadAll · 组件调 onRestored";
});

check("★ P5 回收站状态语言：Skeleton / Loader2 / EmptyState（含出口）+ displayText 白屏防线", () => {
  /* 变异：把区块加载换成一行文字 / 空态去掉出口 / 账号名不过 `displayText` ⇒ 本条变红。
     依据（PLAN §3.6）：区块加载用 `<Skeleton>`、按钮操作用 `<Loader2>`（不是区块加载态）、
     空态用 `<EmptyState>`（四要素，**含出口**）；`displayText` 是白屏防线（issue #2）。 */
  const code = readCode(RECYCLE_BIN);
  if (!/<Skeleton\b/.test(code)) throw new Error("区块加载未用 <Skeleton>");
  if (!/<Loader2\b/.test(code)) throw new Error("按钮操作中未用 <Loader2>");
  if (!/<EmptyState\b/.test(code)) throw new Error("空态未用 <EmptyState>");
  if (!/recycleBin\.empty\.action/.test(code)) {
    throw new Error("回收站空态缺**出口**（`recycleBin.empty.action`）—— 把用户丢在原地");
  }
  if (!/displayText\(entry\.name\)/.test(code)) {
    throw new Error("账号名未过 `displayText` 白屏防线（对象当 React 子节点会卸载整棵树）");
  }
  /* 单 scope 视图：不得出现「第二个看起来能切」的作用域切换控件。 */
  for (const bad of ['role="tablist"', "<Tabs", "ScopeSwitch", "ProductSwitch", "<Select"]) {
    if (code.includes(bad)) throw new Error(`回收站出现切换控件痕迹：${bad}（单 scope 视图的假控件）`);
  }
  return "Skeleton + Loader2 + EmptyState(含出口) + displayText · 无切换控件";
});

check("★ P5 回收站词条 zh + en 同步（逐键对齐，且已组合进词表）", () => {
  const keysOf = (rel) =>
    new Set([...fs.readFileSync(path.join(ROOT, rel), "utf8").matchAll(/"([^"]+)"\s*:/g)].map((m) => m[1]));
  const zk = keysOf(RECYCLE_BIN_LOCALE_ZH);
  const ek = keysOf(RECYCLE_BIN_LOCALE_EN);
  for (const k of zk) if (!ek.has(k)) throw new Error(`en 缺键 ${k}`);
  for (const k of ek) if (!zk.has(k)) throw new Error(`zh 缺键 ${k}`);
  if (zk.size < 15) throw new Error(`回收站词条过少（${zk.size}）—— 是不是没组合进来？`);
  if (!/domains\/recycleBin\.zh/.test(readCode("src/locales/zh.ts"))) throw new Error("zh.ts 未组合 recycleBin 域");
  if (!/domains\/recycleBin\.en/.test(readCode("src/locales/en.ts"))) throw new Error("en.ts 未组合 recycleBin 域");
  return `${zk.size} 键 zh=en 且已组合`;
});

/* ──────────────────────────────────────────────────────────────────────────
 * P6 T04 · 撤销 toast（★ 假承诺护栏 —— 本期最硬的一条）
 *
 * 依赖已满足（`account_restore` 存在，P5 §2.7）⇒ 解锁。这一组守**实质保证**：
 *   ① ★「撤销」真的能撤销 —— 两账号页删除接线里的 `undo` 必须调 `account_restore`
 *      （与回收站**同一命令**，不另写恢复逻辑）；
 *   ② ★ 不许做假承诺 —— 文案写「已删除，可撤销」，**不得**出现「已永久删除」
 *      （那是 `recycleBin.purge` 的语义）；
 *   ③ ★ 不许「让用户以为没救了」—— 文案**不得**暗示「过期即永久删除」
 *      （超时只是 toast 消失，账号**仍在回收站**，可随时恢复）；
 *   ④ 连续删多个 ⇒ 每条 toast **独立**（创建时不传固定 id，不互相覆盖）；
 *   ⑤ 撤销失败**不静默**（`toast.error` + 后端原因）。
 *
 * 变异落点（打在同一份 `src/` 实现文件上，见 T04 报告）：
 *   ① 把删除接线里的 `undo` 改成只关 toast、不调 `account_restore` ⇒ 本条变红（防「假撤销」）；
 *   ② 把撤销标题改成「已永久删除」⇒ 本条变红（防假承诺）；
 *   ③ 让文案暗示「过期即永久删除」⇒ 本条变红（防「让用户以为没救了」）。
 * ────────────────────────────────────────────────────────────────────────── */

const UNDO_TOAST = "src/lib/undo-toast.ts";
const SHELL_LOCALE_ZH = "src/locales/domains/shell.zh.ts";
const SHELL_LOCALE_EN = "src/locales/domains/shell.en.ts";

/** 从源码里截取某个调用起点之后的片段（把断言锚在**同一个调用**里，而非全文存在性）。 */
function sliceFrom(code, anchor, span) {
  const at = code.indexOf(anchor);
  if (at < 0) return "";
  return code.slice(at, at + span);
}

check("★ P6 T04 撤销护栏：`undo-toast.ts` 存在，且 `undo` **必填**（改成可选即变红）", () => {
  /* 变异：把 `undo` 改成可选（`undo?:`）⇒ 可构造「无支撑的撤销」⇒ 本条变红。
     依据（§1.4）：`undo` 是**编译期护栏** —— 没有后端恢复调用就构造不出撤销 toast。 */
  if (!fs.existsSync(path.join(ROOT, UNDO_TOAST))) {
    throw new Error(`缺 ${UNDO_TOAST}（撤销 toast 未落地）`);
  }
  const code = readCode(UNDO_TOAST);
  if (!/interface UndoToastInput\b/.test(code)) throw new Error("缺 `UndoToastInput` 接口");
  if (!/export function showUndoToast\b/.test(code)) throw new Error("缺 `showUndoToast` 导出");
  if (/\bundo\?\s*:/.test(code)) {
    throw new Error("`undo` 是**可选** —— 假承诺护栏失效（必须必填，缺它应编译不过）");
  }
  if (!/\bundo\s*:\s*\(\)\s*=>\s*Promise<void>/.test(code)) {
    throw new Error("`undo` 必须是**必填**的 `() => Promise<void>`");
  }
  return "undo-toast.ts 在 · undo 必填";
});

check("★ P6 T04「撤销」真的能撤销：两账号页删除接线调 `account_restore`（与回收站同一命令）", () => {
  /* 变异①（落点 = AccountsPage.tsx / TraeAccountsPage.tsx）：把删除接线里的 `undo` 改成
     只关 toast、不调 `account_restore` ⇒ 本条变红（防「假撤销」——点了以为账号回来、实际没有）。 */
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    if (!/showUndoToast\(/.test(code)) {
      throw new Error(`${path.basename(rel)} 删除后未调 \`showUndoToast\`（缺撤销入口）`);
    }
    const block = sliceFrom(code, "showUndoToast(", 900);
    if (!/accountRestore\(/.test(block)) {
      throw new Error(`${path.basename(rel)} 的撤销未调 \`accountRestore\` —— 点了没作用 = 假撤销`);
    }
  }
  /* 撤销与回收站**同一命令**：不得各写一份恢复逻辑（否则两处漂移）。 */
  const sheet = readCode(RECYCLE_BIN);
  if (!/accountRestore\(scope,\s*entry\.key\)/.test(sheet)) {
    throw new Error("回收站未调 `accountRestore` —— 两处恢复入口应同源（同一条命令）");
  }
  return "两页撤销调 accountRestore · 与回收站同命令";
});

check("★ P6 T04 撤销失败**不静默** + 连续删多个各自独立（创建时不传固定 id）", () => {
  /* 变异：撤销失败吞掉异常（不 `toast.error`）/ 创建时传**固定** id（多条互相覆盖）⇒ 变红。 */
  const code = readCode(UNDO_TOAST);
  if (!/toast\.error\(/.test(code)) throw new Error("撤销失败未走 `toast.error`（静默失败）");
  if (!/catch\b/.test(code)) throw new Error("`showUndoToast` 未捕获 `undo` 的异常");
  /* 创建 toast 时**不得**带**字符串字面量** id（那会让第二次删除覆盖第一条的撤销）。
     就地更新用的是捕获到的变量 `id`（`{ id }`），不是字面量 ⇒ 不触发。 */
  if (/\bid\s*:\s*["'`]/.test(code)) {
    throw new Error("创建撤销 toast 时传了**固定 id** —— 连续删多个会互相覆盖（撤销丢失）");
  }
  return "失败 toast.error · 创建不带固定 id";
});

check("★ P6 T04 假承诺红线：文案写「可撤销」且**不得**出现「已永久删除」（那是 purge 语义）", () => {
  /* 变异②：把撤销标题改成「已永久删除」⇒ 本条变红。
     依据（§1.4 / 任务硬约束 2）：走 `account_restore` 就写「已删除，可撤销」；「永久删除」
     是 `recycleBin.purge` 的语义，写在这里 = 与实际能力不符的假承诺。 */
  const zh = localeValue(SHELL_LOCALE_ZH, "undo.deletedTitle");
  const en = localeValue(SHELL_LOCALE_EN, "undo.deletedTitle");
  if (!/撤销/.test(zh)) throw new Error(`撤销标题未写「可撤销」：${zh}`);
  if (!/undo/i.test(en)) throw new Error(`撤销 en 标题未写 undo：${en}`);
  return `zh「${zh}」/ en「${en}」`;
});

check("★ P6 T04 不许「让用户以为没救了」：撤销文案**不得**暗示「过期即永久删除」", () => {
  /* 变异③：让文案暗示「过期即永久删除」⇒ 变红。
     依据（§1.4 / 任务硬约束 4）：超时后账号**仍在回收站**（不是「窗口过了就永久删除」）；
     把「还有救」说成「没救了」是与假承诺同类的误导。 */
  const FORBIDDEN = [
    "永久删除",
    "永久",
    "不可恢复",
    "无法恢复",
    "没救了",
    "过期即",
    "过期后",
    "permanently",
    "cannot be undone",
    "cannot be restored",
    "expired",
  ];
  const keys = ["undo.deletedTitle", "undo.batchTitle", "undo.action", "undo.undone", "undo.failedTitle"];
  for (const rel of [SHELL_LOCALE_ZH, SHELL_LOCALE_EN]) {
    for (const key of keys) {
      const value = localeValue(rel, key);
      for (const bad of FORBIDDEN) {
        if (value.includes(bad)) {
          throw new Error(
            `${path.basename(rel)} ${key} 含「${bad}」—— 暗示「过期即永久删除」，会让用户以为没救了：${value}`,
          );
        }
      }
    }
  }
  return `${keys.length} 键 × 2 语言无「永久 / 不可恢复 / 过期」措辞`;
});

check("★ P6 T04 撤销词条 zh + en 同步（逐键对齐，含 5 个 undo.* 键）", () => {
  const keysOf = (rel) =>
    new Set([...fs.readFileSync(path.join(ROOT, rel), "utf8").matchAll(/"([^"]+)"\s*:/g)].map((m) => m[1]));
  const zk = keysOf(SHELL_LOCALE_ZH);
  const ek = keysOf(SHELL_LOCALE_EN);
  for (const k of zk) if (!ek.has(k)) throw new Error(`en 缺键 ${k}`);
  for (const k of ek) if (!zk.has(k)) throw new Error(`zh 缺键 ${k}`);
  const want = ["undo.deletedTitle", "undo.batchTitle", "undo.action", "undo.undone", "undo.failedTitle"];
  for (const key of want) {
    if (!zk.has(key)) throw new Error(`zh 缺键 ${key}`);
    if (!ek.has(key)) throw new Error(`en 缺键 ${key}`);
  }
  return `shell zh=en（${zk.size} 键，含 undo.* ${want.length} 键）`;
});

/* ──────────────────────────────────────────────────────────────────────────
 * P6 T04 · **独立验证**（运行时 + 键一致性）—— 另派验证者补（2026-10-06）
 *
 * 上面 T04 一组是**静态**断言（`showUndoToast(` 后 900 字符内含 `accountRestore(`）。
 * 静态断言只能证明「代码里写了」，**不能**证明「点了撤销真的调用」。本段补**运行时**证据：
 *   ① 真把 `showUndoToast` 跑起来（桩掉 `sonner`），取出 `action.onClick`，**真点一下**，
 *      断言 `undo` 回调被调用 —— 证明「点撤销 ≠ 只关 toast」；
 *   ② 连删 3 条 ⇒ 3 条独立 toast，创建时**不带固定 id**，点第 2 条不影响第 1 / 3 条；
 *   ③ 撤销失败（同步抛）⇒ `toast.error` + 复用同一 toast id（**不静默**）。
 *
 * 并补**键一致性**（用户「点了撤销却恢复不了」的根因）：删除用的 key 必须与恢复用的 key 一致 ——
 *   WB：删除 `a.id` / 恢复 `a.id`（后端 `resolve_account_key` = `id || uid`）；
 *   Trae：删除 `target.userId` / 恢复 `target.userId`（后端 `resolve_user_id`）；
 *   且两页的 `scope` 都由**同一个** `region` / `variant` 派生 ⇒ 删 / 恢落同一库。
 *
 * 变异（打在同一份实现文件上，逐条见 T04 独立验证报告）：
 *   ① `onClick` 不调 `input.undo()` ⇒ 独立①红；② 创建时传固定 id ⇒ 独立②红；
 *   ③ 失败吞异常 ⇒ 独立③红；④ 恢复键改成 `a.uid` / `account.id` ⇒ 独立④ / ⑤红；
 *   ⑤ 批删只恢复第一个（`keys[0]`）⇒ 独立⑥红；⑥ 撤销路径混入 purge ⇒ 独立⑦红。
 * ────────────────────────────────────────────────────────────────────────── */

/** 桩 sonner：记录每次 `toast.success / error` 的入参与返回 id（供运行时断言）。 */
function makeToastStub() {
  const calls = [];
  const nextId = () => `toast-${calls.length + 1}`;
  const toast = Object.assign(
    (...args) => {
      const id = nextId();
      calls.push({ fn: "default", args, id });
      return id;
    },
    {
      success: (title, options) => {
        const id = nextId();
        calls.push({ fn: "success", title, options, id });
        return id;
      },
      error: (title, options) => {
        const id = nextId();
        calls.push({ fn: "error", title, options, id });
        return id;
      },
    },
  );
  return { toast, calls };
}

/**
 * 用**自定义桩**加载 `undo-toast.ts`（只桩掉它那 3 个非本地导入）。
 *
 * 与文件顶部的 `loadTs` 分开：那里 `STUBS` 是**全局共享**的（给别的模块用），
 * 这里要注入**只属于本测试**的 sonner / api / i18n 桩，避免污染其它检查。
 */
function loadUndoToastRuntime(stubs) {
  const abs = path.join(ROOT, "src/lib/undo-toast.ts");
  const source = fs.readFileSync(abs, "utf8").replace(/import\.meta\.env/g, "__SCOPE_ENV__");
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const req = (spec) => {
    if (Object.prototype.hasOwnProperty.call(stubs, spec)) return stubs[spec];
    if (spec.startsWith("@/")) {
      const p = path.join(ROOT, "src", spec.slice(2));
      for (const cand of [`${p}.ts`, `${p}.tsx`]) if (fs.existsSync(cand)) return loadTs(cand);
    }
    return require(spec);
  };
  new Function("module", "exports", "require", "__SCOPE_ENV__", js)(mod, mod.exports, req, {});
  return mod.exports;
}

/** 每次测试都拿一份**全新**的桩 + 模块（避免跨用例串味）。 */
function undoToastHarness() {
  const { toast, calls } = makeToastStub();
  const mod = loadUndoToastRuntime({
    sonner: { toast },
    "@/lib/api": { asError: (e) => (e && e.message) || String(e) },
    "@/lib/i18n": { t: (k) => k },
  });
  return { mod, calls };
}

check("★ P6 T04 独立①（运行时）：点「撤销」真的调用 `undo`（不是只关 toast）", () => {
  /* 变异①：把 `onClick` 里的 `await input.undo()` 删掉（只 `event.preventDefault()`）⇒ 本条红。
     依据：静态断言只能看到 `accountRestore(` 的**文本**，看不到「点了会不会跑」。 */
  const { mod, calls } = undoToastHarness();
  let restored = 0;
  mod.showUndoToast({
    title: "已删除，可撤销",
    undoLabel: "撤销",
    undoneTitle: "已恢复",
    undo: () => {
      // 同步副作用：`onClick` 里 `input.undo()` 在首个 `await` 前被**同步**调用 ⇒ 可同步断言。
      restored += 1;
      return Promise.resolve();
    },
  });
  const created = calls.find((c) => c.fn === "success");
  if (!created) throw new Error("`showUndoToast` 未调用 `toast.success`");
  if (created.options.duration !== mod.UNDO_TOAST_DURATION_MS) {
    throw new Error(`撤销 toast 的 duration ≠ UNDO_TOAST_DURATION_MS（实为 ${created.options.duration}）`);
  }
  const action = created.options.action;
  if (!action || typeof action.onClick !== "function") {
    throw new Error("撤销 toast 未挂 `action.onClick`（没有可点的撤销）");
  }
  if (action.label !== "撤销") throw new Error(`撤销按钮文案未用 undoLabel：${action.label}`);
  action.onClick({ preventDefault() {} });
  if (restored !== 1) {
    throw new Error(`点「撤销」后 undo 调用次数 = ${restored}（应 1）—— 只关 toast 不恢复 = 假撤销`);
  }
  return "运行时：onClick ⇒ undo 被调用 1 次";
});

check("★ P6 T04 独立②（运行时）：连删 3 条 ⇒ 3 条独立 toast（创建不带固定 id，互不覆盖）", () => {
  /* 变异②：`showUndoToast` 里给 `toast.success` 传固定 `id: "undo"` ⇒ 第 2 次覆盖第 1 条 ⇒ 本条红。 */
  const { mod, calls } = undoToastHarness();
  const hits = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    mod.showUndoToast({
      title: `已删除 ${i}`,
      undoLabel: "撤销",
      undoneTitle: "已恢复",
      undo: () => {
        hits[i] += 1;
        return Promise.resolve();
      },
    });
  }
  const created = calls.filter((c) => c.fn === "success");
  if (created.length !== 3) throw new Error(`3 次删除应产生 3 条 toast，实际 ${created.length}`);
  for (const c of created) {
    if (c.options && Object.prototype.hasOwnProperty.call(c.options, "id")) {
      throw new Error("创建撤销 toast 时带固定 id —— 连续删多个会互相覆盖（撤销丢失）");
    }
  }
  created[1].options.action.onClick({ preventDefault() {} });
  if (hits[0] !== 0 || hits[1] !== 1 || hits[2] !== 0) {
    throw new Error(`点第 2 条撤销影响了其它条：hits = ${hits.join(",")}`);
  }
  return "3 条 toast · 无固定 id · 点第 2 条只触发第 2 条";
});

check("★ P6 T04 独立③（运行时）：撤销失败 ⇒ `toast.error` + 复用同一 toast id（不静默）", () => {
  /* 变异③：把 `catch` 里的 `toast.error(...)` 删掉（吞异常）⇒ 本条红。 */
  const { mod, calls } = undoToastHarness();
  mod.showUndoToast({
    title: "已删除",
    undoLabel: "撤销",
    undoneTitle: "已恢复",
    // 同步抛：与生产里 `await input.undo()` 的 rejection 走**同一个 catch 分支**。
    undo: () => {
      throw new Error("回收站中没有该账号");
    },
  });
  const created = calls.find((c) => c.fn === "success");
  if (!created) throw new Error("`showUndoToast` 未调用 `toast.success`");
  created.options.action.onClick({ preventDefault() {} });
  const failed = calls.find((c) => c.fn === "error");
  if (!failed) throw new Error("撤销失败未走 `toast.error` —— 静默失败，用户会以为恢复了");
  if (failed.options.id !== created.id) {
    throw new Error("失败反馈未就地复用同一 toast id（应把原 toast 变成 error）");
  }
  return "失败 ⇒ toast.error（复用 id，不静默）";
});

check("★ P6 T04 独立④：键一致性（WB）—— 删除键 `a.id` == 撤销键，scope 由同一 `region` 派生", () => {
  /* 变异④：把撤销键改成 `a.uid`（或删除键改成别的）⇒ 本条红。
     依据：删除与恢复必须传**同一个 key**，否则「点了撤销恢复不了」（真 bug）。 */
  const wb = readCode(WB_PAGE);
  if (!/deleteAccountStore\(a\.id,\s*region\)/.test(wb)) {
    throw new Error("WB 单删未用 `a.id` + `region`（键或库与撤销可能不一致）");
  }
  if (!/offerUndo\(\[a\.id\]/.test(wb)) {
    throw new Error("WB 单删的撤销键不是 `a.id` —— 与删除键不一致 ⇒ 恢复不了");
  }
  if (!/const scope = scopeOf\("workbuddy",\s*region\)/.test(wb)) {
    throw new Error("WB 的 `scope` 未由**同一个** `region` 派生 ⇒ 删 / 恢可能落不同库");
  }
  const block = sliceFrom(wb, "function offerUndo", 900);
  if (!/api\.accountRestore\(scope,\s*key\)/.test(block)) {
    throw new Error("WB 撤销未调 `api.accountRestore(scope, key)`");
  }
  /* 后端谓词：软删除 / 恢复**共用** `resolve_account_key`（`id || uid`）⇒ 传 `id` 两边都命中。 */
  const core = readCode("crates/buddy-switch-core/src/modules/account.rs");
  if (!/fn trash_account_for[\s\S]{0,500}resolve_account_key\(account,\s*key\)/.test(core)) {
    throw new Error("后端软删除未用 `resolve_account_key`（与恢复谓词可能不一致）");
  }
  if (!/fn restore_account_for[\s\S]{0,600}resolve_account_key\(&entry\.account,\s*key\)/.test(core)) {
    throw new Error("后端恢复未用 `resolve_account_key`（与软删除谓词可能不一致）");
  }
  return "WB：删 a.id / 恢 a.id · 同一 region · 后端共用 resolve_account_key";
});

check("★ P6 T04 独立⑤：键一致性（Trae）—— 删除键 `target.userId` == 撤销键，region 同源", () => {
  /* 变异④：把撤销键改成 `target.id`（Trae 账号**没有** id）⇒ 本条红。 */
  const trae = readCode(TRAE_PAGE);
  if (!/api\.traeDeleteAccount\(target\.userId,\s*false,\s*variant\)/.test(trae)) {
    throw new Error("Trae 单删未用 `target.userId` + `variant`");
  }
  if (!/offerUndo\(\[target\.userId\]/.test(trae)) {
    throw new Error("Trae 单删的撤销键不是 `target.userId` —— 与删除键不一致 ⇒ 恢复不了");
  }
  if (!/const scope = scopeOf\("trae",\s*variant\)/.test(trae)) {
    throw new Error("Trae 的 `scope` 未由**同一个** `variant` 派生 ⇒ 删 / 恢可能落不同区域");
  }
  const block = sliceFrom(trae, "function offerUndo", 900);
  if (!/api\.accountRestore\(scope,\s*key\)/.test(block)) {
    throw new Error("Trae 撤销未调 `api.accountRestore(scope, key)`");
  }
  /* 后端谓词：软删除 / 恢复**共用** `resolve_user_id`（Trae 的稳定键 = userId）。
     ⚠️ 窗口 500 → 900：`trash_inner_for_region` 现在先做分组/回收站的幂等准备，
     谓词被推到更后面；判据本身不变，只是别让重构把它挤出切片。 */
  const core = readCode("crates/buddy-switch-core/src/modules/trae/account.rs");
  if (!/fn trash_for_region[\s\S]{0,900}resolve_user_id\(account\)\s*==\s*user_id/.test(core)) {
    throw new Error("Trae 软删除未用 `resolve_user_id == user_id`（与恢复谓词可能不一致）");
  }
  if (!/fn restore_for_region[\s\S]{0,900}resolve_user_id\(&entry\.account\)\s*==\s*user_id/.test(core)) {
    throw new Error("Trae 恢复未用 `resolve_user_id == user_id`（与软删除谓词可能不一致）");
  }
  /* 区域同源：删除把变体折叠成 `variant.region()`，恢复把 scope 解析成 region —— 两者必须同 region。 */
  const handlers = readCode("crates/buddy-switch-core/src/modules/trae/handlers.rs");
  if (!/fn delete_account_for[\s\S]{0,500}account::delete_for\(variant,\s*user_id,\s*delete_profile\)/.test(handlers)) {
    throw new Error("Trae 删除未走 `delete_for(variant, …)`（区域来源不明）");
  }
  if (!/fn delete_for[\s\S]{0,200}trash_for_region\(variant\.region\(\),\s*user_id\)/.test(core)) {
    throw new Error("Trae 删除未把变体折叠成 `variant.region()` —— 区域可能与恢复不一致");
  }
  return "Trae：删 userId / 恢 userId · 同一 variant→region · 后端共用 resolve_user_id";
});

check("★ P6 T04 独立⑥：批量删后撤销恢复**全部**（两页都遍历全部 keys，不是只恢复第一个）", () => {
  /* 变异⑤：把 `for (const key of keys)` 改成 `keys[0]`（只恢复第一个）⇒ 本条红。 */
  const wb = readCode(WB_PAGE);
  const trae = readCode(TRAE_PAGE);
  if (!/offerUndo\(\s*deleted\.map\(\(a\)\s*=>\s*a\.id\)/.test(wb)) {
    throw new Error("WB 批删未把所有被删账号的 `id` 交给 offerUndo");
  }
  if (!/offerUndo\(\s*deleted\.map\(\(account\)\s*=>\s*account\.userId\)/.test(trae)) {
    throw new Error("Trae 批删未把所有被删账号的 `userId` 交给 offerUndo");
  }
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const block = sliceFrom(readCode(rel), "function offerUndo", 900);
    if (!/for \(const key of keys\)/.test(block)) {
      throw new Error(`${path.basename(rel)} 撤销未遍历全部 keys（批删只恢复第一个 = 假承诺）`);
    }
  }
  return "两页批删撤销都遍历全部 keys（恢复全部）";
});

check("★ P6 T04 独立⑦：超时后账号**仍在回收站**（toast 时长 ≪ 30 天留存；撤销逻辑不触发任何删除）", () => {
  /* 变异⑥：让 `undo-toast.ts` 引用 `purge` / `trash_clear`（超时即永久删除）⇒ 本条红。
     依据（§1.4）：toast 的 `duration` 只决定**停留多久**，与「账号会不会被永久删除」无关 ——
     超时后账号**仍在回收站**（后端 30 天留存），可随时恢复。 */
  const { mod, calls } = undoToastHarness();
  mod.showUndoToast({ title: "T", undoLabel: "U", undoneTitle: "D", undo: () => Promise.resolve() });
  const created = calls.find((c) => c.fn === "success");
  const duration = created.options.duration;
  if (duration !== mod.UNDO_TOAST_DURATION_MS) {
    throw new Error(`toast duration ≠ UNDO_TOAST_DURATION_MS（${duration}）`);
  }
  // ① 撤销路径**不得**含删除 / 永久删除 / 清空回收站（超时只让 toast 消失，不删账号）。
  const undoCode = readCode(UNDO_TOAST);
  for (const bad of ["accountPurge", "account_purge", "purge", "trashClear", "trash_clear", "removeAccount"]) {
    if (new RegExp(`\\b${bad}\\b`).test(undoCode)) {
      throw new Error(`\`undo-toast.ts\` 出现「${bad}」—— 撤销路径不应含删除 / 永久删除`);
    }
  }
  // ② 后端留存窗口 = 30 天；toast 时长（8s）远小于它 ⇒ 超时后账号仍在。
  const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
  if (!(duration < RETENTION_MS)) {
    throw new Error(`toast 时长（${duration}ms）不小于后端留存（${RETENTION_MS}ms）—— 超时可能已过期`);
  }
  for (const rel of [
    "crates/buddy-switch-core/src/modules/account.rs",
    "crates/buddy-switch-core/src/modules/trae/account.rs",
  ]) {
    const core = readCode(rel);
    if (!/TRASH_RETENTION_MS:\s*i64\s*=\s*30\s*\*\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/.test(core)) {
      throw new Error(`${rel} 的 TRASH_RETENTION_MS 不是 30 天`);
    }
    if (!/entries\.retain\(\|entry\| entry\.expires_at > now\)/.test(core)) {
      throw new Error(`${rel} 的留存清理条件不是「expires_at > now」（过期才清）`);
    }
  }
  return `toast ${duration}ms ≪ 留存 30 天 · 撤销路径无 purge · 过期才清`;
});

check("★ P6 T04 独立⑧（运行时）：连点「撤销」两次 ⇒ 恢复只跑一次（防重入，不重复打后端）", () => {
  /* 变异：删掉 `if (running) return;` 重入护栏 ⇒ 连点两次会把后端打两次 ⇒ 本条红。
     为什么重要：后端 `restore_account_for` 第二次会 `Err`（回收站已没有该账号）⇒ 若重入，
     用户会先看到「已恢复」再看到「撤销失败」，自相矛盾。 */
  const { mod, calls } = undoToastHarness();
  let restored = 0;
  mod.showUndoToast({
    title: "已删除",
    undoLabel: "撤销",
    undoneTitle: "已恢复",
    undo: () => {
      restored += 1;
      return Promise.resolve();
    },
  });
  const created = calls.find((c) => c.fn === "success");
  const onClick = created.options.action.onClick;
  onClick({ preventDefault() {} });
  onClick({ preventDefault() {} }); // 连点第二次（仍在同一次同步执行内 ⇒ finally 尚未复位 running）
  if (restored !== 1) {
    throw new Error(`连点两次「撤销」后 undo 调用次数 = ${restored}（应 1）—— 重入会重复打后端`);
  }
  return "连点两次 ⇒ undo 只跑一次";
});

check("★ P6 动作扩展点：collectPaletteActions 含基础动作；重复注册按 id 去重（★ P7 接口）", () => {
  const ids = paletteActionsLib.collectPaletteActions().map((a) => a.id);
  for (const want of ["refresh-scope", "add-account", "open-data-dir"]) {
    if (!ids.includes(want)) throw new Error(`基础动作缺 ${want}`);
  }
  paletteActionsLib.registerPaletteActions([
    { id: "refresh-scope", titleKey: "palette.action.refresh", run: () => {} },
  ]);
  if (paletteActionsLib.collectPaletteActions().filter((a) => a.id === "refresh-scope").length !== 1) {
    throw new Error("重复注册未按 id 去重");
  }
  paletteActionsLib.registerPaletteActions([
    { id: "p7-export", titleKey: "palette.action.refresh", run: () => {} },
  ]);
  if (!paletteActionsLib.collectPaletteActions().some((a) => a.id === "p7-export")) {
    throw new Error("注册新动作失败 —— P7 的扩展点不通");
  }
  if (!/collectPaletteActions\(/.test(readCode(PALETTE_COMPONENT))) {
    throw new Error("面板没有合并 `collectPaletteActions()` —— P7 的动作进不来");
  }
  return `${ids.length} 个基础动作 · 去重 · 新动作可注册 · 面板已合并`;
});

check("★ P6 快捷键偏好：默认开、写关读关、写开读开（storage 不可用也不崩）", () => {
  if (shortcutPrefLib.readShortcutsEnabled(undefined) !== true) throw new Error("缺失存储应默认开启");
  const mem = memStorage();
  shortcutPrefLib.writeShortcutsEnabled(mem, false);
  if (shortcutPrefLib.readShortcutsEnabled(mem) !== false) throw new Error("写关后读回应为 false");
  shortcutPrefLib.writeShortcutsEnabled(mem, true);
  if (shortcutPrefLib.readShortcutsEnabled(mem) !== true) throw new Error("写开后读回应为 true");
  const boom = {
    getItem: () => {
      throw new Error("disabled");
    },
    setItem: () => {
      throw new Error("disabled");
    },
  };
  if (shortcutPrefLib.readShortcutsEnabled(boom) !== true) throw new Error("存储抛异常应吞掉并默认开");
  shortcutPrefLib.writeShortcutsEnabled(boom, false); // 不应抛
  return "默认开 / 写关读关 / 写开读开 / 异常安全";
});

check("★ issue #49 抽屉页签记忆：每账号一键 · 记住的不可用则回落第一枚 · 回落不写盘", () => {
  /* 需求 R1–R5（`src/lib/drawer-tab-preference.ts`）：关闭抽屉再打开同一账号要回到上次的页签。
     可证伪点：
     ① 键里**必须带作用域**（同一 uid 在国内版 / 国际版是两个账号）⇒ 两个账号各记各的；
     ② 记住的页签当前不可用（如没有资源包）⇒ 回落**渲染顺序第一枚**；
     ③ 回落**不改写**记忆（资源包回来后仍应回到「积分」）；
     ④ 存储不可用 / 值非法 ⇒ 当没记住（不崩、不假装）。 */
  const mem = memStorage();
  if (drawerTabLib.readDrawerTab(mem, "wb-cn:1") !== null) {
    throw new Error("没写过的账号应读到 null（不假装记住）");
  }
  drawerTabLib.writeDrawerTab(mem, "wb-cn:1", "credits");
  drawerTabLib.writeDrawerTab(mem, "wb-cn:2", "checkin");
  if (drawerTabLib.readDrawerTab(mem, "wb-cn:1") !== "credits") throw new Error("账号 1 应记住 credits");
  if (drawerTabLib.readDrawerTab(mem, "wb-cn:2") !== "checkin") throw new Error("账号 2 应记住 checkin");
  // 键形态：前缀 + `${scope}:${id}`（版本化前缀，语义若变可换键）
  if (mem.getItem("buddy-switch:v1:drawer-tab:wb-cn:1") !== "credits") {
    throw new Error("键必须是 `buddy-switch:v1:drawer-tab:<scope>:<id>`");
  }
  // 非法值 / 空账号键 ⇒ null
  mem.setItem(drawerTabLib.drawerTabKey("wb-cn:9"), "bogus");
  if (drawerTabLib.readDrawerTab(mem, "wb-cn:9") !== null) throw new Error("非法值应读到 null");
  if (drawerTabLib.readDrawerTab(mem, "") !== null) throw new Error("空账号键应读到 null");
  // R3：记住的可用 ⇒ 用它；不可用 ⇒ 第一枚可用
  if (drawerTabLib.resolveDrawerTab("credits", ["overview", "credits"]) !== "credits") {
    throw new Error("记住的页签可用时应原样使用");
  }
  if (drawerTabLib.resolveDrawerTab("credits", ["overview", "checkin"]) !== "overview") {
    throw new Error("记住的页签不可用时应回落渲染顺序第一枚");
  }
  if (drawerTabLib.resolveDrawerTab(null, ["overview", "checkin"]) !== "overview") {
    throw new Error("没有记忆时应落到第一枚可用页签");
  }
  if (drawerTabLib.resolveDrawerTab("snapshot", []) !== drawerTabLib.DEFAULT_DRAWER_TAB) {
    throw new Error("没有可用页签时应落默认值");
  }
  // R4：回落**不擦除**记忆
  const before = mem.getItem(drawerTabLib.drawerTabKey("wb-cn:1"));
  drawerTabLib.resolveDrawerTab("credits", ["overview"]);
  if (mem.getItem(drawerTabLib.drawerTabKey("wb-cn:1")) !== before) {
    throw new Error("回落只决定「这次显示哪一枚」，不得改写记忆");
  }
  // 存储抛异常：读 ⇒ null，写 ⇒ 不抛
  const boom = {
    getItem: () => {
      throw new Error("disabled");
    },
    setItem: () => {
      throw new Error("disabled");
    },
  };
  if (drawerTabLib.readDrawerTab(boom, "wb-cn:1") !== null) throw new Error("存储异常应读成 null");
  drawerTabLib.writeDrawerTab(boom, "wb-cn:1", "credits");
  // 三个调用点都必须传身份键（漏传在 tsc 阶段也会红 —— 属性是必填的）
  for (const page of ["AccountsPage.tsx", "TraeAccountsPage.tsx", "QoderAccountsPage.tsx"]) {
    const code = readCode(`src/pages/${page}`);
    if (!/accountKey=\{detail \?/.test(code)) {
      throw new Error(`${page} 没给抽屉传 \`accountKey\` —— 页签记忆会退化成「不记忆」`);
    }
  }
  return "每账号一键 · 可用则用 / 不可用回落 · 回落不写盘 · 异常安全 · 三处调用点已传键";
});

check("★ P6 首次引导：默认显示、关闭后持久化不再显示", () => {
  const mem = memStorage();
  if (firstRunLib.shouldShowFirstRunHint(mem) !== true) throw new Error("首次应显示");
  firstRunLib.dismissFirstRunHint(mem);
  if (firstRunLib.shouldShowFirstRunHint(mem) !== false) throw new Error("关闭后不应再显示");
  if (firstRunLib.shouldShowFirstRunHint(undefined) !== true) throw new Error("无存储时应显示（宁可多显示一次）");
  return "首启显示 / 关闭持久化 / 无存储显示";
});

check("★ P6 首次引导：讲基本流程而不是快捷键（退回快捷键清单即变红）", () => {
  /* 首次用户需要的是「账号从哪来、程序位怎么切」，不是熟练后才用得上的加速器。
     引导必须列全四步，且按钮名复用真实词条（界面改名时引导自动跟随）；
     若又改回 `⌘K` / `⌘1..N` / `/` 的清单 ⇒ 本条变红。 */
  const code = readCode(FIRST_RUN_COMPONENT);
  for (const key of [
    "firstRun.step.scope.title",
    "firstRun.step.account.title",
    "firstRun.step.switch.title",
    "firstRun.step.daily.title",
  ]) {
    if (!code.includes(key)) throw new Error(`首次引导缺少基本流程步骤：${key}`);
  }
  for (const key of [
    "shared.addDrawer.title",
    "shared.toolbar.quickRefresh",
    "shared.toolbar.quickCheckin",
  ]) {
    if (!code.includes(key)) throw new Error(`首次引导没有复用真实按钮词条：${key}`);
  }
  if (/planScopeShortcuts|firstRun\.openPalette|firstRun\.scopeShortcut|firstRun\.listSearch/.test(code)) {
    throw new Error("首次引导退回了快捷键清单 —— 首次用户需要的是基本流程");
  }
  if (!/shouldShowFirstRunHint|dismissFirstRunHint/.test(code)) throw new Error("引导没有接持久化");
  return "四步基本流程 · 按钮名复用真实词条 · 不再列快捷键 · 持久化";
});

check("★ P6 设置项：reason=too-many 时不显示快捷键开关（无可开启之物，防假控件）", () => {
  const code = readCode(APP_SETTINGS);
  if (!/planScopeShortcuts\(/.test(code)) throw new Error("设置项没有用 `planScopeShortcuts`");
  if (!/too-many/.test(code)) throw new Error("设置项没有按 `too-many` 降级");
  if (!/useShortcutsEnabled\(/.test(code)) throw new Error("设置项没有接 `useShortcutsEnabled`");
  return "设置项按 planScopeShortcuts 的 too-many 降级";
});

check("★ P6 `?q=` 一次性种子：两账号页读一次并 replace 清参（视图参数留页内）", () => {
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    if (!/useSearchParams\(/.test(code)) throw new Error(`${path.basename(rel)} 没有读 URL 查询参数`);
    if (!/get\("q"\)/.test(code)) throw new Error(`${path.basename(rel)} 没有读 ?q=`);
    if (!/delete\("q"\)/.test(code)) throw new Error(`${path.basename(rel)} 没有清掉 ?q=（一次性种子）`);
    if (!/replace:\s*true/.test(code)) throw new Error(`${path.basename(rel)} 清参没有用 replace`);
    if (!/seedAppliedRef/.test(code)) throw new Error(`${path.basename(rel)} 没有「只读一次」的护栏`);
  }
  return "两页都读一次 ?q= 并 replace 清参";
});

check("★ P6 面板接线：App 挂载面板 + 首次引导条 + ⌘K/⌘1..N（⌘K 键盘唤起；顶栏搜索按钮 2026-11-16 移除）", () => {
  const app = readCode(APP_TSX);
  if (!/<CommandPalette\b/.test(app)) throw new Error("没有挂载 <CommandPalette>");
  if (!/<FirstRunHint\b/.test(app)) throw new Error("没有挂载 <FirstRunHint>");
  /* 顶栏搜索按钮（原 `palette.entry` 的唯一消费者）已随 2026-11-16 收敛移除，
     面板入口只剩全局 ⌘K —— 此处不再断言任何 UI 入口按钮。 */
  if (/palette\.entry/.test(app)) {
    throw new Error("App 仍引用已删除的 `palette.entry` 词条（顶栏搜索按钮已移除）");
  }
  if (!/event\.key\.toLowerCase\(\)\s*!==\s*"k"/.test(app)) throw new Error("没有 ⌘K 全局键");
  if (!/\/\^\[1-9\]\$\//.test(app)) throw new Error("没有 ⌘1..N 全局键");
  if (!/scopeShortcutTarget\(/.test(app)) throw new Error("⌘1..N 没有用 `scopeShortcutTarget`");
  if (!/planScopeShortcuts\(/.test(app)) throw new Error("App 没有用 `planScopeShortcuts` 规划快捷键");
  return "挂载面板 + 引导 + ⌘K + ⌘1..N";
});

/* ── P6 接线级验证（T05 独立验证补强）──────────────────────────────────────────
 *
 * 上面的 P6 断言多数锚在**纯函数**（`planScopeShortcuts` / `buildPaletteItems`）上；
 * 但「降级真的降级」「输入框真的豁免」「空态真的四要素」都是**接线**行为 ——
 * 纯函数对、接线漏了照样是缺陷。下面几条锚在**接线**上。
 */

check("★ P6 降级接线：App 的 ⌘1..N 在未绑定（降级）时**不导航**（wiring，非仅纯函数）", () => {
  /* 变异：删掉 `if (!target) return;`（降级仍 navigate）⇒ 本条变红。
     现有断言只测纯函数「>5 ⇒ 空绑定」，但**接线**若不检查 target 仍会导航 = 假控件。 */
  const app = readCode(APP_TSX);
  if (!/if \(!target\) return;[\s\S]{0,240}navigate\(scopeShortcutTarget\(/.test(app)) {
    throw new Error("⌘1..N 未在 target 缺失时提前 return —— 降级仍可能导航（假控件）");
  }
  if (!/for \(const \[scope, bound\] of shortcutPlan\.bindings\)/.test(app)) {
    throw new Error("⌘1..N 未从 `shortcutPlan.bindings` 取绑定 —— 可能与降级判据脱钩");
  }
  return "未绑定 ⇒ return（不 navigate）· 绑定取自 plan.bindings";
});

check("★ P6 输入框豁免：⌘K 与 ⌘1..N **两键**在输入态都不触发（§1.10）", () => {
  /* 变异：任一全局键漏掉 `isTypingTarget` 豁免 ⇒ 打字时被劫持（如按数字跳走）⇒ 变红。 */
  const app = readCode(APP_TSX);
  const hits = (app.match(/isTypingTarget\(event\.target\)/g) || []).length;
  if (hits < 2) {
    throw new Error(`输入框豁免只出现在 ${hits} 处 —— ⌘K 与 ⌘1..N 应各自豁免`);
  }
  if (!/tag === "INPUT" \|\| tag === "TEXTAREA" \|\| el\?\.isContentEditable === true/.test(app)) {
    throw new Error("输入框判据不完整（应含 INPUT / TEXTAREA / isContentEditable）");
  }
  return `${hits} 处豁免 · 判据含 INPUT/TEXTAREA/isContentEditable`;
});

check("★ P6 面板禁用 cmdk 自带过滤（shouldFilter=false）—— 否则被另一套算法二次过滤", () => {
  /* 变异：去掉 `shouldFilter={false}` ⇒ cmdk 用自己的匹配再过滤一遍 ⇒ 与列表搜索两套行为。 */
  const code = readCode(PALETTE_COMPONENT);
  if (!/shouldFilter=\{false\}/.test(code)) {
    throw new Error("面板未关掉 cmdk 自带过滤 —— 会与 account-search 形成两套匹配");
  }
  if (!/filterPaletteItems\(/.test(code)) throw new Error("面板没有用 `filterPaletteItems`");
  return "shouldFilter={false} + filterPaletteItems";
});

check("★ P6 边界：空账号列表 ⇒ buildPaletteItems 不产账号条目、不崩溃（空组不渲染）", () => {
  /* 变异：buildPaletteItems 对空 accounts 抛错 / 产空账号组 ⇒ 变红。 */
  const items = paletteLib.buildPaletteItems(paletteCtx({ accounts: [] }));
  const accountItems = items.filter((i) => i.group === "account");
  if (accountItems.length !== 0) {
    throw new Error(`空账号应 0 条账号条目，实际 ${accountItems.length}`);
  }
  // 其余组仍在（面板不是整块空 —— 仍可导航 / 执行动作）
  if (items.filter((i) => i.group === "scope").length !== REAL_SCOPES.length) {
    throw new Error("空账号不应影响作用域组");
  }
  if (!/if \(groupItems\.length === 0\) return null;/.test(readCode(PALETTE_COMPONENT))) {
    throw new Error("面板未跳过空组（会渲染一个空标题组）");
  }
  return "空账号 ⇒ 0 账号条目 · 其余组保留 · 空组不渲染";
});

check("★ P6 边界：无匹配 ⇒ 结构化空态（四要素含出口，非一行虚线框）", () => {
  /* 变异：把 <EmptyState> 换成一行文字 / 去掉 action（出口）⇒ 变红（§3.6 状态语言）。 */
  const code = readCode(PALETTE_COMPONENT);
  if (!/filtered\.length === 0/.test(code)) throw new Error("缺「无结果」判据");
  const at = code.indexOf("<EmptyState");
  if (at < 0) throw new Error("面板无结果时缺 <EmptyState>");
  const block = code.slice(at, at + 600);
  for (const attr of ["icon=", "title=", "description=", "action="]) {
    if (!block.includes(attr)) throw new Error(`<EmptyState> 缺四要素之一：${attr}`);
  }
  return "EmptyState 含 icon/title/description/action（有出口）";
});


};
