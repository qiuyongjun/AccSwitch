/**
 * 签到状态批量查询分片的回归（2026-12-15）。
 *
 * 后端单次最多处理 50 个账号、超出部分静默截断；超过 50 个账号时必须自动分批，
 * 不允许后面的账号永远拿不到签到状态。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("checkin-batch");

let loaded = null;

async function load() {
  if (!loaded) {
    const mod = await loadModule({ entry: "@/lib/checkin-status-batch" });
    assert.equal(mod.CHECKIN_STATUS_BATCH_SIZE, 50, "分片上限必须与后端一致（50）");
    assert.equal(typeof mod.chunkCheckinIds, "function");
    assert.equal(typeof mod.fetchCheckinStatusMapInBatches, "function");
    loaded = mod;
  }
  return loaded;
}

suite.scenario("超过 50 个账号自动分批：120 → 50 / 50 / 20，顺序不丢", async () => {
  const { chunkCheckinIds } = await load();
  const ids = Array.from({ length: 120 }, (_, index) => `u${index + 1}`);
  const batches = chunkCheckinIds(ids);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [50, 50, 20],
  );
  assert.deepEqual(batches.flat(), ids, "分批不得丢账号或改顺序");
  assert.deepEqual(chunkCheckinIds([]), []);
  assert.equal(chunkCheckinIds(Array.from({ length: 50 }, (_, i) => `a${i}`)).length, 1);
});

suite.scenario("分批请求后合并全部账号的签到状态", async () => {
  const { fetchCheckinStatusMapInBatches } = await load();
  const ids = Array.from({ length: 115 }, (_, index) => `u${index + 1}`);
  const calledWith = [];
  const map = await fetchCheckinStatusMapInBatches(ids, async (batch) => {
    calledWith.push(batch);
    const result = {};
    for (const uid of batch) result[uid] = { ok: true, todayCheckedIn: true };
    return result;
  });
  assert.deepEqual(
    calledWith.map((batch) => batch.length),
    [50, 50, 15],
    "每次请求都不得超过 50 个账号",
  );
  assert.equal(Object.keys(map).length, 115, "后面批次的账号也必须合并进结果");
  assert.equal(map.u115?.ok, true, "第 115 个账号不能因截断丢失");
});

export default suite;
