@echo off
chcp 65001 >nul
cd /d "%~dp0"

set "PY=C:\Users\xiangj\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe"
set "PYTHONUTF8=1"

if exist "%PY%" (
    "%PY%" "%~dp0update-preset.py"
) else (
    python "%~dp0update-preset.py"
)

echo.
echo Done. Press any key to close...
pause >nul
