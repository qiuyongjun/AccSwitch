/**
 * `stores/gateway.ts` 的配置加载守卫。
 *
 * 网关配置读取失败时 `config` 仍是默认占位值；若此时允许保存，会把默认值拼出的
 * 配置写回磁盘、覆盖用户原本的配置。这里钉住：加载失败标记未就绪、保存被拒绝且
 * 不触发后端调用；加载成功后保存恢复正常。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, createSuite, loadModule } from "./support.mjs";

const suite = createSuite("gateway-config-load");

const API_STUB = `
const mock = () => globalThis.__gatewayApiMock;
export function asError(error) {
  return String(error?.message ?? error);
}
export async function getGatewayConfig() {
  return mock().getGatewayConfig();
}
export async function saveGatewayConfig(config) {
  return mock().saveGatewayConfig(config);
}
export async function gatewayStatus() {
  return mock().gatewayStatus();
}
`;

async function loadGatewayStore() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "buddy-switch-gateway-store-"));
  const apiStub = path.join(workDir, "api.mjs");
  fs.writeFileSync(apiStub, API_STUB, "utf8");
  try {
    const module = await loadModule({ entry: "@/stores/gateway", stubs: { "@/lib/api": apiStub } });
    assert.equal(typeof module.useGatewayStore, "function", "未导出 useGatewayStore");
    return module.useGatewayStore;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

suite.scenario("配置读取失败时保存被拒绝，不覆盖原配置", async () => {
  const saved = [];
  globalThis.__gatewayApiMock = {
    getGatewayConfig: async () => {
      throw new Error("gateway config 500");
    },
    saveGatewayConfig: async (config) => {
      saved.push(config);
      return config;
    },
    gatewayStatus: async () => null,
  };
  const store = await loadGatewayStore();

  await store.getState().loadConfig();
  assert.equal(store.getState().configLoaded, false, "读取失败不得标记为已加载");
  assert.equal(store.getState().configError, "gateway config 500");

  let rejected = null;
  try {
    await store.getState().saveConfig({ ...store.getState().config, max_context: false });
  } catch (error) {
    rejected = error;
  }
  assert.ok(rejected, "未加载配置时 saveConfig 必须拒绝");
  assert.equal(saved.length, 0, "不得调用后端保存接口");
});

suite.scenario("配置读取成功后保存正常写入", async () => {
  const saved = [];
  globalThis.__gatewayApiMock = {
    getGatewayConfig: async () => ({
      enabled: true,
      bind_addr: "127.0.0.1",
      port: 61234,
      log_keep: 77,
    }),
    saveGatewayConfig: async (config) => {
      saved.push(config);
      return { ...config, log_keep: 88 };
    },
    gatewayStatus: async () => null,
  };
  const store = await loadGatewayStore();

  await store.getState().loadConfig();
  assert.equal(store.getState().configLoaded, true);
  assert.equal(store.getState().config.port, 61234);

  await store.getState().saveConfig({ ...store.getState().config, log_keep: 88 });
  assert.equal(saved.length, 1, "加载成功后应允许保存");
  assert.equal(saved[0].port, 61234, "保存应携带已加载的原配置");
  assert.equal(store.getState().config.log_keep, 88);
});

suite.scenario("成功后再次读取失败会重新禁用保存", async () => {
  let fail = false;
  const saved = [];
  globalThis.__gatewayApiMock = {
    getGatewayConfig: async () => {
      if (fail) throw new Error("boom");
      return { enabled: false, bind_addr: "127.0.0.1", port: 57891, log_keep: 200 };
    },
    saveGatewayConfig: async (config) => {
      saved.push(config);
      return config;
    },
    gatewayStatus: async () => null,
  };
  const store = await loadGatewayStore();

  await store.getState().loadConfig();
  assert.equal(store.getState().configLoaded, true);

  fail = true;
  await store.getState().loadConfig();
  assert.equal(store.getState().configLoaded, false, "后一次读取失败必须禁用保存");
  assert.equal(store.getState().configError, "boom");

  let rejected = false;
  try {
    await store.getState().saveConfig({ ...store.getState().config, log_keep: 5 });
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, "读取失败后的保存必须被拒绝");
  assert.equal(saved.length, 0);
});

export default suite;
