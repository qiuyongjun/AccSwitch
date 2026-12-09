#!/usr/bin/env node
/**
 * 账号页性能采样（E08）。
 *
 * ## 测什么 / 不测什么
 *
 * 用**生产构建**（`vite build`）+ 无头 Chromium 的 CDP 跑真实页面，`/api/*` 由本脚本
 * 用合成数据拦截返回。因此它测的是**前端渲染与请求编排**（账号数 → 卡片数 → 首屏、
 * 请求数、堆占用），**不含** Tauri IPC、Rust 侧耗时与真实上游延迟。
 *
 * 这正对应 E05 的改造面（Qoder 账号页的数据编排），也让「改造前 / 改造后」能用
 * 同一份数据、同一台机器对比。真实客户端的手工采样另见开发指南，两者不得混为一谈。
 *
 * ## 为什么不用 puppeteer / playwright
 *
 * 只为一次采样引入浏览器自动化依赖不划算。Node 22 自带 WebSocket，CDP 协议本身
 * 是 JSON，够用；脚本也不新增任何依赖。
 *
 * ## 用法
 *
 * ```bash
 * # 1) 构建到临时目录（不碰 dist，避免触发批量删除护栏）
 * npx vite build --outDir "%TEMP%/acc-perf-dist"
 * # 2) 起预览服务
 * npx vite preview --outDir "%TEMP%/acc-perf-dist" --port 4173 --strictPort
 * # 3) 采样
 * npm run perf:accounts -- --counts 10,50,100 --runs 3 \
 *   --out scripts/perf/baselines/qoder-accounts-2026-12-09.json
 * ```
 *
 * 没有预览服务时脚本会**直接报错退出**，不会拿错误页当基线。
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { responseForPath } from "./account-fixtures.mjs";

const args = parseArgs(process.argv.slice(2));
const baseUrl = (args.url ?? "http://localhost:4173").replace(/\/$/, "");
const route = args.route ?? "/s/qoder-cn/accounts";
const counts = (args.counts ?? "10,50,100")
  .split(",")
  .map((value) => Number.parseInt(value.trim(), 10))
  .filter((value) => Number.isInteger(value) && value > 0);
const runs = Number.parseInt(args.runs ?? "3", 10);
const settleMs = Number.parseInt(args.settle ?? "1200", 10);

if (counts.length === 0) fail("--counts 需要正整数，例如 10,50,100");
if (!Number.isInteger(runs) || runs < 1) fail("--runs 需要 ≥1 的整数");

const commit = tryRun("git", ["rev-parse", "--short", "HEAD"]) ?? "unknown";
const startedAt = new Date().toISOString();

await assertReachable(baseUrl);

const browser = await launchBrowser(args.browser);
const results = [];

try {
  // 预热一次并丢弃：第一个标签页要付「模块解析 + 代码缓存」的冷启动成本，
  // 直接计入最小的账号数会让 10 与 100 不可比（实测 FCP 差 40ms 以上）。
  await sampleOnce({ count: counts[0] }).catch(() => {});

  for (const count of counts) {
    for (let run = 1; run <= runs; run += 1) {
      const sample = await sampleOnce({ count });
      results.push({ count, run, ...sample });
      process.stdout.write(
        `  count=${String(count).padStart(3)} run=${run}  ` +
          `fcp=${fmt(sample.fcp)}ms dcl=${fmt(sample.dcl)}ms lcp=${fmt(sample.lcp)}ms ` +
          `requests=${sample.apiRequests} heap=${fmt(sample.heapMb)}MB ` +
          `rendered=${sample.rendered}/${count} errors=${sample.consoleErrors}\n`,
      );
    }
  }
} finally {
  browser.stop();
}

const medians = new Map();
for (const count of counts) {
  const group = results.filter((item) => item.count === count);
  medians.set(count, {
    fcp: median(group.map((item) => item.fcp)),
    dcl: median(group.map((item) => item.dcl)),
    lcp: median(group.map((item) => item.lcp)),
    apiRequests: median(group.map((item) => item.apiRequests)),
    // 堆保留一位小数：7.5 与 8 的差别正是「有没有多挂一代快照」的线索。
    heapMb: round1(medianRaw(group.map((item) => item.heapMb))),
    rendered: median(group.map((item) => item.rendered)),
  });
}

const record = {
  schema: 1,
  recordedAt: startedAt,
  commit,
  mode: "webui-production-build + cdp-api-interception",
  note: "仅前端渲染与请求编排；不含 Tauri IPC、Rust 侧耗时与真实上游",
  url: `${baseUrl}${route}`,
  viewport: { width: 1440, height: 980 },
  runs,
  settleMs,
  platform: process.platform,
  node: process.version,
  browser: browser.version,
  unknownApi: [...browser.unknownApi].sort(),
  samples: results,
  medians: Object.fromEntries(
    [...medians.entries()].map(([count, value]) => [String(count), value]),
  ),
};

printTable(medians, counts);

const underRendered = results.filter((item) => item.rendered < item.count);
if (underRendered.length > 0) {
  console.log(
    `\n⚠️ 有 ${underRendered.length} 次采样未把全部合成账号渲染出来（渲染数 < 账号数）。` +
      "这些数字只能说明「加载完成」，不能当作账号页渲染基线。",
  );
}

if (args.out) {
  const outPath = path.resolve(process.cwd(), args.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  console.log(`\n记录已写入 ${path.relative(process.cwd(), outPath)}`);
}

if (browser.unknownApi.size > 0) {
  console.log(
    `\n⚠️ 未提供合成数据、返回 {} 的接口：${[...browser.unknownApi].join(", ")}\n` +
      "   若页面因此进入错误态，先补齐 account-fixtures.mjs 再采信数字。",
  );
}

// ---------------------------------------------------------------------------

/** 一次采样：新标签页 → 装拦截与画布观测 → 导航 → 等稳定 → 取指标。 */
async function sampleOnce({ count }) {
  const target = await browser.newPage();
  const cdp = await connect(target.webSocketDebuggerUrl);
  try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");
    await cdp.send("Performance.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1440,
      height: 980,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const unknown = new Set();
    let apiRequests = 0;
    let consoleErrors = 0;
    const firstErrors = [];

    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/*" }] });
    cdp.on("Fetch.requestPaused", (params) => {
      const url = new URL(params.request.url);
      const { body, matched } = responseForPath(url.pathname, { count });
      apiRequests += 1;
      if (!matched) {
        unknown.add(url.pathname);
        browser.unknownApi.add(url.pathname);
      }
      void cdp
        .send("Fetch.fulfillRequest", {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "Content-Type", value: "application/json; charset=utf-8" },
            { name: "Cache-Control", value: "no-store" },
          ],
          body: Buffer.from(JSON.stringify(body)).toString("base64"),
        })
        .catch(() => {});
    });

    cdp.on("Runtime.exceptionThrown", (params) => {
      consoleErrors += 1;
      if (firstErrors.length < 3) {
        firstErrors.push(params.exceptionDetails?.text ?? "exception");
      }
    });
    cdp.on("Runtime.consoleAPICalled", (params) => {
      if (params.type !== "error") return;
      consoleErrors += 1;
      if (firstErrors.length < 3) {
        firstErrors.push(params.args?.map((item) => item.value ?? item.description).join(" "));
      }
    });

    // 画布指标要在页面脚本之前注入：FCP / LCP 是「渲染出来」的直接证据。
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.__perf = { fcp: null, lcp: null };
try { new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.name === "first-contentful-paint") window.__perf.fcp = e.startTime; }).observe({ type: "paint", buffered: true }); } catch {}
try { new PerformanceObserver((list) => { const es = list.getEntries(); if (es.length) window.__perf.lcp = es[es.length - 1].startTime; }).observe({ type: "largest-contentful-paint", buffered: true }); } catch {}`,
    });

    const loaded = cdp.waitFor("Page.loadEventFired", 15_000);
    await cdp.send("Page.navigate", { url: `${baseUrl}${route}` });
    await loaded;
    await sleep(settleMs);

    // `rendered` = 合成昵称在可见文本里的出现次数 = 真正渲染出来的账号数。
    // 用昵称而不是 name：列表显示昵称，name 只进 aria / tooltip。缺了这项，
    // FCP 好看可能只是因为页面停在空态。
    const { result } = await cdp.send("Runtime.evaluate", {
      expression: `(() => {
        const nav = performance.getEntriesByType("navigation")[0] || {};
        const perf = window.__perf || {};
        return {
          fcp: perf.fcp ?? null,
          lcp: perf.lcp ?? null,
          dcl: nav.domContentLoadedEventEnd || 0,
          load: nav.loadEventEnd || 0,
          bodyText: document.body ? document.body.innerText.length : 0,
          rendered: (document.body ? document.body.innerText.match(/合成账号/g) : null)?.length ?? 0,
        };
      })()`,
      returnByValue: true,
    });
    await cdp.send("Runtime.evaluate", { expression: "window.gc && window.gc()" }).catch(() => {});
    await sleep(100);
    const metrics = await cdp.send("Performance.getMetrics");
    const heap = metricValue(metrics, "JSHeapUsedSize");

    return {
      fcp: result.value.fcp,
      lcp: result.value.lcp,
      dcl: Math.round(result.value.dcl),
      load: Math.round(result.value.load),
      bodyText: result.value.bodyText,
      rendered: result.value.rendered,
      heapMb: heap === null ? null : Math.round((heap / 1024 / 1024) * 10) / 10,
      apiRequests,
      consoleErrors,
      firstErrors,
    };
  } finally {
    await cdp.close();
    await browser.closePage(target.id);
  }
}

/** 极简 CDP 客户端（单标签页 WebSocket）。 */
async function connect(wsUrl) {
  const socket = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const waiters = new Map();

  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error(`CDP 连接失败：${wsUrl}`));
  });

  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`));
      else entry.resolve(message.result ?? {});
      return;
    }
    const list = waiters.get(message.method);
    if (!list?.length) return;
    const waiter = list.shift();
    waiter.resolve(message.params ?? {});
  };

  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject, method });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, handler) {
      socket.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.method === method) handler(message.params ?? {});
      });
    },
    waitFor(method, timeoutMs) {
      return new Promise((resolve, reject) => {
        const list = waiters.get(method) ?? [];
        const timer = setTimeout(() => reject(new Error(`等待 ${method} 超时`)), timeoutMs);
        list.push({
          resolve: (params) => {
            clearTimeout(timer);
            resolve(params);
          },
        });
        waiters.set(method, list);
      });
    },
    async close() {
      try {
        socket.close();
      } catch {
        // 已断开
      }
    },
  };
}

/** 启动无头 Chromium，返回页面管理接口。 */
async function launchBrowser(explicitPath) {
  const executable = pickBrowser(explicitPath);
  if (!executable) {
    fail(
      "找不到 Chrome / Edge。请用 --browser 指定可执行文件，或设置 PERF_BROWSER 环境变量。",
    );
  }

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "acc-perf-profile-"));
  const port = 9300 + Math.floor(Math.random() * 400);
  const child = spawn(
    executable,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      // 暴露 gc()：采样前强制回收，避免把未回收的临时对象算进堆占用
      //（否则 50 与 100 个账号的读数会因 GC 时机不同而失去可比性）。
      "--js-flags=--expose-gc",
      // Edge 会先起一个「兼容层」进程再转交真正的浏览器；不加这条时
      // spawn 返回的 child 立即 exit(0)，而浏览器仍在后台跑（kill 也杀不到）。
      "--edge-skip-compat-layer-relaunch",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const version = await waitForVersion(port, child);
  const unknownApi = new Set();

  return {
    version: version.Browser ?? "unknown",
    unknownApi,
    async newPage() {
      const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
        method: "PUT",
      });
      if (!response.ok) throw new Error(`创建标签页失败：HTTP ${response.status}`);
      return await response.json();
    },
    async closePage(targetId) {
      await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`).catch(() => {});
    },
    stop() {
      try {
        child.kill();
      } catch {
        // 已退出
      }
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {
        // Windows 上偶发占用：留待系统临时目录清理
      }
    },
  };
}

function pickBrowser(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.PERF_BROWSER,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
  ].filter(Boolean);
  return candidates.find((candidate) => !candidate.includes("/") || fs.existsSync(candidate)) ?? null;
}

async function waitForVersion(port, child) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch {
      // 还没起来
    }
    await sleep(100);
  }
  if (child.exitCode !== null) {
    fail(
      `无头浏览器退出了（exit=${child.exitCode}）且未开放 CDP 端口。` +
        "请确认 --browser 指向 Chrome / Edge 的可执行文件。",
    );
  }
  fail("无头浏览器未在 10s 内开放 CDP 端口");
}

async function assertReachable(url) {
  try {
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) throw new Error(String(response.status));
  } catch (error) {
    fail(
      `访问不到 ${url}（${error.message}）。先构建并启动预览服务：\n` +
        "  npx vite build --outDir <临时目录>\n" +
        "  npx vite preview --outDir <临时目录> --port 4173 --strictPort",
    );
  }
}

function metricValue(metrics, name) {
  const found = metrics.metrics?.find((item) => item.name === name);
  return found ? found.value : null;
}

function median(values) {
  const raw = medianRaw(values);
  return raw === null ? null : Math.round(raw);
}

function medianRaw(values) {
  const numbers = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  const mid = Math.floor(numbers.length / 2);
  return numbers.length % 2 === 0 ? (numbers[mid - 1] + numbers[mid]) / 2 : numbers[mid];
}

function round1(value) {
  return value === null ? null : Math.round(value * 10) / 10;
}

function printTable(medians, order) {
  console.log("\n| 账号数 | FCP(ms) | DCL(ms) | LCP(ms) | API 请求 | JS 堆(MB) | 渲染账号数 |");
  console.log("|--:|--:|--:|--:|--:|--:|--:|");
  for (const count of order) {
    const row = medians.get(count);
    console.log(
      `| ${count} | ${fmt(row.fcp)} | ${fmt(row.dcl)} | ${fmt(row.lcp)} | ${fmt(row.apiRequests)} | ${fmt(row.heapMb)} | ${fmt(row.rendered)} |`,
    );
  }
}

function fmt(value) {
  return value === null || value === undefined ? "—" : String(value);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      parsed[key] = true;
    } else {
      parsed[key] = value;
      index += 1;
    }
  }
  return parsed;
}

function tryRun(command, argv) {
  try {
    return execFileSync(command, argv, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
