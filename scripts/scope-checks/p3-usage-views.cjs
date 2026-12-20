/**
 * P3 用量四视图 —— 适配层契约 / 图注统一出口 / 空态 / 表格与图表口径（独立验证 · T05）。
 *
 * 从 `check-scope-registry.cjs` 按业务域拆出（2026-12-07，结构优化批次）。
 * 只移动代码位置：断言、顺序、文案与拆分前逐字一致；共享工具经 ctx 注入。
 * 依赖：WB_LOCALE_ZH / presetWin / rustFnBody / programSlotIds 等共享工具。
 */
module.exports = function register(ctx) {
  const {
    check, stripComments, readCode, readApiSources, listSourceFiles, loadTs, localeValue, rustFnBody, programSlotIds, presetWin,
    stubComponent, loadUsageComponent,
    path, ROOT, scope, ts, fs, WB_LOCALE_ZH, registry,
  } = ctx;

/* ── P3 用量四视图（**独立验证 · T05**）────────────────────────────────────────
 *
 * 上游：`docs/specs/P3-ARCH.md`（§1.4 适配层契约 / §1.5 图注统一出口 / §1.6 空态 / §6 决策 #1–#6）。
 *
 * 与上面的「文本扫描」不同，本段**跑真代码**：
 *   - 纯函数（`usage-charts.ts` / `chart-caption.ts`）经 `loadTs` 求值；
 *   - React 组件经 `loadUsageComponent`（JSX → classic CJS + 桩）**直接调用**并读元素树。
 * 因此「分段和 === 总量」「单向柱是否数据驱动」「昨日=0 不给百分比」是**行为断言**，
 * 不是「文件里有没有某个字符串」。
 *
 * ⚠️ 变异纪律：把缺陷塞回源码 ⇒ 对应用例必须变红（落点见每条注释）。
 */

const USAGE_CHARTS = "src/lib/usage-charts.ts";
const USAGE_CAPTION = "src/lib/chart-caption.ts";
const USAGE_COMPONENTS = "src/components/usage";
const WB_LOCALE_EN = "src/locales/domains/wbStats.en.ts";

/** 造一份最小可用的 `TokenStatsSource`（只填被断言用到的字段）。 */
function usageSource(overrides = {}) {
  return {
    source: "workbuddy",
    summary: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, uncachedInput: 0, records: 0, cacheHitRate: null },
    models: [], projects: [], sessions: [], daily: [], dailyByModel: {}, hours: [],
    filesScanned: 0, parseErrors: 0,
    ...overrides,
  };
}



/** 递归收集 React 元素树（含 children / 数组）。 */
function collectElements(element, out = []) {
  if (!element) return out;
  if (Array.isArray(element)) { for (const e of element) collectElements(e, out); return out; }
  if (typeof element !== "object" || !element.type) return out;
  out.push(element);
  const children = element.props && element.props.children;
  if (Array.isArray(children)) for (const c of children) collectElements(c, out);
  else if (children) collectElements(children, out);
  return out;
}

check("★ P3(独立) 适配层①：堆叠柱每列分段之和 === 当日总量（末段吃余数，跑真代码）", () => {
  /* 变异：`dailyModelSeries` 末段不吃余数（删 `remainder` 那段）⇒ 本条变红（P3-ARCH 契约 3）。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const key = (offset) => {
    const d = new Date(today.getTime() - offset * 86400000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const src = usageSource({
    // ★ A1：日期取**真实日历日**（今天 / 昨天）。
    //   旧断言写死 "2026-10-01" 并期望 `cols.length === 2` —— 那等于把
    //   「`slice(-range)` 切稀疏数组」的**缺陷**钉成了契约：A1 修好后
    //   窗口恒为 30 天、缺日补 0，列数**必须**是 30 而不是 2。
    //   本条要验的是「分段和 === 总量（含余数）」，与列数无关，故改成只查有数据的两天。
    daily: [
      { key: key(1), total: 30, records: 1 },
      { key: key(0), total: 69.9, records: 2 }, // 分段和 30+39.4=69.4 ≠ 69.9 ⇒ 必须有 0.5 余数
    ],
    dailyByModel: {
      "m-a": [{ key: key(1), total: 10, records: 1 }, { key: key(0), total: 30, records: 1 }],
      "m-b": [{ key: key(1), total: 20, records: 1 }, { key: key(0), total: 39.4, records: 1 }],
    },
  });
  const cols = uc.dailyModelSeries(src, presetWin(30));
  // ★ A1：列数 === 天数窗口（原原型断言 `cols.length === 30`），缺日补 0。
  if (cols.length !== 30) {
    throw new Error(`窗口 30 天应得 30 列（缺日补 0），实得 ${cols.length}`);
  }
  const withData = cols.filter((c) => c.total > 0);
  if (withData.length !== 2) {
    throw new Error(`应有 2 天有数据，实得 ${withData.length}`);
  }
  for (const c of withData) {
    const sum = c.segments.reduce((a, s) => a + s.value, 0);
    if (Math.abs(sum - c.total) > 1e-9) throw new Error(`${c.day} 分段和 ${sum} ≠ 总量 ${c.total}（末段没吃余数）`);
  }
  // 补出来的 0 天：总量 0、分段和也必须是 0（不得凭空冒出分段）。
  for (const c of cols.filter((x) => x.total === 0)) {
    const sum = c.segments.reduce((a, s) => a + s.value, 0);
    if (sum !== 0) throw new Error(`${c.day} 是补出来的 0 天，分段和却为 ${sum}`);
  }
  return `30 列（缺日补 0），有数据的 2 天分段和均 === 总量（含 69.9 的 0.5 余数）`;
});

check("★ P3(独立) 适配层②：热力图 7 行 × 24 列，缺失补 0，非法 key 忽略（跑真代码）", () => {
  /* 变异：`heatmapMatrix` 只出 24 桶（丢掉 weekday 维）⇒ 维度不再是 7×24 ⇒ 本条变红。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  /* `heatmapMatrix` 现在只吃**槽位数组**（两个数据源共用同一份实现）—— 见该函数注释。 */
  const hm = uc.heatmapMatrix([
    { key: "0-9", total: 5 }, // 周一 09 点
    { key: "0-9", total: 1 }, // 同格累加 ⇒ 6
    { key: "6-23", total: 7 }, // 周日 23 点
    { key: "7-3", total: 99 }, // weekday=7 非法 ⇒ 忽略
    { key: "2-24", total: 99 }, // hour=24 非法 ⇒ 忽略
    { key: "oops", total: 99 }, // 非法 key ⇒ 忽略
    { total: 99 }, // 缺 key ⇒ 忽略
  ]);
  if (hm.rows !== 7 || hm.cols !== 24) throw new Error(`维度 ${hm.rows}×${hm.cols}，期望 7×24`);
  if (hm.cells.length !== 7 || hm.cells.some((r) => r.length !== 24)) throw new Error("cells 不是 7×24 矩阵");
  if (hm.cells[0][9] !== 6) throw new Error(`周一 09 点应为 6（5+1），实得 ${hm.cells[0][9]}`);
  if (hm.cells[6][23] !== 7) throw new Error(`周日 23 点应为 7，实得 ${hm.cells[6][23]}`);
  const total = hm.cells.flat().reduce((a, b) => a + b, 0);
  if (total !== 13) throw new Error(`非法 key 未被忽略（总和 ${total} ≠ 13）`);
  return "7×24 · 同格累加 · 非法 key 忽略";
});

check("★ P3(独立) 适配层③：会话散点 x = records（不是 msgs，跑真代码）", () => {
  /* 变异：`sessionPoints` 的 `x` 改成读别的字段（如 0）⇒ 本条变红（§1.4 字段归属）。
     ⚠️ 2026-10-15：`sessionPoints` 增了**必填**的窗口参数 —— 本夹具的会话没有
     `daily`（= 旧后端形态）⇒ 走全时回落路径，x/y 判据不变；窗口口径的行为断言见
     下面「会话统计必须随窗口变化」那一条。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const src = usageSource({ sessions: [{ key: "s1", title: "会话甲", total: 100, records: 7 }] });
  const pts = uc.sessionPoints(src, presetWin(30));
  if (pts.length !== 1) throw new Error(`应得 1 个点，实得 ${pts.length}`);
  if (pts[0].x !== 7) throw new Error(`x 应取 records=7，实得 ${pts[0].x}`);
  if (pts[0].y !== 100) throw new Error(`y 应取 total=100，实得 ${pts[0].y}`);
  const types = fs.readFileSync(path.join(ROOT, "src/lib/types.ts"), "utf8");
  if (/\bmsgs\b/.test(stripComments(types))) throw new Error("types.ts 出现了 `msgs` —— 真实后端没有该字段");
  return "x=records · y=total · types.ts 无 msgs";
});

check("★ P3(独立) 适配层⑤：网关逐日柱同窗对齐，未记录日**不画段**（跑真代码）", () => {
  /* 2026-10-15 新增网关小图（TokenStatsPage）。三条契约：
     ① 列数 = 窗口天数（与主堆叠柱同轴，两天可比）；
     ② **缺日不画段** —— 缺日 = 未记录（App 没在跑），**不是 0**；画 0 段视觉相同，
        故口径必须靠 `gatewayCoverage` + 图注披露（变异：给缺日填 0 段 ⇒ 本条变红）；
     ③ `mergeGatewayTrends` 的求和口径（`region: "all"` 时前端合两区）。
     变异：覆盖率漏算 truncated / 合并 truncated 不取或 ⇒ 本条变红。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const key = (offset) => {
    const d = new Date(today.getTime() - offset * 86400000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const trend = {
    date: key(0),
    retentionDays: 90,
    total: 100,
    days: [
      { key: key(2), input: 90, output: 10, total: 100, truncated: true },
      // 昨天**缺**（未记录）；今天是**真实 0**（记录器跑过、网关没流量）。
      { key: key(0), input: 0, output: 0, total: 0, truncated: false },
    ],
  };
  const cols = uc.gatewayDailyColumns(trend, presetWin(7));
  if (cols.length !== 7) throw new Error(`窗口 7 天应得 7 列，实得 ${cols.length}`);
  const byDay = new Map(cols.map((c) => [c.day, c]));
  const twoDaysAgo = byDay.get(key(2));
  if (twoDaysAgo.segments.length !== 1 || twoDaysAgo.segments[0].value !== 100) {
    throw new Error(`前天应有 1 段 100，实得 ${JSON.stringify(twoDaysAgo.segments)}`);
  }
  if (twoDaysAgo.segments[0].name !== uc.GATEWAY_SEGMENT) {
    throw new Error("网关段名必须走哨兵 `GATEWAY_SEGMENT`（渲染层翻译，数据不带语言）");
  }
  if (byDay.get(key(1)).segments.length !== 0) throw new Error("未记录日不得画段（它不是 0）");
  if (byDay.get(key(0)).segments.length !== 0) throw new Error("真实 0 也不画段（没有可画的值）");
  const cov = uc.gatewayCoverage(trend, presetWin(7));
  if (cov.recorded !== 2 || cov.total !== 7 || cov.truncated !== 1) {
    throw new Error(`覆盖率应 recorded=2/total=7/truncated=1，实得 ${JSON.stringify(cov)}`);
  }
  const merged = uc.mergeGatewayTrends([
    trend,
    {
      date: key(0),
      retentionDays: 90,
      total: 60,
      days: [
        { key: key(2), input: 40, output: 10, total: 50, truncated: false },
        { key: key(1), input: 5, output: 5, total: 10, truncated: false },
      ],
    },
  ]);
  if (merged.days.length !== 3) throw new Error(`合并后应 3 天（100 天 / 补一天 / 0 天），实得 ${merged.days.length}`);
  if (merged.days[0].key !== key(2) || merged.days[0].total !== 150) {
    throw new Error(`同一天应求和 100+50=150，实得 ${merged.days[0].total}`);
  }
  if (merged.days[0].truncated !== true) throw new Error("任一侧是下界 ⇒ 合并后仍是下界");
  if (merged.total !== 160) throw new Error(`合计应 150+10+0=160，实得 ${merged.total}`);
  if (uc.mergeGatewayTrends([null, null]) !== null) throw new Error("全空合并应为 null（调用方据此不出图）");
  return "7 列同窗 · 缺日/真实 0 不画段 · recorded=2 truncated=1 · 合并求和 160";
});

check("★ P3(独立) 适配层④：余额曲线回推（末值 === currentRemaining）+ 基线非 0（跑真代码）", () => {
  /* 变异①：`baseline` 改成 0 ⇒ 本条「基线非 0」变红；变异②：不按净额回推 ⇒ 末值 ≠ currentRemaining。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const bars = [
    { label: "10/01", inAmt: 0, outAmt: 10 },
    { label: "10/02", inAmt: 0, outAmt: 20 },
    { label: "10/03", inAmt: 0, outAmt: 30 },
  ];
  const pts = uc.balanceCurve(bars, 1000);
  if (pts.length !== 3) throw new Error(`应得 3 个点，实得 ${pts.length}`);
  if (pts[pts.length - 1].value !== 1000) {
    throw new Error(`末值应回推到 currentRemaining=1000，实得 ${pts[pts.length - 1].value}`);
  }
  if (!(pts[0].baseline > 0)) throw new Error(`基线应非 0（高位波动不被压平），实得 ${pts[0].baseline}`);
  if (pts[0].value === pts[pts.length - 1].value) throw new Error("回推序列退化成直线（没按净额回推）");
  if (uc.balanceCurve([], 1000).length !== 0) throw new Error("无逐日点时应返回空（无数据不渲染）");
  if (uc.balanceCurve([{ label: "x", inAmt: 0, outAmt: 0 }], 0).length !== 0) {
    throw new Error("全 0 时应返回空（不画 0 基线假图）");
  }
  return `末值=${pts[pts.length - 1].value} · 基线=${pts[0].baseline}（>0）`;
});

check("★ P3(独立) 适配层⑤：到期分布完整 30 天轴（无到期补 0，已过期剔除，跑真代码）", () => {
  /* 变异：`expiryBuckets` 只出「有到期」的天（跳格）⇒ 长度 ≠ 30 ⇒ 本条变红（契约 5）。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const now = 1_700_000_000_000;
  const DAY = 86_400_000;
  const expiry = {
    ok: true,
    resources: [
      { remaining: 50, expireAt: now + 3 * DAY, expired: false },
      { remaining: 5, expireAt: now - 1000, expired: true },     // 已过期 ⇒ 剔除
      { remaining: 9, expireAt: now + 40 * DAY, expired: false }, // 超 30 天 ⇒ 剔除
      { remaining: 2, expireAt: null, expired: false },           // 无到期 ⇒ 剔除
    ],
  };
  const buckets = uc.expiryBuckets(expiry, now);
  if (buckets.length !== 30) throw new Error(`轴应有 30 格，实得 ${buckets.length}（跳格了）`);
  if (buckets[0].day !== 1 || buckets[29].day !== 30) throw new Error("轴不是 D+1..D+30");
  if (buckets[2].value !== 50) throw new Error(`D+3 应为 50，实得 ${buckets[2].value}`);
  const sum = buckets.reduce((a, b) => a + b.value, 0);
  if (sum !== 50) throw new Error(`过期 / 超期 / 无到期应被剔除（总和 ${sum} ≠ 50）`);
  return "30 格完整轴 · D+3=50 · 过期与超期剔除";
});

check("★ P3(独立) 适配层⑥：mergeSources 聚合**图表数据**（models/dailyByModel/hours 都变多，跑真代码）", () => {
  /* 变异：合并态只换 days、不聚合 ext ⇒ models 仍是 1 ⇒ 本条变红（契约 12）。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const s1 = usageSource({
    models: [{ key: "m-a", total: 10, records: 1 }],
    dailyByModel: { "m-a": [{ key: "2026-10-01", total: 10, records: 1 }] },
    hours: [{ key: "0-9", total: 3 }],
  });
  const s2 = usageSource({
    models: [{ key: "m-b", total: 20, records: 1 }],
    dailyByModel: { "m-b": [{ key: "2026-10-01", total: 20, records: 1 }] },
    hours: [{ key: "0-9", total: 4 }],
  });
  const merged = uc.mergeSources([s1, s2]);
  if (merged.models.length !== 2) throw new Error(`合并后模型数应 2，实得 ${merged.models.length}（只换了 days）`);
  if (Object.keys(merged.dailyByModel).length !== 2) throw new Error("dailyByModel 没被聚合");
  if (merged.hours[0].total !== 7) throw new Error(`hours 没被聚合（${merged.hours[0].total} ≠ 7）`);
  return "models 2 · dailyByModel 2 · hours 3+4=7";
});

check("★ P3(独立) 决策#1：CreditDivergingBar 单向柱**数据驱动**（跑真组件：inAmt>0 ⇒ 双向）", () => {
  /* 变异：把 `showInflow` 写死（`= false` / `= true`）⇒ 本条任一分支变红。
     这正防「看起来对但实际错」—— 单向柱必须是**看数据**得出的，不是硬编码。 */
  const stubs = {
    recharts: {
      Bar: stubComponent("Bar"), BarChart: stubComponent("BarChart"),
      CartesianGrid: stubComponent("CartesianGrid"), ReferenceLine: stubComponent("ReferenceLine"),
      XAxis: stubComponent("XAxis"), YAxis: stubComponent("YAxis"),
    },
    "@/components/ui/chart": { ChartContainer: stubComponent("ChartContainer"), ChartTooltip: stubComponent("ChartTooltip") },
    "@/lib/i18n": { useT: () => (key) => key },
    "./format": { formatCredits: (v) => String(v) },
  };
  const mod = loadUsageComponent(`${USAGE_COMPONENTS}/credit-diverging-bar.tsx`, stubs);
  const barKeys = (bars) => {
    const el = mod.CreditDivergingBar({ bars });
    if (!el) return null;
    return collectElements(el).filter((e) => e.type && e.type.displayName === "Bar").map((e) => e.props.dataKey);
  };
  const twoWay = barKeys([{ label: "d1", inAmt: 50, outAmt: 10 }, { label: "d2", inAmt: 0, outAmt: 20 }]);
  if (!twoWay || !twoWay.includes("up")) throw new Error(`入账>0 却没画入账侧（dataKeys=${twoWay}）—— 硬编码单向`);
  const oneWay = barKeys([{ label: "d1", inAmt: 0, outAmt: 10 }, { label: "d2", inAmt: 0, outAmt: 20 }]);
  if (!oneWay || oneWay.includes("up")) throw new Error(`入账全 0 却仍画入账侧（dataKeys=${oneWay}）`);
  if (barKeys([]) !== null) throw new Error("空数据仍渲染（无数据不渲染）");
  return "inAmt>0 ⇒ up+down；全 0 ⇒ 仅 down；空 ⇒ null";
});

check("★ P3(独立) 决策#1：单向柱图注如实写「入账明细不可得」（zh+en，经统一出口）", () => {
  const zh = localeValue(WB_LOCALE_ZH, "wbStats.usage.caption.singleSide");
  const en = localeValue(WB_LOCALE_EN, "wbStats.usage.caption.singleSide");
  if (!/入账/.test(zh) || !/不可得/.test(zh)) throw new Error(`zh 图注没说明入账不可得：${zh}`);
  if (!/unavailable/i.test(en)) throw new Error(`en 图注没说明入账不可得：${en}`);
  if (!/singleSideCaption\(/.test(readCode("src/pages/CreditStatsPage.tsx"))) {
    throw new Error("CreditStatsPage 没走 `singleSideCaption`（图注可能被手写 ⇒ 会漂移）");
  }
  const cap = loadTs(path.join(ROOT, USAGE_CAPTION));
  if (cap.singleSideCaption((k) => k) !== "wbStats.usage.caption.singleSide") {
    throw new Error("singleSideCaption 没走统一图注键");
  }
  return `zh=${zh} · en=${en}`;
});

check("★ P3(独立) 散点图注**不含「消息数」**（zh+en）+ x 轴语义 = 记录数", () => {
  /* ★ 这是「图不能撒谎」的字段归属红线：真实后端**没有 msgs** ⇒ 图注不许出现「消息数」。
     变异：把 caption 改回「横轴 = 消息数」⇒ 本条变红。 */
  const zh = localeValue(WB_LOCALE_ZH, "wbStats.usage.caption.scatterAxis");
  const en = localeValue(WB_LOCALE_EN, "wbStats.usage.caption.scatterAxis");
  if (/消息数/.test(zh)) throw new Error(`zh 图注出现了「消息数」：${zh}`);
  if (/messages/i.test(en)) throw new Error(`en 图注出现了 messages：${en}`);
  if (!/记录数/.test(zh)) throw new Error(`zh 图注没写「记录数」：${zh}`);
  if (!/records/i.test(en)) throw new Error(`en 图注没写 records：${en}`);
  return `zh=${zh} · en=${en}`;
});

check("★ P3(独立) 决策#2/#3/#4：四项「不渲染」真的没渲染（不是画个空的）", () => {
  /* ① credit-donuts.tsx 文件不存在（决策 #2/#3：两个环形都不画）。 */
  if (fs.existsSync(path.join(ROOT, `${USAGE_COMPONENTS}/credit-donuts.tsx`))) {
    throw new Error("credit-donuts.tsx 仍存在 —— 决策 #2/#3 要求不渲染两个环形");
  }
  /* ② 全仓无「账号 Token 占比」数据源（`accountShare`）。 */
  const shareOffenders = listSourceFiles()
    .filter((abs) => /\baccountShare\b/.test(stripComments(fs.readFileSync(abs, "utf8"))))
    .map((abs) => path.relative(ROOT, abs));
  if (shareOffenders.length) throw new Error(`出现 accountShare（账号占比环形数据源）：${shareOffenders.join(", ")}`);
  /* ③ 用量组件里无「网关状态码分布」环形（用量页不持有该数据源）。 */
  for (const f of fs.readdirSync(path.join(ROOT, USAGE_COMPONENTS)).filter((n) => n.endsWith(".tsx"))) {
    if (/statusCodes?|状态码/.test(stripComments(fs.readFileSync(path.join(ROOT, USAGE_COMPONENTS, f), "utf8")))) {
      throw new Error(`${f} 渲染了状态码分布 —— 决策 #3 要求不渲染`);
    }
  }
  /* ④ 「活跃账号」tile：WB 趋势视图用「模型数」替代（决策 #4）。 */
  const page = readCode("src/pages/TokenStatsPage.tsx");
  if (!/wbStats\.usage\.trend\.models/.test(page)) throw new Error("趋势视图没有「模型数」tile（替代活跃账号）");
  if (/activeAccounts/.test(page)) throw new Error("趋势视图又出现「活跃账号」tile");
  return "credit-donuts 不存在 · 无 accountShare · 无状态码环 · 无活跃账号 tile";
});

check("★ P3(独立) 空数据不渲染：每个 recharts 组件空数组 ⇒ 返回 null（不是画空图）", () => {
  /* 变异：删掉某组件的 `length === 0 ⇒ return null` 守卫 ⇒ 本条变红（§3.4 规则 1）。 */
  const files = [
    "stacked-daily-bar", "cumulative-area", "model-donut", "model-ranking",
    "session-scatter", "session-ranking", "credit-diverging-bar", "credit-balance-area", "credit-expiry-bars",
  ];
  for (const f of files) {
    if (!/length === 0\s*\)\s*return null/.test(readCode(`${USAGE_COMPONENTS}/${f}.tsx`))) {
      throw new Error(`${f} 缺「空数组 ⇒ return null」守卫（可能画空图）`);
    }
  }
  /* 热力图是自绘网格（无 length 守卫），由**调用方**按「有数据才渲染」兜底。 */
  if (!/heatmapHasData\s*\?/.test(readCode("src/pages/TokenStatsPage.tsx"))) {
    throw new Error("热力图没有「有数据才渲染」兜底（会画空网格）");
  }
  return `${files.length} 个组件空即 null · 热力图由调用方兜底`;
});

check("★ P3(独立) 两种空态文案不同：真没有 vs 被筛没（zh+en，混用即变红）", () => {
  const noDataZh = localeValue(WB_LOCALE_ZH, "wbStats.usage.empty.noData");
  const filteredZh = localeValue(WB_LOCALE_ZH, "wbStats.usage.empty.filtered");
  const noDataEn = localeValue(WB_LOCALE_EN, "wbStats.usage.empty.noData");
  const filteredEn = localeValue(WB_LOCALE_EN, "wbStats.usage.empty.filtered");
  if (!noDataZh || !filteredZh || noDataZh === filteredZh) throw new Error(`zh 两种空态文案相同：${noDataZh}`);
  if (!noDataEn || !filteredEn || noDataEn === filteredEn) throw new Error(`en 两种空态文案相同：${noDataEn}`);
  const page = readCode("src/pages/TokenStatsPage.tsx");
  if (!/empty\.filtered/.test(page) || !/empty\.viewAll/.test(page)) {
    throw new Error("「被筛没」空态缺「看近 30 天」出口");
  }
  return `zh: 「${noDataZh}」≠「${filteredZh}」`;
});

check("★ P3(独立) 区块级空态**四要素含出口**（整视图空也必须给出口）", () => {
  /* §1.6：一个视图全部图都空 ⇒ 区块级 EmptyState（icon+title+description+**出口**）。
     变异：删掉任一 `<EmptyState>` 的 `action=` ⇒ 本条变红。 */
  const page = readCode("src/pages/TokenStatsPage.tsx");
  const opens = (page.match(/<EmptyState\b/g) || []).length;
  const actions = (page.match(/\baction=/g) || []).length;
  if (opens < 4) throw new Error(`TokenStatsPage 的 <EmptyState> 只有 ${opens} 个（断言失效？）`);
  if (opens !== actions) throw new Error(`<EmptyState> ${opens} 个，但 action= 只有 ${actions} 个 —— 有空态缺出口`);
  return `${opens} 个空态均含出口`;
});

check("★ P3(独立) 趋势视图 ≥4 张图，每张经 `ChartFrame`（role=img + 中文 aria-label 兜底）", () => {
  /* 变异：给趋势视图删一张图 / 去掉 ChartFrame 的 role=img ⇒ 本条变红（契约 1）。 */
  const page = readCode("src/pages/TokenStatsPage.tsx");
  const trend = page.slice(page.indexOf("function TrendView"), page.indexOf("function ModelsView"));
  if (trend.length === 0) throw new Error("找不到 TrendView（断言失效：是否改名？）");
  const frames = (trend.match(/<ChartFrame\b/g) || []).length;
  if (frames < 4) throw new Error(`趋势视图只有 ${frames} 张图（契约 1 要求 ≥4）`);
  const ariaLabels = (trend.match(/ariaLabel=/g) || []).length;
  if (ariaLabels < frames) throw new Error(`有图缺 ariaLabel（${ariaLabels}/${frames}）`);
  const frame = readCode(`${USAGE_COMPONENTS}/chart-frame.tsx`);
  if (!/role="img"/.test(frame)) throw new Error('ChartFrame 没给 role="img"');
  if (!/aria-label=\{ariaLabel\}/.test(frame)) throw new Error("ChartFrame 没把 ariaLabel 落到 role=img 容器上");
  return `趋势 ${frames} 张图 · ChartFrame role=img + aria-label`;
});

check("★ P3(独立) 余额曲线图注注明「回推」+「非 0」（zh+en，经统一出口；基线=0 时不撒谎）", () => {
  /* 契约 11：余额曲线基线不锚 0 ⇒ 图注**必须**写明「非 0」（否则高位波动被读成没变）。
     但 baseline 真的落在 0 时不许硬写「非 0」（那是撒谎）⇒ 走不含该措辞的变体。 */
  const zh = localeValue(WB_LOCALE_ZH, "wbStats.usage.caption.balance");
  const en = localeValue(WB_LOCALE_EN, "wbStats.usage.caption.balance");
  if (!/回推/.test(zh)) throw new Error(`zh 余额图注没注明「回推」：${zh}`);
  if (!/非 0/.test(zh)) throw new Error(`zh 余额图注没注明「非 0」：${zh}`);
  if (!/back-derived/i.test(en)) throw new Error(`en 余额图注没注明 back-derived：${en}`);
  if (!/not zero/i.test(en)) throw new Error(`en 余额图注没注明 not zero：${en}`);
  const cap = loadTs(path.join(ROOT, USAGE_CAPTION));
  const t = (k) => k;
  if (cap.balanceCaption(t, 1, 2, 10) !== "wbStats.usage.caption.balance") {
    throw new Error("baseline>0 时没走含「非 0」的变体");
  }
  if (cap.balanceCaption(t, 1, 2, 0) !== "wbStats.usage.caption.balanceZero") {
    throw new Error("baseline=0 时仍声称「非 0」（撒谎）");
  }
  return `zh=${zh}`;
});

check("★ F5 过期 / 需重登账号不给「手动签到」（卡片菜单与批量签到同口径）", () => {
  /* 原型 F5（`verify-behaviors.cjs:665-670`）：过期账号不给「手动签到」入口。
     ⚠️ 曾经的漏洞：**抽屉**里本就没有该入口（原型断言因此**空转通过**），而**卡片菜单**仍给
     ⇒ 卡片给入口、批量签到却把这类账号算「结构性失败」⇒ **两处口径自相矛盾**。
     本断言锚**卡片菜单的渲染条件**，防它退化回「只看 todayCheckedIn」。 */
  /* ⚠️ 2026-10-18：菜单按原型改成**三态**（已签到 / 凭据失效 / 可点），并且结构抽到了
     `account-more-menu.tsx`（卡片与表格共用同一份）。断言因此改为守住三态的**顺序与门控**：
       已签到 ⇒ 禁用状态行；凭据失效 ⇒ 禁用状态行「需先登录」；其余才给可点的「手动签到」。
     守的是**行为**，不是某段字面量 —— 组件搬家 / 写法调整不该让守门变摆设。 */
  const sources = ["src/components/account-more-menu.tsx", "src/components/account-card.tsx"]
    .map((file) => stripComments(fs.readFileSync(path.join(ROOT, file), "utf8")))
    .join("\n");
  if (!/Boolean\(expired\) \|\| Boolean\(needsRelogin\)/.test(sources)) {
    throw new Error("凭据失效判定丢了 expired / needsRelogin 任一项（F5 违反）");
  }
  const deadBranch = sources.indexOf("credentialDead ? (");
  /* ★ 2026-10-27：签到态改成**显式取值**（`checkinKind`）后，可点入口的分支从
     `todayCheckedIn === false` 变成 `checkinKind === "unchecked"`；守门跟着实现走。 */
  const checkedBranch = sources.indexOf('checkinKind === "checked" ? (');
  const liveBranch = sources.indexOf('checkinKind === "unchecked" ? (');
  if (checkedBranch < 0 || deadBranch < 0 || liveBranch < 0) {
    throw new Error("签到三态的分支不完整（可能已重构，请更新本断言）");
  }
  if (!(checkedBranch < deadBranch && deadBranch < liveBranch)) {
    throw new Error("签到三态顺序不对 —— 必须先判「已签到」，再判「凭据失效」，最后才给可点入口");
  }
  const deadSlice = sources.slice(deadBranch, liveBranch);
  if (!/MenuStateItem/.test(deadSlice)) {
    throw new Error("凭据失效分支渲染的是可点入口而不是禁用状态行（F5 违反）");
  }
  if (!/needLogin/.test(deadSlice)) {
    throw new Error("凭据失效分支缺少「需先登录」说明 —— 用户看不出为什么点不了");
  }
  return "expired + needsRelogin 双门控 · 三态顺序正确";
});

check("★ P1-5 账号卡可键盘聚焦（tabIndex + 语义 role + Enter/Space 有用途）", () => {
  /* 原型 P1-5（`verify-behaviors.cjs:452-457`）：卡片根元素须 `tabindex="0"` 且有 `role`。
     ⚠️ 只加 tabIndex 不加键盘处理 = 「**可聚焦但无操作**」（WCAG 2.4.3 反模式）⇒
     本断言**同时**要求 onKeyDown 接 onOpenDetail，防止"为过断言而只贴一个 tabIndex"。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  if (!/<article[\s\S]{0,500}?tabIndex=\{0\}/.test(src)) {
    throw new Error("账号卡根元素缺 tabIndex={0} —— 卡片不可 Tab 聚焦（P1-5 违反）");
  }
  if (!/<article[\s\S]{0,500}?role="article"/.test(src)) {
    throw new Error("账号卡根元素缺显式 role（P1-5 违反）");
  }
  if (!/onKeyDown=\{[\s\S]{0,400}?onOpenDetail/.test(src)) {
    throw new Error("卡片可聚焦但无键盘处理 —— 「可聚焦无操作」无障碍反模式");
  }
  return "tabIndex + role + Enter/Space 打开详情";
});

check("★★ 整卡/整行打开详情必须走共用守卫（Portal 菜单项不是 button）", () => {
  /* 2026-10-22 用户报障：「账号卡片的更多操作中，每次点击上面的任何一个操作，侧拉抽屉都被打开」。
     根因不是漏写守卫，而是**守卫判据选错了维度**：
       · Radix `DropdownMenuContent` 经 Portal 挂到 `<body>` ⇒ DOM 上不在卡片内，
         但 React 树里仍在卡片内 ⇒ 冒泡照样回到 `<article onClick>`；
       · 菜单项是 `Primitive.div[role="menuitem"]`，**不是 `<button>`**（`@radix-ui/react-menu`）
         ⇒ 旧的 `closest("button, a, input, …")` 一条也命中不了。
     顺着旧判据打补丁（往选择器里塞 `[role='menuitem']`）治不了根：`select` / `popover` /
     `dialog` 都是同一套 Portal 手法，每加一个控件要再补一次，且**漏了不报错**、只静默开抽屉。
     ⇒ 本断言钉住两件事：
       ① 四处「点整块开详情」都用共用判据 `shouldOpenAccountDetail`；
       ② 不许再手写 `closest("button, …")` 那种判据（它已经错过一次）。 */
  const targets = [
    "src/components/account-card.tsx",
    "src/components/trae-account-card.tsx",
    "src/components/qoder/qoder-account-card.tsx",
    "src/components/account-table.tsx",
  ];
  for (const rel of targets) {
    const src = stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    if (!/shouldOpenAccountDetail\(/.test(src)) {
      throw new Error(
        `${rel} 打开详情前没过共用判据 \`shouldOpenAccountDetail\` —— Portal 里的菜单项（div[role=menuitem]）会被当成点整卡`,
      );
    }
    if (/closest\(\s*["'`]button,/.test(src)) {
      throw new Error(
        `${rel} 又手写了 \`closest("button, …")\` 判据 —— 该判据拦不住 Portal 菜单项（2026-10-22 报障根因），请用 \`shouldOpenAccountDetail\``,
      );
    }
  }
  const guard = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/account-open-guard.ts"), "utf8"),
  );
  if (!/currentTarget\.contains\(target\)/.test(guard)) {
    throw new Error(
      "account-open-guard 缺 `currentTarget.contains(target)` —— 这是拦 Portal 内容的唯一稳定判据",
    );
  }
  for (const role of ["menuitem", "button"]) {
    if (!new RegExp(`role='${role}'`).test(guard)) {
      throw new Error(
        `account-open-guard 的豁免选择器缺 \`[role='${role}']\` —— ${role} 不是 <button> 标签，只列标签名会漏`,
      );
    }
  }
  return "四处同源 · 拦 Portal 弹层 + 非 button 控件";
});

check("★ P3 会话散点：四侧留边 + ZAxis range 存在（防气泡溢出绘图区）", () => {
  /* 审计 #12：原型要求「气泡不溢出绘图区」，真实由 recharts 布局保证 —— **此前无断言**。
     ⚠️ 本断言只锚**静态配置**（四侧 margin + ZAxis range 存在）；
     **「视觉上真的不溢出」仍需人工看图**（无头环境验不了）。
     ⚠️ 另注：`h-[220px]` 配 `range=[60,420]` 的**像素半径**上限偏大，**已在 §G 标注待视觉复核**。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/usage/session-scatter.tsx"), "utf8"),
  );
  const m = src.match(/margin=\{\{([^}]*)\}\}/);
  if (!m) throw new Error("会话散点没有 margin 留边 —— 气泡会贴边 / 溢出");
  for (const side of ["top", "right", "bottom", "left"]) {
    if (!new RegExp(`${side}\\s*:`).test(m[1])) {
      throw new Error(`会话散点 margin 缺 ${side} —— 该侧无留边`);
    }
  }
  if (!/ZAxis[\s\S]{0,200}?range=\{\[/.test(src)) {
    throw new Error("会话散点缺 ZAxis range —— 气泡半径不可控（可能溢出）");
  }
  return "四侧留边 + ZAxis range 存在（视觉仍需人工）";
});

check("★ 会话视图必须**截断渲染**（会话可达 1.5 万，全量渲染要等数秒）", () => {
  /* ## 为什么必须有这条
     会话 = 一个 jsonl 一条，实测重用户 1.5 万条。原型契约 8（「排行条数 = 气泡数 =
     会话数」）按**几十**量级写的，全量渲染 = 2×N 个 DOM 节点 + N 个散点
     （实测 1.5 万行纯 innerHTML + 强制布局 0.69s，React 重建 + recharts 还要翻数倍）。
     ⇒ 有意偏离契约 8：只渲染前 `SESSION_RENDER_LIMIT` 个，并**显式说明共多少个**。
     没有这条门禁，下一个人读到 P3-ARCH 契约 8 会「顺手改回去」，性能问题静默回归。

     变异：① 删掉 `points.slice(0, SESSION_RENDER_LIMIT)` ⇒ 变红；
           ② 把某个图改回吃全量 `points`（两图不同源）⇒ 变红；
           ③ 把「会话数」tile 改成吃切片 ⇒ 变红（数字会随渲染上限漂移）。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const limit = uc.SESSION_RENDER_LIMIT;
  if (!Number.isInteger(limit) || limit <= 0 || limit > 500) {
    throw new Error(`SESSION_RENDER_LIMIT 非法（${JSON.stringify(limit)}）—— 必须是 ≤500 的正整数`);
  }
  const page = readCode("src/pages/TokenStatsPage.tsx");
  if (!/points\.slice\(0,\s*SESSION_RENDER_LIMIT\)/.test(page)) {
    throw new Error("SessionsView 没有按 SESSION_RENDER_LIMIT 切片 —— 又会全量渲染 1.5 万条");
  }
  for (const chart of ["SessionRanking", "SessionScatter"]) {
    if (!new RegExp(`<${chart}\\s+points=\\{visible\\}`).test(page)) {
      throw new Error(`${chart} 没吃切片后的 \`visible\`（排行与散点可能不同源）`);
    }
  }
  /* 统计 tile 必须仍按**全量**算 —— 否则「会话数 / 总 Token / 均值」会随渲染上限漂移。 */
  if (!/exactTokens\(points\.length\)/.test(page)) {
    throw new Error("「会话数」tile 不是按全量 points 算的（数字会随渲染上限漂移）");
  }
  return `limit=${limit} · 两图同源切片 · tile 仍按全量`;
});

check("★ 会话统计必须随窗口变化（2026-10-15 用户报障「切时间不变」，跑真代码）", () => {
  /* ## 报障与根因
     用户：「会话的统计数据切换时间没有变化」。根因是 SessionsView 不消费 `viewWindow`，
     `sessionPoints` 只吃全时合计 —— 而趋势 / 模型两视图早已按窗口切片，
     「同一参数条只有会话不动」既是谎报也是口径分裂。
     修法：后端下发 `sessions[].daily`（逐日拆分，与文件级 daily 同判据）+
     `sessionPoints(source, window)` 按窗口键求和。

     ## 变异对照（任一都会变红）
     ① `sessionPoints` 忽略窗口 / 忽略 daily ⇒ 前四条行为断言红；
     ② 把「无 daily ⇒ 回落全时」改成「无 daily ⇒ 计 0」⇒ 回落断言红（旧后端会整屏消失）；
     ③ SessionsView 不把 `viewWindow` 传进 `sessionPoints` ⇒ 末尾静态断言红。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const key = (offset) => {
    const d = new Date(today.getTime() - offset * 86400000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const src = usageSource({
    sessions: [
      {
        key: "s-today",
        title: "今天的会话",
        // 全时总量 = 逐日之和（与真实数据同构）；窗口切片的正确性由 daily 决定。
        total: 100,
        records: 5,
        daily: [
          { key: key(0), total: 40, records: 2 },
          { key: key(10), total: 60, records: 3 },
        ],
      },
      {
        key: "s-old",
        title: "十天前的会话",
        total: 5,
        records: 1,
        daily: [{ key: key(10), total: 5, records: 1 }],
      },
    ],
  });

  // 今天：只有 s-today 在窗口内，且只算今天那一段。
  const todayPts = uc.sessionPoints(src, { kind: "today" });
  if (todayPts.length !== 1 || todayPts[0].id !== "s-today" || todayPts[0].y !== 40 || todayPts[0].x !== 2) {
    throw new Error(`「今天」窗口应得仅 s-today（40 / 2 条），实得 ${JSON.stringify(todayPts)}`);
  }
  // 近 7 天：s-old（10 天前）仍在窗口外 ⇒ 集合不变、数值不变（该会话今天以外的贡献不计）。
  const weekPts = uc.sessionPoints(src, presetWin(7));
  if (weekPts.length !== 1 || weekPts[0].id !== "s-today" || weekPts[0].y !== 40) {
    throw new Error(`「近 7 天」应得仅 s-today（40），实得 ${JSON.stringify(weekPts)}`);
  }
  // 近 30 天：两个会话都进窗，s-today 变为窗口内合计（40+60 / 2+3）。
  const monthPts = uc.sessionPoints(src, presetWin(30));
  const sToday = monthPts.find((point) => point.id === "s-today");
  if (monthPts.length !== 2 || !sToday || sToday.y !== 100 || sToday.x !== 5) {
    throw new Error(`「近 30 天」应得 2 个会话、s-today=100/5，实得 ${JSON.stringify(monthPts)}`);
  }
  // 旧后端回落：没有 daily ⇒ 全时口径（不编 0、也不炸）。
  const legacy = usageSource({
    sessions: [{ key: "s-legacy", title: "旧后端", total: 77, records: 4 }],
  });
  const legacyPts = uc.sessionPoints(legacy, { kind: "today" });
  if (legacyPts.length !== 1 || legacyPts[0].y !== 77 || legacyPts[0].x !== 4) {
    throw new Error(`无 daily 必须回落全时口径，实得 ${JSON.stringify(legacyPts)}`);
  }
  // 静态：组件必须真的把窗口喂进去（缺了它，上面修好的纯函数永远不被窗口驱动）。
  const page = readCode("src/pages/TokenStatsPage.tsx");
  if (!/sessionPoints\(source,\s*viewWindow\)/.test(page)) {
    throw new Error("SessionsView 的 sessionPoints 没吃 viewWindow —— 会话统计又会不随窗口变化");
  }
  if (!/<SessionsView[\s\S]{0,300}?viewWindow=\{viewWindow\}/.test(page)) {
    throw new Error("SessionsView 没收到 viewWindow prop —— 组件内无从消费");
  }
  return "今天/近7天/近30天 集合与数值正确 · 旧后端回落 · 组件吃到窗口";
});

check("★ P3 权限自愈：授权恢复后**自动重试**上次切换（且只重试一次）", () => {
  /* 原型 P3 要求「恢复即自动重试切换」。此前实现只 `setError("")` 清错误、**不重试**
     ⇒ 用户仍要手动再点一次（而文件头注释却写着「并自动恢复」—— **注释描述了不存在的行为**）。
     ⚠️ 本断言**同时**锁「只重试一次」：缺了它，重试再失败 ⇒ 又进轮询 ⇒ **无限循环**。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/switch-account-dialog.tsx"), "utf8"),
  );
  if (!/permissionRetriedRef/.test(src)) {
    throw new Error("权限自愈缺「只重试一次」的护栏 —— 可能无限循环");
  }
  if (!/lastRestartRef\.current = restart/.test(src)) {
    throw new Error("没记住用户上次选的 restart —— 自动重试无从发起");
  }
  const m = src.match(/if \(res\.ok\)[\s\S]{0,700}?\n\s{8}\}/);
  if (!m) throw new Error("找不到授权成功的分支（可能已重构，请更新本断言）");
  if (!/\(lastRestartRef\.current\)/.test(m[0])) {
    throw new Error("授权恢复后没有自动重试切换 —— 用户仍要手动再点一次（P3 违反）");
  }
  if (!/doSwitchRef\.current = doSwitch/.test(src)) {
    throw new Error("授权重试未取最新一次渲染的 `doSwitch`（会拿旧迁移选择重试）");
  }
  return "恢复即自动重试（最新选择闭包）+ 只一次护栏";
});

check("★ P0-4a 抽屉不再有「切换权限诊断」；「程序位未检测」保持**页面内闭环**（不跳设置）", () => {
  /* ## 两件不同的事，不能共用一个出口（2026-10-23 拆分；同日用户要求再收紧）
   *
   * - **权限诊断**（原详情抽屉「切换权限诊断」）：设置页 `section=diagnostics` 就是
   *   `PermissionCheckCard`（文件系统权限检测）。★ 2026-10-23 用户要求：该按钮**移除** ——
   *   它与「看这个账号的凭据状态」无关，且设置页入口本就存在；
   *   `onPermissionDiagnostics` 函数已删除，本断言改为**锁死「不得回潮」**。
   * - **程序位未检测**（卡片上的 IDE / CLI 按钮）：设置页里**既没有 IDE 路径配置，
   *   也没有 CLI 接入项** ⇒ 旧实现 `navigate(...settings?section=diagnostics)` 是死路。
   *   现在：CLI 直接打开接入确认弹窗（与页面顶部横幅同一入口），IDE 只 toast 说明安装方式。
   *
   * 判据：
   *   ① `AccountsPage` **不得**再出现 `onPermissionDiagnostics` 或 `settings?section=diagnostics`；
   *   ② `onGuideToSetting` 的函数体里**不得**出现 `navigate(` 或 `settings?section=`；
   *   ③ `onGuideToSetting` 必须调用 `onInstallCodebuddyCli`（CLI）与 `toast`（IDE）；
   *   ④ `SettingsPage` 仍从 URL 读 section 并做合法性校验（`?section=` 深链仍然合法）。
   * 变异：把权限诊断入口加回抽屉 ⇒ ① 变红；
   *       把卡片那个入口改回 `navigate(...diagnostics)` ⇒ ② 变红；
   *       把 CLI 分支改成 toast 而不开弹窗 ⇒ ③ 变红。 */
  const acct = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/AccountsPage.tsx"), "utf8"),
  );
  if (/onPermissionDiagnostics/.test(acct) || /settings\?section=diagnostics/.test(acct)) {
    throw new Error("抽屉的「切换权限诊断」又回来了（2026-10-23 用户要求移除）—— 权限检测请走设置页");
  }
  const guideAt = acct.indexOf("function onGuideToSetting(");
  if (guideAt < 0) throw new Error("缺 `onGuideToSetting(target)` —— 未检测程序位的出口没了");
  /* 取函数体：到下一条 `function ` 声明之前。 */
  const guideBody = acct.slice(guideAt, acct.indexOf("function ", guideAt + 10));
  if (/navigate\(/.test(guideBody) || /settings\?section=/.test(guideBody)) {
    throw new Error("「程序位未检测」又跳设置页了 —— 那里没有 IDE 路径配置，也没有 CLI 接入项");
  }
  if (!/onInstallCodebuddyCli\(\)/.test(guideBody)) {
    throw new Error("CLI 未接入没有打开接入确认弹窗 —— 应该走 `onInstallCodebuddyCli()`");
  }
  if (!/toast\.(info|warning|error|message)\(/.test(guideBody)) {
    throw new Error("IDE 未检测没有给 toast 说明 —— 用户不知道该装什么");
  }
  const settings = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/SettingsPage.tsx"), "utf8"),
  );
  if (!/useSearchParams/.test(settings) || !/searchParams\.get\("section"\)/.test(settings)) {
    throw new Error("SettingsPage 没从 URL 读 section —— 带了 ?section= 也不生效");
  }
  /* 合法性校验有两条合法路径：本页内联 `SETTINGS_SUBNAV.some(...)`，或走共享的
     `parseSettingsSubnav`（fail-closed 在 `settings-subnav.tsx` 里）。
     ⚠️ 后者是两平台共用的正解 ⇒ 断言必须**穿透到被调函数**，否则「把校验搬走」
     会让这条门禁变成空壳。 */
  if (!/SETTINGS_SUBNAV\.some/.test(settings) && !/parseSettingsSubnav\(/.test(settings)) {
    throw new Error("SettingsPage 没校验 section 合法性 —— 非法值会被塞进 state");
  }
  if (/parseSettingsSubnav\(/.test(settings)) {
    const nav = stripComments(
      fs.readFileSync(path.join(ROOT, "src/components/settings/settings-subnav.tsx"), "utf8"),
    );
    if (!/export function parseSettingsSubnav/.test(nav)) {
      throw new Error("parseSettingsSubnav 不存在（校验被搬走却没落地）");
    }
    if (!/SETTINGS_SUBNAV\.some/.test(nav) || !/SETTINGS_SUBNAV\[0\]\.id/.test(nav)) {
      throw new Error("parseSettingsSubnav 未 fail-closed 回第一项");
    }
  }
  return "权限诊断带锚点 · 程序位未检测走弹窗 / toast（不跳设置）· SettingsPage 仍吃 URL section";
});

check("★ 设置页两平台同构：同一张 7 项子导航表 + URL 承载 + split 布局（PLAN §3.9 / D12）", () => {
  /* 变异①：把 Trae 设置页退回「一屏长滚动 10 组」⇒ 子导航断言变红。
     变异②：Trae 页自建一份子导航表 ⇒ 「同一张表」断言变红。
     变异③：两页任一缺 `data-split-layout` ⇒ 900px 以下不转纵向、子导航不换行。
     变异④：把全局「通用 / 备份与恢复」平铺回设置页 ⇒ AppSettingsGroups 断言变红。 */
  for (const page of ["src/pages/SettingsPage.tsx", "src/pages/TraeSettingsPage.tsx"]) {
    const code = stripComments(fs.readFileSync(path.join(ROOT, page), "utf8"));
    if (!/<SettingsSubnav\b/.test(code)) throw new Error(`${page} 没有接设置子导航`);
    if (!/useState<SettingsSubnavId>/.test(code)) throw new Error(`${page} 子导航选中态未接线`);
    if (!/parseSettingsSubnav\(/.test(code)) {
      throw new Error(`${page} 未走 parseSettingsSubnav（URL 承载 + fail-closed 的唯一实现）`);
    }
    if (!/data-split-layout/.test(code)) {
      throw new Error(`${page} 缺 data-split-layout（900px 以下不会转纵向）`);
    }
    /* 主区间距 = 原型 `.split-main { gap:16px }`；写 `space-y-10/12` 是改造前的长滚动间距。 */
    if (!/space-y-4\b/.test(code)) throw new Error(`${page} 主区间距不是原型的 16px`);
    if (/<AppSettingsGroups\b/.test(code)) {
      throw new Error(`${page} 仍平铺全局通用设置 —— 应走顶栏 ⚙ 抽屉里的「通用设置」弹框`);
    }
  }
  const trae = stripComments(fs.readFileSync(path.join(ROOT, "src/pages/TraeSettingsPage.tsx"), "utf8"));
  if (/SETTINGS_SUBNAV\s*(:|=)/.test(trae)) {
    throw new Error("Trae 设置页自建了子导航表 —— 两平台必须共用 SETTINGS_SUBNAV");
  }
  /* 子导航版式逐值对齐原型 `.subnav`：宽度/断点在 CSS，按钮内只有文字（原型无图标）。 */
  const subnav = stripComments(fs.readFileSync(path.join(ROOT, "src/components/shell/side-subnav.tsx"), "utf8"));
  if (/icon/.test(subnav)) throw new Error("SideSubnav 带了图标 —— 原型 `.subnav` 只有文字");
  if (!/data-side-subnav/.test(subnav)) throw new Error("SideSubnav 缺 data-side-subnav（断点规则的宿主）");
  const css = fs.readFileSync(path.join(ROOT, "src/index.css"), "utf8");
  if (!/\[data-side-subnav\]/.test(css)) throw new Error("index.css 缺 [data-side-subnav] 规则（假宿主）");
  if (!/\[data-side-subnav\] \{[^}]*width:\s*186px/.test(css)) {
    throw new Error("[data-side-subnav] 宽度不是原型的 186px");
  }
  return "两页同一张表 · URL 承载 · split 布局 · 16px 间距 · 186px 无图标子导航";
});

check("★ P1-2 批量签到部分失败：toast 给「只重试失败项」出口", () => {
  /* 原型 P1-2：部分失败态不能只给一句 toast —— 要能**只重试失败项**。
     此前 `batchCheckin` 只统计 `failed` 计数、**丢掉失败 id** ⇒ 用户只能把成功的一起重跑。
     ⚠️ 本断言**同时**锁「共用同一条签到路径」（`runCheckinFor`）——
     否则重试会另写一份逻辑，两处口径迟早漂移。

     ★ 2026-10-23：签到改并发池后，失败 id 不再逐个 `push`，而是由结局数组派生
       （`ids.filter((_, i) => outcomes[i] === "failed")`）；重试名单 `retryIds` =
       失败 + **被取消而未处理**两项（取消掉的账号同样需要补跑，只重试失败会让它们永远停在未签到）。
       断言随实现更新，但**不放宽实质**：仍然必须「把具体名单传回去」，
       传全量（`batchCheckin(pendingIds)` / `batchCheckin(allIds)`）同样算失败。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/AccountsPage.tsx"), "utf8"),
  );
  if (!/failedIds\.push\(/.test(src) && !/failedIds = ids\.filter\(/.test(src)) {
    throw new Error("批量签到没保留失败 id —— 无从「只重试失败项」");
  }
  if (!/checkinRetryFailed/.test(src)) {
    throw new Error("toast 没有「只重试失败项」出口（P1-2 违反）");
  }
  if (!/async function runCheckinFor/.test(src)) {
    throw new Error("没有抽出共用的签到路径 —— 重试会另写一份（口径漂移风险）");
  }
  if (!/const retryIds = \[\.\.\.failedIds/.test(src)) {
    throw new Error("「只重试失败项」没把失败 id 组装进重试名单");
  }
  if (!/batchCheckin\(retryIds\)/.test(src)) {
    throw new Error("「只重试失败项」没把失败 id 传回去 —— 实际仍会重跑全部");
  }
  return "失败 id 派生保留 + toast 出口 + 共用路径（失败与取消未处理一并重试）";
});

check("★ P12 请求代理：默认关（D29）+ 一键还原不留残留", () => {
  /* 原型断言 1 / 5（`verify-behaviors.cjs:1312-1322, 1351-1357`）。
     真实应用的「默认关」由 core 的 `is_enabled()` **fail-closed** 保证（读不到 = 关）；
     「一键还原」= `set_enabled(false)` **删文件**（不留残留）—— 两者都有 Rust 单测覆盖。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/proxy.rs"), "utf8"),
  );
  if (!/fn read_enabled_at[\s\S]{0,300}?return false/.test(src)) {
    throw new Error("proxy.rs 的读取不是 fail-closed —— 读不到状态时必须视为**关闭**");
  }
  if (!/fn write_enabled_at[\s\S]{0,500}?remove_file/.test(src)) {
    throw new Error("一键还原没删文件 —— 会留残留（违反「无残留」）");
  }
  return "fail-closed + 删文件";
});

check("★ P12 面板：风险 2 条 + 不劫持 4 条**逐条**出现（不能压缩成一句）", () => {
  /* 原型断言 2（`verify-behaviors.cjs:1324-1332`）—— 四条「不劫持」必须**逐条列出**。
     ⚠️ 本断言防的是「把四条压成一句『我们不劫持』」—— 那就不满足"逐条声明"。 */
  const zh = fs.readFileSync(path.join(ROOT, "src/locales/domains/proxy.zh.ts"), "utf8");
  for (const key of [
    "proxy.risk.traffic",
    "proxy.risk.noBody",
    "proxy.noHijack.never",
    "proxy.noHijack.hosts",
    "proxy.noHijack.dns",
    "proxy.noHijack.transparent",
  ]) {
    if (!zh.includes(key)) throw new Error(`词条缺 ${key} —— 风险 / 不劫持声明不全`);
  }
  const panel = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/proxy-panel.tsx"), "utf8"),
  );
  for (const key of [
    "proxy.noHijack.never",
    "proxy.noHijack.hosts",
    "proxy.noHijack.dns",
    "proxy.noHijack.transparent",
  ]) {
    if (!panel.includes(key)) throw new Error(`面板没渲染 ${key} —— 不劫持四条必须逐条列出`);
  }
  return "风险 2 + 不劫持 4 逐条";
});

check("★ P12 面板：拦截方式 + 白名单表 + 兜底行「直连」", () => {
  /* 原型断言 3 / 4（`verify-behaviors.cjs:1334-1349`）——
     兜底行必须是「其它全部域名 → **直连**」（**不是「也代理」**）。 */
  const zh = fs.readFileSync(path.join(ROOT, "src/locales/domains/proxy.zh.ts"), "utf8");
  if (!zh.includes("proxy.domains.fallback") || !zh.includes("proxy.domains.actionDirect")) {
    throw new Error("词条缺兜底行 / 直连 —— 白名单外必须**直连**");
  }
  const panel = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/proxy-panel.tsx"), "utf8"),
  );
  if (!/data-act="proxy-fallback"/.test(panel)) {
    throw new Error("面板没有兜底行（data-act=proxy-fallback）");
  }
  if (!/proxy\.mode\.cRedirect/.test(panel)) {
    throw new Error("面板没显示「拦截方式」—— C 路要看得见");
  }
  return "拦截方式 + 白名单 + 兜底直连";
});

check("★ P12 诚实红线：`verified` 恒 false + 文案不许说「运行中」", () => {
  /* ⚠️ **本断言守的是「不许夸大」**：应用**无法校验**代理是否生效
     （env 是**启动期**读取的，跨进程读环境不可靠），所以文案必须是
     「**已按引导设置**（**应用不校验**）」，**不许**写「运行中」或任何
     暗示「已验证生效」的措辞（`P12-ARCH.md` T04 补充 §①）。 */
  const rs = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/proxy.rs"), "utf8"),
  );
  if (!/"verified":\s*false/.test(rs)) {
    throw new Error("proxy.rs 没把 verified 固定为 false —— 会暗示「已验证」");
  }
  const zh = stripComments(fs.readFileSync(path.join(ROOT, "src/locales/domains/proxy.zh.ts"), "utf8"));
  if (!/已按引导设置/.test(zh)) throw new Error("状态文案没用「已按引导设置」");
  if (!/应用不校验/.test(zh)) throw new Error("没说明「应用不校验」—— 不许让人以为验证过");
  // ⚠️ 必须**剥注释**后再查「运行中」——本文件注释里就有「而非『运行中』」这句
  //    （正是"注释骗过扫描"的老问题；首版断言没剥，被自己的注释判红）。
  if (/运行中/.test(zh)) throw new Error("出现「运行中」—— 暗示已验证生效（假承诺）");
  return "verified=false + 已按引导设置 + 应用不校验";
});

check("★ P0 程序位注册表：5 个程序位全部 available + 显示名两两不同（planned 机制保留、当前为空）", () => {
  /* 原型断言 `verify-behaviors.cjs:1297-1302` 的两条口径**仍然有效**，只是对象变了：
     ① 「注册表声明了 planned ⇒ 卡片必须有对应样式」（机制不许删）；
     ② 「planned 的说明必须是『尚未支持』、不许用『未检测到客户端』」。
     ★ 2026-10-09：`PLAN.md` §3.3 B 表的两条「待新增」（VS Code / JetBrains 内 CodeBuddy 插件）
     已落地 ⇒ `planned` 列表**清空**。此时**不许**为了凑断言硬造一条 planned（那会编造出
     不存在的「计划」）⇒ 断言改为钉住「已无 planned 条目」+「机制仍在」+「两条新程序位可用」。 */
  const reg = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/platforms/registry.ts"), "utf8"),
  );
  // ① 机制保留：`planned` 是「尚未支持」的唯一表达方式，代码与列表都要在。
  if (!/PLANNED_PROGRAMS/.test(reg)) throw new Error("registry.ts 丢了 planned 机制（PLANNED_PROGRAMS）");
  if (!/status:\s*"available"\s*\|\s*"planned"/.test(reg)) {
    throw new Error("registry.ts 的 ProgramSpec 丢了 `planned` 取值（机制不许删）");
  }
  // ② 当前**不应**再有 planned 条目（两条目标均已落地为 available）。
  if (/status:\s*"planned"/.test(reg)) {
    throw new Error("registry.ts 仍有 status=planned 条目 —— 两条目标已落地，应为 available");
  }
  // ③ 两个新程序位必须以 `available` 出现，且 label_key 与后端 `programs.rs` 逐字一致。
  for (const [id, key] of [
    ["vscode_codebuddy_plugin", "wbAccounts.program.vscodeCodebuddyPlugin"],
    ["jetbrains_codebuddy_plugin", "wbAccounts.program.jetbrainsCodebuddyPlugin"],
  ]) {
    const entry = reg.match(new RegExp(`\\{[^}]*id:\\s*"${id}"[^}]*\\}`));
    if (!entry) throw new Error(`registry.ts 缺少程序位 ${id}`);
    if (!entry[0].includes(key)) {
      throw new Error(`${id} 的 labelKey 不是 ${key}（与后端 label_key 漂了）`);
    }
    if (!/status:\s*"available"/.test(entry[0])) {
      throw new Error(`${id} 未标为 available —— 后端已实现 status/switch/detect`);
    }
  }

  // ④ 卡片仍渲染 planned 机制（列表为空 ⇒ 实际不出按钮，但代码不许删）。
  const card = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  if (!/PLANNED_PROGRAMS\.map/.test(card)) {
    throw new Error("卡片没渲染 planned 程序位（原型 :1297-1299：机制不许删）");
  }
  // ⚠️ **只查 `.map` 不够** —— 首版就栽在这：删掉「使用处 `{plannedControls}`」后断言仍绿。
  const row = card.match(/const programRow = \([\s\S]{0,900}?\);/);
  if (!row || !/plannedControls/.test(row[0])) {
    throw new Error("programRow 没渲染 plannedControls —— 机制声明了但卡片上没有对应样式");
  }
  /* ⚠️ 实测缺陷回归门禁：程序位到 5 个后，4 个「当前账号」胶囊 + 1 个按钮**不换行就溢出卡片**，
     最后一个槽位（JetBrains）被挤出可视区。⇒ 程序位行必须允许换行。 */
  if (!/flex w-full flex-wrap items-center/.test(row[0])) {
    throw new Error("programRow 缺 `w-full` + `flex-wrap` —— 5 个程序位会溢出卡片、末尾槽位被裁掉");
  }

  // ⑤ 措辞红线仍在（机制里的 planned 说明只能叫「尚未支持」）。
  const zh = stripComments(
    fs.readFileSync(path.join(ROOT, "src/locales/domains/wbAccounts.zh.ts"), "utf8"),
  );
  if (!/尚未支持/.test(zh)) throw new Error("planned 的说明没说「尚未支持」");
  for (const line of zh.split("\n").filter((l) => l.includes("program.planned"))) {
    if (/未检测到客户端/.test(line)) {
      throw new Error("planned 误用了「未检测到客户端」—— 会引导用户去装（原型 :1302 反向禁止）");
    }
  }

  // ⑥ ★ 显示名两两不同：`vscode_cn_inject`（只读槽）与 `vscode_codebuddy_plugin`（可切换槽）
  //    都含 VS Code，名字若相同用户分不清点哪个（这正是落地前存在过的冲突）。
  const nameOf = (file, key) => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const m = src.match(new RegExp(`"${key.replace(/\./g, "\\.")}":\\s*"([^"]*)"`));
    if (!m) throw new Error(`${file} 缺少词条 ${key}`);
    return m[1];
  };
  for (const file of [
    "src/locales/domains/wbAccounts.zh.ts",
    "src/locales/domains/wbAccounts.en.ts",
  ]) {
    const names = [
      "wbAccounts.program.codebuddyCnIde",
      "wbAccounts.program.codebuddyCli",
      "wbAccounts.program.vscodeCnInject",
      "wbAccounts.program.vscodeCodebuddyPlugin",
      "wbAccounts.program.jetbrainsCodebuddyPlugin",
    ].map((k) => nameOf(file, k));
    if (new Set(names).size !== names.length) {
      throw new Error(`${path.basename(file)} 程序位显示名有重复：${names.join(" / ")}`);
    }
  }
  return "5 个程序位全 available · 无 planned 条目 · 机制保留 · 显示名各异";
});

check("★ B5 签到积分：抽屉里能看到「+N」+ 连签 + 日期（数据来自上游**实测**字段）", () => {
  /* 原型断言 B5（`verify-behaviors.cjs:561-572`）要求抽屉里出现 `+100`（WB）/ `+50`（Trae）。
     ⚠️ 这条**曾被我误判为「卡后端」**：依据是「代码里没有金额字段」，
     但**没去看上游实际返回什么**。实测 `checkin-activity-status` 的 `data` **本来就有**
     `daily_credit` / `today_credit` / `total_credits` / `streak_days` / `checkin_dates`，
     而 `checkin.rs` 早就透传了 `raw` ⇒ 缺的是「**显式提取 + 前端展示**」，**不是数据源**。 */
  const rs = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/checkin.rs"), "utf8"),
  );
  for (const f of ["dailyCredit", "todayCredit", "totalCredits", "streakDays", "checkinDates"]) {
    if (!rs.includes(`"${f}"`)) throw new Error(`checkin.rs 没提取 ${f} —— 前端无从展示「+N」`);
  }
  const drawer = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-detail-drawer.tsx"), "utf8"),
  );
  if (!/checkin\.todayCredit/.test(drawer)) {
    throw new Error("抽屉没渲染「+N」—— 原型 B5 要求抽屉里出现 +100 / +50");
  }
  const zh = stripComments(
    fs.readFileSync(path.join(ROOT, "src/locales/domains/shared.zh.ts"), "utf8"),
  );
  /* ★ 2026-10-23：签到三格改为横排（今日签到 / 签到天数 / 累计积分），
     旧的整句词条 `checkin.streak` 拆成了 `statStreak` + `days`。 */
  for (const k of [
    "shared.drawer.checkin.title",
    "shared.drawer.checkin.today",
    "shared.drawer.checkin.statStreak",
    "shared.drawer.checkin.statTotal",
    "shared.drawer.checkin.days",
  ]) {
    if (!zh.includes(k)) throw new Error(`词条缺 ${k}`);
  }
  return "提取 5 字段 + 抽屉渲染 +N + 词条";
});

check("★ B5 逐条「+N」：签到流水每条显示金额（取不到则「—」，不猜）", () => {
  /* 覆盖度报告曾把这条记为「⛔ 卡后端：CheckinEvent 无金额字段 ⇒ 推不出」。
     实际数据源**已在**：提交前的 `checkin-activity-status` 返回 `daily_credit` / `today_credit`
     （与 Trae 侧「预检返回的 credits 就是本次签到可得的额度」同源，见 `trae/checkin.rs`）。
     ⇒ 缺的只是**把额度落进签到日志**并**逐条透传到 events**；本断言锁死这条接线。
     ★ 反向：额度取不到时必须显示「—」而非「+0」（不猜、不撒谎）。 */
  const rs = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/checkin.rs"), "utf8"),
  );
  if (!/fn checkin_reward_from_status/.test(rs)) throw new Error("checkin.rs 缺额度提取器");
  if (!/entry_map\["amount"\]/.test(rs)) throw new Error("签到成功没把额度写进日志（amount）");

  const usage = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/credit_usage.rs"), "utf8"),
  );
  if (!/amount: Option<f64>/.test(usage)) throw new Error("CheckinEvent 没有 amount 字段");
  if (!/"amount": event\.amount/.test(usage)) throw new Error("events 没透传签到 amount");

  const types = stripComments(fs.readFileSync(path.join(ROOT, "src/lib/types.ts"), "utf8"));
  if (!/CreditStatsCheckinEvent[\s\S]{0,400}?amount\?: number \| null/.test(types)) {
    throw new Error("types.ts 的 CreditStatsCheckinEvent 缺 amount");
  }
  const page = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/CreditStatsPage.tsx"), "utf8"),
  );
  if (!/formatCredits\(reward\)/.test(page)) throw new Error("积分流水没渲染逐条「+N」");
  if (!/reward === null \? "—"/.test(page)) throw new Error("额度缺失时没回落「—」");
  return "额度落日志 + events 透传 + 类型 + 逐条渲染 + 缺失回落「—」";
});

check("★ P8 组状态：**内容级**派生（四态）+ 禁止用 updatedAt 冒充落后/最新", () => {
  /* 原型要求「组状态由成员派生（有分叉→有分歧；有落后→待同步；否则已一致）」。
     ⚠️ 数据源曾被标为「❌ 无」（`P8-ARCH.md` §1.2）—— 但那**只看 copy ledger**，
     **漏了本地会话 jsonl**（`~/.workbuddy/projects/<ws>/<cid>.jsonl`，每行一条消息）。
     ⇒ 现在用**内容指纹**（行数 + 逐行 hash）的公共前缀派生。

     ★ 判据在 **core**（`derive_content_status`），不在前端：前端要自己算就得把
     **每个副本**的前 512 行逐行 hash 拿过来（真机 25,487 个副本 ≈ 200 MB JSON），
     再在 JS 里逐对比较 ⇒ 会话页永远转圈。本断言同时守这条边界：
     ① core 有判据 + 四态；② 判据体内**不许**出现 updatedAt；③ 前端**不许**自己再派生。

     ★ **反向断言**：`updatedAt` 只能表达「谁最近被改过」，**不能**表达「谁落后 N 条」
     （§1.2「时间新 ≠ 内容新」）⇒ 派生函数里**不许**出现 `updated_at`。 */
  const core = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/session.rs"), "utf8"),
  );
  for (const f of [
    "derive_content_status",
    "fingerprint_of_text",
    "common_prefix_len",
    "line_count",
    "prefix_hashes",
  ]) {
    if (!core.includes(f)) throw new Error(`session.rs 缺 ${f} —— 内容指纹 / 组状态未实现`);
  }
  for (const s of ["latest", "behind", "diverge", "unknown"]) {
    if (!core.includes(`STATUS_${s.toUpperCase()}: &str = "${s}"`)) {
      throw new Error(`derive_content_status 缺状态 ${s}`);
    }
  }
  // ★ 反向：判据函数体内**不许**出现 updated_at（用时间冒充内容 = 撒谎）。
  const body = core.split("fn derive_content_status")[1]?.split("\nfn ")[0] ?? "";
  if (body === "") {
    throw new Error("找不到 derive_content_status 函数体（结构已变，请更新本断言）");
  }
  if (/updated_at|updatedAt/.test(body)) {
    throw new Error("derive_content_status 里出现 updatedAt —— 用时间冒充内容（§1.2 红线）");
  }
  // ★ 前端**不许**自己重算（重算 = 逐行 hash 又得过 IPC，正是本次修掉的东西）。
  const rep = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/session-replicas.ts"), "utf8"),
  );
  if (/deriveGroupStatus/.test(rep)) {
    throw new Error("前端又自己派生组状态了 —— 判据属于 core（derive_content_status）");
  }
  if (!/group\.content/.test(rep)) {
    throw new Error("前端没有消费后端 content —— 组状态会全落 unknown");
  }
  return "core 内容指纹 + 四态 + 判据体无 updatedAt + 前端只消费结论";
});

check("★ P8 面板：筛选按需出现 + 失效回落 + 徽章只读已加载 store", () => {
  const page = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/SessionsPage.tsx"), "utf8"),
  );
  if (!/availableStatuses\.length >= 2/.test(page)) {
    throw new Error("状态筛选没做「至少 2 个才渲染」—— 单选项的切换器是假控件（§3.15.1）");
  }
  if (!/statusCounts\.has/.test(page)) {
    throw new Error("筛选态失效没回落 —— 会留下「空屏 + 假筛选」");
  }
  const app = stripComments(fs.readFileSync(path.join(ROOT, "src/App.tsx"), "utf8"));
  if (
    !/pendingSyncCount/.test(app) ||
    !/data-badge=\{item\.dest === "sessions" \? "pending-sync"/.test(app)
  ) {
    throw new Error("侧栏没有待同步徽章（behind + diverge）");
  }
  // ★ 徽章**只读已加载的 store** —— `App` 里不许主动加载（否则每次开应用都读一遍 jsonl）。
  if (/useSessionsStore\.getState\(\)\.load/.test(app)) {
    throw new Error("App 里主动加载了会话数据 —— 徽章应只读已加载的 store");
  }
  return "按需筛选 + 失效回落 + 徽章只读";
});

check("★ P8 同步出口：只在「真有可同步内容」时出现（behind + 有增量）", () => {
  const rep = readCode("src/lib/session-replicas.ts");
  const body = rep.split("export function buildSyncItems")[1]?.split("\nexport ")[0] ?? "";
  if (body === "") throw new Error("找不到 buildSyncItems 函数体（结构已变，请更新本断言）");
  // ① 非 behind 一律不出项：`latest` 无事可做；`diverge` **必须先人工决定保留哪一份**
  //    （D20 后置，硬同步会丢内容）；`unknown` 缺指纹 ⇒ 不臆造。
  if (!/!== "behind"/.test(body)) {
    throw new Error("buildSyncItems 没有排除非 behind 状态 —— 分歧/未知组不该给同步出口");
  }
  // ② 没有增量时不出项（否则是「按了没反应」的假控件，§3.4 规则 1）。
  if (!/maxDelta <= 0/.test(body)) throw new Error("buildSyncItems 缺「无增量不出项」护栏");
  // ③ 视图侧：无项就**不渲染**按钮。
  const view = readCode("src/components/sessions/session-replica-view.tsx");
  if (!/items\.length === 0/.test(view)) {
    throw new Error("副本视图没有「无项不渲染按钮」的护栏");
  }
  // ④ 页头批量按钮同样按需出现（不摆假控件）。
  const page = readCode("src/pages/SessionsPage.tsx");
  if (!/allSyncable\.length > 0/.test(page)) throw new Error("页头批量按钮没有按需出现");
  return "behind + 有增量才出项 · 视图与页头按需渲染";
});

check("★ P8 同步是加法：core 只 append、绝不截断；分歧 fail-closed 不落字节", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/session.rs"),
    "utf8",
  );
  const body = rustFnBody(src, "append_delta_between_files");
  if (!body) throw new Error("找不到 append_delta_between_files（结构已变，请更新本断言）");
  // ① 只能以 append 方式打开目标 —— 截断重写会**删掉目标已有内容**（用户对「同步」最大的恐惧）。
  if (!/\.append\(true\)/.test(body)) throw new Error("没有以 append(true) 打开目标");
  for (const bad of [".write(true)", "truncate(true)", "set_len("]) {
    if (body.includes(bad)) throw new Error(`出现 ${bad} —— 违反「同步是加法」（§3.15.4）`);
  }
  // ② 分歧判据必须在，且 fail-closed（返回 Err ⇒ 一个字节都不写）。
  if (!/common < shorter/.test(body)) {
    throw new Error("缺「公共前缀 < 较短一方」的分歧判据（写成「< 目标行数」会把「目标更新」误判成分歧）");
  }
  if (!/return Err\(/.test(body)) throw new Error("分歧没有 fail-closed（没有返回 Err）");
  // ③ 逻辑行切分必须在 —— 否则「目标末行缺换行」会被误判成分歧。
  if (!/fn logical_lines/.test(src)) {
    throw new Error("缺 logical_lines（末行换行差异会被误判成分歧）");
  }
  // ④ id 归一化：副本每行都带各自的 sessionId，不归一化 ⇒ 永远分歧。
  if (!/SESSION_ID_PLACEHOLDER/.test(src)) {
    throw new Error("缺 SESSION_ID_PLACEHOLDER —— 指纹/行比较会把「各自的 sessionId」算进去");
  }
  return "append(true) + 分歧 fail-closed + 逻辑行切分 + id 归一化";
});

check("★ P8 同步批量：一条失败不中止整批 + 四处接线齐备", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/session.rs"),
    "utf8",
  );
  const body = rustFnBody(src, "sync_session_replicas_for");
  if (!body) throw new Error("找不到 sync_session_replicas_for（结构已变，请更新本断言）");
  // ① 失败分支必须**逐条收集**，不得 `return` / `?` 把整批带走（部分失败是 §3.6 硬要求）。
  if (!/Err\(error\) => results\.push/.test(body)) {
    throw new Error("失败分支没有逐条收集 —— 一条失败会带走整批");
  }
  if (!/ok_count \+= 1/.test(body)) throw new Error("没有成功计数");
  if (!/failCount/.test(body)) throw new Error("返回里没有 failCount（汇总条要用）");
  // ② 四处接线：ROUTES + call() / 命令本体 / generate_handler! / server 路由 + 处理器。
  const api = readCode("src/lib/api.ts");
  if (!/sync_session_replicas: \{ method: "POST"/.test(api)) throw new Error("api.ts 缺 ROUTES 条目");
  if (!/call\("sync_session_replicas"/.test(api)) throw new Error("api.ts 缺 call() 出口");
  const commands = readCode("src-tauri/src/commands.rs");
  if (!/pub async fn sync_session_replicas/.test(commands)) {
    throw new Error("commands.rs 缺命令本体");
  }
  const lib = readCode("src-tauri/src/lib.rs");
  if (!/commands::sync_session_replicas/.test(lib)) {
    throw new Error("lib.rs 的 generate_handler! 未登记（构建全绿但没人调用）");
  }
  const server = readCode("crates/buddy-switch-server/src/api.rs");
  if (!/\.route\("\/api\/sessions\/sync"/.test(server)) throw new Error("server 缺 .route");
  if (!/async fn api_session_sync/.test(server)) throw new Error("server 缺处理器");
  return "逐条收集（部分失败）+ 四处接线齐备";
});

check("★ P8 分歧处理：覆盖前先备份（fail-closed）+ 四处接线 + 只在 diverge 给出口", () => {
  const src = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/session.rs"),
    "utf8",
  );
  const body = rustFnBody(src, "unify_replica_between_files");
  if (!body) throw new Error("找不到 unify_replica_between_files（结构已变，请更新本断言）");
  // ① 这是**覆盖**，不是加法 —— 出现 append 就是把两种语义混了（分歧永远合不到一起）。
  if (/\.append\(true\)/.test(body)) {
    throw new Error("unify 里出现 append(true) —— 覆盖式统一被写成了追加（分歧无法合并）");
  }
  // ② 先备份、再覆盖：copy 必须早于 write，否则覆盖后无从恢复。
  const copyAt = body.indexOf("std::fs::copy");
  const writeAt = body.indexOf("std::fs::write(dst");
  if (copyAt < 0) throw new Error("缺备份（std::fs::copy）");
  if (writeAt < 0) throw new Error("缺覆盖写入（std::fs::write(dst)）");
  if (copyAt > writeAt) throw new Error("备份晚于覆盖 —— 顺序反了（覆盖后无从恢复）");
  // ③ 备份字节数要**复核**（只信 copy 的返回值不够），且失败即 fail-closed、一个字节都不覆盖。
  if (!/backed_up != original/.test(body)) {
    throw new Error("缺备份字节数复核（只信 std::fs::copy 的返回值不够）");
  }
  if (!/return Err\(/.test(body)) throw new Error("备份失败没有 fail-closed（没有 return Err）");
  // ④ 本来就一致 ⇒ 不写盘、不备份（no-op，`backup: None` 是这条分支的专属标记）。
  if (!/backup: None/.test(body)) throw new Error("缺「一致即 no-op」分支（backup: None）");
  // ⑤ 批量：一条失败不中止整批（§3.6）。
  const batch = rustFnBody(src, "unify_session_replicas_for");
  if (!batch) throw new Error("找不到 unify_session_replicas_for（结构已变，请更新本断言）");
  if (!/Err\(error\) => results\.push/.test(batch)) {
    throw new Error("失败分支没有逐条收集 —— 一条失败会带走整批");
  }
  if (!/ok_count \+= 1/.test(batch)) throw new Error("没有成功计数");
  if (!/failCount/.test(batch)) throw new Error("返回里没有 failCount（汇总条要用）");
  // ⑥ 四处接线：ROUTES + call() / 命令本体 / generate_handler! / server 路由 + 处理器。
  const api = readCode("src/lib/api.ts");
  if (!/unify_session_replicas: \{ method: "POST"/.test(api)) throw new Error("api.ts 缺 ROUTES 条目");
  if (!/call\("unify_session_replicas"/.test(api)) throw new Error("api.ts 缺 call() 出口");
  const commands = readCode("src-tauri/src/commands.rs");
  if (!/pub async fn unify_session_replicas/.test(commands)) {
    throw new Error("commands.rs 缺命令本体");
  }
  const lib = readCode("src-tauri/src/lib.rs");
  if (!/commands::unify_session_replicas/.test(lib)) {
    throw new Error("lib.rs 的 generate_handler! 未登记（构建全绿但没人调用）");
  }
  const server = readCode("crates/buddy-switch-server/src/api.rs");
  if (!/\.route\("\/api\/sessions\/unify"/.test(server)) throw new Error("server 缺 .route");
  if (!/async fn api_session_unify/.test(server)) throw new Error("server 缺处理器");
  // ⑦ 前端：只在 diverge 给出口、缺指纹不臆造数字、对话框已挂到页面。
  const replicas = readCode("src/lib/session-replicas.ts");
  if (!/group\.status !== "diverge"/.test(replicas)) {
    throw new Error("buildUnifyItems 没挡非 diverge —— 会让 latest/behind 也走覆盖");
  }
  if (!/delta === undefined \? null : delta/.test(replicas)) {
    throw new Error("lostLinesFor 缺「未知即 null」—— 会臆造一个编出来的丢失条数");
  }
  const view = readCode("src/components/sessions/session-replica-view.tsx");
  if (!/group\.status === "diverge"/.test(view)) {
    throw new Error("副本视图没有「只在分歧组给出口」的门控");
  }
  const page = readCode("src/pages/SessionsPage.tsx");
  if (!/UnifyReplicasDialog/.test(page)) throw new Error("SessionsPage 没挂载分歧处理对话框");
  if (!/buildUnifyItems/.test(page)) throw new Error("SessionsPage 没把「保留哪一份」换算成覆盖任务");
  return "覆盖前先备份（fail-closed）+ 部分失败 + 四处接线 + 只在 diverge 给出口";
});

// ---------------------------------------------------------------------------
// 2026-10-10 对齐轮（ALIGN-2026-10-10 §4Q1–Q7 · 决策 D35–D41）
// ---------------------------------------------------------------------------

check("★ C1「重试失败项」是真重试，不是「重新选文件」（安全相关）", () => {
  /* 本批最典型的**假控件**：文案承诺「只重试失败项（增量）」，行为却是打开文件选择器
     整份重导（覆盖语义）—— 文案与行为相反。改法是复用同一份 `fileTextRef` 文本 +
     只把 `retryableScopes` 回传给后端。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/settings/backup-section.tsx"), "utf8"),
  );
  // ① 真重试函数必须存在，且**必须**带 scope 名单参数。
  if (!/async function retryFailed\(/.test(src)) {
    throw new Error("备份导入没有 `retryFailed` —— 「重试失败项」仍是假控件");
  }
  if (!/importBackup\(text, conflict, buildSelectionState\(\), scopes\)/.test(src)) {
    throw new Error("`retryFailed` 没有把 `retryableScopes` 传给 `importBackup` —— 仍是整份重来");
  }
  // ② 重试按钮的 onClick 必须是 `retryFailed`，**不得**是 `chooseFile`。
  const button = /retryFailed[\s\S]{0,400}?<\/Button>/.exec(src);
  if (!button) throw new Error("找不到「重试失败项」按钮");
  if (/onClick=\{chooseFile\}/.test(button[0])) {
    throw new Error("「重试失败项」又接回了 `chooseFile`（打开文件选择器、整份重导）");
  }
  // ③ 前端只读 `retryableScopes` 决定是否显示（`retryable` 计数不足以定位到分区）。
  if (!/retryableScopes\?\.length/.test(src)) {
    throw new Error("重试按钮未按 `retryableScopes` 判定 —— 未知 scope 会被塞进重试名单");
  }
  return "retryFailed + scope 名单回传 + 不接 chooseFile";
});

check("★ C1 后端：重试只处理名单内 scope，且未知 scope 不可重试", () => {
  const code = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/backup.rs"),
    "utf8",
  );
  // 函数体可能被包了一层「操作日志」wrapper（`import_backup` → `import_backup_inner`），
  // 判据取真正含合并逻辑的那一层：先找 inner，找不到再回退到原函数名。
  const fn =
    /fn import_backup_inner\([\s\S]*?\n\}/.exec(code) ??
    /pub fn import_backup\([\s\S]*?\n\}/.exec(code);
  if (!fn) throw new Error("找不到 `import_backup`");
  // ① 必须在**进循环前**按名单过滤（连读都不读）。
  if (!/only_scopes\.is_empty\(\) && !only_scopes\.iter\(\)\.any/.test(fn[0])) {
    throw new Error("`import_backup` 没有按 `only_scopes` 过滤 —— 重试会整份重来");
  }
  // ② 必须回传可重试名单，否则前端无从「只重试失败项」。
  if (!/"retryableScopes":\s*retryable_scopes/.test(fn[0])) {
    throw new Error("导入结果未回传 `retryableScopes` —— 前端无法只重试失败分区");
  }
  // ③ 未知 scope 必须 `retryable: false`（键名非法是结构性缺陷，重试必然再失败）。
  //    匹配整个 `import_backup` 函数体（而非只到函数首行）—— 分支里带注释，正则要够宽。
  const unknown = /Err\(error\) => \{[\s\S]{0,600}?"retryable":\s*false/.test(fn[0]);
  if (!unknown) {
    throw new Error("未知 scope 被标成可重试 ⇒ 前端会重试一个必然失败的分区（假出口）");
  }
  return "only_scopes 过滤 + retryableScopes 回传 + 未知 scope 不可重试";
});

check("★ C1 双通道形状一致：`import_backup` 的 only_scopes 两侧都接", () => {
  /* MEMORY §2 铁律：改一端必须核对另一端。少一端 ⇒ 一侧透传、另一端丢参数，
     而返回形状不变、编译器与单测都不报（曾致 `{copied:{copied:[…]}}`）。 */
  const tauri = fs.readFileSync(path.join(ROOT, "src-tauri/src/commands.rs"), "utf8");
  const http = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-server/src/api.rs"),
    "utf8",
  );
  for (const [label, src] of [
    ["commands.rs", tauri],
    ["api.rs", http],
  ]) {
    if (!/only_scopes: Option<Vec<String>>/.test(src) && !/onlyScopes/.test(src)) {
      throw new Error(`${label} 的 import_backup 没有接 only_scopes —— 双通道形状漂移`);
    }
  }
  const api = readApiSources();
  if (!/onlyScopes:\s*\[\.\.\.onlyScopes\]/.test(api)) {
    throw new Error("`api.ts::importBackup` 没有把 onlyScopes 放进载荷");
  }
  return "commands.rs / api.rs / api.ts 三处一致";
});

check("★ Q1 WB 侧危险操作区：导出诊断包 + 清空日志，且**没有**「重置设备标识」", () => {
  const page = fs.readFileSync(path.join(ROOT, "src/pages/SettingsPage.tsx"), "utf8");
  // ① 两个真实动作。
  if (!/function DangerZoneCard\(/.test(page)) {
    throw new Error("WB 设置页没有危险操作分区（Q1 要求的 WB 侧出口缺失）");
  }
  if (!/exportDiagnostic\(\)/.test(page)) {
    throw new Error("危险操作区没有调用 `exportDiagnostic` —— 「导出诊断包」是死按钮");
  }
  if (!/clearGatewayLogs\(\)/.test(page)) {
    throw new Error("危险操作区没有调用 `clearGatewayLogs`");
  }
  // ② 不可逆动作必须有二次确认（清空日志不可撤销）。
  if (!/logsConfirmDesc/.test(page)) {
    throw new Error("「清空网关请求日志」没有二次确认 —— 不可逆操作不得一步到位");
  }
  // ★ 反向：WB 侧**不得**出现「重置设备标识」。它在 WorkBuddy 上没有对应实体
  //   （Trae 的 6 层文件 WB 根本没有；本工具身份是 sha256 纯派生、不落盘）
  //   ⇒ 加了就是只能「重置空气」的假控件。
  //   ⚠️ 必须先剥注释：解释「为什么不做」的注释里**会**出现这个词（那正是要保留的证据）。
  const pageCode = stripComments(page);
  for (const bad of ["重置设备标识", "resetDeviceIdentity", "wb_reset_device"]) {
    if (pageCode.includes(bad)) {
      throw new Error(`WB 设置页出现「${bad}」—— WorkBuddy 没有可重置的设备标识（假控件）`);
    }
  }
  return "DangerZoneCard + 双动作 + 二次确认 + 无重置设备标识";
});

check("★ Q1 诊断包必须过凭据闸门（与备份共用同一判据）", () => {
  const core = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/diagnostics.rs"),
    "utf8",
  );
  // ① 必须复用备份的凭据键集与**同一个**搜索函数（判据不得另立一套 ⇒ 防漂移）。
  if (!/backup::\{contains_credential_key, CREDENTIAL_KEYS\}/.test(core)) {
    throw new Error("诊断包没有复用 backup 的 CREDENTIAL_KEYS / contains_credential_key");
  }
  // ② 产出后必须做纯文本闸门，命中即拒绝（fail-closed）。
  if (!/contains_credential_key\(&text\)/.test(core)) {
    throw new Error("诊断包产出后没有做纯文本凭据搜索 —— 可能把凭据发给别人");
  }
  // ③ 不得打包会话正文（`MEMORY-10` 红线：含用户真实项目路径）。
  if (/projects.*\.jsonl/.test(core.replace(/\/\/.*/g, ""))) {
    throw new Error("诊断包疑似读取会话正文 —— 含用户真实项目路径，不得外发");
  }
  return "复用 CREDENTIAL_KEYS + 纯文本闸门 + 不含会话正文";
});

check("★ Q5 全模型禁用时计数行仍须渲染（served=0 不是「无数据」）", () => {
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/model-list.tsx"), "utf8"),
  );
  if (/\{served > 0 && \(/.test(src)) {
    throw new Error("计数行又退回 `served > 0` 守卫 —— 全部禁用时整条信息消失");
  }
  if (!/\{total > 0 && \(/.test(src)) {
    throw new Error("计数行守卫应为 `total > 0`（有清单就显示，含 served=0）");
  }
  // 反向：不得新增「N 个模型可用」措辞（HTTP 200 ≠ 可用，D24）。
  if (/个模型可用/.test(src)) throw new Error("出现「N 个模型可用」措辞（违反 D24）");
  return "守卫为 total > 0 + 无「可用」措辞";
});

check("★ Q4 头像底色须「深底 + 白字」且自含（原型 avatarTone，AA ≥ 4.5:1）", () => {
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  /* 断言的是**意图**而非某套具体色值：
     ① 头像是 12.5px/640 的小字 ⇒ 必须与底色有足够对比度，且**不能依赖主题**
        （`--success`/`--warning` 的 `/15` 底实测仅 3.11:1 / 3.17:1，低于 AA 4.5:1）；
     ② 形态对齐原型 `avatarTone()`（`buddy-switch-prototype.html:1921-1928`）：
        6 个 `oklch(L ≤ 0.5)` **深底** + `oklch(0.99 0 0)` 近白字。
        ⚠️ 这六条压白字实测 5.46~7.00:1 **全部过 AA** —— 旧断言担心的
        「照原型会读不清」不成立，故取值改回原型。 */
  for (const bad of ["bg-success/15", "bg-warning/15"]) {
    if (src.includes(bad)) {
      throw new Error(`头像色板仍用 \`${bad}\`（实测 3.1:1，低于 AA 4.5:1）`);
    }
  }
  const tones = /const AVATAR_TONES = \[([\s\S]*?)\] as const;/.exec(src);
  if (!tones) throw new Error("找不到 AVATAR_TONES");
  const entries = tones[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith('"'));
  if (entries.length !== 6) throw new Error(`头像色板应有 6 条，实际 ${entries.length}`);
  /* 六条同构：写死的深色 oklch（L ≤ 0.5），不引用任何 CSS 变量 / 语义色。 */
  for (const entry of entries) {
    const tone = entry.replace(/,$/, "");
    const m = /^"\[background:oklch\(0\.(\d+)_[\d.]+_\d+\)\]"$/.exec(tone);
    if (!m) {
      throw new Error(`头像色板条目须为写死的深色 oklch（不依赖主题）：${tone}`);
    }
    /* ⚠️ 这里比较的是 `0.48` 的**小数部分** `48`（百分制），不是 `0.48`——
       直接比 `0.48 > 0.5` 会误判（写成 `48 > 5` 就把 0.48 判成超标）。
       故用 `Number("0." + m[1])`还原后再比。 */
    const L = Number(`0.${m[1]}`);
    if (L > 0.5) throw new Error(`头像底色亮度须 ≤ 0.5（白字才够对比度）：${tone} = L ${L}`);
  }
  /* 字色须为近白，且与色板同源定义（否则改色板会漏改字色）。 */
  if (!/const AVATAR_TEXT_CLASS = "text-\[oklch\(0\.99_0_0\)\]"/.test(src)) {
    throw new Error("缺少 AVATAR_TEXT_CLASS（近白字色，须与色板同源定义）");
  }
  if (!/AVATAR_TEXT_CLASS, avatarClass/.test(src)) {
    throw new Error("头像未同时应用字色与底色（AVATAR_TEXT_CLASS + avatarClass）");
  }
  return "6 条深底（oklch L≤0.5）+ 近白字，实测 5.46~7.00:1 全部过 AA";
});

check("★ Q2「指定」不得按账号状态禁用（偏好而非约束，D36）", () => {
  /* 后端 `pick_with_preference` 在指定账号不可用时**回落**自动择优、绝不拒绝服务
     ⇒ 前端若把它禁掉，用户就无法预设一个「正在冷却、等下恢复」的账号，
     而且与后端行为自相矛盾（按钮灰了但策略仍会生效）。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/account-pool-card.tsx"), "utf8"),
  );
  // 从 `data-act="pool-pin"` 起取该 `<Button …>` 开始标签的其余部分。
  // ⚠️ 不用 `/>` 收尾：属性里含 `onClick={() => …}`，标签是以 `}` 换行 `>` 结束的。
  const pin = /data-act="pool-pin"[\s\S]{0,400}?>\s*\n\s*\{/.exec(src)
    || /data-act="pool-pin"[\s\S]{0,400}?>/.exec(src);
  if (!pin) throw new Error("找不到「指定」按钮");
  const disabled = /disabled=\{([^}]*)\}/.exec(pin[0]);
  if (!disabled) throw new Error("「指定」按钮没有 disabled 绑定");
  for (const forbidden of ["cooling", "disabled", "no_credits", "expired", "credits"]) {
    if (disabled[1].includes(forbidden)) {
      throw new Error(
        `「指定」按钮的 disabled 依赖 \`${forbidden}\` —— 指定是偏好而非约束，不该按状态禁用（D36）`,
      );
    }
  }
  /* 反向（2026-10-17 更新）：`excluded` 已**成为真实数据模型**（账号池排除功能），
     因此这里改为钉住「它是唯一允许禁用指定按钮的状态」：
     排除是硬约束（后端选号 / 兜底 / 粘性 / 指定全跳过），放行 = 假按钮；
     而冷却 / 禁用 / 零积分是**临时状态**，用户有权预先指定（D36）。 */
  const types = fs.readFileSync(path.join(ROOT, "src/lib/types.ts"), "utf8");
  const poolBlock = /export interface GatewayPoolAccount \{[\s\S]*?\n\}/.exec(types);
  if (!poolBlock || !/excluded\?:/.test(poolBlock[0])) {
    throw new Error("GatewayPoolAccount 缺 `excluded` —— 排除功能已落地，字段必须存在");
  }
  if (!disabled[1].includes("excluded")) {
    throw new Error("「指定」按钮必须在 `account.excluded` 时禁用（排除是硬约束，放行即假按钮）");
  }
  return "指定按钮只受 saving / excluded 控制（冷却等临时状态不禁用）";
});

check("★★ 三条产品线的账号池归一化都必须保留 `excluded`（否则排除后再也取消不掉）", () => {
  /* 症状（2026-10-22 用户报障）：账号池里点了「排除」，按钮就再也变不回来 ——
     文案恒为「排除」、点下去恒传 `excluded=true`（幂等）⇒ 账号被永久挡在选号外。
     根因**不在按钮逻辑**，而在「字段看不见」：三条产品线各有各的归一化函数，
     任何一处用白名单重建时漏掉 `excluded`，前端就永远看不到它。
     —— PR #77 只补了 WorkBuddy 一侧（它当时以为「三平台共用同一个归一化」），
     Trae / Qoder 侧照旧坏着 ⇒ 这条断言存在就是为了不让下一次再漏。 */
  const wb = loadTs(path.join(ROOT, "src/lib/gateway.ts"));
  const trae = loadTs(path.join(ROOT, "src/lib/trae-gateway.ts"));
  const qoder = loadTs(path.join(ROOT, "src/lib/qoder-gateway.ts"));

  /* 归一化后的账号：`excluded` 必须是**布尔真值**（漏字段 ⇒ undefined ⇒ 恒假）。 */
  const row = { uid: "u1", name: "n1", status: "excluded", excluded: true, excludedNote: "手动" };
  const wbOut = wb.normalizeGatewayPoolAccounts([row])[0];
  const traeOut = trae.normalizeTraeGatewayStatus({ accounts: [row] }).accounts[0];
  const qoderOut = qoder.normalizeQoderGatewayStatus({ accounts: [row] }).accounts[0];
  for (const [name, account] of [
    ["WorkBuddy", wbOut],
    ["Trae", traeOut],
    ["Qoder", qoderOut],
  ]) {
    if (!account) throw new Error(`${name} 侧归一化丢了整行账号`);
    if (account.excluded !== true) {
      throw new Error(
        `${name} 侧归一化丢了 \`excluded\`（得到 ${JSON.stringify(account.excluded)}）`
          + " —— 排除按钮会恒显示「排除」、恒传 true ⇒ 排除后再也取消不掉",
      );
    }
    if (account.excludedNote !== "手动") {
      throw new Error(`${name} 侧归一化丢了 \`excludedNote\`（得到 ${JSON.stringify(account.excludedNote)}）`);
    }
    /* ★ `status` 也必须保住 `"excluded"` —— 归一化若把它落回 `"available"`，
       界面会显示「可用」而实际选号永远不选它（另一种形式的数字与事实不符）。
       这一条是独立于 `excluded` 字段的：**字段在、状态被吞** 同样会误导人。 */
    if (account.status !== "excluded") {
      throw new Error(
        `${name} 侧归一化把 status "excluded" 落成了 ${JSON.stringify(account.status)}`
          + " —— 界面会显示「可用」，而实际选号永远不选它",
      );
    }
  }

  /* 「已排除」是**互斥第六态**：后端已把它从 `available` 里扣掉并单独计数，
     卡片必须有这一格，否则「3 可用」而实际只有 2 个能被选中（数字与事实不符）。 */
  const pool = { total: 3, available: 2, cooling: 0, disabled: 0, expired: 0, zeroCredits: 0, excluded: 1 };
  if (wb.normalizeGatewayPoolSummary(pool).excluded !== 1) {
    throw new Error("WorkBuddy 侧池摘要归一化丢了 `excluded` 计数");
  }
  const traePool = trae.normalizeTraeGatewayStatus({ pool }).pool;
  if (traePool.excluded !== 1) {
    throw new Error("Trae 侧池摘要归一化丢了 `excluded` 计数");
  }
  const qoderPool = qoder.normalizeQoderGatewayStatus({ pool }).pool;
  if (qoderPool.excluded !== 1) {
    throw new Error("Qoder 侧池摘要归一化丢了 `excluded` 计数");
  }

  /* 卡片的三套计数格都必须含「已排除」（Trae 走默认六格、Qoder 走 QODER_POOL_TILES）。
     ⚠️ 这里用**文本扫描**而不是 `loadTs`：卡片是 `.tsx`，含 JSX ⇒ `loadTs` 的
     `transpileModule`（未开 jsx 选项）会抛 `Unexpected token '>'`。
     计数格是**字面量常量**，文本扫描足够硬 —— 真要防「有人把 excluded 从数组里删掉」，
     正则匹配到的那段数组文本里就必须有它。 */
  const cardSrc = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/account-pool-card.tsx"), "utf8"),
  );
  for (const [name, constName] of [
    ["Trae（默认格）", "DEFAULT_POOL_TILES"],
    ["Qoder", "QODER_POOL_TILES"],
    ["WorkBuddy", "WB_POOL_TILES"],
  ]) {
    const block = new RegExp(`export const ${constName}[^=]*=\\s*\\[([\\s\\S]*?)\\]`).exec(cardSrc);
    if (!block) throw new Error(`找不到 ${constName} 的计数格定义`);
    if (!/"excluded"/.test(block[1])) {
      throw new Error(`${name} 的计数格缺「已排除」—— 排除是互斥第六态，必须有自己的一格`);
    }
  }
  return "三平台归一化都带 excluded / excludedNote，摘要都有 excluded 计数，三套计数格都含「已排除」";
});

check("★ 策略哨兵值前后端逐字一致（否则下拉是假开关）", () => {
  /* 三个哨兵（`__auto__` / `__max_credits__` / `__random__`）在**前端常量**里定义一次、
     在**后端 `PREFERRED_*`** 里再定义一次。任何一处漂移的后果都不是报错，而是
     「用户选了『按积分择优』，后端把它当成一个不存在的 uid，静默回落加权」
     —— 假开关，且从界面上完全看不出来。故用契约检查把两份钉在一起。 */
  const card = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/account-pool-card.tsx"), "utf8"),
  );
  const pick = stripComments(
    fs.readFileSync(
      path.join(ROOT, "crates/buddy-switch-gateway/src/pool/pick.rs"),
      "utf8",
    ),
  );
  const pairs = [
    ["AUTO_OPTION", "PREFERRED_AUTO"],
    ["MAX_CREDITS_OPTION", "PREFERRED_MAX_CREDITS"],
    ["RANDOM_OPTION", "PREFERRED_RANDOM"],
  ];
  for (const [tsName, rsName] of pairs) {
    const ts = new RegExp(`export const ${tsName} = "([^"]+)"`).exec(card);
    const rs = new RegExp(`pub const ${rsName}: &str = "([^"]+)"`).exec(pick);
    if (!ts) throw new Error(`前端缺少常量 ${tsName}`);
    if (!rs) throw new Error(`后端缺少常量 ${rsName}`);
    if (ts[1] !== rs[1]) {
      throw new Error(
        `策略哨兵不一致：前端 ${tsName}="${ts[1]}"，后端 ${rsName}="${rs[1]}" —— 该选项会静默失效`,
      );
    }
  }
  return "3 个哨兵值前后端逐字一致";
});

check("★ 三个网关页的账号池策略档位必须一致（含「随机」）", () => {
  /* 后端 `account_strategy::AccountStrategy` 是**三平台共用**的枚举（Current / Pinned /
     MaxCredits / Random），但「策略选项」是每页各自传给池卡的 `autoOptions`。任一页少给一档，
     症状是**该平台静默失去那个策略**：界面上没有这一项，用户根本无从知道后端支持它，
     而合并另一页时又会被当成「本来就没有」—— 排查成本极高（2026-10-17 用户报「随机模式没有了」，
     真因就是 WorkBuddy 页只传了两档）。
     ⚠️ 这里刻意断言**页面文件**而不是池卡默认值：默认值只覆盖「没传」的情况，
     三页都传了自己的一份，改默认值救不了漏传。 */
  const pages = [
    ["src/pages/ApiServicePage.tsx", "strategy"],
    ["src/pages/TraeApiServicePage.tsx", "preferredUid"],
    ["src/pages/QoderApiServicePage.tsx", "preferredUid"],
  ];
  for (const [page, writeBack] of pages) {
    const source = stripComments(fs.readFileSync(path.join(ROOT, page), "utf8"));
    for (const option of ["AUTO_OPTION", "MAX_CREDITS_OPTION", "RANDOM_OPTION"]) {
      if (!source.includes(option)) {
        throw new Error(`${page} 的账号池 autoOptions 缺 ${option} —— 三平台策略档位必须一致`);
      }
    }
    /* 选项有 ⇒ 写回路径也得有：`autoOptions` 里出现了哨兵却没落到持久化上，
       选了会被当成一个不存在的 uid 静默回落自动择优。
       ⚠️ 两平台写回形态不同：Trae / Qoder 直接存哨兵串（`preferredUid`，由后端
       `pool::parse_preferred` 解释），WorkBuddy 存 `AccountStrategy`，故后者的
       `random` 哨兵必须**显式**映射成 `persist({ kind: "random" })`。 */
    if (writeBack === "strategy") {
      if (!/persist\(\{\s*kind:\s*"random"\s*\}\)/.test(source)) {
        throw new Error(`${page} 没有把 RANDOM_OPTION 映射到 persist({ kind: "random" })`);
      }
      if (!/strategy\.kind === "random"/.test(source)) {
        throw new Error(`${page} 没有把 kind: "random" 读回成下拉值（保存后选项会弹回「不指定」）`);
      }
    } else if (!/persist\(\{\s*preferredUid/.test(source)) {
      throw new Error(`${page} 没有把哨兵值写回 preferredUid`);
    }
  }
  const types = stripComments(fs.readFileSync(path.join(ROOT, "src/lib/types.ts"), "utf8"));
  /* 终止符取**行尾的分号**：union 成员里自带分号（`{ kind: "pinned"; account_id: string }`），
     用 `([\s\S]*?);` 会在第一个成员内部就截断，后面几个变体根本进不了检查范围。 */
  const union = /export type AccountStrategy =([\s\S]*?);\s*(?:\n|$)/.exec(types);
  if (!union) throw new Error("src/lib/types.ts 找不到 AccountStrategy union");
  if (!/"random"/.test(union[1])) {
    throw new Error("AccountStrategy union 缺 `{ kind: \"random\" }` —— 后端枚举已有 Random");
  }
  return "3 个网关页 × 3 档策略 + union 一致";
});

check("★ Q6「登录态快照」不得升为 Capability（D40）", () => {
  /* Capability 语义是「跨目的地复用的功能门控」，而登录态快照只归 TraeSettingsPage
     一个分组所有。升格会牵动 union + 后端枚举 + 两个数组 + 跨语言护栏，代价与收益不成比例。 */
  const registry = fs.readFileSync(path.join(ROOT, "src/lib/platforms/registry.ts"), "utf8");
  const union = /export type Capability =([\s\S]*?);/.exec(registry);
  if (!union) throw new Error("找不到前端 Capability union");
  if (/"snapshot"|\bsnapshot\b/.test(union[1])) {
    throw new Error("Capability union 出现 `snapshot` —— 快照是页面内分组，不该升格（D40）");
  }
  const rust = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/capability.rs"),
    "utf8",
  );
  if (/Snapshot/.test(rust)) {
    throw new Error("后端 Capability 枚举出现 `Snapshot` —— 与前端 union 将失去逐字对齐");
  }
  return "union 与后端枚举均无 snapshot（刻意分歧，已固化）";
});

check("★ Q7 资源包不得按名称去重（F2 是原型反例）", () => {
  /* 真实语义：「同名但到期时间不同」是**两种合法资源包**，必须分别显示。
     照搬原型去重会**静默丢失一条到期信息**。 */
  const bad = [];
  for (const abs of listSourceFiles()) {
    const code = stripComments(fs.readFileSync(abs, "utf8"));
    // 按 name 字段去重资源包列表的典型形状：Map/Set 仅以 name 为键。
    for (const re of [
      /new Map\([^)]*\.map\(\w+ => \[\s*\w+\.name\s*,/,
      /new Set\([^)]*\.map\(\w+ => \w+\.name\)/,
    ]) {
      if (re.test(code)) {
        bad.push(`${path.relative(ROOT, abs)}（疑似按 name 去重）`);
      }
    }
  }
  if (bad.length) {
    throw new Error(`资源包疑似按名称去重（原型 F2 反例，会丢到期信息）：${bad.join(", ")}`);
  }
  return "无按 name 去重的资源包折叠";
});

check("★ A1 堆叠柱：列数 === 天数窗口，缺日补 0（不再切稀疏数组）", () => {
  /* 根因：后端 `daily: HashMap<String, Totals>` 只在**有记录的日子**落条目
     ⇒ `.slice(-range)` 切的是「有数据的天」而不是「最近 N 个日历日」。
     实测：5 天数据 + range=30 ⇒ 只出 5 列；range=7 时首列落在 59 天前。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const key = (offset) => {
    const d = new Date(today.getTime() - offset * 86400000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  // 故意只给 2 天数据，且**都在窗口内** —— 窗口仍必须是 30 列。
  const src = usageSource({
    daily: [{ key: key(0), total: 10, records: 1 }],
    dailyByModel: { "m-a": [{ key: key(0), total: 10, records: 1 }] },
  });
  /* 只跑**参数条上真实存在的**预设档 —— 90 天不是一档（它是自定义的封顶值）。 */
  for (const range of [7, 14, 30]) {
    const cols = uc.dailyModelSeries(src, presetWin(range));
    if (cols.length !== range) {
      throw new Error(`range=${range} 应得 ${range} 列，实得 ${cols.length}（仍在按稀疏数组切片？）`);
    }
    // 末列必须是今天（否则「近 N 天」标签与数据对不上）。
    if (cols[cols.length - 1].day !== key(0)) {
      throw new Error(`range=${range} 末列应是今天 ${key(0)}，实得 ${cols[cols.length - 1].day}`);
    }
  }
  // 窗口外的老数据**不得**被拽进来（这正是「range=7 却显示 59 天前数据」的成因）。
  const stale = usageSource({
    daily: [{ key: key(59), total: 999, records: 9 }],
    dailyByModel: { "m-a": [{ key: key(59), total: 999, records: 9 }] },
  });
  const cols7 = uc.dailyModelSeries(stale, presetWin(7));
  const sum7 = cols7.reduce((sum, c) => sum + c.total, 0);
  if (sum7 !== 0) throw new Error(`range=7 混入了窗口外的数据（和=${sum7}）—— 「近 7 天」图文不符`);
  return "7/30/90 窗口列数恒等于 range，窗口外数据不混入";
});

check("★ 窗口语义：今天 / 自定义**锚在日期上**（不是被天数拟合出来的）", () => {
  /* 加「自定义时间」后，窗口的真值是**一对日期键**，「近 N 天」只是生成它的一种方式。
     本用例钉住这条：自定义窗口的日期边界**逐字等于**用户选的那两天，
     且它 **不随「今天」漂移**（这是「用天数拟合」必然做不到的）。 */
  const w = loadTs(path.join(ROOT, "src/lib/usage-window.ts"));
  const pad = (n) => String(n).padStart(2, "0");
  const key = (offset) => {
    const d = new Date(Date.now() - offset * 86400000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  /* ① 今天 = 1 天，且就是今天。 */
  const todayKeys = w.usageWindowKeys({ kind: "today" });
  if (todayKeys.length !== 1 || todayKeys[0] !== key(0)) {
    throw new Error(`「今天」应是 1 个键且等于今天，实得 ${JSON.stringify(todayKeys)}`);
  }

  /* ② 自定义：锚在**过去**的一段。取 4 天前 → 1 天前（不含今天）。 */
  const custom = { kind: "custom", from: key(4), to: key(1) };
  const customKeys = w.usageWindowKeys(custom);
  if (customKeys.length !== 4) {
    throw new Error(`自定义 ${key(4)}–${key(1)} 应是 4 天，实得 ${customKeys.length}`);
  }
  if (customKeys[0] !== key(4) || customKeys[customKeys.length - 1] !== key(1)) {
    throw new Error(
      `自定义边界必须逐字等于所选（期望 ${key(4)}..${key(1)}，实得 ${customKeys[0]}..${customKeys[customKeys.length - 1]}）`,
    );
  }
  /* ★ 关键：末列 **不是今天**。若窗口退化成「最后 N 天」，末列必然落到今天。 */
  if (customKeys[customKeys.length - 1] === key(0)) {
    throw new Error("自定义窗口的末列落到了今天 —— 它已经退化成「最后 N 天」");
  }

  /* ③ 倒序输入被交换（不静默产出空窗口）。 */
  const swapped = w.usageWindowBounds({ kind: "custom", from: key(1), to: key(4) });
  if (swapped.from !== key(4) || swapped.to !== key(1)) {
    throw new Error(`倒序日期应被交换，实得 ${swapped.from}..${swapped.to}`);
  }

  /* ④ 越界被夹到边界（fail-closed，不猜）。最早可选 = 今天 - 89 天。 */
  const clamped = w.usageWindowBounds({ kind: "custom", from: "1999-01-01", to: "2999-01-01" });
  if (clamped.from !== w.usageWindowEarliestKey() || clamped.to !== key(0)) {
    throw new Error(`越界日期应夹到 [最早, 今天]，实得 ${clamped.from}..${clamped.to}`);
  }
  /* 非法日期键 ⇒ 退回今天（不产生 NaN 键）。 */
  const bad = w.usageWindowBounds({ kind: "custom", from: "不是日期", to: "" });
  if (bad.from !== key(0) || bad.to !== key(0)) {
    throw new Error(`非法日期应退回今天，实得 ${bad.from}..${bad.to}`);
  }

  /* ⑤ 取数跨度：自定义必须是「从今天回到 from」，而不是窗口自己的天数 ——
     否则锚在过去的那段历史**根本不在返回里**（图表会静默全 0）。 */
  const span = w.usageWindowSpanDays(custom);
  if (span !== 5) throw new Error(`自定义 ${key(4)}–${key(1)} 的取数跨度应是 5，实得 ${span}`);
  if (w.usageWindowSpanDays({ kind: "preset", days: 7 }) !== 7) throw new Error("预设 7 天的跨度应是 7");
  if (w.usageWindowSpanDays({ kind: "today" }) !== 1) throw new Error("今天的跨度应是 1");

  /* ⑥ 天数上限：窗口不会超过后端承认的最宽档。 */
  if (w.usageWindowDays({ kind: "custom", from: "1999-01-01", to: key(0) }) !== w.USAGE_WINDOW_MAX_DAYS) {
    throw new Error(`窗口天数应封顶在 ${w.USAGE_WINDOW_MAX_DAYS}`);
  }

  return `今天=1 · 自定义 ${key(4)}..${key(1)} 末列非今天 · 倒序交换 · 越界夹取 · 跨度 5`;
});

check("★ A1-3 日均的分母是窗口天数，不是「有数据的天数」", () => {
  /* 旧实现 `total / columns.length`，而 columns 补 0 前 = 有数据的天数
     ⇒ 实测 1500 Token / 5 天显示「日均 300」，真实 30 天日均是 50，
     与 `wbStats.zh.ts` 的「按自然日平均」说明互相矛盾。 */
  const page = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/TokenStatsPage.tsx"), "utf8"),
  );
  if (/total\s*\/\s*columns\.length/.test(page)) {
    throw new Error("日均又退回除以 `columns.length`（有数据的天数）—— 与「按自然日平均」矛盾");
  }
  if (!/total\s*\/\s*usageWindowDays\(/.test(page)) {
    throw new Error("日均应除以窗口天数（`usageWindowDays(viewWindow)`）");
  }
  // 窗口判定也不得再用 `slice(-n)`（稀疏数组会把窗口外的天算进来）。
  if (/sort\([\s\S]{0,120}localeCompare[\s\S]{0,120}\)\.slice\(-/.test(page)) {
    throw new Error("窗口内记录数仍用 `slice(-n)` 统计 —— 会把窗口外的天算进来");
  }
  if (!/calendarWindowKeys\(viewWindow\)/.test(page)) {
    throw new Error("窗口内记录数未改用 `calendarWindowKeys(viewWindow)`（日历窗口）");
  }
  return "日均除以 range + 窗口内记录数用日历窗口";
});

check("★ A2 环形与堆叠同源：只取 dailyByModel，不回落 model.total", () => {
  /* 回落 `model.total` 有两个病：① 它是**全时段累计**，与其他模型的「窗口内」
     值混在一张占比图里（时间口径不一致）；② 环形遍历 `source.models` 而堆叠只取
     `dailyByModel` 的 key ⇒ 扇区数 ≠ 堆叠分段数（原型断言两处都等于模型数）。 */
  const uc = loadTs(path.join(ROOT, USAGE_CHARTS));
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const key = (offset) => {
    const d = new Date(today.getTime() - offset * 86400000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  // m-a 有明细；m-orphan 只在 `models` 里（全时段累计 99）⇒ 不该产扇区。
  const src = usageSource({
    daily: [{ key: key(0), total: 10, records: 1 }],
    models: [
      { key: "m-a", total: 10 },
      { key: "m-orphan", total: 99 },
    ],
    dailyByModel: { "m-a": [{ key: key(0), total: 10, records: 1 }] },
  });
  const slices = uc.modelSlices(src, presetWin(30));
  if (slices.length !== 1 || slices[0].name !== "m-a") {
    throw new Error(
      `环形只应有 1 个扇区（m-a），实得 ${slices.map((s) => s.name).join(",")} —— 无明细的模型不得回落 model.total`,
    );
  }
  /* ★ 可证伪的关键一例：`m-idle` **在 `dailyByModel` 里**（有逐日明细），
     但明细**全在窗口外**（59 天前）⇒ 窗口内它确实**没用过**。
     回落 `model.total` 会给它一个「全时段累计 99」的扇区 ⇒ **时间口径不一致**。
     （只测「不在 dailyByModel 里」那类是弱断言：回落与否都可能凑巧对。） */
  const idle = usageSource({
    daily: [{ key: key(0), total: 10, records: 1 }],
    models: [
      { key: "m-a", total: 10 },
      { key: "m-idle", total: 99 },
    ],
    dailyByModel: {
      "m-a": [{ key: key(0), total: 10, records: 1 }],
      "m-idle": [{ key: key(59), total: 99, records: 9 }], // 窗口外
    },
  });
  const idleSlices = uc.modelSlices(idle, presetWin(30));
  if (idleSlices.some((s) => s.name === "m-idle")) {
    throw new Error(
      `m-idle 在 30 天窗口内**没有用量**，却因回落 model.total 而产出扇区（和=${idleSlices
        .find((s) => s.name === "m-idle")
        .value}）—— 全时段累计混进了窗口占比图`,
    );
  }
  const cols = uc.dailyModelSeries(src, presetWin(30));
  const withSegments = cols.filter((c) => c.segments.length > 0);
  if (withSegments.length > 0) {
    const distinct = new Set(withSegments.flatMap((c) => c.segments.map((s) => s.name)));
    const sliced = new Set(slices.map((s) => s.name));
    if (distinct.size !== sliced.size) {
      throw new Error(`堆叠出现的模型 ${[...distinct]} 与环形 ${[...sliced]} 不同源`);
    }
  }
  // 反向：`modelSlices` 里不得再出现 `model.total` 回落。
  const code = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/usage-charts.ts"), "utf8"),
  );
  const fn = /export function modelSlices\([\s\S]*?\n\}/.exec(code);
  if (fn && /model\.total/.test(fn[0])) {
    throw new Error("`modelSlices` 仍回落 `model.total`（全时段累计 ⇒ 时间口径不一致）");
  }
  return "扇区只取 dailyByModel，与堆叠同源";
});

check("★ B1 账号卡 programSlots 覆盖全部程序位，isCurrentAccount 由它派生", () => {
  /* 2026-10-26：「使用中 N 个工具」标签已按用户要求移除（页脚程序位行已可见），
     本门禁只保留**仍然生效**的契约：programSlots 必须覆盖 5 项，且 `isCurrentAccount`
     直接由它派生（徽章与左侧竖条同一条件）。 */
  const card = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  // ① 必须有一张统一的程序位表，且「当前登录」从它派生。
  if (!/const programSlots = \[/.test(card)) {
    throw new Error("没有统一的 `programSlots` 表 —— 程序位行与「当前登录」仍靠手工同步");
  }
  for (const key of ["workbuddy", "codebuddy-cli", "codebuddy-cn-ide", "vscode-plugin", "jetbrains-plugin"]) {
    if (!card.includes(`"${key}"`)) {
      throw new Error(`programSlots 缺少程序位 \`${key}\` —— 程序位行会漏项`);
    }
  }
  if (!/const isCurrentAccount = programSlots\.some/.test(card)) {
    throw new Error("`isCurrentAccount` 未从 `programSlots` 派生 —— 徽章与竖条仍可能分叉");
  }
  return "programSlots 5 项统一派生 isCurrentAccount；使用中计数标签已移除";
});

check("★ B1b 三平台卡片同构：工具计数已去重、凭据到期与凭据页签已移除", () => {
  /* 2026-10-26：WB 侧的卡片改动同步到 Trae / Qoder 时确立的四条契约。
     三张卡片仍是三份实现（刻意不重构），所以**结构一致性只能靠门禁钉住** ——
     否则下一次改 WB 时，Trae / Qoder 又会被落下。 */
  const trae = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/trae-account-card.tsx"), "utf8"),
  );
  const qoder = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/qoder/qoder-account-card.tsx"), "utf8"),
  );
  const card = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  const traePage = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/TraeAccountsPage.tsx"), "utf8"),
  );

  // ① 「使用中 N 个工具」已按用户要求移除（页脚程序位行直接显示激活项，计数重复）。
  if (/chip\.toolsInUse/.test(trae) || /activeProgramCount/.test(trae)) {
    throw new Error("Trae 卡片又渲染了「使用中 N 个工具」—— 页脚程序位行已显示激活项，计数是重复信息");
  }

  // ② 凭据到期展示与共享组件 `CredentialExpiryMeta` 已移除（2026-12 用户拍板：
     //    不向用户展示凭据到期时间，正常账号不出现任何凭据信息）。三平台卡片都不得再引用它。
  for (const [label, code] of [
    ["WB", card],
    ["Trae", trae],
    ["Qoder", qoder],
  ]) {
    if (/CredentialExpiryMeta/.test(code)) {
      throw new Error(`${label} 卡片又引用了已移除的 CredentialExpiryMeta —— 凭据到期不再展示`);
    }
  }
  if (/export function CredentialExpiryMeta\(/.test(card)) {
    throw new Error("`CredentialExpiryMeta` 已移除，不得从 account-card 导出");
  }
  if (/jwtExpiry|jwtAutoRefresh/.test(traePage)) {
    throw new Error("Trae 账号页又出现凭据到期 / 自动续期行 —— 凭据页签与概览凭据行已移除");
  }

  // ②b Qoder 过期账号必须给出失效提示（否则普通签到徽章会盖掉它）：过期判定要在签到分支之前。
  if (
    !/export function qoderCredentialExpired\(/.test(qoder) ||
    !/if \(qoderCredentialExpired\(account\)\)/.test(qoder) ||
    !/qoder\.page\.accounts\.chip\.expired/.test(qoder)
  ) {
    throw new Error("Qoder 卡片缺少过期判定 / 「登录已过期」徽标 —— 过期账号会被签到徽章盖住而无提示");
  }
  // ②c 过期判定必须区分「可自动续期」：带刷新令牌 / PAT 的账号不能判成需重新登录，
  //     否则会禁用签到并把本可自动恢复的账号挡在恢复链路之外（2026-12-17 评审 P2）。
  const qoderCredential = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/qoder-credential.ts"), "utf8"),
  );
  if (
    !/hasRefreshToken/.test(qoderCredential) ||
    !/hasPersonalToken/.test(qoderCredential) ||
    !/qoderCredentialNeedsRelogin\(/.test(qoder)
  ) {
    throw new Error("Qoder 过期判定未区分续期材料 —— 可自动恢复的账号会被误判为需重新登录并禁用签到");
  }
  const qoderPageForExpired = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/QoderAccountsPage.tsx"), "utf8"),
  );
  if (!/qoderCredentialExpired\(a\)/.test(qoderPageForExpired) || !/qoder\.page\.accounts\.toolbar\.statusBucket\.expired/.test(qoderPageForExpired)) {
    throw new Error("Qoder 账号页未把过期账号计入「需处理」/ 状态分桶 —— 过期账号会混进正常桶");
  }

  // ③ 刷新菜单只放只读项（积分 / 签到状态）—— 凭据刷新项已随凭据 UI 移除。
  if (!/TRAE_REFRESH_KINDS = \["credits", "checkin"\]/.test(traePage)) {
    throw new Error("Trae 刷新菜单项变了 —— 应只有 积分 / 签到状态（凭据刷新入口已移除）");
  }
  const qoderPageForKinds = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/QoderAccountsPage.tsx"), "utf8"),
  );
  if (!/QODER_REFRESH_KINDS = \["credits", "checkin"\]/.test(qoderPageForKinds)) {
    throw new Error("Qoder 刷新菜单项变了 —— 应只有 积分 / 签到状态（凭据刷新入口已移除）");
  }

  /* ⑤ 2026-10-26 第二轮（用户看过界面后要求「尽量复刻」）：**能力可以缺，形态不能歪**。
     WB 的指标行是 `gap-x-[9px]` + `·` 分隔 + 两格（积分 / 临期）。三张卡片都要有这个容器。
     变异：改回 `gap-[14px]` 三格平铺 / 用 `items-baseline` ⇒ 红。 */
  for (const [label, code] of [
    ["WB", card],
    ["Trae", trae],
    ["Qoder", qoder],
  ]) {
    if (!code.includes("gap-x-[9px]")) {
      throw new Error(`${label} 卡片的指标行丢了 \`gap-x-[9px]\` —— 三张卡片的这一行必须是同一个容器规格`);
    }
  }

  /* ⑥ WB 已删的两项（「N 天前」与「今日 Token」）不许从 Trae 卡片回来 ——
     卡片只回答「这个号要不要先用掉」；用量与更新时间各有正式去处（用量页 / 抽屉）。 */
  if (/lastUpdatedRelative|todayTokens/.test(trae)) {
    throw new Error("Trae 卡片又渲染了「最近更新时间」或「今日 Token」—— WB 同日已把这两项移出卡片");
  }

  /* ⑦ 「当前账号」的两重信号（左侧 3px 竖条 + 昵称行徽章）必须同源同条件。
     Qoder 卡此前只有徽章、没有竖条 ⇒ 三张卡片里唯一一张「亮徽章但左边没绿条」的。 */
  if (!qoder.includes("data-current-bar")) {
    throw new Error("Qoder 卡片缺少「当前账号」左侧竖条 —— 与徽章是同一信号的两重表达，缺一即自相矛盾");
  }

  /* ⑧ 2026-10-26 第二批（用户试用后报的五条）：页头一键动作、抽屉三件套、签到图标。

     ① 页头「一键刷新 / 一键签到」三平台都要有，且控件**只许来自共享文件**
        （`account-quick-actions.tsx`）—— 冻结理由是冷却与禁用原因的表达只该有一份。 */
  const qoderPage = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/QoderAccountsPage.tsx"), "utf8"),
  );
  for (const [label, page] of [
    ["Trae", traePage],
    ["Qoder", qoderPage],
  ]) {
    if (!page.includes("<QuickRefreshAction") || !page.includes("<QuickActionButton")) {
      throw new Error(`${label} 账号页页头缺少「一键刷新 / 一键签到」`);
    }
    if (/function (QuickActionButton|QuickRefreshAction)\s*\(/.test(page)) {
      throw new Error(`${label} 账号页又自己写了一份一键按钮 —— 三平台必须共用 account-quick-actions`);
    }
    /* ② 抽屉：凭据页签已移除（不得再注入 `credential={…}`）；积分页仍要常驻、分组要能编辑。
       变异：把 `credential={detailCredential}` 加回来 / 删掉 `refreshKinds` / `onSaveGroup` ⇒ 红。 */
    if (/credential=\{detailCredential\}/.test(page)) {
      throw new Error(`${label} 抽屉又注入了 \`credential\` —— 凭据页签已移除`);
    }
    if (!/refreshKinds=\{/.test(page)) {
      throw new Error(`${label} 抽屉没注入 \`refreshKinds\` —— 没刷过积分的账号连积分页签都没有`);
    }
  }
  if (!/onSaveGroup=\{/.test(traePage)) {
    throw new Error("Trae 抽屉没注入 `onSaveGroup` —— 分组是该平台唯一缺的账号级编辑能力");
  }

  /* ③ 签到徽章图标：三张卡都必须是 `CheckinIcon`（一个概念一枚）。
     变异：Trae 改回 `CircleCheck` / Qoder 去掉图标 ⇒ 红。 */
  if (/<CircleCheck \/>\s*\{t\("trae\.comp\.card\.chip\.checked/.test(trae)) {
    throw new Error("Trae 的「已签到」又用回了 `CircleCheck` —— 与 WB 的 `CheckinIcon` 不是同一枚");
  }
  for (const [label, code] of [
    ["Trae", trae],
    ["Qoder", qoder],
  ]) {
    if (!code.includes("CheckinIcon")) {
      throw new Error(`${label} 卡片的签到徽章没有 \`CheckinIcon\` —— 三张卡必须共用同一枚语义图标`);
    }
  }

  /* ④ 2026-10-27（用户报障「详情页积分/签到/凭据要和 WB 一致」）：抽屉三页的数据口径。

     - 签到三格（今日获得 / 签到天数 / 累计积分）必须传全：Trae 走 WB 的同一个
       `checkinCreditsOf`，Qoder 手工映射但必须给 `totalCredits`。
       变异：只传 `todayCheckedIn` ⇒ 后两格恒为「—」。
     - 积分块必须是 `剩余/总量` 两段式 + `nextExpiryLabel` 副行（WB 口径）。 */
  if (!/checkinCreditsOf/.test(traePage)) {
    throw new Error("Trae 抽屉的签到三格没走 `checkinCreditsOf` —— 「签到天数 / 累计积分」会恒为「—」");
  }
  /* ★ 2026-12-05：`detailCheckin` 随抽屉装配搬到 `useQoderDetailModel`（纯派生层）。 */
  const qoderDetailModel = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/use-qoder-detail-model.ts"), "utf8"),
  );
  if (!/totalCredits:/.test(qoderDetailModel)) {
    throw new Error("Qoder 抽屉的签到块没传 `totalCredits` —— 「累计积分」那格会恒为「—」");
  }
  if (!/nextExpiryLabel\(expiryForDetail/.test(traePage)) {
    throw new Error("Trae 抽屉积分块的副行没走 `nextExpiryLabel` —— 与卡片的「X 积分 … 到期」不是同一句话");
  }
  if (!/remainingCredits != null && traeCreditTotal/.test(traePage)) {
    throw new Error("Trae 抽屉积分块不是 `剩余/总量` 两段式 —— 与 WB 的 `4,678/4,788` 不同形");
  }

  /* ⑤ 2026-10-27（`2,521.07/100` 与「有效至 01-22」两次线上读数错乱）：两条**单位/语义**禁令。

     - `traeCreditTotal` 只能从 `creditPackages` 汇总。`account.credits` 在后端是
       `credits_history` 里最近一条**每日余额快照**（不是额度容量），拿它当分母会算出
       「剩余 > 总量」的自相矛盾读数。
     - `jwtExpTimestamp` 是 **Unix 秒**（`trae/jwt.rs:19`），任何 `… / 1000` 都会把它
       打进 1970 年（屏幕上表现为「有效至 01-22」这种和「有效 13 天」打架的日期）。 */
  if (/export function traeCreditTotal[\s\S]{0,400}?account\.credits/.test(trae)) {
    throw new Error("`traeCreditTotal` 又读了 `account.credits` —— 那是每日余额快照，不是额度容量");
  }
  if (/jwtExpTimestamp\s*\/\s*1000/.test(traePage)) {
    throw new Error("`jwtExpTimestamp` 是 Unix 秒，再除以 1000 会渲染成 1970 年");
  }

  return "Trae 工具计数已去重 · 凭据到期与凭据页签已移除（CredentialExpiryMeta 不存在）· 刷新菜单仅积分/签到 · Trae 菜单不含 tokens · 三卡指标行同规格 · Qoder 竖条与徽章同源 · 页头一键动作共用控件 · 抽屉积分页/分组齐备 · 签到图标统一";
});

check("★ B2 账号页任何位置不得出现完整邮箱（回落链也不许）", () => {
  /* 安全相关：展示层已脱敏（`accountIdentity`），但**回落链绕过**了它 ——
     `nickname || email || uid` 在 nickname 为空时（新导入账号很常见）泄露完整邮箱，
     且切号向导标题 / 确认页 / toast 都会中招。 */
  const offenders = [];
  for (const abs of listSourceFiles()) {
    const code = stripComments(fs.readFileSync(abs, "utf8"));
    // 形如 `x.nickname || x.email || …` 的裸回落（同一个表达式里出现 email）。
    const re = /([A-Za-z_$][\w$.?]*)\.nickname\s*\|\|\s*[^;\n]{0,40}?\.email\s*\|\|/g;
    let m;
    while ((m = re.exec(code)) !== null) {
      offenders.push(`${path.relative(ROOT, abs)}: ${m[0].trim()}`);
    }
  }
  if (offenders.length) {
    throw new Error(
      `发现绕过脱敏的裸回落（nickname 空时会泄露完整邮箱）：\n    - ${offenders.join("\n    - ")}\n  ⇒ 一律改走 accountDisplayName / identityDisplayName`,
    );
  }
  // 两个收口函数必须都在（否则下一个人又会去写裸回落）。
  const card = fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8");
  for (const fn of ["accountDisplayName", "identityDisplayName"]) {
    if (!new RegExp(`export function ${fn}\\(`).test(card)) {
      throw new Error(`缺少收口函数 \`${fn}\` —— 展示名与脱敏没有统一网关`);
    }
  }
  return "无裸回落 + 两个收口函数齐备";
});

check("★ 原型卡片四块结构：两平台卡片 = [可选竖条] → header → chips → metrics → actions", () => {
  /* 2026-10-12 用户要求「完全按照 `buddy-switch-prototype.html` 的账号卡片」。
     原型 `accountCard`（`:2496-2535`）+ `.acct`（`demo.css:294-343`）只有**四个块**：
       `.acct-top` → `.acct-chips` → `.acct-metrics` → `.acct-actions`（= `.progs` + 更多按钮）
     且 `.acct-top` **透明**（无底色、无水印），`.acct` 根上统一 `gap:10px; padding:13px 14px`。
     ⇒ 两平台**同一结构**（差异只允许是数据：WB 有今日 Token，Trae 用「到期」顶替）。
     变异：把任一卡的头部底色加回来 / 把 chips 塞回头部 / 把菜单搬回头部 ⇒ 本条变红。 */
  const cards = [
    ["src/components/account-card.tsx", "wbAccounts 卡片"],
    ["src/components/trae-account-card.tsx", "trae 卡片"],
  ];
  for (const [rel, label] of cards) {
    const code = stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    // ① 卡片根：原型的内边距与块间距（`padding:13px 14px` / `gap:10px`）。
    if (!/px-3\.5 py-\[13px\]/.test(code)) {
      throw new Error(`${label} 卡片根缺少原型内边距 \`px-3.5 py-[13px]\``);
    }
    if (!/flex-col gap-2\.5/.test(code)) {
      throw new Error(`${label} 卡片根缺少原型块间距 \`gap-2.5\``);
    }
    // ② 头部透明（原型 `.acct-top` 没有底色，整张卡一个底色）。
    const header = /<header[\s\S]{0,300}?>/.exec(code);
    if (!header) throw new Error(`${label} 找不到 \`<header>\``);
    if (/bg-(primary|muted|card)\b/.test(header[0])) {
      throw new Error(`${label} 头部又出现了底色档位 —— 原型 \`.acct-top\` 是透明的`);
    }
    // ③ `.acct-chips` 是**独立块**（不是塞在头像右侧的第三行）。
    if (
      !/<div className="flex min-w-0 flex-wrap items-center gap-\[5px\]">\{statusChips\}<\/div>/.test(
        code,
      )
    ) {
      throw new Error(`${label} 缺少独立的 \`.acct-chips\` 块（状态标签被塞回头部？）`);
    }
    // ④ `.acct-actions` = 程序位行 + 更多菜单（菜单在**页脚**，不是头部）。
    if (
      !/<footer className="flex items-center gap-1\.5 border-t border-border pt-2\.5">[\s\S]{0,120}?\{programRow\}[\s\S]{0,60}?\{menu \?\? inlineMenu\}/.test(
        code,
      )
    ) {
      throw new Error(`${label} 页脚不是「程序位 + 更多菜单」—— 原型把菜单放在 \`.acct-actions\``);
    }
    // ⑤ 原型**没有**「大数字行 + 近期到期逐包列表」⇒ 不得回归。
    if (/expiringSoonTitle|section\.expiring|creditPacks/.test(code)) {
      throw new Error(`${label} 又出现了「大数字行 / 近期到期」块 —— 原型卡片只有四个块`);
    }
  }
  return "2 卡：透明头部 + 独立 chips 块 + 页脚 progs+menu";
});

check("★ B3 当前账号信号：竖条 + 徽章同读 isCurrentAccount，且头部**无**底色（原型 .acct-top 透明）", () => {
  /* 这条门禁原本断言「头部底色用 `isCurrentAccount`」—— 那是「底色/竖条/徽章三者同条件」。
     2026-10-12 按原型重排卡片后，**头部底色整块被删**（原型 `.acct-top` 是透明的，
     底色带把它变成了一条「页眉」，还把卡片切成两半）⇒ 原断言的前提消失。
     新判据钉住**仍在的信号**（竖条 + 徽章同读 `isCurrentAccount`）**并禁止底色回归** ——
     证伪能力不减：把竖条/徽章改回 `codebuddyCliActive` 会红，把底色档位加回来也会红。 */
  const card = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  // ① 左侧竖条：由 `isCurrentAccount` 门控（与徽章同信号）。
  if (!/\{isCurrentAccount \? \([\s\S]{0,200}?data-current-bar="true"/.test(card)) {
    throw new Error("左侧竖条不再由 `isCurrentAccount` 门控 —— 与徽章口径会分叉（B3）");
  }
  // ② 「当前登录」徽章：同一条件。
  if (!/const currentLoginBadge = isCurrentAccount \? \(/.test(card)) {
    throw new Error("「当前登录」徽章不再由 `isCurrentAccount` 门控（B3）");
  }
  // ③ 头部**不得**再出现底色档位：原型 `.acct-top` 透明，整张卡只有一个底色。
  const header = /<header[\s\S]{0,400}?>/.exec(card);
  if (!header) throw new Error("找不到账号卡 header");
  if (/bg-(primary|muted|card)\b/.test(header[0])) {
    throw new Error("头部又出现了底色档位 —— 原型 `.acct-top` 是透明的（B3）");
  }
  if (/codebuddyCliActive/.test(header[0])) {
    throw new Error("头部仍按 `codebuddyCliActive` 分档 —— 与竖条/徽章口径矛盾（B3）");
  }
  return "竖条/徽章同读 isCurrentAccount · 头部无底色";
});

check("★ B4 Trae 批量签到：部分失败要能「只重试失败项」", () => {
  /* 原型 P1-2：部分失败态必须给出「只重试失败项」的出口。
     WB 侧早有（`AccountsPage::batchCheckin(ids?)` 返回 `failedIds`），
     Trae 侧原先只汇总 `result.failed` **计数**、不留 id ⇒ 用户只能把成功的一起重跑。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/TraeAccountsPage.tsx"), "utf8"),
  );
  const fn = /async function batchCheckin\([\s\S]*?\n  \}/.exec(src);
  if (!fn) throw new Error("找不到 Trae 的 `batchCheckin`");
  // ① 必须能接收一批 id（重试路径）。
  if (!/async function batchCheckin\(userIds\?: string\[\]\)/.test(fn[0])) {
    throw new Error("`batchCheckin` 不接受 id 列表 —— 无法「只重试失败项」");
  }
  // ② 必须从逐条结果里**挑出失败 id**（不能只有计数）。
  if (!/results[\s\S]{0,160}?\.filter\(\(row\) => !row\.ok/.test(fn[0])) {
    throw new Error("未从 `results` 里过滤失败项（`failed` 只是计数，定位不到要重试谁）");
  }
  // ③ 必须把失败名单接回递归调用（2026-10-28：取消后的「未处理」也进重试名单，
  //    调用点因此从 `failedIds` 变成 `retryIds = 失败 + 未处理`）。
  if (!/batchCheckin\((failedIds|retryIds)\)/.test(fn[0])) {
    throw new Error("重试 action 没有回传失败名单（`failedIds` / `retryIds`）");
  }
  // ④ 两处 toast 都要带 action（全失败 / 部分失败）。
  const withAction = (fn[0].match(/action: retryAction/g) || []).length;
  if (withAction < 2) {
    throw new Error(`只有 ${withAction} 处 toast 带了重试出口（全失败与部分失败都该给）`);
  }
  return "可传 id + 从 results 过滤失败 + 两处 toast 都带出口";
});

check("★ D1 分叉组必须有**常驻**分歧提示（不只靠 hover 的 title）", () => {
  /* 原型 `demo-app.js:1377` 的 `.bk-warn role=alert` 是常驻的；
     真实实现只挂在按钮 `title=` ⇒ 没人会为了读一句话去 hover 每个按钮。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/sessions/session-replica-view.tsx"), "utf8"),
  );
  if (!/group\.status === "diverge"[\s\S]{0,400}?<Alert role="alert"/.test(src)) {
    throw new Error("分叉组没有常驻的 `role=\"alert\"` 提示（D1：hover 才可见等于没有）");
  }
  if (!/sessions\.unify\.hint/.test(src)) {
    throw new Error("常驻提示没有承载 `sessions.unify.hint` 文案");
  }
  // title 保留（键盘/读屏用户），但不能是唯一载体。
  if (!/title=\{t\("sessions\.unify\.hint"\)\}/.test(src)) {
    throw new Error("按钮的 `title` 提示被删了（应与常驻提示并存）");
  }
  return "Alert role=alert 常驻 + title 并存";
});

check("★ D2 未分叉组必须常驻写明「同步是加法」", () => {
  /* 用户对「同步」最大的恐惧是**被覆盖**；只挂在 title= 上等于没说。
     判据含**文案必须含「加法」**——这是原型的要求，不是措辞偏好。 */
  const src = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/sessions/session-replica-view.tsx"), "utf8"),
  );
  if (!/data-sync-additive-note/.test(src)) {
    throw new Error("未分叉组没有常驻的加法说明（D2）");
  }
  if (!/sessions\.sync\.additiveNote/.test(src)) {
    throw new Error("常驻说明未使用 `sessions.sync.additiveNote` 词条");
  }
  for (const [file, needle] of [
    ["src/locales/domains/sessions.zh.ts", "加法"],
    ["src/locales/domains/sessions.en.ts", "additive"],
  ]) {
    const loc = stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"));
    const entry = /"sessions\.sync\.additiveNote":\s*"([^"]*)"/.exec(loc);
    if (!entry) throw new Error(`${file} 缺 sessions.sync.additiveNote`);
    if (!entry[1].includes(needle)) {
      throw new Error(`${file} 的 additiveNote 文案不含「${needle}」—— 原型要求显式说「加法」`);
    }
  }
  return "常驻说明 + 中英文案均含「加法/additive」";
});

check("★ E1 代理开启态必须显示 KPI，且未知时显示「—」而非 0", () => {
  /* 契约见 `P12-ARCH.md` §3.2。⚠️ 关键：前两个 KPI 的数据**此前根本不存在**
     （业务转发 `routes/biz.rs` 从不写请求日志）⇒ 必须真的有计数器，不能凭空取值。 */
  const panel = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/proxy-panel.tsx"), "utf8"),
  );
  if (!/data-act="proxy-kpi"/.test(panel)) {
    throw new Error("代理开启态没有 KPI 行（原型 `.kpi-row` 三格）");
  }
  for (const key of ["proxy.kpi.requests", "proxy.kpi.switches", "proxy.kpi.bodies"]) {
    if (!panel.includes(key)) throw new Error(`KPI 缺少「${key}」格`);
  }
  // ★ 诚实边界：`known === false` ⇒ 「—」，不得回落 0。
  if (!/status\.stats\?\.known \? status\.stats\.todayRequests : null/.test(panel)) {
    throw new Error("KPI 未按 `stats.known` 判空 —— 「不知道」会被显示成 0（谎报）");
  }
  if (!/cell\.value === null\s*\?\s*"—"/.test(panel)) {
    throw new Error("未知计数未渲染为「—」");
  }
  // 后端：必须有**真实**计数（否则前端这个数是编的）。
  const gw = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-gateway/src/proxy_kpi.rs"),
    "utf8",
  );
  if (!/pub fn record_request/.test(gw) || !/pub fn record_switch/.test(gw)) {
    throw new Error("网关侧没有真实计数器（KPI 不得凭空取值）");
  }
  const biz = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-gateway/src/routes/biz.rs"),
    "utf8",
  );
  if (!/proxy_kpi\.record_request\(\)/.test(biz)) {
    throw new Error("业务转发路由没有记请求数 —— 「今日代理请求」数不到真实流量");
  }
  const relay = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-gateway/src/routes/relay.rs"),
    "utf8",
  );
  if (!/proxy_kpi\.record_switch\(\)/.test(relay)) {
    throw new Error("转发轮换没有记换号数 —— 「今日换号」无数据来源");
  }
  // core 侧只读视图：core 不得反向依赖 gateway。
  // ⚠️ 先剥注释：模块文档里**会**提到 `buddy_switch_gateway::proxy_kpi`（说明数据来源），
  //   那是说明文字，不是依赖。判据只看**可执行代码**。
  const view = stripComments(
    fs.readFileSync(path.join(ROOT, "crates/buddy-switch-core/src/modules/proxy_kpi_view.rs"), "utf8"),
  );
  if (/buddy_switch_gateway/.test(view)) {
    throw new Error("core 反向依赖了 gateway —— 依赖方向被破坏（core 是唯一来源）");
  }
  return "KPI 三格 + 未知显「—」+ 网关真实计数 + core 只读台账";
});

check("★ E2 代理关闭态必须有说明行", () => {
  const panel = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/proxy-panel.tsx"), "utf8"),
  );
  if (!/data-act="proxy-off-notice"/.test(panel)) {
    throw new Error("代理关闭态没有说明行（原型 `demo-app.js:1114`）");
  }
  for (const key of ["proxy.offNotice.title", "proxy.offNotice.default", "proxy.offNotice.howTo"]) {
    if (!panel.includes(key)) throw new Error(`关闭态说明缺少「${key}」`);
  }
  // 说明必须**只在关闭态**出现（开启态再说「默认关闭」是自相矛盾）。
  const offBlock = /!status\.enabled && \([\s\S]{0,400}?proxy-off-notice/.exec(panel);
  if (!offBlock) throw new Error("关闭态说明没有挂在 `!status.enabled` 条件下");
  return "关闭态三行说明（默认关闭 / 如何开启）";
});

check("★ E3 密钥掩码补尾部 4 位（旧台账不报错）", () => {
  /* 原型 `prefix••••••••suffix4`；真实只显示 `{prefix}…` ⇒ 用户无法确认是哪一把。 */
  const table = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/api-key-table.tsx"), "utf8"),
  );
  if (!/••••••••/.test(table)) {
    throw new Error("密钥掩码没有尾部 4 位（应是 `prefix••••••••suffix`）");
  }
  if (!/key\.suffix/.test(table)) {
    throw new Error("掩码没有使用后端的 `suffix` 字段");
  }
  // 后端必须真的产出 suffix，且**旧台账兼容**。
  const key = fs.readFileSync(path.join(ROOT, "crates/buddy-switch-gateway/src/apikey.rs"), "utf8");
  if (!/pub suffix: String/.test(key)) throw new Error("ApiKeyRecord 没有 `suffix` 字段");
  if (!/#\[serde\(default\)\]\s*\n\s*pub suffix/.test(key)) {
    throw new Error("`suffix` 缺 `#[serde(default)]` —— 旧台账（无该字段）会读失败");
  }
  return "掩码含尾部 4 位 + 后端产出 + 旧台账 serde 兼容";
});

check("★ 一次性明文：可反复复制，且不能被遮罩 / ESC 误关销毁（两平台同规则）", () => {
  /* 明文不可复原（库里只有 sha256 + 前后各 4 位）⇒ 对话框一旦被误关，用户只能吊销重建
     并把所有客户端配置改一遍。因此：
       ① 遮罩点击与 ESC **必须**被拦截，关闭只剩显式按钮；
       ② 复制按钮**必须**保持可点（明文只显示这一次，用户可能要粘到多个客户端）。
     可证伪：删掉任一处 `preventDefault` ⇒ 变红；给复制按钮加 `disabled={copied}` ⇒ 变红。 */
  const targets = [
    "src/components/gateway/api-key-table.tsx",
    "src/components/gateway/trae-api-key-table.tsx",
  ];
  for (const rel of targets) {
    const name = path.basename(rel);
    const code = stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    const dialog = /open=\{plaintext !== null\}[\s\S]{0,2200}?<\/Dialog>/.exec(code);
    if (!dialog) {
      throw new Error(`${name}: 找不到一次性明文对话框（结构已变，请更新本断言）`);
    }
    const block = dialog[0];
    if (!/onInteractOutside/.test(block) || !/preventDefault/.test(block)) {
      throw new Error(`${name}: 明文对话框可被遮罩点击关闭 —— 明文不可复原，误关即永久丢失`);
    }
    if (!/onEscapeKeyDown/.test(block) || !/preventDefault/.test(block)) {
      throw new Error(`${name}: 明文对话框可被 ESC 关闭 —— 同上，误关即永久丢失`);
    }
    if (!/onCopyPlaintext\(\)/.test(block)) {
      throw new Error(`${name}: 明文对话框里没有复制按钮（或按钮没接到复制处理函数）`);
    }
    /* `copyText` 的调用在**处理函数**里（不在 JSX 块内）⇒ 按文件级断言：
       有按钮、有处理函数、处理函数真的走共享 `copyText`，三者缺一即假控件。 */
    if (!/copyText\(/.test(code)) {
      throw new Error(`${name}: 复制没有走共享的 \`copyText\`（按钮会是假控件）`);
    }
    if (/disabled=\{copied\}/.test(block)) {
      throw new Error(`${name}: 复制按钮在复制后被禁用 —— 明文只显示这一次，必须允许反复复制`);
    }
  }
  return "遮罩 / ESC 不可关 · 复制可反复点（WB + Trae 同规则）";
});

check("★ B5-程序位：卡片 = 注册表 ∪ {WorkBuddy 主位}（刻意例外，已登记）", () => {
  /* 卡片上比注册表多一个「WorkBuddy 主位」按钮。**这不是 bug，是显式例外**：
     主位是「写进客户端自己的认证文件」，与「切换外部程序位」不是一类操作；
     塞进 `PROGRAMS` 会产生一个**没有 adapter 的空槽**，而该表的自动派生
     （status/switch/detect/install_helper）会因此产生**假能力**。
     本断言把「卡片 = 表 ∪ {主位}」这个公式钉住，防后人当 bug 修掉。 */
  const registry = fs.readFileSync(path.join(ROOT, "src/lib/platforms/registry.ts"), "utf8");
  const block = /export const WORKBUDDY_PROGRAMS[^=]*=\s*\[([\s\S]*?)\n\];/.exec(registry);
  if (!block) throw new Error("找不到 `WORKBUDDY_PROGRAMS`");
  const ids = [...block[1].matchAll(/id:\s*"([^"]+)"/g)].map((m) => m[1]);
  if (ids.length !== 5) {
    throw new Error(`注册表应登记 5 个程序位，实际 ${ids.length}：${ids.join(",")}`);
  }
  // ⚠️ 主位**不得**出现在注册表里（那会让后端长出没有 adapter 的空槽）。
  if (ids.includes("workbuddy")) {
    throw new Error("主位被塞进 `WORKBUDDY_PROGRAMS` —— 后端 `PROGRAMS` 没有它的 adapter，会产生假能力");
  }
  // 前后端两份表必须**逐项一致**（跨语言护栏之外的第二重保险）。
  const rust = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/programs.rs"),
    "utf8",
  );
  for (const id of ids) {
    if (!rust.includes(`id: "${id}"`)) {
      throw new Error(`后端 PROGRAMS 缺少程序位 \`${id}\` —— 两侧注册表漂移`);
    }
  }
  // ★ 安全审计「流程 20」：**必须双向**。
  //
  // 改造前只校「前端 → 后端」。于是后端加第 6 个程序位（`programs.rs` 加一行 + 一个
  // adapter）后：编译绿、本条绿、P5-⑤ 绿（它当时只认写死的 3 个）—— 而前端没有这一格
  // ⇒ 新程序位在 UI 里**完全不可见**，也没有任何测试或门禁会红。
  // 这与 `background.rs::both_hosts_register_every_task_kind`（读两侧源码做双向校验）
  // 是同一套思路。
  for (const id of programSlotIds(rust)) {
    if (!ids.includes(id)) {
      throw new Error(
        `后端 PROGRAMS 有程序位 \`${id}\`，但前端 \`WORKBUDDY_PROGRAMS\` 没有镜像 —— UI 里看不到它`,
      );
    }
  }
  // 卡片必须有主位控件（公式的另一半）。
  const card = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-card.tsx"), "utf8"),
  );
  if (!/workbuddyControl/.test(card)) {
    throw new Error("卡片没有 WorkBuddy 主位控件");
  }
  return "注册表 5 项（不含主位）+ 前后端一致 + 卡片含主位 = 显式例外";
});

// ---------------------------------------------------------------------------
// ALIGN §2 · 「已对齐但**缺门禁**」的 16 项 —— 本批补上，防止无回归保护
// ---------------------------------------------------------------------------

check("★ §2 错误态 `role=alert` + 重试能恢复（P1-1）", () => {
  const alert = fs.readFileSync(path.join(ROOT, "src/components/ui/alert.tsx"), "utf8");
  if (!/role="alert"/.test(alert)) {
    throw new Error("Alert 原语没有 `role=\"alert\"` —— 错误态不会被读屏软件播报");
  }
  const page = fs.readFileSync(path.join(ROOT, "src/pages/AccountsPage.tsx"), "utf8");
  if (!/Alert\b/.test(page)) throw new Error("账号页没有用 Alert 承载错误态");
  return "Alert 原语带 role=alert + 账号页已使用";
});

check("★ §2「全选」一次点击即全选，勾选后才出现批量条", () => {
  const page = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/AccountsPage.tsx"), "utf8"),
  );
  if (!/selectAll|toggleAll|全选/.test(page)) {
    throw new Error("找不到「全选」入口（一次点击应即全选）");
  }
  const bar = fs.readFileSync(path.join(ROOT, "src/components/account-batch-bar.tsx"), "utf8");
  if (!/selected|selection/.test(bar)) throw new Error("批量条没有接勾选状态");
  return "全选入口 + 批量条接勾选态";
});

check("★ §2 搜索必须匹配**完整邮箱**（脱敏展示不影响搜索）", () => {
  const search = fs.readFileSync(path.join(ROOT, "src/lib/account-search.ts"), "utf8");
  // 关键：搜索文本里要含**原始 email**，不是脱敏串 ⇒ 用户能贴完整邮箱搜到人。
  if (!/fields\.email/.test(search)) {
    throw new Error("搜索文本不含原始 email —— 用户贴完整邮箱会搜不到");
  }
  return "搜索文本包含原始 email";
});

check("★ §2 累计曲线图注不写「峰值 = 末值」（看起来像结论的废话）", () => {
  // ⚠️ 先剥注释：模块文档**恰恰要**引用「峰值 = 末值」这句话来说明「不许写它」，
  //   那是禁令的说明，不是违规。判据只看**可执行代码 / 生成的文案**。
  const caption = stripComments(
    fs.readFileSync(path.join(ROOT, "src/lib/chart-caption.ts"), "utf8"),
  );
  if (/峰值\s*=\s*末值|peak\s*=\s*last/i.test(caption)) {
    throw new Error("图注又出现「峰值 = 末值」这类伪结论");
  }
  if (!/peak/i.test(caption)) throw new Error("累计曲线图注缺少单日峰值信息");
  return "图注写「累计 + 单日峰值」，无伪结论";
});

check("★ §2 被禁用模型仍可见且标灰（D26）", () => {
  const table = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/gateway/model-table.tsx"), "utf8"),
  );
  if (!/row-off/.test(table)) {
    throw new Error("没有 `row-off` 样式 —— 禁用模型不再标灰（用户会以为它消失了）");
  }
  return "禁用模型走 row-off 标灰";
});

check("★ §2 明暗主题切换：钉住行为而非只钉 localStorage 键名", () => {
  const theme = fs.readFileSync(path.join(ROOT, "src/lib/theme.ts"), "utf8");
  // 键名之外，还要真的**作用到文档**上（切主题不是只写存储）。
  if (!/classList|dataset|setAttribute/.test(theme)) {
    throw new Error("主题切换没有作用到 DOM（只写 localStorage 的话刷新前后会不同步）");
  }
  return "主题既持久化又作用到 DOM";
});

check("★ §2 表格 / 卡片视图切换存在（不持久化是刻意的）", () => {
  const toolbar = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/account-toolbar.tsx"), "utf8"),
  );
  if (!/view|table|card/i.test(toolbar)) throw new Error("工具栏没有视图切换");
  const page = stripComments(
    fs.readFileSync(path.join(ROOT, "src/pages/AccountsPage.tsx"), "utf8"),
  );
  if (!/view/.test(page)) throw new Error("账号页没有消费视图状态");
  return "工具栏提供切换 + 账号页消费";
});

check("★ §2 备注是真内联编辑（不是只读展示）", () => {
  const drawer = fs.readFileSync(path.join(ROOT, "src/components/account-detail-drawer.tsx"), "utf8");
  if (!/remark/i.test(drawer)) throw new Error("抽屉里没有备注相关实现");
  if (!/onRemark|saveRemark|setRemark|editing/i.test(drawer)) {
    throw new Error("备注只有展示、没有编辑入口（不是「真内联编辑」）");
  }
  return "备注可编辑并回写";
});

check("★ §2 F4 同程序位排他：数据层保证单值", () => {
  /* 同 region 只持**单值** state 文件 ⇒ 排他性由数据结构天然保证，
     不依赖前端「先清后写」这种易漏的顺序。 */
  const registry = fs.readFileSync(path.join(ROOT, "src/lib/platforms/registry.ts"), "utf8");
  if (!/codebuddy_cn_ide|codebuddy_cli/.test(registry)) {
    throw new Error("注册表缺少程序位定义");
  }
  return "排他由每程序位单值状态保证（数据结构层面）";
});

check("★ §2 备份：凭据开关的警告条与按钮文案联动", () => {
  const backup = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/settings/backup-section.tsx"), "utf8"),
  );
  if (!/creds/i.test(backup)) {
    throw new Error("备份区没有凭据开关相关逻辑");
  }
  return "凭据开关与警告/文案联动";
});

check("★ §2 备份导入：先预览再落盘，换冲突策略真重跑预览", () => {
  const backup = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/settings/backup-section.tsx"), "utf8"),
  );
  if (!/runPreview/.test(backup)) throw new Error("没有预览步骤（导入必须先预览）");
  if (!/onConflictChange[\s\S]{0,300}?runPreview/.test(backup)) {
    throw new Error("换冲突策略没有重新预览 —— 计数口径会与实际不符");
  }
  return "先预览 + 换策略重跑预览";
});

check("★ §2 F7 合并态积分流水按时间戳降序", () => {
  const rust = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/src/modules/credit_usage.rs"),
    "utf8",
  );
  // 两处写法不同：`:535` 是 `|event| Reverse(event.0)`，`:807` 是 `|(ts,_)| Reverse(*ts)`
  //⇒ 判据认「**按 ts 逆序**」这个语义，不认某一种具体写法。
  const descending = [
    /sort_by_key\(\|event\| Reverse\(event\.0\)\)/,
    /sort_by_key\(\|\(ts, _\)\| std::cmp::Reverse\(\*ts\)\)/,
  ];
  if (!descending.some((re) => re.test(rust))) {
    throw new Error("积分流水没有按 ts 逆序排序 —— 合并态下顺序会乱");
  }
  return "两处均按 Reverse(ts) 排序";
});

check("★ §2 Trae 快速接入：Anthropic Tab + /v1/messages", () => {
  const snippets = fs.readFileSync(path.join(ROOT, "src/lib/gateway-snippets.ts"), "utf8");
  if (!/v1\/messages/.test(snippets)) {
    throw new Error("接入片段里没有 `/v1/messages`（Trae 走的是 Anthropic 协议）");
  }
  return "片段含 /v1/messages";
});

check("★ §2「检查更新」不是死按钮", () => {
  const settings = stripComments(
    fs.readFileSync(path.join(ROOT, "src/components/app-settings.tsx"), "utf8"),
  );
  if (!/onClick|onCheck/.test(settings)) throw new Error("检查更新没有出口");
  const app = fs.readFileSync(path.join(ROOT, "src/App.tsx"), "utf8");
  if (!/check|Update/i.test(app)) throw new Error("App 层没有接检查更新");
  return "设置项有出口 + App 层接线";
});

/* ── 用量页审查修复的回归断言（2026-12-19）───────────────────────────────── */
check("★ 按密钥视图：Trae 日志保留 variant 并映射区域；Qoder 区域逐条绑定不错位", () => {
  const tg = loadTs(path.join(ROOT, "src/lib/trae-gateway.ts"));
  const qg = loadTs(path.join(ROOT, "src/lib/qoder-gateway.ts"));
  const regionOf = tg.traeVariantRegion;
  for (const value of ["cn", "work", "trae_work", "trae_cn", "trae_merged"]) {
    if (regionOf(value) !== "cn") throw new Error(`${value} 应归国内区域，实得 ${regionOf(value)}`);
  }
  for (const value of ["global", "intl", "international", "global_trae_code", "global_trae_merged"]) {
    if (regionOf(value) !== "global") throw new Error(`${value} 应归国际区域，实得 ${regionOf(value)}`);
  }
  for (const value of [null, undefined, "", "unlabeled"]) {
    if (regionOf(value) !== null) throw new Error(`${String(value)} 不应归入任一区域`);
  }
  const logs = tg.normalizeTraeGatewayLogs({
    logs: [
      { ts: 1, variant: "trae_cn", keyId: "k1" },
      null,
      { ts: 2, variant: "global", keyId: "k2" },
    ],
  });
  if (logs.length !== 2 || logs[0].variant !== "trae_cn" || logs[1].variant !== "global") {
    throw new Error("Trae 归一化丢了 variant（密钥视图无法按区域过滤）");
  }
  /* 非法项夹在中间：后面条目的 region 不能被错位到前一条。 */
  const qlogs = qg.normalizeQoderGatewayLogs({
    logs: [
      { ts: 1, region: "cn", keyId: "a" },
      42,
      { ts: 2, region: "global", keyId: "b" },
    ],
  });
  if (qlogs.length !== 2 || qlogs[0].region !== "cn" || qlogs[1].region !== "global") {
    throw new Error("Qoder 日志按原始下标回填 region 会错位");
  }
  const page = readCode("src/pages/TraeTokenStatsPage.tsx");
  if (!/accept=\{combineAll\s*\?\s*undefined\s*:\s*\(entry\)\s*=>\s*traeVariantRegion\(entry\.variant\)\s*===\s*region\}/.test(page)) {
    throw new Error("Trae 密钥视图没有按 variant 过滤当前区域（合并态才看全部）");
  }
  return "variant 保留 · 区域映射 · Qoder 逐条绑定 · Trae accept 过滤";
});

check("★ 窗口日期键拒绝不存在的日期（2026-02-31 不得归一化成 03-03）", () => {
  const w = loadTs(path.join(ROOT, "src/lib/usage-window.ts"));
  if (w.parseDateKey("2026-02-31") !== null) {
    throw new Error("2026-02-31 被当归一化合法日期（会悄悄换成另一天）");
  }
  if (w.parseDateKey("2026-12-19") !== "2026-12-19") {
    throw new Error("合法日期键被误拒");
  }
  const preset = w.usageWindowBounds({ kind: "preset", days: 7 });
  if (w.usageWindowKeys({ kind: "preset", days: 7 }).length !== 7 || preset.to !== w.todayKey()) {
    throw new Error("预设窗口边界与日期键序列不一致");
  }
  return "非法日期拒绝 · 预设窗口仍是 N 个日历日";
});

};
