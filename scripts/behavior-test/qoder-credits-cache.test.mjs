/**
 * Qoder 整区额度视图共享缓存（账号页 ↔ 积分页）的行为基线。
 *
 * 2026-12-22 统一积分新鲜度契约：两个页面取同一条 `qoder_credits(scope)`，
 * 共用 `stores/resources` 的同一把键。要钉住的性质：
 *
 * 1. 统一 TTL 内第二次整区取数直接复用（不重复打上游）；
 * 2. `force` 绕过共享缓存（控制器强制回读要拿新值）；
 * 3. 超过统一 TTL 后缓存失效、重新请求；
 * 4. 部分刷新调用 `invalidate` 后下一次取数必须重新请求；
 * 5. 不同作用域互不复用。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("qoder-credits-cache");

async function loadCache() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-switch-qoder-credits-"));
  const apiStub = path.join(workDir, "api.mjs");
  fs.writeFileSync(
    apiStub,
    `
      export async function qoderCredits(scope) {
        const stub = globalThis.__qoderCreditsStub;
        if (typeof stub !== "function") throw new Error("未注入 qoderCredits 桩");
        return stub(scope);
      }
    `,
    "utf8",
  );
  try {
    const module = await loadModule({
      entry: "@/lib/qoder-credits-cache",
      stubs: { "@/lib/api": apiStub },
    });
    for (const name of [
      "fetchQoderCreditsView",
      "peekFreshQoderCreditsView",
      "writeQoderCreditsView",
      "invalidateQoderCreditsView",
    ]) {
      assert.equal(typeof module[name], "function", `未导出 ${name}`);
    }
    return module;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

function view(scope, remaining) {
  return {
    region: scope,
    summary: { okAccounts: 1, failedAccounts: 0, remaining, total: 10 },
    accounts: [{ uid: "a1", ok: true, remaining }],
  };
}

suite.scenario("整区取数共用缓存：TTL 内复用、force 绕过、按作用域隔离", async () => {
  const mod = await loadCache();
  const calls = [];
  globalThis.__qoderCreditsStub = async (scope) => {
    calls.push(scope);
    return view(scope, 10 * calls.length);
  };
  try {
    const first = await mod.fetchQoderCreditsView("qoder-cn");
    const second = await mod.fetchQoderCreditsView("qoder-cn");
    assert.equal(calls.length, 1, "统一 TTL 内第二次整区取数必须复用共享缓存");
    assert.equal(second, first, "复用应返回同一份视图对象");

    const forced = await mod.fetchQoderCreditsView("qoder-cn", { force: true });
    assert.equal(calls.length, 2, "force 必须绕过共享缓存（控制器强制回读要拿新值）");
    assert.equal(forced.accounts[0].remaining, 20);

    const globalView = await mod.fetchQoderCreditsView("qoder-global");
    assert.equal(calls.length, 3, "不同作用域不得互相复用视图");
    assert.equal(globalView.region, "qoder-global");

    mod.invalidateQoderCreditsView("qoder-cn");
    assert.equal(mod.peekFreshQoderCreditsView("qoder-cn"), null, "作废后不得再读到旧视图");
    await mod.fetchQoderCreditsView("qoder-cn");
    assert.equal(calls.length, 4, "作废后下一次整区取数必须重新请求");
  } finally {
    delete globalThis.__qoderCreditsStub;
  }
});

suite.scenario("超过统一积分 TTL 后共享缓存失效", async () => {
  const mod = await loadCache();
  let count = 0;
  globalThis.__qoderCreditsStub = async (scope) => {
    count += 1;
    return view(scope, count);
  };
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await mod.fetchQoderCreditsView("qoder-cn");
    now += 15 * 60 * 1000; // 恰好到统一 TTL（`>=` 视为过期，与 WorkBuddy 闸门一致）
    await mod.fetchQoderCreditsView("qoder-cn");
    assert.equal(count, 2, "到达统一积分 TTL 后共享缓存必须失效并重新请求上游");
  } finally {
    Date.now = realNow;
    delete globalThis.__qoderCreditsStub;
  }
});

export default suite;
