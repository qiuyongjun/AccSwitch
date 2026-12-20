/**
 * P8 会话工作台 —— 第 6 目的地 + 能力门控 + Trae 结构化空态 + 分组工作台。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：WB_PAGE / TRAE_PAGE / registry 等只读源码入口。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, loadTs, localeValue, path, ROOT, scope, ts, fs, registry,
    WB_PAGE, TRAE_PAGE, APP_TSX,
  } = ctx;

/* ── P8 会话工作台（第 6 目的地 + 能力门控 + Trae 结构化空态）────────────────────
 *
 * 上面 83 条覆盖 P0–P11 + P6 + P7；P8 此前**一条都没有** ⇒「门禁全绿」证明不了
 * 「会话」入口真的受**能力门控**、Trae 直达会话页真的给**含出口**的结构化空态、
 * 且**不**列出 WorkBuddy 的会话组（否则用户会以为「会话已经复制过来了」）。下面锁住它们。
 *
 * ⚠️ 三条纪律（与上面各段一致）：
 *   ① 断言**只锚在代码上**（`readCode` 先剥注释）—— 锚在注释上会被「注释里写着反例」骗过去；
 *   ② 能跑真代码的就跑真代码（`DESTINATION_CAPABILITY` / `hasCapability` 从 `registry.ts`
 *      转译后直接调用）—— 比文本扫描更硬；
 *   ③ 每条都写明**变异落点**，T01 收尾时逐条打红（见各条注释的「变异①/②/③」）。
 *
 * ⚠️ **两套验收，各验各的对象**（P11 口径）：本文件验**真实应用**（`src/`）；
 *    原型套件 `docs/prototype/verify-behaviors.cjs` 验**原型**，**不动**。
 */

const SESSIONS_PAGE = "src/pages/SessionsPage.tsx";
const TRAE_SESSIONS_PAGE = "src/pages/TraeSessionsPage.tsx";
const SESSIONS_LOCALE_ZH = "src/locales/domains/sessions.zh.ts";
const SESSIONS_LOCALE_EN = "src/locales/domains/sessions.en.ts";

check("★ P8 「会话」目的地存在且**受能力门控**（`sessionCopy`，不是平台分支）", () => {
  /* 变异①（落点 = registry.ts）：把 `DESTINATION_CAPABILITY.sessions` 去掉或改成别的能力
     ⇒ 门控失效 ⇒ 本条变红。 */
  if (!registry.DESTINATIONS.includes("sessions")) {
    throw new Error("`DESTINATIONS` 缺 `sessions`");
  }
  if (registry.DESTINATION_CAPABILITY.sessions !== "sessionCopy") {
    throw new Error(
      `\`sessions\` 的能力门控应为 \`sessionCopy\`，实际 ${JSON.stringify(registry.DESTINATION_CAPABILITY.sessions)}`,
    );
  }
  /* 跑**真代码**验证门控效果：WB 有 `sessionCopy` ⇒ 渲染；Trae 无 ⇒ 不渲染。
     （与原型 `DESTINATIONS.filter((d) => !d.cap || caps.includes(d.cap))` 同一判据。） */
  const visibleFor = (product) =>
    registry.DESTINATIONS.filter((dest) => {
      const cap = registry.DESTINATION_CAPABILITY[dest];
      return cap === undefined || registry.hasCapability(product, cap);
    });
  const wb = visibleFor("workbuddy");
  const trae = visibleFor("trae");
  if (!wb.includes("sessions")) throw new Error("WorkBuddy 侧缺「会话」入口（能力门控误伤）");
  if (trae.includes("sessions")) {
    throw new Error("Trae 侧渲染了「会话」入口 —— Trae 无 `sessionCopy`（§3.15 能力边界）");
  }
  return `wb=${wb.length} 项（含 sessions） · trae=${trae.length} 项（无 sessions）`;
});

check("★ P8 侧栏 `scopedNav` 按能力门控过滤（改成不过滤即变红）", () => {
  /* 变异①（落点 = App.tsx）：把 `scopedNav` 改回 `DESTINATIONS.map(...)`（不按能力过滤）
     ⇒ Trae 会渲染「会话」入口 ⇒ 本条变红。⚠️ 只锚在**代码**上（先剥注释）。 */
  const app = readCode(APP_TSX);
  const m = app.match(/const scopedNav\s*=[\s\S]*?\n  \);/);
  if (!m) throw new Error("找不到 `scopedNav` 的 useMemo（断言失效：是否改名？）");
  const block = m[0];
  if (!/DESTINATION_CAPABILITY\[dest\]/.test(block)) {
    throw new Error("`scopedNav` 没有读 `DESTINATION_CAPABILITY` —— 入口不再受能力门控");
  }
  if (!/hasCapability\(product,/.test(block)) {
    throw new Error("`scopedNav` 没有按 `hasCapability` 过滤 —— Trae 会渲染「会话」入口");
  }
  return "scopedNav 走 DESTINATION_CAPABILITY + hasCapability";
});

check("★ P8 Trae 直达会话页 = **结构化空态**（四要素含出口；删出口即变红）", () => {
  /* 变异②（落点 = TraeSessionsPage.tsx）：删掉空态出口（`action={…}`）⇒ 本条变红
     （空态把用户丢在原地，§3.6 四要素缺一不可）。 */
  if (!fs.existsSync(path.join(ROOT, TRAE_SESSIONS_PAGE))) {
    throw new Error(`缺少 \`${TRAE_SESSIONS_PAGE}\``);
  }
  const code = readCode(TRAE_SESSIONS_PAGE);
  if (!/<EmptyState\b/.test(code)) throw new Error("Trae 会话页没有用 `EmptyState`（四要素）");
  for (const k of ["icon", "title", "description", "action"]) {
    if (!new RegExp(`\\b${k}=`).test(code)) throw new Error(`Trae 空态缺要素：${k}`);
  }
  /* 文案口径（§1.3）：说清「不支持」+ **原因**（平台自身的会话存储与云端归属）。 */
  const title = localeValue(SESSIONS_LOCALE_ZH, "sessions.unsupported.title");
  const desc = localeValue(SESSIONS_LOCALE_ZH, "sessions.unsupported.description");
  if (!/暂不支持会话管理/.test(title)) throw new Error(`Trae 空态标题没点明「暂不支持会话管理」：${title}`);
  if (!/云端归属/.test(desc)) throw new Error(`Trae 空态没说明原因（会话存储与云端归属）：${desc}`);
  /* 标题带 `{product}` 占位（跨语言都不写死产品名）；zh + en 同步。 */
  const enTitle = localeValue(SESSIONS_LOCALE_EN, "sessions.unsupported.title");
  if (!/\{product\}/.test(title) || !/\{product\}/.test(enTitle)) {
    throw new Error("Trae 空态标题未用 `{product}` 占位（写死了产品名）");
  }
  if (!code.includes("sessions.unsupported.title") || !code.includes("sessions.unsupported.action")) {
    throw new Error("Trae 空态没有引用 title / action 词条（死键）");
  }
  return `四要素齐备 · 「${title}」+ 原因 · zh/en 同步`;
});

check("★ P8 Trae 会话页**不列 WorkBuddy 会话组**（列出即变红）", () => {
  /* 变异③（落点 = TraeSessionsPage.tsx）：把副本视图（`SessionReplicaView`）/ 会话命令
     搬进 Trae 会话页 ⇒ 本条变红。理由（§3.15 能力边界）：列出 WB 会话会让用户以为
     「会话已经复制过来了」—— 这正是原型 `verify-behaviors.cjs` 单独守的那条边界。 */
  const code = readCode(TRAE_SESSIONS_PAGE);
  for (const bad of ["SessionReplicaView", "session-replica-view", "list_session_replicas", "list_sessions"]) {
    if (code.includes(bad)) {
      throw new Error(`Trae 会话页出现 WorkBuddy 会话组痕迹：${bad}（用户会以为「复制过来了」）`);
    }
  }
  return "无会话组视图 · 无会话命令";
});

check("★ P8 会话页骨架：空态含出口，且无客户端 Tab / 状态筛选（决策 #7 / §1.9）", () => {
  /* 决策 #7：会话复制只有 WorkBuddy 桌面 ⇒ 1 项 ⇒ **不渲染 Tab，也不保留结构**
     （为 1 项写映射表 = 死代码）；§1.9：无组状态 ⇒ 状态筛选整条不渲染。
     即「不出现第二个看起来能切的控件」。 */
  for (const rel of [SESSIONS_PAGE, TRAE_SESSIONS_PAGE]) {
    if (!fs.existsSync(path.join(ROOT, rel))) throw new Error(`缺少 \`${rel}\``);
    const code = readCode(rel);
    if (!/<EmptyState\b/.test(code) || !/action=\{/.test(code)) {
      throw new Error(`${path.basename(rel)} 的结构化空态缺出口（action）`);
    }
    for (const bad of ['role="tablist"', "<Tabs", "sessionFilter", "SESSION_CLIENTS"]) {
      if (code.includes(bad)) {
        throw new Error(`${path.basename(rel)} 出现客户端 Tab / 状态筛选痕迹：${bad}`);
      }
    }
  }
  return "两页空态含出口 · 无 Tab · 无状态筛选";
});

check("★ P8 词条 zh + en 同步（sessions 域逐键对齐，且已组合进词表）", () => {
  const zh = fs.readFileSync(path.join(ROOT, SESSIONS_LOCALE_ZH), "utf8");
  const en = fs.readFileSync(path.join(ROOT, SESSIONS_LOCALE_EN), "utf8");
  const keys = (src) => [...src.matchAll(/"(sessions\.[^"]+|nav\.sessions)"\s*:/g)].map((m) => m[1]);
  const zhKeys = new Set(keys(zh));
  const enKeys = new Set(keys(en));
  const missing = [...zhKeys].filter((k) => !enKeys.has(k));
  if (missing.length) throw new Error(`en 缺 ${missing.length} 个键：${missing.join(", ")}`);
  const extra = [...enKeys].filter((k) => !zhKeys.has(k));
  if (extra.length) throw new Error(`en 多出 ${extra.length} 个键：${extra.join(", ")}`);
  if (!zhKeys.has("nav.sessions")) throw new Error("缺侧栏标签键 `nav.sessions`");
  if (!/domains\/sessions\.zh/.test(readCode("src/locales/zh.ts"))) throw new Error("zh.ts 未组合 sessions 域");
  if (!/domains\/sessions\.en/.test(readCode("src/locales/en.ts"))) throw new Error("en.ts 未组合 sessions 域");
  /* 侧栏标签被 `DEST_META` 引用（死键护栏）。 */
  if (!/sessions:\s*\{\s*labelKey:\s*"nav\.sessions"/.test(readCode(APP_TSX))) {
    throw new Error("`DEST_META` 没有用 `nav.sessions`（死键）");
  }
  return `${zhKeys.size} 键 zh=en 且已组合 · nav.sessions 已引用`;
});

/* ──────────────────────────────────────────────────────────────────────────
 * P8 T02 · 副本只读视图（copy ledger → 连通成组）
 *
 * 数据源是**内部去重账本被提升为产品语义**（`session.rs`）⇒ 下面几条把「诚实标注 /
 * 不用时间冒充内容 / 两宿主同步 / 未知账号不吞 / 函数头注释」钉死。
 * 每条都写明**变异落点**，收尾时逐条打红。
 * ────────────────────────────────────────────────────────────────────────── */

const SESSION_REPLICAS_LIB = "src/lib/session-replicas.ts";
const SESSION_REPLICA_VIEW = "src/components/sessions/session-replica-view.tsx";
const SESSION_RS = "crates/buddy-switch-core/src/modules/session.rs";

check("★ P8 T02 副本视图 `partial: true` 锁死 + shipped 文案固定「仅显示经本应用复制过会话」", () => {
  /* 变异①（落点 = session-replicas.ts）：把 `buildGroupViews` 的 `partial: true` 改成 `false`
     ⇒ 本条变红（诚实性失去类型 / 运行时双重锁定）。
     ⚠️ 只锚**返回值**（`buildGroupViews` 函数体），不锚接口声明 —— 否则改返回值也不会红。 */
  const lib = readCode(SESSION_REPLICAS_LIB);
  const buildFn = lib.match(/export function buildGroupViews[\s\S]*?\n}/);
  if (!buildFn) throw new Error("找不到 `buildGroupViews` 函数体（断言失效：是否改名？）");
  if (!/partial:\s*true/.test(buildFn[0])) {
    throw new Error("`buildGroupViews` 返回值未含 `partial: true` —— 诚实标注（§3.5）失去锁定");
  }
  /* 视图必须**消费** `partial`（否则它是个死字段，改 false 也没人管）。 */
  const view = readCode(SESSION_REPLICA_VIEW);
  if (!/group\.partial/.test(view)) {
    throw new Error("视图没有消费 `group.partial` —— 诚实标注在运行时不可达（死字段）");
  }
  /* 固定文案（§1.4 硬约束 ③）：ledger 只覆盖「经本应用复制过」的会话。 */
  const note = localeValue(SESSIONS_LOCALE_ZH, "sessions.replica.partialNote");
  if (!/仅显示经本应用复制过/.test(note)) {
    throw new Error(`固定文案缺失 / 被改：「${note}」（禁止「全部副本」口径）`);
  }
  /* ★ 口径（lead 裁决 2026-10-06）：**shipped 文案零出现**「全部副本」——
     范围 = `src/locales/**` 的 shipped 词条（zh/en）+ 渲染视图源码（均**剥注释**）。
     ⚠️ **注释 / 门禁负断言 / 设计文档 / 原型不算** —— 注释里「禁止用它」本身就含该词，
        字面「全仓零出现」不可能成立（见 `P8-ARCH.md` §1.4）。 */
  for (const [label, text] of [
    ["sessions.zh（shipped 词条）", readCode(SESSIONS_LOCALE_ZH)],
    ["sessions.en（shipped 词条）", readCode(SESSIONS_LOCALE_EN)],
    ["view（shipped 渲染源码）", view],
  ]) {
    if (/全部副本/.test(text) || /all replicas/i.test(text)) {
      throw new Error(`${label} 出现「全部副本」假承诺（§3.5）`);
    }
  }
  return `partial:true 锁死 · shipped 文案「${note}」· 视图消费 partial`;
});

check("★ P8 不用 `updatedAt` 冒充「落后 / 最新」（**仍**是红线，§3.15.2）", () => {
  /* 变异：用 `updatedAt` 排序 / 派生「落后 / 分叉 / 最新」⇒ 本条变红。
     ⚠️ **本条曾把 `behind` / `diverge` / `latest` 也列为违禁词** —— 那是**过度实现**：
     它的本意是「**禁止用时间派生**」，不是「禁止状态名」。现在这些词是**内容级**状态的
     合法名字（由 jsonl 指纹派生）⇒ 已从违禁表移除；**但红线本身不变**：
     `updatedAt` **仍不得**参与任何状态派生或排序。 */
  const files = [SESSION_REPLICAS_LIB, SESSION_REPLICA_VIEW];
  // 只留「假派生」的命名痕迹（`isLatest` / `isBehind` = 由时间推出的变量名）。
  const forbidden = ["落后", "分叉", "isLatest", "isBehind"];
  for (const rel of files) {
    const code = readCode(rel);
    for (const bad of forbidden) {
      if (code.includes(bad)) {
        throw new Error(`${rel} 出现状态派生痕迹「${bad}」—— 不许用时间冒充内容（§3.15.2）`);
      }
    }
    if (/\.sort\s*\([^)]{0,200}updatedAt/s.test(code)) {
      throw new Error(`${rel} 用 \`updatedAt\` 排序 —— 这就是「最新」的假派生（§1.2）`);
    }
  }
  /* 正向：视图里 `updatedAt` 只能走纯格式化器 `formatDate`，不得参与比较 / 状态。 */
  const view = readCode(SESSION_REPLICA_VIEW);
  if (!/formatDate\(row\.updatedAt\)/.test(view)) {
    throw new Error("视图未把 `updatedAt` 交给 `formatDate` 作纯事实渲染");
  }
  return `无状态派生 · updatedAt 仅经 formatDate 渲染 · 无 updatedAt 排序`;
});

check("★ P8 T02 后端只回 ledger 确有的字段（不臆造 title / updatedAt / hasHistory）", () => {
  /* 变异：在 `replica_groups_from_ledger` 的副本 json! 里加 `title` / `updatedAt` 等 ⇒ 变红。
     （后端**只回** accountUid / sessionId / region，其余由前端 join，§3.1 注。） */
  const code = readCode(SESSION_RS);
  const m = code.match(/fn replica_groups_from_ledger[\s\S]*?\n}/);
  if (!m) throw new Error("找不到 `replica_groups_from_ledger`（断言失效：是否改名？）");
  for (const bad of ["title", "updatedAt", "hasHistory", "cwd"]) {
    if (new RegExp(`"${bad}"`).test(m[0])) {
      throw new Error(`后端副本行臆造了字段 "${bad}"（ledger 里没有，应由前端 join）`);
    }
  }
  for (const good of ["accountUid", "sessionId", "region"]) {
    if (!new RegExp(`"${good}"`).test(m[0])) {
      throw new Error(`后端副本行缺字段 "${good}"`);
    }
  }
  return "只回 accountUid / sessionId / region";
});

check("★ P8 T02 两宿主同步：`list_session_replicas` 四处齐备（缺一即变红）", () => {
  /* 变异：任一侧漏改（桌面端命令 / server 路由 / invoke 登记 / 前端 ROUTES）⇒ 变红。 */
  const checks = [
    ["src-tauri/src/commands.rs", /pub\s+async\s+fn\s+list_session_replicas\s*\(/],
    ["crates/buddy-switch-server/src/api.rs", /async\s+fn\s+api_session_replicas\s*\(/],
    ["crates/buddy-switch-server/src/api.rs", /\.route\s*\(\s*"\/api\/sessions\/replicas"\s*,\s*get\s*\(\s*api_session_replicas\s*\)\s*\)/],
    ["src-tauri/src/lib.rs", /commands::list_session_replicas\b/],
    ["src/lib/api.ts", /list_session_replicas:\s*\{\s*method:\s*"GET",\s*path:\s*"\/api\/sessions\/replicas"\s*\}/],
    ["src/lib/api.ts", /call\s*\(\s*"list_session_replicas"/],
  ];
  for (const [rel, re] of checks) {
    if (!re.test(readCode(rel))) throw new Error(`${rel} 未接上 list_session_replicas（${re}）`);
  }
  return "commands.rs · api.rs（handler+route）· lib.rs · api.ts（ROUTES+call）";
});

check("★ P8 T02 未知账号仍列出（uid 前缀 + 「未知账号」标注，✅ #3）", () => {
  /* 变异⑥（落点 = session-replicas.ts）：uid 不在账号库时**不显示该副本**（吞行）⇒ 变红。
     理由：缺一行会让用户以为「这条副本没有来源」，而实际是「来源账号已删 / 未保存」——
     两者含义完全不同（§1.5）。 */
  const lib = readCode(SESSION_REPLICAS_LIB);
  if (!/sessions\.replica\.unknownAccount/.test(lib)) {
    throw new Error("未对「uid 不在账号库」做 uid 前缀 + 「未知账号」标注（会吞掉副本行）");
  }
  const fallback = localeValue(SESSIONS_LOCALE_ZH, "sessions.replica.unknownAccount");
  if (!/\{uid\}/.test(fallback) || !/未知账号/.test(fallback)) {
    throw new Error(`未知账号文案应含 \`{uid}\` 前缀 + 「未知账号」：${fallback}`);
  }
  /* 反向：不得因为 uid 未知就 `filter` 掉该行（行数恒等于 replicas 数）。 */
  if (/replicas\s*\.\s*filter\s*\(/.test(lib)) {
    throw new Error("`buildGroupViews` 对 replicas 做了 filter —— 未知账号会被吞掉");
  }
  return `标注「${fallback}」· 不 filter 副本行`;
});

check("★ P8 T02 函数头注释存在（**注释文本回归护栏**，删注释即变红）", () => {
  /* 变异③（落点 = session.rs）：删掉 `list_replica_groups_for` 的函数头注释 ⇒ 本条变红。
     理由：否则将来有人**优化去重**会**静默改变 P8 的行为**（最难查的一类缺陷，§1.4 硬约束 ⑤）。
     ⚠️ 这里读**原始文件**（不剥注释）—— 断言的对象就是注释本身。
     ⚠️ **本条不是行为覆盖** —— 注释不是行为：它只能防「注释被误删」，**不能**证明行为正确，
        且可被「随便写一句注释」满足。**真正的保证在代码评审**（见 `P8-ARCH.md` §4 T04）；
        本断言仅作**注释文本回归护栏**，如实描述其能力边界。 */
  const raw = fs.readFileSync(path.join(ROOT, SESSION_RS), "utf8");
  if (!/这是一个内部去重账本被提升为产品语义；改动去重逻辑前先看这里/.test(raw)) {
    throw new Error("`list_replica_groups_for` 缺「内部去重账本被提升为产品语义」函数头注释（✅ #1）");
  }
  return "函数头注释存在（注释文本回归护栏；非行为覆盖）";
});

/* ──────────────────────────────────────────────────────────────────────────
 * P8 T03 · 统一重启确认流程（§3.15.3）
 *
 * 一条流程**跨程序位复用**；**CLI 例外**：CLI 切换**不重开**客户端，但**当前 CLI 会话会中断**
 * ⇒ 文案**禁止**写「自动重开」（写即假承诺，§3.5 红线）。下面把这条钉死，并锁住
 * 「默认勾选 + 未保存提示 + 只有一条流程 + 不出现第二个假控件」。
 * 每条都写明**变异落点**。
 * ────────────────────────────────────────────────────────────────────────── */

const RESTART_CONFIRM_DIALOG = "src/components/restart-confirm-dialog.tsx";
const SWITCH_ACCOUNT_DIALOG = "src/components/switch-account-dialog.tsx";

check("★ P8 T03 CLI 例外**不写「自动重开」**，如实写「当前 CLI 会话会中断」（改文案即变红）", () => {
  /* 变异①（落点 = sessions.zh.ts / sessions.en.ts）：把任一 CLI 文案改成「自动重开」⇒ 本条变红。
     依据：CLI 切换**只更新认证配置、不重开客户端**（`programs.rs` 的 CLI 适配器忽略 `restart`）
     ⇒ 写「自动重开」是假承诺（§3.15.3 / §3.5）。 */
  const zhCli = [
    localeValue(SESSIONS_LOCALE_ZH, "sessions.restart.cliTitle"),
    localeValue(SESSIONS_LOCALE_ZH, "sessions.restart.cliDescription"),
    localeValue(SESSIONS_LOCALE_ZH, "sessions.restart.cliWarning"),
  ].join(" ");
  if (/自动重开/.test(zhCli)) {
    throw new Error(`CLI 文案出现「自动重开」假承诺：${zhCli}`);
  }
  if (!/中断/.test(zhCli)) {
    throw new Error(`CLI 文案未如实写「当前 CLI 会话会中断」：${zhCli}`);
  }
  const enCli = [
    localeValue(SESSIONS_LOCALE_EN, "sessions.restart.cliTitle"),
    localeValue(SESSIONS_LOCALE_EN, "sessions.restart.cliDescription"),
    localeValue(SESSIONS_LOCALE_EN, "sessions.restart.cliWarning"),
  ].join(" ");
  if (/auto[- ]?reopen/i.test(enCli)) throw new Error(`CLI en 文案出现自动重开假承诺：${enCli}`);
  if (!/interrupt/i.test(enCli)) throw new Error(`CLI en 文案未写「interrupt」：${enCli}`);
  /* 纯函数：CLI ⇒ **不渲染**「自动重开」勾选（`autoReopen: false`）；非 CLI ⇒ 默认开（`true`）。
     ⚠️ 只锚**返回值**（`restartConfirmCopy` 函数体），不锚接口声明。 */
  const dialog = readCode(RESTART_CONFIRM_DIALOG);
  const fn = dialog.match(/export function restartConfirmCopy[\s\S]*?\n}/);
  if (!fn) throw new Error("找不到 `restartConfirmCopy` 函数体（断言失效：是否改名？）");
  if (!/autoReopen:\s*false/.test(fn[0])) {
    throw new Error("`restartConfirmCopy` 的 CLI 分支未关掉「自动重开」（应 `autoReopen: false`）");
  }
  if (!/autoReopen:\s*true/.test(fn[0])) {
    throw new Error("`restartConfirmCopy` 的非 CLI 分支未默认「自动重开」（应 `autoReopen: true`）");
  }
  return `CLI 文案无「自动重开」且写「中断」· CLI autoReopen:false / 非 CLI autoReopen:true`;
});

check("★ P8 T03 重启确认默认勾选「自动重开」+ 显式「未保存文件可能丢失」提示（删即变红）", () => {
  const dialog = readCode(RESTART_CONFIRM_DIALOG);
  /* 默认勾选（§3.15.3）：`autoReopen` 初值必须为 `true`。 */
  if (!/const\s*\[\s*autoReopen\s*,\s*setAutoReopen\s*\]\s*=\s*useState\(true\)/.test(dialog)) {
    throw new Error("「自动重开」未默认勾选（应 `const [autoReopen, setAutoReopen] = useState(true)`）");
  }
  /* 必须**显式**提示未保存文件风险；且该提示必须被**引用**（否则是死键 / 提示消失）。 */
  const warn = localeValue(SESSIONS_LOCALE_ZH, "sessions.restart.unsavedWarning");
  if (!/未保存/.test(warn)) throw new Error(`未显式提示「未保存文件可能丢失」：${warn}`);
  if (!/sessions\.restart\.unsavedWarning/.test(dialog)) {
    throw new Error("重启确认框未引用「未保存文件」提示词条（死键 / 风险提示消失）");
  }
  return `默认勾选 useState(true) · 提示「${warn}」`;
});

check("★ P8 T03 所有客户端切换走**同一条**确认流程（WorkBuddy + IDE + CLI + Trae；去掉任一处即变红）", () => {
  /* 变异：把某个客户端的切换点直接调 API（不经确认）/ 删掉该页的 `<RestartConfirmDialog>`
     ⇒ 本条变红。理由：**同一功能在不同客户端行为不一致是缺陷** —— 用户会发现「为什么切 CLI
     会提醒、切 IDE 不提醒」，然后**不再相信这个提醒**（§3.15.3）。 */
  // ① WorkBuddy 桌面（SwitchAccountDialog）
  const sd = readCode(SWITCH_ACCOUNT_DIALOG);
  if (!/<RestartConfirmDialog\b/.test(sd)) throw new Error("WorkBuddy 切换未复用确认流程");
  if (!/isCli=\{/.test(sd)) throw new Error("switch-account-dialog 未传 `isCli`（CLI 例外不可达）");
  if (/自动重开/.test(sd)) {
    throw new Error("switch-account-dialog 自写「自动重开」—— 应复用统一确认流程（会漂移）");
  }
  // ② CodeBuddy IDE + CLI（AccountsPage，共用一个确认框）
  const ap = readCode(WB_PAGE);
  if (!/<RestartConfirmDialog\b/.test(ap)) {
    throw new Error("AccountsPage 未复用确认流程（IDE / CLI 切换未接）");
  }
  if (!/\bisCli\b/.test(ap)) {
    throw new Error("AccountsPage 未使用 `isCli` —— CLI 例外分支不可达（死代码）");
  }
  if (!/function onSwitchCodebuddyCnIde[\s\S]{0,200}setRestartConfirm\(/.test(ap)) {
    throw new Error("CodeBuddy IDE 切换未先打开确认框（直接切换 = 行为不一致）");
  }
  if (!/function onSwitchCodebuddyCli[\s\S]{0,200}setRestartConfirm\(/.test(ap)) {
    throw new Error("CodeBuddy CLI 切换未先打开确认框");
  }
  // ③ TraeWork / TraeCode（TraeAccountsPage）
  const tp = readCode(TRAE_PAGE);
  if (!/<RestartConfirmDialog\b/.test(tp)) {
    throw new Error("TraeAccountsPage 未复用确认流程（TraeWork / TraeCode 切换未接）");
  }
  /* ★ 2026-10-10：Trae 的切换点从**内联箭头**抽成具名函数 `requestSwitchTo`
     —— 因为「切换到此账号」现在**卡片与抽屉两处**都要用，两处各写一遍内联箭头
     正是「同一动作两种实现」的分叉来源（本仓在确认流程 / 保存登录态上都栽过）。
     2026-12-11：移除登录引导，缺快照与普通切换共用一次确认；
     重建开关只能从用户确认处传给后端，准备阶段不得调用写接口。 */
  if (!/onSwitchTo=\{requestSwitchTo\}/.test(tp)) {
    throw new Error("Trae 的 `onSwitchTo` 未接 `requestSwitchTo`（切换入口失联）");
  }
  if (!/function requestSwitchTo\([\s\S]{0,2000}?setSwitchConfirm\(/.test(tp)) {
    throw new Error("Trae 的 `requestSwitchTo` 未打开重启确认框（普通切换直接执行 = 行为不一致）");
  }
  if (!/prepareTraeSwitch\(/.test(tp) || !/target\.rebuildMissingSnapshot/.test(tp)) {
    throw new Error("Trae 缺快照切换未接只读准备与确认后的重建开关");
  }
  const preparation = readCode("src/lib/trae-switch.ts");
  if (/traeSwitchAccount\s*\(/.test(preparation)) {
    throw new Error("Trae 切换准备阶段调用写接口，绕过用户确认");
  }
  if (/TraeClientLoginGuideDialog|setLoginGuide/.test(tp)) {
    throw new Error("Trae 切换仍接入已移除的登录引导");
  }
  return "SD(WorkBuddy) + AccountsPage(IDE/CLI) + TraeAccountsPage(Trae) 同一条流程";
});

check("★ 2026-12-19 WorkBuddy 其余程序位切换接入页面状态条与启动等待（CLI / IDE / 插件）", () => {
  /* 主桌面切换（SwitchAccountDialog）已在页头 `SwitchProgressBanner` 呈现进度；
     CodeBuddy IDE / CLI / VS Code 扩展 / JetBrains 插件四个程序位此前只有 toast，
     同页两套反馈。本断言锁住它们统一走 `runSlotSwitch`：
       - 开始 / 结束落页头状态条（`switchProgress.begin` + `op.settle`）；
       - 确已发起启动时进入 launching 并 `waitForClientRunning(launch.probe)`；
       - 关掉但重开失败落 warning（`launch.failed`），不冒充成功；
       - 切换进行中再次点任何程序位入口被 `pageSwitchActive()` 拦下（页面关框后可交互）。 */
  const ap = readCode(WB_PAGE);
  if (!/async function runSlotSwitch\(/.test(ap)) throw new Error("缺 `runSlotSwitch`（其余程序位未接入统一执行）");
  if (!/switchProgress\.begin\(/.test(ap)) throw new Error("其余程序位切换未写页头状态条（switchProgress.begin）");
  if (!/waitForClientRunning\(launch\.probe,\s*\{\s*signal:\s*op\.signal\s*\}\)/.test(ap)) {
    throw new Error("其余程序位切换未在发起启动后等客户端真的在跑（launch.probe）");
  }
  if (!/phase:\s*"warning"/.test(ap) || !/switchedNotLaunched/.test(ap)) {
    throw new Error("其余程序位切换缺警告态（启动失败 / 超时不得冒充完成）");
  }
  if (!/const slotSwitchRef = useRef\(false\)/.test(ap)) {
    throw new Error("缺 `slotSwitchRef` 同步防重入（四个程序位共用）");
  }
  const slotCalls = (ap.match(/await runSlotSwitch\(\{/g) || []).length;
  if (slotCalls < 3) {
    throw new Error(`只有 ${slotCalls} 处走 runSlotSwitch（CLI / IDE / 插件统一实现应 ≥3）`);
  }
  for (const fn of ["onSwitchCodebuddyCli", "onSwitchCodebuddyCnIde", "onSwitchVscodePlugin", "onSwitchJetbrainsPlugin"]) {
    if (!new RegExp(`function ${fn}\\([\\s\\S]{0,240}?pageSwitchActive\\(\\)`).test(ap)) {
      throw new Error(`\`${fn}\` 未在切换进行中拦截再次进入（会并发两轮切换）`);
    }
    if (!new RegExp(`function ${fn}\\([\\s\\S]{0,300}?setRestartConfirm\\(`).test(ap)) {
      throw new Error(`\`${fn}\` 未先走统一确认框`);
    }
  }
  if (!/classifyLaunch[\s\S]{0,400}?closedByUs/.test(ap)) {
    throw new Error("插件切换未按 `restarted` / `closedByUs` 区分完成与重开失败警告");
  }
  return `runSlotSwitch ×${slotCalls} · 页头状态条 + 启动等待 + 警告态 + 进行中拦截`;
});

check("★ P8 T03 重启确认**无客户端 Tab / 选择器**（客户端 1 项 ⇒ 加 Tab 即变红，决策 #7）", () => {
  /* 变异②（落点 = restart-confirm-dialog.tsx）：给确认框加客户端 Tab / 选择器 ⇒ 本条变红。
     依据（§3.15.1 / 决策 #7）：目标客户端由调用方给定（**单客户端**）⇒ 单选项的切换器是假控件；
     「不许出现第二个看起来能切的控件」。 */
  const dialog = readCode(RESTART_CONFIRM_DIALOG);
  for (const bad of ["<Tabs", 'role="tablist"', "TabsList", "TabsTrigger"]) {
    if (dialog.includes(bad)) {
      throw new Error(`重启确认框出现客户端 Tab / 切换器痕迹：${bad}（单选项的假控件）`);
    }
  }
  return "确认框无 Tab / 无客户端选择器";
});

check("★ P8 侧栏徽章：**只读已加载 store** + 三枚（账号/网关/会话）+ 各自 `>0` 才渲染", () => {
  /* ⚠️ **本条曾断言「徽章恒不渲染」** —— 依据是「无组状态 ⇒ 徽章数据源恒空」。
     **那个前提已不成立**：现在有**内容级**组状态（jsonl 指纹派生）⇒ 徽章有真实数据源。
     ⇒ 断言改为守「**别做成假徽章**」这件事本身：
     ① 徽章出自纯函数 `navBadge`，覆盖原型 `renderNav` 的三枚（账号数 / 网关密钥数 / 会话待同步数）；
     ② **只读已加载的 store**（`App` 里不许主动 `load` —— 否则每次开应用都读一遍 jsonl /
        打一次密钥接口）；
     ③ **每个分支都 `> 0` 才给值**（不摆「0」，§3.4 规则 1），其余目的地恒 `null`。 */
  const app = readCode(APP_TSX);
  if (!/pendingSyncCount/.test(app)) throw new Error("侧栏没有待同步计数（behind + diverge）");
  if (!/data-badge=\{item\.dest === "sessions" \? "pending-sync"/.test(app)) {
    throw new Error("会话徽章没有可断言的落点");
  }
  for (const loader of [
    "useSessionsStore.getState().load",
    "useGatewayStore.getState().load",
  ]) {
    if (app.includes(loader)) {
      throw new Error(`\`App\` 里主动加载了数据（${loader}）—— 徽章应只读已加载的 store`);
    }
  }
  const nav = app.match(/const scopedNav\s*=[\s\S]*?\n  \);/);
  if (!nav) throw new Error("找不到 `scopedNav` 的 useMemo（断言失效：是否改名？）");
  if (!/badge:\s*navBadge\(dest\)/.test(nav[0])) {
    throw new Error("scopedNav 没调用 `navBadge` —— 徽章口径又散回各处");
  }
  // 三条数据源 + 三条 `> 0` 门控（缺一条就会出现「0」徽章或挂错条目）。
  const badge = app.match(/function navBadge\([\s\S]*?\n  \}/);
  if (!badge) throw new Error("找不到 `navBadge` 函数体（断言失效：是否改名？）");
  for (const need of ['dest === "accounts"', 'dest === "sessions"', 'dest === "gateway"']) {
    if (!badge[0].includes(need)) throw new Error(`navBadge 缺少分支 ${need}`);
  }
  const zeroGates = (badge[0].match(/> 0 \? \{ n[:,]/g) || []).length;
  if (zeroGates !== 3) {
    throw new Error(`navBadge 里 \`> 0\` 门控只有 ${zeroGates} 处，应 3 处（不摆「0」徽章）`);
  }
  if (!/return null;\s*\n  \}/.test(badge[0])) {
    throw new Error("navBadge 缺少兜底 `return null` —— 用量/设置不该有徽章");
  }
  return "只读已加载 store + 三枚徽章 + 各自 >0 才渲染";
});

/* ──────────────────────────────────────────────────────────────────────────
 * P4 迁移能力（原三步向导；2026-12-19 方案 A 起收进统一确认框的可选折叠区）
 *
 * 依据：`docs/specs/P4-MIGRATION-ARCH.md` §1.3（能力边界）/ §1.5（如实汇总）/
 * §4 T05 / §6 决策记录（#1 收窄为 WB 内跨 region · #2 来源只限当前账号 · #4 不可逆提示 · #5 抽屉）。
 *
 * 这些断言锁住向导**最容易回退**的判据（每条都写明变异落点）：
 *   ① 跨产品来源不可点（`aria-disabled` 的 div，不是 button）+ 原因如实；
 *   ② 「已选 N / M」单一计数口径（`treeSelectionStats` 只调一次，树与确认页共用 `stats`）；
 *   ③ `selectAll` 全不选⇒空集 / 全选⇒全部（跑真代码，计数归零/恢复）；
 *   ④ 确认页如实汇总（zh+en 文案 + 数字取自同一 `stats`）；
 *   ⑤ 既有行为未因向导化丢失（doSwitch / 重启确认 / 权限自愈 / 进度双通道）；
 *   ⑥ 来源账号只限「各 scope 当前账号」（决策 #2，不许任选账号）；
 *   ⑦ 复用统一确认框（`RestartConfirmDialog` / Radix Dialog），不另起抽屉或手写模态；
 *   ⑧ 默认简单确认 + 迁移折叠区默认收起（`migrationOpen` 门控，不展开不迁移）。
 *
 * ⚠️ ⑦ 只锚**结构**（Sheet ← @radix-ui/react-dialog）—— **不证明**运行时的焦点陷阱 /
 * 焦点归还行为（那需要真实浏览器，见 T05 报告的人工步骤）。**本条如实描述其能力边界**。
 * ────────────────────────────────────────────────────────────────────────── */

const WB_ACCOUNTS_LOCALE_ZH = "src/locales/domains/wbAccounts.zh.ts";
const WB_ACCOUNTS_LOCALE_EN = "src/locales/domains/wbAccounts.en.ts";
const SOURCE_ACCOUNT_PICKER = "src/components/switch-account/source-account-picker.tsx";
const MIGRATION_SUMMARY = "src/components/switch-account/migration-summary.tsx";
const SESSION_TREE_LIB = "src/lib/session-tree.ts";

check("★ P4-MIGRATION 跨产品来源**不可点**（`aria-disabled` 的 `<div>`，不是 `<button>`）+ 原因如实", () => {
  /* 变异①（落点 = source-account-picker.tsx）：把「不支持会话复制」分支的 `<div>` 改成 `<button>`
     ⇒ 本条变红。理由：**让用户点一个做不到的入口** = 假承诺（§3.5 / 决策 #1）。
     依据：会话复制绑死 WorkBuddy 数据三件套，Trae 无等价物 ⇒ 跨产品来源后端不支持。 */
  const code = readCode(SOURCE_ACCOUNT_PICKER);
  const start = code.indexOf("if (!option.supportsSessionCopy)");
  const end = code.indexOf("const selected = option.scope === selectedScope;");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("找不到跨产品来源分支的边界（断言失效：是否改名？）");
  }
  const branch = code.slice(start, end);
  if (/<button\b/.test(branch)) {
    throw new Error("跨产品来源渲染成了 `<button>` —— 用户能点一个做不到的入口（假承诺）");
  }
  if (!/aria-disabled="true"/.test(branch)) {
    throw new Error("跨产品来源缺 `aria-disabled=\"true\"`（可交互性未声明）");
  }
  if (!/<Ban\b/.test(branch)) {
    throw new Error("跨产品来源缺 `Ban` 图标（原因不可见）");
  }
  /* 反向：支持会话复制的来源项**必须**是 button（否则来源无法选择）。 */
  if (!/<button\b/.test(code)) {
    throw new Error("支持会话复制的来源项不是 `<button>`（无法选择来源）");
  }
  /* 文案如实（zh + en 同步）。 */
  const zh = localeValue(WB_ACCOUNTS_LOCALE_ZH, "wbAccounts.wizard.sourceUnsupported");
  if (!/不支持会话复制/.test(zh)) throw new Error(`跨产品原因未如实写「不支持会话复制」：${zh}`);
  if (!/WorkBuddy/.test(zh)) throw new Error(`原因未点明依赖 WorkBuddy 的会话存储：${zh}`);
  const en = localeValue(WB_ACCOUNTS_LOCALE_EN, "wbAccounts.wizard.sourceUnsupported");
  if (!/doesn't support session copy/i.test(en)) throw new Error(`en 原因文案未如实：${en}`);
  return `div[aria-disabled] + Ban · zh「${zh}」`;
});

check("★ P4-MIGRATION 全仓无「已打通」假承诺（注释里的**禁令**不算 —— 那是「禁止写它」）", () => {
  /* 变异②（落点 = wbAccounts.zh.ts / .en.ts 或 source-account-picker.tsx 的**界面文案**）：
     写一句「已打通 WB→Trae」⇒ 本条变红。理由：§6 #1 文案红线（假承诺，§3.5）。
     ⚠️ 本断言只查**去掉注释后的代码 + 词表字面量**：注释里写「不许写已打通」是**护栏**，
        不是承诺 —— 把它算作违规会自相矛盾（见 source-account-picker 头注释）。 */
  const targets = [SOURCE_ACCOUNT_PICKER, WB_ACCOUNTS_LOCALE_ZH, WB_ACCOUNTS_LOCALE_EN];
  const bad = [];
  for (const rel of targets) {
    const code = readCode(rel); // 已剥注释 ⇒ 只留代码与字符串字面量
    if (/已打通|打通了|已经打通/.test(code)) bad.push(rel);
  }
  if (bad.length) throw new Error(`出现「已打通」类假承诺（WB→Trae 未打通）：${bad.join(", ")}`);
  return "代码 + 词表均无「已打通」（注释里的禁令不计）";
});

check("★ P4-MIGRATION 「已选 N / M」单一计数口径（`treeSelectionStats` 只调一次，树与确认页共用同一 `stats`）", () => {
  /* 变异③（落点 = switch-account-dialog.tsx）：让确认页**自己**再算一遍 stats（或另建一个
     `treeSelectionStats` 调用）⇒ 本条变红。理由：两处各算一次 ⇒ 全选/全不选时可能不一致
     （§1.5「确认页数字必须等于实际执行」）。 */
  const dialog = readCode(SWITCH_ACCOUNT_DIALOG);
  const calls = dialog.match(/treeSelectionStats\s*\(/g) || [];
  if (calls.length !== 1) {
    throw new Error(`\`treeSelectionStats\` 被调用 ${calls.length} 次（期望 1 —— 多处各算会漂移）`);
  }
  if (!/const stats\s*=\s*treeSelectionStats\(tree,\s*selected\)/.test(dialog)) {
    throw new Error("未把 `treeSelectionStats(tree, selected)` 赋给单一 `stats`");
  }
  const passCount = (dialog.match(/stats=\{stats\}/g) || []).length;
  if (passCount < 2) throw new Error(`\`stats\` 只传了 ${passCount} 处（期望 ≥2：会话树 + 确认页）`);
  if (!/<SessionTree[\s\S]{0,400}?stats=\{stats\}/.test(dialog)) {
    throw new Error("会话树（第 2 步）未收到共享 `stats`");
  }
  if (!/<MigrationSummary[\s\S]{0,400}?stats=\{stats\}/.test(dialog)) {
    throw new Error("确认页（第 3 步）未收到共享 `stats`");
  }
  /* 确认页**不得**自算（自算 = 第二个口径）。 */
  const summary = readCode(MIGRATION_SUMMARY);
  if (/treeSelectionStats\s*\(/.test(summary)) {
    throw new Error("确认页自己又算了一遍 stats（与第 2 步口径可能漂移）");
  }
  return `treeSelectionStats 1 次 · stats={stats} ${passCount} 处（树 + 确认页）`;
});

check("★ P4-MIGRATION `selectAll` 全不选⇒空集 / 全选⇒全部（**跑真代码**，计数归零/恢复）", () => {
  /* 变异④（落点 = src/lib/session-tree.ts 的 `selectAll`）：把 `if (!on) return new Set()`
     改成 `return new Set(treeSessionIds(tree))`（全不选仍全选）⇒ 本条变红。
     依据：原型 B1 断言 4「会话树可全不选 → 计数归零，再全选恢复」。 */
  const st = loadTs(path.join(ROOT, SESSION_TREE_LIB));
  const tr = (k) => k;
  const sessions = [
    { id: "a1", title: "A1", cwd: "/w/alpha", updatedAt: 1, hasHistory: true, isPlayground: true },
    { id: "b1", title: "B1", cwd: "/w/beta", updatedAt: 2, hasHistory: false, isPlayground: false },
    { id: "b2", title: "B2", cwd: "/w/beta", updatedAt: 3, hasHistory: true, isPlayground: false },
  ];
  const tree = st.buildSessionTree(sessions, tr);
  const none = st.selectAll(tree, false);
  const all = st.selectAll(tree, true);
  if (none.size !== 0) {
    throw new Error(`\`selectAll(tree, false)\` 返回 ${none.size} 个（期望 0 —— 必须归零，不是保留原样）`);
  }
  if (all.size !== 3) throw new Error(`\`selectAll(tree, true)\` 返回 ${all.size} 个（期望 3）`);
  const sNone = st.treeSelectionStats(tree, none);
  const sAll = st.treeSelectionStats(tree, all);
  if (sNone.selected !== 0) throw new Error(`全不选后 selected=${sNone.selected}（期望 0）`);
  if (sAll.selected !== sAll.total) {
    throw new Error(`全选后 selected=${sAll.selected} ≠ total=${sAll.total}（应恢复为满选）`);
  }
  return `selectAll(false)=∅ · selectAll(true)=全部(${all.size}) · 计数 0→${sAll.selected}/${sAll.total}`;
});

check("★ P4-MIGRATION 确认页如实汇总「已选 {n} 个会话 / {d} 个目录」（zh+en，数字取自同一 `stats`）", () => {
  /* 变异⑤（落点 = migration-summary.tsx）：把会话汇总写死成「已选 N 个会话」不随选择变
     ⇒ 本条变红。依据：原型 B1 断言 5 + §1.5「数字必须等于实际执行」。 */
  const zh = localeValue(WB_ACCOUNTS_LOCALE_ZH, "wbAccounts.wizard.confirmSessions");
  if (!/已选/.test(zh) || !/\{n\}/.test(zh) || !/个会话/.test(zh) || !/\{d\}/.test(zh) || !/个目录/.test(zh)) {
    throw new Error(`确认页会话汇总口径不符（应含「已选 {n} 个会话 / {d} 个目录」）：${zh}`);
  }
  const en = localeValue(WB_ACCOUNTS_LOCALE_EN, "wbAccounts.wizard.confirmSessions");
  if (!/\{n\}/.test(en) || !/\{d\}/.test(en) || !/sessions/i.test(en) || !/folders/i.test(en)) {
    throw new Error(`en 确认页会话汇总口径不符：${en}`);
  }
  const summary = readCode(MIGRATION_SUMMARY);
  if (!/stats\.selected/.test(summary) || !/stats\.dirsSelected/.test(summary)) {
    throw new Error("确认页数字未取自 `stats.selected` / `stats.dirsSelected`（可能写死）");
  }
  if (!/confirmSessions/.test(summary)) throw new Error("确认页未引用 `confirmSessions` 词条");
  /* 「影响」行（断言 5 要求含「影响」）+ 决策 #4 不可逆提示。 */
  const impact = localeValue(WB_ACCOUNTS_LOCALE_ZH, "wbAccounts.wizard.impactText");
  if (!/重启/.test(impact)) throw new Error(`影响文案未写「重启」：${impact}`);
  if (!/wbAccounts\.wizard\.impactText/.test(summary)) throw new Error("确认页未引用影响文案（impactText）");
  if (!/wbAccounts\.wizard\.irreversible/.test(summary)) throw new Error("确认页缺决策 #4 的「不可逆」提示");
  return `zh「${zh}」· 数字取 stats.selected/dirsSelected · 含影响 + 不可逆`;
});

check("★ P4-MIGRATION 既有行为未因向导化丢失（doSwitch / 重启确认 / 权限自愈 / 进度双通道）", () => {
  /* 变异⑥（落点 = switch-account-dialog.tsx）：删掉 `<RestartConfirmDialog>` / `isCli={false}` /
     权限自愈轮询 / 进度监听 中任一处 ⇒ 本条变红。理由：**向导化的最大风险是把既有行为弄丢**。 */
  const d = readCode(SWITCH_ACCOUNT_DIALOG);
  const iMig = d.indexOf("migrateAccountData");
  const iSwitch = d.indexOf("switchAccount(");
  if (iMig < 0) throw new Error("`doSwitch` 丢了 `migrateAccountData`（记忆 / 连接器迁移）");
  if (iSwitch < 0) throw new Error("`doSwitch` 丢了 `switchAccount`（切换 / 会话复制）");
  if (!(iMig < iSwitch)) throw new Error("`migrateAccountData` 未在 `switchAccount` 之前（执行顺序变了）");
  if (!/copySessionIds:\s*wantSessions\s*\?\s*\[\.\.\.selected\]\s*:\s*undefined/.test(d)) {
    throw new Error("`switchAccount` 未按 `wantSessions` 传 `copySessionIds`（会话选择未接线）");
  }
  if (!/const wantSessions = migrationOpen && copySessions && selected\.size > 0/.test(d)) {
    throw new Error("迁移区收起时仍可能带上会话复制（`wantSessions` 未被 `migrationOpen` 门控）");
  }
  if (!/<RestartConfirmDialog\b/.test(d)) throw new Error("丢了 `<RestartConfirmDialog>`（统一重启确认）");
  if (!/isCli=\{false\}/.test(d)) {
    throw new Error("`RestartConfirmDialog` 未传 `isCli={false}`（WorkBuddy 桌面是「需重启」客户端）");
  }
  if (/自动重开/.test(d)) throw new Error("向导自写「自动重开」（应复用统一确认流程，会漂移）");
  if (!/permissionDenied\s*\(/.test(d)) throw new Error("丢了权限自愈判定 `permissionDenied`");
  if (!/permission\.denied/.test(d)) throw new Error("丢了结构化错误码 `permission.denied`");
  if (!/setTimeout\(check,\s*2000\)/.test(d)) throw new Error("丢了权限自愈轮询（每 2s）");
  if (!/switch-progress/.test(d)) throw new Error("丢了 Tauri 进度事件 `switch-progress`");
  if (!/switchProgress\(\)/.test(d)) throw new Error("丢了 webui 进度轮询 `switchProgress()`");
  return "doSwitch(migrate→switch) · isCli=false · permission.denied 自愈 · 进度双通道";
});

check("★ P4-MIGRATION 来源账号只限「各 scope 当前账号」（决策 #2，不许任选账号）", () => {
  /* 变异⑦（落点 = switch-account-dialog.tsx）：为来源选择去调 `api.getAccounts()` 让用户任选
     ⇒ 本条变红。理由：后端 `switchAccount` 只收 `sourceRegion`（无 `sourceAccountId`）
     ⇒ 会话来自源 region 的当前账号；允许任选会误导（决策 #2）。 */
  const d = readCode(SWITCH_ACCOUNT_DIALOG);
  if (!/api\.getStatus\(/.test(d)) throw new Error("来源账号未读 `getStatus`（当前登录账号）");
  /* ⚠️ 判据从 `status.current?.(nickname|email|uid)` 放宽为「**从 `status.current` 取名**」：
     B2 把这条裸回落改成了 `identityDisplayName(status.current)` —— 那是**修好了泄露**
     （原写法 nickname 为空时会显示完整邮箱）。本条要守的是「来源 = 当前账号」这个**语义**，
     不是某几个字段名的字面拼写。 */
  if (!/status\.current/.test(d)) {
    throw new Error("未从 `status.current` 取当前账号名（来源 ≠ 当前账号）");
  }
  // 仍须守住：取名必须走脱敏收口，不得回退到裸 email。
  if (/status\.current\?\.(nickname|email|uid)\s*\|\|/.test(d)) {
    throw new Error("来源账号名又退回 `status.current?.nickname || …email` 裸回落（会泄露完整邮箱）");
  }
  if (/api\.getAccounts\(/.test(d)) {
    throw new Error("来源选择调了 `getAccounts` —— 会让用户以为可任选账号（决策 #2 禁止）");
  }
  const picker = readCode(SOURCE_ACCOUNT_PICKER);
  if (/getAccounts|accountId|account-list/i.test(picker)) {
    throw new Error("来源选择器引入了账号库 / `accountId`（越界：来源只限当前账号）");
  }
  return "来源 = getStatus().current；无 getAccounts / accountId 选择";
});

check("★ P4-MIGRATION 迁移区复用统一确认框（RestartConfirmDialog / Radix Dialog），不另起抽屉或手写模态", () => {
  /* 2026-12-19 方案 A：WorkBuddy 默认走统一重启确认框（与 Trae / Qoder 同一枚），
     迁移收进确认框内默认收起的折叠区；旧的 Sheet 三步向导已删除 ⇒ 本条随之改为锚
     「复用统一确认框 + 不手写模态」，并反查不得回潮出第二个 Sheet 遮罩层。 */
  const d = readCode(SWITCH_ACCOUNT_DIALOG);
  if (!/<RestartConfirmDialog\b/.test(d)) throw new Error("WorkBuddy 切换未复用统一确认框");
  if (/<Sheet\b|<SheetContent\b/.test(d)) throw new Error("仍在用旧 `Sheet` 向导抽屉（应折进统一确认框）");
  if (/role="dialog"|aria-modal/.test(d)) throw new Error("手写了 dialog 语义（应与 `ui/dialog` 漂移）");
  const restart = readCode(RESTART_CONFIRM_DIALOG);
  if (!/from\s*"@\/components\/ui\/dialog"/.test(restart)) {
    throw new Error("`RestartConfirmDialog` 未使用 `ui/dialog` 原语");
  }
  const dialog = fs.readFileSync(path.join(ROOT, "src/components/ui/dialog.tsx"), "utf8");
  if (!/@radix-ui\/react-dialog/.test(dialog)) {
    throw new Error("`ui/dialog` 未基于 `@radix-ui/react-dialog`（无焦点陷阱保证）");
  }
  return "RestartConfirmDialog ← ui/dialog ← @radix-ui/react-dialog（结构锚；运行时焦点行为需人工验证）";
});

check("★ P4-MIGRATION 默认简单确认 + 迁移折叠区默认收起（不展开不迁移）", () => {
  /* 2026-12-19 方案 A：用户通常只换登录态、不迁移内容 ⇒ 打开确认框即简单切换；
     迁移区必须默认收起、且 `doSwitch` 的迁移参数被 `migrationOpen` 门控（折叠 = 不迁移，
     即使此前展开勾选过又折回去）。变异：把 `migrationOpen` 初值改 true / 去掉门控 / 恢复三步 ⇒ 变红。 */
  const d = readCode(SWITCH_ACCOUNT_DIALOG);
  if (!/const \[migrationOpen,\s*setMigrationOpen\]\s*=\s*useState\(false\)/.test(d)) {
    throw new Error("迁移区未默认收起（`migrationOpen` 初值应为 false）");
  }
  if (!/data-act="wiz-migration-toggle"/.test(d)) {
    throw new Error("缺迁移折叠区开关 `data-act=\"wiz-migration-toggle\"`");
  }
  if (!/aria-expanded=\{migrationOpen\}/.test(d)) {
    throw new Error("迁移折叠开关未声明 `aria-expanded`");
  }
  if (!/migrationOpen && account \?/.test(d)) {
    throw new Error("迁移选项未按 `migrationOpen` 条件渲染（收起时仍会挂载）");
  }
  if (!/const wantSessions = migrationOpen && copySessions && selected\.size > 0/.test(d)) {
    throw new Error("`wantSessions` 未被 `migrationOpen` 门控");
  }
  if (!/const wantMemory = migrationOpen && migrateMemory/.test(d) || !/const wantConnectors = migrationOpen && migrateConnectors/.test(d)) {
    throw new Error("记忆 / 连接器迁移未被 `migrationOpen` 门控");
  }
  if (/<WizardSteps|data-act="wiz-next"|data-act="wiz-back"|data-act="wiz-run"/.test(d)) {
    throw new Error("仍残留旧三步向导结构（步骤条 / 上一步 / 下一步 / 执行切换）");
  }
  if (!/data-act="wiz-cross"/.test(readCode(SOURCE_ACCOUNT_PICKER))) {
    throw new Error("缺跨作用域入口 `wiz-cross`（迁移展开后仍需要）");
  }
  return "默认收起 + aria-expanded + want* 受 migrationOpen 门控 + 无旧三步结构";
});

check("★ P4-MIGRATION 三层会话树（类型 → 目录 → 会话，**跑真代码**）", () => {
  /* 变异⑨（落点 = src/lib/session-tree.ts 的 `buildSessionTree`）：去掉目录层（`dirs: []`）
     ⇒ 本条变红。依据：原型 B1 断言 3「三层会话树」。 */
  const st = loadTs(path.join(ROOT, SESSION_TREE_LIB));
  const sessions = [
    { id: "a1", title: "A1", cwd: "/w/alpha", updatedAt: 1, hasHistory: true, isPlayground: true },
    { id: "b1", title: "B1", cwd: "/w/beta", updatedAt: 2, hasHistory: false, isPlayground: false },
  ];
  const tree = st.buildSessionTree(sessions, (k) => k);
  if (tree.length !== 2) throw new Error(`类型层应有 2 个节点（对话 / 工作区），实得 ${tree.length}`);
  for (const type of tree) {
    if (!Array.isArray(type.dirs) || type.dirs.length === 0) {
      throw new Error(`类型「${type.label}」缺目录层（退化为两层）`);
    }
    for (const dir of type.dirs) {
      if (!Array.isArray(dir.sessions) || dir.sessions.length === 0) {
        throw new Error(`目录「${dir.label}」缺会话层（退化为两层）`);
      }
    }
  }
  return `类型 ${tree.length} → 目录 ${tree.reduce((n, ty) => n + ty.dirs.length, 0)} → 会话 ${sessions.length}`;
});
};
