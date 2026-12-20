/// <reference types="vite/client" />
// Research demo (not the product): the Rust simulation compiled to WebAssembly, drawn by a minimal canvas adapter.
//   index.html            play it: arrows / WASD to fly, space to shoot, L laser, shift boost
//   index.html?bench=N    headless benchmark: N ticks of the harness bot with the TypeScript GameSim and the WASM sim in lockstep in
//                         this browser, timing each, the render transfer and the input crossing, and comparing full state digests;
//                         the report is POSTed to /result (harness/browser-demo.mjs) and shown on the page.
import { GameSim } from '../../../src/core/game';
import type { PlayerInput } from '../../../src/core/player';
import { FIXED_DT } from '../../../src/replay/constants';
import { decide } from '../harness/bot';
import { digest, observableRng } from '../harness/digest';
import { Hh, SIM_RANKED } from '../harness/wasm';
import wasmUrl from '../target/wasm32-unknown-unknown/release/hh_wasm.wasm?url';

const canvas = document.getElementById('c') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const hud = document.getElementById('hud')!;

const t0 = performance.now();
const wasmBytes = await (await fetch(wasmUrl)).arrayBuffer();
const t1 = performance.now();
const hh = await Hh.fromBytes(wasmBytes);
const startup = { fetchMs: t1 - t0, compileAndInstantiateMs: performance.now() - t1, bytes: wasmBytes.byteLength };
const params = new URLSearchParams(location.search);

/** Reads the sim_render layout (crates/hh-wasm/src/lib.rs) and draws it. Returns the number of floats moved. */
function draw(sim: number): number {
  const n = hh.x.sim_render(sim);
  const f = new Float32Array(hh.x.memory.buffer, hh.x.hh_out_ptr(), n);
  const [ships, asts, shots, ushots, ufos, pups, lasers, parts] = f;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 1280, 720);
  ctx.translate(f[11]!, f[12]!);
  let o = 16;
  ctx.lineWidth = 2;
  for (let i = 0; i < ships!; i++, o += 6) {
    const [x, y, rot, , , flags] = [f[o]!, f[o + 1]!, f[o + 2]!, f[o + 3]!, f[o + 4]!, f[o + 5]!];
    if (flags & 1 && Math.floor(performance.now() / 100) % 2) continue;
    const a = (rot * Math.PI) / 180;
    const pt = (r: number, d: number) => [x - Math.sin(a + d) * r, y + Math.cos(a + d) * r] as const;
    ctx.strokeStyle = flags & 2 ? '#7cf' : '#fff';
    ctx.beginPath();
    ctx.moveTo(...pt(20, 0));
    ctx.lineTo(...pt(20, 2.5));
    ctx.lineTo(...pt(20, -2.5));
    ctx.closePath();
    ctx.stroke();
  }
  const arch = ['#ccc', '#8af', '#f84'];
  for (let i = 0; i < asts!; i++, o += 6) {
    ctx.strokeStyle = f[o + 5] ? '#f55' : arch[f[o + 3]!]!;
    ctx.beginPath();
    ctx.arc(f[o]!, f[o + 1]!, f[o + 2]!, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = '#ff6';
  for (let i = 0; i < shots!; i++, o += 3) ctx.fillRect(f[o]! - 2, f[o + 1]! - 2, 4, 4);
  ctx.fillStyle = '#f4f';
  for (let i = 0; i < ushots!; i++, o += 3) ctx.fillRect(f[o]! - 2, f[o + 1]! - 2, 4, 4);
  ctx.strokeStyle = '#f4f';
  for (let i = 0; i < ufos!; i++, o += 4) {
    ctx.beginPath();
    ctx.ellipse(f[o]!, f[o + 1]!, f[o + 2]!, f[o + 2]! / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = '#4f8';
  for (let i = 0; i < pups!; i++, o += 4) ctx.fillRect(f[o]! - 6, f[o + 1]! - 6, 12, 12);
  ctx.strokeStyle = '#f33';
  for (let i = 0; i < lasers!; i++, o += 5) {
    ctx.globalAlpha = 1 - f[o + 4]!;
    ctx.beginPath();
    ctx.moveTo(f[o]!, f[o + 1]!);
    ctx.lineTo(f[o + 2]!, f[o + 3]!);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#fa4';
  for (let i = 0; i < parts!; i++, o += 3) {
    ctx.globalAlpha = 1 - f[o + 2]!;
    ctx.fillRect(f[o]!, f[o + 1]!, 2, 2);
  }
  ctx.globalAlpha = 1;
  return n;
}

const keys = new Set<string>();
addEventListener('keydown', (e) => keys.add(e.code));
addEventListener('keyup', (e) => keys.delete(e.code));
function keyboard(): PlayerInput {
  const k = (...c: string[]) => c.some((x) => keys.has(x));
  return {
    rotate: (k('ArrowRight', 'KeyD') ? 1 : 0) - (k('ArrowLeft', 'KeyA') ? 1 : 0),
    move: (k('ArrowUp', 'KeyW') ? 1 : 0) - (k('ArrowDown', 'KeyS') ? 1 : 0),
    shoot: k('Space'),
    laser: k('KeyL'),
    boost: k('ShiftLeft', 'ShiftRight'),
  };
}

function play(): void {
  let sim = hh.x.sim_new((Math.random() * 2 ** 32) >>> 0, SIM_RANKED, 0);
  let acc = 0;
  let last = performance.now();
  let stepUs = 0;
  let drawUs = 0;
  const frame = (now: number) => {
    acc += Math.min(0.25, (now - last) / 1000);
    last = now;
    while (acc >= FIXED_DT) {
      const t = performance.now();
      hh.step(sim, FIXED_DT, [keyboard()]);
      stepUs = stepUs * 0.95 + (performance.now() - t) * 1000 * 0.05;
      acc -= FIXED_DT;
    }
    if (hh.x.sim_query(sim, 1) && keys.has('Enter')) {
      hh.x.sim_free(sim);
      sim = hh.x.sim_new((Math.random() * 2 ** 32) >>> 0, SIM_RANKED, 0);
    }
    const t = performance.now();
    draw(sim);
    drawUs = drawUs * 0.95 + (performance.now() - t) * 1000 * 0.05;
    hud.textContent = `score ${hh.x.sim_query(sim, 0)}  asteroids ${hh.x.sim_query(sim, 3)}  particles ${hh.x.sim_query(sim, 7)}  |  WASM step ${stepUs.toFixed(0)} µs  draw ${drawUs.toFixed(0)} µs${hh.x.sim_query(sim, 1) ? '  |  GAME OVER: Enter' : ''}`;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.round((a.length - 1) * p)] ?? 0;
const stats = (a: number[]) => ({ min: Math.min(...a), p50: q(a, 0.5), max: Math.max(...a), runs: a.length });
const timed = (f: () => void) => {
  const t = performance.now();
  f();
  return performance.now() - t;
};

// Browsers coarsen performance.now() (0.1 ms in Chrome without cross-origin isolation), so every timing here is of a whole run or of
// a batch, divided by its size; the first of the repetitions is the cold one.
async function bench(ticks: number): Promise<void> {
  const REPS = 5;
  const runs: unknown[] = [];
  for (const seed of [27248, 2, 17147]) {
    const stress = seed === 17147;
    // 1. Lockstep: the bot plays the TypeScript sim (this browser's Math); the same inputs drive the WASM sim (V8-Node's fdlibm).
    const rng = observableRng(seed);
    const ts = new GameSim({ rng });
    const rs = hh.x.sim_new(seed, SIM_RANKED, 0);
    const inputs: PlayerInput[] = [];
    let firstDivergence: number | null = null;
    let wasmGameOverAt: number | null = null;
    let tick = 0;
    for (; tick < ticks && !ts.isGameOver; tick++) {
      const input = decide(ts, ts.player, tick, stress);
      inputs.push(input);
      ts.step(FIXED_DT, input);
      if (wasmGameOverAt === null) {
        hh.step(rs, FIXED_DT, [input]);
        if (hh.x.sim_query(rs, 1)) wasmGameOverAt = tick;
      }
      if (firstDivergence === null && digest(ts, rng, true).big() !== BigInt.asUintN(64, hh.x.sim_digest(rs, 1))) firstDivergence = tick;
    }
    const lockstep = {
      ticks: tick,
      tsGameOverAt: ts.isGameOver ? tick - 1 : null,
      wasmGameOverAt,
      tsScore: ts.totalScore,
      wasmScore: hh.x.sim_query(rs, 0),
      firstDivergence,
    };
    hh.x.sim_free(rs);
    // 2. Each sim alone on the recorded inputs, whole runs; then the WASM sim with the canvas adapter drawing every tick.
    const tsMs: number[] = [];
    const wasmMs: number[] = [];
    const wasmDrawMs: number[] = [];
    for (let r = 0; r < REPS; r++) {
      tsMs.push(timed(() => {
        const g = new GameSim({ rng: observableRng(seed) });
        for (const i of inputs) g.step(FIXED_DT, i);
      }));
      for (const [out, drawing] of [[wasmMs, false], [wasmDrawMs, true]] as const) {
        const sim = hh.x.sim_new(seed, SIM_RANKED, 0);
        out.push(timed(() => {
          for (const i of inputs) {
            hh.step(sim, FIXED_DT, [i]);
            if (drawing) draw(sim);
          }
        }));
        hh.x.sim_free(sim);
      }
      await new Promise((res) => setTimeout(res, 0));
    }
    const perTickUs = (a: number[]) => stats(a.map((ms) => (ms * 1000) / inputs.length));
    runs.push({
      seed,
      ...lockstep,
      tsUsPerTick: perTickUs(tsMs),
      wasmUsPerTick: perTickUs(wasmMs),
      wasmPlusDrawUsPerTick: perTickUs(wasmDrawMs),
    });
    hud.textContent = `bench: seed ${seed} done`;
  }
  // 3. The boundary alone: a dt-0 step only clears the event list, so it is the call plus the input copy into linear memory.
  const rs = hh.x.sim_new(27248, SIM_RANKED, 0);
  const g = new GameSim({ rng: observableRng(27248) });
  for (let t = 0; t < 6000 && !g.isGameOver; t++) {
    const i = decide(g, g.player, t, false);
    g.step(FIXED_DT, i);
    hh.step(rs, FIXED_DT, [i]);
  }
  const probe = decide(g, g.player, 6000, false);
  const N = 100_000;
  const boundaryNs: number[] = [];
  const transferNs: number[] = [];
  let floats = 0;
  for (let r = 0; r < REPS; r++) {
    boundaryNs.push((timed(() => {
      for (let k = 0; k < N; k++) hh.step(rs, 0, [probe]);
    }) * 1e6) / N);
    // 4. The render export plus reading every float of it (no drawing), on a mid-game state.
    transferNs.push((timed(() => {
      for (let k = 0; k < N / 10; k++) {
        const n = hh.x.sim_render(rs);
        const f = new Float32Array(hh.x.memory.buffer, hh.x.hh_out_ptr(), n);
        let sum = 0;
        for (let i = 0; i < n; i++) sum += f[i]!;
        floats = n + (sum > Infinity ? 1 : 0);
      }
    }) * 1e6) / (N / 10));
  }
  hh.x.sim_free(rs);
  const report = { ua: navigator.userAgent, startup, runs, boundaryNsPerStep: stats(boundaryNs), renderTransfer: { floats, nsPerFrame: stats(transferNs) } };
  hud.textContent = JSON.stringify(report, null, 1);
  await fetch('/result', { method: 'POST', body: JSON.stringify(report) }).catch(() => {});
}

if (params.has('bench')) await bench(Number(params.get('bench')) || 20000);
else play();
