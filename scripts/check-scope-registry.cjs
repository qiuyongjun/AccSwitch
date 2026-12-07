#!/usr/bin/env node
/**
 * 门禁：作用域与平台注册表（P0 产出）的自洽性。
 *
 * ## 为什么需要它
 *
 * P0 新增了 `src/lib/scope.ts` + `src/lib/platforms/registry.ts`，它们是**唯一事实来源**：
 * 作用域解析、平台能力、旧路由映射都从这里读。
 *
 * 前端**没有单测框架**（与 `check-store-selectors.cjs` 面对的是同一个约束），
 * 但那支门禁只能做**文本扫描**；本脚本要守的是**运行时行为**（尤其 fail-closed），
 * 所以改用「TypeScript 转译 → 加载 → 断言」的方式，直接跑真代码。
 *
 * ## 判据
 *
 * 1. 注册表能列出 **6 个作用域**（3 平台 × 2 区域，P0 验收项）；
 * 2. `parseScope` **fail-closed**：非法值返回 `null`，**绝不回落默认值**（§2.5）；
 * 3. `scopeOf` / `scopeParts` **往返一致**；
 * 4. `platformOfPath` 能映射旧路由（**兼容旧版本的关键**，D4）；
 * 5. 平台短标识映射**双向一致**；
 * 6. 每个平台声明的 `regions` 都能拼出**合法 scope**（注册表与 scope 不漂移）。
 *
 * ## 结构（2026-12-07，结构优化批次）
 *
 * 本文件保留**共享工具 + 执行器**；按业务域拆出的检查放在 `scripts/scope-checks/`，
 * 以 `register(ctx)` 形式在**原来的位置** require 进来 —— 执行顺序与输出与拆分前
 * 逐字一致（拆分时用基线输出 md5 对比）。新增检查优先放进对应业务域模块；
 * 跨域共享的工具留在本文件并通过 ctx 注入。
 *
 * 用法：`node scripts/check-scope-registry.cjs`
 */

const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");
/** 命令面拆分的两个落点（见 `readApiSources`）：barrel 与业务动作目录。 */
const API_TS_REL = "src/lib/api.ts";
const API_DIR_REL = "src/lib/api";

/**
 * 只被 hook 用到的包 —— 给**空桩**，避免为了测一个纯函数拉起整个 React 运行时。
 *
 * ⚠️ 必须做桩而不是让它去 `require` 真包：顶层 `import` 在转译成 CJS 后会**立即执行**，
 * 而 `react-router-dom` 是 ESM-only，在 CJS 里 `require` 会抛。
 */
const STUBS = {
  react: {
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
  },
  "react-router-dom": {
    useSearchParams: () => [new URLSearchParams(), () => {}],
  },
};

/**
 * 把 TS 源码转成 CJS 并求值，返回其导出。
 *
 * ⚠️ 需要**自定义 require**：源码里用的是无扩展名导入（`./platforms/registry`），
 * 而 Node 的 ESM 解析器要求扩展名 ⇒ 不能直接 `import`，只能自己解析。
 * 这也顺带绕开了路径别名（本项目源码内部用相对路径，别名只在 tsconfig 里）。
 */
/** 预设窗口构造器：参数条上就是「近 N 天」那一档。 */
const presetWin = (days) => ({ kind: "preset", days });

function loadTs(file, seen = new Map()) {
  const abs = path.resolve(file);
  if (seen.has(abs)) return seen.get(abs);

  const source = fs
    .readFileSync(abs, "utf8")
    // ⚠️ `import.meta.env` 在 CJS 里是**语法错误**（不是运行时 undefined）。
    // 门禁不跑 Vite，所以转译前把它换成注入的普通对象 —— **只改转译输入，不动源码**。
    .replace(/import\.meta\.env/g, "__SCOPE_ENV__");

  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  const mod = { exports: {} };
  seen.set(abs, mod.exports); // 先登记再求值：允许环形依赖

  const req = (spec) => {
    // 路径别名 `@/` → `src/`（tsconfig 的 paths）。门禁不走 Vite，得自己解析 ——
    // 本项目里两种导入都存在：`scope.ts` 用相对路径，`use-scope.ts` 用别名。
    const aliased = spec.startsWith("@/") ? path.join(ROOT, "src", spec.slice(2)) : spec;
    const isLocal = spec.startsWith(".") || path.isAbsolute(aliased);

    if (!isLocal) {
      if (Object.prototype.hasOwnProperty.call(STUBS, spec)) return STUBS[spec];
      return require(spec);
    }

    const base = path.isAbsolute(aliased) ? aliased : path.resolve(path.dirname(abs), aliased);
    for (const cand of [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
      if (fs.existsSync(cand)) return loadTs(cand, seen);
    }
    throw new Error(`找不到模块 ${spec}（来自 ${path.relative(ROOT, abs)}）`);
  };

  // 门禁环境：不设 `VITE_SCOPE_UNIFIED` ⇒ 走默认（统一开启）
  new Function("module", "exports", "require", "__SCOPE_ENV__", js)(
    mod,
    mod.exports,
    req,
    {},
  );
  return mod.exports;
}

const scope = loadTs(path.join(ROOT, "src/lib/scope.ts"));
const registry = loadTs(path.join(ROOT, "src/lib/platforms/registry.ts"));
const useScopeMod = loadTs(path.join(ROOT, "src/lib/use-scope.ts"));

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    const detail = fn();
    passed += 1;
    console.log(`  ok   ${name}${detail ? "  → " + detail : ""}`);
  } catch (e) {
    failures.push(`${name}  → ${e.message}`);
    console.log(` FAIL  ${name}  → ${e.message}`);
  }
}

console.log("\n作用域与平台注册表门禁\n");

check("注册表能列出 6 个作用域（3 平台 × 2 区域，P0 验收项）", () => {
  const got = [...scope.SCOPES];
  if (got.length !== 6) throw new Error(`实际 ${got.length} 个：${got.join(",")}`);
  for (const s of ["wb-cn", "wb-global", "trae-cn", "trae-global", "qoder-cn", "qoder-global"]) {
    if (!got.includes(s)) throw new Error(`缺少 ${s}`);
  }
  return got.join(" / ");
});

check("★ parseScope 是 fail-closed（非法值返回 null，不回落默认值）", () => {
  const legal = scope.parseScope("wb-cn");
  if (legal !== "wb-cn") throw new Error(`合法值被拒：${legal}`);
  for (const bad of ["", null, undefined, "nope", "wb", "wb-xx", "cn", "wb-cn ", "WB-CN"]) {
    const got = scope.parseScope(bad);
    if (got !== null) throw new Error(`非法值 ${JSON.stringify(bad)} 返回了 ${JSON.stringify(got)} —— 违反 fail-closed`);
  }
  return "合法通过 / 9 个非法值全部拒绝";
});

check("scopeOf 与 scopeParts 往返一致", () => {
  for (const s of scope.SCOPES) {
    const p = scope.scopeParts(s);
    const back = scope.scopeOf(p.product, p.region);
    if (back !== s) throw new Error(`${s} → ${p.product}/${p.region} → ${back}`);
  }
  return `${scope.SCOPES.length} 个作用域往返一致`;
});

check("★ platformOfPath 映射路由（旧路由 + 新 `/s/{scope}` 两种形态）", () => {
  const cases = [
    // 旧路由（兼容）
    ["/", "workbuddy"],
    ["/settings", "workbuddy"],
    ["/token-stats", "workbuddy"],
    ["/trae", "trae"],
    ["/trae/accounts", "trae"],
    ["/trae/settings", "trae"],
    // 反例：`/traeish` 不是 Trae 分区（前缀必须带分隔符）
    ["/traeish", "workbuddy"],
    // ★ 新路由（P2）：**不能只看 `/trae` 前缀** —— `/s/trae-cn/...` 不带它
    ["/s/wb-cn/usage", "workbuddy"],
    ["/s/wb-global/accounts", "workbuddy"],
    ["/s/trae-cn/usage", "trae"],
    ["/s/trae-global/settings", "trae"],
    // 新路由但 scope 非法 ⇒ 回落到旧规则（不猜）
    ["/s/nope/usage", "workbuddy"],
  ];
  for (const [p, want] of cases) {
    const got = registry.platformOfPath(p);
    if (got !== want) throw new Error(`${p} → ${got}，期望 ${want}`);
  }
  return `${cases.length} 条路由全部映射正确`;
});

check("平台短标识映射双向一致", () => {
  for (const product of registry.PRODUCTS) {
    const slug = registry.PLATFORM_SLUG[product];
    const back = registry.SLUG_TO_PRODUCT[slug];
    if (back !== product) throw new Error(`${product} → ${slug} → ${back}`);
  }
  return registry.PRODUCTS.map((p) => `${p}=${registry.PLATFORM_SLUG[p]}`).join(" / ");
});

check("★ 每个平台声明的 regions 都能拼出合法 scope（注册表与 scope 不漂移）", () => {
  for (const product of registry.PRODUCTS) {
    const d = registry.platformDescriptor(product);
    if (!d.regions.length) throw new Error(`${product} 没有声明任何 region`);
    for (const r of d.regions) {
      const s = scope.scopeOf(product, r);
      if (scope.parseScope(s) === null) {
        throw new Error(`${product} 声明了 ${r}，但拼出的 ${s} 不是合法作用域`);
      }
    }
  }
  const total = registry.PRODUCTS.reduce(
    (n, p) => n + registry.platformDescriptor(p).regions.length,
    0,
  );
  if (total !== scope.SCOPES.length) {
    throw new Error(`平台声明的作用域 ${total} 个，而 SCOPES 有 ${scope.SCOPES.length} 个 —— 两处漂移了`);
  }
  return `平台合计 ${total} 个 = SCOPES ${scope.SCOPES.length} 个`;
});

check("★ 会话复制能力只有 WorkBuddy 有（§3.15 能力边界）", () => {
  if (!registry.hasCapability("workbuddy", "sessionCopy")) throw new Error("WorkBuddy 缺 sessionCopy");
  if (registry.hasCapability("trae", "sessionCopy")) {
    throw new Error("Trae 被声明了 sessionCopy —— 本仓 Trae 没有会话能力（见 PLAN §3.15）");
  }
  return "workbuddy ✓ / trae ✗";
});

check("DEFAULT_SCOPE 本身是合法作用域", () => {
  if (scope.parseScope(scope.DEFAULT_SCOPE) === null) {
    throw new Error(`默认值 ${scope.DEFAULT_SCOPE} 不合法`);
  }
  return scope.DEFAULT_SCOPE;
});

check("readLastScope 对非法/缺失值返回 null，且不抛异常", () => {
  if (scope.readLastScope(undefined) !== null) throw new Error("undefined 存储应返回 null");
  const fake = { getItem: () => "garbage" };
  if (scope.readLastScope(fake) !== null) throw new Error("非法值应返回 null");
  const ok = { getItem: () => "trae-global" };
  if (scope.readLastScope(ok) !== "trae-global") throw new Error("合法值没读出来");
  const boom = { getItem: () => { throw new Error("storage disabled"); } };
  if (scope.readLastScope(boom) !== null) throw new Error("存储抛异常时应吞掉并返回 null");
  return "缺失 / 非法 / 抛异常 三种情况都安全";
});

check("★★ 跨路由记忆：URL 缺失时用记忆（**P1 修的就是这条**）", () => {
  const R = useScopeMod.resolveRegion;
  const cases = [
    // [说明, urlValue, rememberedScope, product, 期望]
    ["URL 优先于记忆", "global", "wb-cn", "workbuddy", "global"],
    ["★ URL 缺失 ⇒ 用记忆（跨路由的关键）", null, "wb-global", "workbuddy", "global"],
    ["★ 记忆的平台不匹配 ⇒ 回落默认", null, "wb-global", "trae", "cn"],
    ["都没有 ⇒ 默认", null, null, "workbuddy", "cn"],
    ["非法记忆值 ⇒ 默认（不崩）", null, "garbage", "workbuddy", "cn"],
    ["URL 别名 intl ⇒ global", "intl", null, "workbuddy", "global"],
    ["URL 非法但记忆合法 ⇒ 用记忆", "??", "trae-global", "trae", "global"],
    ["记忆是另一平台的 cn ⇒ 不套用", null, "trae-cn", "workbuddy", "cn"],
  ];
  for (const [name, urlValue, rememberedScope, product, want] of cases) {
    const got = R({ urlValue, rememberedScope, product });
    if (got !== want) throw new Error(`${name}：得到 ${got}，期望 ${want}`);
  }
  return `${cases.length} 种情形全部正确`;
});

check("normalizeRegion 宽容解析（别名 / 大小写 / 空白 / 非法）", () => {
  const N = useScopeMod.normalizeRegion;
  const ok = [
    ["cn", "cn"],
    ["CN", "cn"],
    [" cn ", "cn"],
    ["global", "global"],
    ["Global", "global"],
    ["intl", "global"],
    ["international", "global"],
  ];
  for (const [input, want] of ok) {
    const got = N(input);
    if (got !== want) throw new Error(`${JSON.stringify(input)} → ${got}，期望 ${want}`);
  }
  for (const bad of ["", "  ", null, undefined, "xx", "cn-global"]) {
    if (N(bad) !== null) throw new Error(`${JSON.stringify(bad)} 应返回 null`);
  }
  return `${ok.length} 个合法值 + 6 个非法值`;
});

check("★★ P2 路径作用域优先于查询参数（`/s/wb-global/...` 里的区域说了算）", () => {
  const R = useScopeMod.resolveRegion;
  const cases = [
    // [说明, pathScope, urlValue, rememberedScope, product, 期望]
    ["路径优先于查询串", "wb-global", "cn", null, "workbuddy", "global"],
    ["路径优先于记忆", "wb-cn", null, "wb-global", "workbuddy", "cn"],
    ["★ 路径的 platform 不匹配 ⇒ 不采信，往下降级", "trae-cn", "global", null, "workbuddy", "global"],
    ["路径非法 ⇒ 用查询串", "garbage", "global", null, "workbuddy", "global"],
    ["路径与查询都非法 ⇒ 用记忆", "garbage", "??", "wb-global", "workbuddy", "global"],
    ["路径与查询都合法 ⇒ 路径赢", "wb-cn", "global", null, "workbuddy", "cn"],
  ];
  for (const [name, pathScope, urlValue, rememberedScope, product, want] of cases) {
    const got = R({ pathScope, urlValue, rememberedScope, product });
    if (got !== want) throw new Error(`${name}：得到 ${got}，期望 ${want}`);
  }
  return `${cases.length} 种情形全部正确`;
});

check("P1 回滚开关默认开启（VITE_SCOPE_UNIFIED 未设时）", () => {
  if (useScopeMod.isScopeUnified() !== true) {
    throw new Error("默认应为开启（门禁环境未设 VITE_SCOPE_UNIFIED）");
  }
  return "默认开启";
});

/* ── 接线检查（**文本扫描**，与上面几条不同：这里要断言的就是"用了哪个 API"） ── */

/**
 * 剥离注释后再扫描。
 *
 * ⚠️ **必须剥**：本文件建立的当天就踩过一次 —— 注释里写着「原实现是 `useState<Region>("cn")`」，
 * 结果反例断言**匹配到注释**而误报。**锚必须只落在代码上**。
 * （简单正则对字符串里的 `//` 会误伤，但本断言只找 `useState` / 函数调用，风险可接受。）
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

require("./scope-checks/wiring.cjs")({
  check,
  stripComments,
  readCode,
  readApiSources,
  listSourceFiles,
  enclosingBraces,
  fnBody,
  path,
  ROOT,
  scope,
  registry,
  ts,
  fs,
  loadTs,
  presetWin,
  API_TS_REL,
  API_DIR_REL,
});

/**
 * 列出 `src/` 下全部 `.ts` / `.tsx`（绝对路径）。
 *
 * 为什么全仓扫：`TraeProgram` 的构造点**可能新增**，而 §1.4 要求「所有构造点都带 region」——
 * 只锁一个文件挡不住未来的第二个构造点。
 */
function listSourceFiles(dir = path.join(ROOT, "src")) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * 取 `index`（指向某个键 / 某个 `{`）所在的**最近一层** `{ … }` 文本。
 *
 * 为什么用括号配对而不是正则：构造点里嵌着模板串 `${…}`（`key: \`${region}:${variant}\``），
 * 正则划不出「这个对象到哪结束」，配对可以。
 */
function enclosingBraces(code, index) {
  let depth = 0;
  let start = -1;
  for (let i = index; i >= 0; i -= 1) {
    if (code[i] === "}") depth += 1;
    else if (code[i] === "{") {
      if (depth === 0) {
        start = i;
        break;
      }
      depth -= 1;
    }
  }
  if (start < 0) return null;
  let d = 0;
  for (let j = start; j < code.length; j += 1) {
    if (code[j] === "{") d += 1;
    else if (code[j] === "}") {
      d -= 1;
      if (d === 0) return code.slice(start, j + 1);
    }
  }
  return null;
}

/** 读源码并**剥注释**（锚必须只落在代码上，避免匹配到注释里的反例）。 */
/**
 * `api.ts` + `api/*.ts` 的合并原文（**命令面判据的唯一读取入口**）。
 *
 * 2026-12-05 起 `api.ts` 只是 barrel：`ROUTES` 留在 `api.ts`（`extractRoutes` 靠
 * `const ROUTES` 锚点），而业务动作的 `call("…")` 与导出函数拆进 `api/*.ts`。
 * 只读 `api.ts` 会得到「ROUTES 有、调用点没有」的不完整视图 ⇒ 本文件的十来条
 * 「四处接线」断言会集体误判。顺序固定（目录内按文件名排序）以保证报错稳定。
 */
function readApiSources() {
  const sources = [fs.readFileSync(path.join(ROOT, API_TS_REL), "utf8")];
  const dir = path.join(ROOT, API_DIR_REL);
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".ts")).sort()) {
      sources.push(fs.readFileSync(path.join(dir, name), "utf8"));
    }
  }
  return sources.join("\n");
}

function readCode(rel) {
  if (rel === API_TS_REL) return stripComments(readApiSources());
  return stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
}

const WB_PAGE = "src/pages/AccountsPage.tsx";
const TRAE_PAGE = "src/pages/TraeAccountsPage.tsx";

/** 桩组件（保留 displayName ⇒ 可在元素树里定位）。 */
function stubComponent(name) {
  const React = require("react");
  const f = (props) => React.createElement(name, props, props && props.children);
  f.displayName = name;
  return f;
}

/**
 * 把 `.tsx` 组件转成 CJS（**classic JSX**）后求值，喂桩并返回其导出。
 * 与 `loadTs` 的区别：多一个 `jsx` 编译选项 + 一个注入的 `React`（classic 工厂需要它）。
 */
function loadUsageComponent(rel, stubs) {
  const abs = path.join(ROOT, rel);
  const source = fs.readFileSync(abs, "utf8").replace(/import\.meta\.env/g, "__SCOPE_ENV__");
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      jsx: ts.JsxEmit.React,
      jsxFactory: "React.createElement",
    },
  }).outputText;
  const React = require("react");
  const mod = { exports: {} };
  const req = (spec) => {
    if (Object.prototype.hasOwnProperty.call(stubs, spec)) return stubs[spec];
    if (spec === "react") return React;
    throw new Error(`未打桩的模块 ${spec}（${rel}）`);
  };
  new Function("module", "exports", "require", "__SCOPE_ENV__", "React", js)(mod, mod.exports, req, {}, React);
  return mod.exports;
}

require("./scope-checks/p4-account-workbench.cjs")({
  check,
  stripComments,
  fnBody,
  registry,
  path,
  ROOT,
  scope,
  ts,
  fs,
  API_TS_REL,
  API_DIR_REL,
  readCode,
  listSourceFiles,
  enclosingBraces,
  readApiSources,
  WB_PAGE,
  TRAE_PAGE,
  stubComponent,
  loadUsageComponent,
});
/* ── P10 网关接入与模型自动识别（来源条契约 + 接入指引自动发现）───────────────
 *
 * 上面 39 条覆盖 P0–P4；P10 此前**一条都没有** ⇒「门禁全绿」证明不了来源条契约
 * （上一个工程师的变异打的是 P3 的断言）。下面 7 条锁住 P10 最易回退的判据：
 * 来源条契约存在 / 非实时必有原因 / 不伪装来源 / 识别中是按钮操作中态（Loader2 而非 Skeleton）/
 * 不承诺「可用」/ 白屏防线 + 壳内无平台分支 / 接入指引自动发现。
 *
 * ⚠️ 每条都**只锚在代码上**（`readCode` 先剥注释）；T04 变异验证会逐条把它打红 ——
 * 锚在注释上的断言会被「注释里写着反例」骗过去（本文件建立当天就踩过）。
 */

const CATALOG_SOURCE = "src/lib/catalog-source.ts";
const CATALOG_BAR = "src/components/gateway/catalog-source-bar.tsx";
const WB_GUIDE = "src/components/gateway/integration-guide.tsx";
const TRAE_GUIDE = "src/components/gateway/trae-integration-guide.tsx";
const WB_LOCALE_ZH = "src/locales/domains/wbStats.zh.ts";
const TRAE_LOCALE_ZH = "src/locales/domains/traeGateway.zh.ts";
const SHARED_LOCALE_ZH = "src/locales/domains/shared.zh.ts";

/** 从域文件里取一个键的**字面量值**（用于断言「文案口径」，而不只是「键存在」）。 */
function localeValue(rel, key) {
  const code = fs.readFileSync(path.join(ROOT, rel), "utf8");
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = code.match(new RegExp(`"${escaped}"\\s*:\\s*"([^"]*)"`));
  if (!m) throw new Error(`找不到键 ${key}（${rel}）`);
  return m[1];
}

require("./scope-checks/p10-gateway.cjs")({
  check,
  readCode,
  loadTs,
  localeValue,
  path,
  ROOT,
  scope,
  stripComments,
  ts,
  fs,
  listSourceFiles,
  CATALOG_SOURCE,
  CATALOG_BAR,
  WB_GUIDE,
  TRAE_GUIDE,
  WB_LOCALE_ZH,
  TRAE_LOCALE_ZH,
  SHARED_LOCALE_ZH,
});
require("./scope-checks/p11-model-disable.cjs")({
  check,
  readCode,
  loadTs,
  localeValue,
  path,
  ROOT,
  scope,
  ts,
  fs,
  SHARED_LOCALE_ZH,
});

const COMMANDS_RS = "src-tauri/src/commands.rs";

/**
 * 从（已剥注释的）Rust 源码里取某个 `fn` 的**函数体**（大括号配对）。
 *
 * `commands.rs` 里同时存在读、写两类命令 —— 若拿整份文件去扫「有没有写操作」，
 * 立刻假红；而一条会假红的护栏迟早被绕过（比没有护栏更坏）。因此把扫描锚在
 * **具体命令体**上。返回 `null` 表示找不到该 fn —— 由调用方**报错**，
 * 而不是静默跳过（静默跳过会让护栏失效）。
 */
function rustFnBody(source, fnName) {
  const re = new RegExp(`(?:pub\\s+)?(?:async\\s+)?fn\\s+${fnName}\\s*(?:<[^>]*>)?\\s*\\(`);
  const m = re.exec(source);
  if (!m) return null;
  // 跳过形参表（小括号配对）。
  let depth = 0;
  let i = m.index + m[0].length - 1;
  for (; i < source.length; i += 1) {
    if (source[i] === "(") depth += 1;
    else if (source[i] === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const braceOpen = source.indexOf("{", i);
  if (braceOpen < 0) return null;
  depth = 0;
  for (let j = braceOpen; j < source.length; j += 1) {
    if (source[j] === "{") depth += 1;
    else if (source[j] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(braceOpen + 1, j);
    }
  }
  return null;
}

const APP_TSX = "src/App.tsx";

/** 取某个具名函数的函数体（用于逐字段核对字段归属）。 */
function fnBody(code, name) {
  const at = code.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`找不到函数 ${name}`);
  const body = enclosingBraces(code, code.indexOf("{", at));
  if (!body) throw new Error(`无法解析 ${name} 的函数体`);
  return body;
}

require("./scope-checks/p6-command-palette.cjs")({
  check,
  readCode,
  stripComments,
  loadTs,
  localeValue,
  path,
  ROOT,
  scope,
  ts,
  fs,
  STUBS,
  enclosingBraces,
  listSourceFiles,
  readApiSources,
  registry,
  WB_PAGE,
  TRAE_PAGE,
  APP_TSX,
  fnBody,
});
const BACKGROUND_RS = "crates/buddy-switch-core/src/modules/background.rs";
const TAURI_LIB_RS = "src-tauri/src/lib.rs";
const SERVER_MAIN_RS = "crates/buddy-switch-server/src/main.rs";

require("./scope-checks/p7-backup.cjs")({
  check,
  readCode,
  loadTs,
  localeValue,
  path,
  ROOT,
  scope,
  stripComments,
  ts,
  fs,
  listSourceFiles,
  BACKGROUND_RS,
  TAURI_LIB_RS,
  SERVER_MAIN_RS,
});
/// 从 `programs.rs` 的 `PROGRAMS` 表里解析**有序 id 列表**。
///
/// ★ 安全审计「流程 20」：此前这里（以及 B5）把 id 写死成 3 项，而表里实际有 5 项
/// （`vscode_codebuddy_plugin` / `jetbrains_codebuddy_plugin` 从来没被校验过）——
/// 标题还写着「表 3 项」。写死清单的门禁会**自己过期而没人发现**，所以改成从表里解析。
function programSlotIds(rustSource) {
  const start = rustSource.indexOf("PROGRAMS");
  if (start < 0) throw new Error("programs.rs 里找不到 `PROGRAMS`");
  const end = rustSource.indexOf("];", start);
  if (end < 0) throw new Error("`PROGRAMS` 表没有闭合的 `];`");
  const block = rustSource.slice(start, end);
  const ids = [...block.matchAll(/id:\s*"([a-z0-9_]+)"/g)].map((m) => m[1]);
  if (ids.length === 0) throw new Error("`PROGRAMS` 表里解析不到任何 `id:`");
  return ids;
}

require("./scope-checks/p5-command-surface.cjs")({
  check,
  readCode,
  stripComments,
  rustFnBody,
  path,
  ROOT,
  scope,
  ts,
  fs,
  WB_PAGE,
  TRAE_PAGE,
  COMMANDS_RS,
  TAURI_LIB_RS,
  SERVER_MAIN_RS,
  BACKGROUND_RS,
  programSlotIds,
});

require("./scope-checks/p8-sessions.cjs")({
  check,
  readCode,
  loadTs,
  localeValue,
  path,
  ROOT,
  scope,
  ts,
  fs,
  registry,
  WB_PAGE,
  TRAE_PAGE,
  APP_TSX,
});

require("./scope-checks/p3-usage-views.cjs")({
  check,
  stripComments,
  readCode,
  readApiSources,
  listSourceFiles,
  loadTs,
  localeValue,
  rustFnBody,
  programSlotIds,
  presetWin,
  path,
  ROOT,
  scope,
  ts,
  fs,
  WB_LOCALE_ZH,
  registry,
  stubComponent,
  loadUsageComponent,
});
require("./scope-checks/update-install.cjs")({
  check,
  readCode,
  stripComments,
  path,
  ROOT,
  ts,
  fs,
});

require("./scope-checks/app-settings.cjs")({
  check,
  readCode,
  WB_PAGE,
  TRAE_PAGE,
  path,
  ROOT,
  scope,
  ts,
  fs,
});

require("./scope-checks/refresh-contracts.cjs")({
  check,
  readCode,
  stripComments,
  WB_PAGE,
  TRAE_PAGE,
  path,
  ROOT,
  scope,
  ts,
  fs,
});

console.log(`\n${passed} passed / ${failures.length} failed\n`);
if (failures.length) {
  for (const f of failures) console.error(" - " + f);
  process.exit(1);
}
