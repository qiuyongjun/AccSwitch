/**
 * 备份导入预览的「选择指纹」回归（2026-12-09 复核 P2）。
 *
 * ## 钉住的问题
 *
 * 组件曾把指纹 memo 在 zustand 的 `selectionState` 函数引用上（固定不变）⇒ 勾选变化
 * 不产生新指纹，重检 effect 不跑、`previewStale` 恒假。后果：**先只勾账号看预览、
 * 再勾网关，仍能直接导入** —— 导入用的是新选择，而屏幕上的计数属于旧选择。
 *
 * 这里驱动**真实的 backup store**，模拟组件每次渲染从实际 `selection` 重新推导指纹：
 * 任何勾选变化都必须产生不同的指纹（旧预览因此失效），往返切换后回到原值。
 */
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("backup-preview");

let loaded = null;

async function load() {
  if (!loaded) {
    const store = await loadModule({ entry: "@/stores/backup" });
    const selection = await loadModule({ entry: "@/lib/backup-selection" });
    assert.equal(
      typeof selection.selectionFingerprint,
      "function",
      "未导出 selectionFingerprint",
    );
    assert.equal(
      typeof selection.selectionStateFingerprint,
      "function",
      "未导出 selectionStateFingerprint",
    );
    for (const name of ["togglePart", "toggleScope", "setCreds", "selectionState"]) {
      assert.equal(typeof store.useBackupStore.getState()[name], "function", `store 缺 ${name}`);
    }
    loaded = { useBackupStore: store.useBackupStore, ...selection };
  }
  return loaded;
}

/** 等价于组件里的 `const selectionKey = selectionFingerprint(selection)`：从**实际**勾选推导。 */
function currentKey(useBackupStore, selectionFingerprint) {
  return selectionFingerprint(useBackupStore.getState().selection);
}

suite.scenario("先仅勾账号、再勾网关：指纹必须变化，旧预览不得继续有效", async () => {
  const { useBackupStore, selectionFingerprint } = await load();

  const all = currentKey(useBackupStore, selectionFingerprint);

  // 「先只选账号」：关掉 wb-cn 的网关分区后预览。
  useBackupStore.getState().togglePart("wb-cn", "gateway");
  const accountsOnly = currentKey(useBackupStore, selectionFingerprint);
  assert.notEqual(accountsOnly, all, "关掉网关分区必须产生新的指纹");

  // 「再勾网关」：当前选择与预览所属的选择不同 ⇒ 必须再次变化（旧预览失效）。
  useBackupStore.getState().togglePart("wb-cn", "gateway");
  const withGateway = currentKey(useBackupStore, selectionFingerprint);
  assert.notEqual(
    withGateway,
    accountsOnly,
    "勾上网关后指纹必须变化 —— 否则 old preview 会被当成当前范围直接导入",
  );
  assert.equal(withGateway, all, "回到原勾选 ⇒ 指纹回到原值（同一选择同一身份）");
});

suite.scenario("请求快照与指纹同源：读取期间改勾选不会永久过期", async () => {
  const { useBackupStore, selectionFingerprint, selectionStateFingerprint } = await load();

  // 选文件的瞬间取快照（组件在 runPreview 里同样调用 store 的 selectionState()）。
  const snapshot = useBackupStore.getState().selectionState();
  const keyFromSnapshot = selectionStateFingerprint(snapshot);
  assert.equal(
    keyFromSnapshot,
    selectionFingerprint(useBackupStore.getState().selection),
    "同一时刻的快照指纹必须与渲染指纹相等，否则预览一落地就被判过期",
  );

  // 文件读取期间改勾选：渲染指纹变化（旧预览应失效）……
  useBackupStore.getState().togglePart("wb-cn", "gateway");
  assert.notEqual(
    selectionFingerprint(useBackupStore.getState().selection),
    keyFromSnapshot,
  );

  // ……但请求快照的指纹不变：请求参数与标记同源，响应落地后仍能正常展示。
  assert.equal(selectionStateFingerprint(snapshot), keyFromSnapshot);

  useBackupStore.getState().togglePart("wb-cn", "gateway");
});

suite.scenario("作用域头切换同样改变指纹，往返后复原", async () => {
  const { useBackupStore, selectionFingerprint } = await load();
  const before = currentKey(useBackupStore, selectionFingerprint);

  useBackupStore.getState().toggleScope("trae-global");
  const none = currentKey(useBackupStore, selectionFingerprint);
  assert.notEqual(none, before, "整作用域取消勾选必须改变指纹");

  useBackupStore.getState().toggleScope("trae-global");
  assert.equal(currentKey(useBackupStore, selectionFingerprint), before);
});

suite.scenario("凭据开关不影响指纹（预览只按勾选过滤）", async () => {
  const { useBackupStore, selectionFingerprint } = await load();
  const before = currentKey(useBackupStore, selectionFingerprint);

  useBackupStore.getState().setCreds(true);
  assert.equal(
    currentKey(useBackupStore, selectionFingerprint),
    before,
    "凭据开关不改变导入范围，不应触发预览失效",
  );
  useBackupStore.getState().setCreds(false);
});

export default suite;
