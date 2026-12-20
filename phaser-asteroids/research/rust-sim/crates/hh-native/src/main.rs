//! Native driver for the Rust simulation: verification and room benchmarks, printing one JSON object to stdout.
//!
//!   hh-native verify <replay.json> [--max-ticks N] [--time-limit N] [--no-require-game-over] [--reps N] [--no-presentation]
//!   hh-native rooms [--rooms R] [--threads T] [--ticks N] [--ships S] [--seed X] [--stress] [--no-snapshots] [--no-deflate]
//!   hh-native digest-rooms ...same as rooms, prints only the final digest of each room (equivalence with the TypeScript twin)
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Instant;

use flate2::{Compress, Compression, FlushCompress};
use hh_sim::replay::{self, VerifyOptions};
use hh_sim::room::BenchRoom;

// --- memory accounting ------------------------------------------------------------------------------------------------------

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static ALLOCS: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, l: Layout) -> *mut u8 {
        let p = System.alloc(l);
        if !p.is_null() {
            let now = LIVE.fetch_add(l.size(), Ordering::Relaxed) + l.size();
            PEAK.fetch_max(now, Ordering::Relaxed);
            ALLOCS.fetch_add(1, Ordering::Relaxed);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, l: Layout) {
        LIVE.fetch_sub(l.size(), Ordering::Relaxed);
        System.dealloc(p, l)
    }
    unsafe fn realloc(&self, p: *mut u8, l: Layout, n: usize) -> *mut u8 {
        let q = System.realloc(p, l, n);
        if !q.is_null() {
            if n > l.size() {
                let now = LIVE.fetch_add(n - l.size(), Ordering::Relaxed) + (n - l.size());
                PEAK.fetch_max(now, Ordering::Relaxed);
            } else {
                LIVE.fetch_sub(l.size() - n, Ordering::Relaxed);
            }
            ALLOCS.fetch_add(1, Ordering::Relaxed);
        }
        q
    }
}

/// Off with `--no-default-features`, to measure what the accounting itself costs.
#[cfg(feature = "count-alloc")]
#[global_allocator]
static GLOBAL: Counting = Counting;

#[cfg(windows)]
mod os {
    #[repr(C)]
    #[derive(Default)]
    struct Pmc {
        cb: u32,
        page_faults: u32,
        peak_working_set: usize,
        working_set: usize,
        quota: [usize; 4],
        pagefile: usize,
        peak_pagefile: usize,
    }
    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    struct FileTime {
        lo: u32,
        hi: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(h: isize, p: *mut Pmc, cb: u32) -> i32;
        fn GetProcessTimes(h: isize, c: *mut FileTime, e: *mut FileTime, k: *mut FileTime, u: *mut FileTime) -> i32;
    }
    /// (peak working set, current working set) in bytes.
    pub fn rss() -> (u64, u64) {
        let mut p = Pmc { cb: std::mem::size_of::<Pmc>() as u32, ..Default::default() };
        unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut p, p.cb) };
        (p.peak_working_set as u64, p.working_set as u64)
    }
    /// Process CPU time (user + kernel), ms.
    pub fn cpu_ms() -> f64 {
        let (mut c, mut e, mut k, mut u) = (FileTime::default(), FileTime::default(), FileTime::default(), FileTime::default());
        unsafe { GetProcessTimes(GetCurrentProcess(), &mut c, &mut e, &mut k, &mut u) };
        let t = |f: FileTime| ((f.hi as u64) << 32 | f.lo as u64) as f64 / 10_000.0;
        t(k) + t(u)
    }
}
#[cfg(not(windows))]
mod os {
    pub fn rss() -> (u64, u64) {
        let s = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
        let kb = |key: &str| s.lines().find(|l| l.starts_with(key)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) * 1024;
        (kb("VmHWM:"), kb("VmRSS:"))
    }
    pub fn cpu_ms() -> f64 {
        let s = std::fs::read_to_string("/proc/self/stat").unwrap_or_default();
        let f: Vec<&str> = s.rsplit(')').next().unwrap_or("").split_whitespace().collect();
        let tick = 100.0; // USER_HZ
        (f.get(11).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0) + f.get(12).and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0)) * 1000.0 / tick
    }
}

// --- helpers ----------------------------------------------------------------------------------------------------------------

struct Args(Vec<String>);
impl Args {
    fn flag(&self, name: &str) -> bool {
        self.0.iter().any(|a| a == name)
    }
    #[cfg_attr(not(feature = "trig-variants"), allow(dead_code))]
    fn opt(&self, name: &str) -> Option<&str> {
        self.0.iter().position(|a| a == name).and_then(|i| self.0.get(i + 1)).map(String::as_str)
    }
    fn num(&self, name: &str, default: f64) -> f64 {
        self.0.iter().position(|a| a == name).and_then(|i| self.0.get(i + 1)).and_then(|v| v.parse().ok()).unwrap_or(default)
    }
}

/// Percentiles of a sample (sorted in place), JSON.
fn dist(v: &mut [f64]) -> String {
    if v.is_empty() {
        return "null".into();
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let q = |p: f64| v[((v.len() as f64 - 1.0) * p).round() as usize];
    let mean = v.iter().sum::<f64>() / v.len() as f64;
    let sd = (v.iter().map(|x| (x - mean) * (x - mean)).sum::<f64>() / v.len() as f64).sqrt();
    format!(
        "{{\"n\":{},\"min\":{:.6},\"p50\":{:.6},\"p95\":{:.6},\"p99\":{:.6},\"p999\":{:.6},\"max\":{:.6},\"mean\":{:.6},\"sd\":{:.6}}}",
        v.len(),
        v[0],
        q(0.5),
        q(0.95),
        q(0.99),
        q(0.999),
        v[v.len() - 1],
        mean,
        sd
    )
}

fn ms_since(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

// --- verify -----------------------------------------------------------------------------------------------------------------

fn verify(a: &Args, file: &str) {
    let t_start = Instant::now();
    let text = std::fs::read_to_string(file).expect("read replay");
    let o = VerifyOptions {
        max_ticks: Some(a.num("--max-ticks", 0.0)).filter(|v| *v > 0.0),
        require_game_over: !a.flag("--no-require-game-over"),
        time_limit_ticks: Some(a.num("--time-limit", -1.0)).filter(|v| *v >= 0.0),
    };
    let presentation = !a.flag("--no-presentation");
    let reps = a.num("--reps", 20.0) as usize;
    let t = Instant::now();
    let verdict = replay::verify_text(&text, &o, presentation).to_json();
    let cold = ms_since(t);
    let cold_since_start = ms_since(t_start);
    let mut warm = Vec::with_capacity(reps);
    let mut parse = Vec::with_capacity(reps);
    let cpu0 = os::cpu_ms();
    for _ in 0..reps {
        let t = Instant::now();
        let v = replay::verify_text(&text, &o, presentation).to_json();
        warm.push(ms_since(t));
        assert_eq!(v, verdict, "verification is not repeatable");
        let t = Instant::now();
        let parsed = hh_sim::json::parse(&text).is_ok();
        parse.push(ms_since(t));
        assert!(parsed || verdict.contains("Malformed JSON"));
    }
    let cpu = if reps == 0 { "null".to_string() } else { format!("{:.6}", (os::cpu_ms() - cpu0) / reps as f64) };
    let (peak, _) = os::rss();
    println!(
        "{{\"impl\":\"rust-native\",\"file\":{:?},\"bytes\":{},\"verdict\":{},\"coldMs\":{:.6},\"coldSinceStartMs\":{:.6},\"warmMs\":{},\"parseMs\":{},\"cpuMsPerVerify\":{},\"peakHeapBytes\":{},\"allocs\":{},\"peakWorkingSetBytes\":{}}}",
        file,
        text.len(),
        verdict,
        cold,
        cold_since_start,
        dist(&mut warm),
        dist(&mut parse),
        cpu,
        PEAK.load(Ordering::Relaxed),
        ALLOCS.load(Ordering::Relaxed),
        peak
    );
}

// --- rooms ------------------------------------------------------------------------------------------------------------------

/// permessage-deflate as `ws` does it with multiplayer/deflate.ts settings: per connection, context takeover, level 3, sync flush,
/// trailing 00 00 ff ff stripped, frames under the threshold sent as they are. (miniz_oxide always uses a 32 KiB window; Node is
/// told 13 bits: see the report.)
struct Deflater {
    c: Compress,
    out: Vec<u8>,
}
impl Deflater {
    fn new() -> Deflater {
        Deflater { c: Compress::new(Compression::new(3), false), out: Vec::with_capacity(4096) }
    }
    fn frame(&mut self, data: &[u8]) -> usize {
        if data.len() < 256 {
            return data.len();
        }
        self.out.clear();
        let mut input = data;
        loop {
            if self.out.capacity() - self.out.len() < 64 {
                self.out.reserve(4096);
            }
            let before = self.c.total_in();
            self.c.compress_vec(input, &mut self.out, FlushCompress::Sync).expect("deflate");
            let used = (self.c.total_in() - before) as usize;
            input = &input[used..];
            if input.is_empty() && self.out.capacity() - self.out.len() >= 64 {
                break;
            }
        }
        self.out.len().saturating_sub(4)
    }
}

struct ThreadResult {
    room_ticks: Vec<f64>,
    sim: Vec<f64>,
    snap: Vec<f64>,
    deflate: Vec<f64>,
    server_ticks: Vec<f64>,
    digests: Vec<(usize, String)>,
    raw_bytes: u64,
    wire_bytes: u64,
    rounds: u32,
}

fn rooms(a: &Args, digest_only: bool) {
    let n_rooms = a.num("--rooms", 1.0) as usize;
    let threads = (a.num("--threads", 1.0) as usize).max(1).min(n_rooms.max(1));
    let ticks = a.num("--ticks", 3600.0) as u64;
    let ships = a.num("--ships", 4.0) as u32;
    let seed = a.num("--seed", 1.0) as u32;
    let stress = a.flag("--stress");
    let snaps = !a.flag("--no-snapshots");
    let deflate = snaps && !a.flag("--no-deflate");
    let wall = Instant::now();
    let cpu0 = os::cpu_ms();
    let results: Vec<ThreadResult> = std::thread::scope(|s| {
        let handles: Vec<_> = (0..threads)
            .map(|t| {
                s.spawn(move || {
                    let ids: Vec<usize> = (t..n_rooms).step_by(threads).collect();
                    let mut rooms: Vec<BenchRoom> = ids.iter().map(|&i| BenchRoom::new(seed.wrapping_add(i as u32 * 1000), ships, stress)).collect();
                    let mut deflaters: Vec<Vec<Deflater>> = rooms.iter().map(|r| (0..r.ships).map(|_| Deflater::new()).collect()).collect();
                    let epoch = Instant::now();
                    let now = move || epoch.elapsed().as_nanos() as u64;
                    let cap = if digest_only { 0 } else { (ticks as usize) * rooms.len() };
                    let mut r = ThreadResult {
                        room_ticks: Vec::with_capacity(cap),
                        sim: Vec::with_capacity(cap),
                        snap: Vec::with_capacity(cap / 2),
                        deflate: Vec::with_capacity(cap / 2),
                        server_ticks: Vec::with_capacity(ticks as usize),
                        digests: Vec::new(),
                        raw_bytes: 0,
                        wire_bytes: 0,
                        rounds: 0,
                    };
                    for _ in 0..ticks {
                        let st = now();
                        for (k, room) in rooms.iter_mut().enumerate() {
                            let c = room.step(snaps, &now);
                            let mut d = 0;
                            if c.wrote_frames && deflate {
                                let t0 = now();
                                for (i, f) in room.frames.iter().enumerate() {
                                    r.raw_bytes += f.len() as u64;
                                    r.wire_bytes += deflaters[k][i].frame(f.as_bytes()) as u64;
                                }
                                d = now() - t0;
                                r.deflate.push(d as f64 / 1e6);
                            }
                            if !digest_only {
                                r.room_ticks.push((c.sim + c.snapshot + d) as f64 / 1e6);
                                r.sim.push(c.sim as f64 / 1e6);
                                if c.wrote_frames {
                                    r.snap.push(c.snapshot as f64 / 1e6);
                                }
                            }
                        }
                        r.server_ticks.push((now() - st) as f64 / 1e6);
                    }
                    for (k, room) in rooms.iter().enumerate() {
                        r.digests.push((ids[k], room.digest()));
                        r.rounds += room.rounds_finished;
                    }
                    r
                })
            })
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    let wall_ms = ms_since(wall);
    let cpu_ms = os::cpu_ms() - cpu0;
    let mut digests: Vec<(usize, String)> = results.iter().flat_map(|r| r.digests.clone()).collect();
    digests.sort();
    if digest_only {
        println!("{}", digests.iter().map(|(i, d)| format!("{i} {d}")).collect::<Vec<_>>().join("\n"));
        return;
    }
    let all = |f: &dyn Fn(&ThreadResult) -> &Vec<f64>| -> Vec<f64> { results.iter().flat_map(|r| f(r).iter().copied()).collect() };
    let mut room_ticks = all(&|r| &r.room_ticks);
    let mut sim = all(&|r| &r.sim);
    let mut snap = all(&|r| &r.snap);
    let mut defl = all(&|r| &r.deflate);
    let mut server = all(&|r| &r.server_ticks);
    let misses = server.iter().filter(|&&t| t > 1000.0 / 60.0).count();
    let raw: u64 = results.iter().map(|r| r.raw_bytes).sum();
    let wire: u64 = results.iter().map(|r| r.wire_bytes).sum();
    let rounds: u32 = results.iter().map(|r| r.rounds).sum();
    let (peak, ws) = os::rss();
    println!(
        "{{\"impl\":\"rust-native\",\"rooms\":{n_rooms},\"threads\":{threads},\"ticks\":{ticks},\"ships\":{ships},\"stress\":{stress},\"snapshots\":{snaps},\"deflate\":{deflate},\"wallMs\":{wall_ms:.3},\"cpuMs\":{cpu_ms:.3},\"roomTicksPerSec\":{:.1},\"roomTickMs\":{},\"simMs\":{},\"snapshotMs\":{},\"deflateMs\":{},\"threadTickMs\":{},\"threadTicksOver16ms\":{misses},\"rawBytes\":{raw},\"wireBytes\":{wire},\"roundsFinished\":{rounds},\"peakHeapBytes\":{},\"peakWorkingSetBytes\":{peak},\"workingSetBytes\":{ws},\"digest0\":{:?}}}",
        (n_rooms as f64 * ticks as f64) / (wall_ms / 1000.0),
        dist(&mut room_ticks),
        dist(&mut sim),
        dist(&mut snap),
        dist(&mut defl),
        dist(&mut server),
        PEAK.load(Ordering::Relaxed),
        digests.first().map(|d| d.1.clone()).unwrap_or_default()
    );
}

/// Plays the harness bot (one ship, ranked rules, inputs rounded as a replay records them) over many seeds and prints the longest
/// games: candidates for the longest valid ranked replays. The TypeScript corpus generator then records the chosen seeds.
fn scan(a: &Args) {
    let count = a.num("--count", 1000.0) as u32;
    let limit = a.num("--limit", 72000.0) as u64;
    let threads = a.num("--threads", 16.0) as u32;
    let stress = a.flag("--stress");
    let jitter = a.flag("--jitter");
    let mut found: Vec<(u64, u32, i64)> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..threads)
            .map(|t| {
                s.spawn(move || {
                    let mut out = Vec::new();
                    let mut seed = t + 1;
                    while seed <= count {
                        let mut sim = hh_sim::GameSim::new(&hh_sim::SimOptions::ranked(seed));
                        let mut tick = 0u64;
                        while tick < limit && !sim.game_over {
                            let p = &sim.players[0];
                            let mut i = hh_sim::bot::decide(&sim, p, tick, stress);
                            if let Some(st) = i.steer.as_mut() {
                                if jitter {
                                    st.heading = (st.heading + if tick % 2 == 1 { 0.01 } else { 0.02 }) % 360.0;
                                }
                                st.heading = hh_sim::jsmath::round(st.heading * 100.0) / 100.0;
                            }
                            sim.step_all(hh_sim::consts::FIXED_DT, &[hh_sim::Slot::Cmd(i)], None);
                            tick += 1;
                        }
                        out.push((tick, seed, sim.total_score()));
                        seed += threads;
                    }
                    out
                })
            })
            .collect();
        hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    if a.flag("--dump") {
        found.sort_by_key(|f| f.1);
        for (t, s, score) in &found {
            println!("{s} {t} {score}");
        }
        return;
    }
    found.sort_by(|a, b| b.cmp(a));
    let top: Vec<String> = found.iter().take(10).map(|(t, s, _)| format!("{{\"seed\":{s},\"ticks\":{t}}}")).collect();
    let mean = found.iter().map(|f| f.0 as f64).sum::<f64>() / found.len().max(1) as f64;
    println!("{{\"games\":{},\"meanTicks\":{mean:.0},\"top\":[{}]}}", found.len(), top.join(","));
}

/// The cross-engine experiment (research build: `--features trig-variants`). For each seed: record a bot game under the reference
/// math (inputs rounded as a replay records them), then replay those fixed inputs under each variant math, as a server would verify a
/// replay recorded on another engine. Prints per variant how many replays would verify to a different result.
#[cfg(feature = "trig-variants")]
fn flip(a: &Args) {
    use hh_sim::jsmath::variant;
    let count = a.num("--count", 2000.0) as u32;
    let threads = a.num("--threads", 16.0) as u32;
    // Seeds up to --trace also keep a per-tick digest of the observable state, to find the first tick each variant departs from it.
    let trace = a.num("--trace", 300.0) as u32;
    if let Some(seed) = a.opt("--explain") {
        return flip_explain(seed.parse().expect("--explain <seed>"), a.num("--mode", 2.0) as u8);
    }
    type Res = (u64, i64, i64, bool, i64); // ticks, score, game-over tick (-1: none), final state differs, first differing tick
    let rows: Vec<(u32, u64, i64, [Res; 2])> = std::thread::scope(|s| {
        let hs: Vec<_> = (0..threads)
            .map(|t| {
                s.spawn(move || {
                    let mut out = Vec::new();
                    let mut seed = t + 1;
                    while seed <= count {
                        variant::set(0, seed);
                        let traced = seed <= trace;
                        let mut sim = hh_sim::GameSim::new(&hh_sim::SimOptions::ranked(seed));
                        let mut inputs = Vec::new();
                        let mut ref_trace = Vec::new();
                        while !sim.game_over && inputs.len() < 72000 {
                            let mut i = hh_sim::bot::decide(&sim, &sim.players[0], inputs.len() as u64, false);
                            if let Some(st) = i.steer.as_mut() {
                                st.heading = hh_sim::jsmath::round(st.heading * 100.0) / 100.0;
                            }
                            sim.step_all(hh_sim::consts::FIXED_DT, &[hh_sim::Slot::Cmd(i)], None);
                            inputs.push(i);
                            if traced {
                                ref_trace.push(hh_sim::digest::digest(&sim, false));
                            }
                        }
                        let (ref_ticks, ref_score) = (inputs.len() as u64, sim.total_score());
                        let ref_final = hh_sim::digest::digest(&sim, false);
                        let mut res = [(0u64, 0i64, -1i64, false, -1i64); 2];
                        for (k, mode) in [1u8, 2u8].iter().enumerate() {
                            variant::set(*mode, seed);
                            let mut v = hh_sim::GameSim::new(&hh_sim::SimOptions::ranked(seed));
                            let mut over_at = -1i64;
                            let mut first_diff = -1i64;
                            for (t, i) in inputs.iter().enumerate() {
                                v.step_all(hh_sim::consts::FIXED_DT, &[hh_sim::Slot::Cmd(*i)], None);
                                if traced && first_diff < 0 && hh_sim::digest::digest(&v, false) != ref_trace[t] {
                                    first_diff = t as i64;
                                }
                                if v.game_over && over_at < 0 {
                                    over_at = t as i64;
                                    break;
                                }
                            }
                            let differs = hh_sim::digest::digest(&v, false) != ref_final;
                            res[k] = ((over_at + 1) as u64, v.total_score(), over_at, differs, first_diff);
                        }
                        out.push((seed, ref_ticks, ref_score, res));
                        seed += threads;
                    }
                    out
                })
            })
            .collect();
        hs.into_iter().flat_map(|h| h.join().unwrap()).collect()
    });
    let names = ["glibc sin/cos", "1-ulp noise in 3.5% of sin/cos/atan2"];
    let mut parts = Vec::new();
    for k in 0..2 {
        let flips: Vec<_> = rows.iter().filter(|r| r.3[k].0 != r.1 || r.3[k].1 != r.2).collect();
        let early = flips.iter().filter(|r| r.3[k].2 >= 0 && (r.3[k].2 as u64) + 1 < r.1).count();
        let survived = flips.iter().filter(|r| r.3[k].2 < 0).count();
        let ex = flips.first().map(|r| format!("{{\"seed\":{},\"refTicks\":{},\"refScore\":{},\"ticks\":{},\"score\":{}}}", r.0, r.1, r.2, r.3[k].0, r.3[k].1)).unwrap_or("null".into());
        let state_differs = rows.iter().filter(|r| r.3[k].3).count();
        let traced: Vec<_> = rows.iter().filter(|r| r.0 <= trace).collect();
        let mut firsts: Vec<i64> = traced.iter().filter(|r| r.3[k].4 >= 0).map(|r| r.3[k].4).collect();
        firsts.sort();
        let q = |p: f64| firsts.get(((firsts.len() as f64 - 1.0) * p).round() as usize).copied().unwrap_or(-1);
        parts.push(format!(
            "{{\"variant\":{:?},\"replays\":{},\"verdictChanged\":{},\"diedEarlier\":{},\"survivedToEnd\":{},\"finalStateDiffers\":{state_differs},\
             \"traced\":{},\"tracedDiverged\":{},\"firstDivergentTick\":{{\"min\":{},\"p50\":{},\"max\":{}}},\"example\":{ex}}}",
            names[k],
            rows.len(),
            flips.len(),
            early,
            survived,
            traced.len(),
            firsts.len(),
            q(0.0),
            q(0.5),
            q(1.0)
        ));
    }
    let mean = rows.iter().map(|r| r.1 as f64).sum::<f64>() / rows.len() as f64;
    println!("{{\"meanTicks\":{mean:.0},\"variants\":[{}]}}", parts.join(","));
}

/// One seed of the cross-engine experiment in detail: the fields that differ at the first divergent tick and at the end.
#[cfg(feature = "trig-variants")]
fn flip_explain(seed: u32, mode: u8) {
    use hh_sim::jsmath::variant;
    use std::collections::BTreeMap;
    let run = |m: u8, inputs: Option<&[hh_sim::PlayerInput]>, stop: Option<usize>| {
        variant::set(m, seed);
        let mut sim = hh_sim::GameSim::new(&hh_sim::SimOptions::ranked(seed));
        let mut rec = Vec::new();
        let mut digests = Vec::new();
        loop {
            let t = digests.len();
            if stop == Some(t) || sim.game_over || t >= 72000 || inputs.is_some_and(|i| t >= i.len()) {
                break;
            }
            let i = match inputs {
                Some(i) => i[t],
                None => {
                    let mut i = hh_sim::bot::decide(&sim, &sim.players[0], t as u64, false);
                    if let Some(st) = i.steer.as_mut() {
                        st.heading = hh_sim::jsmath::round(st.heading * 100.0) / 100.0;
                    }
                    i
                }
            };
            sim.step_all(hh_sim::consts::FIXED_DT, &[hh_sim::Slot::Cmd(i)], None);
            rec.push(i);
            digests.push(hh_sim::digest::digest(&sim, false));
        }
        (sim, rec, digests)
    };
    let (ref_end, inputs, ref_d) = run(0, None, None);
    let (var_end, _, var_d) = run(mode, Some(&inputs), None);
    let first = ref_d.iter().zip(&var_d).position(|(a, b)| a != b);
    let diff = |a: &hh_sim::GameSim, b: &hh_sim::GameSim| {
        let (da, db) = (hh_sim::digest::dump(a, false), hh_sim::digest::dump(b, false));
        let set: std::collections::HashSet<&String> = da.iter().collect();
        let mut by_field: BTreeMap<String, usize> = BTreeMap::new();
        let mut lines = Vec::new();
        for l in db.iter().filter(|l| !set.contains(l)) {
            let name = l.split('=').next().unwrap_or("");
            let field: String = name.chars().map(|c| if c.is_ascii_digit() { '#' } else { c }).collect();
            *by_field.entry(field).or_default() += 1;
            if lines.len() < 8 {
                lines.push(format!("{l:?}"));
            }
        }
        let fields: Vec<String> = by_field.iter().map(|(k, v)| format!("{k:?}:{v}")).collect();
        format!("{{\"lines\":{},\"variantOnly\":[{}],\"fields\":{{{}}}}}", db.len(), lines.join(","), fields.join(","))
    };
    let at_first = first.map(|t| {
        let (a, _, _) = run(0, Some(&inputs), Some(t + 1));
        let (b, _, _) = run(mode, Some(&inputs), Some(t + 1));
        diff(&a, &b)
    });
    println!(
        "{{\"seed\":{seed},\"mode\":{mode},\"refTicks\":{},\"refScore\":{},\"ticks\":{},\"score\":{},\"firstDivergentTick\":{},\"atFirst\":{},\"atEnd\":{}}}",
        ref_d.len(),
        ref_end.total_score(),
        var_d.len(),
        var_end.total_score(),
        first.map(|t| t as i64).unwrap_or(-1),
        at_first.unwrap_or("null".into()),
        diff(&ref_end, &var_end)
    );
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let a = Args(argv.clone());
    match argv.first().map(String::as_str) {
        Some("verify") => verify(&a, argv.get(1).expect("verify <replay.json>")),
        Some("rooms") => rooms(&a, false),
        Some("digest-rooms") => rooms(&a, true),
        Some("scan") => scan(&a),
        #[cfg(feature = "trig-variants")]
        Some("flip") => flip(&a),
        _ => {
            eprintln!("usage: hh-native verify <replay.json> [...] | rooms [...] | digest-rooms [...]");
            std::process::exit(2);
        }
    }
}
