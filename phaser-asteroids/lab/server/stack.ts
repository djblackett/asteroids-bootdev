/**
 * One complete lab: the real multiplayer server, the impaired network in front of it, the lab controller, and the hub that serves
 * the lab pages and talks to them. Everything listens on the loopback address only.
 */
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';
import { startHost } from '../../multiplayer/server';
import { PLAYERS, type PlayerKey } from '../shared/conditions';
import type { FromPage, PageRole, ToPage } from '../shared/messages';
import { Lab } from './lab';
import { Network } from './network';
import { reportMarkdown, type Recorder } from './recorder';
import { loadTour, type Presets, type Tour } from './tours';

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
  log?: (line: string) => void;
  /** Leave the operating system's own timer accuracy in place (on Windows about 16-31 ms). */
  coarseTimers?: boolean;
  /** Ordinary lives: ships can be eliminated and rounds end. */
  mortal?: boolean;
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

export function loadScenarios(root: string): { presets: Presets; tours: Map<string, Tour> } {
  const presets = JSON.parse(readFileSync(join(root, 'lab', 'presets.json'), 'utf8')) as Presets;
  const dir = join(root, 'lab', 'scenarios');
  const tours = new Map<string, Tour>();
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const tour = loadTour(JSON.parse(readFileSync(join(dir, file), 'utf8')), presets);
    tours.set(tour.name, tour);
  }
  return { presets, tours };
}

/** Browser origins that may talk to the hub: this machine's own names only. */
const isLocalOrigin = (origin: string | undefined): boolean => !origin || /^http:\/\/(127\.0\.0\.1|localhost|[a-z0-9-]+\.localhost)(:\d+)?$/.test(origin);

export async function startStack(options: StackOptions): Promise<Stack> {
  const log = options.log ?? (() => undefined);
  const { presets, tours } = loadScenarios(options.root);
  const webRoot = resolve(options.root, 'dist-lab', 'web');
  let lab: Lab | null = null;
  const releaseTimers = process.platform === 'win32' && !options.coarseTimers ? preciseTimers() : null;

  const host = await startHost({
    port: 0,
    host: '127.0.0.1',
    maxPerIp: 64,
    // A short countdown and results screen keep the ships in the air; the rules are otherwise the production server's.
    server: { seed: options.seed ?? 1, timing: { countdownTicks: 60, resultsTicks: 120 } },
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

  const environment: Record<string, string> = {};
  const writeReport = (recorder: Recorder, name: string): string => {
    const report = recorder.report(name, environment);
    const dir = join(options.root, 'lab', 'results', `${report.createdAt.replace(/[:.]/g, '-')}-${name}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2));
    writeFileSync(join(dir, 'report.md'), reportMarkdown(report));
    return dir;
  };

  lab = new Lab({ host, network, presets, tours, send, log, writeReport, keepFlying: !options.mortal });
  const running = lab;

  // Watch the server from outside: run after each of its ticks.
  const tick = host.game.tick.bind(host.game);
  host.game.tick = () => {
    tick();
    running.onServerTick();
  };
  const poll = setInterval(() => running.poll(), 500);

  const config = { players: Object.fromEntries(PLAYERS.map((p) => [p, network.url(p)])), mode: options.mode ?? 'coop', seed: options.seed ?? 1 };

  const http = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && url.pathname === '/cmd') {
      // Not reachable from a web page on another origin.
      if (!isLocalOrigin(req.headers.origin)) return void res.writeHead(403).end('forbidden');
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
    verifyClient: ({ origin }: { origin: string }) => isLocalOrigin(origin),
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
    http.listen(options.hubPort ?? 0, '127.0.0.1', () => done());
  });

  const stack: Stack = {
    lab: running,
    network,
    tours,
    environment,
    onQuit: () => undefined,
    writeReport: (name) => writeReport(running.recorder, name),
    hubUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}/`,
    close: async () => {
      clearInterval(poll);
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
