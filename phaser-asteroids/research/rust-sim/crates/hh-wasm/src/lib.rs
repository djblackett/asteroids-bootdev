//! WebAssembly face of hh-sim: a plain C ABI (no wasm-bindgen), so the module loads in Node, browsers and workerd alike with
//! `WebAssembly.instantiate` and nothing else. Strings and arrays cross through linear memory: the host writes into a buffer from
//! `hh_alloc`, results come back through `hh_out_ptr` / `hh_out_len` (valid until the next call that writes output).
use hh_sim::digest;
use hh_sim::json;
use hh_sim::replay::{self, VerifyOptions};
use hh_sim::snapshot;
use hh_sim::*;

static mut OUT: Vec<u8> = Vec::new();

fn set_out(bytes: Vec<u8>) {
    // Single-threaded wasm: no other reference to OUT exists while this runs.
    unsafe { *std::ptr::addr_of_mut!(OUT) = bytes };
}

#[no_mangle]
pub extern "C" fn hh_out_ptr() -> *const u8 {
    unsafe { (*std::ptr::addr_of!(OUT)).as_ptr() }
}
#[no_mangle]
pub extern "C" fn hh_out_len() -> usize {
    unsafe { (*std::ptr::addr_of!(OUT)).len() }
}

#[no_mangle]
pub extern "C" fn hh_alloc(len: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(len.max(1));
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}
#[no_mangle]
pub unsafe extern "C" fn hh_free(ptr: *mut u8, len: usize) {
    drop(Vec::from_raw_parts(ptr, 0, len.max(1)));
}

/// A new simulation. `mode`: 0 ranked one-player, 1 online co-op room, 2 local two-player (`flags` bit 2 shared lives, bit 3
/// friendly fire). `flags` bit 0: presentation off, bit 1: UFO schedule off.
#[no_mangle]
pub extern "C" fn sim_new(seed: u32, mode: u32, flags: u32) -> *mut GameSim {
    let mut o = match mode {
        1 => SimOptions::online_coop(seed),
        _ => SimOptions::ranked(seed),
    };
    if mode == 2 {
        o.config = GameConfig { player_count: 2, shared_lives: flags & 4 != 0, friendly_fire: flags & 8 != 0, speed: [1.0, 1.0] };
    }
    o.presentation = flags & 1 == 0;
    o.ufos = flags & 2 == 0;
    Box::into_raw(Box::new(GameSim::new(&o)))
}

#[no_mangle]
pub unsafe extern "C" fn sim_free(sim: *mut GameSim) {
    drop(Box::from_raw(sim));
}

#[no_mangle]
pub unsafe extern "C" fn sim_add_player(sim: *mut GameSim, number: u32) -> i32 {
    match (*sim).add_player(number) {
        Ok(()) => 0,
        Err(_) => -1,
    }
}

#[no_mangle]
pub unsafe extern "C" fn sim_remove_player(sim: *mut GameSim, number: u32) -> u32 {
    (*sim).remove_player(number).len() as u32
}

/// Six f64 per slot: kind (0 missing, 1 null, 2 command), rotate, move, buttons (1 shoot, 2 laser, 4 boost), steer (0 none,
/// 1 point, 2 assist), heading.
unsafe fn read_slots(ptr: *const f64, n: u32) -> Vec<Slot> {
    let s = std::slice::from_raw_parts(ptr, n as usize * 6);
    s.chunks_exact(6)
        .map(|c| match c[0] as u32 {
            0 => Slot::Missing,
            1 => Slot::Null,
            _ => {
                let b = c[3] as u32;
                Slot::Cmd(PlayerInput {
                    rotate: c[1],
                    mv: c[2],
                    shoot: b & 1 != 0,
                    laser: b & 2 != 0,
                    boost: b & 4 != 0,
                    steer: match c[4] as u32 {
                        0 => None,
                        k => Some(Steer { heading: c[5], assist: k == 2 }),
                    },
                })
            }
        })
        .collect()
}

/// `stepAll`. `earlier` may be null. Returns the number of events.
#[no_mangle]
pub unsafe extern "C" fn sim_step(sim: *mut GameSim, dt: f64, inputs: *const f64, n: u32, earlier: *const f64, en: u32) -> u32 {
    let inputs = read_slots(inputs, n);
    let earlier = if earlier.is_null() { None } else { Some(read_slots(earlier, en)) };
    (*sim).step_all(dt, &inputs, earlier.as_deref()).len() as u32
}

/// Gameplay (full = 0) or full (1) state digest, as h1 << 32 | h2.
#[no_mangle]
pub unsafe extern "C" fn sim_digest(sim: *const GameSim, full: u32) -> u64 {
    let d = digest::digest(&*sim, full != 0);
    ((d.h1 as u64) << 32) | d.h2 as u64
}

/// The state walk as text lines (to hh_out).
#[no_mangle]
pub unsafe extern "C" fn sim_dump(sim: *const GameSim, full: u32) -> usize {
    let s = digest::dump(&*sim, full != 0).join("\n");
    let n = s.len();
    set_out(s.into_bytes());
    n
}

/// Small queries for harnesses: 0 total score, 1 game over, 2 ships, 3 asteroids, 4 rng state, 5 shots, 6 ufos, 7 particles active.
#[no_mangle]
pub unsafe extern "C" fn sim_query(sim: *const GameSim, what: u32) -> f64 {
    let s = &*sim;
    match what {
        0 => s.total_score() as f64,
        1 => s.game_over as u32 as f64,
        2 => s.players.len() as f64,
        3 => s.asteroids.len() as f64,
        4 => s.rng.state as f64,
        5 => s.shots.len() as f64,
        6 => s.ufos.len() as f64,
        7 => s.particles.iter().filter(|p| p.active).count() as f64,
        _ => f64::NAN,
    }
}

/// `verifyReplay(JSON.parse(text), options)`, result JSON to hh_out. `time_limit` < 0: none. `max_ticks` <= 0: none.
#[no_mangle]
pub unsafe extern "C" fn verify_replay(ptr: *const u8, len: usize, max_ticks: f64, require_game_over: u32, time_limit: f64, presentation: u32) -> usize {
    let text = std::str::from_utf8_unchecked(std::slice::from_raw_parts(ptr, len));
    let o = VerifyOptions {
        max_ticks: if max_ticks > 0.0 { Some(max_ticks) } else { None },
        require_game_over: require_game_over != 0,
        time_limit_ticks: if time_limit >= 0.0 { Some(time_limit) } else { None },
    };
    let out = replay::verify_text(text, &o, presentation != 0).to_json();
    let n = out.len();
    set_out(out.into_bytes());
    n
}

/// Parse only (the JSON half of verification), for measuring. Returns 1 if it parsed.
#[no_mangle]
pub unsafe extern "C" fn parse_only(ptr: *const u8, len: usize) -> u32 {
    let text = std::str::from_utf8_unchecked(std::slice::from_raw_parts(ptr, len));
    json::parse(text).is_ok() as u32
}

/// Packs what a renderer needs into f32s (to hh_out): see harness/render-layout.md. Returns the number of f32 values.
#[no_mangle]
pub unsafe extern "C" fn sim_render(sim: *const GameSim) -> usize {
    let s = &*sim;
    let mut v: Vec<f32> = Vec::with_capacity(16 + s.asteroids.len() * 6 + s.particles.len() * 3);
    v.push(s.players.len() as f32);
    v.push(s.asteroids.len() as f32);
    v.push(s.shots.len() as f32);
    v.push(s.ufo_shots.len() as f32);
    v.push(s.ufos.len() as f32);
    v.push(s.powerups.len() as f32);
    v.push(s.lasers.len() as f32);
    let active = s.particles.iter().filter(|p| p.active).count();
    v.push(active as f32);
    v.push(s.total_score() as f32);
    v.push(s.game_over as u32 as f32);
    v.push(s.screen_shake as f32);
    v.push(s.camera.x as f32);
    v.push(s.camera.y as f32);
    v.push(s.time as f32);
    v.push(s.combo_count as f32);
    v.push(0.0);
    for p in &s.players {
        let flags = (p.is_respawning as u32) | (p.shield_active as u32) << 1 | (p.boost.active as u32) << 2 | (p.is_moving as u32) << 3;
        v.extend_from_slice(&[p.position.x as f32, p.position.y as f32, p.rotation as f32, p.lives as f32, p.score as f32, flags as f32]);
    }
    for a in &s.asteroids {
        v.extend_from_slice(&[
            (a.position.x + if a.dying { a.shake_offset.x } else { 0.0 }) as f32,
            (a.position.y + if a.dying { a.shake_offset.y } else { 0.0 }) as f32,
            a.radius as f32,
            a.archetype as u8 as f32,
            a.hit_points as f32,
            a.dying as u32 as f32,
        ]);
    }
    for x in &s.shots {
        v.extend_from_slice(&[x.position.x as f32, x.position.y as f32, x.charged as u32 as f32]);
    }
    for x in &s.ufo_shots {
        v.extend_from_slice(&[x.position.x as f32, x.position.y as f32, 0.0]);
    }
    for u in &s.ufos {
        v.extend_from_slice(&[u.position.x as f32, u.position.y as f32, u.radius as f32, u.blink_state as u32 as f32]);
    }
    for p in &s.powerups {
        v.extend_from_slice(&[p.position.x as f32, p.position.y as f32, p.kind as u8 as f32, p.lifetime as f32]);
    }
    for l in &s.lasers {
        v.extend_from_slice(&[l.start.x as f32, l.start.y as f32, l.end.x as f32, l.end.y as f32, (l.timer / l.lifetime) as f32]);
    }
    for p in s.particles.iter().filter(|p| p.active) {
        v.extend_from_slice(&[p.x as f32, p.y as f32, (1.0 - p.life / p.max_life) as f32]);
    }
    let n = v.len();
    let bytes = std::slice::from_raw_parts(v.as_ptr() as *const u8, n * 4).to_vec();
    set_out(bytes);
    n
}

// --- online snapshots -------------------------------------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn snap_new() -> *mut snapshot::SnapshotEncoder {
    Box::into_raw(Box::new(snapshot::SnapshotEncoder::new()))
}
#[no_mangle]
pub unsafe extern "C" fn snap_free(enc: *mut snapshot::SnapshotEncoder) {
    drop(Box::from_raw(enc));
}

/// Encodes the world after a step (events: the last step's) to hh_out as `shared \0 events \0 me(ship 1) \0 me(ship 2) ...`, one
/// `me` per ship in roster order. Ship colours are `(number * 7) % 8`, as the harness's TypeScript side uses.
#[no_mangle]
pub unsafe extern "C" fn snap_encode(enc: *mut snapshot::SnapshotEncoder, sim: *mut GameSim) -> usize {
    let sim = &mut *sim;
    let events = std::mem::take(&mut sim.events);
    let mut world = snapshot::WorldJson { shared: String::new(), events: String::new() };
    (*enc).encode_world(sim, &|n| (n * 7) % 8, &events, &mut world);
    sim.events = events;
    let mut s = world.shared;
    s.push('\0');
    s.push_str(&world.events);
    for p in &sim.players {
        s.push('\0');
        snapshot::player_json(&mut s, p);
    }
    let n = s.len();
    set_out(s.into_bytes());
    n
}

// --- benchmark rooms ---------------------------------------------------------------------------------------------------------

use hh_sim::room::BenchRoom;

#[no_mangle]
pub extern "C" fn room_new(seed: u32, ships: u32, stress: u32) -> *mut BenchRoom {
    Box::into_raw(Box::new(BenchRoom::new(seed, ships, stress != 0)))
}
#[no_mangle]
pub unsafe extern "C" fn room_free(room: *mut BenchRoom) {
    drop(Box::from_raw(room));
}
/// One tick (timing is the host's). Returns 1 when it wrote snapshot frames.
#[no_mangle]
pub unsafe extern "C" fn room_step(room: *mut BenchRoom, snapshots: u32) -> u32 {
    (*room).step(snapshots != 0, &|| 0).wrote_frames as u32
}
/// The last snapshot's frames to hh_out, `\0`-separated; returns the total length.
#[no_mangle]
pub unsafe extern "C" fn room_frames(room: *const BenchRoom) -> usize {
    let s = (*room).frames.join("\0");
    let n = s.len();
    set_out(s.into_bytes());
    n
}
#[no_mangle]
pub unsafe extern "C" fn room_digest(room: *const BenchRoom) -> usize {
    let s = (*room).digest();
    let n = s.len();
    set_out(s.into_bytes());
    n
}
