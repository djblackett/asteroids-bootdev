#!/bin/bash
# Runs impairment-probe.mjs over the packet lab's links, clean and impaired (WSL/Linux, helper installed: lab/packet/install.sh).
# Dependencies go in a directory of their own on the Linux file system, never into the game's node_modules.
#   bash research/transport-lab/phase0/impairment-probe.sh [out dir] [all|node|browser]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
out=${1:-$here/results}
work=$HOME/.cache/hh-transport-phase0
H=/usr/local/sbin/hh-netlab
export PATH=$(ls -d "$HOME"/.local/opt/node-v*-linux-x64/bin | tail -1):$PATH
mkdir -p "$work" "$out"
out=$(cd "$out" && pwd) # absolute: the script changes directory below
cp "$here"/package.json "$here"/*.mjs "$work"/
cd "$work"
[ -d node_modules/playwright-core ] || npm install --no-audit --no-fund
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 13 -subj /CN=hh-lab -addext subjectAltName=IP:10.231.2.2 -keyout key.pem -out cert.pem 2>/dev/null
busy=$(sudo -n $H status | sed -n 's/^processes: //p')
[ -z "$busy" ] || [ "$busy" = 0 ] || { echo "the packet lab is in use" >&2; exit 1; }
trap 'sudo -n $H down >/dev/null || true' EXIT
run() { # name, bytes, impair arguments...
  local name=$1 bytes=$2; shift 2
  sudo -n $H up >/dev/null
  [ $# -eq 0 ] || sudo -n $H impair all both "$@" >/dev/null
  sudo -n $H exec -- env PATH="$PATH" node "$work/impairment-probe.mjs" server cert.pem key.pem >server.log 2>&1 &
  for _ in $(seq 50); do grep -q ready server.log && break; sleep 0.2; done
  if [ "$client" = browser ]; then node browser-check.mjs cert.pem 15 "$bytes" | tee "$out/probe-$name.json"
  else node impairment-probe.mjs client cert.pem 15 "$bytes" | tee "$out/probe-$name.json"; fi
  sudo -n $H stats >"$out/probe-$name.netem.txt" 2>&1 || true
  sudo -n $H down >/dev/null
  wait || true
}
only=${2:-all} # all | node | browser
if [ "$only" != browser ]; then
  client=node
  run clean 320
  run delay-loss 320 delay=40 jitter=4 loss=5
  run delay-loss-1700B 1700 delay=40 jitter=4 loss=5
fi
if [ "$only" != node ]; then
  client=browser
  run browser-delay-loss 320 delay=40 jitter=4 loss=5
fi
