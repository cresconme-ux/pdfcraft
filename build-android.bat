@echo off
rem ============================================================================
rem  CivMEP PDF - build the Android app (APK)
rem  Double-click this file (or run it from a Command Prompt). It installs any
rem  missing build tools into .build-tools\ next to this file, builds the app
rem  and puts an installable APK in dist-installers\CivMEP-PDF-android.apk.
rem  First run downloads about 1.5 GB of tools and takes 15-30 minutes.
rem  Copy the APK to the phone and open it to install (allow "install unknown
rem  apps" when Android asks).
rem ============================================================================
setlocal EnableExtensions
cd /d "%~dp0"
set "ROOT=%~dp0"
set "TOOLS=%ROOT%.build-tools"
set "NODE_VER=22.12.0"
set "JDK_DIR=%TOOLS%\jdk-21.0.5+11"
set "SDK=%TOOLS%\android-sdk"
if not exist "%TOOLS%" mkdir "%TOOLS%"

echo.
echo === [1/7] Node.js ===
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
echo === [2/7] Java 21 (private copy) ===
if exist "%JDK_DIR%\bin\java.exe" goto jdk_ok
echo Downloading Java 21 ...
curl -L --fail -o "%TOOLS%\jdk.zip" "https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.5%%2B11/OpenJDK21U-jdk_x64_windows_hotspot_21.0.5_11.zip"
if errorlevel 1 goto fail_download
tar -xf "%TOOLS%\jdk.zip" -C "%TOOLS%"
if errorlevel 1 goto fail_extract
del "%TOOLS%\jdk.zip"
:jdk_ok
set "JAVA_HOME=%JDK_DIR%"
set "PATH=%JAVA_HOME%\bin;%PATH%"
java -version
if errorlevel 1 goto fail_java

echo.
echo === [3/7] Android SDK (private copy) ===
if exist "%SDK%\cmdline-tools\latest\bin\sdkmanager.bat" goto sdk_tools_ok
echo Downloading Android command line tools ...
curl -L --fail -o "%TOOLS%\cmdline-tools.zip" "https://dl.google.com/android/repository/commandlinetools-win-11076708_latest.zip"
if errorlevel 1 goto fail_download
if exist "%TOOLS%\cmdline-tmp" rmdir /s /q "%TOOLS%\cmdline-tmp"
mkdir "%TOOLS%\cmdline-tmp"
tar -xf "%TOOLS%\cmdline-tools.zip" -C "%TOOLS%\cmdline-tmp"
if errorlevel 1 goto fail_extract
if not exist "%SDK%\cmdline-tools" mkdir "%SDK%\cmdline-tools"
move "%TOOLS%\cmdline-tmp\cmdline-tools" "%SDK%\cmdline-tools\latest" >nul
rmdir /s /q "%TOOLS%\cmdline-tmp"
del "%TOOLS%\cmdline-tools.zip"
:sdk_tools_ok
set "ANDROID_HOME=%SDK%"
set "ANDROID_SDK_ROOT=%SDK%"
if exist "%SDK%\platforms\android-35\android.jar" if exist "%SDK%\build-tools\35.0.0\aapt2.exe" goto sdk_ok
echo Accepting Android SDK licences and downloading SDK packages ...
(for /l %%i in (1,1,60) do @echo y) | call "%SDK%\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root="%SDK%" --licenses >nul
call "%SDK%\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root="%SDK%" "platform-tools" "platforms;android-35" "build-tools;35.0.0"
if errorlevel 1 goto fail_sdk
:sdk_ok
set "SDK_FWD=%SDK:\=/%"
> "%ROOT%android\local.properties" echo sdk.dir=%SDK_FWD%

echo.
echo === [4/7] App dependencies ===
call npm ci
if errorlevel 1 goto fail_npm

echo.
echo === [5/7] Building the app (several minutes) ===
set "NEXT_PUBLIC_DISABLE_UPDATE_CHECK=true"
call npm run build
if errorlevel 1 goto fail_build

echo.
echo === [6/7] Copying the app into the Android project ===
call node scripts\prune-out-for-android.mjs
if errorlevel 1 goto fail_sync
call npx cap sync android
if errorlevel 1 goto fail_sync

echo.
echo === [7/7] Building the APK ===
pushd "%ROOT%android"
call gradlew.bat assembleDebug --no-daemon
if errorlevel 1 (
  popd
  goto fail_gradle
)
popd

if not exist "%ROOT%dist-installers" mkdir "%ROOT%dist-installers"
copy /y "%ROOT%android\app\build\outputs\apk\debug\app-debug.apk" "%ROOT%dist-installers\CivMEP-PDF-android.apk" >nul
if errorlevel 1 goto fail_gradle
echo.
echo ============================================================================
echo  DONE. APK: %ROOT%dist-installers\CivMEP-PDF-android.apk
echo  Copy it to the phone and open it to install.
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
:fail_java
echo ERROR: Java 21 is not working.
goto failed
:fail_sdk
echo ERROR: the Android SDK packages could not be installed.
goto failed
:fail_npm
echo ERROR: "npm ci" failed. See the messages above.
goto failed
:fail_build
echo ERROR: the app build failed. See the messages above.
goto failed
:fail_sync
echo ERROR: copying the app into the Android project failed.
goto failed
:fail_gradle
echo ERROR: the APK build failed. See the messages above.
goto failed
:failed
echo.
pause
exit /b 1
:end
echo.
pause
exit /b 0
