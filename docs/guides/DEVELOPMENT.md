# 开发指南

## 环境要求

Node.js ≥ 20、Rust stable、macOS（或 Windows/Linux）。

## 开发命令

```bash
npm install
npm run tauri dev        # 开发模式
npm run build:app        # 构建 debug .app（含前端资源补丁）
npm run build:app:release  # 构建 release .app + 签名更新包
```

## 本地核验的两个坑（都踩过，各浪费过一轮排查）

### 1. 本机代理会接管 `127.0.0.1` 的请求 —— curl 必须显式绕开

若环境里有 `http_proxy` / `HTTP_PROXY`（开发机实测是 `http://127.0.0.1:51093`），
`curl http://127.0.0.1:<port>/...` **会被代理接管**，拿到的是代理的
`502 upstream connect failed`（或别的服务的 HTML）—— 看起来像「本地服务根本没起来」，
于是会去查一个并不存在的问题。

⇒ **核验本地端口一律 `curl --noproxy '*' ...`**。这条对 hook 接收端 / 网关 / webui 一视同仁。

> 顺带一个 shell 坑：`C="curl -s --noproxy *"` 这样的**变量拼接**在 `$C` 展开时会做
> glob —— `*` 会变成**当前目录的全部文件名**，于是 curl 把一堆文件名当 URL 去请求。
> 要写成函数：`c() { curl -s --noproxy '*' "$@"; }`。

### 2. `npm run build:fast` 可能被批量删除守卫拦下（受限环境）

vite 构建前会清空 `dist/assets`。当目录里的文件数**超过守卫阈值（50）**时，构建在
`prepare-out-dir` 阶段直接失败：

```
[vite:prepare-out-dir] [safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] {"count":52,"threshold":50,...}
```

**这不是代码问题**，也不代表前端构建坏了。绕法：先把 `dist` **改名**（不是删除）
挪走再构建：

```bash
mv dist dist.old.$$ && npm run build:fast
```

## 发布新版本

签名密钥（自动更新用）存放于 `~/.buddy-switch/accswitch-updater.key`（密码默认 `accswitch-dev`），
构建脚本通过 `TAURI_SIGNING_PRIVATE_KEY` 注入。**正式发布走 CI**：先 `node scripts/stamp-version.mjs`
盖戳并提交，再推 `v<版本>` tag（tag 是版本唯一真相）；下面是本地验证/手工打包步骤：

> ⚠️ **发布前提**：只给 `pr-check` 已通过的提交打 tag。`pr-check.yml` 现在监听
> `push` 到 `main` / `dev`，但 **tag 不会触发它** —— 给一个从未推送、或校验未过的
> 提交打 tag，`build.yml` 仍会照常出包。打 tag 前先确认该提交的 pr-check 为绿。

1. `npm run build:app:release` 生成 `.app.tar.gz` + `.sig`（Windows NSIS 构建会额外生成当前版本的 `*_x64-setup.exe` + `.exe.sig`）。CI 会先清掉 `target/**/release/bundle`，避免 cargo cache 把旧安装包带进 Release。
2. macOS：`UPDATE_OS=macos UPDATE_ARCH=aarch64 sh scripts/gen-update-json.sh` 生成 `latest-macos-aarch64.json`；Intel 用 `UPDATE_ARCH=x86_64`
3. Windows：`UPDATE_OS=windows UPDATE_ARCH=x86_64 sh scripts/gen-update-json.sh` 生成 `latest-windows-x86_64.json`
4. `python3 scripts/merge-update-manifests.py <产物目录>` 合并为 `latest.json`，并把 Windows 平台项写入 `latest-macos-x86_64.json`（兼容已安装的 Windows 客户端）
5. 将安装包、签名更新包、`latest*.json` 一并上传到 GitHub Release

### Windows 本地验收打包

先准备好版本号、对应的 `docs/releases/` 发布说明和内置版本说明，再从仓库根运行：

```powershell
.\scripts\package-windows.ps1 -SkipStamp -NoRetry
```

`-SkipStamp` 沿用已准备的版本号；`-NoRetry` 让构建失败后直接返回，不自动重试。
安装包及可用的 updater 签名收集到 `deliverables/`，构建日志在 `logs/`。
默认使用 release 模式；release 冷编译明显耗时较长时，由开发者手动执行，不自动启动打包。
若 NSIS 工具自身无法启动，先修复工具环境；`-NoRetry` 不会修复工具链，也不应反复运行构建。

### 发布产物自检（E10）

打包完成后、上传之前跑：

```bash
node scripts/check-release-artifacts.mjs --dir dist-bin \
  --expect-version <版本> --commit "$(git rev-parse HEAD)" \
  --out dist-bin/release-manifest.json

# 不依赖真实产物的自检（干净 / 旧包 / 清单版本不符 三种情形）
node scripts/check-release-artifacts.mjs --self-test
```

它核对四件事：`package.json` / `src-tauri/tauri.conf.json` / `crates/buddy-switch-core/Cargo.toml`
三处版本一致；安装包文件名含期望版本；`latest*.json` 里的 `version` 相符；文件名里没有
**其它**版本号（防 cargo cache 把旧包带进来）。清单记录 commit、版本、文件名、大小、
SHA-256 与逐项检查结果——**只含哈希与文件名，不含私钥或账号数据**。

CLI-only 构建（如 linux-arm64）没有安装包，脚本会记录说明而不是判失败；任何一项 ✗
都会以退出码 1 结束。

### npm 版（webui）发布

主包与平台分包统一在 **`@nextagentx` scope** 下：主包 `@nextagentx/buddy-switch`，
平台包 `@nextagentx/buddy-switch-<platform>-<arch>`（**目录名不带 scope**，
仍是 `npm/platform/buddy-switch-<tag>`，`build.yml` 的 `PKG_DIR` 与生成脚本都按目录名拼路径）。
安装后的**命令名仍是 `buddy-switch`**（`bin` 字段决定，与包名无关）。

1. 编译 server 二进制并上传 GitHub Release（`.github/workflows/build.yml` 自动执行）
2. 先 `sh scripts/gen-platform-packages.sh <版本>` 生成 5 个平台包，把对应二进制放进各包 `bin/` 后逐个 `npm publish --access public`
3. `cd npm && npm publish --access public`（主包，`postinstall` 从已安装的平台包复制二进制）

> ⚠️ **发布前提**：`@nextagentx` scope 属于上游项目，本仓（`qiuyongjun/AccSwitch`）**没有该 scope**，
> 因此 npm 通道继续保持关闭（`PUBLISH_NPM` 未配置）。若本仓要发布 npm 包，需先把
> `npm/package.json`、平台包与 `npm/scripts/install.js` 里的包名改成自己拥有的 scope，
> 再配置 `NPM_TOKEN` 并置 `PUBLISH_NPM=true`；直接沿用旧 scope 会在 `npm publish` 时 403。
>
> 另外：`buddy-switch`（不带 scope）这个包名**在 npm 上已被他人占用**，所以不能再退回无 scope 命名；
> 本项目此前的发布用的是 `workbuddy-switch`。
> scoped 包必须带 `--access public`，否则会以私有包发布（私有包需要付费账号）。
>
> `npm/package.json` 的 `optionalDependencies` 列了 5 个平台（darwin-arm64 / darwin-x64 /
> win32-x64 / linux-x64 / linux-arm64），与 CI 矩阵**一一对应**，改动任一侧都要同步另一侧
> （`stamp-version.mjs` 会把它们的版本号统一重写，但**不会**替你补漏掉的平台）。

#### linux-arm64 是「CLI only」

CI 矩阵里 `linux-arm64` 的 `bundles` 为空 ⇒ 跳过 `Build desktop app`，`update_arch` 为空 ⇒
跳过 updater 清单。**它只产出 CLI 裸二进制**（npm 平台包 + Release 资产），**没有桌面 App**。

原因：桌面 App 走 Tauri，需要 webkit2gtk；在 x64 runner 上交叉编 arm64 版要开 dpkg 多架构并装
`libwebkit2gtk-4.1-dev:arm64`，代价高且易碎。而 CLI 是纯 Rust（reqwest 用 rustls、rusqlite 走
`bundled`），交叉编译很干净，只需：

- `apt install gcc-aarch64-linux-gnu`
- job 级 env：`CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc`
- job 级 env：`CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc`
  （**不能省**：`libsqlite3-sys` 用 `cc` 现场编译 SQLite 的 C amalgamation，
  不指定交叉 C 编译器就会拿 host gcc 产出 x86_64 目标文件，链接期报 `file in wrong format`）

⚠️ 若以后要给 linux-arm64 加桌面 App，改的不止是 matrix：`Build desktop app` 的
`if: matrix.bundles != ''` 会放行，随后 webkit2gtk 的 arm64 依赖必须真的装上。

#### npm 通道开关：`PUBLISH_NPM`（**当前关闭**）

CI 的两个发布 job（`publish-platform` / `publish-main`）与「是否把 CLI 裸二进制留在 Release 里」
都由**同一个仓库变量**控制：Settings → Secrets and variables → Actions → **Variables** → `PUBLISH_NPM`。

| `PUBLISH_NPM` | npm job | Release 里的 `buddy-switch-*` 裸二进制 |
| --- | --- | --- |
| 未配置 / 非 `true`（**当前**） | skipped（不红，不再需要 `NPM_TOKEN`） | **保留** —— webui 形态唯一的下载渠道 |
| `true` | 正常运行（需要 `NPM_TOKEN`） | 剔除（已随平台包发到 npm，Release 只留桌面 App） |

**为什么要有这个开关**：npmjs 账号注册/访问受限期间拿不到 token，此前每次 tag 都会红 4 个
`npm platform *` job、`publish-main` 被 skip，而 Release 与安装包本身一直是 success ——
那是噪音不是事故，却会让人误判「这次发版挂了」。恢复发布时**只改变量**，不用改 workflow。

**关闭期间的 webui 分发方式**：从 GitHub Releases 下载对应平台的裸二进制 `AccSwitch-<平台>-<架构>`
（Windows 是 `AccSwitch-win32-x64.exe`），直接运行该文件即可（文件名就是命令名，例如
`./AccSwitch-linux-x64` / `./AccSwitch-linux-x64 serve --port 57890` / `status` / `version`）。
Release 里用的是品牌名；npm 包内的命令名仍是 `buddy-switch`（由 `bin` 字段决定）。
macOS 未签名会触发 Gatekeeper，先 `xattr -d com.apple.quarantine <路径>`；Windows 会有 SmartScreen 提示，选「仍要运行」。

### 在线演示（GitHub Pages）部署前提

`.github/workflows/pages.yml` 在每次 push 到 `main` 时构建只读演示并部署。
**首版由仓库变量 `PUBLISH_PAGES` 关闭**：未配置时 job 显示 skipped（不红）。
要开启时，先设置 `PUBLISH_PAGES=true`，并手动启用 Pages：仓库 Settings → Pages → Source 选 **GitHub Actions**。

顺序必须反过来：**先启用 Pages，再置 `PUBLISH_PAGES=true`**。否则工作流会恰好失败在
`Configure Pages` 这一步（前面的 `npm ci` 与 `npm run build:demo` 都通过，容易误判成构建坏了）。

> **不要试图用 `enablement: true` 绕过这一步**：`actions/configure-pages` 的文档明确要求该选项
> 使用 `GITHUB_TOKEN` **以外**的 token（PAT 的 `repo` scope，或 GitHub App 的
> `administration:write` + `pages:write`），加了不但仍然失败，还会平白引入一个密钥依赖。

## 目录结构

### 根目录：哪些是入口、哪些是产物

根目录只放**必须在这一层**的东西（构建工具按约定找它们）；其余一律进子目录。

| 条目 | 是什么 | 能不能动 |
| --- | --- | --- |
| `build-quick.cmd` | **双击入口**：日常打包（默认 `fast` 跳过 tsc，`full` 走全套门禁）。内部靠 `%~dp0` 定位 `scripts\` 与 `deliverables\` | ⚠️ 只能留在根；位置与文件名是使用习惯的一部分 |
| `build-exe.cmd` | **双击入口**：完整打包（= `scripts/package-windows.ps1`），产物进 `deliverables\` | 同上 |
| `index.html` `vite.config.ts` `tsconfig*.json` `components.json` | 前端构建入口与工具配置，工具链按固定路径找它们 | 不能动 |
| `package.json` `package-lock.json` / `Cargo.toml` `Cargo.lock` `rustfmt.toml` | 两套依赖清单与格式化配置 | 不能动 |
| `Dockerfile` `docker-compose.yml` `.dockerignore` `docker/` | 服务端容器形态；`docker/entrypoint.sh` 被 Dockerfile 引用 | 构建上下文必须在根 |
| `README*.md`（8 语种）`CONTRIBUTING*.md` `LICENSE` `AGENTS.md` | 面向使用者与协作者的门面；`AGENTS.md` 另含 UI / 提交 / 文档规范 | 不能动 |
| `src/` `src-tauri/` `crates/` `npm/` `scripts/` `docs/` `public/` | 源码、宿主、核心库、npm 包、工具脚本、文档、Web 静态资源 | — |
| `node_modules/` `target/` `dist/` `deliverables/` | 依赖与构建产物（**全部被 `.gitignore` 忽略**） | 可随时删，重跑 `npm ci` / 构建即回来 |

> 想往根目录加文件前先问一句：**构建工具或使用习惯是否非得在根？** 不是的话放进 `scripts/`（工具）、`docs/`（文档）、`public/`（前端静态资源）。

### 源码目录

```
src-tauri/
  src/
    commands.rs      # Tauri command 薄包装（对应 Python 版 HTTP API）
    lib.rs           # 宿主装配：托盘、窗口、后台任务登记表、三份网关宿主
    gateway.rs / trae_gateway.rs / unified_gateway.rs   # 三个网关的宿主（各占一个端口）
crates/
  buddy-switch-core/    # 核心逻辑：account/auth_file/oauth/process/switch/session/checkin/refresh/update/config
                        # 另有 product.rs（Product/Scope 唯一事实来源）、gateway_namespace.rs（统一入口命名空间）、
                        # trae/（变体、区域、OAuth、快照迁移）、agent_hook_cleanup.rs（旧 hook 残留清理）等
  buddy-switch-gateway/ # OpenAI / Anthropic 兼容网关 —— **三套产品线**：WB / Trae / 统一入口，
                        # 共用 GatewayHost 与 pool/（账号池、选号策略 entry_like.rs）
  buddy-switch-server/  # HTTP server + CLI：axum API + rust-embed 前端；三个网关宿主各一份
src/                 # 前端：components/pages/lib（api.ts 双通道：Tauri invoke / HTTP fetch）
npm/                 # npm 包：package.json + bin + scripts/install.js
docs/
  README.md          # ★ 文档地图（唯一入口）：按生命周期分区，新文档放哪看这里
  guides/            # 上手类：本文件 / DOCKER.md / GATEWAY-CLIENT-INTEGRATION.md
  specs/             # 现行架构与决策（PLAN / P*-ARCH / DECISIONS / VOCABULARY）—— 改行为就同步改
  history/           # 只读历史：审计、探针、外部调研、旧方案
  prototype/         # 可点原型 + JSDOM 校验套件（check:scope 会直接读这里）
  releases/          # 每版发布说明（gen-release-notes.mjs 约定路径）
  images/            # README 截图（浅/深两套）+ brand/（图标源图，scripts/gen-icons.mjs 默认读它）
```

## 端口与文件速查

| 端口 | 归属 | 说明 |
| --- | --- | --- |
| `57890` | webui 界面本体 | `buddy-switch serve --port` 可改 |
| `57891` | WorkBuddy 网关 | 默认关；`~/.buddy-switch/gateway_config.json` |
| `57892` | **统一入口**（跨产品线） | 默认关；`~/.buddy-switch/gateway_unified.json` + `gateway_unified_keys.json` |
| `57893` | ~~客户端会话监听的 hook 接收端~~ | **已下线（2026-11-24）**，端口已释放；旧 hook 残留由启动清理任务剔除 |
| `57894` | Trae 网关 | 默认关（原 `7864`） |
| `57895` | Qoder 网关 | 默认关（原 `7865`） |
| `8899` | Trae 本地 MITM 代理 | 登录态捕获依赖它（**不是网关**） |

> ★ 2026-10-17 起四条网关统一落在 `5789x` 一段（57891 / 57892 / 57894 / 57895），不再出现「WB 是 5789x、Trae/Qoder 是 78xx」的混编。**只改默认值**：配置文件里写着旧端口的保持原端口。

四个网关的 `/v1/models` 与 `/v1/chat/completions` **逐字重叠** ⇒ 不能 merge 进同一个 Router（axum 同路径 merge 是**运行期 panic**，有护栏测试 `two_products_own_overlapping_paths` 钉住）。所以永远是四个端口、四套 Key 库、四份配置。

## 运行日志（排查用）

本工具自身写纯文本运行日志到 `~/.buddy-switch/logs/runtime-YYYY-MM-DD.log`（单文件 4 MiB ×
每天最多 4 片，保留 7 天）。桌面端与 `serve` 启动时都会 `init()`（装 panic hook + 启动横幅）。

- 级别：环境变量 `BUDDY_SWITCH_LOG_LEVEL`（`error` / `warn` / `info` / `debug`，缺省 `info`），
  进程启动时读一次，改后需重启。
- 查看：设置页 →「日志」分区（`RuntimeLogCard`）：级别/日期/关键字筛选、自动刷新、复制、
  打开目录、清空（二次确认）。
- 与另两份日志的分工：本文件是本工具**自己**做了什么；`gateway_logs.json` 是网关请求账本；
  各客户端自己的日志在各自数据目录。
- 写盘前会脱敏（`name=value` 凭据名 / `Bearer` / JWT），本机路径照写。

## 门禁（改完必跑）

```bash
npm run check:api              # 前端 API 契约 ↔ 后端一致（routes / call / server / invoke 四个面）
npm run check:api-types        # 已迁移命令的类型契约（负例靠 @ts-expect-error 钉住）
npm run check:behavior         # 行为套件（真实模块 + 可控 Promise / 时钟）
npm run check:store-selectors  # zustand 选择器
npm run check:scope            # 作用域注册表 + 原型行为对照
npm run check:npm-platforms    # npm 平台包与 CI 矩阵一致
npx tsc --noEmit               # 前端类型
```

`npm run build` 会按顺序把上述门禁串起来再 `vite build`。**改任何命令面（新增/改名）必须跑 `check:api`** —— 新增一条命令要同步四处：`src/lib/api.ts` 的 `ROUTES` + `call()`、`src-tauri/src/lib.rs` 的 `generate_handler!`、`src-tauri/src/commands.rs`、`crates/buddy-switch-server/src/api.rs` 的 `.route`。

> Rust 侧：`cargo check --workspace` 能跑且包含 `src-tauri`；但 `cargo test --workspace` **必失败**（`src-tauri` 在测试配置下编不过），测试一律用 `-p` 排除它。cargo 必须串行（`-j 1`）并建议 `CARGO_INCREMENTAL=0`，否则并发写同一 target 会坏增量缓存并触发 rustc ICE。

## 账号页性能采样（E08）

`npm run perf:accounts` 用**生产构建 + 无头 Chromium** 测账号页的前端渲染：`/api/*` 由
`scripts/perf/account-fixtures.mjs` 的合成数据拦截返回，账号数固定为 10 / 50 / 100。

```bash
# 1) 构建到临时目录（不碰 dist，避免触发批量删除护栏）
npx vite build --outDir "%TEMP%/acc-perf-dist"
# 2) 起预览服务（保持运行）
npx vite preview --outDir "%TEMP%/acc-perf-dist" --port 4173 --strictPort
# 3) 采样（Chrome 缺失时自动用 Edge；也可 --browser 指定）
npm run perf:accounts -- --counts 10,50,100 --runs 3 \
  --out scripts/perf/baselines/qoder-accounts-<日期>.json
```

口径与读法：

- **只测前端**：不含 Tauri IPC、Rust 侧耗时与真实上游；别把这里的数字当「客户端启动速度」。
- `rendered` 必须等于账号数。小于账号数说明页面停在空态 / 错误态，那次采样作废。
- 堆占用在测量前强制 `gc()`；跨账号数比较才有意义。
- 记录里有 commit / 模式 / 平台 / 浏览器版本 / 原始样本，复测时**同一台机器、同一构建方式**才可比。
- 交互场景（返回账号页、切区、搜索排序、一键刷新）暂为手工采样：用同一份合成数据操作，
  记录同样字段并标注 `tauri 手工采样`，**不得与 webui 自动采样混排**。

基线示例：[`scripts/perf/baselines/qoder-accounts-2026-12-09.json`](../../scripts/perf/baselines/qoder-accounts-2026-12-09.json)。

## 隐私注意事项

- 仓库不提交本地数据（accounts.json、认证文件、密钥、token 由 `.gitignore` 排除）
- 发布前用 `git grep` 扫描 token 模式（`ghp_`/`npm_`/`gho_` 等）
