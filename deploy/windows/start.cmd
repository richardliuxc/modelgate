@echo off
rem ModelGate Windows 启动脚本（预编译包自带 node.exe，不需要另外装 Node）
rem 双击即可；C 窗口关掉就等于停止网关。要用浏览器打开：http://127.0.0.1:8812
chcp 65001 >nul
cd /d "%~dp0"
set HOST=127.0.0.1
set PORT=8812
set GATEWAY_DATA_DIR=%APPDATA%\ModelGate
if not exist "%GATEWAY_DATA_DIR%" mkdir "%GATEWAY_DATA_DIR%"
echo ModelGate 正在启动，控制台地址 http://127.0.0.1:8812
runtime\node.exe server\index.js
pause
