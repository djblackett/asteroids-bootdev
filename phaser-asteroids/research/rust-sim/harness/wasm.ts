// Loads crates/hh-wasm (target/wasm32-unknown-unknown/release/hh_wasm.wasm) and wraps its C ABI.
import type { PlayerInput } from '../../../src/core/player';

export interface HhExports {
  memory: WebAssembly.Memory;
  hh_alloc(len: number): number;
  hh_free(ptr: number, len: number): void;
  hh_out_ptr(): number;
  hh_out_len(): number;
  sim_new(seed: number, mode: number, flags: number): number;
  sim_free(sim: number): void;
  sim_add_player(sim: number, n: number): number;
  sim_remove_player(sim: number, n: number): number;
  sim_step(sim: number, dt: number, inputs: number, n: number, earlier: number, en: number): number;
  sim_digest(sim: number, full: number): bigint;
  sim_dump(sim: number, full: number): number;
  sim_query(sim: number, what: number): number;
  verify_replay(ptr: number, len: number, maxTicks: number, requireGameOver: number, timeLimit: number, presentation: number): number;
  parse_only(ptr: number, len: number): number;
  sim_render(sim: number): number;
  snap_new(): number;
  room_new(seed: number, ships: number, stress: number): number;
  room_free(room: number): void;
  room_step(room: number, snapshots: number): number;
  room_frames(room: number): number;
  room_digest(room: number): number;
  snap_free(enc: number): void;
  snap_encode(enc: number, sim: number): number;
}

export const SIM_RANKED = 0;
export const SIM_ONLINE_COOP = 1;
export const SIM_LOCAL_TWO = 2;
export const FLAG_NO_PRESENTATION = 1;
export const FLAG_NO_UFOS = 2;
export const FLAG_SHARED_LIVES = 4;
export const FLAG_FRIENDLY_FIRE = 8;

export type InputSlot = PlayerInput | null | undefined;

export class Hh {
  readonly x: HhExports;
  private slotPtr = 0;
  private slotCap = 0;
  private earlyPtr = 0;
  private earlyCap = 0;
  private textPtr = 0;
  private textCap = 0;

  constructor(instance: WebAssembly.Instance) {
    this.x = instance.exports as unknown as HhExports;
  }

  /** Node: from a file. */
  static async load(file: string): Promise<Hh> {
    const fs = await import('node:fs');
    return Hh.fromBytes(fs.readFileSync(file));
  }

  static async fromBytes(bytes: BufferSource): Promise<Hh> {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new Hh(instance);
  }

  out(): Uint8Array {
    return new Uint8Array(this.x.memory.buffer, this.x.hh_out_ptr(), this.x.hh_out_len());
  }
  outText(): string {
    return new TextDecoder().decode(this.out());
  }

  private writeSlots(slots: readonly InputSlot[], early: boolean): number {
    const need = slots.length * 48;
    if (early ? need > this.earlyCap : need > this.slotCap) {
      const cap = Math.max(need, 48 * 8);
      const p = this.x.hh_alloc(cap);
      if (early) [this.earlyPtr, this.earlyCap] = [p, cap];
      else [this.slotPtr, this.slotCap] = [p, cap];
    }
    const ptr = early ? this.earlyPtr : this.slotPtr;
    const f = new Float64Array(this.x.memory.buffer, ptr, slots.length * 6);
    slots.forEach((s, i) => {
      const o = i * 6;
      if (s === undefined) f.set([0, 0, 0, 0, 0, 0], o);
      else if (s === null) f.set([1, 0, 0, 0, 0, 0], o);
      else
        f.set(
          [2, s.rotate, s.move, (s.shoot ? 1 : 0) | (s.laser ? 2 : 0) | (s.boost ? 4 : 0), s.steer ? (s.steer.mode === 'assist' ? 2 : 1) : 0, s.steer?.heading ?? 0],
          o,
        );
    });
    return ptr;
  }

  step(sim: number, dt: number, inputs: readonly InputSlot[], earlier?: readonly InputSlot[]): number {
    const p = this.writeSlots(inputs, false);
    const e = earlier ? this.writeSlots(earlier, true) : 0;
    return this.x.sim_step(sim, dt, p, inputs.length, e, earlier?.length ?? 0);
  }

  private writeText(bytes: Uint8Array): number {
    if (bytes.length > this.textCap) {
      if (this.textPtr) this.x.hh_free(this.textPtr, this.textCap);
      this.textCap = Math.max(bytes.length, 1 << 16);
      this.textPtr = this.x.hh_alloc(this.textCap);
    }
    new Uint8Array(this.x.memory.buffer, this.textPtr, bytes.length).set(bytes);
    return this.textPtr;
  }

  verify(json: string | Uint8Array, opts: { maxTicks?: number; requireGameOver?: boolean; timeLimitTicks?: number } = {}, presentation = true): string {
    const bytes = typeof json === 'string' ? new TextEncoder().encode(json) : json;
    const p = this.writeText(bytes);
    this.x.verify_replay(p, bytes.length, opts.maxTicks ?? 0, (opts.requireGameOver ?? true) ? 1 : 0, opts.timeLimitTicks ?? -1, presentation ? 1 : 0);
    return this.outText();
  }

  parseOnly(bytes: Uint8Array): boolean {
    const p = this.writeText(bytes);
    return this.x.parse_only(p, bytes.length) === 1;
  }

  /** [shared world JSON, events JSON, me JSON per ship]. */
  snapshot(enc: number, sim: number): string[] {
    this.x.snap_encode(enc, sim);
    return this.outText().split('\0');
  }

  dump(sim: number, full: boolean): string[] {
    this.x.sim_dump(sim, full ? 1 : 0);
    return this.outText().split('\n');
  }
}
