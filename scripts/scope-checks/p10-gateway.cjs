/**
 * P10 网关接入与模型自动识别 —— 来源条契约 + 接入指引自动发现 + 独立验证。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 */
module.exports = function registerP10GatewayChecks(ctx) {
  const {
    check, readCode, loadTs, localeValue, path, ROOT, scope, stripComments, ts, fs,
    listSourceFiles, CATALOG_SOURCE, CATALOG_BAR, WB_GUIDE, TRAE_GUIDE,
    WB_LOCALE_ZH, TRAE_LOCALE_ZH, SHARED_LOCALE_ZH,
  } = ctx;

check("★ P10 来源条契约存在：describeCatalogSource 归一快照，view 带 reason", () => {
  const code = readCode(CATALOG_SOURCE);
  for (const fn of ["describeCatalogSource", "formatRelativeTime", "formatAbsoluteTime"]) {
    if (!new RegExp(`export function ${fn}\\b`).test(code)) throw new Error(`缺导出函数 ${fn}`);
  }
  if (!/reason\s*:\s*string\s*\|\s*null/.test(code)) {
    throw new Error("`CatalogSourceView` 缺 `reason` 字段（原因无法成为契约）");
  }
  return "契约三函数 + view.reason 齐备";
});

check("★ P10 非实时必有原因（kind !== live ⇒ reason 恒非空，有 i18n 兜底）", () => {
  const code = readCode(CATALOG_SOURCE);
  if (!/reasonCached/.test(code)) throw new Error("缺 cached 的兜底原因键");
  if (!/reasonBuiltin/.test(code)) throw new Error("缺 builtin 的兜底原因键");
  /* 后端 `refresh()` 失败且无缓存时走 `builtin_snapshot(region, Some(DEGRADE_NOTE))`
     ⇒ 内置快照**可能带 note**，且那条 note 不含「尚未成功识别过」。故「从未识别成功」
     这一支必须**显式**拼兜底措辞，不能只靠「note 缺失才兜底」。 */
  if (!/neverIdentified/.test(code)) throw new Error("未显式处理「从未识别成功」分支");
  /* 兜底必须**真的接在 reason 上**：删掉 `?? t(REASON_KEY[kind])` ⇒ 非实时可能无原因 ⇒ 变红。 */
  if (!/\?\?\s*t\(REASON_KEY\[kind\]\)/.test(code)) {
    throw new Error("非实时原因没有 i18n 兜底（`?? t(REASON_KEY[kind])` 缺失）");
  }
  const builtin = localeValue(WB_LOCALE_ZH, "wbStats.gateway.reasonBuiltin");
  if (!/尚未成功识别过/.test(builtin)) {
    throw new Error(`reasonBuiltin 不含「尚未成功识别过」：${builtin}`);
  }
  return `兜底原因齐备 · reasonBuiltin=「${builtin}」`;
});

check("★ P10 三级来源显式标注（不许把「内置」伪装成「实时」）", () => {
  const code = readCode(CATALOG_SOURCE);
  /* 三级**逐字映射**：把 builtin 指向 sourceLive 即「伪装成实时」⇒ 本条变红。 */
  for (const [kind, key] of [
    ["live", "sourceLive"],
    ["cached", "sourceCached"],
    ["builtin", "sourceBuiltin"],
  ]) {
    if (!new RegExp(`${kind}\\s*:\\s*"wbStats\\.gateway\\.${key}"`).test(code)) {
      throw new Error(`徽标映射缺 ${kind} → ${key}（来源被伪装 / 漏标）`);
    }
  }
  if (!/VARIANT\[kind\]/.test(code)) throw new Error("徽标语义色未由 kind 驱动（可能写死）");
  const bar = readCode(CATALOG_BAR);
  if (!/view\.badgeLabel/.test(bar) || !/view\.badgeVariant/.test(bar)) {
    throw new Error("来源条没有按 view 渲染徽标文案 / 语义色");
  }
  return "三级逐字映射 + kind 驱动语义色 + 壳按 view 渲染";
});

check("★ P10「识别中」是按钮操作中态（Loader2），不是区块加载态（禁 Skeleton）", () => {
  const bar = readCode(CATALOG_BAR);
  if (!/<Loader2\b/.test(bar)) throw new Error("「识别中」没用 <Loader2>（§3.6 按钮操作中）");
  if (/<Skeleton\b/.test(bar)) {
    throw new Error("来源条里出现 <Skeleton> —— 「识别中」不是区块加载态（§3.6 明确禁止）");
  }
  if (!/disabled=\{scanning\}/.test(bar)) throw new Error("识别中按钮未 disabled（可重复点击）");
  const scanning = localeValue(WB_LOCALE_ZH, "wbStats.gateway.scanning");
  if (!/识别中/.test(scanning)) throw new Error(`识别中文案不含「识别中」：${scanning}`);
  return `Loader2 · disabled · 文案「${scanning}」`;
});

check("★ P10 计数只说「已识别」，禁止「N 个模型可用」（HTTP 200 ≠ 可用）", () => {
  const count = localeValue(SHARED_LOCALE_ZH, "shared.gateway.sourceBar.count");
  if (!/已识别/.test(count)) throw new Error(`计数文案不含「已识别」：${count}`);
  if (/可用/.test(count)) throw new Error(`计数文案承诺了「可用」：${count}`);
  /* 全仓反例扫描：把「已识别」与「可用」等同的措辞（§3.17.3 陷阱 3 / D24）。 */
  const bad = [];
  for (const abs of listSourceFiles()) {
    if (/\d+\s*个模型可用/.test(stripComments(fs.readFileSync(abs, "utf8")))) {
      bad.push(path.relative(ROOT, abs));
    }
  }
  if (bad.length) throw new Error(`出现「N 个模型可用」措辞：${[...new Set(bad)].join(", ")}`);
  return `计数=「${count}」· 无「可用」承诺`;
});

check("★ P10 白屏防线 + 共用壳内无平台/来源分支", () => {
  const code = readCode(CATALOG_SOURCE);
  /* `snapshot.note` 运行时可能是对象 —— 当 React 子节点渲染会卸载整棵树 ⇒ 白屏（issue #2）。 */
  if (!/displayText\(/.test(code)) throw new Error("`note` 未过 `displayText`（对象会白屏）");
  const bar = readCode(CATALOG_BAR);
  if (/\bplatform\s*===|\bplatform\s*:/.test(bar)) {
    throw new Error("共用壳内出现平台判断 —— 差异应走数据（§1.2 反向约束）");
  }
  if (/client-cache|source\s*===\s*"/.test(bar)) {
    throw new Error("共用壳内出现来源分支 —— 词汇应由调用方注入");
  }
  return "displayText 归一 · 壳内无平台/来源分支";
});

check("★ P10 接入指引说明客户端自动发现模型（/v1/models + 不需要手填模型名）", () => {
  for (const rel of [WB_GUIDE, TRAE_GUIDE]) {
    if (!/autoDiscover/.test(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 未引用「自动发现」说明`);
    }
  }
  for (const [rel, key] of [
    [WB_LOCALE_ZH, "wbStats.gateway.autoDiscover"],
    [TRAE_LOCALE_ZH, "trae.gateway.guide.autoDiscover"],
  ]) {
    const text = localeValue(rel, key);
    if (!/\/v1\/models/.test(text)) throw new Error(`${key} 没提 /v1/models`);
    if (!/不需要手填模型名/.test(text)) throw new Error(`${key} 没说明「不需要手填模型名」`);
  }
  return "两平台接入指引均含自动发现说明";
});

/* ── P10 独立验证增补（p10-verify · 2026-10-06）───────────────────────────────
 *
 * 上面 7 条是**文本扫描**（锚在代码上）。本段补两类更强的判据：
 *
 * 1. **运行时**：真加载 `src/lib/catalog-source.ts` 调 `describeCatalogSource`，构造快照
 *    断言契约（「非实时必有原因」「从未识别成功必含兜底措辞」「三级可区分」「白屏防线」）。
 *    —— 文本扫描证明「代码里写着 `neverIdentified`」，运行时证明「它真的按预期拼措辞」。
 * 2. **跨宿主接线**：`create_api_key` 先落 Key 再 fire-and-forget 探测（失败不阻断）+
 *    两宿主登记 / 派发 `GatewayCatalogProbe`（「登记即执行」纪律）。
 *
 * ⚠️ 纪律同 P10 段：断言只锚在代码上（`readCode` 先剥注释）。
 */

const P10_TAURI_COMMANDS = "src-tauri/src/commands.rs";
const P10_TAURI_LIB = "src-tauri/src/lib.rs";
const P10_SERVER_API = "crates/buddy-switch-server/src/api.rs";
const P10_SERVER_MAIN = "crates/buddy-switch-server/src/main.rs";
const P10_CATALOG_RS = "crates/buddy-switch-core/src/modules/catalog.rs";
const P10_CATALOG_PROBE_RS = "crates/buddy-switch-gateway/src/catalog_probe.rs";
const P10_TRAE_MODEL_LIST = "src/components/gateway/trae-model-list.tsx";

/** 真加载 `catalog-source.ts`（`loadTs` 会解析 `@/` 别名与无扩展名导入）。 */
const P10_CATALOG_SOURCE = loadTs(path.join(ROOT, "src/lib/catalog-source.ts"));

/** 桩 `t`：回显键名（+参数），用于断言「哪条措辞被用了」——不依赖真实词表。 */
const p10StubT = (key, params) =>
  params ? `${key}(${JSON.stringify(params)})` : key;

check("★ P10（独立验证）运行时：非实时必有原因（live 恒 null）", () => {
  const { describeCatalogSource } = P10_CATALOG_SOURCE;
  for (const [label, snap] of [
    ["cached 无 note", { region: "cn", source: "cached", fetched_at: 1, models: [], note: null }],
    ["builtin 无 note", { region: "cn", source: "builtin", fetched_at: null, models: [], note: null }],
    ["null 快照", null],
  ]) {
    const v = describeCatalogSource(snap, p10StubT);
    if (!v.reason) throw new Error(`${label} ⇒ reason 为空（非实时必有原因契约被破坏）`);
  }
  const live = describeCatalogSource(
    { region: "cn", source: "live", fetched_at: 1, models: [], note: "x" },
    p10StubT,
  );
  if (live.reason !== null) throw new Error(`live ⇒ reason 应为 null，实际 ${JSON.stringify(live.reason)}`);
  return "非实时 reason 非空 · live reason=null";
});

check("★ P10（独立验证）运行时：从未识别成功（builtin + note=DEGRADE_NOTE）仍含兜底措辞（?? 回归陷阱）", () => {
  const { describeCatalogSource } = P10_CATALOG_SOURCE;
  /* 模拟 `catalog.rs` 的降级路径：内置快照**带一条不含「尚未成功识别过」的 note**。
     若实现退回 `backendReason ?? fallback`，兜底措辞会被 note「顶掉」⇒ 本条变红。 */
  const DEGRADE = "上游接口可能已变更，当前展示的是上次成功或内置兜底目录";
  const v = describeCatalogSource(
    { region: "cn", source: "builtin", fetched_at: null, models: [], note: DEGRADE },
    p10StubT,
  );
  if (!v.reason || !v.reason.includes("reasonBuiltin")) {
    throw new Error(
      `builtin 且 note 非空时丢了兜底措辞（退回 \`??\` 即此形态）：${JSON.stringify(v.reason)}`,
    );
  }
  if (!v.reason.includes(DEGRADE)) throw new Error("兜底措辞未叠加后端 note（应「兜底 · note」）");
  return "reason=「兜底 · note」（?? 回归陷阱被守住）";
});

check("★ P10（独立验证）运行时：三级来源徽标可区分（builtin 不伪装 live）", () => {
  const { describeCatalogSource } = P10_CATALOG_SOURCE;
  const mk = (source) =>
    describeCatalogSource({ region: "cn", source, fetched_at: 1, models: [], note: null }, p10StubT);
  const live = mk("live");
  const cached = mk("cached");
  const builtin = mk("builtin");
  if (builtin.badgeLabel === live.badgeLabel) throw new Error("builtin 徽标 == live 徽标（伪装成实时）");
  if (new Set([live.badgeLabel, cached.badgeLabel, builtin.badgeLabel]).size !== 3) {
    throw new Error(`三级徽标文案有重复：${[live.badgeLabel, cached.badgeLabel, builtin.badgeLabel]}`);
  }
  if (new Set([live.badgeVariant, cached.badgeVariant, builtin.badgeVariant]).size !== 3) {
    throw new Error("三级语义色未区分");
  }
  return "三级徽标 + 语义色互不相同";
});

check("★ P10（独立验证）运行时：白屏防线（note 为对象 ⇒ reason 仍是字符串）", () => {
  const { describeCatalogSource } = P10_CATALOG_SOURCE;
  const v = describeCatalogSource(
    { region: "cn", source: "cached", fetched_at: 1, models: [], note: { zh: "坏值" } },
    p10StubT,
  );
  if (typeof v.reason !== "string") {
    throw new Error(`note 为对象时 reason 非字符串（React 子节点 ⇒ 白屏）：${typeof v.reason}`);
  }
  return "脏对象 note 收敛为兜底字符串";
});

check("★ P10（独立验证）接入即识别：create_api_key 先落 Key 再 fire-and-forget 探测（失败不阻断）", () => {
  const code = readCode(P10_TAURI_COMMANDS);
  const start = code.indexOf("pub async fn create_api_key");
  if (start < 0) throw new Error("commands.rs 找不到 `create_api_key`（是否改名？）");
  const end = code.indexOf("pub fn revoke_api_key", start);
  const body = end < 0 ? code.slice(start) : code.slice(start, end);
  const createIdx = body.indexOf("keys.create(");
  const spawnIdx = body.indexOf("tauri::async_runtime::spawn");
  if (createIdx < 0) throw new Error("create_api_key 未落 Key（找不到 `keys.create(`）");
  if (spawnIdx < 0) {
    throw new Error("create_api_key 缺 fire-and-forget `spawn`（探测被改成阻塞？会阻断接入）");
  }
  if (createIdx > spawnIdx) throw new Error("先探测后落 Key —— 探测失败会阻断接入（顺序被颠倒）");
  if (!body.includes("probe_catalog(region)")) {
    throw new Error("create_api_key 的 spawn 未调 `probe_catalog(region)`（探测出口空转）");
  }
  /* `probe_catalog` 自己负责丢弃探测结果（`let _ = …probe_region`）—— 失败静默、不传播。 */
  if (!/let _ = [\s\S]{0,200}probe_region/.test(code)) {
    throw new Error("探测结果未被丢弃（缺 `let _ = …probe_region`）⇒ 失败会传播，可能阻断接入");
  }
  if (!/json!\(\{\s*"ok"\s*:\s*true/.test(body)) {
    throw new Error("create_api_key 未无条件返回 `ok:true`（返回值可能依赖探测结果）");
  }
  return "先落 Key · spawn 探测 · 结果丢弃 · 无条件返回 ok";
});

check("★ P10（独立验证）接入即识别：两宿主 create_key 都触发探测（缺一即变红）", () => {
  for (const [rel, marker] of [
    [P10_TAURI_COMMANDS, "probe_catalog(region)"],
    [P10_SERVER_API, "catalog_probe::probe_region(&state, region)"],
  ]) {
    if (!readCode(rel).includes(marker)) {
      throw new Error(`${rel} 缺少探测出口 \`${marker}\`（创建 Key 后不会自动识别）`);
    }
  }
  return "桌面端 + 服务端 create_key 均触发探测";
});

check("★ P10（独立验证）网关启动补识别：两宿主都登记并派发 GatewayCatalogProbe（登记即执行）", () => {
  for (const rel of [P10_TAURI_LIB, P10_SERVER_MAIN]) {
    const code = readCode(rel);
    if (!code.includes("TaskKind::GatewayCatalogProbe =>")) {
      throw new Error(`${rel} 的 spawn 派发缺 ` + "`TaskKind::GatewayCatalogProbe =>`" + `（登记即执行）`);
    }
    if (!code.includes("probe_stale_regions(&state)")) {
      throw new Error(`${rel} 缺 \`probe_stale_regions(&state)\` 调用（启动补识别出口空转）`);
    }
  }
  return "两宿主登记 + 派发 GatewayCatalogProbe";
});

check("★ P10（独立验证）探测频率：24h 阈值（stale_regions 走 is_stale），不每次启动全量探测", () => {
  const code = readCode(P10_CATALOG_RS);
  if (!/STALE_AFTER_MS\s*:\s*i64\s*=\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/.test(code)) {
    throw new Error("catalog.rs 的过期阈值不是 24*60*60*1000（探测频率判据被改）");
  }
  if (!/fn is_stale\b/.test(code)) throw new Error("catalog.rs 缺 `is_stale`（启动补识别的判据）");
  if (!/is_stale\(/.test(readCode(P10_CATALOG_PROBE_RS))) {
    throw new Error("catalog_probe.rs 未用 `is_stale` 判定待确认 region（会退化成全量探测）");
  }
  return "STALE_AFTER_MS=24h · stale_regions 走 is_stale";
});

check("★ P10（独立验证）Trae 来源词汇未被统一为三级（决策 #3：不撒谎）", () => {
  const code = readCode(P10_TRAE_MODEL_LIST);
  for (const key of ["trae.gateway.models.sourceCache", "trae.gateway.models.sourceMissing"]) {
    if (!code.includes(key)) throw new Error(`Trae 来源徽标未用「客户端缓存 / 未读取」词汇（缺 ${key}）`);
  }
  for (const banned of [
    "wbStats.gateway.sourceLive",
    "wbStats.gateway.sourceCached",
    "wbStats.gateway.sourceBuiltin",
  ]) {
    if (code.includes(banned)) {
      throw new Error(`Trae 侧出现 WB 三级词汇 ${banned}（硬统一 = UI 撒谎，决策 #3）`);
    }
  }
  if (!code.includes("trae.gateway.models.refresh")) {
    throw new Error("Trae 按钮名未保留「重新读取」（rescanLabel 缺失）");
  }
  return "Trae 词汇=客户端缓存/未读取 · 按钮=重新读取";
});

};
