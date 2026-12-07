/**
 * P5 命令面参数化 / 作用域安全边界 + §2.7 软删除与回收站（独立验证补强）。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：rustFnBody 及四个宿主源码路径常量（COMMANDS_RS 等由主入口注入）。
 */
module.exports = function register(ctx) {
  const {
    check, readCode, stripComments, rustFnBody, programSlotIds, path, ROOT, scope, ts, fs,
    WB_PAGE, TRAE_PAGE, COMMANDS_RS, TAURI_LIB_RS, SERVER_MAIN_RS, BACKGROUND_RS,
  } = ctx;

/* ── P5 命令面参数化 / 作用域安全边界（独立验证补强 · 2026-10-06）──────────────────
 *
 * P5 的 5 条安全边界此前只在 Rust 单测 / `check-api-contract.cjs` 里各验一半；本段把
 * 「fail-closed / capability 默认拒绝 / `id|uid` 统一谓词 / 10 条两宿主同步 / 程序位表驱动」
 * 的**判据**也钉进本门禁，任一侧回退即红。Rust 单测给**行为**证据，本段给**源码接线**回归。
 *
 * ⚠️ 判据只锚**代码**（`readCode` 先剥注释）—— 锚在注释上会被「注释里写着反例」骗过去。
 * ⚠️ 第 ④ 条的 api.rs 一侧是**文件级**「读到了 scope」（与 `check-api-contract.cjs` 第 8 条
 *    同款粗粒度）；逐命令的四处同步由 `check:api` 兜住，本段只锁「恰 40 条 + 后端带 scope」
 *    （2026-10-15：模型禁用两条从 region 升级为 scope、Qoder 账号运维四件 ——
 *     刷新 / 签到状态 / 签到领取 / 额度 —— 一并并入）。
 */

const P5_PRODUCT_RS = "crates/buddy-switch-core/src/modules/product.rs";
const P5_REGION_RS = "crates/buddy-switch-core/src/modules/region.rs";
const P5_ACCOUNT_RS = "crates/buddy-switch-core/src/modules/account.rs";
const P5_PROGRAMS_RS = "crates/buddy-switch-core/src/modules/programs.rs";
const P5_POOL_MOD_RS = "crates/buddy-switch-gateway/src/pool/mod.rs";
const P5_API_TS = "src/lib/api.ts";
const P5_SERVER_RS = "crates/buddy-switch-server/src/api.rs";
const P5_API_CONTRACT_CJS = "scripts/check-api-contract.cjs";

check("★ P5-① `Scope::parse` fail-closed：未知 / 空 / 拼错 ⇒ Err，绝不回落（旧 region 仍宽容）", () => {
  /* 变异①（落点 = product.rs）：把兜底 `other => Err(...)` 改成 `unwrap_or(Scope::WbCn)` 式
     回落 ⇒ 本条变红（正是「拼错 trae-glboal 静默读写 trae-cn 库」的缺陷形态）。 */
  const product = readCode(P5_PRODUCT_RS);
  const m = product.match(/pub fn parse\(s: &str\) -> Result<Scope, ScopeError> \{([\s\S]*?)\n    \}/);
  if (!m) throw new Error("找不到 `Scope::parse -> Result<Scope, ScopeError>`（fail-closed 的前提）");
  const body = m[1];
  for (const lit of ['"wb-cn"', '"wb-global"', '"trae-cn"', '"trae-global"', '"qoder-cn"', '"qoder-global"']) {
    if (!body.includes(lit)) throw new Error(`Scope::parse 缺合法字面量 ${lit}`);
  }
  if (!/other\s*=>\s*Err\(ScopeError::new\(other\)\)/.test(body)) {
    throw new Error("`Scope::parse` 的兜底不是 `Err` —— 可能 fail-open 回落默认作用域");
  }
  if (/unwrap_or/.test(body)) throw new Error("`Scope::parse` 出现 `unwrap_or` 回落");
  if (!/fn scope_parse_is_fail_closed_for_unknown_empty_and_typos/.test(product)) {
    throw new Error("缺「未知 scope ⇒ Err」可证伪单测");
  }
  // 旧 `region` 参数**仍宽容**（P5 明确保留，不在 fail-closed 范围内）。
  const region = readCode(P5_REGION_RS);
  if (!/to_ascii_lowercase\(\)/.test(region)) throw new Error("Region::parse 不再宽容（旧 region 参数会破）");
  if (!/"cn"\s*\|\s*"workbuddy"\s*=>\s*Some\(Region::Cn\)/.test(region)) throw new Error("Region::parse 丢了别名");
  if (!/unwrap_or\(RegionFilter::Cn\)/.test(region)) throw new Error("parse_region_filter 丢了旧默认（缺省⇒CN）");
  return "scope fail-closed · region 仍宽容 · 可证伪单测在";
});

check("★ P5-② capability 默认拒绝：缺能力 ⇒ Err（不靠 UI 隐藏）", () => {
  /* 变异②（落点 = product.rs）：把 `require_capability` 改成「查不到就放行」⇒ 本条变红。 */
  const product = readCode(P5_PRODUCT_RS);
  const body = rustFnBody(product, "require_capability");
  if (body === null) throw new Error("product.rs 缺 `require_capability`");
  if (!/has_capability\(capability\)/.test(body)) throw new Error("未按 `ProductSpec.capabilities` 判定");
  if (!/else\s*\{[\s\S]*?Err\(/.test(body)) throw new Error("缺能力时未返回 Err —— 不是默认拒绝");
  if (/unwrap_or\(true\)/.test(body)) throw new Error("出现 `unwrap_or(true)` 放行兜底");
  if (!/fn require_capability_is_default_deny/.test(product)) throw new Error("缺默认拒绝可证伪单测");
  return "缺能力 ⇒ Err · 无放行兜底 · 单测在";
});

check("★ P5-③ `id|uid` 统一谓词：软删除 / 查找 / 备注共用 `resolve_account_key`（按 uid 批删不再空转）", () => {
  /* 变异③（落点 = account.rs）：把 `trash_account_for`（软删除）的 `resolve_account_key` 换回
     「仅 id」比较 ⇒ 本条变红（uid 选中批删会「报成功、0 条」）。P5 §2.7 起删除 = 软删除，
     故判据锚在 `trash_account_for`（旧 `delete_account_from_path` 已被其取代）。 */
  const account = readCode(P5_ACCOUNT_RS);
  const pred = rustFnBody(account, "resolve_account_key");
  if (pred === null) throw new Error("account.rs 缺 `resolve_account_key`");
  if (!/get\("id"\)/.test(pred) || !/get\("uid"\)/.test(pred) || !/\|\|/.test(pred)) {
    throw new Error("`resolve_account_key` 不是 `id` **或** `uid` 的联合谓词");
  }
  const del = rustFnBody(account, "trash_account_for");
  if (del === null) throw new Error("account.rs 缺 `trash_account_for`（P5 §2.7 软删除入口）");
  if (!/resolve_account_key\(/.test(del)) throw new Error("软删除未走统一谓词 —— 按 uid 批删会静默空转");
  if (/get\("id"\)[\s\S]{0,24}==/.test(del)) throw new Error("软删除仍手写「仅 id」比较（与谓词不一致）");
  if (!/fn delete_by_uid_matches_the_same_predicate_as_find/.test(account)) {
    throw new Error("缺「按 uid 删除」可证伪单测");
  }
  return "谓词 = id||uid · 软删除走谓词 · 按 uid 删除单测在";
});

check("★ P5-④ 参数化命令**恰 38 条**且后端带 scope（commands.rs 签名 + api.rs 读取）", () => {
  /* 变异④（落点 = commands.rs / check-api-contract.cjs）：删掉某参数化命令的 `scope` 参数
     ⇒ 本条变红（桌面端与 webui 行为分叉，而构建全绿）。 */
  const contract = stripComments(fs.readFileSync(path.join(ROOT, P5_API_CONTRACT_CJS), "utf8"));
  const m = contract.match(/const SCOPE_PARAMETERIZED = new Set\(\[([\s\S]*?)\]\);/);
  if (!m) throw new Error("check-api-contract.cjs 找不到 `SCOPE_PARAMETERIZED`");
  const names = [...m[1].matchAll(/"([a-z_]+)"/g)].map((x) => x[1]);
  /* 2026-10-18（issue #47）新增三条：逐账号「今日」只读重取 —— Trae token-today、
     Trae checkin status-map、Qoder checkin status-map。都是**区域纯**的，
     缺 scope 就无从判断该读哪一本账号库 / 网关日志。 */
  const EXPECTED = [
    "account_delete", "account_remark", "accounts_export", "accounts_export_to_path",
    "accounts_import", "accounts_import_local", "accounts_list", "checkin_status",
    "create_qoder_api_key", "credits", "get_disabled_models", "get_qoder_accounts",
    "get_qoder_gateway_models", "get_qoder_local_sources", "get_trae_account_token_today",
    "get_trae_checkin_status_map", "open_data_dir",
    "preview_import_accounts", "probe_cancel", "probe_start", "probe_status",
    "qoder_checkin_claim", "qoder_checkin_status", "qoder_checkin_status_map", "qoder_credits",
    "qoder_delete_account", "qoder_gateway_status", "qoder_import_local",
    "qoder_import_pat", "qoder_oauth_start", "qoder_oauth_status",
    "qoder_program_status", "qoder_refresh_account", "qoder_set_account_group",
    "qoder_set_account_remark", "qoder_switch_account", "qoder_usage",
    "set_model_disabled",
  ];
  if (JSON.stringify([...names].sort()) !== JSON.stringify(EXPECTED)) {
    throw new Error(`参数化命令集变了（应恰 38 条）：${JSON.stringify([...names].sort())}`);
  }
  const commands = readCode(COMMANDS_RS);
  const apiTs = readCode(P5_API_TS);
  for (const cmd of names) {
    const mm = new RegExp(`pub\\s+(?:async\\s+)?fn\\s+${cmd}\\s*\\(([^)]*)\\)`).exec(commands);
    if (!mm) throw new Error(`commands.rs 缺参数化命令 \`${cmd}\``);
    if (!/\bscope\s*:/.test(mm[1])) throw new Error(`\`${cmd}\` 的签名没有 \`scope\` 参数`);
    if (!new RegExp(`\\b${cmd}\\b`).test(apiTs)) throw new Error(`api.ts 没有 \`${cmd}\` 的接线`);
  }
  const apiRs = readCode(P5_SERVER_RS);
  if (!/body\.get\s*\(\s*"scope"\s*\)|query_value\s*\([^)]*"scope"/.test(apiRs)) {
    throw new Error("api.rs 未从 query/body 读 scope —— webui 通道拿不到作用域");
  }
  return `${names.length} 条 · commands.rs 带 scope · api.ts 有 · api.rs 读 scope`;
});



check("★ P5-⑤ 程序位表驱动：4 个入口走 `find(table, id)`，无按 id 硬编码；表内每一项都校验", () => {
  /* 变异⑤（落点 = programs.rs）：把 `status_in` 改成按 id 的 `match` 硬编码 ⇒ 本条变红
     （「加第 3 个程序位无需改代码」被破）。 */
  const programs = readCode(P5_PROGRAMS_RS);
  for (const fn of ["status_in", "switch_in", "detect_in", "install_helper_in"]) {
    const body = rustFnBody(programs, fn);
    if (body === null) throw new Error(`programs.rs 缺 \`${fn}\``);
    if (!/find\(table,\s*id\)/.test(body)) throw new Error(`\`${fn}\` 未走表驱动 \`find(table, id)\``);
    if (/match\s+id\s*\{/.test(body)) throw new Error(`\`${fn}\` 出现按 id 的 match 硬编码`);
  }
  const ids = programSlotIds(programs);
  // 每个 id 必须真的出现在表里（解析来源就是表本身；这里防的是解析口径漂移）。
  for (const id of ids) {
    if (!programs.includes(`"${id}"`)) throw new Error(`PROGRAMS 缺程序位 ${id}`);
  }
  if (!/fn adding_a_slot_needs_no_dispatch_change/.test(programs)) {
    throw new Error("缺「加程序位无需改派发」可证伪单测");
  }
  return `4 入口走 find(table,id) · 无 id 硬编码 · ${ids.length} 程序位（${ids.join(",")}）· 单测在`;
});

check("★ P5 边界：WB 选号基线未动（expiry_urgency_weight=0.0 / deterministic=false）", () => {
  /* 变异⑥（落点 = pool/mod.rs）：改 `PoolConfig::default()` 的任一字段 ⇒ 本条变红
     （WB 选号结果会**静默**改变）。 */
  const pool = readCode(P5_POOL_MOD_RS);
  if (!/expiry_urgency_weight:\s*0\.0/.test(pool)) {
    throw new Error("`expiry_urgency_weight` 默认被改（WB 选号会静默漂移）");
  }
  if (!/deterministic:\s*false/.test(pool)) throw new Error("`deterministic` 默认被改（WB 选号会静默漂移）");
  if (!/fn workbuddy_pick_policy_defaults_are_a_frozen_baseline/.test(pool)) {
    throw new Error("缺选号基线冻结单测");
  }
  return "0.0 / false · 基线冻结单测在";
});

check("★ P5 边界：`BackgroundTask` 表登记 AutoBackup 且**两宿主**都有 spawn 分支", () => {
  /* 变异⑦（落点 = 任一宿主）：删掉某侧 `TaskKind::AutoBackup =>` 分支 ⇒ 本条变红
     （该侧定时备份永不执行）。 */
  if (!/TaskKind::AutoBackup/.test(readCode(BACKGROUND_RS))) {
    throw new Error("background.rs 未登记 AutoBackup");
  }
  for (const host of [TAURI_LIB_RS, SERVER_MAIN_RS]) {
    if (!/TaskKind::AutoBackup\s*=>/.test(readCode(host))) {
      throw new Error(`${host} 的 spawn 缺 \`TaskKind::AutoBackup =>\` 分支`);
    }
  }
  return "AutoBackup 登记 · 两宿主 spawn 分支齐";
});

/* ── P5 §2.7 软删除 + 回收站（**独立验证补强** · 2026-10-06）────────────────────────
 *
 * P5 的软删除 / 回收站是本轮**最晚交付**的一块，此前只有内联单测（与被测函数同文件）。
 * 本段把「软删往返无损 / purge 唯一不可逆 / 留存 30 天+200 / sweep 挂 StartupMaintenance /
 * id|uid 三路径统一 / 四条命令 fail-closed / UI 入口+二次确认 / 损坏容错」的**源码接线**
 * 钉进门禁：任一处回退即红。
 *
 * ⚠️ 判据只锚**代码**（`readCode` 先剥注释）—— 锚注释会被「注释里写着反例」骗过去。
 * ⚠️ 行为证据由**独立集成测试** `crates/buddy-switch-core/tests/p5_trash_verify.rs` 给
 *    （换一个观察点：只走 public API）；本段只锁「接线没被改回去」。
 * ⚠️ 变异落点逐条写在注释里（收尾时逐条打红，见派单「变异纪律」）。
 */

const P5_TRAE_ACCOUNT_RS = "crates/buddy-switch-core/src/modules/trae/account.rs";
const P5_SCHEDULER_RS = "crates/buddy-switch-core/src/modules/scheduler.rs";
const RECYCLE_SHEET = "src/components/recycle-bin-sheet.tsx";
const RECYCLE_ZH = "src/locales/domains/recycleBin.zh.ts";
const RECYCLE_EN = "src/locales/domains/recycleBin.en.ts";
const P5_TRASH_IT = "crates/buddy-switch-core/tests/p5_trash_verify.rs";

check("★ P5 回收站-① trash 落点经 `enum → table` 派生（raw scope 不进 PathBuf）", () => {
  /* 变异（落点 = region.rs）：把 `accounts_trash_file_for` 改成 `store_dir().join(format!("accounts.trash.{}.json", region.as_str()))`
     ⇒ 本条变红（raw region 串进 PathBuf，破坏路径派生唯一规则 §前置 4）。 */
  const region = readCode(P5_REGION_RS);
  const body = rustFnBody(region, "accounts_trash_file_for");
  if (body === null) throw new Error("region.rs 缺 `accounts_trash_file_for`");
  if (!/region_spec\(region\)\.accounts_trash_filename/.test(body)) {
    throw new Error("trash 路径未走 `region_spec(region).accounts_trash_filename`（枚举→查表）");
  }
  if (/region\.as_str\(\)/.test(body) || /format!\([^)]*region\b/.test(body)) {
    throw new Error("trash 路径出现 raw region 字符串拼接 —— 破坏路径派生唯一规则");
  }
  if (!/accounts_trash_filename:\s*"accounts\.trash\.json"/.test(region)) {
    throw new Error("RegionSpec 缺 CN 的 `accounts_trash_filename`");
  }
  if (!/accounts_trash_filename:\s*"accounts\.trash\.global\.json"/.test(region)) {
    throw new Error("RegionSpec 缺 Global 的 `accounts_trash_filename`");
  }
  // 独立验证工件必须在（换观察点的集成测试）。
  if (!fs.existsSync(path.join(ROOT, P5_TRASH_IT))) {
    throw new Error("缺独立集成测试 `tests/p5_trash_verify.rs`（独立验证的观察点）");
  }
  return "enum→table 派生 · CN/Global 分家 · 独立集成测试在";
});

check("★ P5 回收站-② `purge` 是唯一不可逆步；`sweep` 只清**过期**条目", () => {
  /* 变异（落点 = account.rs）：① 把软删除的 `trash.push(TrashEntry{…})` 删掉（回到硬删除）
     ⇒ 本条变红；② 把 `sweep_trash_entries` 的 `expires_at > now` 改成「无条件保留/无条件删」
     ⇒ 本条变红。 */
  const account = readCode(P5_ACCOUNT_RS);
  const soft = rustFnBody(account, "trash_account_for");
  if (soft === null) throw new Error("account.rs 缺 `trash_account_for`");
  if (!/trash\.push\(TrashEntry\s*\{/.test(soft)) {
    throw new Error("软删除未把记录 push 进 trash —— 可能退回硬删除（数据不可恢复）");
  }
  if (!/save_trash_to_path\(/.test(soft)) throw new Error("软删除未把 trash 落盘");
  const purge = rustFnBody(account, "purge_account_for");
  if (purge === null) throw new Error("account.rs 缺 `purge_account_for`");
  if (!/trash\.retain\(/.test(purge)) throw new Error("purge 未从 trash 真删（唯一不可逆步失效）");
  const sweep = rustFnBody(account, "sweep_trash_entries");
  if (sweep === null) throw new Error("account.rs 缺 `sweep_trash_entries`");
  if (!/retain\(\|entry\| entry\.expires_at > now\)/.test(sweep)) {
    throw new Error("sweep 未按 `expires_at > now` 保留 —— 可能误删未过期条目");
  }
  return "软删 push 落盘 · purge retain 真删 · sweep 只清过期";
});

check("★ P5 回收站-③ 留存策略 = 30 天 + 上限 200（WB 与 Trae 两侧同值）", () => {
  /* 变异（落点 = account.rs / trae/account.rs）：改任一常量 ⇒ 本条变红。 */
  for (const [label, src] of [
    ["WB", readCode(P5_ACCOUNT_RS)],
    ["Trae", readCode(P5_TRAE_ACCOUNT_RS)],
  ]) {
    if (!/TRASH_RETENTION_MS:\s*i64\s*=\s*30\s*\*\s*24\s*\*\s*60\s*\*\s*60\s*\*\s*1000/.test(src)) {
      throw new Error(`${label} 侧 \`TRASH_RETENTION_MS\` 不是 30 天`);
    }
    if (!/TRASH_MAX_ENTRIES:\s*usize\s*=\s*200/.test(src)) {
      throw new Error(`${label} 侧 \`TRASH_MAX_ENTRIES\` 不是 200`);
    }
  }
  return "30 天 · 200 条 · 两侧同值";
});

check("★ P5 回收站-④ `sweep` 挂在 `StartupMaintenance`（两宿主注册表 + 调度入口，登记即执行）", () => {
  /* 变异（落点 = 任一宿主 / scheduler.rs）：删掉某侧 `TaskKind::StartupMaintenance =>` 分支、
     或把 `run_startup_maintenance` 里的 `sweep_all_trash()` 删掉 ⇒ 本条变红。
     ⚠️ 这是「登记即执行」纪律 —— 同类事故已出过三次（构建全绿、测试全绿，但生产上没人调用）。 */
  if (!/StartupMaintenance/.test(readCode(BACKGROUND_RS))) {
    throw new Error("background.rs 未登记 `StartupMaintenance`");
  }
  for (const host of [TAURI_LIB_RS, SERVER_MAIN_RS]) {
    const code = readCode(host);
    if (!/TaskKind::StartupMaintenance\s*=>/.test(code)) {
      throw new Error(`${host} 缺 \`TaskKind::StartupMaintenance =>\` spawn 分支`);
    }
    if (!/run_startup_maintenance\(\)/.test(code)) {
      throw new Error(`${host} 的 StartupMaintenance 分支未调 \`run_startup_maintenance()\``);
    }
  }
  const body = rustFnBody(readCode(P5_SCHEDULER_RS), "run_startup_maintenance");
  if (body === null) throw new Error("scheduler.rs 缺 `run_startup_maintenance`");
  // ⚠️ 必须锚 `super::account::sweep_all_trash()`（带前缀）—— 只写 `account::sweep_all_trash()`
  //    会被 Trae 那行 `super::trae::account::sweep_all_trash()` 满足 ⇒ 假通过（删掉 WB 清扫也不报）。
  if (!/super::account::sweep_all_trash\(\)/.test(body)) {
    throw new Error("`run_startup_maintenance` 未调 WB `super::account::sweep_all_trash()` —— 回收站永不自动清理");
  }
  if (!/super::trae::account::sweep_all_trash\(\)/.test(body)) {
    throw new Error("`run_startup_maintenance` 未调 Trae `super::trae::account::sweep_all_trash()`");
  }
  return "两宿主登记 · 调度入口清扫 WB+Trae";
});

check("★ P5 回收站-⑤ 软删 / 恢复 / purge **三条路径**共用 `resolve_account_key`（按 uid 不再空转）", () => {
  /* 变异（落点 = account.rs）：把 `restore_account_for` 或 `purge_account_for` 的**匹配谓词**
     换回「仅 id」⇒ 本条变红（按 uid 恢复 / purge 会静默空转）。旧 check ③ 只钉了软删除。
     ⚠️ 判据锚**匹配谓词表达式**本身（`position(|…| resolve_account_key(…))` /
     `retain(|…| !resolve_account_key(…))`），不锚「函数体里出现过 resolve_account_key」——
     后者会被 `restore_account_for` 的**冲突检查**（`any(|account| resolve_account_key(…)`）满足，
     从而漏掉「匹配谓词被换回 id-only」的缺陷（假通过，已被变异验证钉出）。 */
  const account = readCode(P5_ACCOUNT_RS);
  const expect = {
    trash_account_for: /position\(\|account\| resolve_account_key\(account, key\)\)/,
    restore_account_for: /position\(\|entry\| resolve_account_key\(&entry\.account, key\)\)/,
    purge_account_for: /retain\(\|entry\| !resolve_account_key\(&entry\.account, key\)\)/,
  };
  for (const [fn, re] of Object.entries(expect)) {
    const body = rustFnBody(account, fn);
    if (body === null) throw new Error(`account.rs 缺 \`${fn}\``);
    if (!re.test(body)) {
      throw new Error(`\`${fn}\` 的**匹配谓词**未走 \`resolve_account_key\`（按 uid 会静默空转 / 漏删）`);
    }
    if (/get\("id"\)[\s\S]{0,24}==/.test(body)) {
      throw new Error(`\`${fn}\` 手写「仅 id」比较（与统一谓词不一致）`);
    }
  }
  return "软删 / 恢复 / purge 的匹配谓词都走 resolve_account_key";
});

check("★ P5 回收站-⑥ 四条回收站命令 **fail-closed**：非法 scope ⇒ Err / 4xx（两宿主都带 scope）", () => {
  /* 变异（落点 = commands.rs / api.rs）：把某条命令的 `resolve_scope_param` 换成
     `unwrap_or(Scope::WbCn)` 式回落 ⇒ 本条变红（非法 scope 静默读写错误的库）。 */
  const cmds = readCode(COMMANDS_RS);
  const api = readCode(P5_SERVER_RS);
  const names = ["account_trash_list", "account_restore", "account_purge", "account_trash_clear"];
  for (const cmd of names) {
    const body = rustFnBody(cmds, cmd);
    if (body === null) throw new Error(`commands.rs 缺回收站命令 \`${cmd}\``);
    if (!/resolve_scope_param\(/.test(body)) {
      throw new Error(`\`${cmd}\` 未走 \`resolve_scope_param\`（scope 未 fail-closed）`);
    }
    if (!/require_(wb|trae)_region\(/.test(body)) {
      throw new Error(`\`${cmd}\` 未按平台取 region`);
    }
  }
  for (const cmd of names) {
    const body = rustFnBody(api, `api_${cmd}`);
    if (body === null) throw new Error(`api.rs 缺 handler \`api_${cmd}\``);
    if (!/resolve_scope_param\(/.test(body)) {
      throw new Error(`\`api_${cmd}\` 未走 \`resolve_scope_param\``);
    }
    if (!/BAD_REQUEST/.test(body)) {
      throw new Error(`\`api_${cmd}\` 非法 scope 未返回 4xx`);
    }
  }
  return "4 命令 + 4 handler 都 fail-closed";
});

check("★ P5 回收站-⑦ UI：共用壳 + 两页入口 + purge/清空二次确认 + 显示到期时间", () => {
  /* 变异（落点 = recycle-bin-sheet.tsx / 两页）：删掉入口、删掉二次确认、删掉到期时间
     ⇒ 本条变红（「有数据没入口」中间态 / 假承诺 / 「以为还在」的假期待）。 */
  if (!fs.existsSync(path.join(ROOT, RECYCLE_SHEET))) {
    throw new Error("缺 `recycle-bin-sheet.tsx` —— 软删除对用户零收益（有数据没入口）");
  }
  const sheet = readCode(RECYCLE_SHEET);
  for (const call of ["accountTrashList(scope)", "accountRestore(scope", "accountPurge(scope", "accountTrashClear(scope)"]) {
    if (!sheet.includes(call)) throw new Error(`回收站壳未调 \`${call}\``);
  }
  if (!/setConfirm\(\{\s*kind:\s*"purge"/.test(sheet)) throw new Error("purge 未走二次确认");
  if (!/setConfirm\(\{\s*kind:\s*"clear"/.test(sheet)) throw new Error("清空回收站未走二次确认");
  if (!/entry\.expiresAt/.test(sheet)) throw new Error("回收站未显示到期时间（「以为还在」的假期待）");
  for (const page of [WB_PAGE, TRAE_PAGE]) {
    const code = readCode(page);
    if (!/<RecycleBinSheet\b/.test(code)) {
      throw new Error(`${path.basename(page)} 未接回收站入口`);
    }
    if (!/scope=\{scope\}/.test(code)) {
      throw new Error(`${path.basename(page)} 回收站未传当前 scope`);
    }
  }
  return "壳 4 命令 · purge/清空二次确认 · 到期时间 · 两页接线";
});

check("★ P5 回收站-⑧ trash 文件损坏 ⇒ 空表容错（不 panic / 不清空 live）+ 词条 zh=en", () => {
  /* 变异（落点 = account.rs / locales）：① 把 `load_trash_from_path` 的容错改成 `.unwrap()`
     ⇒ 损坏文件会 panic ⇒ 本条变红；② 删掉某侧某条 recycleBin 词条 ⇒ zh/en 不对齐 ⇒ 变红。 */
  const load = rustFnBody(readCode(P5_ACCOUNT_RS), "load_trash_from_path");
  if (load === null) throw new Error("account.rs 缺 `load_trash_from_path`");
  if (!/Vec::new\(\)/.test(load)) throw new Error("trash 读取失败未回落空表");
  if (/\.unwrap\(\)|\.expect\(/.test(load)) {
    throw new Error("trash 读取用了 unwrap/expect —— 损坏文件会 panic");
  }
  const keys = (rel) =>
    [...readCode(rel).matchAll(/"(recycleBin\.[^"]+)"/g)].map((m) => m[1]).sort();
  const zhKeys = keys(RECYCLE_ZH);
  const enKeys = keys(RECYCLE_EN);
  if (zhKeys.length === 0) throw new Error("recycleBin.zh.ts 无词条（断言失效：是否改名？）");
  if (JSON.stringify(zhKeys) !== JSON.stringify(enKeys)) {
    throw new Error(`recycleBin 词条 zh/en 不一致：zh=${zhKeys.length} 键 / en=${enKeys.length} 键`);
  }
  if (!/domains\/recycleBin\.zh/.test(readCode("src/locales/zh.ts"))) {
    throw new Error("zh.ts 未组合 recycleBin 域");
  }
  if (!/domains\/recycleBin\.en/.test(readCode("src/locales/en.ts"))) {
    throw new Error("en.ts 未组合 recycleBin 域");
  }
  return `损坏容错回落空表 · ${zhKeys.length} 键 zh=en`;
});
};
