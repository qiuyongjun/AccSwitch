/**
 * Trae「同步积分」结果判定的回归（2026-12-15）。
 *
 * 批量刷新接口在全部账号失败时仍正常返回（`refreshed=0, failed=N`），
 * 不能只要 Promise 没 reject 就提示成功。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("trae-credits-refresh");

let summarize = null;

async function load() {
  if (!summarize) {
    const mod = await loadModule({ entry: "@/lib/trae-credit-refresh" });
    assert.equal(typeof mod.summarizeTraeCreditRefresh, "function");
    summarize = mod.summarizeTraeCreditRefresh;
  }
  return summarize;
}

suite.scenario("所有账号同步失败 ⇒ fail，并带出首个失败原因", async () => {
  const summarizeTraeCreditRefresh = await load();
  const outcome = summarizeTraeCreditRefresh([
    {
      ok: true,
      report: {
        scope: "all",
        refreshed: 0,
        total: 3,
        failed: 3,
        failures: [
          { userId: "u1", error: "401 Unauthorized" },
          { userId: "u2", error: "401 Unauthorized" },
        ],
      },
    },
  ]);
  assert.equal(outcome.level, "fail");
  assert.equal(outcome.ok, 0);
  assert.equal(outcome.failed, 3);
  assert.equal(outcome.error, "401 Unauthorized");
});

suite.scenario("部分成功部分失败 ⇒ partial，并给出成功 / 失败数量", async () => {
  const summarizeTraeCreditRefresh = await load();
  const outcome = summarizeTraeCreditRefresh([
    { ok: true, report: { refreshed: 2, total: 3, failed: 1, failures: [{ error: "expired" }] } },
    { ok: true, report: { refreshed: 1, total: 1, failed: 0 } },
  ]);
  assert.equal(outcome.level, "partial");
  assert.equal(outcome.ok, 3);
  assert.equal(outcome.failed, 1);
  assert.equal(outcome.error, "expired");
});

suite.scenario("全部成功 ⇒ ok；缺失 failed 字段时按 total - refreshed 推导", async () => {
  const summarizeTraeCreditRefresh = await load();
  const okOutcome = summarizeTraeCreditRefresh([
    { ok: true, report: { refreshed: 2, total: 2, failed: 0 } },
  ]);
  assert.deepEqual(okOutcome, { level: "ok", ok: 2, failed: 0, rejected: 0 });

  const derived = summarizeTraeCreditRefresh([
    { ok: true, report: { refreshed: 0, total: 2 } },
  ]);
  assert.equal(derived.level, "fail", "total=2 / refreshed=0 必须判失败");
  assert.equal(derived.failed, 2);

  const countLess = summarizeTraeCreditRefresh([{ ok: true, report: { refreshed: 0 } }]);
  assert.equal(countLess.level, "fail", "连 counts 都没有且一个未刷新成功 ⇒ 不得报成功");
});

suite.scenario("区域请求 reject：全部失败 ⇒ fail；有成功区域 ⇒ partial", async () => {
  const summarizeTraeCreditRefresh = await load();
  const allRejected = summarizeTraeCreditRefresh([{ ok: false, error: "network down" }]);
  assert.equal(allRejected.level, "fail");
  assert.equal(allRejected.error, "network down");

  const mixed = summarizeTraeCreditRefresh([
    { ok: true, report: { refreshed: 2, total: 2, failed: 0 } },
    { ok: false, error: "timeout" },
  ]);
  assert.equal(mixed.level, "partial");
  assert.equal(mixed.ok, 2);
  assert.equal(mixed.failed, 0);
  assert.equal(mixed.rejected, 1, "被拒绝的区域单独计数，不得让提示看起来没有失败");
  assert.equal(mixed.error, "timeout");

  const allFailedPlusRejected = summarizeTraeCreditRefresh([
    { ok: true, report: { refreshed: 0, total: 2, failed: 2 } },
    { ok: false, error: "timeout" },
  ]);
  assert.equal(
    allFailedPlusRejected.level,
    "fail",
    "没有任何账号成功（即使 fulfilled 区域全部失败）⇒ 必须是 fail 而不是 partial",
  );
  assert.equal(allFailedPlusRejected.ok, 0);
  assert.equal(allFailedPlusRejected.failed, 2);
  assert.equal(allFailedPlusRejected.rejected, 1);
  assert.equal(allFailedPlusRejected.error, "timeout");
});

export default suite;
