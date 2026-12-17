/**
 * 签到状态「旧查询覆盖新写入」的回归（2026-12-15）。
 *
 * 手动签到成功后，先前发出的签到状态查询晚到，不得把「已签到」覆盖回「未签到」；
 * 写入代次前进后，旧快照对应的响应必须被丢弃。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("trae-checkin-stale");

let loaded = null;

async function load() {
  if (!loaded) {
    const mod = await loadModule({ entry: "@/lib/checkin-write-seq" });
    for (const name of [
      "recordCheckinWrite",
      "captureCheckinSeq",
      "isCheckinResponseFresh",
      "filterFreshCheckinEntries",
    ]) {
      assert.equal(typeof mod[name], "function", `checkin-write-seq 缺 ${name}`);
    }
    loaded = mod;
  }
  return loaded;
}

suite.scenario("查询发出后手动签到成功：旧响应被丢弃，不覆盖已签到", async () => {
  const { recordCheckinWrite, captureCheckinSeq, filterFreshCheckinEntries, isCheckinResponseFresh } =
    await load();
  const seq = {};
  const snapshot = captureCheckinSeq(seq, ["u1", "u2"]);

  // 查询在途期间，u1 手动签到成功（写入事实推进代次）。
  recordCheckinWrite(seq, "u1");

  const staleResponse = {
    u1: { ok: true, todayCheckedIn: false },
    u2: { ok: true, todayCheckedIn: true },
  };
  const fresh = filterFreshCheckinEntries(seq, snapshot, staleResponse);
  assert.equal(isCheckinResponseFresh(seq, snapshot, "u1"), false);
  assert.equal(fresh.u1, undefined, "u1 的过期「未签到」结果必须丢弃");
  assert.deepEqual(fresh.u2, { ok: true, todayCheckedIn: true }, "未被取代的账号照常合并");
});

suite.scenario("写入之后新发起的查询属于当前代次，应被接受", async () => {
  const { recordCheckinWrite, captureCheckinSeq, filterFreshCheckinEntries, isCheckinResponseFresh } =
    await load();
  const seq = {};
  recordCheckinWrite(seq, "u1");
  const snapshot = captureCheckinSeq(seq, ["u1"]);
  recordCheckinWrite(seq, "u2"); // 别的账号写入不影响 u1

  const fresh = filterFreshCheckinEntries(seq, snapshot, {
    u1: { ok: true, todayCheckedIn: true },
  });
  assert.equal(isCheckinResponseFresh(seq, snapshot, "u1"), true);
  assert.equal(fresh.u1?.todayCheckedIn, true);
});

export default suite;
