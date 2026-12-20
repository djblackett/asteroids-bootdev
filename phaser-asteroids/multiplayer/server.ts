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
 *
 * Beta settings (docs/multiplayer-release.md, docs/multiplayer-staging.md): MP_MAX_PLAYERS (seats per room, 4), MP_VERSUS=1 (offer
 * versus rooms; off by default, co-op only), MP_TRUST_PROXY=N (this many reverse proxies sit in front: client addresses come from
 * X-Forwarded-For, which the per-IP limit needs behind TLS termination; 0 = none), MP_MAX_ROOMS (200), MP_MAX_SESSIONS (1000),
 * MP_STATS_SECONDS (a one-line stats log, 60; 0 = off), MP_VERSION (reported by /health).
 *
 * AI teammates (docs/multiplayer-bots.md): MP_BOTS=1 lets the host of a private co-op room add bots (off by default: the production
 * host offers none), MP_BOTS_PER_ROOM (3), MP_BOTS_MAX (bots on the whole server, 12). MP_BOT_NET=1 (development only; needs the
 * project directory as the working directory) also lets the host give a bot one of lab/presets.json's simulated network conditions.
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_MESSAGE_BYTES, SERVER_TICK_RATE } from '../src/net/protocol';
import { parseCompensation } from '../src/net/server/compensation';
import { CLOSE_POLICY, CLOSE_TOO_BIG, GameServer, type ServerOptionsInput } from '../src/net/server/gameServer';
import { DEFLATE } from './deflate';

/** An internal error while handling a client's message (RFC 6455 1011). */
const CLOSE_ERROR = 1011;

export { DEFLATE };
export const MP_PATH = '/mp';

export interface HostOptions {
  port?: number;
  host?: string;
  /** Origins allowed to open a WebSocket. Empty: any (development). */
  allowedOrigins?: readonly string[];
  maxPerIp?: number;
  /** Reverse proxies in front of this server (default 0): the client's address is then read from `X-Forwarded-For`, see `clientAddress`. */
  trustProxy?: number;
  /** Seconds between one-line stats in the log (default 0: none). */
  statsSeconds?: number;
  /** Reported by /health (a build or commit id). */
  version?: string;
  staticDir?: string | null;
  /** False: the caller drives `game.tick()` itself (tests that need exact ticks). */
  autoTick?: boolean;
  /** permessage-deflate on the WebSocket (default on, as `DEFLATE`: snapshots compress about five times). Settings of its own for tests. */
  deflate?: boolean | typeof DEFLATE;
  server?: ServerOptionsInput;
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


/**
 * Who is on the other end. Behind `trustProxy` reverse proxies the socket's peer is the proxy, so the address is the entry that many
 * from the right of `X-Forwarded-For` (each trusted proxy appends the address it saw; whatever a client put on the left is never
 * used). A header that is missing or does not look like an address falls back to the socket's, so a bad proxy setup is loud (every
 * player sharing one address hits the per-IP limit) rather than a way to claim any address.
 */
export function clientAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy = 0): string {
  const peer = req.socket.remoteAddress ?? 'unknown';
  if (trustProxy <= 0) return peer;
  const header = req.headers['x-forwarded-for'];
  const list = (Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').map((s) => s.trim()).filter(Boolean);
  const entry = list[list.length - trustProxy];
  if (!entry || entry.length > 64 || !/^[0-9a-fA-F:.]+$/.test(entry)) return peer;
  return entry.replace(/^::ffff:/i, '');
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
  const trustProxy = options.trustProxy ?? 0;
  const remoteOf = (req: IncomingMessage): string => clientAddress(req, trustProxy);
  const perIp = new Map<string, number>();
  const staticRoot = options.staticDir ? resolve(options.staticDir) : null;
  const startedAt = Date.now();
  const tickTimes = new Float64Array(600);
  let tickCursor = 0;
  let ticksTimed = 0;
  let lateRuns = 0;
  let droppedTicks = 0;
  const LOOP_RESOLUTION_MS = 5;
  const loopDelay = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  loopDelay.enable();
  /** What an operator watches (and /health reports): how long a 60 Hz tick takes, and whether the loop keeps up. */
  const performanceNow = (): {
    tickMs: { p50: number; p99: number; max: number; budget: number };
    lateRuns: number;
    droppedTicks: number;
    loopLagMs: { p99: number; max: number };
    rssMb: number;
    heapMb: number;
    /** CPU seconds this process has used (user + system), for a load test to turn into a share of a core. */
    cpuS: number;
  } => {
    const n = Math.min(ticksTimed, tickTimes.length);
    const sorted = Array.from(tickTimes.subarray(0, n)).sort((a, b) => a - b);
    const at = (q: number): number => (n === 0 ? 0 : (sorted[Math.min(n - 1, Math.floor(q * n))] as number));
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const r = (v: number): number => Math.round(v * 100) / 100;
    return {
      tickMs: { p50: r(at(0.5)), p99: r(at(0.99)), max: r(at(1)), budget: r(1000 / SERVER_TICK_RATE) },
      lateRuns,
      droppedTicks,
      // The histogram counts the sampling interval itself: what is over it is how late the loop was.
      loopLagMs: { p99: r(Math.max(0, loopDelay.percentile(99) / 1e6 - LOOP_RESOLUTION_MS)), max: r(Math.max(0, loopDelay.max / 1e6 - LOOP_RESOLUTION_MS)) },
      rssMb: Math.round(mem.rss / 1048576),
      heapMb: Math.round(mem.heapUsed / 1048576),
      cpuS: r((cpu.user + cpu.system) / 1e6),
    };
  };

  const http = createServer((req, res) => {
    const url = urlOf(req);
    if (!url) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad request');
      return;
    }
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
      res.end(
        JSON.stringify({
          ok: true,
          version: options.version ?? 'dev',
          uptimeS: Math.round((Date.now() - startedAt) / 1000),
          tick: game.tickCount,
          modes: game.modes,
          maxPlayers: game.options.maxPlayers,
          ...game.stats(),
          ...(game.bots.enabled ? { botLoad: game.bots.stats() } : {}),
          ...performanceNow(),
        }),
      );
      return;
    }
    if (staticRoot && req.method === 'GET' && serveStatic(staticRoot, url, res)) return;
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  // A client that opens a connection and then dribbles its request in, or never finishes it, does not hold a socket for minutes.
  http.headersTimeout = 15_000;
  http.requestTimeout = 30_000;
  http.keepAliveTimeout = 5_000;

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
      // Nothing a client sends may throw out of here: an exception in an event handler would take the whole server down.
      try {
        session.receive(data.toString());
      } catch (err) {
        log(`message from ${remote} threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        session.close(CLOSE_ERROR, 'server error');
      }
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
        const began = performance.now();
        try {
          game.tick();
        } catch (err) {
          log(`tick threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        }
        tickTimes[tickCursor] = performance.now() - began;
        tickCursor = (tickCursor + 1) % tickTimes.length;
        ticksTimed++;
        next += tickMs;
        ran++;
      }
      if (ran > 1) lateRuns++;
      if (now >= next) {
        droppedTicks += Math.floor((now - next) / tickMs) + 1;
        next = now + tickMs;
      }
      timer = setTimeout(pump, Math.max(0, next - performance.now()));
    };
    timer = setTimeout(pump, 0);
  }

  let statsTimer: ReturnType<typeof setInterval> | null = null;
  if ((options.statsSeconds ?? 0) > 0) {
    statsTimer = setInterval(() => {
      const s = game.stats();
      const p = performanceNow();
      log(
        `stats rooms=${s.rooms} playing=${s.playing} players=${s.players} ${game.bots.enabled ? `bots=${s.bots} ` : ''}sessions=${s.sessions} faults=${s.roomFaults} ` +
          `tick_p50=${p.tickMs.p50}ms tick_p99=${p.tickMs.p99}ms tick_max=${p.tickMs.max}ms late=${p.lateRuns} dropped=${p.droppedTicks} ` +
          `loop_p99=${p.loopLagMs.p99}ms rss=${p.rssMb}MB`,
      );
    }, (options.statsSeconds as number) * 1000);
    statsTimer.unref();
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
            if (statsTimer) clearInterval(statsTimer);
            loopDelay.disable();
            game.shutdown();
            for (const client of wss.clients) client.terminate();
            wss.close(() => http.close(() => done()));
          }),
      });
    });
  });
}

/** An integer from the environment, or `fallback` for a missing or malformed value (a typo must not become NaN limits). */
export function envInt(value: string | undefined, fallback: number, min = 0): number {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** The host's settings from the environment (see the list at the top of this file); the defaults are the beta's. */
export function hostOptionsFromEnv(env: Record<string, string | undefined>): HostOptions {
  const quiet = env.MP_LOG === '0';
  return {
    port: envInt(env.MP_PORT, 8790),
    host: env.MP_HOST ?? '0.0.0.0',
    allowedOrigins: (env.MP_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    maxPerIp: envInt(env.MP_MAX_PER_IP, 16, 1),
    trustProxy: envInt(env.MP_TRUST_PROXY, 0),
    statsSeconds: envInt(env.MP_STATS_SECONDS, 60),
    version: env.MP_VERSION || 'dev',
    staticDir: env.MP_STATIC ?? null,
    deflate: env.MP_DEFLATE !== '0',
    server: {
      // The beta is co-op for four. Versus stays in the code, the tests and the lab, and is switched on here.
      allowVersus: env.MP_VERSUS === '1',
      maxPlayers: envInt(env.MP_MAX_PLAYERS, 4, 1),
      maxRooms: envInt(env.MP_MAX_ROOMS, 200, 1),
      maxSessions: envInt(env.MP_MAX_SESSIONS, 1000, 1),
      bots: { enabled: env.MP_BOTS === '1', maxPerRoom: envInt(env.MP_BOTS_PER_ROOM, 3, 1), maxTotal: envInt(env.MP_BOTS_MAX, 12, 1) },
      ...(env.MP_OUTBOUND === 'legacy' || env.MP_OUTBOUND === 'fresh' ? { outbound: env.MP_OUTBOUND } : {}),
      ...(env.MP_LAG_COMP ? { lagCompensation: parseCompensation(env.MP_LAG_COMP) } : {}),
      timing: {
        ...(env.MP_GRACE_SECONDS ? { disconnectGraceTicks: Math.round(envInt(env.MP_GRACE_SECONDS, 15, 1) * SERVER_TICK_RATE) } : {}),
        ...(env.MP_RESULTS_SECONDS ? { resultsTicks: Math.round(envInt(env.MP_RESULTS_SECONDS, 8, 1) * SERVER_TICK_RATE) } : {}),
      },
    },
    log: quiet ? () => undefined : (line) => console.log(`[mp ${new Date().toISOString()}] ${line}`),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  const options = hostOptionsFromEnv(env);
  const log = options.log ?? (() => undefined);
  const settings = options.server ?? {};
  log(
    `config version=${options.version} port=${options.port} host=${options.host} origins=${(options.allowedOrigins ?? []).join('|') || 'ANY'} ` +
      `maxPlayers=${settings.maxPlayers} versus=${settings.allowVersus} trustProxy=${options.trustProxy} maxPerIp=${options.maxPerIp} ` +
      `maxRooms=${settings.maxRooms} maxSessions=${settings.maxSessions} deflate=${options.deflate} outbound=${settings.outbound ?? 'fresh'} ` +
      `bots=${settings.bots?.enabled ? `on(${settings.bots.maxPerRoom}/room, ${settings.bots.maxTotal} total${env.MP_BOT_NET === '1' ? ', network profiles' : ''})` : 'off'} ` +
      `static=${options.staticDir ?? 'no'} node=${process.version}`,
  );
  if ((options.allowedOrigins ?? []).length === 0) log('WARNING: MP_ALLOWED_ORIGINS is empty: any web page may open a connection. Set it for anything public.');
  if ((options.trustProxy ?? 0) === 0 && env.MP_HOST === '127.0.0.1') log('note: bound to loopback with MP_TRUST_PROXY=0: behind a proxy every player will share the proxy\'s address.');

  // Anything that gets past the guards in the tick and message handlers is a bug whose state cannot be trusted: say so, and let the
  // supervisor (systemd, Docker) start a clean process.
  const die = (what: string, err: unknown): void => {
    log(`FATAL ${what}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    setTimeout(() => process.exit(1), 200).unref();
  };
  process.on('uncaughtException', (err) => die('uncaughtException', err));
  process.on('unhandledRejection', (err) => die('unhandledRejection', err));

  // Development only: simulated network conditions for bots (the lab's presets). Never loaded unless asked for.
  const withBotNetwork = async (): Promise<void> => {
    if (env.MP_BOT_NET !== '1' || !settings.bots?.enabled) return;
    const { loadBotNetwork } = await import('../lab/server/botNetwork');
    settings.bots.network = loadBotNetwork(process.cwd());
  };

  withBotNetwork().then(() => startHost(options)).then(
    (host) => {
      let stopping = false;
      const stop = (signal: string): void => {
        if (stopping) return;
        stopping = true;
        log(`${signal}: shutting down (${host.game.stats().players} players in ${host.game.stats().rooms} rooms)`);
        // Players are told (1001) and their clients retry; the process leaves even if a socket does not close.
        setTimeout(() => process.exit(0), 5000).unref();
        void host.close().then(() => process.exit(0));
      };
      process.on('SIGINT', () => stop('SIGINT'));
      process.on('SIGTERM', () => stop('SIGTERM'));
    },
    (err: unknown) => {
      console.error(err);
      process.exit(1);
    },
  );
}
