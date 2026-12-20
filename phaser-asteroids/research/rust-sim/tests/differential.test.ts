// Differential tests: the Rust port (through WASM) against the TypeScript reference.
//   cargo build --release -p hh-wasm --target wasm32-unknown-unknown   (in research/rust-sim)
//   npx vitest run --config research/rust-sim/vitest.config.ts         (in phaser-asteroids)
import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { verifyReplay } from '../../../src/replay/verifier';
import { adversarialReplays } from '../harness/adversarial';
import { loadFixtures, WASM_FILE } from '../harness/common';
import { botInputs, compare, makePair, runCoop, runFrames, runInputs, runLocal, stepPair } from '../harness/differential';
import { BenchRoom } from '../harness/room';
import { Hh } from '../harness/wasm';
import { FIXED_DT } from '../../../src/replay/constants';

vi.setConfig({ testTimeout: 300_000 });

let hh: Hh;
beforeAll(async () => {
  if (!fs.existsSync(WASM_FILE)) throw new Error(`build the WASM module first: ${WASM_FILE}`);
  hh = await Hh.load(WASM_FILE);
});

describe('frozen ranked fixtures (rules 1.2.0): the Rust verifier reproduces every recorded result byte for byte', () => {
  for (const f of loadFixtures()) {
    it(f.name, () => {
      expect(hh.verify(JSON.stringify(f.replay), f.options)).toBe(JSON.stringify(f.expected));
    });
  }
});

describe('lockstep: identical full state (gameplay, particles, stars, RNG) after every tick', () => {
  it('bot games, normal / stress / spinning', () => {
    for (const [i, mode] of [{ stress: false }, { stress: true }, { spin: true }].entries()) {
      const seed = 1000 + i;
      const { inputs } = botInputs(seed, { ...mode, maxTicks: 4000 });
      const r = runInputs(hh, `bot ${i}`, seed, inputs);
      expect(r.divergence).toBeNull();
    }
  });

  it('local two-player: independent, shared lives, friendly fire', () => {
    for (const [i, o] of [{}, { shared: true }, { ff: true }].entries()) expect(runLocal(hh, `local ${i}`, 2000 + i, 3000, o).divergence).toBeNull();
  });

  it('online co-op rooms: ships join and leave, late and catch-up commands, snapshots byte for byte', () => {
    for (let i = 0; i < 3; i++) expect(runCoop(hh, `coop ${i}`, 3000 + i, 4000).divergence).toBeNull();
  });

  it('variable frame times whose damping exponent is exact (0, 1, 2)', () => {
    for (let i = 0; i < 2; i++) expect(runFrames(hh, `frames ${i}`, 4000 + i, 3000).divergence).toBeNull();
  });

  it('negative control: one ulp of difference in one asteroid is caught, and named', () => {
    const pair = makePair(hh, 77, 'ranked');
    for (let t = 0; t < 200; t++) stepPair(hh, pair, FIXED_DT, [{ rotate: 1, move: 1, shoot: true }]);
    expect(compare(hh, pair, 200)).toBeNull();
    const a = pair.ts.asteroids[0]!;
    const buf = new Float64Array([a.position.x]);
    new BigInt64Array(buf.buffer)[0]! += 1n;
    a.position.x = buf[0]!;
    const d = compare(hh, pair, 200);
    expect(d?.fields[0]?.path).toBe('asteroids[0].position');
    hh.x.sim_free(pair.rs);
  });
});

describe('verdicts on hostile and malformed replays equal the TypeScript verifier', () => {
  it('every case', () => {
    const cases = adversarialReplays(loadFixtures());
    expect(cases.length).toBeGreaterThan(100);
    for (const c of cases) {
      const ts = JSON.stringify(verifyReplay(c.text, c.options));
      const rust = hh.verify(c.text, c.options);
      if (c.parseError) {
        // Both reject; only V8's SyntaxError wording is not reproduced.
        expect(JSON.parse(rust).valid, c.name).toBe(false);
        expect(JSON.parse(rust).error, c.name).toMatch(/^Malformed JSON: /);
        expect(JSON.parse(ts).error, c.name).toMatch(/^Malformed JSON: /);
      } else expect(rust, c.name).toBe(ts);
    }
  });
});

describe('benchmark rooms do the same work in both implementations', () => {
  it('four-ship co-op room, 900 ticks: same digests', () => {
    const ts = new BenchRoom(5, 4, false);
    const rs = hh.x.room_new(5, 4, 0);
    for (let t = 0; t < 900; t++) {
      ts.step(true);
      hh.x.room_step(rs, 1);
    }
    hh.x.room_digest(rs);
    expect(hh.outText()).toBe(ts.digest());
    hh.x.room_frames(rs);
    expect(hh.outText().split('\0')).toEqual(ts.frames);
    hh.x.room_free(rs);
  });
});
