/**
 * P7 全局备份与恢复 —— 设置子导航 / 预览安全阀 / 自动备份 / 恢复 / 后端行为锚。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * `BACKGROUND_RS` / `TAURI_LIB_RS` / `SERVER_MAIN_RS` 后续段落仍在用，保留在主入口。
 */
module.exports = function registerP7BackupChecks(ctx) {
  const {
    check, readCode, loadTs, localeValue, path, ROOT, scope, stripComments, ts, fs,
    listSourceFiles, BACKGROUND_RS, TAURI_LIB_RS, SERVER_MAIN_RS,
  } = ctx;

/* ─────────────────────────── P7 全局备份与恢复 ───────────────────────────
 *
 * 变异验证锚（每条断言都必须能因**同一批实现文件**的改动而变红）：
 *   ① 导入预览不显示「会改什么」          ⇒ `backup-import-preview.tsx`
 *   ② 文案改成「备份完整」                ⇒ `backup.zh.ts` / `backup.en.ts`
 *   ③ 定时备份开关删掉（只能默认开不能关） ⇒ `backup-section.tsx`
 */

const BACKUP_PREVIEW = "src/components/settings/backup-import-preview.tsx";
const BACKUP_SECTION = "src/components/settings/backup-section.tsx";
const BACKUP_SUBNAV = "src/components/settings/settings-subnav.tsx";
const BACKUP_SELECTION = "src/lib/backup-selection.ts";
const APP_SETTINGS_SNAPSHOT = "src/lib/app-settings-snapshot.ts";
const BACKUP_LOCALE_ZH = "src/locales/domains/backup.zh.ts";
const BACKUP_LOCALE_EN = "src/locales/domains/backup.en.ts";

check("★ 设置子导航 8 项：通用 / 备份与恢复已移出客户端设置，网络分区只给 Qoder", () => {
  /* 为什么改：通用 / 备份对所有客户端生效，留在每个客户端的设置页会让同一份全局配置
     在 WB / Trae / Qoder 三处重复出现；现在统一挂在顶栏 ⚙「应用设置」抽屉里作入口。
     `network` 是 Qoder 逐包取数的出站代理（issue #111）：只有 Qoder 设置页把它收进
     自己的分区集，全局设置页显式过滤掉，避免摆一个空分区。
     变异①：把 general / backup 加回子导航表 ⇒ 本条变红。
     变异②：抽屉只剩平铺内容、没有两个入口（或入口没接 onClick）⇒ 本条变红。 */
  const code = readCode(BACKUP_SUBNAV);
  const m = code.match(/SETTINGS_SUBNAV[\s\S]*?=\s*\[([\s\S]*?)\];/);
  if (!m) throw new Error("找不到 `SETTINGS_SUBNAV` 表");
  const ids = [...m[1].matchAll(/id:\s*"([a-z]+)"/g)].map((x) => x[1]);
  const want = ["account", "checkin", "gateway", "schedule", "client", "network", "diagnostics", "logs"];
  if (ids.join(",") !== want.join(",")) {
    throw new Error(`子导航应为 ${want.join(" / ")}，实际 ${ids.join(" / ") || "（空）"}`);
  }
  for (const gone of ["general", "backup"]) {
    if (ids.includes(gone)) throw new Error(`「${gone}」是全局设置，不应再占客户端设置子导航`);
    if (new RegExp(`settings\\.subnav\\.${gone}`).test(code)) {
      throw new Error(`子导航已移除「${gone}」，标签键应一并删除（死键）`);
    }
  }
  const drawer = readCode("src/components/shell/app-settings-drawer.tsx");
  for (const [key, prop] of [
    ["appSettings.global.general", "onOpenGeneralSettings"],
    ["appSettings.global.backup", "onOpenBackupRestore"],
  ]) {
    if (!drawer.includes(key)) throw new Error(`应用设置抽屉缺「${key}」入口文案`);
    if (!new RegExp(`\\b${prop}\\b`).test(drawer)) {
      throw new Error(`应用设置抽屉的「${key}」入口没接 ${prop} —— 点了打不开弹框`);
    }
  }
  const dialogs = readCode("src/components/settings/global-settings-dialogs.tsx");
  if (!/export function GeneralSettingsDialog/.test(dialogs)) throw new Error("缺「通用设置」弹框");
  if (!/export function BackupRestoreDialog/.test(dialogs)) throw new Error("缺「备份与恢复」弹框");
  if (!/<BackupSection\b/.test(dialogs)) throw new Error("「备份与恢复」弹框没渲染备份分区");
  return `${ids.length} 项客户端分区 + 抽屉两个全局入口`;
});

check("★ P7 导入预览是安全阀：逐作用域展示「会改什么」（删计数即变红）", () => {
  /* 变异①：预览不显示新增 / 覆盖 / 跳过 ⇒ 本条必须变红。 */
  const code = readCode(BACKUP_PREVIEW);
  if (!/export function BackupImportPreview/.test(code)) throw new Error("缺导入预览组件");
  // 三个计数必须**逐行绑定**（`row.added` …），删掉那一段渲染即失配
  for (const field of ["added", "overwritten", "skipped"]) {
    if (!new RegExp(`row\\.${field}\\b`).test(code)) {
      throw new Error(`预览未按行渲染「${field}」—— 用户看不到这次导入会改什么`);
    }
  }
  if (!/backup\.import\.preview\.counts/.test(code)) {
    throw new Error("缺计数文案键 `backup.import.preview.counts`");
  }
  if (!/backup\.import\.preview\.relogin/.test(code)) {
    throw new Error("不含凭据时未提示「需重新登录」");
  }
  const zh = localeValue(BACKUP_LOCALE_ZH, "backup.import.preview.counts");
  if (!/新增/.test(zh) || !/覆盖/.test(zh) || !/跳过/.test(zh)) {
    throw new Error(`计数文案不含 新增/覆盖/跳过：${zh}`);
  }
  return "逐行计数（added/overwritten/skipped）+ 需重新登录提示";
});

check("★ P7 文案红线：不得写「备份完整」，必须写「凭据不含在内，导入后需重新登录」", () => {
  /* 变异②：把 `backup.credentials.notice` 改成「备份完整」⇒ 本条必须变红。 */
  const zh = localeValue(BACKUP_LOCALE_ZH, "backup.credentials.notice");
  const en = localeValue(BACKUP_LOCALE_EN, "backup.credentials.notice");
  if (!/凭据不含在内/.test(zh) || !/重新登录/.test(zh)) {
    throw new Error(`zh 未如实说明「凭据不含在内，导入后需重新登录」：${zh}`);
  }
  if (!/Credentials are not included/i.test(en) || !/sign in again/i.test(en)) {
    throw new Error(`en 未如实说明凭据不含在内：${en}`);
  }
  /* ⚠️ 必须**剥注释**再搜：本仓注释里就写着「不得写『备份完整』」——不剥会把注释当文案。 */
  for (const rel of [BACKUP_LOCALE_ZH, BACKUP_LOCALE_EN]) {
    const raw = stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    if (/备份完整|backup complete/i.test(raw)) {
      throw new Error(`${path.basename(rel)} 出现假承诺「备份完整 / backup complete」`);
    }
  }
  if (!/backup\.credentials\.notice/.test(readCode(BACKUP_SECTION))) {
    throw new Error("`backup.credentials.notice` 没有被渲染（死键）");
  }
  return `zh=「${zh}」· en=「${en}」· 已引用`;
});

check("★ P7 定时备份开关：默认开、且**必须能关**（删开关即变红）", () => {
  /* 变异③：删掉「启用定时自动备份」开关（只剩默认开、不能关）⇒ 本条必须变红。 */
  const code = readCode(BACKUP_SECTION);
  if (!/id="backup-auto-enabled"/.test(code)) {
    throw new Error("缺定时备份开关（`id=\"backup-auto-enabled\"`）—— 用户无法关闭定时备份");
  }
  if (!/autoConfig\?\.enabled/.test(code)) throw new Error("开关未绑定 `autoConfig?.enabled`");
  if (!/toggleAuto/.test(code) || !/api\.saveAutoBackupConfig/.test(code)) {
    throw new Error("开关未接到 `saveAutoBackupConfig`（改了不落盘 = 假开关）");
  }
  if (!/backup\.auto\.enableDesc/.test(code)) throw new Error("缺开关说明（关闭后不再产生新备份）");
  const zh = localeValue(BACKUP_LOCALE_ZH, "backup.auto.enableDesc");
  if (!/关闭/.test(zh) || !/保留/.test(zh)) {
    throw new Error(`说明未讲清「关闭后不再产生、已产生的保留」：${zh}`);
  }
  return "绑定 autoConfig.enabled · 接 saveAutoBackupConfig · 说明含关闭语义";
});

check("★ P7 预估由实际勾选推导（全不勾 ⇒ 无可导出；勾选变 ⇒ 预估变）", () => {
  const lib = loadTs(path.join(ROOT, BACKUP_SELECTION));
  const stats = {
    "wb-cn": { accounts: 3, config: 4, gateway: 2 },
    "wb-global": { accounts: 2, config: 4, gateway: 1 },
    "trae-cn": { accounts: 5, config: 4, gateway: 0 },
    "trae-global": { accounts: 1, config: 4, gateway: 0 },
    "qoder-cn": { accounts: 2, config: 4, gateway: 2 },
    "qoder-global": { accounts: 1, config: 4, gateway: 1 },
  };
  const all = lib.defaultBackupSelection();
  if (lib.selectedScopeCount(all) !== 6) throw new Error("默认应全选 6 个作用域（3 平台 × 2 区域，D14）");
  if (!lib.hasAnySelection(all)) throw new Error("默认应可导出");

  const none = { ...all };
  for (const scope of ["wb-cn", "wb-global", "trae-cn", "trae-global", "qoder-cn", "qoder-global"]) {
    none[scope] = { accounts: false, config: false, gateway: false };
  }
  if (lib.hasAnySelection(none)) throw new Error("全不勾仍判为可导出 —— R10（空备份）");
  const estNone = lib.estimateBackup(none, false, stats);
  if (estNone.scopes !== 0 || estNone.parts !== 0 || estNone.accounts !== 0) {
    throw new Error("全不勾时预估应全 0");
  }

  const estAll = lib.estimateBackup(all, false, stats);
  if (estAll.scopes !== 6 || estAll.parts !== 18) {
    throw new Error(`全选应 6 作用域 × 3 分区，实际 ${estAll.scopes}/${estAll.parts}`);
  }
  if (estAll.accounts !== 14) throw new Error(`账号合计应 14，实际 ${estAll.accounts}`);

  // 关掉 trae-cn 的「账号」分区 ⇒ 账号数 / 分区数必须变（写死数字即不通过）
  const tweaked = lib.toggleScopePart(all, "trae-cn", "accounts");
  const estTweak = lib.estimateBackup(tweaked, false, stats);
  if (estTweak.accounts !== 9) throw new Error(`关掉 trae-cn 账号后应 9，实际 ${estTweak.accounts}`);
  if (estTweak.parts !== 17) throw new Error(`分区数应 17，实际 ${estTweak.parts}`);
  if (lib.scopeCheckState(tweaked, "trae-cn") !== "mixed") throw new Error("半选应为 mixed");
  if (lib.scopeCheckState(all, "trae-cn") !== "all") throw new Error("全选应为 all");
  if (!(lib.estimateBackup(all, true, stats).bytes > estAll.bytes)) {
    throw new Error("含凭据的预估体积应更大");
  }
  return "默认 6×3 · 全不勾=0 · 勾选变则预估变 · 半选=mixed";
});

check("★ P7 备份接线：全局弹框渲染备份分区，客户端设置页零残留 + 全不勾禁用导出", () => {
  /* 备份与恢复是全局设置（与客户端无关），只应出现在顶栏 ⚙ 的弹框里；
     客户端设置页再渲染它 ⇒ 同一份配置在三处重复。 */
  const dialogs = readCode("src/components/settings/global-settings-dialogs.tsx");
  if (!/<BackupSection\b/.test(dialogs)) throw new Error("「备份与恢复」弹框没渲染备份分区");
  if (!/<CacheSection\b/.test(dialogs)) throw new Error("「备份与恢复」弹框没渲染缓存分区");
  for (const page of [
    "src/pages/SettingsPage.tsx",
    "src/pages/TraeSettingsPage.tsx",
    "src/pages/QoderSettingsPage.tsx",
  ]) {
    const code = readCode(page);
    if (/<BackupSection\b/.test(code) || /<CacheSection\b/.test(code)) {
      throw new Error(`${page} 仍渲染全局备份 / 缓存分区 —— 应只在全局设置弹框里`);
    }
  }
  const section = readCode(BACKUP_SECTION);
  if (!/hasAnySelection/.test(section)) throw new Error("导出按钮未按「全不勾」判定");
  if (!/disabled=\{pending \|\| !canExport\}/.test(section)) {
    throw new Error("导出按钮未禁用 —— 全不勾仍可导出空备份（R10）");
  }
  return "全局弹框承载备份 · 客户端页零残留 · 全不勾禁用导出";
});

check("★ 网关页两个轴：类型表 + 分区表按类型分家 + 三页接线（2026-10-15 起，替代原「7 项子导航」）", () => {
  /* 为什么改：统一网关**跨全部作用域**，而独立网关的 6 个分区**都随作用域过滤** ——
     两个正交的轴挤在同一层是结构错位。现在拆成「类型 × 分区」，类型切换在左栏顶部。
     变异①：把类型表删掉 / 退回单表 ⇒ 下面任一断言变红。 */
  const nav = readCode("src/components/gateway/gateway-subnav.tsx");
  const idsOf = (re, what) => {
    const m = nav.match(re);
    if (!m) throw new Error("找不到表：" + what);
    return [...m[1].matchAll(/id:\s*"([a-z-]+)"/g)].map((x) => x[1]);
  };
  const types = idsOf(/GW_TYPES[\s\S]*?=\s*\[([\s\S]*?)\];/, "GW_TYPES");
  if (types.join(",") !== "independent,unified") {
    throw new Error(`类型应为 independent / unified，实际 ${types.join(" / ")}`);
  }
  const indep = idsOf(/GW_INDEPENDENT_SECTIONS[\s\S]*?=\s*\[([\s\S]*?)\];/, "GW_INDEPENDENT_SECTIONS");
  const wantIndep = ["overview", "keys", "models", "pool", "proxy", "logs"];
  if (indep.join(",") !== wantIndep.join(",")) {
    throw new Error(`独立网关分区应为 ${wantIndep.join(" / ")}，实际 ${indep.join(" / ")}`);
  }
  const uni = idsOf(/GW_UNIFIED_SECTIONS[\s\S]*?=\s*\[([\s\S]*?)\];/, "GW_UNIFIED_SECTIONS");
  /* ⚠️ 统一网关侧的分区 id **必须带 \`u-\` 前缀**：两个类型的分区 id 集合必须**不相交**，
     否则切类型会停在另一个类型的同名分区上（渲染成空）。 */
  for (const id of uni) {
    if (!id.startsWith("u-")) throw new Error(`统一网关分区 id 必须带 u- 前缀：${id}`);
  }
  if (indep.some((id) => uni.includes(id))) throw new Error("两个类型的分区 id 不得相交");
  /* 分区必须**按类型 fail-closed**（\`gatewaySection\`），不能整表查找。 */
  if (!/export function gatewaySection\(type: GatewayType/.test(nav)) {
    throw new Error("缺按类型 fail-closed 的 `gatewaySection`");
  }
  if (!/export function parseGatewayDeepLink\(/.test(nav)) {
    throw new Error("缺 `parseGatewayDeepLink`（两代旧深链兼容）");
  }
  /* ★ 表里的每一项都必须在页面上**真的接线** —— 摆了入口没接实现比不摆更糟
     （本项目已出过同类事故）。统一网关的分区走同一个 \`<UnifiedGatewayView section=…>\`。 */
  for (const page of ["src/pages/ApiServicePage.tsx", "src/pages/TraeApiServicePage.tsx", "src/pages/QoderApiServicePage.tsx"]) {
    const code = readCode(page);
    if (!/<GatewayShell\b/.test(code)) throw new Error(`${page} 没有接网关外壳`);
    if (!/parseGatewayDeepLink/.test(code)) throw new Error(`${page} 未接线两个轴的深链解析`);
    if (!/function goType\(/.test(code)) throw new Error(`${page} 切类型未接线（缺 goType）`);
    if (!/function goSub\(/.test(code)) throw new Error(`${page} 切换分区未写 URL（缺 goSub）`);
    if (!/<UnifiedGatewayView\b/.test(code)) throw new Error(`${page} 未渲染 <UnifiedGatewayView>`);
    for (const id of uni) {
      if (!code.includes(`section="${id.replace(/^u-/, "")}"`)) {
        throw new Error(`${page} 未渲染统一网关分区 ${id}（表里有、页面上没接线）`);
      }
    }
  }
  /* 外壳自带 \`data-split-layout\`（900px 转纵向）与左栏容器 —— 三页共用一份。 */
  const shell = readCode("src/components/gateway/gateway-shell.tsx");
  if (!/data-split-layout/.test(shell)) throw new Error("GatewayShell 缺 data-split-layout（900px 以下不转纵向）");
  if (!/data-gateway-sidebar/.test(shell)) throw new Error("GatewayShell 缺 data-gateway-sidebar（左栏容器）");
  /* 变异②：Trae / Qoder 若把「请求代理」也渲染出来（P12 的 C 路只覆盖 WorkBuddy 网关端口）⇒ 变红。 */
  for (const page of ["src/pages/TraeApiServicePage.tsx", "src/pages/QoderApiServicePage.tsx"]) {
    if (!/GW_INDEPENDENT_SECTIONS_NO_PROXY/.test(readCode(page))) {
      throw new Error(`${page} 未去掉「请求代理」（该能力只覆盖 WorkBuddy）`);
    }
  }
  return `类型 ${types.join("/")} · 独立 ${indep.length} 项 · 统一 ${uni.join("/")} · 三页接线 · Trae/Qoder 去 proxy`;
});

check("★ P7 冲突策略只有三种（不渲染「逐条询问」，§7 #5）", () => {
  const code = readCode(BACKUP_PREVIEW);
  for (const policy of ["keepLocal", "overwrite", "keepBoth"]) {
    if (!code.includes(policy)) throw new Error(`缺冲突策略 ${policy}`);
  }
  if (/\bask\b/i.test(code) || /逐条询问/.test(code)) {
    throw new Error("渲染了「逐条询问」（Ask）—— 本期 UI 裁剪，有入口即假承诺");
  }
  const zh = localeValue(BACKUP_LOCALE_ZH, "backup.import.conflict.keepLocal");
  if (!/保留本地/.test(zh)) throw new Error(`默认策略文案应为「保留本地」：${zh}`);
  return "keepLocal / overwrite / keepBoth 三种 · 无 Ask";
});

check("★ P7 appSettings localStorage 段：键名与各来源模块逐字一致（漂移即变红）", () => {
  const code = readCode(APP_SETTINGS_SNAPSHOT);
  const pairs = [
    ["buddy-switch.language", "src/lib/i18n.ts"],
    ["buddy-switch.theme", "src/lib/theme.ts"],
    ["buddy-switch:v1:last-scope", "src/lib/scope.ts"],
  ];
  for (const [key, source] of pairs) {
    if (!code.includes(`"${key}"`)) {
      throw new Error(`${path.basename(APP_SETTINGS_SNAPSHOT)} 缺键 ${key}`);
    }
    if (!readCode(source).includes(`"${key}"`)) {
      throw new Error(`${path.basename(source)} 不再声明 ${key}（键漂移）`);
    }
  }
  if (!/readAppSettingsSnapshot/.test(code) || !/applyAppSettingsSnapshot/.test(code)) {
    throw new Error("缺读 / 回写函数");
  }
  if (!/containsCredential/.test(code)) throw new Error("缺凭据护栏（代理 URL 可能含 user:pass@）");
  return "3 键与来源逐字一致 · 读/写/凭据护栏齐备";
});

check("★ P7 词条 zh + en 同步（备份域逐键对齐，且已组合进词表）", () => {
  const zh = fs.readFileSync(path.join(ROOT, BACKUP_LOCALE_ZH), "utf8");
  const en = fs.readFileSync(path.join(ROOT, BACKUP_LOCALE_EN), "utf8");
  const keys = (src) => [...src.matchAll(/"(backup\.[^"]+)"\s*:/g)].map((m) => m[1]);
  const zhKeys = new Set(keys(zh));
  const enKeys = new Set(keys(en));
  const missing = [...zhKeys].filter((k) => !enKeys.has(k));
  if (missing.length) throw new Error(`en 缺 ${missing.length} 个键：${missing.slice(0, 5).join(", ")}`);
  const extra = [...enKeys].filter((k) => !zhKeys.has(k));
  if (extra.length) throw new Error(`en 多出 ${extra.length} 个键：${extra.slice(0, 5).join(", ")}`);
  if (zhKeys.size < 20) throw new Error(`备份词条过少（${zhKeys.size}）—— 是不是没组合进来？`);
  if (!/domains\/backup\.zh/.test(readCode("src/locales/zh.ts"))) throw new Error("zh.ts 未组合 backup 域");
  if (!/domains\/backup\.en/.test(readCode("src/locales/en.ts"))) throw new Error("en.ts 未组合 backup 域");
  return `${zhKeys.size} 键 zh=en 且已组合`;
});

check("★ P7 白屏防线 + 状态语言：displayText / Skeleton / Loader2 / EmptyState(含出口)", () => {
  for (const rel of [BACKUP_PREVIEW, BACKUP_SECTION]) {
    if (!/displayText/.test(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 未用 displayText（对象当 React 子节点 ⇒ 白屏）`);
    }
  }
  if (!/displayText\(scope\)/.test(readCode(BACKUP_PREVIEW))) {
    throw new Error("作用域标签未过 displayText");
  }
  const section = readCode(BACKUP_SECTION);
  if (!/<Skeleton\b/.test(section)) throw new Error("区块首次加载缺 <Skeleton>");
  if (!/<Loader2\b/.test(section)) throw new Error("操作中缺 <Loader2>（按钮内，不是加载态）");
  if (!/<EmptyState\b/.test(section)) throw new Error("缺 <EmptyState>");
  if (!/action=\{/.test(section)) throw new Error("<EmptyState> 缺出口（action）");
  return "displayText · Skeleton · Loader2 · EmptyState(含出口)";
});

/* ── P7 后端行为锚（T04 独立验证）───────────────────────────────────────────────
 *
 * 上面几条守的是**前端**（子导航 / 预览 / 词条 / 开关 UI）；下面几条守**后端行为**——
 * 它们都是「看起来是绿的假断言」的高危区（本仓真实踩过：安全断言恒真）。
 * 每条都给**变异锚**：改动同一批实现文件里的对应点，本条必须变红。
 *
 * 路径相对仓库根（`readCode` 已剥注释；Rust 的行注释与块注释语法与 JS 同构，可复用）。
 */

const BACKUP_RS = "crates/buddy-switch-core/src/modules/backup.rs";
const BACKUP_SECTIONS_RS = "crates/buddy-switch-core/src/modules/backup_sections.rs";
const EXPORT_IMPORT_RS = "crates/buddy-switch-core/src/modules/export_import.rs";
const CONFIG_RS = "crates/buddy-switch-core/src/modules/config.rs";

check("★ P7 凭据红线（可证伪）：CREDENTIAL_KEYS 用真实键、剥离与搜索共用同一常量、测试真种入凭据", () => {
  /* 变异①：删掉 `export_backup` 里的 `strip_credentials(...)` ⇒ 本条变红。
     变异②：把搜索键改成只有 camelCase（丢掉 snake_case）⇒ 本条变红（旧判据的假阴性）。 */
  const code = readCode(BACKUP_RS);
  // 键集必须含**真实** snake_case 键（用 camelCase 会让断言恒真）。
  // ⚠️ 只在 `CREDENTIAL_KEYS` 常量定义段内查：整文件 includes 会被同文件测试里的
  //    同名字面量满足（从常量删键仍是绿 —— 假绿）。
  const keysMatch = /pub const CREDENTIAL_KEYS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/.exec(code);
  if (!keysMatch) {
    throw new Error("找不到 CREDENTIAL_KEYS 常量定义");
  }
  const keyBlock = keysMatch[1];
  const requiredKeys = [
    "access_token",
    "refresh_token",
    "accessToken",
    "refreshToken",
    "$wbEncrypted",
    "jwt",
    "personal_token",
    "personalToken",
    "api_key",
    "apiKey",
  ];
  for (const key of requiredKeys) {
    if (!keyBlock.includes(`"${key}"`)) {
      throw new Error(`CREDENTIAL_KEYS 缺真实键 ${key}（缺它则断言漏检）`);
    }
  }
  // 实现层：export_backup 必须真的调用剥离。
  // 导出可能被「操作日志」wrapper 包一层（`export_backup` → `export_backup_inner`）：
  // 判据取含剥离逻辑的那一层，先 inner 再回退。
  const exportFn =
    /fn export_backup_inner\([\s\S]*?\n\}/.exec(code) ??
    /pub fn export_backup\([\s\S]*?\n\}/.exec(code);
  if (!exportFn || !/strip_credentials\(/.test(exportFn[0])) {
    throw new Error("export_backup 未调用 strip_credentials —— 导出可能带凭据");
  }
  // 验收层与实现层共用同一常量（杜绝判据漂移）。
  if (!/contains_credential_key[\s\S]{0,220}CREDENTIAL_KEYS/.test(code)) {
    throw new Error("contains_credential_key 未复用 CREDENTIAL_KEYS（判据漂移）");
  }
  // ★ 端到端测试必须**真种入带凭据的账号**，否则「0 命中」恒真（假阴性）。
  if (!/save_accounts_for[\s\S]{0,1500}contains_credential_key/.test(code)) {
    throw new Error("导出测试未种入凭据 —— 「搜不到凭据键」会恒真（假断言）");
  }
  return `${requiredKeys.length} 真实键（含 jwt / personal_token / apiKey）· 剥离/搜索共用常量 · 导出测试真种入凭据`;
});

check("★ P7 导入幂等：默认保留本地（KeepLocal）· 账号级仍 (Overwrite, Require)", () => {
  /* 变异③：把默认策略改成 KeepBoth（每次增行）⇒ 幂等断言变红（此条锚住默认值）。 */
  const code = readCode(EXPORT_IMPORT_RS);
  if (!/"" => Ok\(ConflictPolicy::KeepLocal\)/.test(code)) {
    throw new Error("空策略未回落保留本地（D16 安全默认）—— 幂等前提被破");
  }
  if (!/ConflictPolicy::KeepLocal \| ConflictPolicy::Ask => MergeOutcome::KeptLocal/.test(code)) {
    throw new Error("KeepLocal 命中 uid 未返回 KeptLocal（不覆盖、不增行）—— 幂等被破");
  }
  if (!/merge_import_record\(\s*accounts,\s*item,\s*ConflictPolicy::Overwrite,\s*TokenPolicy::Require/.test(code)) {
    throw new Error("账号级导入未用 (Overwrite, Require) —— P0-1「CN 行为零变化」被改");
  }
  if (!/TokenPolicy::Allow/.test(readCode(BACKUP_SECTIONS_RS))) {
    throw new Error("全局备份未用 TokenPolicy::Allow —— 不含凭据的备份会一条都导不进");
  }
  return "默认 KeepLocal · 命中 uid=KeptLocal · 账号级(Overwrite,Require) · 全局 Allow";
});

check("★ P7 未知 scope fail-closed：走 Scope::parse，绝不 unwrap_or 回落默认（R6）", () => {
  /* 变异④：把未知 scope 改成「静默跳过 / 回落某已知 scope」⇒ 本条变红。 */
  const code = readCode(BACKUP_RS);
  if (!/Scope::parse\(key\)/.test(code)) {
    throw new Error("resolve_scope_key 未走 Scope::parse（与 P5 不同口径）");
  }
  if (/unwrap_or\(\s*Scope::/.test(code)) {
    throw new Error("backup.rs 出现 unwrap_or(Scope::…) —— 未知 scope 静默回落（跨库串数据）");
  }
  if (!/resolve_scope_key\(&scope_key\)[\s\S]{0,420}failed \+= 1/.test(code)) {
    throw new Error("import_backup 未把未知 scope 计入 failed（可能静默跳过）");
  }
  return "Scope::parse · 无 unwrap_or 回落 · 未知 scope 记 failed";
});

check("★ P7 导入前强制快照（D18）：先 parse 后快照，快照前缀 pre-import-", () => {
  /* 变异⑦：绕过 snapshot_before_import ⇒ 本条变红（导入不可撤销）。 */
  const code = readCode(BACKUP_RS);
  const importFn =
    /fn import_backup_inner\([\s\S]*?\n\}/.exec(code) ??
    /pub fn import_backup\([\s\S]*?\n\}/.exec(code);
  if (
    !importFn ||
    !/parse_envelope[\s\S]{0,220}snapshot_before_import/.test(importFn[0])
  ) {
    throw new Error("import_backup 未在解析后强制快照 —— 损坏文件会产生快照 / 导入不可撤销");
  }
  if (!/PRE_IMPORT_SNAPSHOT_PREFIX: &str = "pre-import-"/.test(readCode(CONFIG_RS))) {
    throw new Error("缺导入前快照前缀 pre-import-");
  }
  return "先 parse 后快照 · 前缀 pre-import-";
});

check("★ P7 定时备份可关：两宿主 AutoBackup 分支都守卫 is_auto_backup_enabled", () => {
  /* 变异：删掉宿主的 is_auto_backup_enabled 守卫（只剩默认开、关不掉）⇒ 本条变红。 */
  for (const host of [TAURI_LIB_RS, SERVER_MAIN_RS]) {
    const code = readCode(host);
    if (!/TaskKind::AutoBackup =>/.test(code)) {
      throw new Error(`${host} 未登记 AutoBackup 分支`);
    }
    if (
      !/TaskKind::AutoBackup =>[\s\S]{0,500}is_auto_backup_enabled\(\)[\s\S]{0,220}auto_backup\(\)/.test(
        code,
      )
    ) {
      throw new Error(`${host} 的 AutoBackup 未用 is_auto_backup_enabled 守卫 —— 定时备份关不掉`);
    }
  }
  if (!/TaskKind::AutoBackup/.test(readCode(BACKGROUND_RS))) {
    throw new Error("background.rs 未登记 AutoBackup（登记即执行 / P5 R9）");
  }
  return "两宿主守卫 is_auto_backup_enabled · 已登记任务表";
});

check("★ P7 恢复入口防目录穿越：只接受受管裸文件名（拒绝 / \\ .. 与绝对路径）", () => {
  /* 变异：删掉任一路径护栏 ⇒ 本条变红（恢复入口可读任意文件）。 */
  const code = readCode(BACKUP_RS);
  if (!/fn resolve_managed_backup_path/.test(code)) {
    throw new Error("缺恢复路径解析函数");
  }
  for (const guard of ["contains('/')", "contains('\\\\')", 'contains("..")', "is_managed_backup_name"]) {
    if (!code.includes(guard)) throw new Error(`恢复路径解析缺护栏 ${guard}`);
  }
  return "拒绝 / \\ .. · 只认受管前缀";
});

check("★ P7 边界：损坏文件（非法 JSON）返回可读错误、不崩溃、无副作用", () => {
  const code = readCode(BACKUP_RS);
  if (!/文件不是合法的 JSON/.test(code)) throw new Error("缺「非法 JSON」可读错误文案");
  if (!/fn parse_envelope_reports_readable_error_for_corrupted_file/.test(code)) {
    throw new Error("缺「损坏文件可读错误」测试");
  }
  if (!/fn corrupted_backup_is_rejected_without_side_effects/.test(code)) {
    throw new Error("缺「损坏文件无副作用」测试（导入 / 预览入口）");
  }
  return "可读错误文案 · 损坏文件（解析 + 导入/预览）测试齐备";
});

};
