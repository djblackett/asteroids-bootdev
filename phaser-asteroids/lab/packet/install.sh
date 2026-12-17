#!/bin/bash
# Installs (or removes) the network lab's privileged helper. Run as root inside WSL or on a Linux machine:
#
#   sudo lab/packet/install.sh <user>          install for <user>, or reinstall after the helper changed
#   sudo lab/packet/install.sh --uninstall     take the namespace down and remove everything this installed
#
# From Windows, without a sudo password: wsl.exe -u root -e bash lab/packet/install.sh <user>
#
# What it installs, and nothing else:
#   /usr/local/sbin/hh-netlab                     the helper (root:root 0755)
#   /usr/local/libexec/hh-netlab/capture.py       its packet-size counter (root:root 0644)
#   /etc/sudoers.d/hh-netlab                      "<user> may run /usr/local/sbin/hh-netlab as root without a password"
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)

if [ "${1:-}" = --uninstall ]; then
  [ -x /usr/local/sbin/hh-netlab ] && /usr/local/sbin/hh-netlab down || true
  rm -f /etc/sudoers.d/hh-netlab /usr/local/sbin/hh-netlab
  rm -rf /usr/local/libexec/hh-netlab
  rm -f /run/hh-netlab.lock
  echo "hh-netlab removed"
  exit 0
fi

user=${1:-}
[[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "usage: install.sh <user> | --uninstall" >&2; exit 1; }
getent passwd "$user" >/dev/null || { echo "no user $user" >&2; exit 1; }
[ "$user" != root ] || { echo "install it for the user who runs the lab, not root" >&2; exit 1; }

# Copy, never link: the sources live in a tree the user can write, the installed copies only root can.
install -o root -g root -m 0755 "$here/hh-netlab" /usr/local/sbin/hh-netlab
install -d -o root -g root -m 0755 /usr/local/libexec/hh-netlab
install -o root -g root -m 0644 "$here/capture.py" /usr/local/libexec/hh-netlab/capture.py

rule=$(mktemp)
trap 'rm -f "$rule"' EXIT
cat >"$rule" <<EOF
# The network lab's helper only (phaser-asteroids/lab/packet). It checks its own arguments and logs every change it makes.
# Allowed calls are not logged by sudo: the lab reads counters every two seconds.
Defaults!/usr/local/sbin/hh-netlab !log_allowed
$user ALL=(root) NOPASSWD: /usr/local/sbin/hh-netlab
EOF
visudo -cqf "$rule"
install -o root -g root -m 0440 "$rule" /etc/sudoers.d/hh-netlab
visudo -cq
echo "hh-netlab installed for $user"
