"""Packet sizes on one network lab interface, for hh-netlab capture (installed root-owned beside it).

Counts what the interface actually carries, so the lab can show whether the kernel hands its qdiscs wire-sized packets or
offload-sized ones (GSO/TSO up to 64 KiB). Reads headers only and prints a summary: no addresses, ports or contents are kept.

    python3 -I -S capture.py <interface> <seconds>
"""
import json
import socket
import struct
import sys
import time

ETH_P_ALL = 0x0003
PACKET_OUTGOING = 4
WIRE_MAX = 1514  # Ethernet header + a 1500-byte MTU
BUCKETS = [100, 200, 576, 1000, 1514, 9000, 65536, 1 << 30]


def side():
    return {
        "packets": 0,
        "bytes": 0,
        "maxFrame": 0,
        "overWireFrames": 0,
        "sizes": {str(b): 0 for b in BUCKETS},
        "tcpSegments": 0,
        "tcpDataSegments": 0,
        "tcpMaxPayload": 0,
        "tcpRetransmissions": 0,
        "udpDatagrams": 0,
        "udpMaxPayload": 0,
        "other": 0,
    }


def main():
    if len(sys.argv) != 3 or not sys.argv[1].startswith("hhl-"):
        print("usage: capture.py hhl-<link> <seconds>", file=sys.stderr)
        return 2
    dev, seconds = sys.argv[1], min(60, max(1, int(sys.argv[2])))
    sock = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(ETH_P_ALL))
    sock.bind((dev, 0))
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 8 << 20)
    buf = bytearray(1 << 18)
    view = memoryview(buf)
    out, inn = side(), side()
    # Highest sequence end sent per flow, to spot retransmissions; flows are only keys in memory, never printed.
    highest = {}
    deadline = time.monotonic() + seconds
    limit = 500_000
    while out["packets"] + inn["packets"] < limit:
        left = deadline - time.monotonic()
        if left <= 0:
            break
        sock.settimeout(left)
        try:
            size, addr = sock.recvfrom_into(buf, 0, socket.MSG_TRUNC)
        except socket.timeout:
            break
        s = out if addr[2] == PACKET_OUTGOING else inn
        s["packets"] += 1
        s["bytes"] += size
        s["maxFrame"] = max(s["maxFrame"], size)
        if size > WIRE_MAX:
            s["overWireFrames"] += 1
        for b in BUCKETS:
            if size <= b:
                s["sizes"][str(b)] += 1
                break
        if size < 34 or struct.unpack_from("!H", view, 12)[0] != 0x0800:
            s["other"] += 1
            continue
        ihl = (buf[14] & 0x0F) * 4
        total = struct.unpack_from("!H", view, 16)[0]
        proto = buf[23]
        l4 = 14 + ihl
        if proto == 6 and size >= l4 + 20:
            doff = (buf[l4 + 12] >> 4) * 4
            payload = total - ihl - doff
            s["tcpSegments"] += 1
            s["tcpMaxPayload"] = max(s["tcpMaxPayload"], payload)
            if payload > 0:
                s["tcpDataSegments"] += 1
                seq = struct.unpack_from("!I", view, l4 + 4)[0]
                flow = (s is out, bytes(buf[26:34]), bytes(buf[l4 : l4 + 4]))
                end = seq + payload
                top = highest.get(flow)
                # Sequence numbers wrap; compare within half the space.
                if top is not None and ((top - end) & 0xFFFFFFFF) < 0x80000000:
                    s["tcpRetransmissions"] += 1
                else:
                    highest[flow] = end
        elif proto == 17 and size >= l4 + 8:
            s["udpDatagrams"] += 1
            s["udpMaxPayload"] = max(s["udpMaxPayload"], struct.unpack_from("!H", view, l4 + 4)[0] - 8)
        else:
            s["other"] += 1
    print(json.dumps({"interface": dev, "seconds": seconds, "wireMax": WIRE_MAX, "sent": out, "received": inn}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
