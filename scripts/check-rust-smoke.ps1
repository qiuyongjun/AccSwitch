<#
.SYNOPSIS
  在 Windows 上跑工程冒烟：临时目录隔离 / 路径派生 / 账号事务 / 备注服务。

.DESCRIPTION
  ⚠️ 本地与 CI 的**跳过语义刻意不同**，读日志时先看这一条：

    * 本地（默认）：非 Windows 或缺 cargo ⇒ **报错退出 1**。本机该有工具链，
      缺了是环境问题；静默跳过会让人误以为「跑过了」。
    * CI（-Ci）：非 Windows 或缺 cargo ⇒ 打印跳过原因并 **exit 0**。CI 门禁的意义是
      「代码有问题才红」，缺工具属于环境波动，不该把 PR 判红 —— 但跳过原因必须
      出现在日志里，不能无声通过。

  只编 `buddy-switch-core` 的**单个**测试目标（`--test engineering_smoke`），不扩成
  全 workspace 测试：Windows runner 上既有的 `cargo check --workspace --all-targets`
  继续保留，两者职责不同（一个查编译，一个查路径 / 事务语义）。

  测试自身全部落在 `TempEnv` 隔离目录内，不会读写真实用户账号库。

.PARAMETER Ci
  CI 模式：缺工具时跳过（exit 0）而不是报错（exit 1）。

.EXAMPLE
  pwsh scripts/check-rust-smoke.ps1
  pwsh scripts/check-rust-smoke.ps1 -Ci
#>
param([switch]$Ci)

$ErrorActionPreference = 'Stop'

function Skip-Or-Fail([string]$Reason) {
    if ($Ci) {
        Write-Host "[rust-smoke] 跳过：$Reason（CI 模式，按通过处理）"
        exit 0
    }
    Write-Host "[rust-smoke] 失败：$Reason（本地模式请先修复工具链；CI 模式会按跳过处理）"
    exit 1
}

$onWindows = [System.Environment]::OSVersion.Platform -eq [System.PlatformID]::Win32NT
if (-not $onWindows) {
    Skip-Or-Fail "当前平台不是 Windows"
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    Skip-Or-Fail "找不到 cargo（Rust 工具链未安装或不在 PATH）"
}

$mode = if ($Ci) { 'CI' } else { '本地' }
Write-Host "[rust-smoke] 模式=$mode；运行 engineering_smoke（串行）"

# 与仓库既有约定一致：串行编译，避免并发写同一 target 坏增量缓存。
$env:CARGO_INCREMENTAL = '0'
cargo test -p buddy-switch-core --test engineering_smoke --locked -j 1 -- --test-threads=1

exit $LASTEXITCODE
