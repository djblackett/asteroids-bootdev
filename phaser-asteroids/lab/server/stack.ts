/**
 * One complete lab: the real multiplayer server, the impaired network in front of it, the lab controller, and the hub that serves
 * the lab pages and talks to them. Everything listens on the loopback address only.
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { DEFLATE, startHost } from '../../multiplayer/server';
import { DEFAULT_OUTBOUND_POLICY, type OutboundPolicy } from '../../src/net/server/outbound';
import { PLAYERS, type PlayerKey } from '../shared/conditions';
import type { FromPage, PageRole, ToPage } from '../shared/messages';
import { Lab } from './lab';
import { Network } from './network';
import { HelperControl, LinkMonitor, runHelper } from './packet';
import { reportMarkdown, type Recorder } from './recorder';
import { loadTours, type Presets, type Tour } from './tours';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
};

export interface StackOptions {
  /** The phaser-asteroids directory. */
  root: string;
  hubPort?: number;
  /** Player N's impaired port is `proxyPort + N - 1`; 0 picks free ports. */
  proxyPort?: number;
  seed?: number;
  mode?: 'coop' | 'versus';
  /** `empty`: the server's field holds only the ships and what they fire (a duel). */
  arena?: 'empty';
  /** Which autopilot the pages fly with (default the explorer, lab/web/bot.ts). */
  bot?: 'explorer' | 'duellist';
  log?: (line: string) => void;
  /** Leave the operating system's own timer accuracy in place (on Windows about 16-31 ms). */
  coarseTimers?: boolean;
  /** Ordinary lives: ships can be eliminated and rounds end. */
  mortal?: boolean;
  /**
   * The packet lab (docs/multiplayer-packet-lab.md): this process runs inside the helper's network namespace, the console listens
   * on the control link (`bindHost`) and each player's port on that player's own link (`playerHosts`), and the packet layer works.
   * `publicHost` is the address the browser uses (WSL's own, where the edge relay listens) instead of the loopback address.
   */
  packet?: boolean;
  bindHost?: string;
  playerHosts?: readonly string[];
  publicHost?: string;
  /**
   * Players connect straight to the game server, with no relay in between (proxies.ts): the packet lab's packet-layer tours, so
   * the server's congestion handling meets the real congested socket. Message- and stream-layer impairment is then unavailable.
   */
  direct?: boolean;
  /** The server's outbound policy (docs/multiplayer-congestion.md); default its own. */
  outbound?: OutboundPolicy;
  /** permessage-deflate on the game's connections (default on, as in production). */
  deflate?: boolean;
}

/**
 * Windows fires timers on a 15.6 ms grid, which would round every delay the lab adds (and bunch the server's ticks). A loop that
 * never sleeps makes them accurate to about a millisecond, as on a Linux server, at the price of one busy CPU core.
 */
function preciseTimers(): () => void {
  let running = true;
  const spin = (): void => {
    if (running) setImmediate(spin);
  };
  spin();
  return () => {
    running = false;
  };
}

export interface Stack {
  lab: Lab;
  network: Network;
  tours: Map<string, Tour>;
  hubUrl: string;
  /** Filled in as client pages report in (GPU and browser strings for the report). */
  environment: Record<string, string>;
  /** `quit` sent over HTTP. */
  onQuit: () => void;
  /** Writes what has been measured; returns the directory. */
  writeReport(name: string): string;
  close(): Promise<void>;
}

/** Every tour, packet-lab ones included (`requires`); a stack outside the packet lab offers only the others. */
export function loadScenarios(root: string): { presets: Presets; tours: Map<string, Tour> } {
  const presets = JSON.parse(readFileSync(join(root, 'lab', 'presets.json'), 'utf8')) as Presets;
  const dir = join(root, 'lab', 'scenarios');
  const tours = new Map<string, Tour>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    for (const tour of loadTours(JSON.parse(readFileSync(join(dir, file), 'utf8')), presets)) tours.set(tour.name, tour);
  }
  return { presets, tours };
}

/**
 * In the packet lab every client page gets a name of its own that the browser is told to resolve to WSL's address (see
 * browser.ts): `*.localhost` always means this machine's loopback address, which is not where the packet lab listens.
 */
export const PACKET_FRAME_HOST = 'hh-{cell}.test';

/** Browser origins that may talk to the hub: this machine's own names only (and, in the packet lab, WSL's address and the frame names). */
const isLocalOrigin = (origin: string | undefined, publicHost?: string): boolean =>
  !origin ||
  /^http:\/\/(127\.0\.0\.1|localhost|[a-z0-9-]+\.localhost)(:\d+)?$/.test(origin) ||
  (!!publicHost && new RegExp(`^http://(${publicHost.replaceAll('.', '\\.')}|hh-p[1-4]\\.test)(:\\d+)?$`).test(origin));

export async function startStack(options: StackOptions): Promise<Stack> {
  const log = options.log ?? (() => undefined);
  const { presets, tours: all } = loadScenarios(options.root);
  const tours = new Map([...all].filter(([, tour]) => options.packet || tour.requires !== 'packet'));
  const bindHost = options.bindHost ?? '127.0.0.1';
  const packet = options.packet ? new HelperControl(runHelper, log) : undefined;
  // A run that was interrupted may have left a link impaired.
  if (packet) await runHelper(['clear', 'all']);
  const webRoot = resolve(options.root, 'dist-lab', 'web');
  let lab: Lab | null = null;
  const releaseTimers = process.platform === 'win32' && !options.coarseTimers ? preciseTimers() : null;

  const host = await startHost({
    port: 0,
    host: '127.0.0.1',
    maxPerIp: 64,
    // A short countdown and results screen keep the ships in the air; the rules are otherwise the production server's.
    server: { seed: options.seed ?? 1, timing: { countdownTicks: 60, resultsTicks: 120 }, ...(options.outbound ? { outbound: options.outbound } : {}) },
    deflate: options.deflate !== false,
    // What the server says about connections it closed itself.
    log: (line) => {
      if (line.startsWith('closing ')) lab?.onServerLog(line);
    },
  });

  const network = await Network.start({
    upstream: host.url,
    basePort: options.proxyPort ?? 0,
    seed: options.seed ?? 1,
    onChange: () => lab?.conditionsChanged(),
    host: bindHost,
    ...(options.playerHosts ? { hosts: options.playerHosts } : {}),
    ...(options.publicHost ? { publicHost: options.publicHost } : {}),
    ...(packet ? { packet } : {}),
    ...(options.direct ? { direct: (socket: Socket) => void host.http.emit('connection', socket) } : {}),
    deflate: options.deflate === false ? false : DEFLATE,
  });

  const pages = new Map<WebSocket, { role: PageRole; player?: PlayerKey }>();
  const send = (role: PageRole, message: ToPage, player?: PlayerKey): void => {
    let text = '';
    for (const [ws, page] of pages) {
      if (page.role !== role || (player && page.player !== player) || ws.readyState !== WebSocket.OPEN) continue;
      text ||= JSON.stringify(message);
      ws.send(text);
    }
  };

  const environment: Record<string, string> = {
    outbound: `${options.outbound ?? DEFAULT_OUTBOUND_POLICY}${(options.outbound ?? DEFAULT_OUTBOUND_POLICY) === 'fresh' ? ' (bounded, freshness-aware snapshots: docs/multiplayer-congestion.md)' : ' (every snapshot written, unbounded)'}`,
    deflate: options.deflate === false ? 'off' : `permessage-deflate, window ${DEFLATE.serverMaxWindowBits} bits, level ${DEFLATE.zlibDeflateOptions.level}`,
    path: options.direct ? 'direct: each player socket is the game server\'s own (packet-layer impairment only)' : 'proxied: stream proxy, then message proxy, then the server on the loopback address',
  };
  if (packet) {
    const status = await runHelper(['status']);
    const offloads = status.split('\n').filter((l) => l.trim().startsWith('offloads'));
    const on = offloads.some((l) => /=on\b/.test(l));
    if (on) log('packet lab: an offload is ON on a lab link, so netem may see super-packets: run hh-netlab up again');
    environment.network = `packet lab: namespace hhlab, a veth pair per player (MTU 1500), netem on each receiving end's IFB; segmentation and receive offloads ${on ? 'ON (not wire-sized!)' : 'off'}; ${status.split('\n').find((l) => l.startsWith('tcp:')) ?? ''}`;
  } else {
    environment.network = 'loopback; message and stream layers only';
  }
  const writeReport = (recorder: Recorder, name: string): string => {
    const report = recorder.report(name, environment);
    const dir = join(options.root, 'lab', 'results', `${report.createdAt.replace(/[:.]/g, '-')}-${name}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2));
    writeFileSync(join(dir, 'report.md'), reportMarkdown(report));
    return dir;
  };

  lab = new Lab({ host, network, presets, tours, send, log, writeReport, keepFlying: !options.mortal, ...(options.arena ? { arena: options.arena } : {}) });
  const running = lab;

  // Watch the server from outside: run after each of its ticks.
  const tick = host.game.tick.bind(host.game);
  host.game.tick = () => {
    tick();
    running.onServerTick();
  };
  const poll = setInterval(() => running.poll(), 500);
  const monitor = packet
    ? new LinkMonitor(
        (deltas) => {
          for (const [player, delta] of Object.entries(deltas)) if (delta) running.recorder.addLink(player as PlayerKey, delta);
        },
        runHelper,
        log,
      )
    : null;
  // Every second: the kernel's queues change faster than the two seconds that were enough for loss and retransmissions.
  monitor?.start(1000);

  const config = {
    players: Object.fromEntries(PLAYERS.map((p) => [p, network.url(p)])),
    mode: options.mode ?? 'coop',
    seed: options.seed ?? 1,
    bot: options.bot ?? 'explorer',
    ...(options.publicHost ? { frameHost: PACKET_FRAME_HOST } : {}),
  };

  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/cmd') {
      // Not reachable from a web page on another origin.
      if (!isLocalOrigin(req.headers.origin, options.publicHost)) return void res.writeHead(403).end('forbidden');
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 1000) req.destroy();
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        const reply = running.execute(body);
        res.end(reply);
        if (reply === 'quit') stack.onQuit();
      });
      return;
    }
    if (url.pathname === '/config') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(config));
      return;
    }
    const full = normalize(join(webRoot, url.pathname === '/' ? 'viewer.html' : url.pathname));
    if (full.startsWith(webRoot + sep) && existsSync(full) && !statSync(full).isDirectory()) {
      res.writeHead(200, { 'content-type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
      createReadStream(full).pipe(res);
      return;
    }
    res.writeHead(404).end('not found');
  });

  const hub = new WebSocketServer({
    server: http,
    path: '/lab',
    verifyClient: ({ origin }: { origin: string }) => isLocalOrigin(origin, options.publicHost),
  });
  hub.on('connection', (ws) => {
    ws.on('error', () => undefined);
    ws.on('close', () => pages.delete(ws));
    ws.on('message', (data) => {
      let m: FromPage;
      try {
        m = JSON.parse(data.toString()) as FromPage;
      } catch {
        return;
      }
      if (m.t === 'hello') {
        pages.set(ws, { role: m.role, ...(m.player ? { player: m.player } : {}) });
        if (m.renderer) environment.renderer = m.renderer;
        if (m.browser) environment.browser = m.browser;
        running.publishState();
      } else if (m.t === 'cmd') {
        const reply = running.execute(m.line);
        if (reply.startsWith('error')) ws.send(JSON.stringify({ t: 'notice', title: 'Command', lines: [reply], kind: 'event' } satisfies ToPage));
      } else if (m.t === 'sample' && PLAYERS.includes(m.player)) running.onSample(m.player, m.sample);
      else if (m.t === 'event' && PLAYERS.includes(m.player)) running.onClientEvent(m.player, m.text);
    });
  });

  await new Promise<void>((done, reject) => {
    http.once('error', reject);
    http.listen(options.hubPort ?? 0, bindHost, () => done());
  });

  const stack: Stack = {
    lab: running,
    network,
    tours,
    environment,
    onQuit: () => undefined,
    writeReport: (name) => writeReport(running.recorder, name),
    hubUrl: `http://${options.publicHost ?? '127.0.0.1'}:${(http.address() as AddressInfo).port}/`,
    close: async () => {
      clearInterval(poll);
      monitor?.stop();
      if (packet) {
        await packet.idle();
        await runHelper(['clear', 'all']).catch((e: unknown) => log(String(e)));
      }
      running.dispose();
      for (const ws of pages.keys()) ws.terminate();
      await new Promise<void>((done) => hub.close(() => done()));
      http.closeAllConnections();
      await new Promise<void>((done) => http.close(() => done()));
      await network.close();
      await host.close();
      releaseTimers?.();
    },
  };
  return stack;
}
