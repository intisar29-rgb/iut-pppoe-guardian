param(
  [switch]$IncludeData = $true
)
# Builds a portable "IUT Guardian" folder + zip for handing the host role to a roommate.
# Contains its own node.exe, so the roommate needs to install NOTHING.
$ErrorActionPreference = "Stop"
$Project = Split-Path -Parent $PSScriptRoot
$Desktop = [Environment]::GetFolderPath("Desktop")
$Stage = Join-Path $env:TEMP "IUT-Guardian-Portable"
$Zip = Join-Path $Desktop "IUT-Guardian-Portable.zip"

Remove-Item $Stage -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path "$Stage\runtime" | Out-Null

# 1. Runtime + app bundle
Copy-Item (Get-Command node).Source "$Stage\runtime\node.exe"
Copy-Item "$Project\dist" "$Stage\dist" -Recurse
Copy-Item "$Project\launcher\IUT PPPoE Guardian.exe" "$Stage\IUT Guardian.exe"

# 2. Production-only dependencies (qrcode)
Copy-Item "$Project\package.json" "$Stage\package.json"
Copy-Item "$Project\package-lock.json" "$Stage\package-lock.json"
Push-Location $Stage
npm.cmd ci --omit=dev --ignore-scripts --no-audit --no-fund | Out-Null
Pop-Location
Remove-Item "$Stage\package.json","$Stage\package-lock.json" -Force

# 3. Optional: clone of this panel (accounts, router password, Telegram bot, access key, cloud link)
if ($IncludeData) {
  Get-Process "IUT PPPoE Guardian" -ErrorAction SilentlyContinue | Stop-Process -Force
  Get-Process "IUT Guardian" -ErrorAction SilentlyContinue | Stop-Process -Force
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match "server\.mjs" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Sleep -Seconds 1
  node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync('$($Project -replace '\\','/')/data/guardian.sqlite'); db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();"
  New-Item -ItemType Directory -Force -Path "$Stage\data" | Out-Null
  Copy-Item "$Project\data\guardian.sqlite" "$Stage\data\"
  Copy-Item "$Project\data\.vault.key" "$Stage\data\"
  if (Test-Path "$Project\data\bin\cloudflared.exe") {
    New-Item -ItemType Directory -Force -Path "$Stage\data\bin" | Out-Null
    Copy-Item "$Project\data\bin\cloudflared.exe" "$Stage\data\bin\cloudflared.exe"
  }
}

@"
IUT GUARDIAN - HOST SETUP (read once)
=====================================
1. Unzip this folder anywhere (e.g. C:\IUT-Guardian). Do NOT run it from inside the zip.
2. Double-click "IUT Guardian.exe". A shield icon appears in the system tray and the dashboard opens.
3. Right-click the tray icon -> tick "Start Automatically with Windows".
4. Keep this PC plugged in, connected to the hall Wi-Fi/router, and set Windows sleep to "Never".

IMPORTANT
- Only ONE PC may run Guardian at a time. Two hosts would both change the router and both poll Telegram.
  The previous host must close it first (tray icon -> Stop Daemon & Exit).
- The dashboard is at http://localhost:3456 on this PC, and the same GitHub cloud link works from anywhere.
- This folder contains the account passwords. Do not share it further.
"@ | Set-Content "$Stage\README-FIRST.txt"

Remove-Item $Zip -Force -ErrorAction SilentlyContinue
Compress-Archive -Path "$Stage\*" -DestinationPath $Zip -CompressionLevel Optimal
Remove-Item $Stage -Recurse -Force
"{0:N0} MB -> {1}" -f ((Get-Item $Zip).Length / 1MB), $Zip
