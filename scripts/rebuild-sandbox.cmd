@echo off
REM ===========================================================================
REM  AccSwitch - Trae login-state rebuild sandbox
REM  Spec: docs/specs/CLIENTLESS-AUTH-PLAN.md  section 2.1, step C
REM
REM  What it does:
REM    stage  - builds an ISOLATED userData dir containing only the rebuilt
REM             cloudide + copied icube-dc/usertag + iCubeNativeAppStartSetup.
REM             Reads the real profile, writes ONLY under ACC_SANDBOX_DIR.
REM    launch - starts the client with APPDATA redirected to the sandbox
REM             (the launcher rejects --user-data-dir, verified 2026-12-10).
REM    verify - checks the sandbox afterwards (V1/V3/V4 evidence).
REM    clean  - removes the sandbox dir (only if "stage" left its marker there).
REM
REM  Zero side effects: no ExchangeToken call (it would rotate the client's
REM  refresh_token), no write to the real userData, no account-library write.
REM
REM  Usage (from repo root):
REM    scripts\rebuild-sandbox.cmd stage  <uid>
REM    scripts\rebuild-sandbox.cmd launch
REM    scripts\rebuild-sandbox.cmd verify <uid>
REM    scripts\rebuild-sandbox.cmd clean
REM
REM  Env overrides (set before running):
REM    ACC_SANDBOX_ROOT      default: %TEMP%\accswitch-rebuild-sandbox
REM    ACC_SANDBOX_DIR       userData dir (default: %ACC_SANDBOX_ROOT%\appdata\Trae CN)
REM    ACC_TRAE_EXE          default: %LOCALAPPDATA%\Programs\Trae CN\Trae CN.exe
REM    ACC_SANDBOX_VARIANT   default: trae_merged  (others: trae_cn, trae_work,
REM                          global, global_trae_code, global_trae_merged)
REM ===========================================================================
setlocal EnableExtensions
cd /d "%~dp0.."

if not defined ACC_SANDBOX_ROOT set "ACC_SANDBOX_ROOT=%TEMP%\accswitch-rebuild-sandbox"
if not defined ACC_SANDBOX_DIR set "ACC_SANDBOX_DIR=%ACC_SANDBOX_ROOT%\appdata\Trae CN"
if not defined ACC_SANDBOX_VARIANT set "ACC_SANDBOX_VARIANT=trae_merged"
if not defined ACC_TRAE_EXE set "ACC_TRAE_EXE=%LOCALAPPDATA%\Programs\Trae CN\Trae CN.exe"
set "PROC=Trae CN.exe"

if "%~1"=="" (
  REM 双击运行（无参数）：已经 stage 过就直接 launch，否则打印用法。
  if exist "%ACC_SANDBOX_DIR%\User\globalStorage\storage.json" (
    set "MODE=launch"
  ) else (
    goto usage
  )
) else (
  set "MODE=%~1"
)

if /I "%MODE%"=="stage"  goto stage
if /I "%MODE%"=="launch" goto launch
if /I "%MODE%"=="verify" goto verify
if /I "%MODE%"=="clean"  goto clean
goto usage

REM ---------------------------------------------------------------------------
:stage
if "%~2"=="" (echo [FAIL] stage needs a uid: scripts\rebuild-sandbox.cmd stage ^<uid^> & exit /b 2)
set "ACC_SANDBOX_UID=%~2"
set "ACC_SANDBOX_MODE=stage"
call :validate_root
if errorlevel 1 exit /b 1
REM ★ 评审 P1（2026-12-11 复核）：只在**不存在、或已带本脚本标记**的目录里建沙箱。
REM   已存在且没有标记的目录一律拒绝接管 —— 否则误设成 Documents / 仓库父目录时，
REM   即使 stage 随后失败，标记也已写入，clean 就会递归删掉整个目录。
REM   放在「客户端是否退出」之前：路径不对时先说路径，别让用户白关客户端。
if exist "%ACC_SANDBOX_ROOT%" (
  if not exist "%ACC_SANDBOX_ROOT%\.accswitch-rebuild-sandbox" (
    echo [FAIL] %ACC_SANDBOX_ROOT% already exists and was not created by this script.
    echo        Point ACC_SANDBOX_ROOT at a new path, or remove that directory manually.
    exit /b 1
  )
)
echo [1/3] Checking the client is fully closed...
call :require_closed
if errorlevel 1 exit /b 1
if not exist "%ACC_SANDBOX_ROOT%" (
  mkdir "%ACC_SANDBOX_ROOT%" >nul 2>nul
  if not exist "%ACC_SANDBOX_ROOT%" (echo [FAIL] cannot create sandbox root: %ACC_SANDBOX_ROOT% & exit /b 1)
)
> "%ACC_SANDBOX_ROOT%\.accswitch-rebuild-sandbox" echo accswitch rebuild sandbox
if not exist "%ACC_SANDBOX_ROOT%\.accswitch-rebuild-sandbox" (echo [FAIL] cannot write the sandbox marker under: %ACC_SANDBOX_ROOT% & exit /b 1)
echo [2/3] Staging sandbox: %ACC_SANDBOX_DIR%
cargo test -p buddy-switch-core --lib sandbox_rebuild_probe -- --ignored --nocapture --test-threads=1
if errorlevel 1 (echo. & echo [FAIL] stage failed - read the output above. & exit /b 1)
echo.
echo [3/3] Sandbox staged. Next: scripts\rebuild-sandbox.cmd launch
exit /b 0

REM ---------------------------------------------------------------------------
:launch
call :require_closed
if errorlevel 1 exit /b 1
if not exist "%ACC_SANDBOX_DIR%\User\globalStorage\storage.json" (echo [FAIL] sandbox not staged yet - run: stage ^<uid^> & exit /b 2)
if not exist "%ACC_TRAE_EXE%" (echo [FAIL] client exe not found: %ACC_TRAE_EXE% - set ACC_TRAE_EXE & exit /b 2)
echo Launching client with APPDATA=%ACC_SANDBOX_ROOT%\appdata ...
set "APPDATA=%ACC_SANDBOX_ROOT%\appdata"
start "" "%ACC_TRAE_EXE%"
echo.
echo Inside the client, confirm:
echo    V1  the target account is logged in and you are NOT asked to sign in
echo        (and no "corrupted local storage" / forced logout)
echo    V2  send one chat request and get a normal reply
echo Then QUIT the client and run:  scripts\rebuild-sandbox.cmd verify ^<uid^>
echo (run launch twice to cover V3 "second start")
exit /b 0

REM ---------------------------------------------------------------------------
:verify
if "%~2"=="" (echo [FAIL] verify needs a uid & exit /b 2)
set "ACC_SANDBOX_UID=%~2"
set "ACC_SANDBOX_MODE=verify"
echo Checking sandbox evidence...
cargo test -p buddy-switch-core --lib sandbox_rebuild_probe -- --ignored --nocapture --test-threads=1
if errorlevel 1 (echo. & echo [FAIL] verify failed - the client did not accept the rebuilt state. & exit /b 1)
echo.
echo [OK] V1/V3 passed. V4 (refresh) is reported above as PASS or WARN.
exit /b 0

REM ---------------------------------------------------------------------------
:clean
REM ★ 评审 P1（2026-12-11）：ACC_SANDBOX_ROOT 可被环境变量覆盖，而这里会**递归删除**
REM   整个目录。误设成项目目录 / 用户数据目录时会把它整份删掉。删除前必须：
REM   ① 规范化路径（绝对路径、去掉尾部分隔符）；② 拒绝盘符根 / 用户目录等危险目标；
REM   ③ 确认它是本脚本 stage 时创建过的沙箱（标记文件），否则一律拒绝。
call :validate_root
if errorlevel 1 exit /b 1
echo Removing sandbox: %SANDBOX_ROOT%
if not exist "%SANDBOX_ROOT%\.accswitch-rebuild-sandbox" (
  echo [FAIL] %SANDBOX_ROOT% was not staged by this script - refusing to delete it.
  echo        If it really is a stale sandbox, check the path and remove it manually.
  exit /b 1
)
if exist "%SANDBOX_ROOT%" rmdir /s /q "%SANDBOX_ROOT%"
echo Done.
exit /b 0

REM ---------------------------------------------------------------------------
:validate_root
REM 规范化 ACC_SANDBOX_ROOT 到 SANDBOX_ROOT，并拒绝明显的危险目标。
REM 成功时 SANDBOX_ROOT 是绝对路径且不带尾部分隔符。
if not defined ACC_SANDBOX_ROOT (
  echo [FAIL] ACC_SANDBOX_ROOT is empty - refusing to touch it.
  exit /b 1
)
call :normalize "%ACC_SANDBOX_ROOT%" SANDBOX_ROOT
if not defined SANDBOX_ROOT (
  echo [FAIL] ACC_SANDBOX_ROOT is empty - refusing to touch it.
  exit /b 1
)
if "%SANDBOX_ROOT:~1%"==":" (
  echo [FAIL] ACC_SANDBOX_ROOT points at a drive root: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%SANDBOX_ROOT%\.." SANDBOX_PARENT
if /I "%SANDBOX_PARENT%"=="%SANDBOX_ROOT%" (
  echo [FAIL] ACC_SANDBOX_ROOT is a filesystem root: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%TEMP%" DANGER_PATH
if /I "%SANDBOX_ROOT%"=="%DANGER_PATH%" (
  echo [FAIL] ACC_SANDBOX_ROOT points at TEMP itself: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%USERPROFILE%" DANGER_PATH
if /I "%SANDBOX_ROOT%"=="%DANGER_PATH%" (
  echo [FAIL] ACC_SANDBOX_ROOT points at the user profile: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%LOCALAPPDATA%" DANGER_PATH
if /I "%SANDBOX_ROOT%"=="%DANGER_PATH%" (
  echo [FAIL] ACC_SANDBOX_ROOT points at LOCALAPPDATA: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%APPDATA%" DANGER_PATH
if /I "%SANDBOX_ROOT%"=="%DANGER_PATH%" (
  echo [FAIL] ACC_SANDBOX_ROOT points at APPDATA: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%SystemRoot%" DANGER_PATH
if /I "%SANDBOX_ROOT%"=="%DANGER_PATH%" (
  echo [FAIL] ACC_SANDBOX_ROOT points at the Windows directory: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
call :normalize "%~dp0.." DANGER_PATH
if /I "%SANDBOX_ROOT%"=="%DANGER_PATH%" (
  echo [FAIL] ACC_SANDBOX_ROOT points at the repository root: %SANDBOX_ROOT% - refusing.
  exit /b 1
)
exit /b 0

REM ---------------------------------------------------------------------------
:normalize
REM %1 = path, %2 = result variable。结果是绝对路径且不带尾部分隔符；
REM 盘符根（"C:\" -> "C:"）由 :validate_root 的根目录检查拒绝。
set "NORM_PATH=%~1"
for %%A in ("%NORM_PATH%") do set "NORM_PATH=%%~fA"
if "%NORM_PATH:~-1%"=="\" set "NORM_PATH=%NORM_PATH:~0,-1%"
set "%~2=%NORM_PATH%"
exit /b 0

REM ---------------------------------------------------------------------------
:require_closed
"%SystemRoot%\System32\tasklist.exe" /FI "IMAGENAME eq %PROC%" /NH 2>nul | "%SystemRoot%\System32\findstr.exe" /I /C:"%PROC%" >nul
if not errorlevel 1 (
  echo [FAIL] %PROC% is still running. Quit it completely, then re-run.
  exit /b 1
)
exit /b 0

REM ---------------------------------------------------------------------------
:usage
echo Usage:
echo   scripts\rebuild-sandbox.cmd stage  ^<uid^>
echo   scripts\rebuild-sandbox.cmd launch
echo   scripts\rebuild-sandbox.cmd verify ^<uid^>
echo   scripts\rebuild-sandbox.cmd clean
echo.
echo See docs\specs\CLIENTLESS-AUTH-PLAN.md section 2.1 (step C).
exit /b 2
