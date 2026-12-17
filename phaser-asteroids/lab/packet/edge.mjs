/**
 * The packet lab's edge relay (docs/multiplayer-packet-lab.md). Runs outside the namespace as an ordinary user.
 *
 * Windows reaches WSL's loopback address, never the namespace inside it. So each port the browser uses is accepted here and carried
 * over that player's own veth pair into the namespace, where the lab listens:
 *
 *   browser ─ Windows loopback ─ WSL localhost forwarding ─▶ edge (here) ══ hhl-pN, impaired ══▶ lab stream proxy (inside)
 *
 * The connection across the veth is a genuine kernel TCP connection, so it is the one that loses packets, retransmits and backs
 * off. The legs before it are local and clean.
 *
 *   node lab/packet/edge.mjs tcp:127.0.0.1:8899=10.231.0.2:8899 tcp:127.0.0.1:9101=10.231.1.2:9101 ...
 *
 * A mapping names its transport so that datagram transports (WebTransport, WebRTC, native UDP) can be added beside TCP later;
 * only TCP is implemented.
 */
import { createServer, connect } from 'node:net';
import { fileURLToPath } from 'node:url';

const ADDRESS = '(\\d{1,3}(?:\\.\\d{1,3}){3}):(\\d{1,5})';
const MAPPING = new RegExp(`^(tcp|udp):${ADDRESS}=${ADDRESS}$`);

/** `tcp:127.0.0.1:9101=10.231.1.2:9101` → its parts. Throws with the reason. */
export function parseMapping(text) {
  const m = MAPPING.exec(text);
  if (!m) throw new Error(`not a mapping: "${text}" (tcp:<listen ip>:<port>=<target ip>:<port>)`);
  const [, transport, listenHost, listenPort, targetHost, targetPort] = m;
  if (transport !== 'tcp') throw new Error(`${transport}: only tcp is implemented so far`);
  for (const port of [listenPort, targetPort]) if (+port < 1 || +port > 65535) throw new Error(`bad port in "${text}"`);
  return { transport, listen: { host: listenHost, port: +listenPort }, target: { host: targetHost, port: +targetPort } };
}

/** Joins two sockets both ways. Back-pressure is TCP's own (pipe pauses a reader whose writer is full); a reset is passed on as a reset. */
function splice(a, b, counts) {
  a.setNoDelay(true);
  b.setNoDelay(true);
  a.pipe(b);
  b.pipe(a);
  const reset = (other) => () => {
    if (!other.destroyed) other.resetAndDestroy();
  };
  a.on('error', reset(b));
  b.on('error', reset(a));
  a.on('close', (hadError) => (hadError ? reset(b)() : b.end()));
  b.on('close', (hadError) => (hadError ? reset(a)() : a.end()));
  counts.open++;
  a.once('close', () => counts.open--);
}

/** Starts every mapping; resolves when all are listening. */
export async function startEdge(mappings, log = () => undefined) {
  const counts = { open: 0, accepted: 0, refused: 0 };
  const servers = [];
  // Every open socket, so closing does not wait on a peer that never hangs up (a browser left running keeps its connections).
  const sockets = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  for (const m of mappings) {
    const server = createServer((client) => {
      counts.accepted++;
      const upstream = connect({ host: m.target.host, port: m.target.port });
      track(client);
      track(upstream);
      let connected = false;
      upstream.once('connect', () => (connected = true));
      upstream.once('error', (e) => {
        if (!connected) counts.refused++;
        log(`edge ${m.listen.port} → ${m.target.host}:${m.target.port}: ${e.code ?? e.message}`);
      });
      splice(client, upstream, counts);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(m.listen.port, m.listen.host, resolve);
    });
    servers.push(server);
  }
  return {
    counts,
    close: () => {
      const closed = Promise.all(servers.map((s) => new Promise((done) => s.close(() => done()))));
      for (const socket of sockets) socket.destroy();
      return closed;
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mappings = process.argv.slice(2).map(parseMapping);
  if (mappings.length === 0) {
    console.error('usage: edge.mjs tcp:<listen ip>:<port>=<target ip>:<port> ...');
    process.exit(2);
  }
  const edge = await startEdge(mappings, (line) => console.error(line));
  console.log(`edge ready: ${mappings.map((m) => `${m.listen.port}→${m.target.host}`).join(' ')}`);
  const stop = () => {
    setTimeout(() => process.exit(0), 2000).unref();
    void edge.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
