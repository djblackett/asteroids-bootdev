<#
.SYNOPSIS
  Build the game and run the multiplayer server (with AI teammates) so a phone on the local network can play.

.DESCRIPTION
  One Node process serves the built game and the multiplayer server on port 8790.
  Steps: detect the LAN IPv4, check/create a Private-profile firewall rule (needs Administrator),
  build the game, then start the server with MP_BOTS=1.

.EXAMPLE
  .\scripts\mp-lan.ps1                 # build + serve
  .\scripts\mp-lan.ps1 -SkipBuild      # reuse the existing dist/
  .\scripts\mp-lan.ps1 -Ip 192.168.7.198
  .\scripts\mp-lan.ps1 -RemoveFirewall # delete the firewall rule (Administrator) and exit
#>
[CmdletBinding()]
param(
  [string]$Ip,
  [int]$Port = 8790,
  [switch]$SkipBuild,
  [switch]$NoBots,
  [switch]$RemoveFirewall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$ruleName = "Asteroids-MP-$Port"

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($RemoveFirewall) {
  if (-not (Test-Admin)) { throw 'Run PowerShell as Administrator to remove the firewall rule.' }
  Remove-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue
  Write-Host "Removed firewall rule $ruleName (if it existed)."
  return
}

# 1. LAN address: the adapter that has a default gateway (skips WSL/virtual adapters).
if (-not $Ip) {
  $cfg = Get-NetIPConfiguration |
    Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Virtual|VPN|Loopback' } |
    Select-Object -First 1
  if (-not $cfg) { throw 'No LAN adapter with a default gateway found. Pass -Ip <address>.' }
  $Ip = $cfg.IPv4Address.IPAddress
}
$alias = (Get-NetIPAddress -IPAddress $Ip -AddressFamily IPv4 -ErrorAction Stop).InterfaceAlias
$netProfile = (Get-NetConnectionProfile -InterfaceAlias $alias -ErrorAction SilentlyContinue).NetworkCategory
Write-Host "LAN address: $Ip ($alias, profile: $netProfile)"
if ($netProfile -and $netProfile -ne 'Private') {
  Write-Warning "Network profile is $netProfile, not Private. The firewall rule below only applies to Private."
}

# 2. Firewall: inbound TCP on $Port, Private profile, local subnet only.
if (-not (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue)) {
  if (Test-Admin) {
    New-NetFirewallRule -Name $ruleName -DisplayName "Asteroids MP $Port (Private, local subnet only)" `
      -Direction Inbound -Action Allow -Protocol TCP -LocalPort $Port `
      -RemoteAddress LocalSubnet -Profile Private -Program (Get-Command node).Source | Out-Null
    Write-Host "Created firewall rule $ruleName (remove later with: .\scripts\mp-lan.ps1 -RemoveFirewall)."
  } else {
    Write-Warning "No firewall rule '$ruleName' and this shell is not Administrator."
    Write-Warning "If the phone cannot connect, run this script once from an Administrator PowerShell."
  }
} else {
  Write-Host "Firewall rule $ruleName already exists."
}

# Refuse to start if something already listens on the port (e.g. a stray node from an earlier run).
$busy = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($busy) {
  $proc = Get-Process -Id $busy.OwningProcess -ErrorAction SilentlyContinue
  throw "Port $Port is already in use by $($proc.ProcessName) (PID $($busy.OwningProcess)). Stop it (Stop-Process -Id $($busy.OwningProcess)) or pass -Port."
}

# 3. Build the game (the multiplayer server is built by `npm run mp:server`).
Push-Location $root
try {
  if (-not $SkipBuild) {
    Write-Host 'Building the game...'
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw 'Game build failed.' }
  } elseif (-not (Test-Path (Join-Path $root 'dist\index.html'))) {
    throw 'dist/ is missing; run without -SkipBuild.'
  }

  # 4. Serve.
  $env:MP_STATIC = 'dist'
  $env:MP_PORT = "$Port"
  if ($NoBots) { Remove-Item Env:\MP_BOTS -ErrorAction SilentlyContinue } else { $env:MP_BOTS = '1' }

  Write-Host ''
  Write-Host "Open on the phone:  http://${Ip}:$Port/?mp=ws://${Ip}:$Port/mp" -ForegroundColor Green
  Write-Host '(The ?mp= matters: a release build hides ONLINE without it. This opens the title screen; ?online would skip it.)'; Write-Host 'In game: ONLINE -> name -> LISTED to PRIVATE -> CREATE ROOM -> + ADD BOT (up to 3) -> START'
  Write-Host 'Stop with Ctrl+C.'
  Write-Host ''
  npm.cmd run mp:server
} finally {
  Pop-Location
  Write-Host ''
  Write-Host 'Server stopped.'
  if (Get-NetFirewallRule -Name $ruleName -ErrorAction SilentlyContinue) {
    Write-Host "Firewall rule $ruleName is still in place. Remove it when you are done testing: .\scripts\mp-lan.ps1 -RemoveFirewall (Administrator)."
  }
}
