#!/usr/bin/env bash
# Genuine packet-level impairment (delay, loss, rate) with Linux `tc netem`, for one player's port or for all four.
# The lab's proxies cannot drop packets; this can, so TCP's own retransmission and head-of-line blocking appear.
# Run the lab on the same Linux machine (or inside WSL) and leave its message and stream layers clean while using this.
#
# Superseded for measurement by the packet lab (npm run lab:packet, docs/multiplayer-packet-lab.md). netem here sits on the
# sending side of DEV, where TCP's segments are still GSO super-packets (up to 64 KiB on lo), so `loss` is drawn per write and
# loses far fewer wire packets than configured. Delay and rate are fine.
#
#   sudo lab/netem.sh apply <p1|p2|p3|p4|all> delay=80 jitter=20 loss=2 rate=2mbit
#   sudo lab/netem.sh show
#   sudo lab/netem.sh clear
#
# DEV (default lo) and PROXY_PORT (default 9101, player 1) override where it applies. Both directions of the player's
# connection between browser and lab are affected, so the round trip grows by twice `delay`.
set -euo pipefail

DEV="${DEV:-lo}"
BASE="${PROXY_PORT:-9101}"
usage() { sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }

case "${1:-}" in
  apply)
    target="${2:-}"; shift 2 || usage
    delay=0; jitter=0; loss=0; rate=""
    for setting in "$@"; do
      case "$setting" in
        delay=*) delay="${setting#*=}" ;;
        jitter=*) jitter="${setting#*=}" ;;
        loss=*) loss="${setting#*=}" ;;
        rate=*) rate="${setting#*=}" ;;
        *) usage ;;
      esac
    done
    case "$target" in
      p[1-4]) ports=("$((BASE + ${target#p} - 1))") ;;
      all) ports=("$BASE" "$((BASE + 1))" "$((BASE + 2))" "$((BASE + 3))") ;;
      *) usage ;;
    esac
    tc qdisc del dev "$DEV" root 2>/dev/null || true
    # Band 3 (netem) takes only what the filters send to it; everything else passes untouched.
    tc qdisc add dev "$DEV" root handle 1: prio bands 3 priomap 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
    tc qdisc add dev "$DEV" parent 1:3 handle 30: netem delay "${delay}ms" "${jitter}ms" loss "${loss}%" ${rate:+rate "$rate"}
    for port in "${ports[@]}"; do
      for field in sport dport; do
        tc filter add dev "$DEV" parent 1: protocol ip prio 1 u32 match ip "$field" "$port" 0xffff flowid 1:3
      done
    done
    echo "netem on $DEV for port(s) ${ports[*]}: delay ${delay}ms jitter ${jitter}ms loss ${loss}% ${rate:+rate $rate}"
    ;;
  show) tc -s qdisc show dev "$DEV"; tc filter show dev "$DEV" ;;
  clear) tc qdisc del dev "$DEV" root 2>/dev/null || true; echo "netem cleared from $DEV" ;;
  *) usage ;;
esac
