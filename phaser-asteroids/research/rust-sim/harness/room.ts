// The TypeScript twin of crates/hh-sim/src/room.rs: a co-op room in phase `playing` as Room.stepRound/broadcastSnapshot run it, with
// bots for players. Same seeds, same bot, same snapshot text; both must finish a run with the same digests.
import { GameSim, type SimEvent } from '../../../src/core/game';
import { FIXED_DT } from '../../../src/replay/constants';
import { safestSpawn } from '../../../src/net/server/room';
import { SnapshotEncoder } from '../../../src/net/snapshotCodec';
import { SNAPSHOT_EVERY_TICKS } from '../../../src/net/protocol';
import { decide } from './bot';
import { digest, observableRng, type ObservableRng } from './digest';

export interface TickCost {
  bot: number;
  sim: number;
  snapshot: number;
  wroteFrames: boolean;
}

export class BenchRoom {
  round = 1;
  tick = 0;
  sim: GameSim;
  rng: ObservableRng;
  private enc = new SnapshotEncoder();
  private pending: SimEvent[] = [];
  frames: string[] = [];
  snapshots = 0;
  snapshotBytes = 0;
  roundsFinished = 0;

  constructor(
    readonly seed: number,
    readonly ships: number,
    readonly stress: boolean,
  ) {
    [this.sim, this.rng] = this.newSim();
  }

  private newSim(): [GameSim, ObservableRng] {
    const rng = observableRng((this.seed + this.round) >>> 0);
    const sim = new GameSim({
      rng,
      roster: 'dynamic',
      config: { playerCount: 2, livesMode: 'independent', friendlyFire: false, speed: [1, 1] },
      shipKillPoints: 0,
      revives: true,
      spawnPoint: (p, s) => safestSpawn(p, s),
    });
    for (let n = 1; n <= this.ships; n++) sim.addPlayer(n);
    return [sim, rng];
  }

  step(snapshots: boolean, now: () => number = performance.now.bind(performance)): TickCost {
    if (this.sim.isGameOver) {
      this.round++;
      this.roundsFinished++;
      [this.sim, this.rng] = this.newSim();
      this.enc = new SnapshotEncoder();
      this.pending = [];
    }
    const t0 = now();
    const inputs = this.sim.players.map((p) => decide(this.sim, p, this.tick, this.stress));
    const t1 = now();
    const events = this.sim.stepAll(FIXED_DT, inputs);
    for (const e of events) this.pending.push(e);
    const t2 = now();
    const cost: TickCost = { bot: t1 - t0, sim: t2 - t1, snapshot: 0, wroteFrames: false };
    if (snapshots && this.tick % SNAPSHOT_EVERY_TICKS === 0) {
      // Room.broadcastSnapshot, with every member connected, ack 0 and idle 0.
      const { ev, ...world } = this.enc.encodeWorld(this.sim, (n) => (n * 7) % 8, this.pending);
      this.pending = [];
      const shared = JSON.stringify(world).slice(1, -1);
      const eventsJson = JSON.stringify(ev);
      this.frames.length = 0;
      for (const p of this.sim.players) {
        const body = `{"t":"snap","tick":${this.tick},"round":${this.round},"ack":0,"idle":0,"me":${JSON.stringify(p)},${shared}`;
        const frame = `${body},"ev":${eventsJson}}`;
        this.frames.push(frame);
        this.snapshotBytes += frame.length;
      }
      this.snapshots++;
      cost.snapshot = now() - t2;
      cost.wroteFrames = true;
    }
    this.tick++;
    return cost;
  }

  digest(): string {
    return `${this.round}:${this.tick}:${digest(this.sim, this.rng, true).hex()}`;
  }
}
