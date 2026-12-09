#!/usr/bin/env node
/**
 * 发布产物自检（E10）：把「这次构建到底产出了什么」变成可追溯的清单。
 *
 * ## 解决什么
 *
 * `build.yml` 各平台 job 会把安装包 / 签名 / updater 清单放进 `dist-bin/`，但此前
 * 没有任何**跨文件**的核对：文件名里的版本、updater JSON 里的 `version`、版本盖戳
 * 来源（package.json / tauri.conf.json / core Cargo.toml）三者只靠步骤里的零散
 * `test -f` 断言。任何一处漏改，都会出现「包名是旧版本但内容是新构建」这类
 * 无法从单个文件看出的问题。
 *
 * 本脚本从一个目录**只读**扫描，产出：提交、版本、平台、文件名、大小、SHA-256、
 * 每项检查结果。不含签名私钥、账号数据或任何凭据。
 *
 * ## 用法
 *
 * ```bash
 * # 构建后（CI 或本地）
 * node scripts/check-release-artifacts.mjs --dir dist-bin \
 *   --expect-version "$VER" --commit "$GITHUB_SHA" --out dist-bin/release-manifest.json
 *
 * # 自检（不依赖真实产物；验证「旧包混入会被拒」）
 * node scripts/check-release-artifacts.mjs --self-test
 * ```
 *
 * ## 退出码
 *
 * `0` 全部检查通过（CLI-only job 没有安装包也算通过，但会记录一条说明）；
 * `1` 任一检查失败 —— 失败原因逐条打印，不静默。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = parseArgs(process.argv.slice(2));

if (args["self-test"]) {
  runSelfTest();
  process.exit(0);
}

const dir = args.dir ? path.resolve(process.cwd(), args.dir) : null;
if (!dir) fail("缺少 --dir（构建产物目录，例如 dist-bin）");
if (!fs.existsSync(dir)) fail(`产物目录不存在：${dir}`);

const versions = readVersionSources();
const expected = args["expect-version"] ?? versions.packageJson;
const commit = args.commit ?? tryRun("git", ["rev-parse", "HEAD"]) ?? "unknown";

const manifest = scan(dir, expected, commit, versions);

printManifest(manifest);
if (args.out) {
  const outPath = path.resolve(process.cwd(), args.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`\n清单已写入 ${path.relative(process.cwd(), outPath)}`);
}

process.exit(manifest.ok ? 0 : 1);

// ---------------------------------------------------------------------------

/** 递归收集文件（`dist-bin/` 目前是平的，但允许子目录）。 */
function listFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out.sort();
}

function scan(root, expectedVersion, commit, versionSources) {
  const files = listFiles(root).filter(
    (file) => !/^release-manifest.*\.json$/i.test(path.basename(file)),
  );
  const artifacts = files.map((file) => {
    // 相对路径而不是绝对路径：清单会被贴进 Release / issue，不能带用户目录。
    const name = path.relative(root, file).split(path.sep).join("/");
    return {
      name,
      category: categorize(path.basename(file)),
      bytes: fs.statSync(file).size,
      sha256: sha256(file),
    };
  });

  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok, detail });

  add(
    "version-sources-agree",
    versionSources.packageJson === versionSources.tauri &&
      versionSources.packageJson === versionSources.cargo,
    `package.json=${versionSources.packageJson} tauri.conf.json=${versionSources.tauri} core/Cargo.toml=${versionSources.cargo}`,
  );
  add(
    "expected-version-matches-stamp",
    versionSources.packageJson === expectedVersion,
    `expect=${expectedVersion} stamped=${versionSources.packageJson}`,
  );
  add("artifacts-present", artifacts.length > 0, `files=${artifacts.length}`);

  const installers = artifacts.filter((item) => item.category === "installer");
  const updaterArchives = artifacts.filter((item) => item.category === "updater-archive");
  const updaters = artifacts.filter((item) => item.category === "updater-manifest");

  // CLI-only job（如 linux-arm64）没有安装包：不算失败，但必须显式记录。
  add(
    "installer-presence",
    true,
    installers.length + updaterArchives.length > 0
      ? `installers=${installers.length} updaterArchives=${updaterArchives.length}`
      : "本 job 无安装包（CLI-only / bundles 为空），跳过安装包核对",
  );

  for (const item of installers) {
    add(
      `installer-version:${item.name}`,
      item.name.includes(expectedVersion),
      `文件名必须含版本 ${expectedVersion}`,
    );
  }

  // 固定名的**更新包**（`AccSwitch-windows-x86_64-setup.exe` 等）是安装包的副本，
  // 名字刻意不带版本（updater 清单靠它固定引用）。它们不参与版本名检查，
  // 但必须有同名 `.sig` —— 否则自动更新拿不到签名。
  for (const item of updaterArchives) {
    add(
      `updater-archive-signature:${item.name}`,
      artifacts.some((other) => other.name === `${item.name}.sig`),
      "固定名更新包必须带同名 .sig",
    );
  }

  // 文件名里出现**别的**版本号 ⇒ 旧包混入。这是 `find -name '*-setup.exe'` 那条
  // 单文件断言的跨文件补充：它只看 Windows，且只认一个文件名。
  for (const item of installers) {
    const tokens = item.name.match(/\b\d{4}\.\d{1,2}\.\d{3,6}\b/g) ?? [];
    const foreign = tokens.filter((token) => token !== expectedVersion);
    if (foreign.length > 0) {
      add(`installer-stale:${item.name}`, false, `文件名含其它版本：${[...new Set(foreign)].join(", ")}`);
    }
  }

  for (const item of updaters) {
    const full = path.join(root, item.name);
    try {
      const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
      add(
        `updater-version:${item.name}`,
        parsed.version === expectedVersion,
        `JSON version=${String(parsed.version)}，期望 ${expectedVersion}`,
      );
    } catch (error) {
      add(`updater-version:${item.name}`, false, `无法解析：${error.message}`);
    }
  }

  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    commit,
    version: expectedVersion,
    dir: root,
    artifacts,
    checks,
    ok: checks.every((check) => check.ok),
  };
}

function categorize(name) {
  if (/\.sig$/i.test(name)) return "signature";
  if (name === "latest.json" || /^latest[-.].*\.json$/i.test(name)) return "updater-manifest";
  // 固定名的更新包：`AccSwitch-<os>-<arch>…`。它是安装包的副本，**刻意不带版本号**
  // （updater 清单固定引用这个名字），不能按「安装包必须含版本」判失败。
  if (/^AccSwitch-(windows|macos|linux)-/i.test(name)) return "updater-archive";
  // 先认安装包：CLI 裸二进制也可能叫 `accswitch*.exe`，不能只按前缀分类。
  const installer =
    /setup\.exe$/i.test(name) ||
    /\.(msi|dmg|deb|rpm)$/i.test(name) ||
    /\.AppImage$/i.test(name) ||
    /\.app\.tar\.gz$/i.test(name);
  if (installer) return "installer";
  if (/^buddy-switch/i.test(name) || /^accswitch/i.test(name)) return "cli";
  return "other";
}

function readVersionSources() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const tauri = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8"));
  const cargoText = fs.readFileSync(
    path.join(ROOT, "crates/buddy-switch-core/Cargo.toml"),
    "utf8",
  );
  const cargo = cargoText.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? "unknown";
  return { packageJson: pkg.version, tauri: tauri.version, cargo };
}

function sha256(file) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function printManifest(manifest) {
  console.log(`产物清单：version=${manifest.version} commit=${manifest.commit.slice(0, 12)}`);
  console.log("\n| 文件 | 类别 | 大小 | SHA-256（前 16 位） |");
  console.log("|:--|:--|--:|:--|");
  for (const item of manifest.artifacts) {
    console.log(
      `| ${item.name} | ${item.category} | ${formatBytes(item.bytes)} | ${item.sha256.slice(0, 16)} |`,
    );
  }
  console.log("\n检查：");
  for (const check of manifest.checks) {
    console.log(`  ${check.ok ? "✓" : "✗"} ${check.id} —— ${check.detail}`);
  }
  console.log(manifest.ok ? "\n结论：通过" : "\n结论：失败（见上方 ✗ 项）");
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function runSelfTest() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-artifacts-"));
  const write = (name, content) => fs.writeFileSync(path.join(dir, name), content);
  const sources = { packageJson: "1.2.3", tauri: "1.2.3", cargo: "1.2.3" };

  try {
    write("AccSwitch_1.2.3_x64-setup.exe", "installer");
    write("AccSwitch_1.2.3_x64-setup.exe.sig", "signature");
    // 固定名更新包（真实 build 里由 `update_archive_name` 复制出来，名字不带版本）。
    write("AccSwitch-windows-x86_64-setup.exe", "installer");
    write("AccSwitch-windows-x86_64-setup.exe.sig", "signature");
    write("latest-windows-x86_64.json", JSON.stringify({ version: "1.2.3" }));
    write("buddy-switch-win32-x64.exe", "cli");

    const clean = scan(dir, "1.2.3", "test-commit", sources);
    assert(clean.ok, `干净产物应通过：${JSON.stringify(clean.checks.filter((c) => !c.ok))}`);

    // 旧包混入：文件名是 1.2.2，必须被拒。
    write("AccSwitch_1.2.2_x64-setup.exe", "stale");
    const stale = scan(dir, "1.2.3", "test-commit", sources);
    assert(!stale.ok, "旧版本安装包必须让自检失败");
    assert(
      stale.checks.some((check) => !check.ok && check.id.startsWith("installer-version:")),
      "失败原因应指向文件名版本不符",
    );

    // updater JSON 版本不符同样必须失败（文件名看不出，只能读内容）。
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "release-artifacts-"));
    try {
      fs.writeFileSync(path.join(dir2, "AccSwitch_1.2.3_x64-setup.exe"), "installer");
      fs.writeFileSync(
        path.join(dir2, "latest-windows-x86_64.json"),
        JSON.stringify({ version: "9.9.9" }),
      );
      const wrong = scan(dir2, "1.2.3", "test-commit", sources);
      assert(!wrong.ok, "updater 清单版本不符必须失败");
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }

    console.log("check-release-artifacts self-test: ok（干净 / 旧包 / 清单版本不符 三种情形）");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function assert(condition, message) {
  if (!condition) {
    console.error(`self-test 失败：${message}`);
    process.exit(1);
  }
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) {
      parsed[key] = true;
    } else {
      parsed[key] = value;
      index += 1;
    }
  }
  return parsed;
}

function tryRun(command, argv) {
  try {
    return execFileSync(command, argv, { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
