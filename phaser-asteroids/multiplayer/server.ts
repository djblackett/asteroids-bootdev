/**
 * Hull & Havoc multiplayer server: a Node host for the transport-agnostic `GameServer` (src/net/server). It owns the sockets and the
 * clock; every rule lives in the game server and the shared simulation.
 *
 *   npm run mp:server                 (builds, then listens on :8790, WebSocket path /mp)
 *   MP_PORT=9000 MP_STATIC=dist npm run mp:server    (also serves the built game on the same port)
 *
 * Environment: MP_PORT, MP_HOST (default 0.0.0.0), MP_ALLOWED_ORIGINS (comma-separated; empty = any origin), MP_MAX_PER_IP (16),
 * MP_STATIC (a directory of static files to serve, e.g. the `dist` build), MP_GRACE_SECONDS (how long a dropped player keeps their
 * seat, 15), MP_RESULTS_SECONDS (the results screen between rounds, 8), MP_LOG=0 to silence the log, MP_DEFLATE=0 to send
 * uncompressed, MP_OUTBOUND=legacy to send every snapshot the moment it exists (docs/multiplayer-congestion.md), MP_LAG_COMP to choose
 * versus lag compensation (`none`, `rewind:<ms>`, ...; default `rewind:250`, DEFAULT_LAG_COMPENSATION in compensation.ts;
 * docs/multiplayer-combat.md).
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_MESSAGE_BYTES, SERVER_TICK_RATE } from '../src/net/protocol';
import { parseCompensation } from '../src/net/server/compensation';
import { CLOSE_POLICY, CLOSE_TOO_BIG, GameServer, type ServerOptions } from '../src/net/server/gameServer';
import { DEFLATE } from './deflate';

export { DEFLATE };
export const MP_PATH = '/mp';

export interface HostOptions {
  port?: number;
  host?: string;
  /** Origins allowed to open a WebSocket. Empty: any (development). */
  allowedOrigins?: readonly string[];
  maxPerIp?: number;
  staticDir?: string | null;
  /** False: the caller drives `game.tick()` itself (tests that need exact ticks). */
  autoTick?: boolean;
  /** permessage-deflate on the WebSocket (default on, as `DEFLATE`: snapshots compress about five times). Settings of its own for tests. */
  deflate?: boolean | typeof DEFLATE;
  server?: Partial<ServerOptions>;
  log?: (line: string) => void;
}

export interface RunningHost {
  port: number;
  url: string;
  game: GameServer;
  http: Server;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};


function remoteOf(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

/** The request's URL, or null for one that does not parse (`GET //[`): anyone can send that, so it must not throw. */
function urlOf(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

/** Serves files under `root` (no directory listing, no path escapes). */
function serveStatic(root: string, url: URL, res: ServerResponse): boolean {
  let path: string;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return false;
  }
  const full = normalize(join(root, path.endsWith('/') ? `${path}index.html` : path));
  if (full !== root && !full.startsWith(root + sep)) return false;
  if (!existsSync(full) || statSync(full).isDirectory()) return false;
  res.writeHead(200, { 'content-type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  createReadStream(full).pipe(res);
  return true;
}

export function startHost(options: HostOptions = {}): Promise<RunningHost> {
  const log = options.log ?? (() => undefined);
  const game = new GameServer({ clock: () => performance.now(), ...options.server, log });
  const allowed = new Set(options.allowedOrigins ?? []);
  const maxPerIp = options.maxPerIp ?? 16;
  const perIp = new Map<string, number>();
  const staticRoot = options.staticDir ? resolve(options.staticDir) : null;

  const http = createServer((req, res) => {
    const url = urlOf(req);
    if (!url) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad request');
      return;
    }
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      res.end(JSON.stringify({ ok: true, tick: game.tickCount, ...game.stats() }));
      return;
    }
    if (staticRoot && req.method === 'GET' && serveStatic(staticRoot, url, res)) return;
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  const wss = new WebSocketServer({
    server: http,
    path: MP_PATH,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: options.deflate === false ? false : options.deflate === true || options.deflate === undefined ? DEFLATE : options.deflate,
    verifyClient: ({ origin, req }: { origin: string; req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
      if (allowed.size > 0 && !allowed.has(origin)) return done(false, 403, 'origin not allowed');
      if ((perIp.get(remoteOf(req)) ?? 0) >= maxPerIp) return done(false, 429, 'too many connections');
      done(true);
    },
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    const remote = remoteOf(req);
    perIp.set(remote, (perIp.get(remote) ?? 0) + 1);
    const session = game.connect(
      {
        send: (text, sendOptions) => {
          if (ws.readyState === ws.OPEN) ws.send(text, sendOptions?.compress === false ? { compress: false } : {});
        },
        // What the library and Node still hold for this socket; what the kernel holds is not visible from here.
        buffered: () => ws.bufferedAmount,
        close: (code, reason) => ws.close(code, reason),
      },
      remote,
    );
    let counted = true;
    const release = (): void => {
      if (!counted) return;
      counted = false;
      const left = (perIp.get(remote) ?? 1) - 1;
      if (left <= 0) perIp.delete(remote);
      else perIp.set(remote, left);
    };
    if (!session) {
      release();
      return;
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        session.strike('bad_message', 'Text frames only.');
        return;
      }
      session.receive(data.toString());
    });
    ws.on('error', (err: Error & { code?: string }) => {
      if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') ws.close(CLOSE_TOO_BIG, 'message too big');
      else ws.close(CLOSE_POLICY, 'protocol error');
    });
    ws.on('close', () => {
      release();
      session.closed();
    });
  });

  // A fixed 60 Hz clock that never drifts: ticks are scheduled against an absolute timeline, late ticks are caught up (at most a
  // quarter second's worth, so a paused process does not fast-forward the game), and nothing depends on timer accuracy.
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (options.autoTick !== false) {
    const tickMs = 1000 / SERVER_TICK_RATE;
    let next = performance.now();
    const pump = (): void => {
      const now = performance.now();
      let ran = 0;
      while (now >= next && ran < 15) {
        game.tick();
        next += tickMs;
        ran++;
      }
      if (now >= next) next = now + tickMs;
      timer = setTimeout(pump, Math.max(0, next - performance.now()));
    };
    timer = setTimeout(pump, 0);
  }

  return new Promise((resolveHost, reject) => {
    http.once('error', reject);
    http.listen(options.port ?? 8790, options.host ?? '0.0.0.0', () => {
      const address = http.address();
      const port = typeof address === 'object' && address ? address.port : (options.port ?? 8790);
      log(`multiplayer server on :${port}${MP_PATH}${staticRoot ? ` (serving ${staticRoot})` : ''}`);
      resolveHost({
        port,
        url: `ws://127.0.0.1:${port}${MP_PATH}`,
        game,
        http,
        close: () =>
          new Promise<void>((done) => {
            if (timer) clearTimeout(timer);
            game.shutdown();
            for (const client of wss.clients) client.terminate();
            wss.close(() => http.close(() => done()));
          }),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const quiet = env.MP_LOG === '0';
  startHost({
    port: Number(env.MP_PORT ?? 8790),
    host: env.MP_HOST ?? '0.0.0.0',
    allowedOrigins: (env.MP_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    maxPerIp: Number(env.MP_MAX_PER_IP ?? 16),
    staticDir: env.MP_STATIC ?? null,
    deflate: env.MP_DEFLATE !== '0',
    server: {
      ...(env.MP_OUTBOUND === 'legacy' || env.MP_OUTBOUND === 'fresh' ? { outbound: env.MP_OUTBOUND } : {}),
      ...(env.MP_LAG_COMP ? { lagCompensation: parseCompensation(env.MP_LAG_COMP) } : {}),
      timing: {
        ...(env.MP_GRACE_SECONDS ? { disconnectGraceTicks: Math.round(Number(env.MP_GRACE_SECONDS) * SERVER_TICK_RATE) } : {}),
        ...(env.MP_RESULTS_SECONDS ? { resultsTicks: Math.round(Number(env.MP_RESULTS_SECONDS) * SERVER_TICK_RATE) } : {}),
      },
    },
    log: quiet ? () => undefined : (line) => console.log(`[mp ${new Date().toISOString()}] ${line}`),
  }).then(
    (host) => {
      const stop = (): void => {
        void host.close().then(() => process.exit(0));
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    },
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
