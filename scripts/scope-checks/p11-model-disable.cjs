/**
 * P11 模型禁用 —— 四组合 + 两个出口同源 + 计数 + 两出口说明（含 T04 后端验证与独立复核）。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：SHARED_LOCALE_ZH 等共享词表路径。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, loadTs, localeValue, path, ROOT, scope, ts, fs, SHARED_LOCALE_ZH,
  } = ctx;

/* ── P11 模型禁用（四组合 + 两个出口同源 + 计数 + 两出口说明）────────────────────
 *
 * 上面 46 条覆盖 P0–P10；P11 此前**一条都没有** ⇒「门禁全绿」证明不了禁用真的成立
 * （上一个工程师的变异打的是 P10 的断言）。下面 5 条锁住 P11 最易回退的判据：
 * 计数与出口 ① 同源 / 四组合可区分 / WB 不渲染上游列而 Trae 渲染 / 两个出口说明 /
 * 每行一个可点区 + 白屏防线 + 禁用错误可展示。
 *
 * ⚠️ 两条纪律（与 P10 段一致）：
 *   ① 断言**只锚在代码上**（`readCode` 先剥注释）—— 锚在注释上会被「注释里写着反例」骗过去；
 *   ② 能跑真代码的就跑真代码（`servedCount` 从 `src/lib/types.ts` 转译后直接调用），
 *      比文本扫描更硬 —— 变异②（计数口径）正是打在这份**被门禁读取的实现文件**上。
 *
 * ⚠️ **两套验收，各验各的对象**（P11 §1.10.1）：本文件验**真实应用**（`src/`）；
 *    原型套件 `docs/prototype/verify-behaviors.cjs` 验**原型**，**不动**。
 */

const typesMod = loadTs(path.join(ROOT, "src/lib/types.ts"));
const MODEL_TABLE = "src/components/gateway/model-table.tsx";
const WB_MODEL_LIST = "src/components/gateway/model-list.tsx";
const TRAE_MODEL_LIST = "src/components/gateway/trae-model-list.tsx";
const SHARED_LOCALE_EN = "src/locales/domains/shared.en.ts";

check("★ P11 计数口径 = `available && !disabled`，且与出口 ①（/v1/models）同源", () => {
  /* 跑**真代码**：`servedCount` 是唯一实现，两个模型页都调它 —— 页面里各写一份
     `filter(...).length` 就是「计数与出口 ① 会漂移」的种子。
     变异②：把它改成只看 `available`（漏掉 `!disabled`）⇒ served 由 1 变 2 ⇒ 本条变红。 */
  if (typeof typesMod.servedCount !== "function") {
    throw new Error("`src/lib/types.ts` 未导出 `servedCount`（计数口径的唯一定义）");
  }
  const rows = [
    { id: "a", name: "a", scope: "wb-cn", available: true, disabled: false }, // 可用·启用 → 计
    { id: "b", name: "b", scope: "wb-cn", available: true, disabled: true }, // 可用·禁用 → 不计
    { id: "c", name: "c", scope: "wb-cn", available: false, disabled: false }, // 不可用·启用 → 不计
    { id: "d", name: "d", scope: "wb-cn", available: false, disabled: true }, // 不可用·禁用 → 不计
  ];
  const got = typesMod.servedCount(rows);
  if (got.served !== 1) {
    throw new Error(`served 应为 1（四组合里只有「可用·启用」计），实际 ${got.served}`);
  }
  if (got.total !== 4) throw new Error(`total 应为 4（行数），实际 ${got.total}`);

  // 两页都必须**共用**这个实现（而不是各算各的）。
  for (const rel of [WB_MODEL_LIST, TRAE_MODEL_LIST]) {
    if (!/servedCount\(/.test(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 没有用共享的 \`servedCount\` —— 计数会与出口 ① 漂移`);
    }
  }
  return `served=${got.served} / total=${got.total}（四组合只计 1）· 两页共用`;
});

check("★ P11 四组合可区分：上游状态列只看 available、网关暴露列只看 disabled（压成一个字段即变红）", () => {
  /* 两个维度正交（§1.3）：上游状态列只看 `available`，网关暴露列只看 `disabled`。
     变异①：把网关暴露列改成 `row.available ? labels.disabled : labels.exposed`
     ⇒ 下面第二条正则失配 ⇒ 本条变红（四组合塌陷成两种）。 */
  const code = readCode(MODEL_TABLE);

  if (!/row\.available\s*\?\s*labels\.upstreamAvailable\s*:\s*labels\.upstreamUnavailable/.test(code)) {
    throw new Error("上游状态列不是由 `row.available` 驱动（四组合会塌陷）");
  }
  if (!/row\.disabled\s*\?\s*labels\.disabled\s*:\s*labels\.exposed/.test(code)) {
    throw new Error("网关暴露列不是由 `row.disabled` 驱动（四组合会塌陷）");
  }
  // 三种文本必须都在：「已暴露」「已禁用」「不可用」—— 少一个就有组合无法表达。
  for (const k of ["labels.upstreamAvailable", "labels.upstreamUnavailable", "labels.exposed", "labels.disabled"]) {
    if (!code.includes(k)) throw new Error(`缺文本 \`${k}\`（四组合无法全部表达）`);
  }
  // 上游列由 `showUpstream` 开关（WB 恒可用 ⇒ 不渲染该列）。
  if (!/showUpstream/.test(code)) {
    throw new Error("上游状态列没有 `showUpstream` 开关 —— WB 会渲染一列恒为「可用」的噪音");
  }
  /* 每行**两个**可点区：**复制模型 ID** + 禁用 / 启用。**无行点击、无勾选**。
     ★ 2026-10-13：由 1 → 2（新增「复制模型 ID」—— Codex / Trae 自定义模型 / dsh
       自定义 provider 都要求手填模型 id，此前只能手抄）。
     这不是放宽：「恰好 2 处」+ 下面两条**分别**钉住「无行点击」「无勾选」，
     所以任何第三种行级交互都仍会变红。 */
  const clicks = (code.match(/onClick=/g) || []).length;
  if (clicks !== 2) {
    throw new Error(
      `模型表格有 ${clicks} 处 onClick，应为 2（复制模型 ID + 禁用/启用；无行点击、无勾选）`,
    );
  }
  // 无行点击：`<tr>` 上不得挂 onClick（否则整行可点会与「复制」「切换」抢事件）。
  if (/<tr[^>]*\sonClick=/.test(code)) {
    throw new Error("模型表格出现了行级 onClick —— 整行可点会与「复制 ID」「禁用/启用」抢事件");
  }
  // 无勾选：本表刻意不做多选。
  if (/type="checkbox"|role="checkbox"/.test(code)) {
    throw new Error("模型表格出现了勾选 —— 本表刻意不做多选（行级操作只有复制 + 切换）");
  }
  // 复制按钮必须**真的复制**（只有按钮没有 copyText = 假控件）。
  if (!/data-act="gw-model-copy"/.test(code)) {
    throw new Error("模型表格缺「复制模型 ID」按钮（用户要靠它把 id 粘进客户端配置）");
  }
  if (!/copyText\(/.test(code)) {
    throw new Error("模型表格的复制按钮没有调用 `copyText` —— 按钮是假的");
  }
  // 白屏防线：展示字段（name / id）必须过 `displayText`。
  if (!/displayText\(/.test(code)) {
    throw new Error("模型名 / id 未过 `displayText`（对象当 React 子节点会白屏，issue #2）");
  }
  return "上游=available · 暴露=disabled · 两列独立 · 每行 1 可点区 · 过 displayText";
});

check("★ P11 WB 不渲染「上游状态」列、Trae 渲染（决策 #3）", () => {
  const wb = readCode(WB_MODEL_LIST);
  const trae = readCode(TRAE_MODEL_LIST);
  if (!/showUpstream=\{false\}/.test(wb)) {
    throw new Error("WB 未关闭「上游状态」列 —— 它恒为「可用」，是纯噪音（§3.4 规则 1 / 决策 #3）");
  }
  if (!/showUpstream=\{true\}/.test(trae)) {
    throw new Error("Trae 未开启「上游状态」列 —— 它有 `servable` 判据，该列有信息量");
  }
  return "WB showUpstream=false · Trae showUpstream=true";
});

check("★ P11「两个出口同时生效」说明必须出现（否则禁用是假开关，删说明即变红）", () => {
  /* §3.18.1：禁用**必须**两个出口都改 —— 只说「已从清单移除」会让用户以为调用还能过。
     文案必须把「不会出现在 /v1/models」与「直接调用也会被拒绝」一并说清。
     变异③：把两页里的 `shared.gateway.models.twoExits` 渲染删掉 ⇒ 本条变红。 */
  const text = localeValue(SHARED_LOCALE_ZH, "shared.gateway.models.twoExits");
  if (!/\/v1\/models/.test(text)) throw new Error(`两个出口说明没提 \`/v1/models\`：${text}`);
  if (!/调用/.test(text)) throw new Error(`两个出口说明没提「直接调用也会被拒绝」：${text}`);
  if (!/两个出口/.test(text)) throw new Error(`两个出口说明没点明「两个出口同时生效」：${text}`);
  // zh + en 同步（en 缺键会回落中文，但显式加了才算同步）。
  const en = localeValue(SHARED_LOCALE_EN, "shared.gateway.models.twoExits");
  if (!/\/v1\/models/.test(en)) throw new Error(`英文两个出口说明没提 /v1/models：${en}`);
  // 两页都必须渲染该说明。
  for (const rel of [WB_MODEL_LIST, TRAE_MODEL_LIST]) {
    if (!/shared\.gateway\.models\.twoExits/.test(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 没有渲染「两个出口」说明 —— 禁用会变成假开关`);
    }
  }
  return `zh/en 同步 · 两平台均渲染（「${text.slice(0, 18)}…」）`;
});

check("★ P11 禁用错误可展示（后端 403 model_disabled 的文案经 api.asError 透出）", () => {
  /* T01 对硬调用返回 403 / `type_name="model_disabled"` / 文案说明「被禁用」。
     前端要**能展示它**：切换失败路径必须把错误经 `api.asError` 本地化后透出
     （而不是吞掉 / 换成笼统「操作失败」）—— 否则用户不知道「为什么这个模型调不动」。 */
  for (const rel of [WB_MODEL_LIST, TRAE_MODEL_LIST]) {
    const code = readCode(rel);
    if (!/shared\.gateway\.models\.toggleFail/.test(code)) {
      throw new Error(`${path.basename(rel)} 切换失败没有提示`);
    }
    if (!/api\.asError\(/.test(code)) {
      throw new Error(`${path.basename(rel)} 切换失败未用 \`api.asError\` 透出后端原因（403 model_disabled）`);
    }
  }
  return "两页均以 api.asError 透出禁用错误";
});

/* ── P11 T04 后端「两个出口」+ 接入说明验证（独立验证 · 真实应用）────────────────
 *
 * ⚠️ 上面 5 条 P11 断言全部落在**前端**（`src/`）—— 它们证明不了「禁用真的生效」。
 *    禁用成立的条件是**后端两个出口同时生效**（§1.2 / §3.18.1）：出口① `GET /v1/models`
 *    过滤 + 出口② `POST /v1/chat/completions` / `/v1/messages` 拒绝。只改一个 = **假开关**
 *    （用户以为禁用了、实际还能调）。故下面把**后端**也钉住。
 *
 * ⚠️ 锚只落在**代码**上（`readCode` 先剥注释）；`is_disabled` 的定义唯一性用**精确签名**
 *    匹配（仓里另有 `pool` 侧的账号级 `fn is_disabled(&self)`，与模型禁用无关，不得误伤）。
 *
 * ⚠️ 变异验证（T04）：① 删出口① 的 `.filter(is_disabled)` ⇒ 本条①红；
 *    ② 删出口② 的 `ModelDisabled` 分支 ⇒ 本条②红；③ 把任一调用点换成自写判断 ⇒ 本条③红；
 *    ④ 把 Anthropic 的 `authHeader` 改成 Bearer ⇒ 本条⑤红；⑤ 给 generic 加 `settings.json` ⇒ 本条⑥红。
 */

const GW_SRC_DIR = path.join(ROOT, "crates/buddy-switch-gateway/src");
const GW_DISABLED_RS = "crates/buddy-switch-gateway/src/disabled_models.rs";
const GW_MODELS_RS = "crates/buddy-switch-gateway/src/routes/models.rs";
const GW_CHAT_RS = "crates/buddy-switch-gateway/src/routes/chat.rs";
const GW_MESSAGES_RS = "crates/buddy-switch-gateway/src/routes/messages.rs";
const GW_TRAE_ROUTES_RS = "crates/buddy-switch-gateway/src/trae/routes.rs";
const GW_TRAE_PAYLOAD_RS = "crates/buddy-switch-gateway/src/trae/payload.rs";

/** 该源码是否把**模型禁用**判断解析到共享符号 `disabled_models::is_disabled`。 */
function usesSharedIsDisabled(code) {
  return (
    /disabled_models::is_disabled\s*\(/.test(code) ||
    (/use\s+crate::disabled_models::is_disabled\b/.test(code) && /\bis_disabled\s*\(/.test(code))
  );
}

check("★ P11 出口①（GET /v1/models）按禁用过滤，且走唯一判断点 is_disabled（删过滤即变红）", () => {
  const code = readCode(GW_MODELS_RS);
  if (!/\.filter\(/.test(code)) {
    throw new Error("出口① 没有 `.filter(` —— 被禁模型仍会出现在 /v1/models（假开关）");
  }
  if (!/is_disabled\s*\(/.test(code)) {
    throw new Error("出口① 没有调用 `is_disabled` —— 过滤口径与出口② 会漂移");
  }
  if (!usesSharedIsDisabled(code)) {
    throw new Error("出口① 的 `is_disabled` 不是来自 `disabled_models`（自写判断 = 出口漂移种子）");
  }
  return "models.rs 过滤 + 共享 is_disabled";
});

check("★ P11 出口②（调用）按禁用拒绝，且走唯一判断点 is_disabled（删拒绝即变红）", () => {
  for (const rel of [GW_CHAT_RS, GW_MESSAGES_RS]) {
    const code = readCode(rel);
    if (!/is_disabled\s*\(/.test(code)) {
      throw new Error(`${path.basename(rel)} 调用路径没有 is_disabled 拒绝 —— 被禁模型仍可硬调用（假开关）`);
    }
    if (!usesSharedIsDisabled(code)) {
      throw new Error(`${path.basename(rel)} 的 is_disabled 不是来自 disabled_models`);
    }
    if (!/GatewayError::ModelDisabled\b/.test(code)) {
      throw new Error(`${path.basename(rel)} 命中禁用未返回 GatewayError::ModelDisabled`);
    }
  }
  return "chat.rs + messages.rs 拒绝 + 共享 is_disabled";
});

check("★ P11 Trae 出口②（调用）两条协议都按禁用拒绝（删一条即变红）", () => {
  const code = readCode(GW_TRAE_ROUTES_RS);
  const calls = (code.match(/disabled_models::is_disabled\s*\(/g) || []).length;
  if (calls < 2) {
    throw new Error(`Trae 调用出口只有 ${calls} 处 is_disabled，应 ≥2（/v1/chat/completions + /v1/messages）`);
  }
  if (!/model_disabled/.test(code)) throw new Error("Trae 命中禁用未返回 model_disabled");
  return `trae/routes.rs ${calls} 处拒绝`;
});

check("★ P11 唯一判断点：is_disabled 全仓只定义一次，四个调用点解析到同一符号（各写一份即变红）", () => {
  /* 「两个出口必须用**同一个**判断」是 P11 最硬的纪律（§1.2 / R2）。若有人在任一出口
     另写一份判断（例如 `disabled.get(region).contains(model)`），两处就会漂移 ⇒ 又变假开关。
     变异③：把 chat.rs 的 `crate::disabled_models::is_disabled(...)` 换成自写判断 ⇒ 本条红。 */
  const defRe = /fn\s+is_disabled\s*\(\s*store\s*:\s*&DisabledModels\b/;
  const defs = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".rs")) {
        const rel = path.relative(ROOT, full).split(path.sep).join("/");
        if (defRe.test(readCode(rel))) defs.push(rel);
      }
    }
  };
  walk(GW_SRC_DIR);
  if (defs.length !== 1) {
    throw new Error(`模型禁用判断点定义了 ${defs.length} 次（应恰好 1 次）：${defs.join(", ") || "0 处"}`);
  }
  if (defs[0] !== GW_DISABLED_RS) {
    throw new Error(`唯一判断点应在 ${GW_DISABLED_RS}，实际在 ${defs[0]}`);
  }
  for (const rel of [GW_MODELS_RS, GW_CHAT_RS, GW_MESSAGES_RS, GW_TRAE_ROUTES_RS]) {
    if (!usesSharedIsDisabled(readCode(rel))) {
      throw new Error(`${path.basename(rel)} 未解析到共享的 disabled_models::is_disabled（各写一份 = 出口漂移）`);
    }
  }
  return "1 处定义（disabled_models.rs）· 4 处调用点共用";
});

check("★ P11 禁用判断只此一处：禁止在别处对禁用集合做 `.contains(`（Trae 出口① 必须复用共享判断）", () => {
  /* §1.2：判断逻辑只有一处。`trae/payload.rs` 曾用 `disabled.contains(name)` 自写判断 ——
     那是「出口漂移」种子（T04 #1：Trae 出口① 与出口② 会各判各的）。
     本条规定：除 `disabled_models.rs` 外，**任何文件都不得**直接对禁用集合做 `.contains(`；
     Trae 出口① 必须调共享的 `is_disabled_in`。
     变异：把 `is_disabled_in(...)` 改回 `disabled.contains(...)` ⇒ 本条红。 */
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".rs")) {
        const rel = path.relative(ROOT, full).split(path.sep).join("/");
        if (/disabled\.contains\s*\(/.test(readCode(rel))) offenders.push(rel);
      }
    }
  };
  walk(GW_SRC_DIR);
  if (offenders.length) {
    throw new Error(`下列文件自写「禁用集合成员判断」（应走 disabled_models::is_disabled_in）：${offenders.join(", ")}`);
  }
  if (!/is_disabled_in\s*\(/.test(readCode(GW_TRAE_PAYLOAD_RS))) {
    throw new Error("trae/payload.rs 未复用共享的 `is_disabled_in`（Trae 出口① 与出口② 会漂移）");
  }
  return "无自写 `.contains(` · payload 走 is_disabled_in";
});

check("★ P11 大小写不敏感：禁用 `X` 后调用 `X` 的大小写变体也必须被拒（改成精确匹配即变红）", () => {
  /* T04 #2 的真 bug：上游对模型名大小写不敏感（Trae 的 `model_config` 先 `to_lowercase()`），
     若判断点精确匹配，禁用 `glm-5.3` 后调 `GLM-5.3` 会**绕过**。判断点必须大小写不敏感。
     （存储保持原始大小写 —— 前端 `disabledSet.has(model.id)` 依赖精确匹配，见 `disabled_models.rs` 注释。） */
  const code = readCode(GW_DISABLED_RS);
  if (!/eq_ignore_ascii_case\s*\(/.test(code)) {
    throw new Error("判断点没有大小写不敏感匹配（`eq_ignore_ascii_case` 缺失）—— 大小写变体会绕过禁用");
  }
  return "判断点走 eq_ignore_ascii_case";
});

check("★ P11 Trae 出口① 按**该作用域**的禁用集合过滤（串了作用域即变红）", () => {
  /* Trae 的禁用集合按**作用域**分家（2026-10-15 从 region 升级：三个平台互不相通的模型
     目录不得共用一把键）。出口① 必须把 `scope_of_trae_region(variant.region())`
     对应的集合交给清单构造器，而不是全局集合 / 别的作用域的集合。
     变异：把取集键换成裸 region / 固定作用域 ⇒ 本条变红。 */
  const routes = readCode(GW_TRAE_ROUTES_RS);
  if (!/scope_of_trae_region\(variant\.region\(\)\)/.test(routes)) {
    throw new Error(
      "Trae 出口① 未按 `scope_of_trae_region(variant.region())` 取禁用集合（可能串了作用域）",
    );
  }
  // 2026-10-20：签名多了 `max_mode`（前端开关），但**禁用集合必须是第二个实参**这一点不变。
  if (!/models_response_for\(\s*variant\s*,\s*&disabled\s*(?:,\s*[^)]*)?\)/.test(routes)) {
    throw new Error("Trae 出口① 未把该作用域的禁用集合传给 `models_response_for`");
  }
  return "scope_of_trae_region → models_response_for(&disabled)";
});

/* ── P11 T04 修复的**独立复核**（另派验证者 · 2026-10-06）─────────────────────────
 *
 * 上面 T04 段锁的是「两个出口 + 唯一判断点 + 大小写」。本段补**复核者独立验出**的四点：
 *   #4 存储键 `String`（未知 region 键不清空已知键）/ #3 `deny_unknown_fields`（形状错响亮报错）
 *   / 存储**保留原始大小写**的依据（前端精确匹配）/ #5 WB 路由级 e2e（残余缺口）。
 *
 * ⚠️ 锚只落在**代码**上（`readCode` 先剥注释）；每条写明变异落点。
 */

check("★ P11 T04 #4：禁用存储键是 `String`（不是 `Scope`）—— 未知作用域键不清空已知键", () => {
  /* 变异：把 `HashMap<String, BTreeSet<String>>` 改回 `HashMap<Region, …>` ⇒ 未知 region 键让
     整份反序列化失败 ⇒ `load()` 回落空表 ⇒ **全部** region 的偏好被静默清空（T04 #4 的脚枪）。 */
  const code = readCode(GW_DISABLED_RS);
  if (!/HashMap<\s*String\s*,\s*BTreeSet<String>\s*>/.test(code)) {
    throw new Error("禁用存储的 map 键不是 `String`（未知 region 键会清空全部偏好）");
  }
  if (/HashMap<\s*Region\s*,/.test(code)) {
    throw new Error("禁用存储又用 `Region` 作键了（未知键 ⇒ 整份失败 ⇒ 静默清空）");
  }
  // `get` 必须按**作用域 id** 取（与落盘的字符串键同口径），否则取不到。
  if (!/scopes\.get\(scope\.as_str\(\)\)/.test(code)) {
    throw new Error("`get` 未按 `scope.as_str()` 取集合（与字符串键不同口径 ⇒ 恒空集）");
  }
  // 旧 region 键的迁移必须存在（否则升级会把老用户的禁用偏好整体丢掉）。
  if (!/fn migrate_legacy_keys/.test(code)) {
    throw new Error("缺 `migrate_legacy_keys` —— 旧 region 键的禁用偏好会整体丢失");
  }
  return "String 键 · get 按 as_str() · 旧键迁移在";
});

check("★ P11 T04 #3：`deny_unknown_fields`（裸 map 形状响亮报错，不再静默空表）", () => {
  /* 变异：删掉 `deny_unknown_fields` ⇒ 裸 map 形状（缺 `regions` 字段）静默得到空表
     ⇒ 全部禁用**静默失效**（T04 #3 要消灭的形态）。 */
  const code = readCode(GW_DISABLED_RS);
  if (!/serde\(default,\s*deny_unknown_fields\)/.test(code)) {
    throw new Error("`DisabledModels` 缺 `deny_unknown_fields` —— 形状错会静默得到空表");
  }
  return "deny_unknown_fields 在（形状错 ⇒ 报错）";
});

check("★ P11 存储必须**保留原始大小写**：前端 `disabledSet.has(model.id)` 是精确匹配（加归一即变红）", () => {
  /* 这是「判断大小写不敏感、但存储不归一」这条设计约束的**依据**：前端两处禁用行都用
     `disabledSet.has(<model.id>)` **精确**匹配（无 toLowerCase）。若把存储归一成小写，
     混合大小写模型（如 `DeepSeek-V4-Flash-Official`）在 UI 上会显示成**未禁用** —— 更糟。
     变异：给 `disabledSet.has(...)` 加 `.toLowerCase()`（或把存储归一）⇒ 本条红。 */
  const hits = [];
  for (const rel of [
    "src/components/gateway/model-list.tsx",
    "src/components/gateway/trae-model-list.tsx",
  ]) {
    const code = readCode(rel);
    const calls = code.match(/disabledSet\.has\([^)]*\)/g) || [];
    if (calls.length === 0) throw new Error(`${path.basename(rel)} 没有 \`disabledSet.has(...)\``);
    for (const call of calls) {
      if (/toLowerCase|toUpperCase|\.trim\(\)/.test(call)) {
        throw new Error(`${path.basename(rel)} 的 \`${call}\` 做了归一 —— 与「存储保留原样」的约束冲突`);
      }
    }
    hits.push(...calls);
  }
  return `${hits.length} 处精确匹配（无归一）⇒ 存储必须保留原始大小写`;
});

check("★ P11 T04 #5（WB 残余缺口）：WB 路由级 e2e 存在（真实路由 + 鉴权 + 禁用存储 + 403）", () => {
  /* 修复者补了 Trae 侧路由级 e2e；WB 侧此前只有源码扫描。复核者补上 WB 路由级 e2e：
     出口① 真的少一条、出口② 真的 403 `model_disabled`。变异：删该测试文件 ⇒ 本条红。 */
  const rel = "crates/buddy-switch-gateway/tests/wb_gateway_p11_e2e.rs";
  if (!fs.existsSync(path.join(ROOT, rel))) {
    throw new Error("缺 WB 路由级 e2e（T04 #5 残余缺口未补）");
  }
  const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
  for (const need of ["router(", "GatewayState::new", "disabled.write()", "model_disabled", "FORBIDDEN"]) {
    if (!code.includes(need)) throw new Error(`WB e2e 缺少「${need}」（不是真路由级）`);
  }
  return "WB 路由级 e2e 在（router + 鉴权 + 禁用存储 + 403）";
});

const snippetsMod = loadTs(path.join(ROOT, "src/lib/gateway-snippets.ts"));
/** 片段生成器只要一个能回显键名的 `t`（断言只关心**英文契约**，不关心自然语言）。 */
const echoT = (key, options) => (options && options.url ? `${key} ${options.url}` : key);
const SNIPPET_BASE = {
  t: echoT,
  baseUrl: "http://127.0.0.1:8080/v1",
  rootUrl: "http://127.0.0.1:8080",
  key: "sk-test",
  model: "glm-5.3",
};

check("★ P11 认证头按协议给对：Anthropic→x-api-key / OpenAI→Bearer（改成 Bearer 即变红）", () => {
  /* §3.18.2：认证头由**协议**决定。给错 = 用户配不通（R7）。
     跑**真代码** `gatewaySnippet` + `protocolOf`，不是文本扫描。
     变异④：把 `anthropic.authHeader` 改成 `Authorization: Bearer` ⇒ 本条红。 */
  if (typeof snippetsMod.gatewaySnippet !== "function") throw new Error("未导出 `gatewaySnippet`");
  const anth = snippetsMod.gatewaySnippet({ ...SNIPPET_BASE, protocol: "anthropic", tool: "generic" });
  const oai = snippetsMod.gatewaySnippet({ ...SNIPPET_BASE, protocol: "openai", tool: "generic" });
  if (!/x-api-key/.test(anth)) throw new Error("Anthropic 片段未给 `x-api-key`");
  if (/Bearer/.test(anth)) throw new Error("Anthropic 片段错给了 Bearer 认证头（用户配不通）");
  if (!/Authorization: Bearer/.test(oai)) throw new Error("OpenAI 片段未给 `Authorization: Bearer`");
  if (/x-api-key/.test(oai)) throw new Error("OpenAI 片段错给了 `x-api-key`");

  const anthProto = snippetsMod.protocolOf("anthropic");
  const oaiProto = snippetsMod.protocolOf("openai");
  if (anthProto.authHeader !== "x-api-key") throw new Error(`Anthropic authHeader=${anthProto.authHeader}（应 x-api-key）`);
  if (anthProto.endpoint !== "POST /v1/messages") throw new Error(`Anthropic endpoint=${anthProto.endpoint}`);
  if (oaiProto.authHeader !== "Authorization: Bearer") throw new Error(`OpenAI authHeader=${oaiProto.authHeader}`);
  if (oaiProto.endpoint !== "POST /v1/chat/completions") throw new Error(`OpenAI endpoint=${oaiProto.endpoint}`);
  return "Anthropic=x-api-key/POST /v1/messages · OpenAI=Bearer/POST /v1/chat/completions";
});

check("★ P11 generic 只给通用参数、不编造配置文件片段（加 settings.json 即变红）", () => {
  /* §1.8：未确认的客户端一律「协议 + 通用参数 + 以其官方文档为准」。
     编错的配置比没有说明更糟 —— 用户会以为网关坏了（R6）。
     变异⑤：给 generic 片段加一行含 `settings.json` ⇒ 本条红。 */
  for (const protocol of ["openai", "anthropic"]) {
    const s = snippetsMod.gatewaySnippet({ ...SNIPPET_BASE, protocol, tool: "generic" });
    if (!/Base URL/.test(s)) throw new Error(`generic(${protocol}) 缺 Base URL`);
    for (const bad of ["config.toml", "settings.json", "opencode.json"]) {
      if (s.includes(bad)) throw new Error(`generic(${protocol}) 编造了配置文件片段 ${bad}（§1.8 禁止）`);
    }
  }
  return "两协议 generic 均只给通用参数（无配置文件名）";
});

check("★ P11 Codex 给 base_url+env_key；Claude Code 给 ANTHROPIC_*（删即变红）", () => {
  const codex = snippetsMod.gatewaySnippet({ ...SNIPPET_BASE, protocol: "openai", tool: "codex" });
  if (!/base_url/.test(codex)) throw new Error("Codex 片段缺 `base_url`");
  if (!/env_key/.test(codex)) throw new Error("Codex 片段缺 `env_key`");
  const cc = snippetsMod.gatewaySnippet({ ...SNIPPET_BASE, protocol: "anthropic", tool: "claude-code" });
  for (const k of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL"]) {
    if (!cc.includes(k)) throw new Error(`Claude Code 片段缺 ${k}`);
  }
  return "Codex=base_url+env_key · Claude Code=ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL";
});
};
