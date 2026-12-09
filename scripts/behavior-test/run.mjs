#!/usr/bin/env node
/**
 * 行为测试入口。
 *
 * 用法：
 *   npm run check:behavior                        # 全部套件
 *   npm run check:behavior -- --suite resources   # 只跑某个套件（按文件名子串）
 *   npm run check:behavior -- --only 取消          # 只跑名称含该子串的场景
 *
 * 退出码：有任一场景失败即为 1 —— 这条命令要能直接进 CI / 提交前检查。
 *
 * ## 为什么一个套件一个文件
 *
 * 套件各自 `import` 真实模块并自建夹具；同进程串行执行，避免 Vite 打包与
 * 模块级缓存相互干扰。新增套件只需在**本目录**加一个 `*.test.mjs` 并默认导出
 * `createSuite(...)` 的结果，入口自动发现。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main() {
  const suiteFilter = argValue("--suite");
  const only = argValue("--only");

  const files = fs
    .readdirSync(here)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort();

  const selected = suiteFilter
    ? files.filter((name) => name.includes(suiteFilter))
    : files;

  if (selected.length === 0) {
    throw new Error(
      `没有匹配的套件：${suiteFilter ?? "(全部)"}；可用：${files.join(", ") || "（空）"}`,
    );
  }

  let total = 0;
  let failed = 0;

  for (const file of selected) {
    const module = await import(pathToFileURL(path.join(here, file)).href);
    const suite = module.default;
    if (!suite || typeof suite.run !== "function") {
      throw new Error(`${file} 未默认导出 createSuite(...) 的结果`);
    }

    // 全局 `--only` 下跳过没有命中场景的套件：否则它会以「没有匹配的场景」
    // 先失败，掩盖真正命中的那条。
    if (only && suite.matchCount(only) === 0) continue;

    console.log(`\n[${suite.name}] ${file}`);
    const result = await suite.run({ only });
    total += result.total;
    failed += result.failed;
  }

  if (only && total === 0) {
    throw new Error(`没有匹配的场景：--only ${only}`);
  }

  console.log(
    `\nbehavior: ${selected.length} 个套件 / ${total} 个场景，失败 ${failed}`,
  );
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
