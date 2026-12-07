/**
 * 探测 store 行为测试的入口：把**真实** `stores/gateway.ts` 暴露到全局，
 * 供 `probe-store.test.mjs` 在 Node 里驱动（不渲染 React，只用 zustand 的 store）。
 */
import { useGatewayStore } from "@/stores/gateway";

(globalThis as unknown as { __probeStore?: unknown }).__probeStore = useGatewayStore;
