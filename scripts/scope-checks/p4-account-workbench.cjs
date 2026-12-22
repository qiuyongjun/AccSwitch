/**
 * P4 账号工作台 —— 详情抽屉 + 卡片瘦身 + 程序位常显；含 displayText 收口与工具栏。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：fnBody / stripComments 等共享工具与 API 契约路径常量。
 */
module.exports = function register(ctx) {
  const {
    check, stripComments, fnBody, readCode, listSourceFiles, enclosingBraces,
    readApiSources, WB_PAGE, TRAE_PAGE, registry, stubComponent, loadUsageComponent, path, ROOT, scope, ts, fs, API_TS_REL, API_DIR_REL,
  } = ctx;

/* ── P4 账号工作台（详情抽屉 + 卡片瘦身 + 程序位常显）─────────────────────────
 *
 * 上面 28 条覆盖 P0–P3；P4 此前**一条都没有** ⇒「门禁全绿」只证明 P0–P3 没回退，
 * 证明不了 P4 正确（上一个工程师的两条变异打的就是 P3 的断言）。
 * 下面 3 条锁住 P4 最容易回退的三个判据：卡片可点区口径、TraeProgram.region、programsFor 去重口径。
 */





check("★ P4 卡片常规可点区 ≤4：程序位行算 1 组（勾选框 / 程序位行 / 更多菜单 = 3）", () => {
  /* §1.3：卡片瘦身把「备注编辑」「资源包展开」移进抽屉，常规可点区收敛到 3。
     口径：**程序位行算 1 组**（不是 3 枚按钮）—— 它是单一定义、页脚引用一次。
     所以静态计数**不数 `<Button>`**（那会把 3 枚程序位按钮数成 3 组），而数**可点组**：
     勾选框(1) + 程序位行(1) + 更多菜单(1) = 3 ≤ 4。 */
  /* ★ 2026-10-10：两张卡的程序位行**改用同一个名字** `programRow`（Trae 侧原为 `programControls`）。
     本次重构的目标是「用原型统一两个平台的交互」，同一结构在两处叫两个名字只会让人以为它们不同。
     名字一致之后，下面的计数断言对两张卡是**同一套判据** —— 顺带把「两卡同构」钉住。 */
  const cards = [
    { file: "src/components/account-card.tsx", row: "programRow" },
    { file: "src/components/trae-account-card.tsx", row: "programRow" },
  ];
  const summary = [];
  for (const { file, row } of cards) {
    const base = path.basename(file);
    const code = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));

    /* 防回退①：备注编辑 / 资源包展开的可点区已迁入抽屉（§1.3 移出项），卡片里不得再有。
       这两个符号是那两类交互的入口；重新出现 = 可点区又膨胀、且卡片与抽屉出现两个入口。 */
    for (const gone of ["beginRemarkEdit", "setResourcesOpen"]) {
      if (code.includes(gone)) {
        throw new Error(`${base} 又出现 \`${gone}\` —— 该可点区已迁入抽屉（§1.3），不应留在卡片`);
      }
    }

    /* 防回退②：程序位行必须**单一定义 + 一处引用**（页脚）。
       拆成多处定义会被静态计数当成多组，且两套渲染迟早漂移（§1.3 收敛动因）。 */
    const defs = (code.match(new RegExp(`const\\s+${row}\\s*=`, "g")) || []).length;
    if (defs !== 1) {
      throw new Error(`${base} 的程序位行 \`${row}\` 定义了 ${defs} 处，应为 1 处（单一定义）`);
    }
    const refs = (code.match(new RegExp(`\\{${row}\\}`, "g")) || []).length;
    if (refs !== 1) {
      throw new Error(`${base} 的程序位行 \`${row}\` 被引用 ${refs} 次，应为 1 次（页脚）`);
    }

    // 可点组计数：勾选框 + 程序位行 + 更多菜单（菜单以其触发器 `DropdownMenuTrigger` 代表存在）。
    const checkboxDefs = (code.match(/const\s+checkbox\s*=/g) || []).length;
    if (checkboxDefs !== 1) throw new Error(`${base} 的勾选框定义了 ${checkboxDefs} 处，应为 1 处`);
    const groups = checkboxDefs + defs + (/DropdownMenuTrigger/.test(code) ? 1 : 0);
    if (groups > 4) throw new Error(`${base} 常规可点区 ${groups} 组，超过 4（§1.3）`);
    summary.push(`${base}=${groups}`);
  }
  return summary.join(" / ");
});

check("★ P4 TraeProgram.region 在所有构造点都被赋值（跨区域消歧的前提）", () => {
  /* §1.4 第 1 步：`TraeProgram` 新增 `region`（来源区域）。任何构造它的地方都必须填 ——
     漏填会让 `region` 变成 undefined：卡片无法给同名程序位消歧、抽屉徽标 key 变成
     `"undefined:…"`。判据用**对象字面量签名**识别构造点：同一对象同时有 `variant:` 与
     `hasDataDir:`。`DetailProgramBadge` 只有 `hasDataDir`、没有 `variant`，不会误伤。 */
  const sites = [];
  const missing = [];
  for (const abs of listSourceFiles()) {
    const rel = path.relative(ROOT, abs);
    const code = stripComments(fs.readFileSync(abs, "utf8"));
    const re = /\bhasDataDir\s*:/g;
    let m;
    while ((m = re.exec(code))) {
      const obj = enclosingBraces(code, m.index);
      if (!obj) continue;
      if (!/\bvariant\s*:/.test(obj)) continue; // 不是 TraeProgram 形状
      sites.push(rel);
      if (!/\bregion\s*:/.test(obj)) missing.push(rel);
    }
  }
  if (sites.length === 0) {
    throw new Error("找不到任何 TraeProgram 构造点 —— 断言失效（`hasDataDir` / `variant` 是否改名？）");
  }
  if (missing.length) {
    throw new Error(
      `TraeProgram 构造点缺 region：${[...new Set(missing)].join(", ")}（跨区域同名程序位无法消歧）`,
    );
  }
  return `${sites.length} 处 TraeProgram 形状均带 region`;
});

check("★ P4 programsFor 不许按 program 去重（TraeProgramId 不含区域）", () => {
  /* §1.4 第 2 步：`TraeProgramId` 只有 2 个取值（`trae_work` / `trae_code`）且**不含区域**，
     按 `program` 去重会把 `(cn, trae_work)` 与 `(global, trae_work)` 合并成一条、
     丢掉「该写哪个客户端」。
     ⚠️ 2026-10-12：原判据是「函数体内出现 `.program` 即报警」—— 那是**代理信号**，
     而卡片按钮的可见短名（`Work` / `Code`）**必须**从 `program` 取
     （`variant` / `label` 在 `variant.rs` 里语义不唯一，会把 Code 判成 Work）
     ⇒ 代理信号产生**误报**，逼人改用不可靠的猜法。收紧为**真正的去重构造**：
     任何去重都必然建 `Set`/`Map` 或 `filter`/`some` 并读 `.program`。 */
  const code = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/TraeAccountsPage.tsx"), "utf8"),
  );
  const start = code.indexOf("function programsFor(");
  if (start < 0) throw new Error("找不到 `programsFor` —— 断言失效（函数是否改名？）");
  const body = enclosingBraces(code, code.indexOf("{", start));
  if (!body) throw new Error("无法解析 `programsFor` 的函数体");
  if (/new\s+(Set|Map)\s*\([^)]*\.program\b|\.(filter|some|find|findIndex)\s*\([^)]*\.program\b/.test(body)) {
    throw new Error(
      "`programsFor` 里出现按 `program` 去重/去查的构造 —— 只能按 `variant` 去重（`program` 不含区域，去重会丢客户端）",
    );
  }
  return "programsFor 未按 program 去重";
});

check("★ 账号页只渲染**本区域**的程序位（国内版不得出现国际版的，用户 2026-10-10 要求）", () => {
  /* ★ 决策反转（2026-10-10）：原 §5 是「跨区域常显 + 显示层加区域标识消歧」，
     于是国内版页面上一直挂着「TraeWork AI 国际版 / Trae AI 国际版」两枚**点了不能直接切**的按钮。
     用户明确要求「国内版不要显示国外版的」⇒ 改为 `programsFor` **按当前区域过滤**，
     卡片里的跨区域分支（`crossRegion` / `regionLabelOf` / `regionHint`）随之删除。

     三条判据，证伪能力都在：
       ① `programsFor` 必须按 `variant` 过滤（删掉 `.filter(... status.variant === variant)` ⇒ 变红）；
       ② 卡片里**不得**再出现跨区域分支（`crossRegion` / `onSwitchRegion` 复活 ⇒ 变红）；
       ③ 切换目标仍必须是**区域限定**的 `program.variant`（改成 `program.program` 会丢客户端 ⇒ 变红）。 */
  /* ⚠️ 用字面路径而不是 `TRAE_PAGE` 常量：本断言的位置在常量声明**之前**（TDZ）。 */
  const page = readCode("src/pages/TraeAccountsPage.tsx");
  const fn = /function programsFor\([\s\S]*?\n  \}/.exec(page);
  if (!fn) throw new Error("找不到 `programsFor` —— 断言失效（是否改名？）");
  if (!/\.filter\(\(status\) => status\.variant === variant\)/.test(fn[0])) {
    throw new Error("`programsFor` 未按当前区域过滤 —— 国内版会显示国际版的程序位");
  }
  const card = readCode("src/components/trae-account-card.tsx");
  for (const gone of ["crossRegion", "onSwitchRegion", "regionLabelOf", "switch.regionHint"]) {
    if (card.includes(gone)) {
      throw new Error(
        `trae-account-card 又出现 \`${gone}\` —— 跨区域程序位已改为「不渲染」，这条支路是死代码`,
      );
    }
  }
  /* ⚠️ 2026-10-13（issue #20）：切换回调**多了一个 `label` 参数**
     （`onSwitchTo?.(account, program.variant, label)`）—— 展示名必须由调用方从
     后端下发的 `program.label` 传进去，**不能**在页面里用变体反推
     （合并版与遗留 TraeCode 的候选名逐字相同，反推会把 Trae 说成 TraeCode）。
     因此下面这条判据从「逐字匹配整条调用」放宽成「**第二个实参必须是 `program.variant`**」——
     判据的**性质没变**（切换目标仍必须是区域限定的变体，用 `program.program` 会丢客户端），
     只是不再把「后面还有没有参数」也当成契约。 */
  if (!/onSwitchTo\?\.\(\s*account,\s*program\.variant\b/.test(card)) {
    throw new Error("切换目标不是区域限定的 `program.variant`（用 `program.program` 会丢客户端）");
  }
  return "programsFor 按区域过滤 · 卡片无跨区域分支 · 切换目标 = program.variant";
});

check("★ Trae 每区域恰好一个程序位，展示名与后端真值逐字一致（issue #28 收敛）", () => {
  /* 官方已把 TraeWork 与 TraeCode 合并成**一个**客户端（CN `Trae CN` / 国际 `Trae`），
     老客户端被卸载。本仓因此收敛为**每区域一个程序位** —— 继续渲染三条会让用户点到
     已退役的客户端，得到「未检测到 TraeWork CN」这类死路（issue #28 报障原文）。

     三条判据：
       ① **恰好 2 条**（2 区域 × 1）：兜底表里多一条就是有人把退役程序位塞回来了；
       ② **与后端逐字一致**（跨语言）：兜底表与 `region.rs` 的 `ProgramSpec.display_name`
          必须同值 —— 漂了会让「演示站」与「真机」显示不同的名字，只在截图里看得出来；
       ③ **两个名字互不相同**（`Trae CN` vs `Trae`）：撞名时用户在下拉里分不清。
     Rust 侧 `region::tests::每区域恰好一个程序位且是合并版` 钉的是另一侧（后端真值）。 */
  const fallback = readCode("src/lib/trae-variant-status.ts");
  const labels = [...fallback.matchAll(/programStub\("[a-z_]+",\s*"([^"]+)"/g)].map((m) => m[1]);
  if (labels.length !== 2) {
    throw new Error(`应解析出 2 个程序位展示名（每区域一个），实际 ${labels.length} —— 判据失效（改动程序位表了？）`);
  }
  const dup = labels.find((label, i) => labels.indexOf(label) !== i);
  if (dup) {
    throw new Error(`展示名 \`${dup}\` 被两个程序位共用 —— 用户分不清选的是哪条程序位`);
  }

  const region = readCode("crates/buddy-switch-core/src/modules/trae/region.rs");
  const backend = [
    ...region.matchAll(/const [A-Z_]+: ProgramSpec = ProgramSpec \{[\s\S]*?display_name: "([^"]+)"/g),
  ].map((m) => m[1]);
  if (backend.length !== 2) {
    throw new Error(`应解析出 2 条 ProgramSpec 的 display_name，实际 ${backend.length} —— 判据失效`);
  }
  const sorted = (list) => [...list].sort();
  if (sorted(labels).join("|") !== sorted(backend).join("|")) {
    throw new Error(
      `兜底表与后端展示名不一致：兜底 ${sorted(labels).join(" / ")} · 后端 ${sorted(backend).join(" / ")}`,
    );
  }
  return `${sorted(labels).join(" / ")}（每区域一个 · 与后端一致）`;
});

check("★ Trae 区域名在前端词条 / 后端 display_name / 兜底表三处逐字一致", () => {
  /* 区域名 = **客户端自己的产品名**（`Trae CN` / `Trae`，用户 2026-10-13 定）。
     它被登记在**三处**：后端 `TraeRegion::display_name`（文案真值）、
     前端 `trae.region.*`（Trae 侧单独说区域名）、兜底表两条 `variantLabel`
     （演示站/截图用它）。漂了会让真机与演示站文案不同 —— 只在截图里看得出来。

     ⚠️ 与 `shared.region.version.*`（`国内版` / `国际版`）**不是一回事**，别合并：
     后者是**跨平台**的区域**词**，用于**组合**标签（作用域芯片 = 平台 + 区域词，
     `scope-chip.tsx` ⇒「Trae 国内版」），WorkBuddy 也读它
     ⇒ 改成 Trae 产品名会得到「Trae Trae CN」与「WorkBuddy Trae CN」。

     反例（改坏会红）：改后端 `display_name` 而忘了前端词条（或反之）⇒ 立刻红。 */
  const zh = readCode("src/locales/domains/traeComponents.zh.ts");
  const frontend = Object.fromEntries(
    [...zh.matchAll(/"trae\.region\.(cn|global)":\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]),
  );
  if (!frontend.cn || !frontend.global) {
    throw new Error(`应解析出 trae.region.cn / trae.region.global，实际 ${JSON.stringify(frontend)}`);
  }
  const region = readCode("crates/buddy-switch-core/src/modules/trae/region.rs");
  const fn = /pub fn display_name\(self\) -> &'static str \{[\s\S]*?\n    \}/.exec(region);
  if (!fn) throw new Error("找不到 `TraeRegion::display_name` —— 判据失效（改名了？）");
  const backend = Object.fromEntries(
    [...fn[0].matchAll(/TraeRegion::(Cn|Global) => "([^"]+)"/g)].map((m) => [
      m[1] === "Cn" ? "cn" : "global",
      m[2],
    ]),
  );
  for (const key of ["cn", "global"]) {
    if (frontend[key] !== backend[key]) {
      throw new Error(
        `区域名不一致（${key}）：前端词条 \`${frontend[key]}\` · 后端 display_name \`${backend[key]}\``,
      );
    }
  }
  const status = readCode("src/lib/trae-variant-status.ts");
  for (const key of ["cn", "global"]) {
    if (!status.includes(`t("trae.region.${key}")`)) {
      throw new Error(`兜底表区域 ${key} 没走 \`trae.region.${key}\` —— 演示站会与真机文案不同`);
    }
  }
  return `${frontend.cn} / ${frontend.global}（词条 · display_name · 兜底表 三处一致）`;
});


/* ── P4 收口：后端展示字段必须过 `displayText` 出口（防「白屏」回归）────────────
 *
 * 根因（issue #2：Win11 打开一片白）：`packageName` / `packageCode` / `program.label`
 * 在 `types.ts` / `trae-types.ts` 里声明为 `string | null`，**但后端可能吐对象**
 * （AI 展示名带 emoji 等）。对象被当 **React 子节点**渲染会抛
 * `Objects are not valid as a React child` ⇒ React **卸载整棵树** ⇒ 白屏。
 * `lib/display-text.ts` 的 `displayText` 是唯一的归一出口（`lib/api.ts` 只归一了
 * **账号字段**，没归一 credit 的这两个 ⇒ `tsc` 抓不到，运行时才炸）。
 *
 * 下面 2 条锁住这类「漏过 displayText」的回归。两条都**只锚在代码上**（先剥注释），
 * 且当前零误报 —— 不做「全仓零容忍」的模糊扫描，避免让人习惯性忽略门禁。
 */

check("★ 积分包名回落链必须过 `displayText`（对象当 React 子节点 ⇒ 白屏）", () => {
  /* 复发点：`const name = res.packageName || res.packageCode || t("…")`。
     判据：**同一行同时出现 `packageName` 与 `packageCode` 两个字段、且用 `||` 拼成
     回落链** = 展示值 ⇒ 必须出现 `displayText(`。这两个字段在本仓只用于「积分包名」
     这一处展示，故该判据精确、无误报。
     ⚠️ React `key=` 里的同类链**豁免**：key 由 React 字符串化（`String(key)`）、
     **从不渲染**，不可能白屏；既有约定也不归一 key（`AccountsPage` / `TraeAccountsPage`
     的同类 key 同样保留原字段）—— 不豁免才会误报。 */
  const hits = [];
  const bad = [];
  for (const abs of listSourceFiles()) {
    const rel = path.relative(ROOT, abs);
    for (const line of stripComments(fs.readFileSync(abs, "utf8")).split("\n")) {
      if (!/\.packageName\b/.test(line) || !/\.packageCode\b/.test(line) || !/\|\|/.test(line)) continue;
      if (/\bkey\s*[=:]/.test(line)) continue; // key 不渲染，豁免
      hits.push(rel);
      if (!/displayText\(/.test(line)) bad.push(`${rel} → ${line.trim()}`);
    }
  }
  if (hits.length === 0) {
    throw new Error("找不到任何积分包名回落链 —— 断言失效（`packageName`/`packageCode` 是否改名？）");
  }
  if (bad.length) {
    throw new Error(`积分包名回落链未过 \`displayText\`（对象会白屏）：\n      ${bad.join("\n      ")}`);
  }
  return `${hits.length} 处回落链均过 displayText`;
});

check("★ TraeProgram.label 不得作为裸 React 子节点（必须经 displayText 归一）", () => {
  /* `TraeProgram.label` 来自后端 `TraeProgramStatus.label`，同样可能被吐成对象 ——
     当 **React 子节点**渲染会白屏。归一后的写法是先用
     `displayText(program.label) || program.variant` 落成**局部变量**再渲染该变量，
     因此**渲染位不应再出现裸 `program.label`**。
     判据：JSX 子节点表达式 `>{ … program.label … }`（`>` 后紧跟的 `{…}` 内出现
     `program.label` 且未包 `displayText(`）⇒ 红。
     - `(?<!=)` 排除箭头函数体（`() => { … }`）—— 那不是 JSX 子节点；
     - ⚠️ **只扫引用 `TraeProgram` 的文件**：`program` 这个变量名在别处也用
       （`account-detail-drawer` 的 `DetailProgramBadge`、`trae-api-key-table` 的本地
       `PROGRAMS` 常量）—— 那些 label 是前端常量 / 上游已归一，扫进去就是误报。
       `TraeProgram` 这一类型名才唯一标识「后端 label 的宿主」，故以它界定范围；
     - 属性位（`aria-label=` / `title=`）与中间层对象属性（`label: program.label`，
       见 `programsFor`）不在判据内：前者只产出 `[object Object]` 文本（非崩溃），
       后者是待卡片再归一的结构字段。
     ⚠️ 已知边界：只锚**单行**形态（回归时逐字改回的那一行）；跨行子节点不覆盖。 */
  const re = /(?<!=)>\s*\{[^{}]*\bprogram\.label\b[^{}]*\}/g;
  let seen = 0;
  const offenders = [];
  for (const abs of listSourceFiles()) {
    if (!abs.endsWith(".tsx")) continue;
    const code = stripComments(fs.readFileSync(abs, "utf8"));
    if (!/\bTraeProgram\b/.test(code)) continue; // 只扫「后端 label 的宿主」文件
    seen += (code.match(/\bprogram\.label\b/g) || []).length;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code))) {
      if (/displayText\(/.test(m[0])) continue;
      offenders.push(path.relative(ROOT, abs));
    }
  }
  if (seen === 0) {
    throw new Error("找不到任何 `TraeProgram` 宿主的 `program.label` —— 断言失效（字段是否改名？）");
  }
  if (offenders.length) {
    throw new Error(
      `\`program.label\` 被当 React 子节点渲染（对象会白屏）：${[...new Set(offenders)].join(", ")}`,
    );
  }
  return `${seen} 处 program.label 均非裸子节点`;
});

/* ── P4 工具栏（搜索 / 排序 / 分组 / 卡片·表格视图）────────────────────────────
 *
 * 上面 33 条覆盖 P0–P4（账号工作台）。本段锁住 P4 工具栏最易回退的判据：
 * 共用壳接线（且壳内无平台判断）、排序/分组选项**按平台数据**（三平台排序键统一为
 * priority/name/expiry，均不含 `recent`；WB 有 `groupName`、Trae 有 `groupId` ⇒ 都含 `group`）、
 * 两种空态不混用（被筛没必须有
 * 「清除筛选」出口）、搜索框常驻（IME 约束）、表格行可点区 ≤2 且程序位列只读；外加
 * 「今日 Token」的三条新增判据（诚实边界 / 命令两端接线 / 表格列）。
 *
 * ⚠️ 每条的「可证伪」写法见各自注释 —— T05 变异验证会逐条把它打红（见设计 §4 T05）。
 */





check("★ P4 工具栏接线：两平台都用共用壳（AccountWorkbench → AccountToolbar + AccountTable），且壳内无平台判断", () => {
  /* ★ 2026-10-10 变更：`<AccountToolbar>` / `<AccountTable>` 的**调用点**从两个页面
     移进了共享容器 `AccountWorkbench`（本次「用原型统一两平台」的收敛动作）。
     断言因此分两层，证伪能力不变：
       ① 两个页面都**必须**用 `AccountWorkbench`（页面不再自己摆工具栏/列表）；
       ② 容器里**必须**同时调用 `AccountToolbar` 与 `AccountTable`（否则页面等于没有工具栏/表格）。
     变异：任一侧页面改回手写工具栏 ⇒ ① 变红；容器里删掉 `<AccountTable>` ⇒ ② 变红。 */
  const WORKBENCH = "src/components/account-workbench.tsx";
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    if (!/<AccountWorkbench\b/.test(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 没有用 \`AccountWorkbench\`（工具栏/列表不该由页面自己摆）`);
    }
  }
  const shell = readCode(WORKBENCH);
  for (const [tag, why] of [
    ["<AccountToolbar\\b", "工具栏"],
    ["<AccountTable\\b", "表格视图"],
  ]) {
    if (!new RegExp(tag).test(shell)) {
      throw new Error(`AccountWorkbench 没有调用 ${why} —— 共用容器必须自己渲染工具栏与表格`);
    }
  }
  /* 共用壳里**禁止**出现 `platform === ...` —— 平台差异一律走 `AccountListConfig`（数据）/
     `columns`（数据）/ `children`（插槽）。出现平台分支 = 合并过度，应退回「两份 + 抽片段」。 */
  for (const rel of [
    "src/components/account-toolbar.tsx",
    "src/components/account-table.tsx",
    WORKBENCH,
  ]) {
    const code = readCode(rel);
    if (/\bplatform\s*===|\bplatform\s*:/.test(code)) {
      throw new Error(`${path.basename(rel)} 出现平台判断 —— 差异应走数据 / 插槽`);
    }
  }
  return "2 页接线 AccountWorkbench · 容器含工具栏+表格 · 3 壳无平台分支";
});

check("★ 两平台工具栏**控件集一致**（Trae 不得再有 WB / 原型都没有的「分组筛选」下拉）", () => {
  /* ★ 2026-10-10 用户要求「需要和 workbuddy 一样的交互」（圈了整个工具栏）。
     实测两个工具栏的**唯一控件集差异** = Trae 独有的「分组**筛选**」下拉
     （`全部账号（N）` / 未分组 / 各分组）—— 它把工具栏挤成两行，且 WB 与原型都没有这个控件。
     ⇒ 删除（连同 `groupFilter` / `groupFiltered` / `UNGROUPED` 三个状态与四条文案）。
     分组信息未丢：卡片上仍有分组标签，`group = "group"` 仍能按分组**分桶**。
     变异：把那个下拉加回来（重新引入 `groupFilter`）⇒ 本条变红。

     ⚠️★ 2026-10-12 二次修订：工具栏**不再有任何平台专属插槽** —— `toolbarExtra` /
     `secondaryActions` 连同「⋯」溢出菜单一起删除（用户要求「合并到添加账号的右侧弹出栏内，
     外面那枚菜单不用存在了」）⇒ 本条改成钉「两页都**没有**插槽 + 两页都用**同一个**抽屉」。
     变异：给某一页加回 `toolbarExtra` ⇒ 本条变红。 */
  const trae = readCode(TRAE_PAGE);
  for (const gone of ["groupFilter", "groupFiltered", "UNGROUPED"]) {
    if (trae.includes(gone)) {
      throw new Error(
        `Trae 页又出现 \`${gone}\` —— 工具栏多出 WorkBuddy / 原型都没有的控件（两平台工具栏必须一致）`,
      );
    }
  }
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    for (const gone of ["toolbarExtra", "secondaryActions"]) {
      if (code.includes(gone)) {
        throw new Error(
          `${path.basename(rel)} 又给工具栏传了 \`${gone}\` —— 工具栏已无平台插槽，入口应进「添加账号」抽屉`,
        );
      }
    }
    /* 两平台必须渲染**同一个**抽屉（同一组件、同一套槽位），差异只走数据。 */
    if (!/<AddAccountDrawer/.test(code)) {
      throw new Error(`${path.basename(rel)} 没有渲染「添加账号」抽屉`);
    }
    if (!code.includes("labels={{")) {
      throw new Error(`${path.basename(rel)} 的「添加账号」抽屉缺 \`labels={{\``);
    }
    /* ★ 2026-10-23：抽屉的 `moreTools`「更多操作」分区已**整块删除**
       （开关归设置页、批量动作归批量条、刷新归页头 / 批量条）⇒ 改反向断言。 */
    for (const gone of ["moreTools", "DrawerTool", "ToolRow"]) {
      if (code.includes(gone)) {
        throw new Error(
          `${path.basename(rel)} 又给抽屉塞了 \`${gone}\` —— 抽屉只保留添加方式与粘贴凭据`,
        );
      }
    }
  }
  /* ★ 2026-10-12（用户「回收站放出来」）：常驻控件必须**两页都注入** ——
     只给一页加就会出现「同一个控件在一个平台有、另一个没有」。 */
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    if (!code.includes("onOpenRecycleBin={")) {
      throw new Error(`${path.basename(rel)} 没有注入常驻控件 \`onOpenRecycleBin={\``);
    }
  }
  return "Trae 已无分组筛选下拉 · 两页无平台插槽 · 两页同抽屉（无 moreTools）+ 同常驻控件";
});

check("★ 账号页工具栏 = 原型一行 + 一枚常驻控件（搜索/排序/分组/视图/回收站/全选/主操作，**无「⋯」**）", () => {
  /* ★ 2026-10-12 用户要求「1:1 还原」原型账号页。原型 `viewAccounts`
     （`buddy-switch-prototype.html:2406-2429`）的工具栏在 1440px 下是**一行 56px**，控件只有：
       搜索(`label.field.search`) · 排序(`label.field` + 「排序」前缀) · 分组(同) ·
       视图 `.seg`(**纯图标**) · `[grow]` · 全选(`btn ghost sm` **文字按钮**) · `+ 添加账号`(`btn primary`)
     ⚠️★ 2026-10-12 二次修订：本仓原先把多出来的 8 个入口收在一枚「⋯」溢出菜单里；
     用户要求「合并到添加账号的右侧弹出栏内，外面那枚菜单不用存在了」⇒ 「⋯」**整块删除**，
     内容改由 `AddAccountDrawer` 承载（见下一条门禁）。本条因此**反向**钉住：
     工具栏里**不得**再有溢出菜单，也**不得**再有平台专属插槽 —— 那是它当初存在的唯一理由。
     变异：把「⋯」加回来 / 给工具栏加回 `children` 插槽 ⇒ 本条变红。 */
  const tb = readCode("src/components/account-toolbar.tsx");
  // ① 搜索框 = 原型 `label.field`：图标与输入在**同一个字段**里（不是「图标绝对定位 + `pl-8`」）。
  if (!/<label[^>]*flex h-8[^>]*>\s*<Search/.test(tb)) {
    throw new Error("搜索框不是原型 `label.field` 结构（图标应在字段内，而非绝对定位）");
  }
  if (!/border-0 bg-transparent p-0/.test(tb)) {
    throw new Error("字段内的 input 不是无边框 / 透明（原型 `.field input` 自身无边框）");
  }
  // ② 排序 / 分组：字段里**先写前缀文字**再跟下拉（原型 `label.field` 是「排序 <select>」）。
  for (const k of ["shared.toolbar.sort", "shared.toolbar.group"]) {
    if (!tb.includes(`t("${k}")`)) throw new Error(`排序 / 分组字段缺少前缀文字「${k}」`);
  }
  // ③ 视图切换 = **纯图标**（原型 `.seg button` 里只有 `ICON.grid` / `ICON.list`）。
  if (/<LayoutGrid className="size-4" \/>\s*\{t\("shared\.toolbar\.viewCard"\)\}/.test(tb)) {
    throw new Error("视图切换按钮又带上了文字 —— 原型 `.seg button` 里只有图标");
  }
  if (!/aria-label=\{t\("shared\.toolbar\.viewCard"\)\}/.test(tb)) {
    throw new Error("视图切换按钮丢了无障碍名（文字拿掉后必须靠 aria-label / title 承担）");
  }
  // ④ 全选 = `btn ghost sm` **文字按钮**，不是「勾选框 + 文字」。
  if (/<Checkbox/.test(tb)) {
    throw new Error("工具栏又用回勾选框 —— 原型是 `btn ghost sm` 文字按钮");
  }
  if (!/aria-pressed=\{selection\.allSelected\}/.test(tb)) {
    throw new Error("全选按钮没有 `aria-pressed`（勾选态现在由它承担）");
  }
  // ⑤ ★ 工具栏里**不得**再有溢出菜单 / ReactNode 平台插槽（入口已搬进「添加账号」抽屉）。
  for (const gone of ["Ellipsis", "DropdownMenu", "shared.toolbar.moreAria", "children", "secondaryActions"]) {
    if (tb.includes(gone)) {
      throw new Error(`工具栏又出现 \`${gone}\` —— 溢出菜单已删除，入口应进「添加账号」抽屉`);
    }
  }
  // ⑥ ★ 一枚**常驻**控件必须存在（用户要求「回收站放出来」），且必须是
  //    **结构化 prop**（不是 ReactNode 插槽 —— 那种槽位正是上一轮删掉的东西）。
  if (!tb.includes("onOpenRecycleBin?:")) {
    throw new Error("工具栏缺常驻控件的结构化 prop `onOpenRecycleBin?:`");
  }
  //    回收站按 prop 有无条件渲染（不传就不画，避免出现点不动的死按钮）。
  if (!/\{onOpenRecycleBin \? \(/.test(tb)) throw new Error("回收站按钮不是按 `onOpenRecycleBin` 条件渲染");
  //    ⚠️ 图标钮必须 **34px**：`size-9`（36px）会成为行内最高子件 ⇒ 工具栏 `58` 而不是原型的 `56`
  //    （实测 36 + 20 padding + 2 border = 58；34 + 20 + 2 = 56）。
  if (tb.includes("size-9")) {
    throw new Error("工具栏里的常驻图标钮用了 `size-9`（36px）—— 会把工具栏顶到 58，原型是 56");
  }
  // ⑦ 顺序 = 「视图 → 回收站 → grow → 全选 → 主操作」（原型右侧只有后两者）。
  const iGrow = tb.indexOf('className="grow"');
  const iAll = tb.indexOf("selection.allSelected");
  const iAdd = tb.indexOf("addAction ? (");
  const iRecycle = tb.indexOf("{onOpenRecycleBin ?");
  if (!(iRecycle > 0 && iRecycle < iGrow && iGrow < iAll && iAll < iAdd)) {
    throw new Error("工具栏顺序不是「回收站 → grow → 全选 → 主操作」");
  }
  // ⑧ 主操作 = 原型 `.btn`（内边距 13px；`Button` 对带图标者默认收到 11px，必须补回来）。
  if (!/has-\[>svg\]:px-\[13px\]/.test(tb)) {
    throw new Error("主操作内边距不是原型 `.btn` 的 13px");
  }
  return "搜索=label.field · 排序/分组带前缀 · 视图纯图标 · 回收站常驻 · 全选=ghost 按钮 · 无溢出菜单 · 主操作 13px";
});

check("★「添加账号」抽屉 = 添加方式 + 粘贴凭据（三平台同构 · 不再承载「更多操作」）", () => {
  /* ## 沿革
   *
   * 2026-10-12 用户要求「把工具栏「⋯」的内容合并到添加账号的右侧弹出栏内」⇒ 当时落成
   * 抽屉里的 `moreTools`「更多操作」分区（WB / Trae 各 4 行，键序一致）。
   *
   * ★ 2026-10-23 用户要求**整块删除** —— 理由不是「不好看」，而是**职责重叠**：
   *   - 自动签到 / 自动旅行 / 跳过已签到：**设置页**已有等价开关，两处各一份必然打架；
   *   - 导出：**批量条**已有「导出所选」；
   *   - 「签到并刷新全部账号积分」：与「一键刷新」「批量刷新」构成第三套刷新语义。
   *
   * ⇒ 抽屉现在只有两段：① 添加方式卡（基础三张 + 平台专属 `extraOptions`）② 未装客户端提示。
   *   本条因此**反向**钉住，防止入口被塞回来：
   *     ① 抽屉、WB 页、Trae 页、Qoder 页**都不得**出现 `moreTools` / `DrawerTool` / `ToolRow`；
   *     ② 抽屉仍必须渲染 `extraOptions`（平台专属的额外添加方式，如 Trae 的「粘贴 JWT」）；
   *     ③ 三页都必须接 `extraOptions`，且文案键 `shared.addDrawer.moreTools` 已删除、不得回潮。
   *   变异：给任一页加回 `moreTools={...}`，或把 `ToolRow` 加回抽屉 ⇒ 本条变红。 */
  const QODER_PAGE = "src/pages/QoderAccountsPage.tsx";
  const GONE = ["moreTools", "DrawerTool", "ToolRow"];
  const drawer = readCode("src/components/add-account-drawer.tsx");
  if (!/\{extraOptions\?\.map\(/.test(drawer)) throw new Error("抽屉没有渲染平台专属的 extraOptions");
  for (const gone of GONE) {
    if (drawer.includes(gone)) {
      throw new Error(`抽屉里又出现了 \`${gone}\` —— 「更多操作」分区已整块删除`);
    }
  }
  for (const rel of [WB_PAGE, TRAE_PAGE, QODER_PAGE]) {
    const code = readCode(rel);
    for (const gone of GONE) {
      if (code.includes(gone)) {
        throw new Error(
          `${path.basename(rel)} 又给抽屉塞了 \`${gone}\` —— 开关归设置页、批量动作归批量条、刷新归页头 / 批量条`,
        );
      }
    }
    /* 抽屉的文案键随分区一起删除：回潮即说明入口要被塞回来。 */
    if (code.includes("shared.addDrawer.moreTools")) {
      throw new Error(`${path.basename(rel)} 仍在引用已删除的 \`shared.addDrawer.moreTools\``);
    }
  }
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    if (!readCode(rel).includes("extraOptions={")) {
      throw new Error(`${path.basename(rel)} 丢了 \`extraOptions\` —— 平台专属添加方式不该消失`);
    }
  }
  if (readCode("src/locales/domains/shared.zh.ts").includes("shared.addDrawer.moreTools")) {
    throw new Error("`shared.addDrawer.moreTools` 文案键又回到词表 —— 分区已删除，键应一并删除");
  }
  if (readCode("src/locales/domains/shared.en.ts").includes("shared.addDrawer.moreTools")) {
    throw new Error("`shared.addDrawer.moreTools` 文案键又回到英文词表 —— 分区已删除，键应一并删除");
  }
  return "抽屉只保留添加方式 + 粘贴凭据 · 三页无 moreTools/DrawerTool/ToolRow · 文案键已删 · extraOptions 仍在";
});

check("★ Qoder 账号页 = 原型工作台同构（工具栏一行 + 卡开抽屉 + 备注在抽屉 · 第三平台不另起炉灶）", () => {
  /* 原型的账号页是**平台无关**的（`viewAccounts` / `accountCard` / `drawerAccount`：
     工具栏一行 + 卡点击开详情 + 备注在抽屉里编辑），三个平台的差异只在数据。
     Qoder 必须复用共享壳，而不是再写一版自建卡片。
     变异：把 Qoder 页退回「自建卡片 / 无工具栏 / 备注内联在卡上」⇒ 本条变红。 */
  const page = readCode("src/pages/QoderAccountsPage.tsx");
  // ① 复用共享工作台，且原型 `viewAccounts` :2406-2429 的控件全部接线
  const wi = page.indexOf("<AccountWorkbench");
  if (wi < 0) throw new Error("Qoder 账号页没有复用 AccountWorkbench");
  for (const anchor of [
    "query={",
    "sortOptions={",
    "groupOptions={",
    "onViewChange={",
    "addAction={{",
    "selection={{",
    "buckets={",
    "columns={",
    "renderCard={",
    "onOpenRow={",
    "onToggleSelect={",
  ]) {
    if (!page.slice(wi).includes(anchor)) {
      throw new Error(`Qoder 工作台缺 \`${anchor}\`（原型工具栏 / 列表不全）`);
    }
  }
  // ② 卡点击 → 共享详情抽屉；备注编辑在抽屉里接线（卡上不得再出现就地编辑）
  if (!/AccountDetailDrawer/.test(page)) throw new Error("Qoder 没有共用详情抽屉");
  if (!/onSaveRemark=/.test(page) || !/autoEditRemark=/.test(page)) {
    throw new Error("抽屉没有备注编辑接线（原型：编辑备注 → 抽屉内就地编辑）");
  }
  const card = readCode("src/components/qoder/qoder-account-card.tsx");
  if (/RemarkField|<Input/.test(card)) {
    throw new Error("Qoder 卡又出现就地备注编辑 —— 备注归抽屉（原型：「点账号卡打开抽屉即可操作」）");
  }
  if (!/onOpenDetail/.test(card)) throw new Error("Qoder 卡没有整卡点击开详情");
  // ③ 添加抽屉 = 原型方式卡机制下的**能力子集**。
  //   ★ 2026-10-15：OAuth 设备授权与导入备份已落地（后端 + 命令 + 弹层全在）⇒ 基础三张卡
  //   **全部**渲染。这条断言因此从「只许 local」反转为「三条都要在」—— 它编码的是
  //   「渲染的方式必须真的能用」，实现补齐后必须同步，否则护栏会反过来锁住功能。
  if (!/ways=\{\["oauth", "local", "backup"\]\}/.test(page)) {
    throw new Error("Qoder 添加抽屉没有渲染全部三种基础方式（OAuth / 本机导入 / 导入备份均已落地）");
  }
  if (!/paste-pat/.test(page)) throw new Error("Qoder 添加抽屉缺「粘贴 PAT」的 extraOption");
  if (!/QoderOAuthDialog/.test(page)) throw new Error("Qoder 添加抽屉的 OAuth 卡没有接线到弹层（假控件）");
  // ④ 批量条出**已实现**的动作：删除 + 签到 + 刷新（只读下拉）+ 导出。
  //    续期凭据入口已移除（凭据不在界面上展示/操作）。
  for (const anchor of ["onDelete:", "onCheckin:", "onRefreshPart:", "onExport:"]) {
    if (!page.includes(anchor)) {
      throw new Error(`Qoder 批量条缺 \`${anchor}\` 接线（对应后端命令已存在）`);
    }
  }
  // ⑤ 删除是**软删除**：单删 + 批删都必须走确认弹层；且文案必须如实说「可恢复」，
  //   并给回收站入口（有恢复路径却没入口 = 假承诺）。
  if (!/pendingDelete/.test(page) || !/batchDeleteOpen/.test(page)) {
    throw new Error("Qoder 删除没有确认弹层（软删除也必须先确认）");
  }
  if (!/RecycleBinSheet/.test(page) || !/onOpenRecycleBin=/.test(page)) {
    throw new Error("Qoder 有回收站却没有入口（onOpenRecycleBin / RecycleBinSheet 缺一）");
  }
  const zh = stripComments(fs.readFileSync(path.join(ROOT, "src/locales/domains/qoderPages.zh.ts"), "utf8"));
  if (/永久删除，没有回收站/.test(zh)) {
    throw new Error("Qoder 删除文案仍写「永久删除，没有回收站」—— 已是软删除，文案在谎报");
  }
  if (!/回收站/.test(zh)) {
    throw new Error("Qoder 删除文案没有提到回收站（软删除必须告知可恢复）");
  }
  return "工作台同构 · 备注在抽屉 · 添加方式三张全在 · 批量四动作 · 软删除 + 回收站入口";
});

check("★ Qoder 程序位 id 必须与**凭据来源 id 同源**（一事实一 id）", () => {
  /* 真机实测踩到的缺陷（2026-10-15）：`switch.rs` 里 `QoderProgram::Desktop.as_str()`
     返回 `"desktop"`，而 `profile.rs` 的 `KIND_DESKTOP` 是 `"desktop-app"`。
     两套 id 让 `program_status_for` 按 `"desktop"` 去查来源表**永远落空** ——
     真机表现是「桌面版明明登着，界面却显示未检测到」。单测测不到：两边各自都自洽。

     ⇒ 这条护栏扫的是**是否引用了同一个常量**，而不是「值对不对」：
     写死字符串字面量就红（哪怕这次值恰好对），因为下次改一处就会再次分叉。

     变异：把 `as_str` 的 `super::profile::KIND_DESKTOP` 换回 `"desktop-app"` 字面量 ⇒ 本条变红。 */
  const sw = readCode("crates/buddy-switch-core/src/modules/qoder/switch.rs");
  const prof = readCode("crates/buddy-switch-core/src/modules/qoder/profile.rs");
  const m = /pub fn as_str\(self\) -> &'static str \{([\s\S]*?)\n    \}/.exec(sw);
  if (!m) throw new Error("找不到 `QoderProgram::as_str`");
  if (!/profile::KIND_DESKTOP/.test(m[1]) || !/profile::KIND_CLI/.test(m[1])) {
    throw new Error("`QoderProgram::as_str` 没有引用 `profile::KIND_*` —— 又出现了两套 id");
  }
  if (/=>\s*"desktop"|=>\s*"cli"/.test(m[1])) {
    throw new Error("`QoderProgram::as_str` 里写死了字面量 —— 必须与 `profile::KIND_*` 同源");
  }
  if (!/pub const KIND_DESKTOP/.test(prof) || !/pub const KIND_CLI/.test(prof)) {
    throw new Error("`profile::KIND_DESKTOP` / `KIND_CLI` 不再是 pub —— 同源关系断了");
  }
  return "程序位 id = 凭据来源 id（引用同一常量）· 无字面量分叉";
});

check("★ Qoder 签到结果**三档**：「通道未开放」既不算成功、也不进重试桶（issue #46 的 D 项）", () => {
  const page = stripComments(fs.readFileSync(path.join(ROOT, "src/pages/QoderAccountsPage.tsx"), "utf8"));
  /* ⚠️ 2026-11-19：`runCheckin` 的结果项从 `outcome` 改名为 `claim`（worker 现在返回
     `{result} | {error}`，为了把失败原因带进 toast）⇒ 断言**不绑定局部变量名**，
     只要求「`disabled` 走独立分支并进第三个桶」。 */
  const disabledBranch = page.match(
    /else if \([\w.]*\.disabled\)\s*(?:\{[^}]*\}|[\w.]*disabled\.push\(item\);)/,
  );
  if (!disabledBranch) {
    throw new Error("`runCheckin` 没有把 `disabled` 单独成档 —— 未开放会被混进成功或失败");
  }
  if (!/disabled\.push\(item\)/.test(disabledBranch[0]) || /failed\.push/.test(disabledBranch[0])) {
    throw new Error("`disabled` 必须只进第三个桶（`disabled.push`），不能进 `failed`");
  }
  if (!/skippedNames: checkinResult\.disabled\.map/.test(page)) {
    throw new Error("第三档没有透传给结果条（`skippedNames`）");
  }
  /* 后端那一侧：`Disabled` 必须回 `ok:false`（上游 409 不携带幂等语义）。 */
  const core = readCode("crates/buddy-switch-core/src/modules/qoder/checkin.rs");
  if (!/fn disabled_claim_response/.test(core)) {
    throw new Error("core 没有 `disabled_claim_response`（未开放那一档的纯函数）");
  }
  const response = core.match(/pub fn disabled_claim_response[\s\S]*?\n}/);
  if (!response || !/"ok":\s*false/.test(response[0])) {
    throw new Error("`disabled_claim_response` 必须回 `ok:false` —— 回 `ok:true` 就是谎报成功");
  }
  /* 反向也钉住：「今日已签」是**真成功**，不能跟着一起被改成 false。 */
  const already = core.match(/pub fn already_claim_response[\s\S]*?\n}/);
  if (!already || !/"ok":\s*true/.test(already[0])) {
    throw new Error("`already_claim_response` 必须回 `ok:true` —— 「今日已签」是真成功");
  }
  return "三档分流 · 未开放回 ok:false · 已签回 ok:true · 透传 skippedNames";
});

check("★ 签到结果条：不传 `skippedNames` ⇒ 渲染与加这个 prop 之前**逐字一致**（WB / Trae 复用方零影响）", () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  /* `useT` 直接回 key（不查词表）⇒ 断言只认「走了哪一档」，不依赖任何文案。 */
  const stubs = {
    react: React,
    "lucide-react": new Proxy({}, { get: (_t, name) => stubComponent(String(name)) }),
    "@/components/account-card": {
      AVATAR_TEXT_CLASS: "",
      accountInitials: (name) => String(name).slice(0, 1),
      avatarTone: () => "",
    },
    "@/components/ui/badge": { Badge: stubComponent("Badge") },
    "@/components/ui/button": { Button: stubComponent("Button") },
    "@/components/ui/skeleton": { Skeleton: stubComponent("Skeleton") },
    "@/lib/i18n": { useT: () => (key, vars) => (vars ? `${key}:${JSON.stringify(vars)}` : key) },
    "@/lib/use-refresh-action": { useRefreshAction: () => ({ busy: false, run: (fn) => fn() }) },
    "@/lib/utils": { cn: (...parts) => parts.filter(Boolean).join(" ") },
  };
  const { CheckinResultBar } = loadUsageComponent("src/components/account-list-parts.tsx", stubs);
  const base = { okCount: 2, failedNames: ["账号A"], onRetry: () => {}, onDismiss: () => {} };

  // ① 旧用法（不传第三档）：仍是「成功/失败」两档，且**不出现**第三档词条。
  const legacyFail = renderToStaticMarkup(React.createElement(CheckinResultBar, base));
  const legacyOk = renderToStaticMarkup(
    React.createElement(CheckinResultBar, { ...base, failedNames: [] }),
  );
  if (legacyFail.includes("shared.checkinResult.summary4")) {
    throw new Error("不传 skippedNames 却走了三档词条 —— WB / Trae 的界面会被改写");
  }
  if (legacyFail.includes("shared.checkinResult.skippedNames")) {
    throw new Error("不传 skippedNames 却渲染了「通道未开放」说明");
  }
  if (legacyOk.includes("shared.checkinResult.summary4")) {
    throw new Error("全成功时不该用三档词条");
  }
  // ② 传第三档：走 `summary4` + `skippedNames`，且**没有**重试出口（重试永远无效）。
  const threeTier = renderToStaticMarkup(
    React.createElement(CheckinResultBar, {
      ...base,
      failedNames: [],
      skippedNames: ["账号B"],
      onRetry: undefined,
    }),
  );
  if (!threeTier.includes("shared.checkinResult.summary4")) {
    throw new Error("传了 skippedNames 却没用三档汇总词条");
  }
  if (!threeTier.includes("shared.checkinResult.skippedNames")) {
    throw new Error("传了 skippedNames 却没有「未开放」账号说明");
  }
  if (threeTier.includes("shared.checkinResult.retryFailed")) {
    throw new Error("「未开放」不该给出「重试失败项」出口（重试永远不会成功）");
  }
  return "两档路径逐字不变 · 三档路径用 summary4/skippedNames · 未开放不给重试出口";
});

check("★ Qoder 删除端点必须走**软删除**（core 有对的函数 ≠ 命令面接对了）", () => {
  /* 真机实测踩到的缺陷（2026-10-15）：`qoder/trash.rs` 写得好好的、单测全绿，
     但两个宿主的 `/accounts/delete` handler 仍调 `account::remove_account_for`（硬删）
     ⇒ 删除返回 `{ok:true}`、账号离开 live、**回收站里一条都没有** ⇒ 账号凭空消失、不可恢复。
     单测测的是 `trash_account_for` 本体，**测不到命令面接错了哪个函数** —— 所以这条护栏
     扫的是**调用点**，不是实现。

     变异：把任一宿主的删除 handler 改回硬删函数 ⇒ 本条变红。 */
  const server = readCode("crates/buddy-switch-server/src/api.rs");
  const commands = readCode("src-tauri/src/commands.rs");
  const accountRs = readCode("crates/buddy-switch-core/src/modules/qoder/account.rs");
  for (const [name, source] of [["server/api.rs", server], ["commands.rs", commands]]) {
    if (!/qoder::trash::trash_account_for/.test(source)) {
      throw new Error(`${name} 的 Qoder 删除没有走 \`qoder::trash::trash_account_for\`（软删除）`);
    }
    if (/qoder::account::remove_account_for/.test(source)) {
      throw new Error(`${name} 仍在调 Qoder 硬删除（回收站会静默丢数据）`);
    }
  }
  // 硬删函数必须**不存在**（留着它就留了一条「再次接错」的路）。
  if (/fn remove_account_for/.test(accountRs)) {
    throw new Error("qoder/account.rs 又出现了硬删除函数 —— 软删除是唯一删除路径");
  }
  return "两宿主删除端点 = trash_account_for · 硬删函数已删 · 唯一不可逆步 = purge";
});

check("★ 卡片栅格不得用 `items-start`（同行卡片必须等高，原型 `.grid` 默认 stretch）", () => {
  /* 原型 `.grid { display:grid; gap:12px }`（`buddy-switch-prototype.html:242`）**没有**
     `align-items` ⇒ 默认 `stretch` ⇒ 同一行卡片**等高**，页脚自然落在底部对齐。
     实测加 `items-start` 时同行卡片高度 406/381/361（差 45px），用户直接看出「卡片有些大有些小」。
     变异：给栅格加回 `items-start` ⇒ 本条变红。 */
  const shell = readCode("src/components/account-workbench.tsx");
  const grid = /className="grid[^"]*"/.exec(shell);
  if (!grid) throw new Error("AccountWorkbench 找不到卡片栅格");
  if (/\bitems-start\b/.test(grid[0])) {
    throw new Error(`卡片栅格带了 \`items-start\`（${grid[0]}）—— 同行卡片会不等高（原型默认 stretch）`);
  }
  if (!/min-\[1101px\]:grid-cols-3/.test(grid[0])) {
    throw new Error("卡片栅格不是原型 `.g3` 的三列断点（min-[1101px]:grid-cols-3）");
  }
  return "栅格 stretch（同行等高）· 三列断点与原型一致";
});

check("★ 徽章图标必须用**后代**选择器 `[&_svg]`（用 `[&>svg]` 会失配并堆叠成两行）", () => {
  /* `Badge` 为了「长文本出省略号」把 children 包进了内层 `truncate` span
     ⇒ 图标**不再**是 `Badge` 的直接子级。若用 `[&>svg]:size-[11px]`：
       ① 选择器失配 ⇒ 图标回到 lucide 默认 16px；
       ② Tailwind preflight 给 `svg` 设了 `display:block`，内层 span 又是 block
          ⇒ 图标与文字**上下堆叠成两行**（实测内层 33px），塞进 `h-5`（内容区 18px）
          被 `overflow-hidden` **硬裁 13px** —— 用户看到「徽章里的图标/文字被切掉」。
     ⇒ 必须同时有 `[&_svg]:size-…` 与 `[&_svg]:inline`（抵消 preflight 的 block）。
     变异：把 `[&_svg]` 改回 `[&>svg]` ⇒ 本条变红（实测 scrollHeight 25 > clientHeight 18）。 */
  const badge = readCode("src/components/ui/badge.tsx");
  if (/\[&>svg\]/.test(badge)) {
    throw new Error("Badge 用了 `[&>svg]` —— 图标在内层 truncate span 里，选择器会失配（图标变 16px 且堆叠被裁）");
  }
  if (!/\[&_svg\]:size-\[11px\]/.test(badge)) {
    throw new Error("Badge 缺少 `[&_svg]:size-[11px]` —— 原型 `.badge` 的图标是 11px");
  }
  if (!/\[&_svg\]:inline/.test(badge)) {
    throw new Error("Badge 缺少 `[&_svg]:inline` —— preflight 的 `svg{display:block}` 会让图标与文字堆叠成两行");
  }
  return "后代选择器 + 11px + inline（不堆叠、不被裁）";
});

check("★ Trae「当前登录」必须**逐程序位**判定（用区域去查 logins 会永远查不到）", () => {
  /* ★ 2026-10-10 修的真实缺陷：`logins` 的键是**程序位标识**
     （`trae_work` / `trae_cn` / `global` / `global_trae_code`），而 `variant` 是**区域**
     （`cn` / `global`）。原实现写 `logins[variant]` ⇒ 只有「区域名恰好等于某个程序位标识」
     时才能查到 —— 国际版有个程序位就叫 `global`，那边**碰巧**正常；
     **国内版两个程序位叫 `trae_work` / `trae_cn`，永远查不到**
     ⇒ 国内版作用域下没有任何一张卡会亮「当前登录」（实测复现）。
     正解：`programsFor(account).some(p => p.current)`，与 WorkBuddy 卡片同一口径。
     变异：把判定改回 `logins[variant]` ⇒ 本条变红。 */
  const code = readCode(TRAE_PAGE);
  if (/logins\[\s*variant\s*\]/.test(code)) {
    throw new Error(
      "Trae 页用 `logins[variant]`（区域）查登录态 —— 键是程序位标识，国内版永远查不到「当前登录」",
    );
  }
  if (!/function isCurrentAccount\(/.test(code)) {
    throw new Error("缺少 `isCurrentAccount` —— 卡片 / 表格 / 抽屉的「当前登录」必须共用同一判定");
  }
  const uses = (code.match(/isCurrentAccount\(/g) || []).length;
  if (uses < 4) {
    throw new Error(`\`isCurrentAccount\` 只被用了 ${uses} 次 —— 卡片 / 表格行 / 抽屉 / 定义处应≥4`);
  }
  return "逐程序位判定 · 卡片/表格/抽屉共用";
});

check("★ P4 排序选项按平台数据：三平台统一为 priority / name（无 expiry / recent）", () => {
  /* 原规则（决策 #3）：某排序键在当前平台无数据支撑就不渲染该选项。
     ★ 2026-10-28：移除 WB「最近使用」与 Qoder「最近更新」排序 ⇒ 统一 priority / name。
     ★ 凭据到期展示与排序已移除（2026-12）：`expiry` 排序键一并删除，三平台都不再出现。
     变异：任一页把 recent 或 expiry 加回 availableSorts ⇒ 本条变红。 */
  const pages = [
    ["WB", WB_PAGE],
    ["Trae", TRAE_PAGE],
    ["Qoder", "src/pages/QoderAccountsPage.tsx"],
  ];
  const found = [];
  for (const [name, rel] of pages) {
    const match = readCode(rel).match(/availableSorts:\s*\[[^\]]*\]/);
    if (!match) throw new Error(`${name} 页找不到 availableSorts`);
    const list = match[0];
    if (/["']recent["']/.test(list)) {
      throw new Error(`${name} 的 availableSorts 含 recent —— 三平台统一为 priority / name`);
    }
    if (/["']expiry["']/.test(list)) {
      throw new Error(`${name} 的 availableSorts 含 expiry —— 凭据到期展示与排序已移除`);
    }
    for (const key of ["priority", "name"]) {
      if (!new RegExp(`["']${key}["']`).test(list)) {
        throw new Error(`${name} 的 availableSorts 缺 ${key} —— 三平台排序键应一致`);
      }
    }
    found.push(`${name} ${list.replace(/availableSorts:\s*/, "= ")}`);
  }
  return found.join(" · ");
});

check("★ P4 分组选项按平台数据：两页都有 group（WB 有 groupName，Trae 有 groupId）", () => {
  /* 原规则：WB 的 `AccountMeta` 无分组字段 ⇒ availableGroups 不含 group。
     ★ 2026-10-10 变更：后端为 `AccountMeta` 记录了 `groupName`（自由文本，缺省 = 未分组）
     ⇒ WB 也可「按自定义组」分组，故 availableGroups **必须**含 group。Trae 原本就有 groupId。
     变异：删掉任一侧的 group ⇒ 本条变红。 */
  const wb = readCode(WB_PAGE).match(/availableGroups:\s*\[[^\]]*\]/);
  const trae = readCode(TRAE_PAGE).match(/availableGroups:\s*\[[^\]]*\]/);
  if (!wb || !trae) throw new Error("找不到 availableGroups");
  if (!/["']group["']/.test(wb[0])) {
    throw new Error("WB 的 availableGroups 缺 group —— 后端已记录 groupName（§1.5 更新）");
  }
  if (!/["']group["']/.test(trae[0])) {
    throw new Error("Trae 的 availableGroups 缺 group —— Trae 有 groupId（§1.6）");
  }
  return `WB ${wb[0].replace(/availableGroups:\s*/, "= ")} · Trae ${trae[0].replace(/availableGroups:\s*/, "= ")}`;
});

check("★ 卡片指标行口径：积分 + 临期 + 优先；今日用量不进卡、最近使用已移除（诚实实现仍共用）", () => {
  /* 参见 `AccountTokenTodayResponse` 的三条红线：缺席 ⇒ 「—」（**非 0**）；被裁剪 ⇒ 下界 `≥N`；
     真实 0 照常渲染。卡片与表格**必须**共用同一份实现，否则两处口径会漂移。
     变异：删掉 `formatTodayTokens` / 去掉 `≥` 或「—」分支 ⇒ 本条变红。

     ★ 2026-10-22 用户要求卡片瘦身（腾出 chips 行的空间给成长任务标签）：
       - 「今日用量」与「最近使用」**移出卡片**（前者的正式去处是用量统计页与详情抽屉的
         「今日 Token」指标块）；2026-10-26 用户判断「最近使用」意义不大 ⇒ **抽屉里也一并移除**
         （该字段此后只由后端记录，前端既不排序也不展示）；
       - 「临期积分」与「优先」两枚标签从 chips 行**移到指标行**，紧跟总积分。
     ⇒ 判据同步改成新契约，且仍能证伪：
       ① 指标行必须只由「积分」+ {@link expiringNote} + {@link priorityNote} 组成（且是文字）；
       ② 这三项的位置若被改回 chips 行（用户明确不要的形态）⇒ 红；
       ③ 今日用量若被塞回卡片（信息重复，且卡上不可比较）⇒ 红；
       ④ 「最近使用」若再回到卡片或抽屉 ⇒ 红（已按用户要求移除展示）。 */
  const card = stripComments(readCode("src/components/account-card.tsx"));
  if (!card.includes("wbAccounts.card.metric.credits")) {
    throw new Error("账号卡片指标行缺少「积分」项");
  }
  /* ① 指标行内容：积分 → 临期 → 优先（顺序即读法：先看还有多少，再看哪些要过期/是否优先号）。
     ⚠️ 2026-10-22 晚些时候（用户第二轮反馈）：临期/优先在该行里必须是**文字**，不是徽章 ——
     徽章与上一行 chips（已签到 / 任务 / 旅行）同高同底，两行会糊成一层，还与左边的
     积分数字「文字 vs 色块」不搭。变异：把 `<Badge>` 塞回指标行 ⇒ 本条变红。 */
  const metricsRow = /const metricsRow = \(([\s\S]{0,2600}?)\n  \);/.exec(card);
  if (!metricsRow) throw new Error("找不到 `metricsRow` —— 卡片指标行的唯一实现没了");
  const row = metricsRow[1];
  /* ★ 2026-10-23：积分那一段被抽成 `creditLine`（为了「可点时整段是 `<button>`、
     不可点时是 `<span>`」两种形态共用同一份内容）。因此这里接受两种写法：
     直接写 key，或经 `{creditLine}` / `{creditTrigger}`（带 tooltip 的包装）间接引用 ——
     后者要求被引用块里确实有 `creditLine`，否则「拿掉积分项」仍会变红（不给这条留空子）。 */
  const creditToken = row.includes("{creditLine}")
    ? "{creditLine}"
    : row.includes("{creditTrigger}")
      ? "{creditTrigger}"
      : null;
  const viaCreditLine = creditToken !== null;
  if (!viaCreditLine || !card.includes("wbAccounts.card.metric.credits")) {
    throw new Error("`creditLine` 里没有「积分」项 —— 指标行第一项必须是积分");
  }
  const parts = [creditToken, "{expiringNote}", "{priorityNote}"];
  for (const part of parts) {
    if (!row.includes(part)) throw new Error(`指标行缺少「${part}」（应为「积分 + 临期 + 优先」）`);
  }
  if (row.indexOf(parts[1]) > row.indexOf(parts[2])) {
    throw new Error("指标行里「临期」必须排在「优先」之前（先读到「哪些要过期」，再读到「优先号」）");
  }
  if (row.indexOf(parts[0]) > row.indexOf(parts[1])) {
    throw new Error("指标行里「积分」必须排在最前（先看还有多少，再看哪些要过期 / 是否优先号）");
  }
  if (/<Badge/.test(row)) {
    throw new Error("指标行里出现了徽章 —— 该行只允许文字（徽章留给 chips 行的状态标签）");
  }
  /* 两条文字各自的**唯一**字色分级：临期 = warning（要花掉的）、优先 = primary（规则相关）。
     变异：两边换成同一个色 / 改回 muted ⇒ 本条变红（读的时候区分不出来）。 */
  for (const [head, tone, label] of [
    ["const expiringNote", "text-warning", "临期"],
    ["const priorityNote", "text-primary", "优先"],
  ]) {
    const at = card.indexOf(head);
    if (at < 0) throw new Error(`找不到 \`${head}\` —— 指标行的「${label}」项没了`);
    if (!card.slice(at, at + 1200).includes(tone)) {
      throw new Error(`「${label}」缺少字色分级 \`${tone}\`（该行只靠字色区分轻重）`);
    }
  }
  /* ② 两枚标签不得退回 chips 行。 */
  const chips = /const statusChips = \(([\s\S]*?)\n  \);/.exec(card);
  if (!chips) throw new Error("找不到 `statusChips`");
  for (const part of ["expiringNote", "priorityNote"]) {
    if (chips[1].includes(part)) {
      throw new Error(`\`${part}\` 又回到了 chips 行 —— 2026-10-22 已移到指标行（紧跟积分）`);
    }
  }
  /* ③ 今日用量 / 最近使用**不得**回到卡片（各自的正式界面见文件头注释）。 */
  for (const key of ["wbAccounts.card.metric.todayTokens", "wbAccounts.card.metric.lastUsedTip"]) {
    if (card.includes(`"${key}"`)) {
      throw new Error(`账号卡片又渲染了「${key}」—— 今日用量在用量页/抽屉，最近使用已移除`);
    }
  }
  if (!/export function formatTodayTokens\(/.test(card)) {
    throw new Error("缺少 `formatTodayTokens` —— 卡片/表格的诚实口径必须共用一份实现");
  }
  const body = fnBody(card, "formatTodayTokens");
  if (!/"—"/.test(body)) throw new Error("`formatTodayTokens` 未把「缺席」渲染成「—」（会误显示成 0）");
  if (!/metric\.atLeast/.test(body)) throw new Error("`formatTodayTokens` 未把「网关被裁剪」渲染成下界「≥」");
  // ★ 双桶重叠披露（2026-10-15）：客户端与网关是**两条独立记录**，某个被统计的客户端
  // 被指向本网关时，同一请求会两处各记一次 ⇒ 合计**可能重复计数**。后端无 join 键、
  // 不做启发式去重，披露只能落在明细里：两侧都非零时必须带上说明。
  // 变异：删掉 `todayTokensOverlap` 分支（或换成不渲染）⇒ 本条变红。
  const breakdown = fnBody(card, "todayTokensBreakdown");
  if (!/metric\.todayTokensOverlap/.test(breakdown)) {
    throw new Error("`todayTokensBreakdown` 未披露双桶重叠 —— 两侧非零时同一请求可能被重复计数，只给数字就是误导");
  }
  if (!/export function todayTokensBreakdown\(/.test(card)) {
    throw new Error("缺少 `todayTokensBreakdown` —— 明细（客户端 / 网关分开）必须与 headline 同源");
  }
  /* ④ 「最近使用」已按用户要求移除展示（2026-10-26）：抽屉也不得再出现该行。
     2026-10-28 起该字段也不再参与排序（`recent` 排序项已删除）。变异：把行加回去 ⇒ 本条变红。 */
  const page = readCode(WB_PAGE);
  for (const key of ["wbAccounts.detail.lastUsed", "wbAccounts.detail.neverUsed"]) {
    if (page.includes(key)) {
      throw new Error(`详情抽屉又渲染了「${key}」—— 2026-10-26 已按用户要求移除（字段仅供排序）`);
    }
  }
  return "指标行=积分+临期+优先 · chips 行只留账号状态 · 今日用量不进卡 · 最近使用已从卡片与抽屉移除 · —/≥/重叠披露仍由共享实现承担";
});

check("★ 「今日 Token」命令两端接线：路由 + 调用 + 命令名 + 结果类型", () => {
  /* 新增的只读命令必须在**四处**对齐（否则 webui / 桌面端任一端会静默失效）：
     ROUTES 路由、`call()` 真实调用点、导出的调用函数名、返回类型定义。
     变异：删任一处（或改命令名）⇒ 本条变红。 */
  const api = readCode("src/lib/api.ts");
  if (!/get_account_token_today:\s*\{\s*method:\s*"GET"/.test(api)) {
    throw new Error("ROUTES 缺 `get_account_token_today`（webui 路由）");
  }
  if (!/call<AccountTokenTodayResponse>\(\s*"get_account_token_today"/.test(api)) {
    throw new Error('未用 `call<AccountTokenTodayResponse>("get_account_token_today")` 发起调用');
  }
  if (!/export function getAccountTokenToday\(/.test(api)) {
    throw new Error("缺少导出的 `getAccountTokenToday()` 调用函数");
  }
  if (!/interface AccountTokenTodayResponse/.test(readCode("src/lib/types.ts"))) {
    throw new Error("types.ts 缺 `AccountTokenTodayResponse` 结果类型");
  }
  return "route + call + 命令名 + 结果类型 四端齐备";
});

check("★ 列表与卡片同契约：今日用量与凭据列不进表；积分 / 状态列复用卡片实现", () => {
  /* ★ 2026-10-23：卡片指标行瘦身（2026-10-22 用户要求）后，表格仍挂着旧内容——
     「今日 Token」单独成列、积分列只给一个剩余数、状态列另写一套并列徽章。
     同一账号在卡片与列表里说法不同 ⇒ 本断言钉住「两边读同一份实现」：
       ① 「今日 Token」列与列头文案**不得**回来（用量在统计页 / 详情抽屉）；
       ② 积分列必须复用 `creditMetricValues`（当前/总额 + 到期口径与卡片同源），
          并带上卡片指标行的两项文字：最近到期（`nextExpiryLabel`）与优先（`priority`）；
       ③ 状态列必须复用卡片的三个徽章组件（状态互斥 / 成长任务 / 旅行），
          表格壳提供 `TooltipProvider`（后两者带 tooltip，Radix Root 必须在 provider 内）；
       ④ 2026-12：凭据到期展示与「凭据」列已移除（`CredentialExpiryMeta` 一并删除）——
          表格不得再出现 `credential` 列或凭据到期单元格；正常账号不展示任何凭据信息。
          账号格的当前徽标文案复用卡片的 `card.currentLogin`（「当前登录」），不再自造 `table.current`。
     变异：恢复今日 Token / 恢复凭据列 / 积分列改回 `totalRemaining` / 状态列另写一份 ⇒ 变红。 */
  const page = readCode(WB_PAGE);
  if (/key:\s*"todayTokens"/.test(page) || page.includes("wbAccounts.table.todayTokens")) {
    throw new Error("WB 账号表又挂上了「今日 Token」列 —— 卡片已移除，用量在统计页与详情抽屉");
  }
  if (/key:\s*"expiry"/.test(page) || page.includes("wbAccounts.table.expiry")) {
    throw new Error("WB 账号表又挂上了旧「到期」列 —— 凭据到期不再展示");
  }
  if (/key:\s*"credential"/.test(page) || /<CredentialExpiryMeta/.test(page)) {
    throw new Error("WB 账号表又挂上了「凭据」列 —— 凭据到期展示已移除，正常账号不展示凭据信息");
  }
  if (/export function CredentialExpiryMeta\(/.test(readCode("src/components/account-card.tsx"))) {
    throw new Error("`CredentialExpiryMeta` 已移除，不得从卡片导出凭据到期实现");
  }
  if (!page.includes('"wbAccounts.card.currentLogin"')) {
    throw new Error("账号格「当前登录」徽标未复用 `card.currentLogin` —— 卡片与列表用词会分叉");
  }
  if (page.includes("wbAccounts.table.current")) {
    throw new Error("`wbAccounts.table.current`（「当前」）已删除，请复用 `card.currentLogin`");
  }
  /* ★ 2026-11-10：展示层引入了 `displayCreditMap`（实时结果 ⊕ 上次成功读数）。
     断言只要求「积分列仍走 `creditMetricValues` 且以当前行为键」—— 允许两张同源表，
     但**不允许**单元格自己读 `totalRemaining` / 手拼到期文案。 */
  if (!/creditMetricValues\((?:displayCreditMap|creditMap)\[account\.id\]\)/.test(page)) {
    throw new Error("积分列未复用 `creditMetricValues` —— 当前/总额与到期口径会和卡片漂移");
  }
  /* ★ 2026-10-23：卡片与列表的到期文案统一由 `nextExpiryLabel` 生成（今天/明天/日期），
     列表若自己拼一句「N 天」就会重新出现两套口径。 */
  if (!page.includes("nextExpiryLabel(")) {
    throw new Error("积分列未复用卡片的 `nextExpiryLabel` —— 到期口径会和卡片漂移");
  }
  if (!page.includes('"wbAccounts.card.priority"')) {
    throw new Error("积分列缺少「wbAccounts.card.priority」—— 卡片指标行的优先标记必须同步到列表");
  }
  for (const name of ["AccountStatusBadge", "GrowthHintBadge", "TravelStatusBadge"]) {
    if (!page.includes(`<${name}`)) {
      throw new Error(`状态列未复用卡片的 \`${name}\` —— 同一账号会在两个视图里说法不同`);
    }
  }
  if (!/TooltipProvider/.test(readCode("src/components/account-table.tsx"))) {
    throw new Error("表格壳缺少 `TooltipProvider` —— 复用卡片徽章后 tooltip 会在渲染期抛错");
  }
  if (!/export function creditMetricValues\(/.test(readCode("src/components/account-card.tsx"))) {
    throw new Error("卡片未导出 `creditMetricValues` —— 两个视图必须读同一份积分口径");
  }
  return "今日用量与凭据列不进表 · 积分列=当前/总额+最近到期+优先 · 当前登录复用卡片文案 · 状态列复用卡片徽章 · 表格壳有 tooltip provider";
});

check("★ 积分「上次成功读数」占位：只落成功值 · 只做展示 · 不逐卡转圈、不标时间", () => {
  /* 2026-11-10：首屏占位（`lib/credit-cache.ts`）引入三条**会被悄悄违反**的边界。
     2026-11-17（99614bad）：又撤掉了「上次读数 · N 分钟前」与逐卡「积分查询中…」
     —— 切页 / 后台 / 一键刷新都会重取，逐卡指示与页头的「正在同步…」是同一轮请求的
     第二遍表达。本条随之改为钉住**现行**口径（此前仍断言 `cachedCreditAt` /
     `creditCacheNote` 必须存在，而那两者已被删除 ⇒ check:scope 长期 1 红）。
     变异：写失败结果 / 拿缓存参与排序 / 让 loading 盖住读数 / 把时间标注或逐卡转圈加回来
     ⇒ 本条变红。 */
  const cache = stripComments(readCode("src/lib/credit-cache.ts"));
  if (!/if \(!value\.ok\) return;/.test(cache)) {
    throw new Error("`writeCreditCacheEntry` 未拒绝失败读数 —— 一次网络抖动会被固化成「上次读数」");
  }
  if (!/out\[id\] = \{ at: entry\.at, value: entry\.value \}/.test(cache)) {
    throw new Error("`readCreditCache` 没有把 `at` 交出来 —— 7 天过期判据读不到写入时刻");
  }
  if (!/MAX_AGE_MS = 7 \* 24 \* 3600 \* 1000/.test(cache)) {
    throw new Error("缓存过期窗口被改动 —— 「7 天」是 spec §12.1 的口径");
  }
  /* 时间标注已按 2026-11-17 的决定撤除；重新加回必须同步改本条与 spec §12.1。 */
  if (/creditCacheNote|formatCreditCacheAge/.test(cache)) {
    throw new Error("`credit-cache.ts` 又出现了「上次读数 · N 分钟前」格式化器 —— 该标注已于 2026-11-17 撤除");
  }

  const page = stripComments(readCode("src/pages/AccountsPage.tsx"));
  /* 实时值必须覆盖缓存：展开顺序反了，缓存会盖住刚拿到的新读数。 */
  if (!/\{ \.\.\.cachedCreditValues, \.\.\.creditMap \}/.test(page)) {
    throw new Error("`displayCreditMap` 的合并顺序不等于「缓存 ⊕ 实时」—— 旧值会盖掉新读数");
  }
  /* 缓存只做占位：一旦把写入时刻接回展示层，等于又把「旧值伪装成当前态」放回来了。 */
  if (/cachedCreditAt|creditCachedAt/.test(page)) {
    throw new Error("账号页又把「上次读数」时刻接回展示层 —— 标注已于 2026-11-17 撤除（spec §12.1）");
  }
  /* 排序 / 优先级 / `attentionOf` 只能读实时 `creditMap`（spec §12.1 的边界）。 */
  const priorityBlock = page.slice(
    page.indexOf("const priorityOrdered"),
    page.indexOf("const priorityAccountId"),
  );
  if (priorityBlock.includes("displayCreditMap") || priorityBlock.includes("cachedCredit")) {
    throw new Error("积分优先级排序读了展示缓存 —— 旧读数会重排列表并误报「优先」");
  }
  const nextBatchBlock = page.slice(page.indexOf("const nextBatchById"), page.indexOf("const priorityOrdered"));
  if (nextBatchBlock.includes("displayCreditMap")) {
    throw new Error("`nextBatchById` 读了展示缓存 —— 排序键必须来自实时读数");
  }

  const card = stripComments(readCode("src/components/account-card.tsx"));
  /* 没有读数时只给**静态**占位：逐卡「积分查询中…」已按 2026-11-17 的决定撤掉，
     刷新状态由页头统一说明（三端同形：Qoder 渲染「—」、Trae 渲染「未查询」+ 刷新按钮）。 */
  if (!/t\("wbAccounts\.card\.waitingCredits"\)/.test(card)) {
    throw new Error("卡片缺「等待积分数据」静态占位 —— 无读数时正文会变成空白");
  }
  if (/creditLoading|wbAccounts\.card\.loadingCredits/.test(card)) {
    throw new Error("卡片又出现逐卡「积分查询中…」—— 与页头「正在同步…」重复（2026-11-17 已撤）");
  }
  return "只落 ok:true · 7 天过期 · 实时覆盖缓存 · 排序键只读实时 · 无读数静态占位（不逐卡转圈、不标时间）";
});

check("★ 刷新提示只有两个通道：页头环境态 + 交互点因果态（三端同形）", () => {
  /* 2026-11-19 决定（用户拍板）：**不做**卡片级刷新状态。
     - 环境态 = 页头「正在同步…」（`components/sync-indicator.tsx`，三页共用）；
     - 因果态 = 用户点的那一项自己回话（菜单项「刷新中…→已更新」、按钮内小转圈、
       批量进度 / 结果条 / toast）。
     理由：请求本身是整批的，逐卡状态只能模拟整体；三份卡片组件每加一类状态就是三处
     实现 + 三套词条；触发点有六类，环境态会在用户没动作时反复闪。

     变异：① WB 页头判据退化成 `loading || refreshingCredits`（非强制积分刷新重新静默）；
     ② 任一页拿掉 `<SyncIndicator>`；③ 菜单项丢了「刷新中 / 已更新」两态；
     ④ 抽屉又用积分装载态当整块骨架 ⇒ 本条变红。 */
  const pages = [
    ["WorkBuddy", "src/pages/AccountsPage.tsx"],
    ["Trae", "src/pages/TraeAccountsPage.tsx"],
    ["Qoder", "src/pages/QoderAccountsPage.tsx"],
  ];
  /** 页名 → 去注释源码（下面几条断言都要用，避免重复读盘）。 */
  const sources = new Map();
  for (const [name, file] of pages) {
    const src = stripComments(readCode(file));
    sources.set(file, src);
    if (!src.includes("<SyncIndicator")) {
      throw new Error(`${name} 页头缺「正在同步…」—— 该端的刷新会变成完全静默`);
    }
    /* 抽屉的 `loading` 是**区块骨架**：拿「积分在飞」当判据会把账号元信息 / 凭据 /
       状态一起盖住。按**行为**断言（整段 JSX 里不许出现 `loading=`），不按标识符断言
       —— 否则把 `detailLoading` 内联成 `Boolean(detail && creditLoadingMap[detail.id])`
       就能绕过去（实测过，能绕）。 */
    const start = src.indexOf("<AccountDetailDrawer");
    if (start < 0) throw new Error(`${name} 找不到 `<AccountDetailDrawer>` 调用块 —— 本条断言已失效`);
    const end = src.indexOf("\n      />", start);
    const call = end > start ? src.slice(start, end) : "";
    if (!call) throw new Error(`${name} 的抽屉 JSX 闭合标记变了 —— 请按新结构重写本条断言`);
    if (/\bloading=/.test(call)) {
      throw new Error(`${name} 又给抽屉传了 \`loading\`（区块骨架）—— 积分在飞不该藏掉即时区块（2026-11-19 已撤）`);
    }
  }

  const wb = sources.get(pages[0][1]);
  /* 判据必须含「非强制积分加载」这一路：`refreshingCredits` 只在 force 时置位，
     TTL / 失败重试 / 首次挂载走 `creditLoadingMap`（`stores/accounts.ts`）。 */
  if (!/const creditBusy = useMemo\([\s\S]{0,200}creditLoadingMap/.test(wb)) {
    throw new Error("WB 页头少了「任一账号积分在飞」的判据（须由 creditLoadingMap 派生）—— 非强制刷新会重新不可见");
  }
  const syncingExpr = (/<SyncIndicator syncing=\{([^}]*)\}/.exec(wb) || [])[1] ?? "";
  if (!syncingExpr) {
    throw new Error("找不到 WB 页头 `SyncIndicator syncing={…}` 的表达式 —— 本条断言已失效，请按新结构重写");
  }
  for (const token of ["loading", "refreshingCredits", "creditBusy"]) {
    if (!syncingExpr.includes(token)) {
      throw new Error(`WB 页头 syncing 缺 \`${token}\` —— 三路判据缺一不可（2026-11-19）`);
    }
  }

  /* 因果态不能一起消失：用户点了刷新，那一项必须自己回话。 */
  const menu = stripComments(readCode("src/components/account-menu-parts.tsx"));
  for (const token of ["export function RefreshMenuGroup", "refreshingKinds", "doneKinds"]) {
    if (!menu.includes(token)) {
      throw new Error(`菜单缺 \`${token}\` —— 刷新就只剩页头一句，用户点的那一项没有回应`);
    }
  }
  return "页头「正在同步…」覆盖全部加载（含非强制积分）· 三端都挂 · 卡片/抽屉不再各自转圈 · 因果态留在菜单项";
});

check("★ 页面反馈：写操作必有 toast · 单条不摆结果条 · 进度只画一处", () => {
  /* 2026-11-19（用户报障「三个客户端的页面通知方式不统一」）后的约定，见
     `docs/specs/P4-TOOLBAR-ARCH.md` §1.12。这里只钉**会被悄悄违反**的两条：
     ① 写操作（签到 / 续期 / 删除）只更新结果条或状态、不弹 toast —— 抽屉一打开，
        结果条就被压在下面，等于「点了没反应」（Qoder 签到的实际形态）；
     ② 进度两处都画 / 一处都不画 —— WB 曾在页头与批量条各画一份，Qoder/Trae 则在
        「一键」（不勾选）时一处都没有。
     变异：删掉签到路径里的 toast / 去掉 `selected*.size === 0` 守卫 ⇒ 本条变红。 */
  const checkinFns = [
    ["WorkBuddy", "src/pages/AccountsPage.tsx", "async function onCheckin("],
    ["Trae", "src/pages/TraeAccountsPage.tsx", "async function checkinOne("],
    ["Qoder", "src/pages/QoderAccountsPage.tsx", "async function runCheckin("],
  ];
  for (const [name, file, marker] of checkinFns) {
    const src = stripComments(readCode(file));
    const start = src.indexOf(marker);
    if (start < 0) throw new Error(`${name} 找不到 \`${marker}\` —— 本条断言已失效，请按新结构重写`);
    /* 切到下一个同级成员为止：避免把下面别的函数里的 toast 算进来。 */
    const rest = src.slice(start + marker.length);
    const nextFn = rest.search(/\n {2}(?:async )?function /);
    const body = nextFn >= 0 ? rest.slice(0, nextFn) : rest;
    /* 只认**结果级** toast（success / error / warning）：函数开头的「未到时间」是
       `toast.info`，它只能说明「一个都没跑」，不能替代「跑完之后的结果」。 */
    if (!/toast\.(success|error|warning)\(/.test(body)) {
      throw new Error(
        `${name} 的签到路径没有**结果级** toast（success/error/warning）—— 只靠结果条不算回执（抽屉会把它盖住，§1.12 规则 1）`,
      );
    }
  }

  /* 进度只画一处：页头的进度必须带「没有勾选」守卫，否则与批量条里的同一句重复。 */
  for (const [name, file] of [
    ["WorkBuddy", "src/pages/AccountsPage.tsx"],
    ["Trae", "src/pages/TraeAccountsPage.tsx"],
    ["Qoder", "src/pages/QoderAccountsPage.tsx"],
  ]) {
    const src = stripComments(readCode(file));
    if (!/(bulkProgress|batchProgress) && (selectedKeys|selected)\.size === 0/.test(src)) {
      throw new Error(
        `${name} 页头进度没有「无勾选才渲染」守卫 —— 勾选后与批量条的进度会同时出现（§1.12 规则 3）`,
      );
    }
  }
  /* 单条不摆结果条：Qoder 的 `setCheckinResult` 必须被「多条 / 重试续跑」守卫，
     否则一次单账号签到就占掉整条页面位置，且与刚弹的 toast 重复（§1.12 规则 2）。
     `baseAlready` 同属续跑累计：只重试失败项时上一轮「今日已签」也要继续计入结果条。 */
  const qoder = stripComments(readCode("src/pages/QoderAccountsPage.tsx"));
  if (!/if \(targets\.length > 1 \|\| baseOk > 0(?: \|\| baseAlready > 0)?\) \{\s*setCheckinResult\(/.test(qoder)) {
    throw new Error("Qoder 的单条签到又会写结果条 —— 单条只给 toast（§1.12 规则 2）");
  }
  return "签到必有结果级 toast（三端）· 单条不摆结果条 · 页头进度仅在无勾选时渲染";
});

check("★ 积分刷新：单航班 · 全量时刻与任意请求时刻分离 · 按层如实判定（WorkBuddy）", () => {
  /* 变异：去掉 `creditInflight` 复用 / 把 TTL 判据改回 `creditRefreshedAt` /
     只凭旅行与任务判定「一键刷新完成」 ⇒ 本条变红。 */
  const store = stripComments(readCode("src/stores/accounts.ts"));
  if (!/creditInflight\[region\]\.has\(id\)/.test(store)) {
    throw new Error("积分请求丢了单航班复用 —— 挂载 / 自动刷新 / 手动刷新会各打一轮上游");
  }
  if (!/creditFullRefreshedAt/.test(store)) {
    throw new Error("store 没有「全量刷新时刻」—— TTL 会被只补一个账号的请求推后");
  }
  if (!/coversRegion =[\s\S]{0,160}force && slice\.accounts\.length > 0/.test(store)) {
    throw new Error("`creditFullRefreshedAt` 未限定「force 且覆盖全区」—— 部分刷新会把 TTL 重置");
  }
  const hook = stripComments(readCode("src/lib/use-credit-auto-refresh.ts"));
  if (!/creditFullRefreshedAt\[region\]/.test(hook)) {
    throw new Error("TTL 判据没读 `creditFullRefreshedAt` —— 存在长期失败账号时窗口恒为「新鲜」");
  }
  if (/CREDIT_REFRESH_INTERVAL_MS/.test(hook)) {
    throw new Error("30 分钟静默定时器又回来了（spec §12.6 已取消：任何页面任何时间打上游，用户看不见）");
  }
  const page = stripComments(readCode("src/pages/AccountsPage.tsx"));
  if (!/creditResult\.total === 0 \|\| creditResult\.failed === 0/.test(page)) {
    throw new Error("一键刷新丢了积分层的成败判定 —— 积分全失败时仍会报「完成」");
  }
  if (!/\(\"ok\" \| \"partial\" \| \"fail\"\)\[\][\s\S]{0,120}\[creditOutcome, travelOutcome, snapshotOutcome\]/.test(page)) {
    throw new Error("一键刷新没有把四层汇总成同一份 `outcomes` —— 「按层如实判定」会退化成单层判定");
  }
  const qoder = stripComments(readCode("src/pages/QoderAccountsPage.tsx"));
  if (/useState\(\(\) => cachedEnrichment !== undefined\)/.test(qoder)) {
    throw new Error("Qoder `checkinLoaded` 又用缓存代替「本轮已尝试」—— 抽屉会与在途快照并发补取（spec §11）");
  }
  /* ★ 2026-11-16（spec §13）：首屏不得再依赖「区域快照一次成功」—— 缺读数的账号必须补一轮
     逐账号查询，否则「打开没有、刷新才有」会复发；而「本区域未开放签到」必须整批跳过。
     2026-11-19：补取收敛到三端共用的 `useCheckinStatusFill`，断言跟着搬到调用点与实现。 */
  /* ★ 2026-12-05：签到域（读数状态 + 补取）搬到 `useQoderCheckin` —— 判据跟着实现走，
     `enabled` / `fetchMap` / 共用在途记账三条锚点文本不变。 */
  const qoderCheckin = readCode("src/lib/use-qoder-checkin-model.ts");
  const fillStart = qoderCheckin.indexOf("useCheckinStatusFill({");
  if (fillStart < 0) {
    throw new Error("Qoder 首屏签到补取丢了 —— 区域快照全失败时卡片会一直停在「凭据可用」（spec §13）");
  }
  const fillBlock = qoderCheckin.slice(fillStart, qoderCheckin.indexOf("});", fillStart));
  if (!/enabled: checkinLoaded && !checkinUnavailable/.test(fillBlock)) {
    throw new Error("首屏签到补取没排除「本区域未开放签到」—— 会白发 N 次必失败的请求（spec §13）");
  }
  if (!/fetchMap: \(uids\) => api\.qoderCheckinStatusMap\(scope, uids\)/.test(fillBlock)) {
    throw new Error("Qoder 首屏签到补取没走逐账号查询 —— 区域快照全失败时卡片会一直停在「凭据可用」（spec §13）");
  }
  if (
    !/checkinAutoFetching\.current\.add\(uid\)/.test(fillBlock) ||
    !/checkinAutoFetching\.current\.delete\(uid\)/.test(fillBlock)
  ) {
    throw new Error("首屏签到补取没与抽屉共用「在途」记账 —— 补齐窗口里点开抽屉会对同一账号重复打上游（spec §13）");
  }
  /* 共用 hook 自身要守住两条语义：每作用域每账号只试一次 · 读取失败不写成「今日未签到」。 */
  const fillHook = stripComments(readCode("src/lib/use-checkin-status-fill.ts"));
  if (!/attempted\.current\.has\(`\$\{scope\}:\$\{id\}`\)/.test(fillHook)) {
    throw new Error("共用补取 hook 丢了「每作用域每账号一次」记账 —— 重渲染会变成重试风暴（spec §13）");
  }
  if (!/if \(!entry\?\.ok\) continue;/.test(fillHook)) {
    throw new Error("共用补取 hook 又把读取失败写成了「今日未签到」（spec §13）");
  }
  const nativeBridge = stripComments(readCode("crates/buddy-switch-core/src/modules/qoder/native.rs"));
  if (!/PROBE_LOCK/.test(nativeBridge)) {
    throw new Error("原生身份探测又回到「缓存未命中各自拉起组件」—— 冷启动并发会互相踩（spec §13）");
  }
  return "单航班复用 · 全量时刻独立 · TTL 读全量时刻 · 无 30 分钟定时器 · 一键刷新按层判定 · Qoder 快照契约 · 首屏签到补取 · 身份探测单航班";
});

check("★ 2026-12-22 积分新鲜度统一契约：切页不全量刷上游 · Qoder 两页共用整区视图缓存", () => {
  /* 变异清单：
       ① 统一 TTL 改回各页各写一份 / Qoder 积分页重新加回定时轮询 ⇒ 本条变红；
       ② 删掉共享视图缓存，账号页与积分页各持一套 ⇒ 缓存模块断言变红；
       ③ 账号页部分刷新不回写 / 不作废共享视图 ⇒ 页面断言变红；
       ④ 控制器把 `force` 当普通读取（共享缓存的 peek 吞掉强制回读）⇒ 透传断言变红。 */
  const freshness = stripComments(readCode("src/lib/credit-freshness.ts"));
  if (!/export const CREDIT_FRESHNESS_TTL_MS = 15 \* 60 \* 1000;/.test(freshness)) {
    throw new Error("统一积分新鲜度 TTL 不是 15 分钟 —— 三平台契约的单一出处被改");
  }
  const wbHook = stripComments(readCode("src/lib/use-credit-auto-refresh.ts"));
  if (!/CREDIT_FRESHNESS_TTL_MS/.test(wbHook)) {
    throw new Error("WorkBuddy 账号页 TTL 闸门没有使用统一常量");
  }
  const controller = stripComments(readCode("src/lib/qoder-account-data.ts"));
  if (!/creditsFreshMs = options\.creditsFreshMs \?\? CREDIT_FRESHNESS_TTL_MS/.test(controller)) {
    throw new Error("Qoder 账号页额度新鲜窗口没有使用统一常量");
  }
  if (!/checkinFreshMs = options\.checkinFreshMs \?\? QODER_CHECKIN_FRESH_MS/.test(controller)) {
    throw new Error("Qoder 签到短窗口与额度窗口被混成一个（签到状态会被拖到 15 分钟才更新）");
  }
  if (!/loadCredits\(scope, \{ force \}\)/.test(controller)) {
    throw new Error("Qoder 控制器没有把 force 透传给额度 loader —— 共享缓存的 peek 会吞掉强制回读");
  }
  const creditsPage = stripComments(readCode("src/pages/QoderCreditsPage.tsx"));
  if (!/freshMs: CREDIT_FRESHNESS_TTL_MS/.test(creditsPage)) {
    throw new Error("Qoder 积分页缓存没有使用统一积分 TTL");
  }
  if (/useAutoRefreshWhenVisible|CREDIT_REFRESH_INTERVAL_MS|setInterval\(/.test(creditsPage)) {
    throw new Error("Qoder 积分页又有了自动轮询 —— 积分页的统一契约是「缓存 + 手动同步」");
  }
  if (!/resourceKeys\.qoder\.usageCredits\(scope\)/.test(creditsPage)) {
    throw new Error("Qoder 积分页没有使用与账号页共用的整区视图缓存键");
  }
  if (!/primeQoderCreditsFor\(/.test(creditsPage)) {
    throw new Error(
      "Qoder 积分页刷新没有回填账号页控制器快照 —— 账号页 15 分钟内会按自己更早的快照继续显示旧读数",
    );
  }
  if (!/export function primeQoderCreditsFor\(/.test(controller)) {
    throw new Error("Qoder 控制器缺少积分页回填入口 primeQoderCreditsFor");
  }
  const cache = stripComments(readCode("src/lib/qoder-credits-cache.ts"));
  for (const anchor of [
    "peekFreshQoderCreditsView",
    "writeQoderCreditsView",
    "invalidateQoderCreditsView",
    "fetchQoderCreditsView",
  ]) {
    if (!cache.includes(anchor)) throw new Error(`Qoder 共享额度视图缓存缺 \`${anchor}\``);
  }
  if (!/api\.qoderCredits\(scope\)/.test(cache)) {
    throw new Error("Qoder 共享额度视图缓存没有走整区 qoder_credits 取数");
  }
  const qoderPage = stripComments(readCode("src/pages/QoderAccountsPage.tsx"));
  if (!/writeQoderCreditsView\(scope, creditsResult\.value\)/.test(qoderPage)) {
    throw new Error("账号页一键刷新没有把整区额度视图写回共享缓存 —— 积分页会继续显示旧视图");
  }
  const invalidations = (qoderPage.match(/invalidateQoderCreditsView\(scope\)/g) || []).length;
  if (invalidations < 3) {
    throw new Error(
      `账号页部分刷新只作废了 ${invalidations} 处共享视图（单账号 / 勾选批量 / 单账号补取应各一处）`,
    );
  }
  if (!/document\.addEventListener\("visibilitychange", refreshOnEvent\)[\s\S]{0,400}?loadEnrichment/.test(qoderPage)) {
    throw new Error("Qoder 账号页缺少窗口可见 / 聚焦补查 —— 窗口恢复后要等切页才判定 TTL");
  }
  return "统一 TTL 单一出处 · 额度 / 签到窗口分离 · force 透传 · 积分页无轮询 · 视图缓存共享 · 账号页刷新回写 / 作废 · 可见性补查";
});

check("★ 冷启动提速（spec §12.9）：负缓存期保便宜层 · Trae 单航班 · 状态闸门只挡事件路径", () => {
  /* 变异清单（每条都对应一个**用户能看见**的退化）：
       ① 负缓存直接返回 None ⇒ 运行中新装客户端停在「未安装」占位，而「重新检测」
          与轮询走同一条命令，5 分钟内救不回来；
       ② 便宜探测跑空后刷新结论时刻 ⇒ 负缓存被轮询续期，永不过期；
       ③ 启动失败不作废进程内结论 ⇒ 用户被同一个死路径报同样的错直到 TTL 到期；
       ④ 去掉 `variantsInflight` ⇒ 切到 Trae 分区一轮打两次 `get_trae_variants`；
       ⑤ 闸门挪进 `refreshStatus` ⇒ 定时轮询与闸门同归于尽。 */
  const process = readCode("crates/buddy-switch-core/src/modules/process.rs");
  const probeArmStart = process.indexOf("WindowsExeCacheLookup::MissFreshProbeDue =>");
  if (probeArmStart < 0) {
    throw new Error("负缓存分支不见了 —— 运行中新装的客户端只能等 5 分钟负缓存过期");
  }
  const probeArm = process.slice(probeArmStart, process.indexOf("WindowsExeCacheLookup::Stale =>", probeArmStart));
  if (!probeArm.includes("windows_fallback_exe_probe_for")) {
    throw new Error("负缓存期不再跑便宜候选 —— 装到默认目录的客户端也要等满 5 分钟才被发现");
  }
  for (const expensive of ["windows_running_workbuddy_exe_for", "windows_registry_exe_candidates_for"]) {
    if (probeArm.includes(expensive)) {
      throw new Error(`负缓存期又调了 ${expensive}（会 spawn PowerShell）—— 负缓存白加`);
    }
  }
  // 便宜层跑空时只能推进节流时间戳：一旦调 `remember_windows_exe_path(region, None)`
  // 就把结论时刻也刷新了，5 分钟窗口被轮询不断续期 ⇒ 永远等不到完整重探。
  if (!probeArm.includes("touch_windows_exe_cheap_probe(region);")) {
    throw new Error("便宜探测没有推进自己的节流时间戳 —— 每次焦点刷新都会重跑一串 stat");
  }
  if (probeArm.includes("remember_windows_exe_path(region, None)")) {
    throw new Error("便宜探测跑空时刷新了结论时刻 —— 负缓存被轮询续期，永远等不到重探");
  }
  if (!probeArm.includes("None => None,")) {
    throw new Error("负缓存期跑空不再返回「没找到」—— 调用方会拿到一个不存在的路径");
  }
  if (!/invalidate_windows_exe_cache\(region\);\s*return Err\(/.test(process)) {
    throw new Error("启动失败没有作废进程内结论 —— 同一个死路径会被报满整个 TTL");
  }

  const variants = readCode("src/lib/trae-variant-status.ts");
  if (!/if \(variantsInflight\) return variantsInflight;/.test(variants)) {
    throw new Error("Trae 变体探测丢了在途单航班 —— 切区时 App 与页面同拍各探一次");
  }
  if (!/if \(variantsInflight === run\) variantsInflight = null;/.test(variants)) {
    throw new Error("Trae 变体单航班没有清理 —— 一次失败会把后续调用钉在旧结果上");
  }

  const refresh = readCode("src/lib/use-workbuddy-status-refresh.ts");
  if (!/performance\.now\(\) - lastRefreshAt < WORKBUDDY_STATUS_FOCUS_MIN_INTERVAL_MS/.test(refresh)) {
    throw new Error("状态刷新闸门不见了 —— 每次 alt-tab 都要付一轮 `get_status`");
  }
  if (!/lastRefreshAt = Number\.NEGATIVE_INFINITY/.test(refresh)) {
    throw new Error("闸门初值不是 -Infinity —— `performance.now()` 从页面加载起算，首屏刷新会被自己吞掉");
  }
  const plainRefresh = refresh.slice(
    refresh.indexOf("function refreshStatus()"),
    refresh.indexOf("function refreshStatusOnEvent"),
  );
  if (plainRefresh.includes("WORKBUDDY_STATUS_FOCUS_MIN_INTERVAL_MS")) {
    throw new Error("闸门挪进了 `refreshStatus` —— 定时轮询会被一起吞掉（应只装在事件包装里）");
  }
  if (!/setInterval\(refreshStatus, WORKBUDDY_STATUS_REFRESH_INTERVAL_MS\)/.test(refresh)) {
    throw new Error("定时器没挂在无闸门的 `refreshStatus` 上");
  }

  // ⑥ 账号页的 CLI / IDE / 插件探测必须延后到首屏之后：它们每个都要 spawn
  //    PowerShell（Windows 实测 ~1s），回到挂载同步执行就是首屏前的进程风暴。
  //    ⚠️ 2026-12-07 结构优化：常量移入同目录的纯逻辑助手模块（页面仍引用它），
  //    两处任一存在即合法；探测 effect 的配对断言仍只认页面本体（下面那条）。
  const wbPage = readCode("src/pages/AccountsPage.tsx");
  const wbPageHelpers = readCode("src/pages/workbuddy/workbuddy-account-helpers.ts");
  if (
    !/LOCAL_PROBE_DEFER_MS\s*=\s*1200/.test(wbPage) &&
    !/LOCAL_PROBE_DEFER_MS\s*=\s*1200/.test(wbPageHelpers)
  ) {
    throw new Error("账号页的本机探测延时常量不见了 —— 4–6 个 PowerShell 会回到首屏前与状态/积分抢资源");
  }
  if (
    !/setTimeout\(\(\) => \{[\s\S]*?refreshCodebuddyCliStatus[\s\S]*?\}, LOCAL_PROBE_DEFER_MS\)/.test(
      wbPage,
    )
  ) {
    throw new Error("延时常量存在，但探测 effect 没有接到它上（或又被改回挂载即执行）");
  }
  return "负缓存期保便宜层 · 便宜探测不续期 · 启动失败作废结论 · Trae 单航班 · 闸门只挡事件路径 · 账号页探测延后";
});

check("★ Win32 原生进程枚举（spec §12.9）：展示 / 守卫 / 运行路径不再起 tasklist / PowerShell", () => {
  /* 变异清单（每条都对应一次实测过的退化）：
       ① 全量枚举回到 `tasklist` ⇒ 每次冷快照 +~0.5s（实测 516–574ms → 原生 ~9ms）；
       ② 运行路径探测回到 PowerShell ⇒ 缓存缺失时每次 +~1s；
       ③ 写前守卫改用展示快照 ⇒ 1 秒陈旧，可能放过正在写文件的客户端。 */
  const src = readCode("crates/buddy-switch-core/src/modules/process.rs");
  if (!src.includes("CreateToolhelp32Snapshot")) {
    throw new Error("找不到 ToolHelp 实现 —— 原生枚举被整体删掉了");
  }
  const enumFn = src.slice(
    src.indexOf("fn enumerate_windows_process_rows"),
    src.indexOf("fn snapshot_engine"),
  );
  if (!enumFn.includes("win_proc::snapshot_rows()")) {
    throw new Error("全量枚举没有走原生快照（展示 / 实时 / 守卫全部退化为子进程）");
  }
  if (enumFn.includes('run_cmd_timeout("tasklist"')) {
    throw new Error("全量枚举又回到了 tasklist 子进程（每次冷快照 +~0.5s）");
  }

  const runningFn = src.slice(
    src.indexOf("fn windows_running_workbuddy_exe_for"),
    src.indexOf("const WINDOWS_REGISTRY_SCRIPT"),
  );
  if (runningFn.includes("ps_output")) {
    throw new Error("运行路径探测又回到了 PowerShell（缓存缺失时 +~1s）");
  }
  if (!runningFn.includes("win_proc::snapshot_rows")) {
    throw new Error("运行路径探测没有用原生快照");
  }
  if (!runningFn.includes("win_proc::image_path")) {
    throw new Error("运行路径探测没有按匹配映像名取路径");
  }

  const guardFn = src.slice(
    src.indexOf("pub fn is_image_running"),
    src.indexOf("fn windows_rows_match_image"),
  );
  if (!guardFn.includes("fresh_process_rows()")) {
    throw new Error("写前守卫没有走实时进程枚举");
  }
  if (guardFn.includes('"tasklist"')) {
    throw new Error("写前守卫又回到了 tasklist 子进程");
  }
  return "ToolHelp 全量枚举 · 运行路径按名取路径 · 守卫实时枚举";
});

check("★ Qoder 逐包 / 聚合两条通道：逐包成功后聚合不缺席（展示兜底 + 单账号补取）", () => {
  /* 用户报障：卡片「资源包」读了逐包，进详情页积分仍显示「—」、还要再点一次刷新。
     根因是两条独立通道：逐包走网页会话，卡片主积分行 / 表格 / 抽屉指标读聚合额度
     （openapi）。这一条钉住三件事：
       ① 逐包成功后，聚合缺席 / 失败时自动补取该账号；
       ② 展示层用 `creditForDisplay`（聚合优先、逐包合计兜底）；
       ③ 排序 / 「优先」读实时 `credits`（+ 已加载逐包），不读展示兜底。 */
  const page = readCode("src/pages/QoderAccountsPage.tsx");
  if (!/async function loadCreditOne\(/.test(page)) {
    throw new Error("逐包成功后补取聚合额度的入口不见了");
  }
  if (!/result\.available && !creditsRef\.current\[uid\]\?\.ok/.test(page)) {
    throw new Error("逐包成功后不再补取聚合额度 —— 详情页会停在「—」");
  }
  if (!/const creditForDisplay = useCallback\(/.test(page)) {
    throw new Error("展示兜底 `creditForDisplay` 不见了 —— 聚合失败时又只剩「—」");
  }
  /* ★ 2026-12-05：抽屉的指标块 / 资源包装配已搬到 `useQoderDetailModel`（纯派生层），
     断言跟着**实现所在**走；「卡片 / 表格 / 排序」那几条仍钉页面（它们还在页面里）。 */
  const detailModel = readCode("src/lib/use-qoder-detail-model.ts");
  if (!detailModel.includes("const detailStats") || !detailModel.includes("const detailPacks")) {
    throw new Error(
      "抽屉装配 hook 里找不到 detailStats / detailPacks —— 本条断言已失效，请按新结构重写",
    );
  }
  const stats = detailModel.slice(
    detailModel.indexOf("const detailStats"),
    detailModel.indexOf("const detailPacks"),
  );
  if (!stats.includes("creditForDisplay(detailLive.uid)")) {
    throw new Error("抽屉指标没走展示兜底");
  }
  if (!page.includes("creditForDisplay(account.uid)")) {
    throw new Error("卡片 / 表格积分没走展示兜底");
  }
  const priority = page.slice(page.indexOf("const priorityAccountId"), page.indexOf("const [checkinMap"));
  if (!priority.includes("credits[account.uid]")) {
    throw new Error("「优先」标记改读了派生值 —— 展示兜底不得参与排序");
  }
  return "逐包→聚合补取 · 展示兜底 · 排序读实时值 + 已加载逐包";
});

check("★ Qoder 资源包列表：用完 / 已过期不显示 · 最近到期在前", () => {
  /* 用户要求：资源包按最近到期排前面；用完的移除；已过期但仍有剩余的也不保留。
     变异：删掉 remaining 过滤 ⇒ 0/0 占位重新占满列表；漏掉过期过滤 ⇒ 过期包又回到
     列表最前（它到期最近，排序会把它顶到第一位）；删掉 sort ⇒ 顺序回到后端原序。
     ★ 2026-11-25：卡片上的逐包浮层已移除（卡片只留汇总），列表只在详情抽屉 ——
     本门禁只校验抽屉仍走共享的过滤/排序。 */
  const lib = readCode("src/lib/qoder-packs.ts");
  if (!/export function visibleQoderPacks/.test(lib)) {
    throw new Error("共享的 `visibleQoderPacks` 不见了 —— 抽屉与排序会各写一套");
  }
  const fn = lib.slice(
    lib.indexOf("export function visibleQoderPacks"),
    lib.indexOf("export function packSourceLabel"),
  );
  if (!/pack\.remaining\s*[<>]=?\s*0/.test(fn)) {
    throw new Error("用完的包没有被过滤掉（0/0 占位会继续显示）");
  }
  if (!/expiry === null \|\| expiry > now/.test(fn)) {
    throw new Error("已过期的包没有被过滤（即使仍有剩余也不能显示）");
  }
  if (!fn.includes("expiresAtMs") || !fn.includes("sort(")) {
    throw new Error("资源包没有按到期时间排序（最近到期必须在前）");
  }
  const page = readCode("src/pages/QoderAccountsPage.tsx");
  if (!page.includes("visibleQoderPacks(web.packs)")) {
    throw new Error("详情抽屉的资源包列表没走共享的过滤/排序");
  }
  return "用完 / 过期不显示 · 最近到期在前 · 抽屉同源";
});

check("★ 成长任务标签四态：已完成 / 已领 x/y 也常显；无摘要不占位；点击直达任务页签", () => {
  /* 2026-10-23 用户反馈：卡上没有标签时读不出「已完成 / 没扫到 / 没有成长体系」。
     ⇒ 判据：
       ① 四种状态各有文案分支（可领 / 可自动 / 已领 x/y / 已完成）；
       ② `ok:false`、未扫到、`total = 0` 仍**不占位**（不得把「不知道」写成「已完成」）；
       ③ 不得再用 `idle` 整枚隐藏 —— 那会让「已完成」与「没扫到」重新变成同一种表现；
       ④ 卡片与表格的标签都可点，直达抽屉「任务」页签；
       ⑤ 入口页签**只对本次打开生效**，不得写进「上次停留页签」的记忆。
     变异：恢复 `if (idle) return null` / 删掉已完成分支 / 点击不接 `tasks` ⇒ 本条变红。 */
  const card = stripComments(readCode("src/components/account-card.tsx"));
  // 取到下一个导出函数为止（`fnBody` 会把参数解构的 `{}` 当成函数体）。
  const at = card.indexOf("export function GrowthHintBadge");
  if (at < 0) throw new Error("找不到 `GrowthHintBadge`");
  const nextExport = card.indexOf("export function", at + 10);
  const body = card.slice(at, nextExport < 0 ? undefined : nextExport);
  for (const key of ["growthClaimable", "growthAutoable", "growthProgress", "growthDone"]) {
    if (!body.includes(key)) throw new Error(`GrowthHintBadge 缺少「${key}」分支`);
  }
  if (!/summary\.total\s*<=\s*0/.test(body)) {
    throw new Error("总数为 0 时没有提前返回 —— 会把「没有任务」渲染成一枚空标签");
  }
  if (/\bidle\b/.test(body)) {
    throw new Error("仍在用 `idle` 整枚隐藏 —— 「已完成」与「没扫到」又变成同一种没有标签");
  }
  /* 底色只分两档，与签到标签对齐（2026-10-23 用户定稿）：
     可领 / 可自动 ⇒ warning（同「今日未签到」，提醒去操作）；
     已领 x/y / 已完成 ⇒ success（同「已签到」，无需行动；两态同底只换文字）。
     变异：退回 success/info 双色行动态 / 退回中性底 / 两态各用字色 ⇒ 本条变红。 */
  if (!body.includes('variant="warning"')) {
    throw new Error("可领 / 可自动没有 warning 底 —— 应与「今日未签到」同形，提醒去操作");
  }
  if (!body.includes('variant="success"')) {
    throw new Error("已领 x/y / 任务已完成没有 success 底 —— 应与「已签到」同形");
  }
  for (const tone of ["secondary", "info"]) {
    if (body.includes(`variant="${tone}"`)) {
      throw new Error(`成长任务标签又用 \`${tone}\` 底 —— 底色只表达要不要动手（warning / success）`);
    }
  }
  for (const tone of ["text-success", "text-warning"]) {
    if (body.includes(`"${tone}"`)) {
      throw new Error(`成长任务标签又用字色（${tone}）—— 区分靠底色与文字，不叠字色`);
    }
  }
  const page = readCode(WB_PAGE);
  /* ★ 2026-10-23：卡片的「点标签跳页签」统一走 `onOpenTab(target, tab)`（积分 / 签到 /
     凭据 / 任务共用一个入口），因此这里钉**两层**：
       ① 卡片侧把成长任务标签指到 `tasks`；
       ② 页面侧把 `onOpenTab` 一路接到 `openDetail(target, tab)`（不留中间的第二套跳转）。 */
  if (!/onOpenTab\(account,\s*"tasks"\)/.test(card)) {
    throw new Error('卡片成长任务标签没有指向任务页签（应为 `onOpenTab(account, "tasks")`）');
  }
  if (!/onOpenTab=\{\(target,\s*tab\)\s*=>\s*openDetail\(target,\s*tab\)\}/.test(page)) {
    throw new Error("卡片 `onOpenTab` 没有接到 `openDetail(target, tab)` —— 点击无处可去");
  }
  if (!/openDetail\(account,\s*"tasks"\)/.test(page)) {
    throw new Error("表格状态列的成长任务标签未接任务页签");
  }
  const drawer = readCode("src/components/account-detail-drawer.tsx");
  if (!/initialTab/.test(drawer)) {
    throw new Error("抽屉缺少 `initialTab` —— 入口页签无法落地");
  }
  if (/writeDrawerTab\(|setDrawerTab\(/.test(drawer)) {
    throw new Error("入口页签不得写入「上次停留页签」的记忆");
  }
  return "四态常显 · 无摘要不占位 · 卡片/表格点击直达任务页签 · 入口页签不落盘";
});

check("★ P4 两种空态不混用：被筛没必须给「清除筛选」出口（删出口即变红）", () => {
  /* §1.9：真没有数据 → 「还没有 X」+ 添加出口；被筛没 → 「没有符合条件的 X」+ **清除筛选出口**。
     变异②：删掉「清除筛选」出口（按钮 / 文案 / 复位函数任一）⇒ 本条变红。 */
  /* ★ 2026-10-10 变更：分桶与两种空态的**判据**已收进 `AccountWorkbench`
     （页面只传 `totalCount` / `visibleCount` / 两份文案）。断言因此分两层：
       ① 容器里「总数 0」与「可见 0」是**两个独立分支**（混用即变红）；
       ② 每个页面都**必须**为「被筛没」提供带「清除筛选」出口的文案 + 复位函数。
     变异：把容器里两个分支合成一个 ⇒ ① 变红；删掉任一侧的 `clearListFilters` / 文案 ⇒ ② 变红。 */
  const WORKBENCH = "src/components/account-workbench.tsx";
  const shell = readCode(WORKBENCH);
  if (!/totalCount === 0/.test(shell)) {
    throw new Error("AccountWorkbench 缺少「真没有」判据（totalCount === 0）");
  }
  if (!/visibleCount === 0/.test(shell)) {
    throw new Error("AccountWorkbench 缺少「被筛没」判据（visibleCount === 0）");
  }
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    if (!/function clearListFilters\(/.test(code)) {
      throw new Error(`${path.basename(rel)} 缺少 \`clearListFilters\` 复位函数`);
    }
    if (!/shared\.list\.empty\.clearFilters/.test(code)) {
      throw new Error(`${path.basename(rel)} 的「清除筛选」按钮文案缺失 —— 空态被丢在原地`);
    }
    if (!/emptyFiltered=\{/.test(code)) {
      throw new Error(`${path.basename(rel)} 没有把「被筛没」文案交给容器（emptyFiltered）`);
    }
  }
  // Trae 的「真没有账号」由外层 `EmptyTraeCard` 承担（与「被筛没」是两套不同文案）。
  if (!/<EmptyTraeCard/.test(readCode(TRAE_PAGE))) {
    throw new Error("Trae 页缺少「真没有账号」空态（EmptyTraeCard）—— 两种空态会混用");
  }
  return "容器内「真没有 / 被筛没」两分支 · 两页均含清除筛选出口";
});

check("★ P4 搜索框常驻（IME 约束）：工具栏不被「结果为空」换掉，<Input> 无条件渲染", () => {
  /* §1.4：受控 <Input> 不得因 `query` 变化 / 结果为空而 unmount，否则中文输入法连续组词丢字。
     变异①：把工具栏（含搜索框）挪进「被筛没」分支（`sorted.length === 0 ? … : <AccountToolbar/>`）
     ⇒ 工具栏出现在 `sorted.length === 0` **之后** ⇒ 本条变红。 */
  /* ★ 2026-10-10 变更：工具栏的**调用点**已从两个页面移进 `AccountWorkbench`
     ⇒ 断言改在容器里做（判据不变：工具栏必须排在「可见数为 0」的分支**之前**）。
     变异：把 `<AccountToolbar>` 挪进 `visibleCount === 0` 分支 ⇒ 本条变红。 */
  {
    const shell = readCode("src/components/account-workbench.tsx");
    const iToolbar = shell.indexOf("<AccountToolbar");
    const iEmpty = shell.indexOf("visibleCount === 0");
    if (iToolbar < 0) throw new Error("AccountWorkbench 找不到 <AccountToolbar>");
    if (iEmpty < 0) throw new Error("AccountWorkbench 找不到 visibleCount === 0");
    if (iToolbar > iEmpty) {
      throw new Error(
        "AccountWorkbench 的工具栏出现在「被筛没」分支之后 —— 结果为空时搜索框会被 unmount（IME 丢字）",
      );
    }
  }
  // 工具栏壳内：`return (` 到 `<Input` 之间不得有条件分支（`?` / `&&` / `.map(`）—— 否则会被条件性 unmount。
  const code = readCode("src/components/account-toolbar.tsx");
  const ret = code.slice(code.indexOf("return ("));
  const inputIdx = ret.indexOf("<Input");
  if (inputIdx < 0) throw new Error("工具栏壳里找不到 <Input>");
  if (/\?|&&|\.map\(/.test(ret.slice(0, inputIdx))) {
    throw new Error("搜索框 <Input> 处在条件分支里 —— 会被条件性 unmount（IME 丢字）");
  }
  return "工具栏在列表之外 · <Input> 无条件渲染";
});

check("★ P4 表格行可点区 ≤2 且程序位列只读（给程序位列加 onClick 即变红）", () => {
  /* §1.8 / §1.10：每行只有 2 个可点区 —— 勾选框（1）+ 行本身（1）；程序位列是**只读徽标**。
     变异③：给页里「程序位列」的 render 加 `onClick` ⇒ 列定义出现 onClick ⇒ 本条变红。 */
  const shell = readCode("src/components/account-table.tsx");
  const shellClicks = (shell.match(/onClick=/g) || []).length;
  if (shellClicks !== 2) {
    throw new Error(`表格壳有 ${shellClicks} 处 onClick，应为 2（勾选单元格 + 行本身）`);
  }
  for (const rel of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(rel);
    const i = code.indexOf('key: "programs"');
    if (i < 0) throw new Error(`${path.basename(rel)} 找不到程序位列（key: "programs"）`);
    const obj = enclosingBraces(code, i);
    if (!obj) throw new Error(`${path.basename(rel)} 无法解析程序位列对象`);
    if (/onClick/.test(obj)) {
      throw new Error(`${path.basename(rel)} 的程序位列带 onClick —— 表格行超出 2 个可点区（应只读）`);
    }
    if (/<Button/.test(obj)) {
      throw new Error(`${path.basename(rel)} 的程序位列用了 <Button> —— 应只读徽标（§1.10）`);
    }
  }
  return "壳 2 处 onClick · 两页程序位列只读";
});

};
