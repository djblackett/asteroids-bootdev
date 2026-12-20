//! src/replay/verifier.ts + types.ts: `validateReplayStructure` and `verifyReplay`, returning the same result object (as JSON, with
//! the same key order and messages). Inputs come either as parsed JSON (`verify_json`) or as already-decoded ticks (`verify_inputs`).
use crate::consts::*;
use crate::game::*;
use crate::json::{self, js_number, js_string, Kind, V};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct VerifyOptions {
    pub max_ticks: Option<f64>,
    pub require_game_over: bool,
    pub time_limit_ticks: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Stats {
    pub asteroids_destroyed: u32,
    pub ufos_destroyed: u32,
    pub shots_fired: u32,
    pub lasers_fired: u32,
    pub boosts_used: u32,
    pub powerups_collected: u32,
    pub hits_taken: u32,
    pub final_lives: i32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Verdict {
    pub valid: bool,
    pub score: i64,
    pub total_ticks: f64,
    pub game_over: bool,
    pub reason: Option<GameOverReason>,
    pub end_reason: Option<&'static str>,
    pub stats: Stats,
    pub discrepancy: Option<String>,
    pub error: Option<String>,
}

impl Verdict {
    fn error(message: String) -> Verdict {
        Verdict {
            valid: false,
            score: 0,
            total_ticks: 0.0,
            game_over: false,
            reason: None,
            end_reason: None,
            stats: Stats::default(),
            discrepancy: None,
            error: Some(message),
        }
    }

    /// `JSON.stringify(result)` of the TypeScript VerificationResult.
    pub fn to_json(&self) -> String {
        let mut o = String::with_capacity(400);
        o.push_str("{\"valid\":");
        o.push_str(if self.valid { "true" } else { "false" });
        o.push_str(",\"calculatedScore\":");
        o.push_str(&js_number(self.score as f64));
        o.push_str(",\"totalTicks\":");
        o.push_str(&js_number(self.total_ticks));
        o.push_str(",\"simulatedDuration\":");
        json::json_number(&mut o, self.total_ticks * FIXED_DT);
        o.push_str(",\"phase\":");
        o.push_str(if self.game_over { "\"gameOver\"" } else { "\"playing\"" });
        o.push_str(",\"gameOverReason\":");
        o.push_str(reason_json(self.reason));
        if let Some(e) = self.end_reason {
            o.push_str(",\"endReason\":\"");
            o.push_str(e);
            o.push('"');
        }
        let s = &self.stats;
        o.push_str(&format!(
            ",\"stats\":{{\"asteroidsDestroyed\":{},\"ufosDestroyed\":{},\"shotsFired\":{},\"lasersFired\":{},\"boostsUsed\":{},\"powerupsCollected\":{},\"hitsTaken\":{},\"finalLives\":{}}}",
            s.asteroids_destroyed, s.ufos_destroyed, s.shots_fired, s.lasers_fired, s.boosts_used, s.powerups_collected, s.hits_taken, s.final_lives
        ));
        if let Some(d) = &self.discrepancy {
            o.push_str(",\"discrepancy\":");
            json::json_string(&mut o, d);
        }
        if let Some(e) = &self.error {
            o.push_str(",\"error\":");
            json::json_string(&mut o, e);
        }
        o.push('}');
        o
    }
}

pub fn reason_json(r: Option<GameOverReason>) -> &'static str {
    match r {
        None => "null",
        Some(GameOverReason::AllEliminated) => "\"all_eliminated\"",
        Some(GameOverReason::SharedLivesExhausted) => "\"shared_lives_exhausted\"",
        Some(GameOverReason::LastShipStanding) => "\"last_ship_standing\"",
    }
}
fn reason_str(r: Option<GameOverReason>) -> Option<&'static str> {
    match r {
        None => None,
        Some(GameOverReason::AllEliminated) => Some("all_eliminated"),
        Some(GameOverReason::SharedLivesExhausted) => Some("shared_lives_exhausted"),
        Some(GameOverReason::LastShipStanding) => Some("last_ship_standing"),
    }
}

fn is_integer(v: Option<V>) -> bool {
    matches!(v.and_then(V::num), Some(n) if n.is_finite() && n.trunc() == n)
}
fn num(v: Option<V>) -> Option<f64> {
    v.and_then(V::num)
}
fn is_str(v: Option<V>, any: &[&str]) -> bool {
    matches!(v.and_then(V::str), Some(s) if any.contains(&s))
}

/// A validated replay, decoded for the simulation.
pub struct Replay {
    pub seed: u32,
    pub total_ticks: f64,
    pub changes: Vec<(f64, PlayerInput)>,
}

fn decode_input(v: V) -> PlayerInput {
    let num = |k: &str| v.get(k).and_then(V::num).unwrap_or(0.0);
    let flag = |k: &str| v.get(k).is_some_and(V::truthy);
    let steer = v.get("steer").filter(|s| s.truthy()).map(|s| Steer {
        heading: s.get("heading").and_then(V::num).unwrap_or(f64::NAN),
        assist: is_str(s.get("mode"), &["assist"]),
    });
    PlayerInput { rotate: num("rotate"), mv: num("move"), shoot: flag("shoot"), laser: flag("laser"), boost: flag("boost"), steer }
}

/// `validateReplayStructure`: Ok, or the error message verifyReplay reports.
pub fn validate(r: V) -> Result<Replay, String> {
    if !r.is_obj() { return Err("Replay must be a JSON object".into()) };
    let mut issues: Vec<String> = Vec::new();
    let mut issue = |m: String| issues.push(m);
    match r.get("header") {
        Some(h) if h.is_obj() => {
            if num(h.get("schemaVersion")) != Some(REPLAY_SCHEMA_VERSION) {
                issue(format!("Unsupported schema version: {}; expected 1", js_string(h.get("schemaVersion"))));
            }
            if !is_str(h.get("rulesVersion"), &[GAMEPLAY_RULES_VERSION]) {
                issue(format!("Unsupported rules version: {}; expected {GAMEPLAY_RULES_VERSION}", js_string(h.get("rulesVersion"))));
            }
            let seed = h.get("seed");
            let seed_ok = is_integer(seed) && num(seed).is_some_and(|s| (0.0..=4294967295.0).contains(&s));
            if !seed_ok {
                issue(format!("Seed must be a 32-bit unsigned integer; got {}", js_string(seed)));
            }
            if num(h.get("tickRate")) != Some(FIXED_TICK_RATE) {
                issue(format!("Unsupported tick rate: {}; expected 60", js_string(h.get("tickRate"))));
            }
            if num(h.get("playerCount")) != Some(1.0) {
                issue(format!("Phase 1 only supports single-player replays; got {}", js_string(h.get("playerCount"))));
            }
            match h.get("config") {
                Some(cfg) if cfg.truthy() && cfg.is_object_like() => {
                    if num(cfg.get("playerCount")) != Some(1.0) {
                        issue("Config playerCount must be 1".into());
                    }
                    if !is_str(cfg.get("livesMode"), &["independent", "shared"]) {
                        issue(format!("Invalid livesMode: {}", js_string(cfg.get("livesMode"))));
                    }
                }
                _ => issue("Missing or invalid game config".into()),
            }
        }
        _ => issue("Missing or invalid header".into()),
    }
    let total = r.get("totalTicks");
    let total_ok = is_integer(total) && num(total).is_some_and(|t| t > 0.0);
    if !total_ok {
        issue("totalTicks must be a positive integer".into());
    } else if num(total).unwrap() > MAX_REPLAY_TICKS {
        issue(format!("totalTicks exceeds limit of {}", js_number(MAX_REPLAY_TICKS)));
    }
    let total_num = num(total);
    match r.get("inputs") {
        Some(inputs) if inputs.is_arr() => {
            let inputs = inputs.items();
            if inputs.len() == 0 {
                issue("inputs array cannot be empty".into());
            }
            if inputs.len() > MAX_REPLAY_INPUT_CHANGES {
                issue(format!("inputs change count exceeds limit of {MAX_REPLAY_INPUT_CHANGES}"));
            }
            let mut prev = -1.0;
            for (i, change) in inputs.enumerate() {
                if !(change.truthy() && change.is_object_like()) {
                    issue("Input entry must be an object".into());
                    break;
                }
                let tick = change.get("tick");
                if !(is_integer(tick) && num(tick).unwrap() >= 0.0) {
                    issue(format!("Invalid tick index: {}", js_string(tick)));
                    break;
                }
                let t = num(tick).unwrap();
                if i == 0 && t != 0.0 {
                    issue(format!("First input change must start at tick 0; got {}", js_number(t)));
                }
                if t <= prev {
                    issue(format!("Ticks must be strictly increasing: tick {} <= prev {}", js_number(t), js_number(prev)));
                    break;
                }
                if let Some(tt) = total_num {
                    if t >= tt {
                        issue(format!("Input tick {} cannot be >= totalTicks {}", js_number(t), js_number(tt)));
                        break;
                    }
                }
                prev = t;
                let inp = change.get("input");
                let Some(inp) = inp.filter(|v| v.truthy() && v.is_object_like()) else {
                    issue("Input object missing".into());
                    break;
                };
                let in_range = |k: &str| matches!(num(inp.get(k)), Some(n) if n.is_finite() && (-1.0..=1.0).contains(&n));
                if !in_range("rotate") {
                    issue(format!("Invalid rotate value: {}", js_string(inp.get("rotate"))));
                    break;
                }
                if !in_range("move") {
                    issue(format!("Invalid move value: {}", js_string(inp.get("move"))));
                    break;
                }
                if !inp.get("shoot").is_some_and(V::is_bool) {
                    issue("shoot must be boolean".into());
                    break;
                }
                if !inp.get("laser").is_none_or(V::is_bool) {
                    issue("laser must be boolean if present".into());
                    break;
                }
                if !inp.get("boost").is_none_or(V::is_bool) {
                    issue("boost must be boolean if present".into());
                    break;
                }
                if let Some(st) = inp.get("steer") {
                    if !(st.truthy() && st.is_object_like()) {
                        issue("steer must be an object if present".into());
                        break;
                    }
                    if !matches!(num(st.get("heading")), Some(n) if n.is_finite()) {
                        issue(format!("Invalid steer heading: {}", js_string(st.get("heading"))));
                        break;
                    }
                    if !is_str(st.get("mode"), &["point", "assist"]) {
                        issue(format!("Invalid steer mode: {}", js_string(st.get("mode"))));
                        break;
                    }
                }
            }
        }
        _ => issue("inputs must be an array".into()),
    }
    if !issues.is_empty() {
        return Err(format!("Validation failed with {} issue(s): {}", issues.len(), issues[0]));
    }
    let inputs = r.get("inputs").unwrap().items();
    let changes = inputs.map(|c| (num(c.get("tick")).unwrap(), decode_input(c.get("input").unwrap()))).collect();
    let seed = num(r.get("header").and_then(|h| h.get("seed"))).unwrap() as u32;
    Ok(Replay { seed, total_ticks: total_num.unwrap(), changes })
}

/// `verifyReplay(parsed, options)`.
pub fn verify_json(r: V, o: &VerifyOptions, presentation: bool) -> Verdict {
    let replay = match validate(r) {
        Ok(rep) => rep,
        Err(e) => return Verdict::error(e),
    };
    verify_decoded(&replay, r.get("claimedResult"), o, presentation)
}

/// The simulation half of `verifyReplay`, on decoded inputs. `claimed`: the replay's `claimedResult`, if any.
pub fn verify_decoded(replay: &Replay, claimed: Option<V>, o: &VerifyOptions, presentation: bool) -> Verdict {
    let total_ticks = replay.total_ticks;
    if let Some(max) = o.max_ticks {
        if max != 0.0 && total_ticks > max {
            return Verdict::error(format!("totalTicks {} exceeds configured maximum {}", js_number(total_ticks), js_number(max)));
        }
    }
    let mut opts = SimOptions::ranked(replay.seed);
    opts.presentation = presentation;
    let mut sim = GameSim::new(&opts);
    let mut stats = Stats { final_lives: sim.player().lives, ..Stats::default() };
    let changes = &replay.changes;
    let mut index = 0usize;
    let mut current = changes.first().map(|c| c.1).unwrap_or(NO_INPUT);
    let mut game_over_tick: Option<f64> = None;
    let total = total_ticks as u64;
    let mut tick = 0u64;
    while tick < total {
        let t = tick as f64;
        if let Some(g) = game_over_tick {
            if t > g {
                if let Some(c) = changes.iter().find(|c| c.0 > g) {
                    return Verdict::error(format!(
                        "Unexpected input change at tick {} after game over occurred at tick {}",
                        js_number(c.0),
                        js_number(g)
                    ));
                }
                return Verdict::error(format!("Unexpected simulation tick {} after game over occurred at tick {}", js_number(t), js_number(g)));
            }
        }
        while index < changes.len() && changes[index].0 == t {
            current = changes[index].1;
            index += 1;
        }
        for ev in sim.step(FIXED_DT, &current) {
            match ev {
                SimEvent::AsteroidDestroyed { .. } => stats.asteroids_destroyed += 1,
                SimEvent::UfoDestroyed { .. } => stats.ufos_destroyed += 1,
                SimEvent::ShotFired { .. } => stats.shots_fired += 1,
                SimEvent::LaserFired { .. } => stats.lasers_fired += 1,
                SimEvent::BoostStarted { .. } => stats.boosts_used += 1,
                SimEvent::PowerupCollected { .. } => stats.powerups_collected += 1,
                SimEvent::PlayerHit { .. } => stats.hits_taken += 1,
                _ => {}
            }
        }
        if sim.game_over && game_over_tick.is_none() {
            game_over_tick = Some(t);
        }
        tick += 1;
    }
    stats.final_lives = sim.player().lives;
    let score = sim.total_score();
    let time_limited = !sim.game_over && o.time_limit_ticks == Some(total_ticks);
    let end_reason = if sim.game_over {
        Some("game_over")
    } else if time_limited {
        Some("time_limit")
    } else {
        None
    };
    let base = Verdict {
        valid: false,
        score,
        total_ticks,
        game_over: sim.game_over,
        reason: sim.game_over_reason,
        end_reason: None,
        stats,
        discrepancy: None,
        error: None,
    };
    if o.require_game_over && !sim.game_over && !time_limited {
        return Verdict { error: Some("Replay simulation completed without reaching a legitimate game-over state".into()), ..base };
    }
    let mut discrepancy = None;
    if let Some(c) = claimed.filter(|c| c.truthy()) {
        // A property of a string / number / array that a claim would name is undefined: get() is None for them.
        let field = |k: &str| c.get(k);
        let reason = reason_str(sim.game_over_reason);
        if num(field("score")) != Some(score as f64) {
            discrepancy =
                Some(format!("Score mismatch: claimed {} but independently calculated {}", js_string(field("score")), js_number(score as f64)));
        } else if num(field("totalTicks")) != Some(total_ticks) {
            discrepancy =
                Some(format!("Tick mismatch: claimed {} but replay contained {}", js_string(field("totalTicks")), js_number(total_ticks)));
        } else if !same_reason(field("gameOverReason"), reason) {
            discrepancy = Some(format!(
                "GameOverReason mismatch: claimed {} but calculated {}",
                js_string(field("gameOverReason")),
                reason.unwrap_or("null")
            ));
        } else if let (Some(claimed_end), Some(end)) = (field("endReason"), end_reason) {
            if claimed_end.str() != Some(end) {
                discrepancy = Some(format!("End reason mismatch: claimed {} but calculated {end}", js_string(Some(claimed_end))));
            }
        }
    }
    Verdict { valid: discrepancy.is_none(), end_reason, error: discrepancy.clone(), discrepancy, ..base }
}

/// `claimed !== sim.gameOverReason` with JS strict equality (null vs string).
fn same_reason(claimed: Option<V>, actual: Option<&str>) -> bool {
    match (claimed.map(V::kind), actual) {
        (Some(Kind::Null), None) => true,
        (Some(Kind::Str(s)), Some(a)) => s == a,
        _ => false,
    }
}

/// `verifyReplay(text)`: parses first. The parse error's wording is this parser's, not V8's (the server always passes parsed JSON).
pub fn verify_text(text: &str, o: &VerifyOptions, presentation: bool) -> Verdict {
    match json::parse(text) {
        Ok(doc) => verify_json(doc.root(), o, presentation),
        Err(e) => Verdict::error(format!("Malformed JSON: {e}")),
    }
}
