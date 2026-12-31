# 把 ModelGate 注册成 Windows 服务（开机自启，不用一直开着 cmd 窗口）
# 用法（管理员 PowerShell）：powershell -ExecutionPolicy Bypass -File install-service.ps1
# 卸载：sc.exe delete ModelGate

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = Join-Path $root 'runtime\node.exe'
$entry = Join-Path $root 'server\index.js'
$dataDir = Join-Path $env:APPDATA 'ModelGate'

if (-not (Test-Path $node)) { throw "缺少 runtime\node.exe，请在解压后的目录里运行" }
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

$exe = (Get-Command sc.exe).Source
& $exe create ModelGate binPath= "`"$node`" `"$entry`"" start= auto DisplayName= "ModelGate 模型网关"
& $exe description ModelGate "自建模型网关（本地控制台 http://127.0.0.1:8812）"
& $exe failure ModelGate reset= 86400 actions= restart/5000/restart/5000/restart/5000

# 环境变量写进注册表（服务态读不到用户级 env）
$regPath = "HKLM:\SYSTEM\CurrentControlSet\Services\ModelGate"
New-ItemProperty -Path $regPath -Name Environment -PropertyType MultiString -Force -Value @(
  "HOST=127.0.0.1",
  "PORT=8812",
  "GATEWAY_DATA_DIR=$dataDir"
) | Out-Null

Start-Service ModelGate
Write-Host "已安装并启动。控制台：http://127.0.0.1:8812  数据：$dataDir"
Write-Host "首次管理密码在 $dataDir\app.log（grep 首次启动）"
