/**
 * `@/lib/gateway` 的测试桩：探测 store 只用到配置缺省值与三个归一化出口。
 *
 * 本用例关心的是**探测作业的写入 / 轮询调度**，与网关字段归一化无关；
 * 桩掉它可避免把 i18n / 词表整条依赖拖进测试。
 */
export const DEFAULT_GATEWAY_CONFIG = {
  enabled: false,
  bind_addr: "127.0.0.1",
  port: 57891,
  allow_non_loopback: false,
  log_keep: 200,
  log_bodies: false,
  per_key_rate_limit: null,
  max_context: true,
};

export function normalizeGatewayConfig<T>(config: T): T {
  return config;
}

export function normalizeGatewayStatus<T>(status: T): T {
  return status;
}

export function poolOf(): { pool: unknown; accounts: unknown[]; diagnose: null } {
  return { pool: null, accounts: [], diagnose: null };
}
