/**
 * 备份「恢复失败后重试」的回归（2026-12-15）。
 *
 * ## 钉住的问题
 *
 * 先选备份文件 A 预览，再恢复自动备份 B 部分失败；点「重试失败项」曾复用导入面板的
 * `fileTextRef`（A）并调 `importBackup` ⇒ 实际重新导入了 A。修复后重试按**本次操作来源**
 * 还原：导入用本次文本，恢复用本次备份文件名且只重试失败 scope。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("backup-restore-retry");

let loaded = null;

async function load() {
  if (!loaded) {
    const retry = await loadModule({ entry: "@/lib/backup-retry" });
    const store = await loadModule({ entry: "@/stores/backup" });
    for (const name of ["resolveBackupRetry", "backupApplyOutcome"]) {
      assert.equal(typeof retry[name], "function", `backup-retry 缺 ${name}`);
    }
    for (const name of ["setResultOrigin", "setResult", "resetImport", "reset"]) {
      assert.equal(typeof store.useBackupStore.getState()[name], "function", `store 缺 ${name}`);
    }
    loaded = { ...retry, useBackupStore: store.useBackupStore };
  }
  return loaded;
}

suite.scenario("恢复 B 部分失败：重试必须指向 B，而不是残留的导入文件 A", async () => {
  const { resolveBackupRetry } = await load();
  const request = resolveBackupRetry(
    { kind: "restore", fileName: "auto-backup-2026-12-15.json" },
    { retryableScopes: ["qoder-cn", "trae-cn"] },
  );
  assert.deepEqual(request, {
    kind: "restore",
    fileName: "auto-backup-2026-12-15.json",
    onlyScopes: ["qoder-cn", "trae-cn"],
  });
  assert.notEqual(request.kind, "import", "恢复失败的重试不得走导入");
});

suite.scenario("导入失败：重试使用本次导入的文本，不依赖当前选择器状态", async () => {
  const { resolveBackupRetry } = await load();
  const request = resolveBackupRetry(
    { kind: "import", text: "{\"kind\":\"buddy-switch-backup\"}" },
    { retryableScopes: ["wb-cn"] },
  );
  assert.deepEqual(request, {
    kind: "import",
    text: "{\"kind\":\"buddy-switch-backup\"}",
    onlyScopes: ["wb-cn"],
  });
});

suite.scenario("没有来源 / 没有可重试项：一律不重试，绝不退回旧文件", async () => {
  const { resolveBackupRetry } = await load();
  assert.equal(
    resolveBackupRetry(null, { retryableScopes: ["wb-cn"] }),
    null,
    "来源不明时不能猜文件",
  );
  assert.equal(
    resolveBackupRetry({ kind: "restore", fileName: "b.json" }, { retryableScopes: [] }),
    null,
  );
  assert.equal(
    resolveBackupRetry({ kind: "import", text: "" }, { retryableScopes: ["wb-cn"] }),
    null,
  );
  assert.equal(
    resolveBackupRetry({ kind: "restore", fileName: "   " }, { retryableScopes: ["wb-cn"] }),
    null,
  );
});

suite.scenario("store 明确记录结果来源，重试后不会被先前的导入文件串台", async () => {
  const { useBackupStore } = await load();
  const store = useBackupStore.getState();
  store.setResultOrigin({ kind: "import", text: "FILE-A" });
  store.setResultOrigin({ kind: "restore", fileName: "auto-backup-B.json" });
  assert.deepEqual(useBackupStore.getState().resultOrigin, {
    kind: "restore",
    fileName: "auto-backup-B.json",
  });
  store.setResult({ perScope: [], failed: 1, retryable: 1, retryableScopes: ["wb-cn"], snapshotPath: "" });
  store.resetImport();
  assert.equal(useBackupStore.getState().result, null);
  assert.equal(useBackupStore.getState().resultOrigin, null);
  store.setResultOrigin({ kind: "restore", fileName: "x.json" });
  store.reset();
  assert.equal(useBackupStore.getState().resultOrigin, null);
});

suite.scenario("部分失败不得判成全部成功", async () => {
  const { backupApplyOutcome } = await load();
  assert.equal(backupApplyOutcome({ failed: 0, perScope: [] }), "ok");
  assert.equal(
    backupApplyOutcome({
      failed: 1,
      perScope: [{ scope: "a" }, { scope: "b" }],
    }),
    "partial",
  );
  assert.equal(
    backupApplyOutcome({
      failed: 2,
      perScope: [{ scope: "a" }, { scope: "b" }],
    }),
    "fail",
  );
  assert.equal(backupApplyOutcome({ failed: 1, perScope: [] }), "partial");
});

export default suite;
