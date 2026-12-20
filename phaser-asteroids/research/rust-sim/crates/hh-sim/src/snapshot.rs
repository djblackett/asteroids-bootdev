//! The online snapshot, byte for byte as `src/net/snapshotCodec.ts` + `Room.broadcastSnapshot` write it: `SnapshotEncoder.encodeWorld`
//! then `JSON.stringify` of the world (once per tick), of the events and of each member's own ship (`me`, the whole PlayerState).
//! Network ids are handed out on first sight in encode order (asteroids, shots, UFOs, UFO shots, pickups), as the WeakMap does.
use crate::consts::*;
use crate::game::*;
use crate::json::{json_number, json_string};
use crate::jsmath as m;

#[inline]
fn px(v: f64) -> f64 {
    m::round(v * 10.0) / 10.0
}
#[inline]
fn ms(v: f64) -> f64 {
    m::round(v * 1000.0) / 1000.0
}

struct W<'a>(&'a mut String);
impl W<'_> {
    #[inline]
    fn n(&mut self, v: f64) -> &mut Self {
        json_number(self.0, v);
        self
    }
    #[inline]
    fn i(&mut self, v: i64) -> &mut Self {
        use std::fmt::Write;
        let _ = write!(self.0, "{v}");
        self
    }
    #[inline]
    fn s(&mut self, raw: &str) -> &mut Self {
        self.0.push_str(raw);
        self
    }
    #[inline]
    fn q(&mut self, text: &str) -> &mut Self {
        json_string(self.0, text);
        self
    }
    #[inline]
    fn b(&mut self, v: bool) -> &mut Self {
        self.0.push_str(if v { "true" } else { "false" });
        self
    }
    /// A comma before every element but the first.
    #[inline]
    fn sep(&mut self, first: &mut bool) -> &mut Self {
        if !*first {
            self.0.push(',');
        }
        *first = false;
        self
    }
}

const SHIP_RESPAWNING: u32 = 1;
const SHIP_MEGA: u32 = 2;
const SHIP_BOOST: u32 = 4;
const SHIP_RAPID: u32 = 8;
const SHIP_MULTI: u32 = 16;
const SHIP_SHIELD: u32 = 32;
const SHIP_LIGHTNING: u32 = 64;

pub fn power_name(p: PowerType) -> &'static str {
    ["rapid_fire", "shield", "multi_shot", "slow_motion", "chain_lightning", "mega_power", "revive"][p as usize]
}
pub fn ufo_name(u: UfoType) -> &'static str {
    ["large", "small"][u as usize]
}

/// One per round, like the TypeScript encoder (a new simulation starts the numbering again).
#[derive(Default)]
pub struct SnapshotEncoder {
    next_id: u32,
}

/// What one tick's broadcast produced: the shared world JSON (without its braces) and the events JSON.
pub struct WorldJson {
    pub shared: String,
    pub events: String,
}

impl SnapshotEncoder {
    pub fn new() -> SnapshotEncoder {
        SnapshotEncoder { next_id: 1 }
    }
    #[inline]
    fn id(&mut self, slot: &mut u32) -> u32 {
        if *slot == 0 {
            *slot = self.next_id;
            self.next_id += 1;
        }
        *slot
    }

    /// `JSON.stringify(world).slice(1, -1)` and `JSON.stringify(events)` for the events accumulated since the last snapshot.
    pub fn encode_world(&mut self, sim: &mut GameSim, color_of: &dyn Fn(u32) -> u32, events: &[SimEvent], out: &mut WorldJson) {
        out.shared.clear();
        out.events.clear();
        let w = &mut W(&mut out.shared);
        w.s("\"over\":").b(sim.game_over).s(",\"time\":").n(ms(sim.time));
        w.s(",\"ships\":[");
        let mut first = true;
        for p in &sim.players {
            w.sep(&mut first);
            let flags = (if p.is_respawning { SHIP_RESPAWNING } else { 0 })
                | (if p.mega_power.active { SHIP_MEGA } else { 0 })
                | (if p.boost.active { SHIP_BOOST } else { 0 })
                | (if p.rapid_fire.active { SHIP_RAPID } else { 0 })
                | (if p.multi_shot.active { SHIP_MULTI } else { 0 })
                | (if p.shield_active { SHIP_SHIELD } else { 0 })
                | (if p.chain_lightning.active { SHIP_LIGHTNING } else { 0 });
            w.s("[").i(p.number as i64).s(",").i(color_of(p.number) as i64).s(",").n(px(p.position.x)).s(",").n(px(p.position.y));
            w.s(",").n(ms(p.rotation)).s(",").i(p.lives as i64).s(",").i(p.score).s(",").i(flags as i64).s(",").n(ms(p.boost.timer)).s("]");
        }
        w.s("],\"ast\":[");
        first = true;
        for a in sim.asteroids.iter_mut().filter(|a| a.alive) {
            let id = self.id(&mut a.net_id);
            w.sep(&mut first);
            w.s("[").i(id as i64).s(",").n(px(a.position.x)).s(",").n(px(a.position.y)).s(",").n(a.radius).s(",").i(a.archetype as i64);
            w.s(",").i(a.hit_points as i64).s(",").i(a.max_hit_points as i64).s(",").i(a.dying as i64).s(",").n(ms(a.death_timer));
            w.s(",").n(ms(a.hit_flash_timer)).s("]");
        }
        w.s("],\"shots\":[");
        first = true;
        for x in sim.shots.iter_mut().filter(|s| s.alive) {
            let id = self.id(&mut x.net_id);
            w.sep(&mut first);
            w.s("[").i(id as i64).s(",").n(px(x.position.x)).s(",").n(px(x.position.y)).s(",").n(px(x.velocity.x)).s(",").n(px(x.velocity.y));
            w.s(",").i(x.owner as i64).s(",").i(x.charged as i64).s("]");
        }
        w.s("],\"ufos\":[");
        first = true;
        for u in sim.ufos.iter_mut().filter(|u| u.alive) {
            let id = self.id(&mut u.net_id);
            w.sep(&mut first);
            w.s("[").i(id as i64).s(",").n(px(u.position.x)).s(",").n(px(u.position.y)).s(",").i(u.kind as i64).s(",").i(u.blink_state as i64).s("]");
        }
        w.s("],\"ushots\":[");
        first = true;
        for x in sim.ufo_shots.iter_mut().filter(|s| s.alive) {
            let id = self.id(&mut x.net_id);
            w.sep(&mut first);
            w.s("[").i(id as i64).s(",").n(px(x.position.x)).s(",").n(px(x.position.y)).s(",").n(px(x.velocity.x)).s(",").n(px(x.velocity.y)).s("]");
        }
        w.s("],\"pups\":[");
        first = true;
        for p in sim.powerups.iter_mut().filter(|p| p.alive) {
            let id = self.id(&mut p.net_id);
            w.sep(&mut first);
            w.s("[").i(id as i64).s(",").n(px(p.position.x)).s(",").n(px(p.position.y)).s(",").i(p.kind as i64).s(",").n(ms(p.lifetime)).s("]");
        }
        w.s("],\"lasers\":[");
        if !sim.game_over {
            first = true;
            for l in &sim.lasers {
                w.sep(&mut first);
                w.s("[").i(l.owner as i64).s(",").n(px(l.start.x)).s(",").n(px(l.start.y)).s(",").n(px(l.end.x)).s(",").n(px(l.end.y));
                w.s(",").n(ms(l.timer)).s(",").n(l.lifetime).s("]");
            }
        }
        w.s("],\"pfx\":[");
        first = true;
        for f in &sim.pickup_flashes {
            w.sep(&mut first);
            w.s("[").n(px(f.position.x)).s(",").n(px(f.position.y)).s(",").i(f.kind as i64).s(",").n(ms(f.age)).s("]");
        }
        w.s("],\"vfx\":[");
        first = true;
        for f in &sim.volatile_flashes {
            w.sep(&mut first);
            w.s("[").n(px(f.position.x)).s(",").n(px(f.position.y)).s(",").n(f.radius).s(",").i(f.depth as i64).s(",").n(ms(f.age)).s("]");
        }
        w.s("],\"lfx\":[");
        first = true;
        for f in &sim.lightning_flashes {
            w.sep(&mut first);
            w.s("[").n(ms(f.age));
            for p in &f.points {
                w.s(",").n(px(p.x)).s(",").n(px(p.y));
            }
            w.s("]");
        }
        w.s("],\"shake\":").n(ms(sim.screen_shake));
        w.s(",\"slow\":").n(if sim.slow_motion.active { ms(sim.slow_motion.timer) } else { 0.0 });
        w.s(",\"combo\":[").i(sim.combo_count as i64);
        if let Some(b) = &sim.banner {
            let (kills, name, color) = KILL_STREAK_MILESTONES[b.milestone];
            w.s(",").i(kills as i64).s(",").q(name).s(",").i(color as i64).s(",").n(ms(b.timer)).s(",").n(KILL_STREAK_NOTIFICATION_DURATION);
        }
        w.s("]");
        events_json(&mut out.events, events);
    }
}

fn source_name(s: HitSource) -> &'static str {
    match s {
        HitSource::Asteroid => "asteroid",
        HitSource::Ufo => "ufo",
        HitSource::UfoShot => "ufo_shot",
        HitSource::FriendlyShot => "friendly_shot",
        HitSource::FriendlyLaser => "friendly_laser",
    }
}
fn reason_name(r: GameOverReason) -> &'static str {
    match r {
        GameOverReason::AllEliminated => "all_eliminated",
        GameOverReason::SharedLivesExhausted => "shared_lives_exhausted",
        GameOverReason::LastShipStanding => "last_ship_standing",
    }
}

/// `JSON.stringify(events)`, with every event's keys in the order its TypeScript literal has them.
pub fn events_json(out: &mut String, events: &[SimEvent]) {
    let w = &mut W(out);
    w.s("[");
    let mut first = true;
    for e in events {
        w.sep(&mut first);
        match e {
            SimEvent::ShotFired { player } => w.s("{\"type\":\"shot_fired\",\"player\":").i(*player as i64),
            SimEvent::LaserFired { player } => w.s("{\"type\":\"laser_fired\",\"player\":").i(*player as i64),
            SimEvent::BoostStarted { player } => w.s("{\"type\":\"boost_started\",\"player\":").i(*player as i64),
            SimEvent::AsteroidDestroyed { radius, points, combo, player, volatile } => {
                w.s("{\"type\":\"asteroid_destroyed\",\"radius\":").n(*radius).s(",\"points\":").i(*points);
                if let Some((count, mult)) = combo {
                    w.s(",\"combo\":").i(*count as i64).s(",\"multiplier\":").n(*mult);
                }
                if *volatile {
                    w.s(",\"volatile\":true");
                }
                if let Some(p) = player {
                    w.s(",\"player\":").i(*p as i64);
                }
                &mut *w
            }
            SimEvent::VolatileExploded { position, radius, depth } => w
                .s("{\"type\":\"volatile_exploded\",\"position\":{\"x\":")
                .n(position.x)
                .s(",\"y\":")
                .n(position.y)
                .s("},\"radius\":")
                .n(*radius)
                .s(",\"depth\":")
                .i(*depth as i64),
            SimEvent::LightningDischarged { player } => w.s("{\"type\":\"lightning_discharged\",\"player\":").i(*player as i64),
            SimEvent::AsteroidHit { position } => w.s("{\"type\":\"asteroid_hit\",\"position\":{\"x\":").n(position.x).s(",\"y\":").n(position.y).s("}"),
            SimEvent::PowerupDropped { kind } => w.s("{\"type\":\"powerup_dropped\",\"powerType\":").q(power_name(*kind)),
            SimEvent::PowerupCollected { kind, player } => w
                .s("{\"type\":\"powerup_collected\",\"powerType\":")
                .q(power_name(*kind))
                .s(",\"player\":")
                .i(*player as i64),
            SimEvent::PlayerHit { lives_left, source, player, by } => {
                w.s("{\"type\":\"player_hit\",\"livesLeft\":").i(*lives_left as i64).s(",\"source\":").q(source_name(*source));
                w.s(",\"player\":").i(*player as i64);
                if let Some(b) = by {
                    w.s(",\"by\":").i(*b as i64);
                }
                &mut *w
            }
            SimEvent::PlayerEliminated { player } => w.s("{\"type\":\"player_eliminated\",\"player\":").i(*player as i64),
            SimEvent::PlayerRevived { player, by } => w.s("{\"type\":\"player_revived\",\"player\":").i(*player as i64).s(",\"by\":").i(*by as i64),
            SimEvent::KillStreak { milestone } => {
                let (kills, name, color) = KILL_STREAK_MILESTONES[*milestone];
                w.s("{\"type\":\"kill_streak\",\"kills\":").i(kills as i64).s(",\"name\":").q(name).s(",\"color\":").i(color as i64)
            }
            SimEvent::UfoSpawned { kind } => w.s("{\"type\":\"ufo_spawned\",\"ufoType\":").q(ufo_name(*kind)),
            SimEvent::UfoFired { kind } => w.s("{\"type\":\"ufo_fired\",\"ufoType\":").q(ufo_name(*kind)),
            SimEvent::UfoDestroyed { kind, points, radius, position, player } => {
                w.s("{\"type\":\"ufo_destroyed\",\"ufoType\":").q(ufo_name(*kind)).s(",\"points\":").i(*points).s(",\"radius\":").n(*radius);
                w.s(",\"position\":{\"x\":").n(position.x).s(",\"y\":").n(position.y).s("}");
                if let Some(p) = player {
                    w.s(",\"player\":").i(*p as i64);
                }
                &mut *w
            }
            SimEvent::WallBounce => w.s("{\"type\":\"wall_bounce\""),
            SimEvent::GameOver { score, scores, reason } => {
                w.s("{\"type\":\"game_over\",\"score\":").i(*score).s(",\"scores\":[");
                for (i, s) in scores.iter().enumerate() {
                    if i > 0 {
                        w.s(",");
                    }
                    w.i(*s);
                }
                w.s("],\"reason\":").q(reason_name(*reason))
            }
        };
        w.s("}");
    }
    w.s("]");
}

/// `JSON.stringify(player)`: every PlayerState field in `createPlayer`'s order (`boost.travel` last in `boost`, only when set).
pub fn player_json(out: &mut String, p: &Player) {
    let w = &mut W(out);
    let timed = |w: &mut W, name: &str, t: &Timed| {
        w.s(",\"").s(name).s("\":{\"active\":").b(t.active).s(",\"timer\":").n(t.timer).s("}");
    };
    w.s("{\"playerNumber\":").i(p.number as i64);
    w.s(",\"position\":{\"x\":").n(p.position.x).s(",\"y\":").n(p.position.y).s("}");
    w.s(",\"velocity\":{\"x\":").n(p.velocity.x).s(",\"y\":").n(p.velocity.y).s("}");
    w.s(",\"rotation\":").n(p.rotation).s(",\"radius\":").n(p.radius).s(",\"lives\":").i(p.lives as i64).s(",\"score\":").i(p.score);
    w.s(",\"speedMultiplier\":").n(p.speed_multiplier).s(",\"shootTimer\":").n(p.shoot_timer).s(",\"shootCooldown\":").n(p.shoot_cooldown);
    w.s(",\"canShoot\":").b(p.can_shoot).s(",\"isRespawning\":").b(p.is_respawning).s(",\"respawnTimer\":").n(p.respawn_timer);
    w.s(",\"isMoving\":").b(p.is_moving).s(",\"exhaustTimer\":").n(p.exhaust_timer).s(",\"travelHeading\":");
    match p.travel_heading {
        Some(h) => w.n(h),
        None => w.s("null"),
    };
    timed(&mut *w, "rapidFire", &p.rapid_fire);
    timed(&mut *w, "multiShot", &p.multi_shot);
    timed(&mut *w, "chainLightning", &p.chain_lightning);
    timed(&mut *w, "megaPower", &p.mega_power);
    w.s(",\"shieldActive\":").b(p.shield_active);
    w.s(",\"boost\":{\"active\":").b(p.boost.active).s(",\"timer\":").n(p.boost.timer).s(",\"cooldown\":").n(p.boost.cooldown);
    w.s(",\"keyHeld\":").b(p.boost.key_held);
    if let Some(t) = p.boost.travel {
        w.s(",\"travel\":").n(t);
    }
    w.s("},\"laser\":{\"shotsRemaining\":").i(p.laser.shots_remaining as i64).s(",\"cooldown\":").n(p.laser.cooldown);
    w.s(",\"keyHeld\":").b(p.laser.key_held).s("}");
    w.s(",\"motion\":{\"x\":").n(p.motion.x).s(",\"y\":").n(p.motion.y).s("}}");
}

/// One member's frame: `snapshotFrame(body, eventsJson)` of Room.broadcastSnapshot.
#[allow(clippy::too_many_arguments)]
pub fn member_frame(out: &mut String, tick: u64, round: u32, ack: i64, idle: i64, me: Option<&Player>, world: &WorldJson) {
    out.clear();
    {
        let w = &mut W(out);
        w.s("{\"t\":\"snap\",\"tick\":").i(tick as i64).s(",\"round\":").i(round as i64).s(",\"ack\":").i(ack).s(",\"idle\":").i(idle).s(",\"me\":");
    }
    match me {
        Some(p) => player_json(out, p),
        None => out.push_str("null"),
    }
    out.push(',');
    out.push_str(&world.shared);
    out.push_str(",\"ev\":");
    out.push_str(&world.events);
    out.push('}');
}
