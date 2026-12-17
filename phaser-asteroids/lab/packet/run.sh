#!/bin/bash
# Runs the network lab inside the packet lab (docs/multiplayer-packet-lab.md). Inside WSL or Linux, as an ordinary user, after
# `npm run lab:build` and after the helper is installed (lab/packet/install.sh). From Windows: npm run lab:packet [-- args].
#
#   bash lab/packet/run.sh                                   interactive lab, console in a Chrome window
#   bash lab/packet/run.sh --run-tours release-ladder-packet release-ladder-message
#
# It brings the namespace up (which also cleans whatever an interrupted run left), starts the edge relay outside it, runs the lab
# inside it as this user, and on any exit stops the relay and takes the namespace down again.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
cd "$root"

HELPER=/usr/local/sbin/hh-netlab
if ! sudo -n "$HELPER" status >/dev/null 2>&1; then
  echo "The packet lab's helper is not installed (or sudo cannot run it without a password). Install it once with:" >&2
  echo "  wsl.exe -u root -e bash lab/packet/install.sh $(id -un)      (from Windows)" >&2
  echo "  sudo bash lab/packet/install.sh $(id -un)                    (from Linux)" >&2
  exit 1
fi
[ -f dist-lab/node/main.js ] || { echo "the lab is not built: npm run lab:build" >&2; exit 1; }

# A Linux node: the lab must run in the namespace, so Windows' node (under /mnt) will not do.
node=${HH_NODE:-}
if [ -z "$node" ]; then
  for candidate in "$(command -v node || true)" "$HOME"/.local/opt/node-v*-linux-x64/bin/node; do
    if [ -x "$candidate" ] && [[ "$candidate" != /mnt/* ]]; then node=$candidate; fi
  done
fi
[ -n "$node" ] || { echo "no Linux node found: install one (or set HH_NODE)" >&2; exit 1; }

# Windows' browser and temporary folder, when this is WSL. The run id names this run's browser profiles (see cleanup).
run_id="r$$x$(date +%s)"
extra_env=("HH_RUN_ID=$run_id")
if [ -n "${WSL_DISTRO_NAME:-}" ]; then
  if [ -z "${CHROME_PATH:-}" ]; then
    for candidate in "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" "/mnt/c/Program Files (x86)/Google/Chrome/Application/chrome.exe" "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"; do
      [ -f "$candidate" ] && { CHROME_PATH=$candidate; break; }
    done
  fi
  wintemp=$(wslpath "$(/mnt/c/Windows/System32/cmd.exe /c 'echo %TEMP%' 2>/dev/null | tr -d '\r')")
  extra_env+=("WSL_DISTRO_NAME=$WSL_DISTRO_NAME" "WSL_INTEROP=${WSL_INTEROP:-}" "HH_WIN_TEMP=$wintemp")
fi
[ -n "${CHROME_PATH:-}" ] && extra_env+=("CHROME_PATH=$CHROME_PATH")

edge_pid=
cleanup() {
  # Every step runs whatever the one before it did: one failure must not leave the namespace behind.
  set +e
  trap - EXIT INT TERM HUP
  # A lab that was killed cannot close its browser, and ending the WSL side of an interop process does not always end Chrome:
  # stop every Windows browser this run started (its profiles carry the run id). First, while they still hold connections.
  if [ -n "${WSL_DISTRO_NAME:-}" ]; then
    timeout 60 /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -Command \
      "Get-CimInstance Win32_Process | Where-Object { \$_.CommandLine -like '*hh-lab-$run_id-*' -and \$_.Name -match '^(chrome|msedge)\.exe\$' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force -ErrorAction SilentlyContinue }" \
      >/dev/null 2>&1
  fi
  if [ -n "$edge_pid" ]; then
    kill "$edge_pid" 2>/dev/null
    for _ in $(seq 30); do kill -0 "$edge_pid" 2>/dev/null || break; sleep 0.1; done
    kill -9 "$edge_pid" 2>/dev/null
  fi
  sudo -n "$HELPER" down >/dev/null || echo "hh-netlab down failed: run it by hand (sudo $HELPER down)" >&2
}
trap cleanup EXIT
trap 'exit 130' INT TERM
trap 'exit 129' HUP

# One lab at a time: a second would find the first one's ports taken, and its exit would take the namespace from under it.
busy=$(sudo -n "$HELPER" status | sed -n 's/^processes: //p')
if [ -n "$busy" ] && [ "$busy" != 0 ]; then
  echo "$busy process(es) already run in the packet lab's namespace (another lab?). Stop them, or: sudo $HELPER down" >&2
  trap - EXIT
  exit 1
fi
# An orphaned lab browser (from a run that was killed) keeps reconnecting to these ports and would take seats in this run.
if [ -n "${WSL_DISTRO_NAME:-}" ]; then
  # A browser closed a moment ago may still be exiting: give it a few seconds.
  for _ in 1 2 3 4 5 6; do
    stray=$(/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -NonInteractive -Command \
      "@(Get-CimInstance Win32_Process | Where-Object { \$_.CommandLine -like '*hh-lab-*' -and \$_.Name -match '^(chrome|msedge)\.exe\$' }).Count" 2>/dev/null | tr -dc 0-9)
    [ "${stray:-0}" = 0 ] && break
    sleep 2
  done
  if [ "${stray:-0}" != 0 ]; then
    echo "$stray lab browser process(es) are already running (another lab, or one that did not close). Close them first." >&2
    trap - EXIT
    exit 1
  fi
fi
sudo -n "$HELPER" up
# Where the browser connects. Under WSL: WSL's own address, which Windows reaches directly over its virtual switch. Not the
# loopback address: that goes through Windows' localhost relay (wslrelay), a user-space hop of its own that has been seen to
# wedge when the same ports are bound and released repeatedly.
public=127.0.0.1
if [ -n "${WSL_DISTRO_NAME:-}" ]; then
  public=$(ip -4 -o addr show dev eth0 | awk '{ print $4 }' | cut -d/ -f1 | head -1)
  [ -n "$public" ] || { echo "no IPv4 address on eth0" >&2; exit 1; }
fi
# The console (8899) goes over the control link, which is never impaired; each player's port over that player's own link.
mappings=("tcp:$public:8899=10.231.0.2:8899")
for i in 1 2 3 4; do mappings+=("tcp:$public:$((9100 + i))=10.231.$i.2:$((9100 + i))"); done
"$node" "$here/edge.mjs" "${mappings[@]}" > >(sed 's/^/[edge] /') 2>&1 &
edge_pid=$!
for _ in $(seq 50); do
  (exec 3<>"/dev/tcp/$public/8899") 2>/dev/null && break
  sleep 0.1
done

# The lab itself, inside the namespace, as this user (the helper drops to the caller's identity and never runs it as root).
sudo -n "$HELPER" exec -- env HOME="$HOME" PATH="$PATH" "${extra_env[@]}" "$node" dist-lab/node/main.js --packet --public-host "$public" "$@"
