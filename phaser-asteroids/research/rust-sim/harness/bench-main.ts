// node research/rust-sim/dist/bench.js <command> [...]
//
//   corpus                               writes results/corpus/*.json (+ corpus.json): fixtures, longest bot runs, a max-size replay
//   verify --impl ts|frozen|wasm --file F [--reps N] [--no-presentation]   one process: cold first call, then warm repetitions
//   rooms --impl ts|wasm --rooms R --workers W --ticks N --ships S [--seed X] [--stress] [--no-snapshots] [--no-deflate]
//   digest-rooms (as rooms: final digests only, for the equivalence check with hh-native digest-rooms)
//   matrix-verify [--reps N] [--cold K] [--impls a,b] [--out name]   every corpus replay x implementation, cold in fresh processes
//                                        (impls: frozen, ts, ts-opt = ts without presentation motion, wasm, wasm-nopres, native)
//   matrix-rooms [--quick]               room scaling: TS (worker threads), WASM (worker threads), native (threads)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import v8 from 'node:v8';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { GameSim } from '../../../src/core/game';
import { ParticleSystem } from '../../../src/core/particles';
import { Starfield } from '../../../src/core/starfield';
import { seededRng } from '../../../src/core/rng';
import { ReplayRecorder } from '../../../src/replay/recorder';
import { FIXED_DT } from '../../../src/replay/constants';
import { toPlayerInput, toRecordedInput } from '../../../src/replay/types';
import { verifyReplay } from '../../../src/replay/verifier';
import { DEFLATE } from '../../../multiplayer/deflate';
import { decide } from './bot';
import { GAME_ROOT, loadFixtures, NATIVE_EXE, RUST_ROOT, WASM_FILE } from './common';
import { BenchRoom } from './room';
import { Hh } from './wasm';
import { createRequire } from 'node:module';

// ws's own permessage-deflate (not exported by the package): exactly what the multiplayer server runs per connection.
const PerMessageDeflate = createRequire(import.meta.url)(path.join(GAME_ROOT, 'node_modules/ws/lib/permessage-deflate.js'));
const CORPUS = path.join(RUST_ROOT, 'results', 'corpus');
const RESULTS = path.join(RUST_ROOT, 'results');
const SELF = process.argv[1]!;
const RANKED_LIMIT = 72000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function arg(name: string, def: number): number {
  const i = process.argv.indexOf(name);
  return i >= 0 ? Number(process.argv[i + 1]) : def;
}
function sarg(name: string, def: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1]! : def;
}
const flag = (name: string) => process.argv.includes(name);

export function dist(v: ArrayLike<number>): Any {
  const a = Float64Array.from(v).sort();
  if (a.length === 0) return null;
  const q = (p: number) => a[Math.round((a.length - 1) * p)]!;
  let sum = 0;
  for (const x of a) sum += x;
  const mean = sum / a.length;
  let ss = 0;
  for (const x of a) ss += (x - mean) * (x - mean);
  return { n: a.length, min: a[0], p50: q(0.5), p95: q(0.95), p99: q(0.99), p999: q(0.999), max: a[a.length - 1], mean, sd: Math.sqrt(ss / a.length) };
}

function gcWatch(): { count: number; ms: number; stop(): void } {
  const w = { count: 0, ms: 0, stop: () => obs.disconnect() };
  const obs = new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      w.count++;
      w.ms += e.duration;
    }
  });
  obs.observe({ entryTypes: ['gc'] });
  return w;
}

// --- corpus -----------------------------------------------------------------------------------------------------------------

interface CorpusEntry {
  name: string;
  file: string;
  note: string;
  ticks: number;
  bytes: number;
  inputs: number;
  options: { maxTicks?: number; requireGameOver?: boolean; timeLimitTicks?: number };
}

/** A genuine ranked recording by the harness bot. `jitter`: change the input every tick (a maximum-size replay). */
function botReplay(seed: number, stress: boolean, jitter: boolean, maxTicks: number): { replay: Any; ticks: number; over: boolean } {
  const config = { playerCount: 1 as const, livesMode: 'independent' as const, friendlyFire: false, speed: [1, 1] as [number, number] };
  const recorder = new ReplayRecorder(seed, config);
  const sim = new GameSim({ rng: seededRng(seed), config });
  let tick = 0;
  for (; tick < maxTicks; tick++) {
    const raw = decide(sim, sim.player, tick, stress);
    if (jitter && raw.steer) raw.steer.heading = (raw.steer.heading + (tick % 2 ? 0.01 : 0.02)) % 360;
    const effective = toPlayerInput(toRecordedInput(raw));
    recorder.recordTick(tick, effective, sim);
    sim.step(FIXED_DT, effective);
    if (sim.isGameOver) {
      recorder.markGameOver(sim);
      tick++;
      break;
    }
  }
  return { replay: recorder.exportReplay(), ticks: tick, over: sim.isGameOver };
}

function corpus(): void {
  fs.mkdirSync(CORPUS, { recursive: true });
  const entries: CorpusEntry[] = [];
  const save = (name: string, note: string, replay: Any, options: CorpusEntry['options']) => {
    const text = JSON.stringify(replay);
    const file = path.join(CORPUS, `${name}.json`);
    fs.writeFileSync(file, text);
    entries.push({ name, file: path.relative(RUST_ROOT, file).replaceAll('\\', '/'), note, ticks: replay.totalTicks, bytes: text.length, inputs: replay.inputs?.length ?? 0, options });
    console.log(`${name}: ${replay.totalTicks} ticks, ${replay.inputs.length} input changes, ${(text.length / 1024).toFixed(0)} KiB`);
  };
  for (const f of loadFixtures()) save(`fixture-${f.name}`, `frozen 1.2.0 fixture: ${f.note}`, f.replay, f.options);
  // The longest games the harness bot plays: the most a valid ranked replay makes the server simulate. Seeds from
  // `hh-native scan --count 40000 [--stress]` and `scan --count 20000 --jitter` (results/scan-*.json): no seed survived the
  // 72000-tick limit; mean game length 13.5k ticks.
  const ranked = { maxTicks: RANKED_LIMIT, requireGameOver: true, timeLimitTicks: RANKED_LIMIT };
  const want = (name: string, seed: number, stress: boolean, jitter: boolean, ticks: number, note: string) => {
    const r = botReplay(seed, stress, jitter, RANKED_LIMIT);
    if (r.ticks !== ticks) throw new Error(`${name}: the TypeScript game lasted ${r.ticks} ticks, the Rust scan said ${ticks}`);
    save(name, note, r.replay, ranked);
  };
  want('bot-longest', 27248, false, false, 45865, 'longest of 40000 bot games (seed 27248): 12.7 min');
  want('bot-longest-stress', 17147, true, false, 42870, 'longest of 40000 stress-bot games (always shooting, lasers; seed 17147)');
  want('bot-max-inputs', 12708, false, true, 39315, 'longest of 20000 bot games with an input change every tick (seed 12708): the biggest replay');
  want('bot-typical', 2, false, false, botReplay(2, false, false, RANKED_LIMIT).ticks, 'seed 2: a typical game');
  const idle = (() => {
    const config = { playerCount: 1 as const, livesMode: 'independent' as const, friendlyFire: false, speed: [1, 1] as [number, number] };
    const recorder = new ReplayRecorder(7, config);
    const sim = new GameSim({ rng: seededRng(7), config });
    for (let tick = 0; tick < RANKED_LIMIT && !sim.isGameOver; tick++) {
      const e = toPlayerInput(toRecordedInput({ rotate: 0, move: 0, shoot: false }));
      recorder.recordTick(tick, e, sim);
      sim.step(FIXED_DT, e);
      if (sim.isGameOver) recorder.markGameOver(sim);
    }
    return recorder.exportReplay();
  })();
  save('idle-short', 'no input at all until the ship is destroyed (seed 7): the cheapest genuine game', idle, ranked);
  fs.writeFileSync(path.join(CORPUS, 'corpus.json'), JSON.stringify(entries, null, 2));
}

function readCorpus(): CorpusEntry[] {
  return JSON.parse(fs.readFileSync(path.join(CORPUS, 'corpus.json'), 'utf8')) as CorpusEntry[];
}

// --- verify -----------------------------------------------------------------------------------------------------------------

async function verifier(impl: string): Promise<{ run: (text: string, o: Any) => string; setupMs: number }> {
  const t = performance.now();
  if (impl === 'ts') return { run: (text, o) => JSON.stringify(verifyReplay(text, o)), setupMs: performance.now() - t };
  if (impl === 'ts-opt') {
    // The algorithmic saving available to TypeScript without Rust: a verifier needs no presentation. Particles are a ring buffer
    // (emit writes the next slot whatever its state, drawing the same RNG values) and nothing in the rules reads a particle or a
    // star, so skipping their per-tick motion cannot change a verdict. Research only: patched here, in this process, at runtime.
    ParticleSystem.prototype.update = function () {};
    Starfield.prototype.scroll = function () {};
    return { run: (text, o) => JSON.stringify(verifyReplay(text, o)), setupMs: performance.now() - t };
  }
  if (impl === 'frozen') {
    const engine = (await import(pathToFileURL(path.join(GAME_ROOT, 'server/rules/1.2.0/engine.mjs')).href)) as Any;
    return { run: (text, o) => JSON.stringify(engine.verifyReplay(text, o)), setupMs: performance.now() - t };
  }
  if (impl === 'wasm' || impl === 'wasm-nopres') {
    const hh = await Hh.load(WASM_FILE);
    const pres = impl === 'wasm';
    return { run: (text, o) => hh.verify(text, o, pres), setupMs: performance.now() - t };
  }
  throw new Error(`unknown impl ${impl}`);
}

async function verify(): Promise<void> {
  const impl = sarg('--impl', 'ts');
  const file = sarg('--file', '');
  const reps = arg('--reps', 20);
  const entry = readCorpus().find((e) => path.resolve(RUST_ROOT, e.file) === path.resolve(file)) ?? null;
  const options = entry?.options ?? JSON.parse(sarg('--options', '{}'));
  const text = fs.readFileSync(file, 'utf8');
  const v = await verifier(impl);
  const gc = gcWatch();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const verdict = v.run(text, options);
  const cold = performance.now() - t0;
  const coldCpu = process.cpuUsage(cpu0);
  const warm: number[] = [];
  const cpu1 = process.cpuUsage();
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    const again = v.run(text, options);
    warm.push(performance.now() - t);
    if (again !== verdict) throw new Error('verification is not repeatable');
  }
  const warmCpu = process.cpuUsage(cpu1);
  // The parse alone (V8's JSON.parse), for the split.
  const parse: number[] = [];
  for (let i = 0; i < Math.min(reps, 10); i++) {
    const t = performance.now();
    JSON.parse(text);
    parse.push(performance.now() - t);
  }
  gc.stop();
  const heap = v8.getHeapStatistics();
  console.log(
    JSON.stringify({
      impl,
      file,
      bytes: text.length,
      verdict: JSON.parse(verdict),
      setupMs: v.setupMs,
      coldMs: cold,
      coldCpuMs: (coldCpu.user + coldCpu.system) / 1000,
      warmMs: dist(warm),
      cpuMsPerVerify: reps ? (warmCpu.user + warmCpu.system) / 1000 / reps : null,
      jsonParseMs: dist(parse),
      gc: { count: gc.count, ms: gc.ms },
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
      heapUsedBytes: heap.used_heap_size,
      peakMallocedBytes: heap.peak_malloced_memory,
      wasmMemoryBytes: null,
    }),
  );
}

function runJson(cmd: string, args: string[]): Any {
  const out = execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
  return JSON.parse(out.trim().split('\n').pop()!);
}

async function matrixVerify(): Promise<void> {
  const reps = arg('--reps', 15);
  const coldRuns = arg('--cold', 5);
  const only = sarg('--only', '');
  const entries = readCorpus().filter((e) => !only || e.name.includes(only));
  const impls = sarg('--impls', 'frozen,ts,ts-opt,wasm,native').split(',');
  const rows: Any[] = [];
  for (const e of entries) {
    const file = path.resolve(RUST_ROOT, e.file);
    const verdicts = new Set<string>();
    for (const impl of impls) {
      const cmd = (extra: string[]) =>
        impl === 'native'
          ? runJson(NATIVE_EXE, ['verify', file, ...nativeOpts(e.options), '--reps', ...extra])
          : runJson(process.execPath, [SELF, 'verify', '--impl', impl, '--file', file, '--reps', ...extra]);
      const cold: number[] = [];
      const coldSetup: number[] = [];
      for (let k = 0; k < coldRuns; k++) {
        const r = cmd(['0']);
        cold.push(r.coldMs);
        coldSetup.push(r.setupMs ?? 0);
      }
      const warm = cmd([String(reps)]);
      verdicts.add(JSON.stringify(warm.verdict));
      rows.push({ replay: e.name, ticks: e.ticks, bytes: e.bytes, impl, cold: dist(cold), coldSetup: dist(coldSetup), ...warm, verdict: warm.verdict.valid });
      console.error(`${e.name} ${impl}: cold p50 ${dist(cold).p50.toFixed(1)} ms, warm p50 ${warm.warmMs?.p50.toFixed(2)} ms`);
    }
    if (verdicts.size !== 1) throw new Error(`${e.name}: implementations disagree:\n${[...verdicts].join('\n')}`);
  }
  fs.writeFileSync(path.join(RESULTS, sarg('--out', 'verify-matrix') + '.json'), JSON.stringify({ host: hostInfo(), reps, coldRuns, rows }, null, 2));
  console.log('| replay | ticks | KiB | impl | cold p50 ms | warm p50 ms | warm p95 ms | warm sd | CPU ms/verify | µs/tick (warm) | peak RSS MiB |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const rss = (r.peakRssBytes ?? r.peakWorkingSetBytes) / 1048576;
    console.log(
      `| ${r.replay} | ${r.ticks} | ${(r.bytes / 1024).toFixed(0)} | ${r.impl} | ${r.cold.p50.toFixed(1)} | ${r.warmMs.p50.toFixed(2)} | ${r.warmMs.p95.toFixed(2)} | ${r.warmMs.sd.toFixed(2)} | ${r.cpuMsPerVerify.toFixed(2)} | ${((r.warmMs.p50 * 1000) / r.ticks).toFixed(2)} | ${rss.toFixed(0)} |`,
    );
  }
}

function nativeOpts(o: CorpusEntry['options']): string[] {
  const a: string[] = [];
  if (o.maxTicks) a.push('--max-ticks', String(o.maxTicks));
  if (o.timeLimitTicks !== undefined) a.push('--time-limit', String(o.timeLimitTicks));
  if (o.requireGameOver === false) a.push('--no-require-game-over');
  return a;
}

function hostInfo(): Any {
  return { node: process.version, v8: process.versions.v8, platform: process.platform, arch: process.arch, cpus: (globalThis as Any).navigator?.hardwareConcurrency ?? null };
}

// --- rooms ------------------------------------------------------------------------------------------------------------------

interface RoomJob {
  impl: 'ts' | 'wasm';
  ids: number[];
  seed: number;
  ships: number;
  stress: boolean;
  ticks: number;
  snapshots: boolean;
  deflate: boolean;
  digestOnly: boolean;
}

interface RoomJobResult {
  roomTicks: Float64Array;
  sim: Float64Array;
  snap: Float64Array;
  deflate: Float64Array;
  serverTicks: Float64Array;
  digests: Array<[number, string]>;
  rawBytes: number;
  wireBytes: number;
  rounds: number;
  gc: { count: number; ms: number };
  heapUsedBytes: number;
  wasmMemoryBytes: number;
}

function makeDeflater(): (data: string) => Promise<number> {
  const pmd = new PerMessageDeflate({ ...DEFLATE, isServer: true });
  pmd.accept([{}]);
  return (data) =>
    data.length < DEFLATE.threshold
      ? Promise.resolve(data.length)
      : new Promise((resolve, reject) => pmd.compress(Buffer.from(data), true, (err: Error | null, out: Buffer) => (err ? reject(err) : resolve(out.length))));
}

async function roomJob(job: RoomJob): Promise<RoomJobResult> {
  const gc = gcWatch();
  const n = job.ids.length;
  const cap = job.digestOnly ? 0 : job.ticks * n;
  const res: RoomJobResult = {
    roomTicks: new Float64Array(cap),
    sim: new Float64Array(cap),
    snap: new Float64Array(Math.ceil(cap / 2)),
    deflate: new Float64Array(Math.ceil(cap / 2)),
    serverTicks: new Float64Array(job.ticks),
    digests: [],
    rawBytes: 0,
    wireBytes: 0,
    rounds: 0,
    gc: { count: 0, ms: 0 },
    heapUsedBytes: 0,
    wasmMemoryBytes: 0,
  };
  let hh: Hh | null = null;
  if (job.impl === 'wasm') hh = await Hh.load(WASM_FILE);
  const tsRooms = job.impl === 'ts' ? job.ids.map((i) => new BenchRoom((job.seed + i * 1000) >>> 0, job.ships, job.stress)) : [];
  const wasmRooms = hh ? job.ids.map((i) => hh!.x.room_new((job.seed + i * 1000) >>> 0, job.ships, job.stress ? 1 : 0)) : [];
  const deflaters = job.ids.map(() => Array.from({ length: job.ships }, makeDeflater));
  let k = 0;
  let s = 0;
  const now = performance.now.bind(performance);
  for (let t = 0; t < job.ticks; t++) {
    const st = now();
    const pending: Array<Promise<number>> = [];
    for (let r = 0; r < n; r++) {
      const t0 = now();
      let frames: string[] | null = null;
      // Simulation and snapshot split: the TypeScript room times them itself; WASM does both in one call (see the sim-only rows).
      let simPart = 0;
      let snapPart = 0;
      if (hh) {
        if (hh.x.room_step(wasmRooms[r]!, job.snapshots ? 1 : 0)) {
          hh.x.room_frames(wasmRooms[r]!);
          frames = hh.outText().split('\0');
        }
      } else {
        const c = tsRooms[r]!.step(job.snapshots, now);
        simPart = c.sim;
        snapPart = c.snapshot;
        if (c.wroteFrames) frames = tsRooms[r]!.frames;
      }
      const t1 = now();
      if (hh) simPart = t1 - t0;
      let d = 0;
      if (frames && job.deflate) {
        // ws hands each frame to zlib (libuv's thread pool) and moves on; the time here is the main thread's share.
        for (let i = 0; i < frames.length; i++) {
          res.rawBytes += frames[i]!.length;
          pending.push(deflaters[r]![i]!(frames[i]!));
        }
        d = now() - t1;
        if (!job.digestOnly) res.deflate[s] = d;
      }
      if (!job.digestOnly) {
        res.roomTicks[k] = t1 - t0 + d;
        res.sim[k] = simPart;
        if (frames) res.snap[s++] = hh ? t1 - t0 : snapPart;
        k++;
      }
    }
    if (pending.length) for (const b of await Promise.all(pending)) res.wireBytes += b;
    res.serverTicks[t] = now() - st;
  }
  res.snap = res.snap.slice(0, s);
  res.deflate = res.deflate.slice(0, s);
  for (let r = 0; r < n; r++) {
    if (hh) {
      hh.x.room_digest(wasmRooms[r]!);
      res.digests.push([job.ids[r]!, hh.outText()]);
    } else {
      res.digests.push([job.ids[r]!, tsRooms[r]!.digest()]);
      res.rounds += tsRooms[r]!.roundsFinished;
    }
  }
  gc.stop();
  res.gc = { count: gc.count, ms: gc.ms };
  res.heapUsedBytes = v8.getHeapStatistics().used_heap_size;
  res.wasmMemoryBytes = hh ? hh.x.memory.buffer.byteLength : 0;
  return res;
}

async function rooms(digestOnly: boolean): Promise<void> {
  const impl = sarg('--impl', 'ts') as 'ts' | 'wasm';
  const nRooms = arg('--rooms', 1);
  const workers = Math.max(0, Math.min(arg('--workers', 0), nRooms));
  const base = { impl, seed: arg('--seed', 1), ships: arg('--ships', 4), stress: flag('--stress'), ticks: arg('--ticks', 3600), digestOnly };
  const snapshots = !flag('--no-snapshots');
  const job = (ids: number[]): RoomJob => ({ ...base, ids, snapshots, deflate: snapshots && !flag('--no-deflate') });
  const all = Array.from({ length: nRooms }, (_, i) => i);
  const parts = workers === 0 ? [all] : Array.from({ length: workers }, (_, w) => all.filter((i) => i % workers === w));
  const wall = performance.now();
  const cpu0 = process.cpuUsage();
  const results: RoomJobResult[] =
    workers === 0
      ? [await roomJob(job(all))]
      : await Promise.all(
          parts.map(
            (ids) =>
              new Promise<RoomJobResult>((resolve, reject) => {
                const w = new Worker(SELF, { workerData: job(ids) });
                w.once('message', resolve);
                w.once('error', reject);
              }),
          ),
        );
  const wallMs = performance.now() - wall;
  const cpu = process.cpuUsage(cpu0);
  const digests = results.flatMap((r) => r.digests).sort((a, b) => a[0] - b[0]);
  if (digestOnly) {
    console.log(digests.map(([i, d]) => `${i} ${d}`).join('\n'));
    return;
  }
  const cat = (f: (r: RoomJobResult) => Float64Array) => {
    const parts2 = results.map(f);
    const out = new Float64Array(parts2.reduce((s2, p) => s2 + p.length, 0));
    let o = 0;
    for (const p of parts2) out.set(p, (o += p.length) - p.length);
    return out;
  };
  const server = cat((r) => r.serverTicks);
  console.log(
    JSON.stringify({
      impl: impl === 'ts' ? 'ts-node' : 'wasm-node',
      rooms: nRooms,
      threads: Math.max(1, workers),
      workers,
      ticks: base.ticks,
      ships: base.ships,
      stress: base.stress,
      snapshots,
      deflate: snapshots && !flag('--no-deflate'),
      wallMs,
      cpuMs: (cpu.user + cpu.system) / 1000,
      roomTicksPerSec: (nRooms * base.ticks) / (wallMs / 1000),
      roomTickMs: dist(cat((r) => r.roomTicks)),
      simMs: dist(cat((r) => r.sim)),
      snapshotMs: dist(cat((r) => r.snap)),
      deflateMs: dist(cat((r) => r.deflate)),
      threadTickMs: dist(server),
      threadTicksOver16ms: server.filter((t) => t > 1000 / 60).length,
      rawBytes: results.reduce((s2, r) => s2 + r.rawBytes, 0),
      wireBytes: results.reduce((s2, r) => s2 + r.wireBytes, 0),
      roundsFinished: results.reduce((s2, r) => s2 + r.rounds, 0),
      gc: { count: results.reduce((s2, r) => s2 + r.gc.count, 0), ms: results.reduce((s2, r) => s2 + r.gc.ms, 0) },
      peakRssBytes: process.resourceUsage().maxRSS * 1024,
      heapUsedBytes: results.reduce((s2, r) => s2 + r.heapUsedBytes, 0),
      wasmMemoryBytes: results.reduce((s2, r) => s2 + r.wasmMemoryBytes, 0),
      digest0: digests[0]?.[1],
    }),
  );
}

async function matrixRooms(): Promise<void> {
  const quick = flag('--quick');
  const ticks = quick ? 1200 : 3600;
  const rows: Any[] = [];
  const configs: Array<{ rooms: number; threads: number }> = [
    { rooms: 1, threads: 1 },
    { rooms: 8, threads: 1 },
    { rooms: 32, threads: 1 },
    { rooms: 32, threads: 4 },
    { rooms: 64, threads: 8 },
    { rooms: 128, threads: 16 },
  ];
  const variants = [
    { label: 'sim+snapshot+deflate', extra: [] as string[] },
    { label: 'sim+snapshot', extra: ['--no-deflate'] },
    { label: 'sim only', extra: ['--no-snapshots'] },
  ];
  for (const v of variants) {
    for (const c of configs) {
      if (quick && c.rooms > 32) continue;
      const common = ['--rooms', String(c.rooms), '--ticks', String(ticks), '--ships', '4', ...v.extra];
      const ts = runJson(process.execPath, [SELF, 'rooms', '--impl', 'ts', '--workers', String(c.threads === 1 ? 0 : c.threads), ...common]);
      const wasm = runJson(process.execPath, [SELF, 'rooms', '--impl', 'wasm', '--workers', String(c.threads === 1 ? 0 : c.threads), ...common]);
      const native = runJson(NATIVE_EXE, ['rooms', '--threads', String(c.threads), ...common]);
      for (const r of [ts, wasm, native]) {
        rows.push({ variant: v.label, ...r });
        console.error(`${v.label} ${c.rooms}r/${c.threads}t ${r.impl}: ${r.roomTicksPerSec.toFixed(0)} room-ticks/s, room tick p99 ${r.roomTickMs.p99.toFixed(3)} ms`);
      }
      if (ts.digest0 !== native.digest0 || wasm.digest0 !== native.digest0) throw new Error(`room digests disagree: ${ts.digest0} ${wasm.digest0} ${native.digest0}`);
    }
  }
  fs.writeFileSync(path.join(RESULTS, `rooms-matrix${quick ? '-quick' : ''}.json`), JSON.stringify({ host: hostInfo(), ticks, rows }, null, 2));
  console.log('| work | rooms | threads | impl | room-ticks/s | CPU µs per room-tick | room tick p50 ms | p99 ms | p99.9 ms | thread tick p99 ms | >16.7 ms | peak RSS MiB | wire/raw |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) {
    const rss = (r.peakRssBytes ?? r.peakWorkingSetBytes) / 1048576;
    console.log(
      `| ${r.variant} | ${r.rooms} | ${r.threads} | ${r.impl} | ${r.roomTicksPerSec.toFixed(0)} | ${((r.cpuMs * 1000) / (r.rooms * r.ticks)).toFixed(1)} | ${r.roomTickMs.p50.toFixed(3)} | ${r.roomTickMs.p99.toFixed(3)} | ${r.roomTickMs.p999.toFixed(3)} | ${r.threadTickMs.p99.toFixed(2)} | ${r.threadTicksOver16ms} | ${rss.toFixed(0)} | ${r.rawBytes ? (r.wireBytes / r.rawBytes).toFixed(3) : '-'} |`,
    );
  }
}

// --- entry ------------------------------------------------------------------------------------------------------------------

if (!isMainThread) {
  const r = await roomJob(workerData as RoomJob);
  parentPort!.postMessage(r, [r.roomTicks.buffer, r.sim.buffer, r.snap.buffer, r.deflate.buffer, r.serverTicks.buffer] as Any);
} else {
  const cmd = process.argv[2];
  if (cmd === 'corpus') corpus();
  else if (cmd === 'verify') await verify();
  else if (cmd === 'rooms') await rooms(false);
  else if (cmd === 'digest-rooms') await rooms(true);
  else if (cmd === 'matrix-verify') await matrixVerify();
  else if (cmd === 'matrix-rooms') await matrixRooms();
  else {
    console.error('usage: bench.js corpus|verify|rooms|digest-rooms|matrix-verify|matrix-rooms [...]');
    process.exitCode = 2;
  }
}
