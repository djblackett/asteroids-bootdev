//! The canonical state walk shared with the TypeScript harness (harness/digest.ts): every field, in a fixed order, as 32-bit words.
//! `Digest` hashes the walk (two independent 32-bit hashes); `Dump` records it field by field, so the first difference between the
//! two implementations can be named. Changing the order here means changing it there.
use crate::game::*;

pub trait Sink {
    fn word(&mut self, name: &'static str, w: u32);
    fn enter(&mut self, _group: &'static str, _index: usize) {}
    fn leave(&mut self) {}
    #[inline(always)]
    fn f(&mut self, name: &'static str, v: f64) {
        let b = v.to_bits();
        self.word(name, b as u32);
        self.word(name, (b >> 32) as u32);
    }
    #[inline(always)]
    fn b(&mut self, name: &'static str, v: bool) {
        self.word(name, v as u32);
    }
    #[inline(always)]
    fn u(&mut self, name: &'static str, v: u32) {
        self.word(name, v);
    }
    #[inline(always)]
    fn i(&mut self, name: &'static str, v: i64) {
        // integers travel as doubles, as in JS
        self.f(name, v as f64);
    }
    #[inline(always)]
    fn opt(&mut self, name: &'static str, v: Option<f64>) {
        self.b(name, v.is_some());
        self.f(name, v.unwrap_or(0.0));
    }
    #[inline(always)]
    fn v(&mut self, name: &'static str, v: Vec2) {
        self.f(name, v.x);
        self.f(name, v.y);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Digest {
    pub h1: u32,
    pub h2: u32,
}
impl Digest {
    pub fn new() -> Digest {
        Digest { h1: 0x811c9dc5, h2: 0x9e3779b9 }
    }
    pub fn hex(&self) -> String {
        format!("{:08x}{:08x}", self.h1, self.h2)
    }
}
impl Default for Digest {
    fn default() -> Self {
        Digest::new()
    }
}
impl Sink for Digest {
    #[inline(always)]
    fn word(&mut self, _: &'static str, w: u32) {
        self.h1 = (self.h1 ^ w).wrapping_mul(16777619);
        self.h2 = (self.h2 ^ w).rotate_left(5).wrapping_mul(0x85ebca6b);
    }
}

/// Field-by-field record (`path=value` lines) for locating a divergence. Values print as the TypeScript harness prints them.
#[derive(Default)]
pub struct Dump {
    pub lines: Vec<String>,
    path: Vec<String>,
}
impl Dump {
    fn line(&mut self, name: &str, value: String) {
        let p = self.path.concat();
        self.lines.push(format!("{p}{name}={value}"));
    }
}
impl Sink for Dump {
    fn word(&mut self, name: &'static str, w: u32) {
        self.line(name, w.to_string());
    }
    fn f(&mut self, name: &'static str, v: f64) {
        self.line(name, format!("{:016x}", v.to_bits()));
    }
    fn b(&mut self, name: &'static str, v: bool) {
        self.line(name, (v as u32).to_string());
    }
    fn enter(&mut self, group: &'static str, index: usize) {
        self.path.push(format!("{group}[{index}]."));
    }
    fn leave(&mut self) {
        self.path.pop();
    }
}

fn reason_code(r: Option<GameOverReason>) -> u32 {
    match r {
        None => 0,
        Some(GameOverReason::AllEliminated) => 1,
        Some(GameOverReason::SharedLivesExhausted) => 2,
        Some(GameOverReason::LastShipStanding) => 3,
    }
}

/// Walks the state. `full`: also everything that only rendering reads (particles, flashes, stars, shake, camera).
pub fn walk<S: Sink>(sim: &GameSim, full: bool, s: &mut S) {
    s.u("rng", sim.rng.state);
    s.b("over", sim.game_over);
    s.u("reason", reason_code(sim.game_over_reason));
    s.f("time", sim.time);
    s.f("difficultyTimer", sim.difficulty_timer);
    s.u("difficultyLevel", sim.difficulty_level);
    s.f("asteroidSpeedMultiplier", sim.asteroid_speed_multiplier);
    s.f("asteroidSpawnRate", sim.asteroid_spawn_rate);
    s.f("startCooldown", sim.start_cooldown);
    s.b("slow.active", sim.slow_motion.active);
    s.f("slow.timer", sim.slow_motion.timer);
    s.u("combo.count", sim.combo_count);
    s.f("combo.timer", sim.combo_timer);
    s.u("combo.lastMilestone", sim.combo_last_milestone);
    s.b("banner", sim.banner.is_some());
    s.u("banner.kills", sim.banner.map(|b| crate::consts::KILL_STREAK_MILESTONES[b.milestone].0).unwrap_or(0));
    s.f("banner.timer", sim.banner.map(|b| b.timer).unwrap_or(0.0));
    s.f("spawner.spawnTimer", sim.spawn_timer);
    s.f("spawner.gameplayTimer", sim.gameplay_timer);
    s.b("ufoSpawner.enabled", sim.ufo_spawn_enabled);
    s.f("ufoSpawner.nextSpawnTime", sim.ufo_next_spawn);
    s.f("retryDelay", sim.retry_delay);
    s.u("players", sim.players.len() as u32);
    for (i, p) in sim.players.iter().enumerate() {
        s.enter("players", i);
        s.u("number", p.number);
        s.v("position", p.position);
        s.v("velocity", p.velocity);
        s.f("rotation", p.rotation);
        s.f("radius", p.radius);
        s.i("lives", p.lives as i64);
        s.i("score", p.score);
        s.f("speedMultiplier", p.speed_multiplier);
        s.f("shootTimer", p.shoot_timer);
        s.f("shootCooldown", p.shoot_cooldown);
        s.b("canShoot", p.can_shoot);
        s.b("isRespawning", p.is_respawning);
        s.f("respawnTimer", p.respawn_timer);
        s.b("isMoving", p.is_moving);
        s.f("exhaustTimer", p.exhaust_timer);
        s.opt("travelHeading", p.travel_heading);
        for (name_a, name_t, t) in [
            ("rapidFire.active", "rapidFire.timer", p.rapid_fire),
            ("multiShot.active", "multiShot.timer", p.multi_shot),
            ("chainLightning.active", "chainLightning.timer", p.chain_lightning),
            ("megaPower.active", "megaPower.timer", p.mega_power),
        ] {
            s.b(name_a, t.active);
            s.f(name_t, t.timer);
        }
        s.b("shieldActive", p.shield_active);
        s.b("boost.active", p.boost.active);
        s.f("boost.timer", p.boost.timer);
        s.f("boost.cooldown", p.boost.cooldown);
        s.b("boost.keyHeld", p.boost.key_held);
        s.opt("boost.travel", p.boost.travel);
        s.i("laser.shotsRemaining", p.laser.shots_remaining as i64);
        s.f("laser.cooldown", p.laser.cooldown);
        s.b("laser.keyHeld", p.laser.key_held);
        s.v("motion", p.motion);
        s.leave();
    }
    s.u("sparkTimers", sim.spark_timers.len() as u32);
    for t in &sim.spark_timers {
        s.f("sparkTimer", *t);
    }
    s.u("asteroids", sim.asteroids.len() as u32);
    for (i, a) in sim.asteroids.iter().enumerate() {
        s.enter("asteroids", i);
        s.v("position", a.position);
        s.v("velocity", a.velocity);
        s.f("radius", a.radius);
        s.u("archetype", a.archetype as u32);
        s.u("size", a.size as u32);
        s.i("maxHitPoints", a.max_hit_points as i64);
        s.i("hitPoints", a.hit_points as i64);
        s.b("dying", a.dying);
        s.f("deathTimer", a.death_timer);
        s.f("deathTimerReal", a.death_timer_real);
        s.f("hitFlashTimer", a.hit_flash_timer);
        s.v("shakeOffset", a.shake_offset);
        s.b("alive", a.alive);
        s.leave();
    }
    s.u("shots", sim.shots.len() as u32);
    for (i, x) in sim.shots.iter().enumerate() {
        s.enter("shots", i);
        s.v("position", x.position);
        s.v("velocity", x.velocity);
        s.f("radius", x.radius);
        s.u("owner", x.owner);
        s.b("charged", x.charged);
        s.b("alive", x.alive);
        s.leave();
    }
    s.u("ufos", sim.ufos.len() as u32);
    for (i, u) in sim.ufos.iter().enumerate() {
        s.enter("ufos", i);
        s.u("type", u.kind as u32);
        s.v("position", u.position);
        s.v("velocity", u.velocity);
        s.v("targetVelocity", u.target_velocity);
        s.f("radius", u.radius);
        s.f("speed", u.speed);
        s.f("shootCooldown", u.shoot_cooldown);
        s.f("accuracy", u.accuracy);
        s.f("movementTimer", u.movement_timer);
        s.f("directionChangeInterval", u.direction_change_interval);
        s.f("shootTimer", u.shoot_timer);
        s.f("blinkTimer", u.blink_timer);
        s.b("blinkState", u.blink_state);
        s.b("alive", u.alive);
        s.u("contactGrace", u.contact_grace.len() as u32);
        for g in &u.contact_grace {
            s.f("contactGrace[]", *g);
        }
        s.leave();
    }
    s.u("ufoShots", sim.ufo_shots.len() as u32);
    for (i, x) in sim.ufo_shots.iter().enumerate() {
        s.enter("ufoShots", i);
        s.v("position", x.position);
        s.v("velocity", x.velocity);
        s.f("radius", x.radius);
        s.b("alive", x.alive);
        s.leave();
    }
    s.u("powerups", sim.powerups.len() as u32);
    for (i, p) in sim.powerups.iter().enumerate() {
        s.enter("powerups", i);
        s.v("position", p.position);
        s.v("velocity", p.velocity);
        s.f("radius", p.radius);
        s.u("type", p.kind as u32);
        s.f("lifetime", p.lifetime);
        s.b("alive", p.alive);
        s.leave();
    }
    s.u("lasers", sim.lasers.len() as u32);
    for (i, l) in sim.lasers.iter().enumerate() {
        s.enter("lasers", i);
        s.v("start", l.start);
        s.v("end", l.end);
        s.f("direction", l.direction);
        s.u("owner", l.owner);
        s.f("timer", l.timer);
        s.f("lifetime", l.lifetime);
        s.u("hit", l.hit.len() as u32);
        s.leave();
    }
    s.u("pickupFlashes", sim.pickup_flashes.len() as u32);
    for f in &sim.pickup_flashes {
        s.v("pickupFlash.position", f.position);
        s.u("pickupFlash.type", f.kind as u32);
        s.f("pickupFlash.age", f.age);
    }
    if !full {
        return;
    }
    s.f("screenShake", sim.screen_shake);
    s.f("screenShakeCooldown", sim.screen_shake_cooldown);
    s.v("camera", sim.camera);
    s.u("volatileFlashes", sim.volatile_flashes.len() as u32);
    for f in &sim.volatile_flashes {
        s.v("volatileFlash.position", f.position);
        s.f("volatileFlash.radius", f.radius);
        s.u("volatileFlash.depth", f.depth);
        s.f("volatileFlash.age", f.age);
    }
    s.u("lightningFlashes", sim.lightning_flashes.len() as u32);
    for f in &sim.lightning_flashes {
        s.f("lightningFlash.age", f.age);
        s.u("lightningFlash.points", f.points.len() as u32);
        for p in &f.points {
            s.v("lightningFlash.point", *p);
        }
    }
    s.u("particleNext", sim.particle_next as u32);
    for (i, p) in sim.particles.iter().enumerate() {
        if !p.active {
            s.b("p.active", false);
            continue;
        }
        s.enter("particles", i);
        s.b("active", true);
        s.f("x", p.x);
        s.f("y", p.y);
        s.f("vx", p.vx);
        s.f("vy", p.vy);
        s.f("life", p.life);
        s.f("maxLife", p.max_life);
        s.f("size", p.size);
        s.leave();
    }
    s.u("stars", sim.stars.len() as u32);
    for st in &sim.stars {
        s.f("star.x", st.x);
        s.f("star.y", st.y);
        s.f("star.size", st.size);
        s.f("star.brightness", st.brightness);
    }
}

pub fn digest(sim: &GameSim, full: bool) -> Digest {
    let mut d = Digest::new();
    walk(sim, full, &mut d);
    d
}

pub fn dump(sim: &GameSim, full: bool) -> Vec<String> {
    let mut d = Dump::default();
    walk(sim, full, &mut d);
    d.lines
}
