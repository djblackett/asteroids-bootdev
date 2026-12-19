/**
 * The two impairment proxies that sit between one player's browser and the real multiplayer server:
 *
 *   browser ── TCP ──▶ stream proxy (bytes) ── TCP ──▶ message proxy (WebSocket messages) ── TCP ──▶ game server
 *
 * Neither knows anything about the game beyond which message types may be lost.
 *
 * In direct mode (the packet lab's default for its packet-layer tours, docs/multiplayer-congestion.md) the stream proxy only
 * accepts: each connection is handed to the game server's own HTTP server, so the server writes straight into the socket whose
 * packets netem impairs, and its kernel send buffer and `bufferedAmount` are the real ones. A relay in between would read
 * everything the server wrote at once and hold it in its own memory, out of the server's sight.
 */
import { createServer, connect, type Server, type Socket, type AddressInfo } from 'node:net';
import { WebSocket, WebSocketServer, type PerMessageDeflateOptions } from 'ws';
import { Shaper } from './shaper';

/** Stop reading from a socket while this much is waiting to be forwarded: real TCP backpressure. */
const PAUSE_ABOVE = 256 * 1024;

export interface Pair {
  up: Shaper;
  down: Shaper;
}

export interface StreamProxy {
  port: number;
  /** Direct mode: bytes read from and written to the players' sockets, all connections so far (WebSocket framing included). */
  bytes(): { up: number; down: number };
  /** Reset every connection and refuse new ones until `restore`. */
  cut(): void;
  restore(): void;
  close(): Promise<void>;
}

/**
 * Forwards a TCP byte stream in both directions through the shapers to `target` (a port on the loopback address), or, in direct
 * mode (`target` a function), hands each accepted connection to it untouched.
 */
export function startStreamProxy(port: number, target: number | ((socket: Socket) => void), shapers: Pair, host = '127.0.0.1'): Promise<StreamProxy> {
  const sockets = new Set<Socket>();
  let refusing = false;
  const closed = { up: 0, down: 0 };
  const direct = new Set<Socket>();

  const pipe = (from: Socket, to: Socket, shaper: Shaper): void => {
    let waiting = 0;
    from.on('data', (chunk: Buffer) => {
      waiting += chunk.length;
      if (waiting > PAUSE_ABOVE) from.pause();
      shaper.push(chunk.length, () => {
        waiting -= chunk.length;
        if (from.isPaused() && waiting <= PAUSE_ABOVE / 2) from.resume();
        if (to.writable) to.write(chunk);
      });
    });
    from.on('end', () => shaper.push(0, () => to.end()));
    from.on('error', () => to.destroy());
    from.on('close', (hadError) => {
      sockets.delete(from);
      if (hadError) to.destroy();
    });
  };

  const server: Server = createServer((client) => {
    client.on('error', () => undefined);
    if (refusing) return void client.resetAndDestroy();
    if (typeof target === 'function') {
      sockets.add(client);
      direct.add(client);
      client.on('close', () => {
        closed.up += client.bytesRead;
        closed.down += client.bytesWritten;
        direct.delete(client);
        sockets.delete(client);
      });
      client.setNoDelay(true);
      target(client);
      return;
    }
    const upstream = connect(target, '127.0.0.1');
    client.setNoDelay(true);
    upstream.setNoDelay(true);
    sockets.add(client);
    sockets.add(upstream);
    pipe(client, upstream, shapers.up);
    pipe(upstream, client, shapers.down);
  });

  const dropAll = (): void => {
    for (const s of sockets) s.resetAndDestroy();
    sockets.clear();
    shapers.up.clear();
    shapers.down.clear();
  };

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        bytes: () => {
          let { up, down } = closed;
          for (const s of direct) {
            up += s.bytesRead;
            down += s.bytesWritten;
          }
          return { up, down };
        },
        cut: () => {
          refusing = true;
          dropAll();
        },
        restore: () => {
          refusing = false;
        },
        close: () =>
          new Promise<void>((done) => {
            dropAll();
            server.close(() => done());
          }),
      }),
    );
  });
}

export interface MessageProxy {
  port: number;
  close(): Promise<void>;
}

/** Forwards whole WebSocket messages through the shapers. Only snapshots and input batches can be lost. */
/**
 * `deflate`: the compression the game server would negotiate, offered to the browser, so the bytes the stream and packet layers
 * carry are the ones a real connection would (the proxy's own connection to the server is on the loopback address, uncompressed).
 */
export function startMessageProxy(upstreamUrl: string, shapers: Pair, deflate: PerMessageDeflateOptions | false = false): Promise<MessageProxy> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', perMessageDeflate: deflate });
  const open = new Set<WebSocket>();

  server.on('connection', (client) => {
    const upstream = new WebSocket(upstreamUrl, { perMessageDeflate: false });
    const early: string[] = [];
    open.add(client);
    open.add(upstream);
    const toServer = (text: string): void => {
      if (upstream.readyState === WebSocket.CONNECTING) early.push(text);
      else if (upstream.readyState === WebSocket.OPEN) upstream.send(text);
    };
    upstream.on('open', () => {
      for (const text of early.splice(0)) upstream.send(text);
    });
    client.on('message', (data) => {
      const text = data.toString();
      shapers.up.push(Buffer.byteLength(text), () => toServer(text), text.startsWith('{"t":"in"'));
    });
    upstream.on('message', (data) => {
      const text = data.toString();
      shapers.down.push(
        Buffer.byteLength(text),
        () => {
          if (client.readyState === WebSocket.OPEN) client.send(text);
        },
        text.startsWith('{"t":"snap"'),
      );
    });
    // A close code tells the client whether to resume, so it is passed on, after whatever was sent before it.
    const forwardClose = (to: WebSocket, shaper: Shaper) => (code: number, reason: Buffer) => {
      shaper.push(0, () => {
        if (code === 1005 || code === 1006) to.terminate();
        else to.close(code, reason.toString());
      });
    };
    client.on('close', forwardClose(upstream, shapers.up));
    upstream.on('close', forwardClose(client, shapers.down));
    client.on('close', () => open.delete(client));
    upstream.on('close', () => open.delete(upstream));
    client.on('error', () => upstream.terminate());
    upstream.on('error', () => client.terminate());
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () =>
          new Promise<void>((done) => {
            for (const ws of open) ws.terminate();
            server.close(() => done());
          }),
      }),
    );
  });
}
