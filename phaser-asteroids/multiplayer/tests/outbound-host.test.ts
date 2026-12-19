import { randomBytes } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { NO_INPUT } from '../../src/core/player';
import { NetConnection } from '../../src/net/client/connection';
import { OnlineGame } from '../../src/net/client/onlineGame';
import { PROTOCOL_VERSION } from '../../src/net/protocol';
import { DEFLATE, startHost, type RunningHost } from '../server';

/** Real sockets: what goes on the wire (compression per frame) and what the real client sends back (acknowledgements). */

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let host: RunningHost | null = null;
const cleanup: Array<() => void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0)) fn();
  await host?.close();
  host = null;
});

interface Frame {
  compressed: boolean;
  opcode: number;
  payload: Buffer;
}

/** A WebSocket client by hand, so each frame's RSV1 bit (compressed or not) can be seen. */
async function rawClient(port: number, deflate: boolean): Promise<{ frames: Frame[]; send: (text: string) => void; extensions: string; socket: Socket }> {
  const socket = connect(port, '127.0.0.1');
  await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
  socket.write(
    [
      'GET /mp HTTP/1.1',
      'Host: 127.0.0.1',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      ...(deflate ? ['Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits'] : []),
      '',
      '',
    ].join('\r\n'),
  );
  const frames: Frame[] = [];
  let buffer = Buffer.alloc(0);
  let headers = '';
  await new Promise<void>((resolve) => {
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!headers) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        headers = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 4);
        resolve();
      }
      for (;;) {
        if (buffer.length < 2) return;
        const b0 = buffer[0] as number;
        let len = (buffer[1] as number) & 0x7f;
        let at = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          at = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          at = 10;
        }
        if (buffer.length < at + len) return;
        frames.push({ compressed: (b0 & 0x40) !== 0, opcode: b0 & 0x0f, payload: buffer.subarray(at, at + len) });
        buffer = buffer.subarray(at + len);
      }
    });
  });
  const send = (text: string): void => {
    const payload = Buffer.from(text);
    const mask = randomBytes(4);
    const head = payload.length < 126 ? Buffer.from([0x81, 0x80 | payload.length]) : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    const masked = Buffer.from(payload.map((b, i) => b ^ (mask[i % 4] as number)));
    socket.write(Buffer.concat([head, mask, masked]));
  };
  cleanup.push(() => socket.destroy());
  return { frames, send, extensions: /sec-websocket-extensions: ([^\r\n]*)/i.exec(headers)?.[1] ?? '', socket };
}

/** A compressed frame's text (permessage-deflate, with the shared context: frames must be inflated in order). */
function texts(frames: Frame[]): string[] {
  // Context takeover: one inflater for the whole stream, fed frame by frame. inflateRawSync has no state, so the stream is
  // rebuilt up to each frame instead.
  const out: string[] = [];
  let stream = Buffer.alloc(0);
  for (const f of frames) {
    if (!f.compressed) {
      out.push(f.payload.toString());
      continue;
    }
    stream = Buffer.concat([stream, f.payload, Buffer.from([0x00, 0x00, 0xff, 0xff])]);
    const all = inflateRawSync(stream, { finishFlush: 2 }).toString();
    const before = out.filter((_, i) => frames[i]?.compressed).join('');
    out.push(all.slice(before.length));
  }
  return out;
}

describe('the host on the wire', () => {
  it('compresses snapshots, but never the welcome that carries the resume token', async () => {
    // Every frame big enough to compress, so only the welcome's own exemption can keep it plain.
    host = await startHost({ port: 0, host: '127.0.0.1', deflate: { ...DEFLATE, threshold: 0 }, server: { timing: { countdownTicks: 5 } } });
    const c = await rawClient(host.port, true);
    expect(c.extensions).toContain('permessage-deflate');
    expect(c.extensions).toContain('server_max_window_bits=13');
    c.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Raw' }));
    c.send(JSON.stringify({ t: 'create', mode: 'coop', public: false }));
    c.send(JSON.stringify({ t: 'start' }));
    const until = Date.now() + 5000;
    while (Date.now() < until && texts(c.frames).filter((t) => t.startsWith('{"t":"snap"')).length < 10) await sleep(20);
    const all = texts(c.frames);
    const welcome = c.frames[all.findIndex((t) => t.startsWith('{"t":"welcome"'))];
    expect(welcome?.compressed).toBe(false);
    expect(welcome?.payload.toString()).toContain('"token"');
    // The room message right after it is compressed: the threshold really is 0.
    expect(c.frames[all.findIndex((t) => t.startsWith('{"t":"room"'))]?.compressed).toBe(true);
    const snaps = c.frames.filter((_, i) => all[i]?.startsWith('{"t":"snap"'));
    expect(snaps.length).toBeGreaterThanOrEqual(10);
    expect(snaps.every((f) => f.compressed)).toBe(true);
    // Compressed snapshots are a fraction of their text.
    const raw = all.filter((t) => t.startsWith('{"t":"snap"')).slice(-5).reduce((n, t) => n + t.length, 0);
    const wire = snaps.slice(-5).reduce((n, f) => n + f.payload.length, 0);
    expect(wire).toBeLessThan(raw / 2);
  });

  it('sends plain frames to a client that does not offer compression, and when told not to compress', async () => {
    for (const [deflate, hostDeflate] of [[false, true], [true, false]] as const) {
      host = await startHost({ port: 0, host: '127.0.0.1', deflate: hostDeflate, server: { timing: { countdownTicks: 5 } } });
      const c = await rawClient(host.port, deflate);
      expect(c.extensions).toBe('');
      c.send(JSON.stringify({ t: 'hello', v: PROTOCOL_VERSION, name: 'Raw' }));
      c.send(JSON.stringify({ t: 'create', mode: 'coop', public: false }));
      c.send(JSON.stringify({ t: 'start' }));
      const until = Date.now() + 5000;
      while (Date.now() < until && c.frames.filter((f) => f.payload.toString().startsWith('{"t":"snap"')).length < 3) await sleep(20);
      expect(c.frames.length).toBeGreaterThan(3);
      expect(c.frames.every((f) => !f.compressed)).toBe(true);
      await host.close();
      host = null;
    }
  });
});

describe('the real client acknowledges snapshots', () => {
  it('in its input batches while flying, and in acks of its own while watching', async () => {
    host = await startHost({ port: 0, host: '127.0.0.1', server: { timing: { countdownTicks: 10, resultsTicks: 600 } } });
    const players: Array<{ conn: NetConnection; game: OnlineGame }> = [];
    const join = async (name: string): Promise<{ conn: NetConnection; game: OnlineGame }> => {
      const conn = new NetConnection({ url: (host as RunningHost).url, name });
      await conn.connect();
      const p = { conn, game: new OnlineGame(conn) };
      players.push(p);
      cleanup.push(() => {
        p.game.dispose();
        p.conn.close();
      });
      return p;
    };
    let last = performance.now();
    const loop = setInterval(() => {
      const now = performance.now();
      for (const p of players) p.game.update((now - last) / 1000, () => NO_INPUT);
      last = now;
    }, 8);
    cleanup.push(() => clearInterval(loop));

    // Versus: a member who joins mid-round watches until the next one, so it sends no inputs at all.
    const flyer = await join('Fly');
    expect(flyer.conn.snapshotAcks).toBe(true);
    flyer.game.create('versus', false);
    const until = Date.now() + 5000;
    while (!flyer.game.room && Date.now() < until) await sleep(10);
    const second = await join('Two');
    second.game.join(flyer.game.room?.code as string);
    while (flyer.game.room?.members.length !== 2 && Date.now() < until) await sleep(10);
    flyer.game.start();
    while (!flyer.game.driving && Date.now() < until) await sleep(10);
    const watcher = await join('Eye');
    watcher.game.join(flyer.game.room?.code as string);
    await sleep(1500);
    // What each sends over two seconds: a flying client acknowledges in its input batches only (never an ack besides, which
    // would double its messages towards the rate limit); a watching one sends acks alone, at most every 30 ms.
    const counting = (p: { conn: NetConnection }): Record<string, number> => {
      const counts: Record<string, number> = {};
      const send = p.conn.send.bind(p.conn);
      p.conn.send = (m) => {
        counts[m.t] = (counts[m.t] ?? 0) + 1;
        return send(m);
      };
      return counts;
    };
    const flying = counting(flyer);
    const watching = counting(watcher);
    await sleep(2000);
    expect(flying.ack ?? 0).toBeLessThanOrEqual(1);
    expect(flying.in).toBeGreaterThan(40);
    expect(flying.in).toBeLessThan(80);
    expect(watching.in ?? 0).toBe(0);
    expect(watching.ack).toBeGreaterThan(25);
    expect(watching.ack).toBeLessThanOrEqual(70);

    const sessionOf = (p: { conn: NetConnection }) => [...(host as RunningHost).game.sessions].find((s) => s.id === p.conn.id);
    for (const p of [flyer, watcher]) {
      const view = sessionOf(p)?.outbound.view();
      expect(view?.feedback).toBe(true);
      expect(view?.stats.acks).toBeGreaterThan(20);
      // A clean loopback: no queue, the full rate, a round trip of a few ms plus the client's wait for its next message.
      // (A loaded test machine's event-loop delays read as a little queueing, so allow one step down from 2.)
      expect(view?.intervalTicks).toBeLessThanOrEqual(3);
      expect(view?.baseRttMs).toBeLessThan(60);
      expect(sessionOf(p)?.strikes).toBe(0);
    }
    expect(watcher.game.driving).toBe(false);
    expect(watcher.game.snapshotsReceived).toBeGreaterThan(30);
  }, 20_000);
});
