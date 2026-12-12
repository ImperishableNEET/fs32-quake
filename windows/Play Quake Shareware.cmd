@echo off
setlocal
where pwsh.exe >nul 2>&1
if errorlevel 1 (
    "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -File "%~dp0support\launch.ps1" %*
) else (
    pwsh.exe -NoProfile -File "%~dp0support\launch.ps1" %*
)
if errorlevel 1 pause
