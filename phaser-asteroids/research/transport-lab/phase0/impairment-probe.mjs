/**
 * Phase 0: can one server process speak TCP, QUIC, SCTP and UDP over the packet lab's links, and does netem act on all four?
 * A feasibility check, NOT a comparison: one library per protocol, default settings, a few short runs, no game.
 *
 * The server half runs inside the namespace, the client half outside; both read the same kernel's monotonic clock, so one-way
 * delay needs no clock synchronisation. The server sends one numbered message every 33 ms on every channel. One link each:
 *   p1 WebSocket (TCP, no TLS) · p2 WebTransport (a datagram session and a one-stream session) · p3 WebRTC data channels
 *   (unordered without retransmission, and reliable ordered, on two peer connections) · p4 plain UDP
 * WebRTC signalling goes over the control link c0. ICE must be pinned to p3 on both ends: left alone it gathers every interface in
 * the namespace and may pick c0, which is never impaired.
 *
 *   server: impairment-probe.mjs server <cert.pem> <key.pem>
 *   client: impairment-probe.mjs client <cert.pem> <seconds> <bytes>      (prints JSON)
 */
import { createHash, X509Certificate } from 'node:crypto';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';

const [, , role, certPath, a3, a4] = process.argv;
const now = () => Number(process.hrtime.bigint()) / 1e6;
const HEADER = 16;
const EVERY_MS = 1000 / 30;

function message(seq, bytes) {
  const b = Buffer.alloc(bytes, 7);
  b.writeDoubleLE(seq, 0);
  b.writeDoubleLE(now(), 8);
  return b;
}

/** Sends `count` messages at a steady rate; `send` may throw or refuse. */
function pump(count, bytes, send) {
  let seq = 0;
  let next = now();
  const tick = () => {
    while (now() >= next && seq < count) {
      try {
        send(message(seq, bytes));
      } catch {
        /* a refused message counts as lost at the receiver */
      }
      seq++;
      next += EVERY_MS;
    }
    if (seq < count) setTimeout(tick, Math.max(0, next - now()));
  };
  tick();
}

const { WebTransport, Http3Server } = await import('@fails-components/webtransport');
const rtc = (await import('node-datachannel')).default;

/** Length-prefixed messages on a byte stream. */
const framed = (b) => {
  const h = Buffer.alloc(4);
  h.writeUInt32LE(b.length);
  return Buffer.concat([h, b]);
};

if (role === 'server') {
  const cert = readFileSync(certPath, 'utf8');
  const key = readFileSync(a3, 'utf8');

  new WebSocketServer({ host: '10.231.1.2', port: 5001, perMessageDeflate: false }).on('connection', (ws) => {
    ws.on('message', (m) => {
      const { count, bytes } = JSON.parse(m.toString());
      pump(count, bytes, (b) => ws.send(b));
    });
  });

  const h3 = new Http3Server({ host: '10.231.2.2', port: 5002, secret: 'phase0', cert, privKey: key });
  h3.startServer();
  await h3.ready;
  const serve = async (path, start) => {
    const sessions = (await h3.sessionStream(path)).getReader();
    for (;;) {
      const { value: session, done } = await sessions.read();
      if (done) return;
      void session.ready.then(async () => {
        const incoming = session.incomingUnidirectionalStreams.getReader();
        const { value: stream } = await incoming.read();
        const { value } = await stream.getReader().read();
        const { count, bytes } = JSON.parse(Buffer.from(value).toString());
        await start(session, count, bytes);
      }).catch((e) => console.error(path, String(e)));
    }
  };
  void serve('/datagram', async (session, count, bytes) => {
    const w = (session.datagrams.createWritable?.() ?? session.datagrams.writable).getWriter();
    pump(count, bytes, (b) => void w.write(b).catch(() => undefined));
  });
  void serve('/stream', async (session, count, bytes) => {
    const w = (await session.createUnidirectionalStream()).getWriter();
    pump(count, bytes, (b) => void w.write(framed(b)).catch(() => undefined));
  });

  const udp = dgram.createSocket('udp4');
  udp.on('message', (m, from) => {
    const { count, bytes } = JSON.parse(m.toString());
    pump(count, bytes, (b) => udp.send(b, from.port, from.address));
  });
  udp.bind(5004, '10.231.4.2');

  new WebSocketServer({ host: '10.231.0.2', port: 5000 }).on('connection', (ws) => {
    const pc = new rtc.PeerConnection('server', { iceServers: [], bindAddress: '10.231.3.2' });
    pc.onLocalDescription((sdp, type) => ws.send(JSON.stringify({ sdp, type })));
    pc.onLocalCandidate((candidate, mid) => ws.send(JSON.stringify({ candidate, mid })));
    pc.onDataChannel((dc) => {
      dc.onMessage((m) => {
        const { count, bytes } = JSON.parse(m.toString());
        pump(count, bytes, (b) => dc.sendMessageBinary(b));
      });
    });
    ws.on('message', (m) => {
      const s = JSON.parse(m.toString());
      if (s.sdp) pc.setRemoteDescription(s.sdp, s.type);
      else pc.addRemoteCandidate(s.candidate, s.mid);
    });
    ws.on('close', () => pc.close());
  });
  console.log('ready');
} else {
  const seconds = Number(a3);
  const bytes = Number(a4);
  const count = Math.round(seconds * 30);
  const ask = JSON.stringify({ count, bytes });
  const hash = createHash('sha256').update(new X509Certificate(readFileSync(certPath)).raw).digest();
  const channels = {};
  const notes = {};

  const receiver = (name) => {
    const got = (channels[name] = { seen: new Set(), delay: [], gaps: [], late: 0, last: null, newest: -1 });
    return (buffer) => {
      const b = Buffer.from(buffer);
      const at = now();
      const seq = b.readDoubleLE(0);
      if (got.seen.has(seq)) return;
      got.seen.add(seq);
      got.delay.push(at - b.readDoubleLE(8));
      if (seq < got.newest) got.late++;
      else {
        // The gap between arrivals that move the newest state on: what a freshness-first client feels.
        if (got.last !== null) got.gaps.push(at - got.last);
        got.last = at;
        got.newest = seq;
      }
    };
  };

  const setup = {
    async websocket() {
      const ws = new WebSocket('ws://10.231.1.2:5001');
      const on = receiver('ws (TCP)');
      ws.on('message', on);
      await new Promise((r, j) => ws.once('open', r).once('error', j));
      return () => ws.send(ask);
    },
    async webtransport(path, name) {
      const wt = new WebTransport(`https://10.231.2.2:5002${path}`, { serverCertificateHashes: [{ algorithm: 'sha-256', value: hash }] });
      await wt.ready;
      notes[`${name} maxDatagramSize`] = wt.datagrams.maxDatagramSize;
      const on = receiver(name);
      if (path === '/datagram') {
        void (async () => {
          const r = wt.datagrams.readable.getReader();
          for (;;) {
            const { value, done } = await r.read();
            if (done) return;
            on(value);
          }
        })().catch(() => undefined);
      } else {
        void (async () => {
          const { value: stream } = await wt.incomingUnidirectionalStreams.getReader().read();
          const r = stream.getReader();
          let held = Buffer.alloc(0);
          for (;;) {
            const { value, done } = await r.read();
            if (done) return;
            held = Buffer.concat([held, value]);
            while (held.length >= 4 && held.length >= 4 + held.readUInt32LE(0)) {
              const n = held.readUInt32LE(0);
              on(held.subarray(4, 4 + n));
              held = held.subarray(4 + n);
            }
          }
        })().catch(() => undefined);
      }
      return async () => {
        const w = (await wt.createUnidirectionalStream()).getWriter();
        await w.write(Buffer.from(ask));
      };
    },
    async webrtc(name, init) {
      const signal = new WebSocket('ws://10.231.0.2:5000');
      await new Promise((r, j) => signal.once('open', r).once('error', j));
      const pc = new rtc.PeerConnection(name, { iceServers: [], bindAddress: '10.231.3.1' });
      pc.onLocalDescription((sdp, type) => signal.send(JSON.stringify({ sdp, type })));
      pc.onLocalCandidate((candidate, mid) => signal.send(JSON.stringify({ candidate, mid })));
      signal.on('message', (m) => {
        const s = JSON.parse(m.toString());
        if (s.sdp) pc.setRemoteDescription(s.sdp, s.type);
        else pc.addRemoteCandidate(s.candidate, s.mid);
      });
      const on = receiver(name);
      const dc = pc.createDataChannel(name, init);
      dc.onMessage(on);
      await new Promise((r) => dc.onOpen(r));
      const pair = pc.getSelectedCandidatePair();
      notes[`${name} path`] = `${pair?.local?.address} <-> ${pair?.remote?.address}`;
      notes[`${name} maxMessageSize`] = dc.maxMessageSize();
      return () => dc.sendMessage(ask);
    },
    async udp() {
      const s = dgram.createSocket('udp4');
      s.on('message', receiver('udp'));
      await new Promise((r) => s.bind(0, '10.231.4.1', r));
      // The request itself can be lost: that is what a reliable layer is for. Here it is simply sent again until answered.
      return () => {
        const again = () => channels.udp.seen.size === 0 && (s.send(ask, 5004, '10.231.4.2'), setTimeout(again, 2000));
        again();
      };
    },
  };

  const started = [];
  for (const [name, make] of [
    ['ws', () => setup.websocket()],
    ['wt datagram', () => setup.webtransport('/datagram', 'WebTransport datagrams (QUIC)')],
    ['wt stream', () => setup.webtransport('/stream', 'WebTransport one stream (QUIC)')],
    ['dc unreliable', () => setup.webrtc('data channel, unordered, no retransmission (SCTP)', { unordered: true, maxRetransmits: 0 })],
    ['dc reliable', () => setup.webrtc('data channel, reliable ordered (SCTP)', {})],
    ['udp', () => setup.udp()],
  ]) {
    const began = now();
    try {
      started.push(await Promise.race([make(), new Promise((_, j) => setTimeout(() => j(new Error('timed out')), 15000))]));
      notes[`${name} connect ms`] = Math.round(now() - began);
    } catch (e) {
      notes[`${name} failed`] = String(e);
    }
  }
  for (const start of started) await start();
  await new Promise((r) => setTimeout(r, seconds * 1000 + 3000));

  const q = (xs, p) => {
    const s = [...xs].sort((a, b) => a - b);
    return s.length ? Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))] * 10) / 10 : null;
  };
  const rows = Object.fromEntries(
    Object.entries(channels).map(([name, c]) => [
      name,
      { sent: count, deliveredPct: Math.round((1000 * c.seen.size) / count) / 10, outOfOrder: c.late, delayP50: q(c.delay, 0.5), delayP99: q(c.delay, 0.99), delayMax: q(c.delay, 1), gapP99: q(c.gaps, 0.99), gapMax: q(c.gaps, 1) },
    ]),
  );
  console.log(JSON.stringify({ seconds, bytes, notes, rows }, null, 1));
  process.exit(0);
}
