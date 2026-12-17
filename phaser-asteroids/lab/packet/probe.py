"""Transport-level probes for checking the packet lab's links, independent of the game (docs/multiplayer-packet-lab.md).

Runs as an ordinary user. One end runs inside the namespace (through `hh-netlab exec`), the other outside. Both ends share the
machine's monotonic clock, so one-way delay is measured directly.

    probe.py udp-sink   <ip:port> <seconds>                       receive numbered datagrams; print loss, reordering, delay
    probe.py udp-send   <ip:port> <seconds> <per-second> <bytes>  send numbered datagrams at a steady rate
    probe.py tcp-sink   <ip:port> <seconds>                       accept one connection, read until it ends; print throughput
    probe.py tcp-send   <ip:port> <bytes>                         send that many bytes as fast as TCP allows

Prints one JSON object.
"""
import json
import socket
import struct
import sys
import time

HEADER = struct.Struct("!IQ")  # sequence number, send time (ns, monotonic)


def addr(text):
    host, port = text.rsplit(":", 1)
    return host, int(port)


def pct(sorted_values, p):
    if not sorted_values:
        return None
    return sorted_values[max(0, min(len(sorted_values) - 1, int(-(-p * len(sorted_values) // 1)) - 1))]


def udp_sink(where, seconds):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
    sock.bind(addr(where))
    deadline = time.monotonic() + seconds
    seen = set()
    delays = []
    highest = -1
    reordered = 0
    duplicates = 0
    announced = None
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            break
        sock.settimeout(left)
        try:
            data = sock.recv(65536)
        except socket.timeout:
            break
        now = time.monotonic_ns()
        if len(data) < HEADER.size:
            continue
        seq, sent = HEADER.unpack_from(data)
        if seq == 0xFFFFFFFF:  # the sender's last word: how many it sent
            announced = sent
            break
        if seq in seen:
            duplicates += 1
            continue
        seen.add(seq)
        if seq < highest:
            reordered += 1
        highest = max(highest, seq)
        delays.append((now - sent) / 1e6)
    sent_count = announced if announced is not None else highest + 1
    # Loss bursts: runs of consecutive missing sequence numbers.
    bursts = []
    run = 0
    for seq in range(sent_count):
        if seq in seen:
            if run:
                bursts.append(run)
            run = 0
        else:
            run += 1
    if run:
        bursts.append(run)
    delays.sort()
    lost = sent_count - len(seen)
    print(json.dumps({
        "sent": sent_count,
        "received": len(seen),
        "lost": lost,
        "lossPct": round(100 * lost / sent_count, 3) if sent_count else None,
        "lossBursts": len(bursts),
        "meanBurst": round(sum(bursts) / len(bursts), 2) if bursts else 0,
        "maxBurst": max(bursts) if bursts else 0,
        "reordered": reordered,
        "duplicates": duplicates,
        "delayMs": {k: (round(v, 2) if v is not None else None) for k, v in {
            "min": delays[0] if delays else None,
            "p50": pct(delays, 0.5),
            "p95": pct(delays, 0.95),
            "p99": pct(delays, 0.99),
            "max": delays[-1] if delays else None,
            "mean": sum(delays) / len(delays) if delays else None,
        }.items()},
    }))


def udp_send(where, seconds, rate, size):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    target = addr(where)
    pad = b"\0" * max(0, size - HEADER.size)
    interval = 1 / rate
    start = time.monotonic()
    seq = 0
    while True:
        due = start + seq * interval
        now = time.monotonic()
        if now - start >= seconds:
            break
        if due > now:
            time.sleep(due - now)
        sock.sendto(HEADER.pack(seq, time.monotonic_ns()) + pad, target)
        seq += 1
    time.sleep(0.5)
    # Tell the sink how many were sent, several times, in case the link loses the first.
    for _ in range(20):
        sock.sendto(HEADER.pack(0xFFFFFFFF, seq), target)
        time.sleep(0.02)
    print(json.dumps({"sent": seq, "seconds": round(time.monotonic() - start, 3)}))


def tcp_sink(where, seconds):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(addr(where))
    server.listen(1)
    server.settimeout(seconds)
    conn, _ = server.accept()
    conn.settimeout(seconds)
    total = 0
    first = None
    while True:
        data = conn.recv(1 << 20)
        if not data:
            break
        if first is None:
            first = time.monotonic()
        total += len(data)
    took = time.monotonic() - (first or time.monotonic())
    print(json.dumps({"bytes": total, "seconds": round(took, 3), "kbitPerSecond": round(total * 8 / took / 1000, 1) if took > 0 else None}))


def tcp_send(where, count):
    sock = socket.create_connection(addr(where), timeout=60)
    block = b"\x55" * 65536
    left = count
    while left > 0:
        sent = sock.send(block[: min(left, len(block))])
        left -= sent
    sock.shutdown(socket.SHUT_WR)
    sock.recv(1)
    sock.close()
    print(json.dumps({"bytes": count}))


def main(argv):
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    mode, rest = argv[1], argv[2:]
    if mode == "udp-sink":
        udp_sink(rest[0], float(rest[1]))
    elif mode == "udp-send":
        udp_send(rest[0], float(rest[1]), float(rest[2]), int(rest[3]))
    elif mode == "tcp-sink":
        tcp_sink(rest[0], float(rest[1]))
    elif mode == "tcp-send":
        tcp_send(rest[0], int(rest[1]))
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
