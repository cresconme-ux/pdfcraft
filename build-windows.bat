@echo off
rem ============================================================================
rem  CivMEP PDF - build the Windows desktop installer
rem  Double-click this file (or run it from a Command Prompt). It installs any
rem  missing build tools into .build-tools\ next to this file, builds the app
rem  and puts the installer in dist-installers\.
rem  First run downloads about 2-6 GB of tools and takes 20-40 minutes.
rem ============================================================================
setlocal EnableExtensions
cd /d "%~dp0"
set "ROOT=%~dp0"
set "TOOLS=%ROOT%.build-tools"
set "NODE_VER=22.12.0"
if not exist "%TOOLS%" mkdir "%TOOLS%"

echo.
echo === [1/6] Node.js ===
where node >nul 2>nul
if not errorlevel 1 goto node_ok
if exist "%TOOLS%\node-v%NODE_VER%-win-x64\node.exe" goto node_local
echo Downloading Node.js %NODE_VER% ...
curl -L --fail -o "%TOOLS%\node.zip" "https://nodejs.org/dist/v%NODE_VER%/node-v%NODE_VER%-win-x64.zip"
if errorlevel 1 goto fail_download
tar -xf "%TOOLS%\node.zip" -C "%TOOLS%"
if errorlevel 1 goto fail_extract
del "%TOOLS%\node.zip"
:node_local
set "PATH=%TOOLS%\node-v%NODE_VER%-win-x64;%PATH%"
:node_ok
call node --version
if errorlevel 1 goto fail_node

echo.
echo === [2/6] Microsoft C++ Build Tools ===
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
set "VSPATH="
if exist "%VSWHERE%" for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSPATH=%%i"
if defined VSPATH goto vs_ok
echo The Microsoft C++ Build Tools are required and were not found.
echo Downloading the installer. Windows will ask for permission; accept it and
echo wait until the installer window closes (this is the longest step).
curl -L --fail -o "%TOOLS%\vs_BuildTools.exe" "https://aka.ms/vs/17/release/vs_BuildTools.exe"
if errorlevel 1 goto fail_download
"%TOOLS%\vs_BuildTools.exe" --passive --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended
if exist "%VSWHERE%" for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VSPATH=%%i"
if not defined VSPATH goto fail_vs
:vs_ok
echo Found: %VSPATH%

echo.
echo === [3/6] Rust ===
if exist "%USERPROFILE%\.cargo\bin\cargo.exe" set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
where cargo >nul 2>nul
if not errorlevel 1 goto rust_ok
echo Downloading Rust ...
curl -L --fail -o "%TOOLS%\rustup-init.exe" "https://win.rustup.rs/x86_64"
if errorlevel 1 goto fail_download
"%TOOLS%\rustup-init.exe" -y --default-toolchain stable --profile minimal
if errorlevel 1 goto fail_rust
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
:rust_ok
call cargo --version
if errorlevel 1 goto fail_rust

echo.
echo === [4/6] App dependencies ===
call npm ci
if errorlevel 1 goto fail_npm

echo.
echo === [5/6] Building the app (several minutes) ===
set "TAURI_ENV=true"
set "NEXT_PUBLIC_DISABLE_UPDATE_CHECK=true"
call npm run build
if errorlevel 1 goto fail_build

echo.
echo === [6/6] Building the Windows installer ===
call node scripts\prune-out-for-android.mjs
if errorlevel 1 goto fail_build
call npx tauri build --ci --config src-tauri/tauri.ci.conf.json
if errorlevel 1 goto fail_tauri

if not exist "%ROOT%dist-installers" mkdir "%ROOT%dist-installers"
copy /y "%ROOT%src-tauri\target\release\bundle\nsis\*.exe" "%ROOT%dist-installers\" >nul 2>nul
copy /y "%ROOT%src-tauri\target\release\bundle\msi\*.msi" "%ROOT%dist-installers\" >nul 2>nul
echo.
echo ============================================================================
echo  DONE. Installer(s):
dir /b "%ROOT%dist-installers\*.exe" "%ROOT%dist-installers\*.msi" 2>nul
echo  Folder: %ROOT%dist-installers
echo ============================================================================
start "" "%ROOT%dist-installers"
goto end

:fail_download
echo ERROR: a download failed. Check the internet connection and run this file again.
goto failed
:fail_extract
echo ERROR: could not unpack a downloaded file.
goto failed
:fail_node
echo ERROR: Node.js is not working.
goto failed
:fail_vs
echo ERROR: the Microsoft C++ Build Tools were not installed. Run this file again and accept the installer.
goto failed
:fail_rust
echo ERROR: Rust could not be installed. Close this window, open a new one and run this file again.
goto failed
:fail_npm
echo ERROR: "npm ci" failed. See the messages above.
goto failed
:fail_build
echo ERROR: the app build failed. See the messages above.
goto failed
:fail_tauri
echo ERROR: the installer build failed. See the messages above.
goto failed
:failed
echo.
pause
exit /b 1
:end
echo.
pause
exit /b 0
