//! Benchmark tooling: a co-op room as `Room` runs one (`src/net/server/room.ts`, phase `playing`), with bots for players: step the
//! simulation every tick, and every SNAPSHOT_EVERY_TICKS ticks encode the world once and write one frame per member. When a round
//! ends the next starts at once (no countdown/results phases: they only idle the CPU). research/rust-sim/harness/room.ts is the
//! TypeScript twin; the two must end every run with the same digests.
use crate::bot;
use crate::digest;
use crate::game::*;
use crate::snapshot::{member_frame, SnapshotEncoder, WorldJson};

pub const SNAPSHOT_EVERY_TICKS: u64 = 2;

pub struct BenchRoom {
    pub seed: u32,
    pub ships: u32,
    pub stress: bool,
    pub round: u32,
    pub tick: u64,
    pub sim: GameSim,
    enc: SnapshotEncoder,
    pending: Vec<SimEvent>,
    inputs: Vec<Slot>,
    world: WorldJson,
    /// One frame per member, rewritten at each snapshot.
    pub frames: Vec<String>,
    pub snapshots: u64,
    pub snapshot_bytes: u64,
    pub rounds_finished: u32,
}

/// Nanosecond split of one room tick.
#[derive(Default, Clone, Copy)]
pub struct TickCost {
    pub bot: u64,
    pub sim: u64,
    pub snapshot: u64,
    pub wrote_frames: bool,
}

fn new_sim(seed: u32, round: u32, ships: u32, presentation: bool) -> GameSim {
    let mut o = SimOptions::online_coop(seed.wrapping_add(round));
    o.presentation = presentation;
    let mut sim = GameSim::new(&o);
    for n in 1..=ships {
        sim.add_player(n).expect("add player");
    }
    sim
}

impl BenchRoom {
    pub fn new(seed: u32, ships: u32, stress: bool) -> BenchRoom {
        BenchRoom {
            seed,
            ships,
            stress,
            round: 1,
            tick: 0,
            sim: new_sim(seed, 1, ships, true),
            enc: SnapshotEncoder::new(),
            pending: Vec::new(),
            inputs: Vec::new(),
            world: WorldJson { shared: String::new(), events: String::new() },
            frames: (0..ships).map(|_| String::new()).collect(),
            snapshots: 0,
            snapshot_bytes: 0,
            rounds_finished: 0,
        }
    }

    /// One tick. `now` reads a nanosecond clock (the caller's choice: Instant natively, performance.now in WASM).
    pub fn step(&mut self, snapshots: bool, now: &dyn Fn() -> u64) -> TickCost {
        if self.sim.game_over {
            self.round += 1;
            self.rounds_finished += 1;
            self.sim = new_sim(self.seed, self.round, self.ships, true);
            self.enc = SnapshotEncoder::new();
            self.pending.clear();
        }
        let t0 = now();
        self.inputs.clear();
        for p in &self.sim.players {
            self.inputs.push(Slot::Cmd(bot::decide(&self.sim, p, self.tick, self.stress)));
        }
        let t1 = now();
        let events = self.sim.step_all(crate::consts::FIXED_DT, &self.inputs, None);
        self.pending.extend_from_slice(events);
        let t2 = now();
        let mut cost = TickCost { bot: t1 - t0, sim: t2 - t1, ..Default::default() };
        if snapshots && self.tick % SNAPSHOT_EVERY_TICKS == 0 {
            let pending = std::mem::take(&mut self.pending);
            self.enc.encode_world(&mut self.sim, &|n| (n * 7) % 8, &pending, &mut self.world);
            self.pending = pending;
            self.pending.clear();
            for (i, p) in self.sim.players.iter().enumerate() {
                member_frame(&mut self.frames[i], self.tick, self.round, 0, 0, Some(p), &self.world);
                self.snapshot_bytes += self.frames[i].len() as u64;
            }
            self.snapshots += 1;
            cost.snapshot = now() - t2;
            cost.wrote_frames = true;
        }
        self.tick += 1;
        cost
    }

    pub fn digest(&self) -> String {
        format!("{}:{}:{}", self.round, self.tick, digest::digest(&self.sim, true).hex())
    }
}
