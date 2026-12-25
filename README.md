<p align="center">
  <img src="public/icon-transparent.png" alt="AccSwitch 图标" width="120" />
</p>

<h1 align="center">AccSwitch</h1>

<p align="center">
  <b>WorkBuddy · CodeBuddy · TraeWork · Qoder 多账号工作台</b><br />
  切号、签到、用量、网关，一个窗口搞定
</p>

<p align="center">
  <img alt="平台" src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-macOS%20%7C%20Windows%20%7C%20Linux-2ea043" />
  <a href="https://github.com/qiuyongjun/AccSwitch/releases/latest"><img alt="最新版本" src="https://img.shields.io/github/v/release/qiuyongjun/AccSwitch?label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC" /></a>
  <a href="./LICENSE"><img alt="许可" src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF-PolyForm%20Noncommercial-4c8bf5" /></a>
</p>

AccSwitch 是一个**本地优先**的多账号工作台：把 WorkBuddy、TraeWork、Qoder 三条产品线、国内 / 国际两个区域的账号收进一个桌面应用。切号不用反复登出登录，签到、积分、用量、会话副本和本地 API 网关也在同一个窗口完成——所有数据只落在本机。

> **非官方第三方工具**（source-available，PolyForm Noncommercial 许可）。与 WorkBuddy / CodeBuddy / TraeWork / Qoder 及其权利人不存在隶属、授权或背书关系。它会读写本机客户端的认证数据、按你的配置自动发起请求，并可通过本地端口转发额度。使用前请读完 **[免责声明](docs/policies/DISCLAIMER.md)**。

## 功能

| 能力 | 说明 |
| --- | --- |
| 多账号工作台 | 6 个作用域（WorkBuddy / TraeWork / Qoder × 国内 / 国际），各有独立账号库、客户端配置与网关 Key。支持扫码、网页登录、设备码、PAT、本机导入；卡片 / 表格双视图；分组、备注、批量操作；Trae 程序位切换；回收站保留 30 天 |
| 一键切号 | 先备份 → 关闭客户端 → 写入 → 校验 → 重启，写入失败自动回滚；客户端运行中默认拒写。Qoder 桌面版自动完成「关闭 → 写入 → 校验 → 重开」 |
| 签到与积分 | 三平台签到、积分与套餐；WorkBuddy 自动旅行 / 自动轮换；国内版账号支持成长任务中心（报名、点亮、回读、领奖）；计划任务支持分钟粒度与随机抖动 |
| 用量统计 | Token 与积分统计，趋势 / 模型 / 会话 / 积分四视图；支持按网关密钥查看消耗与权限 |
| 会话副本 | 仅 WorkBuddy：内容指纹、分叉判定、加法同步，记忆与连接器合并 |
| 额度网关 | WorkBuddy / Trae / Qoder 三条独立网关 + 跨平台统一入口；OpenAI / Anthropic 兼容接口与 SSE 流式；账号池选号、模型限流与冷却、密钥配额与账号白名单 |
| 桌面体验 | 主题与语言、开机启动、托盘、自动更新、全局备份与恢复 |

默认端口：`57890` 界面 · `57891` WorkBuddy 网关 · `57892` 统一网关 · `57894` Trae 网关 · `57895` Qoder 网关。

## 界面预览

<table>
  <thead>
    <tr><th>WorkBuddy 账号（浅色）</th><th>WorkBuddy 账号（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/workbuddy-accounts-light.png" alt="WorkBuddy 账号页（浅色）" /></td>
      <td><img src="docs/images/workbuddy-accounts-dark.png" alt="WorkBuddy 账号页（深色）" /></td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr><th>用量 · 趋势（浅色）</th><th>用量 · 趋势（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/usage-trend-light.png" alt="用量趋势（浅色）" /></td>
      <td><img src="docs/images/usage-trend-dark.png" alt="用量趋势（深色）" /></td>
    </tr>
  </tbody>
</table>

<details>
<summary><b>更多截图（网关 / 会话 / 设置 / TraeWork 账号 / Qoder 账号）</b></summary>

<table>
  <thead>
    <tr><th>网关（浅色）</th><th>网关（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/api-service-light.png" alt="网关页（浅色）" /></td>
      <td><img src="docs/images/api-service-dark.png" alt="网关页（深色）" /></td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr><th>Qoder 网关（浅色）</th><th>Qoder 网关（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/qoder-gateway-light.png" alt="Qoder 网关（浅色）" /></td>
      <td><img src="docs/images/qoder-gateway-dark.png" alt="Qoder 网关（深色）" /></td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr><th>会话副本（浅色）</th><th>会话副本（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/sessions-light.png" alt="会话页（浅色）" /></td>
      <td><img src="docs/images/sessions-dark.png" alt="会话页（深色）" /></td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr><th>设置（浅色）</th><th>设置（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/settings-light.png" alt="设置页（浅色）" /></td>
      <td><img src="docs/images/settings-dark.png" alt="设置页（深色）" /></td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr><th>TraeWork 账号（浅色）</th><th>TraeWork 账号（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/trae-accounts-light.png" alt="TraeWork 账号页（浅色）" /></td>
      <td><img src="docs/images/trae-accounts-dark.png" alt="TraeWork 账号页（深色）" /></td>
    </tr>
  </tbody>
</table>

<table>
  <thead>
    <tr><th>Qoder 账号（浅色）</th><th>Qoder 账号（深色）</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><img src="docs/images/qoder-accounts-light.png" alt="Qoder 账号页（浅色）" /></td>
      <td><img src="docs/images/qoder-accounts-dark.png" alt="Qoder 账号页（深色）" /></td>
    </tr>
  </tbody>
</table>

</details>

> 图由 `scripts/gen-readme-shots.mjs` 从演示构建（`VITE_DEMO_MODE=1`）自动生成，账号、积分与请求记录均为虚构数据；界面改版后重跑一次即可同步。

## 下载与安装

| 平台 | 安装包 | 安装 |
| --- | --- | --- |
| macOS Apple Silicon（arm64） | `AccSwitch_<版本>_aarch64.dmg` | 打开 DMG，把 `AccSwitch.app` 拖进「应用程序」 |
| macOS Intel（x86_64） | `AccSwitch_<版本>_x86_64.dmg` | 同上 |
| Windows x64 | `AccSwitch_<版本>_x64-setup.exe` | 运行安装程序 |
| Linux x64 | `AccSwitch_<版本>_amd64.deb` / `.AppImage` | 装 `.deb`，或给 AppImage 加执行权限后直接运行 |

安装包统一在 [Releases](https://github.com/qiuyongjun/AccSwitch/releases/latest) 下载。

> **这些文件不用下**：`latest*.json`、`release-notes.json` 是应用内「检查更新」读取的清单与版本说明，`AccSwitch-macos-*.app.tar.gz` 是 macOS 自动更新包；手动安装只需要上表里的 DMG / EXE / deb / AppImage。Release 正文顶部也附有同一张对照表。
>
> **webui / headless**：`AccSwitch-<平台>-<架构>` 是无界面的服务端裸二进制，下载后直接运行即可，例如 `./AccSwitch-linux-x64 serve --port 57890`；它只跑服务端，不切换本机客户端。也可以用 Docker 部署服务端（镜像 `ghcr.io/qiuyongjun/accswitch`，预构建镜像暂未发布，当前请从源码构建），见 [DOCKER.md](docs/guides/DOCKER.md)。
>
> **从上游旧版升级**：本仓更换了更新签名与应用 identifier，旧版无法应用内升级到本版。请退出并卸载旧版后手动安装新包，避免两份应用同时写入同一个 `~/.buddy-switch/` 数据目录；安装新版后，后续版本可在应用内直接升级。

<details>
<summary><b>macOS 提示「无法验证开发者」／切换时提示无权限</b></summary>

- 无法验证开发者：Finder 里按住 Control 点击应用 → 「打开」，或到「系统设置 → 隐私与安全性」→「仍要打开」。
- 切换账号需要写入客户端认证文件：在「系统设置 → 隐私与安全性」的 **App 管理**（或 **完全磁盘访问**）中授权 AccSwitch，然后重启应用。设置页的「权限检测」可随时验证。
- webui 形态的权限跟随启动服务的终端进程。

</details>

## 使用

1. 打开 AccSwitch，在顶栏选择作用域（如 WorkBuddy 国内）。
2. 在账号页添加账号：扫码、网页登录、设备码、PAT 或从本机客户端导入。
3. 需要换号时在账号卡片上触发切换，按提示确认即可。

## 数据与隐私

- 全部数据落在 `~/.buddy-switch/`（Windows 为 `%USERPROFILE%\.buddy-switch`），旧版账号库、网关 Key、签到与用量记录可直接沿用。
- 导出默认不含 token；网关 Key 只存哈希与前缀，明文只在创建时返回一次。
- 网关默认只监听 `127.0.0.1`，对外暴露前请先读 [免责声明](docs/policies/DISCLAIMER.md)。
- 运行日志在 `~/.buddy-switch/logs/`，写盘前会脱敏。

## 从源码运行

环境要求：Node.js ≥ 20、Rust stable。

```bash
npm install
npm run tauri dev     # 桌面端开发
npm run verify        # 提交前跑：前端门禁 + cargo check --workspace --all-targets
```

webui（前端产物在编译期被服务端嵌入，顺序不能反）：

```bash
npm install
npm run build                                    # 1) 前端 → dist/
cargo build --release -p buddy-switch-server     # 2) 编译服务端（把 dist/ 嵌进去）
./target/release/buddy-switch                    # 3) 起服务并打开浏览器（默认 127.0.0.1:57890）
```

> `npm run build` 只跑前端门禁，不含 Rust 编译；改过 `crates/` 或 `src-tauri/` 时另跑 `npm run check:rust`（或直接 `npm run verify`）。

## 文档

完整索引在 [docs/README.md](docs/README.md)。最常翻的几份：

| 文档 | 讲什么 |
| --- | --- |
| [guides/DEVELOPMENT.md](docs/guides/DEVELOPMENT.md) | 环境要求、本地开发、门禁清单、发布流程、目录约定 |
| [guides/DOCKER.md](docs/guides/DOCKER.md) | 容器部署：源码构建、端口与安全、排障 |
| [guides/GATEWAY-CLIENT-INTEGRATION.md](docs/guides/GATEWAY-CLIENT-INTEGRATION.md) | 把 Codex / Claude Code / 其它客户端接到本机网关 |
| [specs/](docs/specs/) | 现行架构与决策（改代码前该读的依据） |
| [releases/](docs/releases/) | 每版发布说明 |

## 项目说明

- 本项目分叉自 [NextAgentX/qoder-trae-workbuddy-switch](https://github.com/NextAgentX/qoder-trae-workbuddy-switch)，在其多账号工作台底座之上独立演进、构建与发布；与上游各自独立，功能不保证对齐。差异与移植记录见 [上游合并收尾记录](docs/history/upstream-merge-closure-2026-11-02.md)。
- 开发与发布主线为 `dev` 分支；`main` 仅用于同步上游、对照差异。
- 其他语言版本的 README 仍为上游原文，未同步本仓差异；以本文件为准。

## 致谢

- 上游项目：**NextAgentX/qoder-trae-workbuddy-switch**（PolyForm Noncommercial 1.0.0）。本仓基于其衍生开发，原始版权与 Required Notice 保留在 [LICENSE](./LICENSE)。
- [changexbc/workbuddy-switch](https://github.com/changexbc/workbuddy-switch) — 借鉴 WorkBuddy 账号数据格式与多账号切换思路。
- [Sliverkiss/workbuddy2api](https://github.com/Sliverkiss/workbuddy2api) — 借鉴把模型额度封装成 OpenAI 兼容接口的思路。

以上项目各自遵循其自身许可；本仓为独立实现，与它们不存在隶属、合作或背书关系，相关名称与商标归各自权利人所有。

## 许可与免责声明

- 使用前请读完 **[免责声明](docs/policies/DISCLAIMER.md)**：非官方第三方工具、服务条款与合规自理、数据写入与备份、自动化行为风险、API 网关暴露风险、按「原样」提供。
- 许可为 **[PolyForm Noncommercial License 1.0.0](./LICENSE)**：个人非商业使用允许，**商业使用不被授权**。白话说明与常见问题见 [docs/policies/LICENSING.md](docs/policies/LICENSING.md)。
