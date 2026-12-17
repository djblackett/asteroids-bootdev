"""Checks the packet lab's links before any game is measured over them (docs/multiplayer-packet-lab.md#validation).

Run inside WSL (or Linux) as the user the helper was installed for, with no lab running:

    python3 lab/packet/validate.py                  everything; writes lab/results/<time>-packet-validation/
    python3 lab/packet/validate.py --quick          shorter probes

What it checks:
  granularity   what size of packet the qdisc and the wire actually see, with segmentation/receive offloads off and on
  accuracy      configured delay, jitter, loss, loss bursts and rate against what UDP and TCP probes observe
  ordering      jitter with reorder=keep (the default) and reorder=allow
  scoping       direction and per-player isolation, the control link, rejected arguments, nothing changed outside the lab
  cleanup       an interrupted run (impairment left on, a process left in the namespace) is undone by up/down, twice over
"""
import datetime
import hashlib
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
HELPER = ["sudo", "-n", "/usr/local/sbin/hh-netlab"]
PROBE = [sys.executable, os.path.join(HERE, "probe.py")]
QUICK = "--quick" in sys.argv
results = []


def helper(*args, check=True):
    done = subprocess.run(HELPER + list(args), capture_output=True, text=True)
    if check and done.returncode != 0:
        raise RuntimeError(f"hh-netlab {' '.join(args)}: {done.stderr.strip()}")
    return done


def inside(*args):
    """A probe inside the namespace (the server's side), started in the background."""
    return subprocess.Popen(HELPER + ["exec", "--"] + PROBE + list(args), stdout=subprocess.PIPE, text=True)


def outside(*args):
    return subprocess.Popen(PROBE + list(args), stdout=subprocess.PIPE, text=True)


def finish(proc, timeout=180):
    out, _ = proc.communicate(timeout=timeout)
    return json.loads(out.strip().splitlines()[-1])


def record(group, name, ok, configured, observed, note=""):
    results.append({"group": group, "name": name, "ok": ok, "configured": configured, "observed": observed, "note": note})
    print(f"[{'ok' if ok else 'FAIL'}] {group}: {name}: {json.dumps(observed)}", flush=True)


def qdisc_counts(direction, link="p1"):
    """Packets and bytes the netem qdisc on that side has sent, and dropped."""
    out = helper("stats").stdout
    section = out.split(f"@@ qdisc {direction} {link}\n", 1)[1].split("\n@@", 1)[0].strip()
    rows = json.loads(section) if section else []
    row = rows[0] if rows else {}
    return {"packets": row.get("packets", 0), "bytes": row.get("bytes", 0), "drops": row.get("drops", 0)}


def udp(direction, seconds, rate, size, link="p1", port=7100):
    """Numbered datagrams over one link, in one direction. Up: sender outside, sink inside; down: the reverse."""
    i = link[1]
    if direction == "up":
        sink = inside("udp-sink", f"10.231.{i}.2:{port}", str(seconds + 6))
        time.sleep(0.6)
        send = outside("udp-send", f"10.231.{i}.2:{port}", str(seconds), str(rate), str(size))
    else:
        sink = outside("udp-sink", f"10.231.{i}.1:{port}", str(seconds + 6))
        time.sleep(0.6)
        send = inside("udp-send", f"10.231.{i}.1:{port}", str(seconds), str(rate), str(size))
    finish(send)
    return finish(sink)


def tcp(direction, count, link="p1", port=7200):
    i = link[1]
    if direction == "up":
        sink = inside("tcp-sink", f"10.231.{i}.2:{port}", "120")
        time.sleep(0.6)
        send = outside("tcp-send", f"10.231.{i}.2:{port}", str(count))
    else:
        sink = outside("tcp-sink", f"10.231.{i}.1:{port}", "120")
        time.sleep(0.6)
        send = inside("tcp-send", f"10.231.{i}.1:{port}", str(count))
    finish(send)
    return finish(sink)


def outside_state():
    """Everything of the distro's own network that the helper must never touch, as one fingerprint and a readable summary."""
    parts = {}

    def run(name, *cmd):
        done = subprocess.run(list(cmd), capture_output=True, text=True)
        parts[name] = done.stdout

    run("links", "ip", "-br", "link")
    run("addresses", "ip", "-br", "addr")
    run("routes", "ip", "route", "show", "table", "all")
    run("rules", "ip", "rule")
    run("qdisc", "tc", "qdisc", "show")
    for key in ("links", "addresses", "qdisc"):
        parts[key] = "\n".join(line for line in parts[key].splitlines() if "hhl-" not in line)
    parts["routes"] = "\n".join(line for line in parts["routes"].splitlines() if "hhl-" not in line and "10.231." not in line)
    for path in ("/proc/sys/net/ipv4/ip_forward", "/proc/sys/net/ipv4/conf/all/forwarding", "/proc/sys/net/ipv6/conf/all/forwarding"):
        with open(path) as f:
            parts[path] = f.read().strip()
    digest = hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()[:16]
    return digest, parts


def granularity():
    for state in ("off", "on"):
        helper("offload", state)
        # netem drops whole skbs but counts packets in segments (gso_segs), so its packet counter alone cannot show what it handled.
        # Loss can: with offloads on, one drop takes a whole super-packet, many wire packets at once.
        helper("impair", "p1", "up", "delay=1", "loss=1")
        before = qdisc_counts("up")
        # Captured where the packets arrive, before the ingress redirect: exactly what the netem on that direction's IFB gets.
        cap = subprocess.Popen(HELPER + ["capture", "p1n", "8"], stdout=subprocess.PIPE, text=True)
        time.sleep(0.5)
        flow = tcp("up", 16 << 20)
        captured = finish(cap)
        after = qdisc_counts("up")
        sent = captured["received"]
        drops = after["drops"] - before["drops"]
        segments = after["packets"] - before["packets"]
        observed = {
            "qdiscSegments": segments,
            "qdiscDrops": drops,
            "dropsPerSegmentPct": round(100 * drops / segments, 3) if segments else None,
            "wireMaxFrame": sent["maxFrame"],
            "framesOverWireSize": sent["overWireFrames"],
            "tcpMaxPayload": sent["tcpMaxPayload"],
            "capturedRetransmissions": sent["tcpRetransmissions"],
            "goodputKbit": flow["kbitPerSecond"],
        }
        expect_small = state == "off"
        rate = 100 * drops / segments if segments else 0
        ok = (sent["maxFrame"] <= 1514 and 0.6 < rate < 1.4) if expect_small else sent["maxFrame"] > 1514
        record("granularity", f"bulk TCP, 16 MiB, offloads {state}", ok, f"offloads {state}, MTU 1500, netem delay=1 loss=1", observed,
               "wire-sized packets: each netem drop is one wire packet" if expect_small
               else "super-packets up to 64 KiB leave the qdisc: one netem drop removes up to 45 wire packets at once, so 1 % configured is not 1 % of packets")
    helper("offload", "off")
    helper("clear", "all")


def accuracy():
    secs = 6 if QUICK else 12
    # Delay, both directions, separately.
    for direction in ("up", "down"):
        helper("clear", "all")
        helper("impair", "p1", direction, "delay=40")
        r = udp(direction, secs, 200, 200)
        ok = abs(r["delayMs"]["p50"] - 40) < 2 and r["delayMs"]["p99"] < 45 and r["lost"] == 0
        record("accuracy", f"delay 40 ms {direction}", ok, f"{direction} delay=40", r["delayMs"])
    # Jitter: order kept, and order allowed.
    for reorder in ("keep", "allow"):
        helper("clear", "all")
        helper("impair", "p1", "up", "delay=40", "jitter=20", f"reorder={reorder}")
        r = udp("up", secs, 500, 200)
        ok = (r["reordered"] == 0) if reorder == "keep" else (r["reordered"] > 0)
        record("ordering", f"jitter ±20 ms, reorder={reorder}", ok, "up delay=40 jitter=20 (uniform)",
               {"reordered": r["reordered"], "received": r["received"], **r["delayMs"]},
               "keep: a late packet holds back the ones behind it, as a FIFO queue does" if reorder == "keep" else "allow: netem's own behaviour")
    # Random loss.
    helper("clear", "all")
    helper("impair", "p1", "up", "loss=2")
    before = qdisc_counts("up")
    r = udp("up", 10 if QUICK else 20, 1000, 200)
    after = qdisc_counts("up")
    n = r["sent"]
    sigma = (0.02 * 0.98 / n) ** 0.5 * 100
    ok = abs(r["lossPct"] - 2) < 4 * sigma
    record("accuracy", "random loss 2 %", ok, "up loss=2",
           {"sent": n, "lossPct": r["lossPct"], "meanBurst": r["meanBurst"], "maxBurst": r["maxBurst"], "netemDrops": after["drops"] - before["drops"], "fourSigma": round(4 * sigma, 3)})
    # Bursty loss.
    helper("clear", "all")
    helper("impair", "p1", "up", "loss=2", "burst=3")
    r = udp("up", 10 if QUICK else 30, 1000, 200)
    ok = 1.2 < r["lossPct"] < 2.8 and 2.4 < r["meanBurst"] < 3.6
    record("accuracy", "bursty loss 2 %, mean burst 3", ok, "up loss=2 burst=3 (Gilbert)",
           {"sent": r["sent"], "lossPct": r["lossPct"], "meanBurst": r["meanBurst"], "maxBurst": r["maxBurst"]},
           "a burst model converges slowly: a run of this length lands within about ±0.6 % of the configured loss")
    # Rate.
    for direction in ("up", "down"):
        helper("clear", "all")
        helper("impair", "p1", direction, "rate=2000", "limit=200")
        r = tcp(direction, 1 << 20)
        expected = 2000 * 1448 / 1514
        ok = abs(r["kbitPerSecond"] - expected) / expected < 0.08
        record("accuracy", f"rate 2000 kbit/s {direction}", ok, f"{direction} rate=2000 limit=200",
               {"goodputKbit": r["kbitPerSecond"], "expectedGoodputKbit": round(expected)}, "netem counts Ethernet frames; TCP goodput is the payload share")
    helper("clear", "all")


def scoping():
    secs = 4 if QUICK else 6
    # Direction: up only.
    helper("impair", "p1", "up", "delay=50")
    up = udp("up", secs, 100, 200)
    down = udp("down", secs, 100, 200)
    ok = up["delayMs"]["p50"] > 48 and down["delayMs"]["p50"] < 2
    record("scoping", "p1 up only", ok, "p1 up delay=50", {"upP50": up["delayMs"]["p50"], "downP50": down["delayMs"]["p50"]})
    helper("clear", "all")
    # Isolation: p2 impaired, p1 clean.
    helper("impair", "p2", "both", "delay=50", "loss=5")
    p1 = udp("up", secs, 200, 200, link="p1")
    p2 = udp("up", secs, 200, 200, link="p2", port=7101)
    ok = p1["delayMs"]["p50"] < 2 and p1["lost"] == 0 and p2["delayMs"]["p50"] > 48
    record("scoping", "p2 impaired, p1 untouched", ok, "p2 both delay=50 loss=5",
           {"p1P50": p1["delayMs"]["p50"], "p1Lost": p1["lost"], "p2P50": p2["delayMs"]["p50"], "p2LossPct": p2["lossPct"]})
    helper("clear", "all")
    # Rejected arguments: each must fail and change nothing.
    bad = [
        ["impair", "c0", "both", "delay=10"],
        ["impair", "eth0", "both", "delay=10"],
        ["impair", "p1", "sideways", "delay=10"],
        ["impair", "p1", "up", "delay=-5"],
        ["impair", "p1", "up", "delay=10;reboot"],
        ["impair", "p1", "up", "delay=10", "delay=20"],
        ["impair", "p1", "up", "loss=101"],
        ["impair", "p1", "up", "rate=1e9"],
        ["impair", "p1", "up", "dev=eth0"],
        ["impair", "p1", "up", "dist=../../etc/passwd"],
        ["clear", "lo"],
        ["capture", "eth0", "5"],
        ["capture", "p1h", "3600"],
        ["offload", "maybe"],
        ["exec", "id"],
        ["up", "extra"],
        ["unknown"],
    ]
    digest_before, _ = outside_state()
    status_before = helper("status").stdout
    refused = []
    for args in bad:
        done = helper(*args, check=False)
        refused.append({"args": " ".join(args), "exit": done.returncode, "says": done.stderr.strip().splitlines()[-1] if done.stderr.strip() else ""})
    digest_after, _ = outside_state()
    status_after = helper("status").stdout
    ok = all(r["exit"] != 0 for r in refused) and digest_before == digest_after and status_before == status_after
    record("scoping", "bad arguments refused, nothing changed", ok, f"{len(bad)} invalid calls", {"refused": sum(r["exit"] != 0 for r in refused), "of": len(bad)})
    results[-1]["detail"] = refused
    # exec never runs as root.
    who = subprocess.run(HELPER + ["exec", "--", "id", "-u"], capture_output=True, text=True).stdout.strip()
    caps = subprocess.run(HELPER + ["exec", "--", "grep", "CapEff", "/proc/self/status"], capture_output=True, text=True).stdout.split()
    ok = who == str(os.getuid()) and caps[-1] == "0000000000000000"
    record("scoping", "exec runs as the caller, without capabilities", ok, "hh-netlab exec -- id -u", {"uid": who, "effectiveCaps": caps[-1] if caps else None})


def cleanup(baseline_digest):
    # An interrupted run: impairment left on, a process left running in the namespace.
    helper("impair", "all", "both", "delay=100", "loss=3")
    stray = subprocess.Popen(HELPER + ["exec", "--", "sleep", "600"], stdout=subprocess.DEVNULL)
    time.sleep(0.5)
    helper("up")  # a new run starts with up
    status = helper("status").stdout
    clean_after_up = "netem" not in status
    record("cleanup", "up after an interrupted run leaves every link clean", clean_after_up, "impairment on all links, then up", {"netemLeft": status.count("netem")})
    helper("down")
    stray.wait(timeout=10)
    gone = helper("status").stdout.strip() == "namespace: absent"
    again = helper("down", check=False).returncode == 0
    digest, _ = outside_state()
    ok = gone and again and stray.returncode is not None and digest == baseline_digest
    record("cleanup", "down stops what ran inside, removes everything, and can be repeated", ok, "down, down",
           {"namespaceGone": gone, "secondDownOk": again, "strayProcessEnded": stray.returncode is not None, "outsideUnchanged": digest == baseline_digest})


def markdown(meta):
    lines = ["# Packet lab validation", "", f"Created {meta['createdAt']} on {meta['kernel']}.", ""]
    passed = sum(r["ok"] for r in results)
    lines.append(f"**{passed} of {len(results)} checks passed.**")
    group = None
    for r in results:
        if r["group"] != group:
            group = r["group"]
            lines += ["", f"## {group}", "", "| check | result | configured | observed | note |", "|---|---|---|---|---|"]
        lines.append(f"| {r['name']} | {'ok' if r['ok'] else '**FAIL**'} | {r['configured']} | {json.dumps(r['observed'])} | {r['note']} |")
    for r in results:
        if "detail" in r:
            lines += ["", "### Refused calls", "", "| call | exit | message |", "|---|---:|---|"]
            lines += [f"| `{d['args']}` | {d['exit']} | {d['says']} |" for d in r["detail"]]
    return "\n".join(lines) + "\n"


def main():
    started = datetime.datetime.now(datetime.timezone.utc)
    helper("down", check=False)
    baseline_digest, _ = outside_state()
    helper("up")
    try:
        granularity()
        accuracy()
        scoping()
    finally:
        helper("clear", "all", check=False)
        helper("offload", "off", check=False)
    cleanup(baseline_digest)
    meta = {"createdAt": started.isoformat(timespec="seconds"), "kernel": os.uname().release, "quick": QUICK}
    out = os.path.join(ROOT, "lab", "results", started.strftime("%Y-%m-%dT%H-%M-%SZ") + "-packet-validation")
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "validation.json"), "w") as f:
        json.dump({**meta, "results": results}, f, indent=2)
    with open(os.path.join(out, "validation.md"), "w") as f:
        f.write(markdown(meta))
    print(f"written: {out}")
    return 0 if all(r["ok"] for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
