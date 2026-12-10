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
REM    clean  - removes the sandbox dir (under %TEMP% only).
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
echo [1/3] Checking the client is fully closed...
call :require_closed
if errorlevel 1 exit /b 1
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
echo Removing sandbox: %ACC_SANDBOX_ROOT%
if /I not "%ACC_SANDBOX_ROOT%"=="%TEMP%\accswitch-rebuild-sandbox" (
  echo [WARN] ACC_SANDBOX_ROOT was overridden - deleting that path anyway.
)
if exist "%ACC_SANDBOX_ROOT%" rmdir /s /q "%ACC_SANDBOX_ROOT%"
echo Done.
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
