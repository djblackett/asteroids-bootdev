//! The simulation: a port of src/core/{game,player,asteroid,ufo,powerup,shot,laser,spawner,scoring,particles,starfield}.ts at
//! gameplay rules 1.2.0. Every function keeps the TypeScript's operation order, random draw order and list order; comments name the
//! TypeScript function each piece mirrors. What is NOT ported: online versus lag compensation (`GameSimOptions.lagCompensation`),
//! which only the hidden versus mode uses.
use crate::consts::*;
use crate::jsmath as m;
use crate::rng::Rng;

// --- small math (src/core/math.ts) ------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Vec2 {
    pub x: f64,
    pub y: f64,
}
#[inline(always)]
pub const fn v2(x: f64, y: f64) -> Vec2 {
    Vec2 { x, y }
}
#[inline(always)]
fn deg_to_rad(d: f64) -> f64 {
    (d * m::PI) / 180.0
}
#[inline(always)]
pub fn forward(deg: f64) -> Vec2 {
    let r = deg_to_rad(deg);
    v2(-m::sin(r), m::cos(r))
}
#[inline(always)]
pub fn rotate(v: Vec2, deg: f64) -> Vec2 {
    let r = deg_to_rad(deg);
    let c = m::cos(r);
    let s = m::sin(r);
    v2(v.x * c - v.y * s, v.x * s + v.y * c)
}
#[inline(always)]
fn length(v: Vec2) -> f64 {
    m::hypot(v.x, v.y)
}
#[inline(always)]
fn normalize(v: Vec2) -> Vec2 {
    let len = length(v);
    if len == 0.0 {
        v2(0.0, 0.0)
    } else {
        v2(v.x / len, v.y / len)
    }
}
#[inline(always)]
fn damping(per_frame: f64, dt: f64) -> f64 {
    m::pow(per_frame, dt * REFERENCE_FPS)
}
#[inline(always)]
fn overlap(ap: Vec2, ar: f64, bp: Vec2, br: f64) -> bool {
    let dx = ap.x - bp.x;
    let dy = ap.y - bp.y;
    let r = ar + br;
    dx * dx + dy * dy <= r * r
}
#[inline(always)]
pub fn wrap(value: f64, size: f64) -> f64 {
    ((value % size) + size) % size
}
#[inline(always)]
fn shortest_angle_delta(from: f64, to: f64) -> f64 {
    let d = wrap(to - from, 360.0);
    if d > 180.0 {
        d - 360.0
    } else {
        d
    }
}
#[inline(always)]
fn turn_toward(current: f64, target: f64, max_step: f64) -> f64 {
    let delta = shortest_angle_delta(current, target);
    let step = m::min(delta.abs(), m::max(0.0, max_step));
    wrap(current + m::sign(delta) * step, 360.0)
}
#[inline(always)]
fn sq(x: f64) -> f64 {
    x * x // V8: `x ** 2` is `x * x`
}

// --- configuration ----------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GameConfig {
    pub player_count: u8,
    pub shared_lives: bool,
    pub friendly_fire: bool,
    pub speed: [f64; 2],
}

impl GameConfig {
    pub const SINGLE: GameConfig = GameConfig { player_count: 1, shared_lives: false, friendly_fire: false, speed: [1.0, 1.0] };
    /// `resolveGameConfig`: a one-player game is always independent, no friendly fire, normal speed.
    pub fn resolve(self) -> GameConfig {
        if self.player_count == 1 {
            GameConfig::SINGLE
        } else {
            self
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SpawnPolicy {
    /// PLAYER_SPAWNS by player number (local games).
    Classic,
    /// `safestSpawn` in src/net/server/room.ts (online rooms).
    OnlineSafest,
}

#[derive(Clone, Debug)]
pub struct SimOptions {
    pub seed: u32,
    pub start_cooldown: Option<f64>,
    pub ufos: bool,
    pub laser_hits_ufos: bool,
    pub config: GameConfig,
    pub dynamic_roster: bool,
    pub spawn: SpawnPolicy,
    pub ship_kill_points: i64,
    pub revives: bool,
    /// False: skip work that only feeds rendering (particle motion, starfield scroll, flash ageing). Random draws, which gameplay
    /// does depend on, are made exactly as before, so every gameplay outcome is unchanged. Not in the TypeScript.
    pub presentation: bool,
}

impl SimOptions {
    pub fn ranked(seed: u32) -> SimOptions {
        SimOptions {
            seed,
            start_cooldown: None,
            ufos: true,
            laser_hits_ufos: LASER_HITS_UFOS,
            config: GameConfig::SINGLE,
            dynamic_roster: false,
            spawn: SpawnPolicy::Classic,
            ship_kill_points: 0,
            revives: true,
            presentation: true,
        }
    }
    /// Room.beginRound for a co-op room.
    pub fn online_coop(seed: u32) -> SimOptions {
        SimOptions {
            seed,
            start_cooldown: None,
            ufos: true,
            laser_hits_ufos: LASER_HITS_UFOS,
            config: GameConfig { player_count: 2, shared_lives: false, friendly_fire: false, speed: [1.0, 1.0] },
            dynamic_roster: true,
            spawn: SpawnPolicy::OnlineSafest,
            ship_kill_points: 0,
            revives: true,
            presentation: true,
        }
    }
}

// --- input ------------------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Steer {
    pub heading: f64,
    pub assist: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct PlayerInput {
    pub rotate: f64,
    pub mv: f64,
    pub shoot: bool,
    pub laser: bool,
    pub boost: bool,
    pub steer: Option<Steer>,
}
pub const NO_INPUT: PlayerInput = PlayerInput { rotate: 0.0, mv: 0.0, shoot: false, laser: false, boost: false, steer: None };

/// One entry of `stepAll`'s `inputs`: a command, `null` (no command this tick) or a missing entry (no input, still a command).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Slot {
    Missing,
    Null,
    Cmd(PlayerInput),
}

// --- entities ---------------------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Timed {
    pub active: bool,
    pub timer: f64,
}
const OFF: Timed = Timed { active: false, timer: 0.0 };

#[derive(Clone, Debug, PartialEq)]
pub struct Boost {
    pub active: bool,
    pub timer: f64,
    pub cooldown: f64,
    pub key_held: bool,
    pub travel: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Laser {
    pub shots_remaining: i32,
    pub cooldown: f64,
    pub key_held: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Player {
    pub number: u32,
    pub position: Vec2,
    pub velocity: Vec2,
    pub rotation: f64,
    pub radius: f64,
    pub lives: i32,
    pub score: i64,
    pub speed_multiplier: f64,
    pub shoot_timer: f64,
    pub shoot_cooldown: f64,
    pub can_shoot: bool,
    pub is_respawning: bool,
    pub respawn_timer: f64,
    pub is_moving: bool,
    pub exhaust_timer: f64,
    pub travel_heading: Option<f64>,
    pub rapid_fire: Timed,
    pub multi_shot: Timed,
    pub chain_lightning: Timed,
    pub mega_power: Timed,
    pub shield_active: bool,
    pub boost: Boost,
    pub laser: Laser,
    pub motion: Vec2,
}

impl Player {
    pub fn new(x: f64, y: f64, number: u32, speed_multiplier: f64, lives: i32) -> Player {
        Player {
            number,
            position: v2(x, y),
            velocity: v2(0.0, 0.0),
            rotation: 0.0,
            radius: PLAYER_RADIUS,
            lives,
            score: 0,
            speed_multiplier,
            shoot_timer: 0.0,
            shoot_cooldown: PLAYER_SHOOT_COOLDOWN,
            can_shoot: true,
            is_respawning: false,
            respawn_timer: 0.0,
            is_moving: false,
            exhaust_timer: 0.0,
            travel_heading: None,
            rapid_fire: OFF,
            multi_shot: OFF,
            chain_lightning: OFF,
            mega_power: OFF,
            shield_active: false,
            boost: Boost { active: false, timer: 0.0, cooldown: 0.0, key_held: false, travel: None },
            laser: Laser { shots_remaining: LASER_BEAM_MAX_SHOTS, cooldown: 0.0, key_held: false },
            motion: v2(0.0, 0.0),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Archetype {
    Standard = 0,
    Armored = 1,
    Volatile = 2,
}
pub const ARCHETYPE_LIST: [Archetype; 3] = [Archetype::Standard, Archetype::Armored, Archetype::Volatile];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Size {
    Large = 0,
    Medium = 1,
    Small = 2,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Asteroid {
    pub uid: u32,
    pub net_id: u32,
    pub position: Vec2,
    pub velocity: Vec2,
    pub radius: f64,
    pub archetype: Archetype,
    pub size: Size,
    pub max_hit_points: i32,
    pub hit_points: i32,
    pub dying: bool,
    pub death_timer: f64,
    pub death_timer_real: f64,
    pub hit_flash_timer: f64,
    pub shake_offset: Vec2,
    pub alive: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Shot {
    pub net_id: u32,
    pub position: Vec2,
    pub velocity: Vec2,
    pub radius: f64,
    pub owner: u32,
    pub charged: bool,
    pub alive: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct UfoShot {
    pub net_id: u32,
    pub position: Vec2,
    pub velocity: Vec2,
    pub radius: f64,
    pub alive: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum UfoType {
    Large = 0,
    Small = 1,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ufo {
    pub uid: u32,
    pub net_id: u32,
    pub kind: UfoType,
    pub position: Vec2,
    pub velocity: Vec2,
    pub target_velocity: Vec2,
    pub radius: f64,
    pub speed: f64,
    pub shoot_cooldown: f64,
    pub accuracy: f64,
    pub movement_timer: f64,
    pub direction_change_interval: f64,
    pub shoot_timer: f64,
    pub blink_timer: f64,
    pub blink_state: bool,
    pub alive: bool,
    /// JS array: grows on write, a missing entry reads as 0.
    pub contact_grace: Vec<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum PowerType {
    RapidFire = 0,
    Shield = 1,
    MultiShot = 2,
    SlowMotion = 3,
    ChainLightning = 4,
    MegaPower = 5,
    Revive = 6,
}
const ORDINARY: [PowerType; 5] = [PowerType::RapidFire, PowerType::Shield, PowerType::MultiShot, PowerType::SlowMotion, PowerType::ChainLightning];

#[derive(Clone, Debug, PartialEq)]
pub struct PowerUp {
    pub net_id: u32,
    pub position: Vec2,
    pub velocity: Vec2,
    pub radius: f64,
    pub kind: PowerType,
    pub lifetime: f64,
    pub alive: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LaserBeam {
    pub start: Vec2,
    pub end: Vec2,
    pub direction: f64,
    pub owner: u32,
    pub timer: f64,
    pub lifetime: f64,
    /// Identities already hit: (kind << 32) | uid, kind 0 asteroid, 1 UFO, 2 ship.
    pub hit: Vec<u64>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Particle {
    pub active: bool,
    pub x: f64,
    pub y: f64,
    pub vx: f64,
    pub vy: f64,
    pub life: f64,
    pub max_life: f64,
    pub size: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Star {
    pub x: f64,
    pub y: f64,
    pub size: f64,
    pub brightness: f64,
    pub layer: u8,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PickupFlash {
    pub position: Vec2,
    pub kind: PowerType,
    pub age: f64,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct VolatileFlash {
    pub position: Vec2,
    pub radius: f64,
    pub depth: u32,
    pub age: f64,
}
#[derive(Clone, Debug, PartialEq)]
pub struct LightningFlash {
    pub points: Vec<Vec2>,
    pub age: f64,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Banner {
    pub milestone: usize,
    pub timer: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HitSource {
    Asteroid,
    Ufo,
    UfoShot,
    FriendlyShot,
    FriendlyLaser,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GameOverReason {
    AllEliminated,
    SharedLivesExhausted,
    LastShipStanding,
}

/// `SimEvent`, field for field. Optional fields are `Option`s (absent in the JSON when `None`).
#[derive(Clone, Debug, PartialEq)]
pub enum SimEvent {
    ShotFired { player: u32 },
    LaserFired { player: u32 },
    BoostStarted { player: u32 },
    AsteroidDestroyed { radius: f64, points: i64, combo: Option<(u32, f64)>, player: Option<u32>, volatile: bool },
    VolatileExploded { position: Vec2, radius: f64, depth: u32 },
    LightningDischarged { player: u32 },
    AsteroidHit { position: Vec2 },
    PowerupDropped { kind: PowerType },
    PowerupCollected { kind: PowerType, player: u32 },
    PlayerHit { lives_left: i32, source: HitSource, player: u32, by: Option<u32> },
    PlayerEliminated { player: u32 },
    PlayerRevived { player: u32, by: u32 },
    KillStreak { milestone: usize },
    UfoSpawned { kind: UfoType },
    UfoFired { kind: UfoType },
    UfoDestroyed { kind: UfoType, points: i64, radius: f64, position: Vec2, player: Option<u32> },
    WallBounce,
    GameOver { score: i64, scores: Vec<i64>, reason: GameOverReason },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Damage {
    Invulnerable,
    Shield,
    LifeLost,
    GameOver,
}

struct Blast {
    position: Vec2,
    scorer: Option<usize>,
    depth: u32,
}

/// What `updatePlayer` produced (PlayerUpdateResult).
struct PlayerUpdate {
    shots: u8,
    bounce: Option<(Vec2, Vec2)>,
    exhaust: Option<(Vec2, Vec2)>,
    laser: bool,
    boost_started: bool,
}

pub const ONLINE_SPAWN_COUNT: usize = 8;

// --- the simulation ---------------------------------------------------------------------------------------------------------

pub struct GameSim {
    pub rng: Rng,
    pub config: GameConfig,
    pub game_over: bool,
    pub game_over_reason: Option<GameOverReason>,
    /// Player 1 (or the dynamic roster's placeholder, never in `players`).
    pub placeholder: Option<Player>,
    pub players: Vec<Player>,
    pub shots: Vec<Shot>,
    pub asteroids: Vec<Asteroid>,
    pub powerups: Vec<PowerUp>,
    pub ufos: Vec<Ufo>,
    pub ufo_shots: Vec<UfoShot>,
    pub lasers: Vec<LaserBeam>,
    pub pickup_flashes: Vec<PickupFlash>,
    pub volatile_flashes: Vec<VolatileFlash>,
    pub lightning_flashes: Vec<LightningFlash>,
    pub particles: Vec<Particle>,
    pub particle_next: usize,
    pub stars: Vec<Star>,
    pub camera: Vec2,
    pub spawn_timer: f64,
    pub gameplay_timer: f64,
    pub ufo_spawn_enabled: bool,
    pub ufo_next_spawn: f64,
    pub combo_count: u32,
    pub combo_timer: f64,
    pub combo_last_milestone: u32,
    pub banner: Option<Banner>,
    pub time: f64,
    pub difficulty_timer: f64,
    pub difficulty_level: u32,
    pub asteroid_speed_multiplier: f64,
    pub asteroid_spawn_rate: f64,
    pub start_cooldown: f64,
    pub slow_motion: Timed,
    pub screen_shake: f64,
    pub screen_shake_cooldown: f64,
    pub spark_timers: Vec<f64>,
    pub retry_delay: f64,
    pub events: Vec<SimEvent>,
    laser_hits_ufos: bool,
    spawn: SpawnPolicy,
    ship_kill_points: i64,
    revives: bool,
    pub presentation: bool,
    next_uid: u32,
    online_spawns: [Vec2; ONLINE_SPAWN_COUNT],
    // scratch buffers, reused every step
    hazards: Vec<(Vec2, f64)>,
}

impl GameSim {
    pub fn new(o: &SimOptions) -> GameSim {
        let config = o.config.resolve();
        let shared = config.shared_lives;
        let lives = if shared { SHARED_LIVES_POOL } else { PLAYER_LIVES };
        let (placeholder, players) = if o.dynamic_roster {
            (Some(Player::new(PLAYER_START_X, PLAYER_START_Y, 0, 1.0, 0)), Vec::new())
        } else if config.player_count == 1 {
            (None, vec![Player::new(PLAYER_START_X, PLAYER_START_Y, 1, config.speed[0], PLAYER_LIVES)])
        } else {
            let [s1, s2] = PLAYER_SPAWNS;
            (None, vec![Player::new(s1.0, s1.1, 1, config.speed[0], lives), Player::new(s2.0, s2.1, 2, config.speed[1], lives)])
        };
        let mut rng = Rng::new(o.seed);
        let stars = make_stars(&mut rng);
        let spark_timers = vec![0.0; players.len()];
        let online_spawns = std::array::from_fn(|i| {
            let angle = (m::PI * 2.0 * i as f64) / 8.0 + m::PI / 8.0;
            v2(
                m::round(SCREEN_WIDTH / 2.0 + m::cos(angle) * SCREEN_WIDTH * 0.3),
                m::round(SCREEN_HEIGHT / 2.0 + m::sin(angle) * SCREEN_HEIGHT * 0.3),
            )
        });
        GameSim {
            rng,
            config,
            game_over: false,
            game_over_reason: None,
            placeholder,
            players,
            shots: Vec::with_capacity(64),
            asteroids: Vec::with_capacity(64),
            powerups: Vec::new(),
            ufos: Vec::new(),
            ufo_shots: Vec::new(),
            lasers: Vec::new(),
            pickup_flashes: Vec::new(),
            volatile_flashes: Vec::new(),
            lightning_flashes: Vec::new(),
            particles: vec![Particle { max_life: 0.5, size: 3.0, ..Default::default() }; PARTICLE_MAX],
            particle_next: 0,
            stars,
            camera: v2(0.0, 0.0),
            spawn_timer: 0.0,
            gameplay_timer: 0.0,
            ufo_spawn_enabled: o.ufos,
            ufo_next_spawn: UFO_CONTINUOUS_SPAWN_TIME,
            combo_count: 0,
            combo_timer: 0.0,
            combo_last_milestone: 0,
            banner: None,
            time: 0.0,
            difficulty_timer: 0.0,
            difficulty_level: 0,
            asteroid_speed_multiplier: 1.0,
            asteroid_spawn_rate: ASTEROID_SPAWN_RATE,
            start_cooldown: o.start_cooldown.unwrap_or(GAME_START_COOLDOWN),
            slow_motion: OFF,
            screen_shake: 0.0,
            screen_shake_cooldown: 0.0,
            spark_timers,
            retry_delay: 0.0,
            events: Vec::with_capacity(32),
            laser_hits_ufos: o.laser_hits_ufos,
            spawn: o.spawn,
            ship_kill_points: o.ship_kill_points,
            revives: o.revives,
            presentation: o.presentation,
            next_uid: 1,
            online_spawns,
            hazards: Vec::new(),
        }
    }

    pub fn total_score(&self) -> i64 {
        self.players.iter().map(|p| p.score).sum()
    }

    /// `sim.player`: Player 1 in a fixed roster.
    pub fn player(&self) -> &Player {
        self.players.first().or(self.placeholder.as_ref()).expect("a fixed roster always has Player 1")
    }

    pub fn player_index(&self, number: u32) -> Option<usize> {
        self.players.iter().position(|p| p.number == number)
    }

    fn uid(&mut self) -> u32 {
        let id = self.next_uid;
        self.next_uid += 1;
        id
    }

    /// `addPlayer` (online rooms).
    pub fn add_player(&mut self, number: u32) -> Result<(), String> {
        if number < 1 {
            return Err(format!("invalid player number {number}"));
        }
        if self.players.iter().any(|p| p.number == number) {
            return Err(format!("player {number} is already in the run"));
        }
        let mut player = Player::new(0.0, 0.0, number, 1.0, PLAYER_LIVES);
        let spawn = self.spawn_for(&player, None);
        respawn_player(&mut player, spawn);
        self.players.push(player);
        self.spark_timers.push(0.0);
        Ok(())
    }

    /// `removePlayer` (online rooms).
    pub fn remove_player(&mut self, number: u32) -> &[SimEvent] {
        self.events.clear();
        if let Some(index) = self.player_index(number) {
            self.players.remove(index);
            self.spark_timers.remove(index);
            if !self.game_over && !self.players.is_empty() && self.players.iter().all(|p| p.lives <= 0) {
                self.trigger_game_over(GameOverReason::AllEliminated);
            }
        }
        &self.events
    }

    /// `stepAll`.
    pub fn step_all(&mut self, frame_dt: f64, inputs: &[Slot], earlier: Option<&[Slot]>) -> &[SimEvent] {
        self.events.clear();
        let dt = m::min(m::max(frame_dt, 0.0), MAX_FRAME_DT);
        if dt == 0.0 {
            return &self.events;
        }
        let steps = (dt / MAX_SUBSTEP_DT).ceil() as u32;
        let sub = dt / steps as f64;
        for i in 0..steps {
            if !self.game_over {
                self.substep(sub, inputs, if i == 0 { earlier } else { None });
            } else {
                self.step_game_over(sub);
            }
        }
        &self.events
    }

    /// `step(dt, input, input2)`: the local game's one- or two-player step.
    pub fn step(&mut self, frame_dt: f64, input: &PlayerInput) -> &[SimEvent] {
        let inputs = [Slot::Cmd(*input), Slot::Cmd(NO_INPUT)];
        self.step_all(frame_dt, &inputs, None)
    }

    fn step_game_over(&mut self, dt: f64) {
        self.retry_delay = m::max(0.0, self.retry_delay - dt);
        self.update_particles(dt);
        self.update_volatile_flashes(dt);
    }

    fn substep(&mut self, dt: f64, inputs: &[Slot], earlier: Option<&[Slot]>) {
        self.update_timers(dt);
        self.update_difficulty();
        if let Some(earlier) = earlier {
            self.update_players(dt, earlier, true);
        }
        self.update_players(dt, inputs, false);
        self.update_entities(dt);
        self.scroll_starfield(dt);
        self.process_collisions(dt);
        self.update_particles(dt);
        self.shots.retain(|s| s.alive);
        self.ufo_shots.retain(|s| s.alive);
        self.ufos.retain(|u| u.alive);
        self.asteroids.retain(|a| a.alive);
        self.powerups.retain(|p| p.alive);
    }

    fn update_timers(&mut self, dt: f64) {
        self.update_volatile_flashes(dt);
        if self.start_cooldown > 0.0 {
            self.start_cooldown -= dt;
        }
        self.time += dt;
        self.difficulty_timer += dt;
        // tickCombo
        if self.combo_timer > 0.0 {
            self.combo_timer -= dt;
            if self.combo_timer <= 0.0 {
                self.combo_count = 0;
                self.combo_timer = 0.0;
                self.combo_last_milestone = 0;
            }
        }
        if let Some(b) = &mut self.banner {
            b.timer -= dt;
            if b.timer <= 0.0 {
                self.banner = None;
            }
        }
        if self.slow_motion.active {
            self.slow_motion.timer -= dt;
            if self.slow_motion.timer <= 0.0 {
                self.slow_motion.active = false;
            }
        }
        if self.screen_shake > 0.0 {
            self.screen_shake = m::max(0.0, self.screen_shake - SCREEN_SHAKE_DECAY * dt);
        }
        if self.screen_shake_cooldown > 0.0 {
            self.screen_shake_cooldown -= dt;
        }
        for t in self.spark_timers.iter_mut() {
            if *t > 0.0 {
                *t -= dt;
            }
        }
        for f in self.pickup_flashes.iter_mut() {
            f.age += dt;
        }
        self.pickup_flashes.retain(|f| f.age < PICKUP_FLASH_DURATION);
    }

    fn update_difficulty(&mut self) {
        if self.difficulty_timer >= DIFFICULTY_INCREASE_INTERVAL {
            self.difficulty_timer = 0.0;
            self.difficulty_level += 1;
            self.asteroid_speed_multiplier += DIFFICULTY_SPEED_INCREMENT;
            self.asteroid_spawn_rate = m::max(self.asteroid_spawn_rate - DIFFICULTY_SPAWN_RATE_INCREMENT, DIFFICULTY_SPAWN_RATE_MIN);
        }
    }

    /// `updatePlayers`. `only`: the catch-up pass, for ships with a (non-null) entry only.
    fn update_players(&mut self, dt: f64, inputs: &[Slot], only: bool) {
        for index in 0..self.players.len() {
            let slot = inputs.get(index).copied().unwrap_or(Slot::Missing);
            if only && !matches!(slot, Slot::Cmd(_)) {
                continue;
            }
            let input = match slot {
                Slot::Cmd(i) => i,
                _ => NO_INPUT,
            };
            let start_cooldown = self.start_cooldown;
            let p = &mut self.players[index];
            if p.lives <= 0 {
                p.laser.key_held = input.laser;
                p.boost.key_held = input.boost;
                continue;
            }
            p.can_shoot = start_cooldown <= 0.0;
            let mut shots_out: [Option<Shot>; 3] = [None, None, None];
            let mut laser_out: Option<LaserBeam> = None;
            let r = update_player(p, &input, dt, !only, slot != Slot::Null, &mut shots_out, &mut laser_out);
            let number = p.number;
            if r.shots > 0 {
                for s in shots_out.iter_mut().take(r.shots as usize) {
                    self.shots.push(s.take().unwrap());
                }
                self.events.push(SimEvent::ShotFired { player: number });
            }
            if let Some(l) = laser_out {
                debug_assert!(r.laser);
                self.lasers.push(l);
                self.events.push(SimEvent::LaserFired { player: number });
            }
            if r.boost_started {
                self.events.push(SimEvent::BoostStarted { player: number });
            }
            if let Some((pos, dir)) = r.bounce {
                self.add_screen_shake(BOUNDARY_SHAKE_AMOUNT);
                if self.spark_timers.get(index).copied().unwrap_or(0.0) <= 0.0 {
                    self.spark_timers[index] = BOUNDARY_SPARK_INTERVAL;
                    for _ in 0..BOUNDARY_PARTICLE_COUNT {
                        let d = rotate(dir, self.rng.uniform(-30.0, 30.0));
                        let speed = PARTICLE_SPEED * 0.8;
                        self.emit(pos.x, pos.y, v2(d.x * speed, d.y * speed));
                    }
                    self.events.push(SimEvent::WallBounce);
                }
            }
            if let Some((pos, dir)) = r.exhaust {
                let spread = EXHAUST_PARTICLE_SPREAD / 2.0;
                let d = rotate(dir, self.rng.uniform(-spread, spread));
                self.emit(pos.x, pos.y, v2(d.x * EXHAUST_PARTICLE_SPEED, d.y * EXHAUST_PARTICLE_SPEED));
            }
        }
    }

    fn scroll_starfield(&mut self, dt: f64) {
        let mut n = 0usize;
        let (mut x, mut y) = (0.0, 0.0);
        for p in self.players.iter().filter(|p| p.lives > 0) {
            x += p.motion.x;
            n += 1;
        }
        if n == 0 {
            return;
        }
        for p in self.players.iter().filter(|p| p.lives > 0) {
            y += p.motion.y;
        }
        if !self.presentation {
            return;
        }
        let (x, y) = (x / n as f64, y / n as f64);
        self.camera.x += (x * dt) * 1.0;
        self.camera.y += (y * dt) * 1.0;
    }

    fn update_entities(&mut self, dt: f64) {
        // updateSpawner
        self.gameplay_timer += dt;
        self.spawn_timer += dt;
        if self.spawn_timer > self.asteroid_spawn_rate {
            self.spawn_timer = 0.0;
            let a = self.spawn_edge_asteroid();
            self.asteroids.push(a);
        }
        // updateUfoSpawner
        if self.ufo_spawn_enabled && self.gameplay_timer >= self.ufo_next_spawn {
            self.ufo_next_spawn = self.gameplay_timer + UFO_CONTINUOUS_RESPAWN_TIME;
            if self.ufos.len() < UFO_MAX_ACTIVE {
                let mut chance = 0.0;
                for (level, c) in UFO_SMALL_PROGRESSION {
                    if self.difficulty_level >= level {
                        chance = c;
                    }
                }
                let kind = if chance > 0.0 && self.rng.next() < chance { UfoType::Small } else { UfoType::Large };
                let edge = self.rng.pick(4);
                let t = self.rng.uniform(UFO_SPAWN_EDGE_MIN, UFO_SPAWN_EDGE_MAX);
                let at = edge_point(edge, t);
                let ufo = self.create_ufo(at.x, at.y, kind);
                self.ufos.push(ufo);
                self.events.push(SimEvent::UfoSpawned { kind });
            }
        }
        for s in self.shots.iter_mut() {
            s.position.x += s.velocity.x * dt;
            s.position.y += s.velocity.y * dt;
            if outside(s.position, SHOT_CULL_MARGIN) {
                s.alive = false;
            }
        }
        for s in self.ufo_shots.iter_mut() {
            s.position.x += s.velocity.x * dt;
            s.position.y += s.velocity.y * dt;
            if outside(s.position, SHOT_CULL_MARGIN) {
                s.alive = false;
            }
        }
        let base_dt = dt * self.asteroid_speed_multiplier;
        let asteroid_dt = if self.slow_motion.active { base_dt * SLOW_MOTION_FACTOR } else { base_dt };
        let count = self.asteroids.len();
        for i in 0..count {
            self.update_asteroid(i, asteroid_dt, dt);
        }
        for p in self.powerups.iter_mut() {
            p.position.x += p.velocity.x * dt;
            p.position.y += p.velocity.y * dt;
            p.lifetime -= dt;
            if p.lifetime <= 0.0 {
                p.alive = false;
            }
            if p.position.x < 0.0 {
                p.position.x = SCREEN_WIDTH;
            } else if p.position.x > SCREEN_WIDTH {
                p.position.x = 0.0;
            }
            if p.position.y < 0.0 {
                p.position.y = SCREEN_HEIGHT;
            } else if p.position.y > SCREEN_HEIGHT {
                p.position.y = 0.0;
            }
        }
        for i in 0..self.ufos.len() {
            let target = self.target_for(self.ufos[i].position);
            if let Some(shot) = self.update_ufo(i, dt, target) {
                self.ufo_shots.push(shot);
                self.events.push(SimEvent::UfoFired { kind: self.ufos[i].kind });
            }
        }
    }

    /// `spawnEdgeAsteroid`.
    fn spawn_edge_asteroid(&mut self) -> Asteroid {
        let edge = self.rng.pick(4);
        let speed = self.rng.randint(40.0, 100.0);
        let dir = edge_direction(edge);
        let velocity = rotate(v2(dir.x * speed, dir.y * speed), self.rng.randint(-30.0, 30.0));
        let position = edge_point(edge, self.rng.uniform(0.0, 1.0));
        let kind = self.rng.randint(1.0, ASTEROID_KINDS);
        let archetype = self.choose_archetype();
        self.create_asteroid(position.x, position.y, ASTEROID_MIN_RADIUS * kind, archetype, velocity)
    }

    fn choose_archetype(&mut self) -> Archetype {
        let mut available = [Archetype::Standard; 3];
        let mut n = 0;
        for (i, a) in ARCHETYPE_LIST.iter().enumerate() {
            if ARCHETYPE_WEIGHTS[i] > 0.0 && self.gameplay_timer >= ARCHETYPE_UNLOCKS[i] {
                available[n] = *a;
                n += 1;
            }
        }
        if n == 0 {
            n = 1;
        }
        let mut total = 0.0;
        for a in &available[..n] {
            total += ARCHETYPE_WEIGHTS[*a as usize];
        }
        let roll = self.rng.uniform(0.0, total);
        let mut running = 0.0;
        for a in &available[..n] {
            running += ARCHETYPE_WEIGHTS[*a as usize];
            if roll <= running {
                return *a;
            }
        }
        available[n - 1]
    }

    fn create_asteroid(&mut self, x: f64, y: f64, radius: f64, archetype: Archetype, velocity: Vec2) -> Asteroid {
        let hp = ARCHETYPES[archetype as usize].0;
        Asteroid {
            uid: self.uid(),
            net_id: 0,
            position: v2(x, y),
            velocity,
            radius,
            archetype,
            size: if radius >= 50.0 {
                Size::Large
            } else if radius >= 30.0 {
                Size::Medium
            } else {
                Size::Small
            },
            max_hit_points: hp,
            hit_points: hp,
            dying: false,
            death_timer: 0.0,
            death_timer_real: 0.0,
            hit_flash_timer: 0.0,
            shake_offset: v2(0.0, 0.0),
            alive: true,
        }
    }

    /// `updateAsteroid`; children are appended (after the caller's loop bound, as the TypeScript pushes them after its loop).
    fn update_asteroid(&mut self, i: usize, dt: f64, real_dt: f64) {
        let a = &mut self.asteroids[i];
        if a.hit_flash_timer > 0.0 {
            a.hit_flash_timer = m::max(0.0, a.hit_flash_timer - dt);
        }
        if a.dying {
            a.death_timer += dt;
            a.death_timer_real += real_dt;
            let x = self.rng.uniform(-ASTEROID_SHAKE_INTENSITY, ASTEROID_SHAKE_INTENSITY);
            let y = self.rng.uniform(-ASTEROID_SHAKE_INTENSITY, ASTEROID_SHAKE_INTENSITY);
            let a = &mut self.asteroids[i];
            a.shake_offset = v2(x, y);
            if a.death_timer >= ASTEROID_DEATH_DURATION || a.death_timer_real >= ASTEROID_DEATH_DURATION_MAX {
                a.alive = false;
                // spawnChildren
                if a.radius <= ASTEROID_MIN_RADIUS {
                    return;
                }
                let (velocity, position, radius, archetype) = (a.velocity, a.position, a.radius, a.archetype);
                let spread = self.rng.uniform(20.0, 50.0);
                let v1 = rotate(velocity, spread);
                let v2_ = rotate(velocity, -spread);
                let new_radius = radius - ASTEROID_MIN_RADIUS;
                let offset = new_radius * 1.5;
                let o1 = normalize(v1);
                let o2 = normalize(v2_);
                let child_arch = if archetype == Archetype::Armored { Archetype::Standard } else { archetype };
                let c1 = self.create_asteroid(
                    position.x + o1.x * offset,
                    position.y + o1.y * offset,
                    new_radius,
                    child_arch,
                    v2(v1.x * 1.2, v1.y * 1.2),
                );
                let c2 = self.create_asteroid(
                    position.x + o2.x * offset,
                    position.y + o2.y * offset,
                    new_radius,
                    child_arch,
                    v2(v2_.x * 1.2, v2_.y * 1.2),
                );
                self.asteroids.push(c1);
                self.asteroids.push(c2);
            }
            return;
        }
        a.position.x += a.velocity.x * dt;
        a.position.y += a.velocity.y * dt;
        if a.position.x < -a.radius
            || a.position.x > SCREEN_WIDTH + a.radius
            || a.position.y < -a.radius
            || a.position.y > SCREEN_HEIGHT + a.radius
        {
            a.alive = false;
        }
    }

    /// `createUfo`.
    fn create_ufo(&mut self, x: f64, y: f64, kind: UfoType) -> Ufo {
        let (radius, speed, shoot_cooldown, accuracy, _) = UFO_STATS[kind as usize];
        let interval = self.rng.uniform(UFO_DIRECTION_CHANGE_MIN, UFO_DIRECTION_CHANGE_MAX);
        let mut ufo = Ufo {
            uid: self.uid(),
            net_id: 0,
            kind,
            position: v2(x, y),
            velocity: v2(0.0, 0.0),
            target_velocity: v2(0.0, 0.0),
            radius,
            speed,
            shoot_cooldown,
            accuracy,
            movement_timer: 0.0,
            direction_change_interval: interval,
            shoot_timer: 0.0,
            blink_timer: 0.0,
            blink_state: false,
            alive: true,
            contact_grace: vec![0.0, 0.0],
        };
        choose_heading(&mut ufo, &mut self.rng);
        ufo.shoot_timer = self.rng.uniform(UFO_FIRST_SHOT_MIN, UFO_FIRST_SHOT_MAX);
        ufo
    }

    /// `spawnUfo` (tests and the lab place UFOs directly).
    pub fn spawn_ufo(&mut self, kind: UfoType, x: f64, y: f64) {
        let ufo = self.create_ufo(x, y, kind);
        self.ufos.push(ufo);
        self.events.push(SimEvent::UfoSpawned { kind });
    }

    /// `updateUfo`.
    fn update_ufo(&mut self, i: usize, dt: f64, target: Option<Vec2>) -> Option<UfoShot> {
        let rng = &mut self.rng;
        let ufo = &mut self.ufos[i];
        ufo.movement_timer += dt;
        if ufo.movement_timer >= ufo.direction_change_interval {
            ufo.movement_timer = 0.0;
            ufo.direction_change_interval = rng.uniform(UFO_DIRECTION_CHANGE_MIN, UFO_DIRECTION_CHANGE_MAX);
            choose_heading(ufo, rng);
        }
        let ease = 1.0 - m::exp(-UFO_VELOCITY_EASE_RATE * dt);
        ufo.velocity.x += (ufo.target_velocity.x - ufo.velocity.x) * ease;
        ufo.velocity.y += (ufo.target_velocity.y - ufo.velocity.y) * ease;
        let p = &mut ufo.position;
        p.x += ufo.velocity.x * dt;
        p.y += ufo.velocity.y * dt;
        if p.x < -ufo.radius {
            p.x = SCREEN_WIDTH + ufo.radius;
        } else if p.x > SCREEN_WIDTH + ufo.radius {
            p.x = -ufo.radius;
        }
        if p.y < -ufo.radius {
            p.y = SCREEN_HEIGHT + ufo.radius;
        } else if p.y > SCREEN_HEIGHT + ufo.radius {
            p.y = -ufo.radius;
        }
        let mut shot = None;
        ufo.shoot_timer -= dt;
        if ufo.shoot_timer <= 0.0 {
            ufo.shoot_timer = ufo.shoot_cooldown;
            let aim_at = match target {
                Some(t) => t,
                None => {
                    let x = rng.uniform(0.0, SCREEN_WIDTH);
                    let y = rng.uniform(0.0, SCREEN_HEIGHT);
                    v2(x, y)
                }
            };
            let from = ufo.position;
            // aimAngle
            let dx = aim_at.x - from.x;
            let dy = aim_at.y - from.y;
            let angle = if dx == 0.0 && dy == 0.0 {
                rng.uniform(0.0, 360.0)
            } else {
                let to_target = (m::atan2(dy, dx) * 180.0) / m::PI - 90.0;
                let max_dev = 180.0 * (1.0 - ufo.accuracy);
                to_target + rng.uniform(-max_dev, max_dev)
            };
            let d = forward(angle);
            shot = Some(UfoShot {
                net_id: 0,
                position: from,
                velocity: v2(d.x * UFO_SHOT_SPEED, d.y * UFO_SHOT_SPEED),
                radius: UFO_SHOT_RADIUS,
                alive: true,
            });
        }
        ufo.blink_timer += dt;
        if ufo.blink_timer >= UFO_BLINK_INTERVAL {
            ufo.blink_timer = 0.0;
            ufo.blink_state = !ufo.blink_state;
        }
        shot
    }

    /// `targetFor`: the nearest living, unprotected ship (Player 1 on a tie).
    fn target_for(&self, from: Vec2) -> Option<Vec2> {
        let mut best = None;
        let mut best_d = f64::INFINITY;
        for p in &self.players {
            if p.lives <= 0 || p.is_respawning {
                continue;
            }
            let d = sq(p.position.x - from.x) + sq(p.position.y - from.y);
            if d < best_d {
                best = Some(p.position);
                best_d = d;
            }
        }
        best
    }

    fn revive_on_field(&self) -> bool {
        self.powerups.iter().any(|p| p.alive && p.kind == PowerType::Revive)
    }

    /// `reviveEligible`.
    fn revive_eligible(&self) -> bool {
        if !self.revives || self.players.len() < 2 || self.config.shared_lives || self.revive_on_field() {
            return false;
        }
        self.players.iter().any(|p| p.lives <= 0) && self.players.iter().any(|p| p.lives > 0)
    }

    // --- collisions -----------------------------------------------------------------------------------------------------------

    fn process_collisions(&mut self, dt: f64) {
        if !self.collide_players_with_asteroids() {
            return;
        }
        self.collide_shots_with_asteroids();
        self.collide_lasers_with_targets(dt);
        self.collide_shots_with_ufos();
        if !self.collide_players_with_ufos(dt) {
            return;
        }
        if !self.collide_ufo_shots_with_players() {
            return;
        }
        self.collect_powerups();
        if self.players.len() > 1 && self.config.friendly_fire {
            self.collide_friendly_fire();
        }
    }

    fn nearest_overlapping_player(&self, pos: Vec2, radius: f64) -> Option<usize> {
        let mut best = None;
        let mut best_d = f64::INFINITY;
        for (i, p) in self.players.iter().enumerate() {
            if p.lives <= 0 || !overlap(p.position, p.radius, pos, radius) {
                continue;
            }
            let d = sq(p.position.x - pos.x) + sq(p.position.y - pos.y);
            if d < best_d {
                best = Some(i);
                best_d = d;
            }
        }
        best
    }

    fn hurt(&mut self, player: usize, source: HitSource, by: Option<usize>) -> Damage {
        let p = &mut self.players[player];
        // takeDamage
        if p.is_respawning {
            return Damage::Invulnerable;
        }
        if p.shield_active {
            p.shield_active = false;
            return Damage::Shield;
        }
        p.lives -= 1;
        let paid = match by {
            Some(b) if b != player && self.ship_kill_points > 0 => Some(b),
            _ => None,
        };
        if let Some(b) = paid {
            self.players[b].score += self.ship_kill_points;
        }
        if self.after_life_lost(player, source, paid) {
            Damage::LifeLost
        } else {
            Damage::GameOver
        }
    }

    fn after_life_lost(&mut self, player: usize, source: HitSource, paid: Option<usize>) -> bool {
        let lives = self.players[player].lives;
        if self.config.shared_lives {
            for p in self.players.iter_mut() {
                p.lives = lives;
            }
        }
        let number = self.players[player].number;
        let by = paid.map(|b| self.players[b].number);
        self.events.push(SimEvent::PlayerHit { lives_left: lives, source, player: number, by });
        if lives > 0 {
            let spawn = self.spawn_for(&self.players[player], Some(player));
            respawn_player(&mut self.players[player], spawn);
            return true;
        }
        for p in self.players.iter_mut() {
            if p.lives <= 0 {
                eliminate_player(p);
            }
        }
        if self.players.iter().any(|p| p.lives > 0) {
            self.events.push(SimEvent::PlayerEliminated { player: number });
            return true;
        }
        self.trigger_game_over(if self.config.shared_lives { GameOverReason::SharedLivesExhausted } else { GameOverReason::AllEliminated });
        false
    }

    /// `spawnFor`. `index`: the ship's place in `players`, or None for a ship not yet added.
    fn spawn_for(&self, player: &Player, index: Option<usize>) -> Vec2 {
        match self.spawn {
            SpawnPolicy::Classic => {
                let (x, y) = PLAYER_SPAWNS.get((player.number as usize).wrapping_sub(1)).copied().unwrap_or(PLAYER_SPAWNS[0]);
                v2(x, y)
            }
            SpawnPolicy::OnlineSafest => self.safest_spawn(player.number, index),
        }
    }

    /// src/net/server/room.ts `safestSpawn`.
    fn safest_spawn(&self, number: u32, _index: Option<usize>) -> Vec2 {
        let mut best = self.online_spawns[0];
        let mut best_clearance = f64::NEG_INFINITY;
        for spot in self.online_spawns {
            let mut clearance = f64::INFINITY;
            let mut consider = |pos: Vec2, radius: f64| {
                clearance = m::min(clearance, m::hypot(pos.x - spot.x, pos.y - spot.y) - radius - PLAYER_RADIUS);
            };
            for a in self.asteroids.iter().filter(|a| a.alive && !a.dying) {
                consider(a.position, a.radius);
            }
            for u in self.ufos.iter().filter(|u| u.alive) {
                consider(u.position, u.radius);
            }
            for s in self.ufo_shots.iter().filter(|s| s.alive) {
                consider(s.position, s.radius);
            }
            for p in self.players.iter().filter(|p| p.number != number && p.lives > 0) {
                consider(p.position, p.radius);
            }
            if clearance > best_clearance {
                best = spot;
                best_clearance = clearance;
            }
        }
        v2(best.x, best.y)
    }

    fn collide_players_with_asteroids(&mut self) -> bool {
        for i in 0..self.asteroids.len() {
            let a = &self.asteroids[i];
            if !a.alive || a.dying {
                continue;
            }
            let Some(player) = self.nearest_overlapping_player(a.position, a.radius) else { continue };
            if self.players[player].boost.active {
                self.hit_asteroid(i, Some(player), None, 0);
                continue;
            }
            if self.hurt(player, HitSource::Asteroid, None) == Damage::GameOver {
                return false;
            }
            self.destroy_without_score(i, 0.5);
        }
        true
    }

    fn collide_shots_with_asteroids(&mut self) {
        for s in 0..self.shots.len() {
            if !self.shots[s].alive {
                continue;
            }
            let (pos, radius) = (self.shots[s].position, self.shots[s].radius);
            for a in 0..self.asteroids.len() {
                let ast = &self.asteroids[a];
                if !ast.alive || ast.dying || !overlap(pos, radius, ast.position, ast.radius) {
                    continue;
                }
                self.shots[s].alive = false;
                let owner = self.player_index(self.shots[s].owner);
                self.hit_asteroid(a, owner, None, 0);
                if self.shots[s].charged {
                    if let Some(o) = owner {
                        self.chain_lightning(a, o);
                    }
                }
                break;
            }
        }
        for s in 0..self.ufo_shots.len() {
            if !self.ufo_shots[s].alive {
                continue;
            }
            let (pos, radius) = (self.ufo_shots[s].position, self.ufo_shots[s].radius);
            for a in 0..self.asteroids.len() {
                let ast = &self.asteroids[a];
                if !ast.alive || ast.dying || !overlap(pos, radius, ast.position, ast.radius) {
                    continue;
                }
                self.hit_asteroid(a, None, None, 0);
                self.ufo_shots[s].alive = false;
                break;
            }
        }
    }

    fn collide_lasers_with_targets(&mut self, dt: f64) {
        let mut lasers = std::mem::take(&mut self.lasers);
        lasers.retain_mut(|l| {
            l.timer += dt;
            l.timer < l.lifetime
        });
        for l in 0..lasers.len() {
            let owner = self.player_index(lasers[l].owner);
            for a in 0..self.asteroids.len() {
                let ast = &self.asteroids[a];
                if !ast.alive || ast.dying {
                    continue;
                }
                if laser_hits(&mut lasers[l], ast.uid as u64, ast.position, ast.radius) {
                    self.hit_asteroid(a, owner, None, 0);
                }
            }
            if self.laser_hits_ufos {
                for u in 0..self.ufos.len() {
                    let ufo = &self.ufos[u];
                    if ufo.alive && laser_hits(&mut lasers[l], (1u64 << 32) | ufo.uid as u64, ufo.position, ufo.radius) {
                        self.destroy_ufo(u, owner);
                    }
                }
            }
        }
        // Nothing above adds lasers (only a game over clears them, and these collisions cannot end the game).
        debug_assert!(self.lasers.is_empty());
        self.lasers = lasers;
    }

    fn collide_shots_with_ufos(&mut self) {
        for u in 0..self.ufos.len() {
            if !self.ufos[u].alive {
                continue;
            }
            for s in 0..self.shots.len() {
                let (ufo, shot) = (&self.ufos[u], &self.shots[s]);
                if !shot.alive || !overlap(ufo.position, ufo.radius, shot.position, shot.radius) {
                    continue;
                }
                let owner = self.player_index(shot.owner);
                self.destroy_ufo(u, owner);
                self.shots[s].alive = false;
                break;
            }
        }
    }

    fn collide_players_with_ufos(&mut self, dt: f64) -> bool {
        for u in 0..self.ufos.len() {
            for pi in 0..self.players.len() {
                if !self.ufos[u].alive {
                    break;
                }
                let (p, ufo) = (&self.players[pi], &self.ufos[u]);
                let slot = (p.number as usize).wrapping_sub(1);
                if p.lives <= 0 || !overlap(p.position, p.radius, ufo.position, ufo.radius) {
                    set_grace(&mut self.ufos[u], slot, 0.0);
                    continue;
                }
                if p.boost.active {
                    self.destroy_ufo(u, Some(pi));
                    continue;
                }
                let grace = ufo.contact_grace.get(slot).copied().unwrap_or(0.0);
                if grace > 0.0 {
                    set_grace(&mut self.ufos[u], slot, grace - dt);
                    continue;
                }
                match self.hurt(pi, HitSource::Ufo, None) {
                    Damage::GameOver => return false,
                    Damage::Shield => set_grace(&mut self.ufos[u], slot, UFO_SHIELD_CONTACT_GRACE),
                    _ => {}
                }
            }
        }
        true
    }

    fn collide_ufo_shots_with_players(&mut self) -> bool {
        for s in 0..self.ufo_shots.len() {
            let shot = &self.ufo_shots[s];
            if !shot.alive {
                continue;
            }
            let Some(player) = self.nearest_overlapping_player(shot.position, shot.radius) else { continue };
            self.ufo_shots[s].alive = false;
            if self.hurt(player, HitSource::UfoShot, None) == Damage::GameOver {
                return false;
            }
        }
        true
    }

    fn collect_powerups(&mut self) {
        for i in 0..self.powerups.len() {
            let pu = &self.powerups[i];
            if !pu.alive {
                continue;
            }
            let Some(collector) =
                self.players.iter().position(|p| p.lives > 0 && overlap(p.position, p.radius, pu.position, pu.radius))
            else {
                continue;
            };
            let (kind, position) = (pu.kind, pu.position);
            self.powerups[i].alive = false;
            self.apply_powerup(kind, collector);
            self.pickup_flashes.push(PickupFlash { position, kind, age: 0.0 });
            self.events.push(SimEvent::PowerupCollected { kind, player: self.players[collector].number });
        }
    }

    fn apply_powerup(&mut self, kind: PowerType, player: usize) {
        let p = &mut self.players[player];
        match kind {
            PowerType::ChainLightning => p.chain_lightning = Timed { active: true, timer: CHAIN_LIGHTNING_DURATION },
            PowerType::MegaPower => {
                p.mega_power = Timed { active: true, timer: MEGA_POWER_DURATION };
                p.rapid_fire = Timed { active: true, timer: MEGA_POWER_DURATION };
                p.multi_shot = Timed { active: true, timer: MEGA_POWER_DURATION };
                p.shield_active = true;
                self.slow_motion = Timed { active: true, timer: MEGA_POWER_DURATION };
            }
            PowerType::RapidFire => p.rapid_fire = Timed { active: true, timer: RAPID_FIRE_DURATION },
            PowerType::MultiShot => p.multi_shot = Timed { active: true, timer: MULTI_SHOT_DURATION },
            PowerType::Shield => p.shield_active = true,
            PowerType::SlowMotion => self.slow_motion = Timed { active: true, timer: SLOW_MOTION_DURATION },
            PowerType::Revive => self.revive_teammate(player),
        }
    }

    fn revive_teammate(&mut self, collector: usize) {
        if self.config.shared_lives {
            return;
        }
        let Some(downed) = self.players.iter().enumerate().position(|(i, p)| i != collector && p.lives <= 0) else { return };
        self.players[downed].lives = REVIVE_LIVES;
        let spawn = self.spawn_for(&self.players[downed], Some(downed));
        respawn_player(&mut self.players[downed], spawn);
        self.pickup_flashes.push(PickupFlash { position: spawn, kind: PowerType::Revive, age: 0.0 });
        let (player, by) = (self.players[downed].number, self.players[collector].number);
        self.events.push(SimEvent::PlayerRevived { player, by });
    }

    fn collide_friendly_fire(&mut self) -> bool {
        for s in 0..self.shots.len() {
            if !self.shots[s].alive {
                continue;
            }
            for pi in 0..self.players.len() {
                let (shot, p) = (&self.shots[s], &self.players[pi]);
                if p.number == shot.owner || p.lives <= 0 {
                    continue;
                }
                if !overlap(p.position, p.radius, shot.position, shot.radius) {
                    continue;
                }
                let owner = self.player_index(shot.owner);
                self.shots[s].alive = false;
                if self.hurt(pi, HitSource::FriendlyShot, owner) == Damage::GameOver {
                    return false;
                }
                break;
            }
        }
        for l in 0..self.lasers.len() {
            for pi in 0..self.players.len() {
                let (laser, p) = (&self.lasers[l], &self.players[pi]);
                if p.number == laser.owner || p.lives <= 0 {
                    continue;
                }
                let (id, pos, radius) = ((2u64 << 32) | p.number as u64, p.position, p.radius);
                let hit = laser_hits(&mut self.lasers[l], id, pos, radius);
                if hit {
                    let owner = self.player_index(self.lasers[l].owner);
                    if self.hurt(pi, HitSource::FriendlyLaser, owner) == Damage::GameOver {
                        return false;
                    }
                }
            }
        }
        true
    }

    /// `hitAsteroid`. `blasts`: the pending volatile chain this hit belongs to (None starts a new one).
    fn hit_asteroid(&mut self, i: usize, scorer: Option<usize>, blasts: Option<&mut Vec<Blast>>, depth: u32) {
        let a = &mut self.asteroids[i];
        if !a.alive || a.dying {
            return;
        }
        // takeHit
        a.hit_points -= 1;
        if a.hit_points > 0 {
            a.hit_flash_timer = ASTEROID_ARMORED_HIT_FLASH_DURATION;
            let position = a.position;
            self.apply_effect(position, ASTEROID_ARMORED_HIT_PARTICLES, ASTEROID_ARMORED_HIT_SHAKE, 1.0);
            self.events.push(SimEvent::AsteroidHit { position });
            return;
        }
        // registerKill
        self.combo_count += 1;
        self.combo_timer = COMBO_TIMEOUT;
        let milestone = milestone_for(self.combo_count, self.combo_last_milestone);
        if let Some(mi) = milestone {
            self.combo_last_milestone = KILL_STREAK_MILESTONES[mi].0;
        }
        let multiplier = combo_multiplier(self.combo_count);
        let a = &self.asteroids[i];
        let points = match scorer {
            Some(_) => (get_points(a) * multiplier).trunc() as i64,
            None => 0,
        };
        if let Some(s) = scorer {
            self.players[s].score += points;
        }
        let (pos, radius, archetype) = (a.position, a.radius, a.archetype);
        let eligible = self.revive_eligible();
        let drop = self.maybe_spawn_powerup(pos.x, pos.y, eligible);
        // beginDeath
        let a = &mut self.asteroids[i];
        a.dying = true;
        a.death_timer = 0.0;
        let (count, shake) = death_effect(a.size);
        if archetype != Archetype::Volatile {
            self.apply_effect(pos, count, shake, 1.0);
        }
        self.events.push(SimEvent::AsteroidDestroyed {
            radius,
            points,
            combo: Some((self.combo_count, multiplier)),
            player: scorer.map(|s| self.players[s].number),
            volatile: archetype == Archetype::Volatile,
        });
        if let Some(mi) = milestone {
            self.banner = Some(Banner { milestone: mi, timer: KILL_STREAK_NOTIFICATION_DURATION });
            self.events.push(SimEvent::KillStreak { milestone: mi });
        }
        if let Some(d) = drop {
            let kind = d.kind;
            self.powerups.push(d);
            self.events.push(SimEvent::PowerupDropped { kind });
        }
        self.detonate_volatile(i, scorer, blasts, depth);
    }

    fn maybe_spawn_powerup(&mut self, x: f64, y: f64, eligible: bool) -> Option<PowerUp> {
        if self.rng.next() < MEGA_POWER_SPAWN_CHANCE {
            return Some(self.create_powerup(x, y, PowerType::MegaPower));
        }
        if self.rng.next() < POWERUP_SPAWN_CHANCE {
            let kind = self.choose_ordinary_drop(eligible);
            return Some(self.create_powerup(x, y, kind));
        }
        None
    }

    fn choose_ordinary_drop(&mut self, eligible: bool) -> PowerType {
        let kind = ORDINARY[self.rng.pick(ORDINARY.len())];
        if eligible && self.rng.next() < REVIVE_SPAWN_CHANCE {
            PowerType::Revive
        } else {
            kind
        }
    }

    fn create_powerup(&mut self, x: f64, y: f64, kind: PowerType) -> PowerUp {
        let d = forward(self.rng.uniform(0.0, 360.0));
        PowerUp {
            net_id: 0,
            position: v2(x, y),
            velocity: v2(d.x * POWERUP_SPEED, d.y * POWERUP_SPEED),
            radius: POWERUP_RADIUS,
            kind,
            lifetime: if kind == PowerType::Revive { REVIVE_LIFETIME } else { POWERUP_LIFETIME },
            alive: true,
        }
    }

    /// `destroyUfo`.
    fn destroy_ufo(&mut self, u: usize, scorer: Option<usize>) {
        let ufo = &mut self.ufos[u];
        ufo.alive = false;
        let (kind, pos, radius) = (ufo.kind, ufo.position, ufo.radius);
        let points = match scorer {
            Some(_) => UFO_STATS[kind as usize].4,
            None => 0,
        };
        if let Some(s) = scorer {
            self.players[s].score += points;
        }
        self.add_screen_shake(UFO_DESTROY_SHAKE);
        self.emit_burst(pos.x, pos.y, UFO_DESTROY_PARTICLES);
        let eligible = self.revive_eligible();
        let drop_kind = self.choose_ordinary_drop(eligible);
        let drop = self.create_powerup(pos.x, pos.y, drop_kind);
        self.powerups.push(drop);
        self.events.push(SimEvent::UfoDestroyed { kind, points, radius, position: pos, player: scorer.map(|s| self.players[s].number) });
        self.events.push(SimEvent::PowerupDropped { kind: drop_kind });
    }

    fn destroy_without_score(&mut self, i: usize, shake_scale: f64) {
        let a = &mut self.asteroids[i];
        if !a.alive || a.dying {
            return;
        }
        a.dying = true;
        a.death_timer = 0.0;
        let (pos, radius, archetype, size) = (a.position, a.radius, a.archetype, a.size);
        let volatile = archetype == Archetype::Volatile;
        if !volatile {
            let (count, shake) = death_effect(size);
            self.apply_effect(pos, count, shake, shake_scale);
        }
        self.events.push(SimEvent::AsteroidDestroyed { radius, points: 0, combo: None, player: None, volatile });
        self.detonate_volatile(i, None, None, 0);
    }

    /// `detonateVolatile`: breadth-first over a queue of blasts; nested kills only append to it.
    fn detonate_volatile(&mut self, i: usize, scorer: Option<usize>, pending: Option<&mut Vec<Blast>>, depth: u32) {
        if self.asteroids[i].archetype != Archetype::Volatile {
            return;
        }
        let blast = Blast { position: self.asteroids[i].position, scorer, depth };
        if let Some(p) = pending {
            p.push(blast);
            return;
        }
        let mut blasts = vec![blast];
        // `targets = this.asteroids.slice()`: nothing is added to the list during collisions, so its first `n` entries are it.
        let n = self.asteroids.len();
        let mut b = 0;
        while b < blasts.len() {
            let (position, scorer, depth) = (blasts[b].position, blasts[b].scorer, blasts[b].depth);
            let radius = VOLATILE_EXPLOSION_RADIUS;
            if self.presentation {
                self.volatile_flashes.push(VolatileFlash { position, radius, depth, age: -(depth.min(4) as f64) * 0.025 });
                if self.volatile_flashes.len() > VOLATILE_FLASH_LIMIT {
                    self.volatile_flashes.remove(0);
                }
            }
            self.events.push(SimEvent::VolatileExploded { position, radius, depth });
            self.add_screen_shake(VOLATILE_EXPLOSION_SHAKE);
            for t in 0..n {
                let target = &self.asteroids[t];
                if !target.alive || target.dying || !overlap(position, radius, target.position, target.radius) {
                    continue;
                }
                self.hit_asteroid(t, scorer, Some(&mut blasts), depth + 1);
            }
            b += 1;
        }
    }

    /// `chainLightning`.
    fn chain_lightning(&mut self, source: usize, scorer: usize) {
        let mut visited = [source, usize::MAX, usize::MAX];
        let mut visited_n = 1;
        let mut points = Vec::with_capacity(1 + CHAIN_LIGHTNING_MAX_TARGETS);
        points.push(self.asteroids[source].position);
        let mut previous = source;
        for _ in 0..CHAIN_LIGHTNING_MAX_TARGETS {
            let mut nearest = None;
            let mut best = f64::INFINITY;
            let from = self.asteroids[previous].position;
            for (t, target) in self.asteroids.iter().enumerate() {
                if !target.alive || target.dying || visited[..visited_n].contains(&t) {
                    continue;
                }
                let d = sq(target.position.x - from.x) + sq(target.position.y - from.y);
                if d <= sq(CHAIN_LIGHTNING_RANGE) && d < best {
                    nearest = Some(t);
                    best = d;
                }
            }
            let Some(nearest) = nearest else { break };
            visited[visited_n] = nearest;
            visited_n += 1;
            points.push(self.asteroids[nearest].position);
            self.hit_asteroid(nearest, Some(scorer), None, 0);
            previous = nearest;
        }
        if self.presentation {
            self.lightning_flashes.push(LightningFlash { points, age: 0.0 });
            if self.lightning_flashes.len() > LIGHTNING_FLASH_LIMIT {
                self.lightning_flashes.remove(0);
            }
        }
        self.events.push(SimEvent::LightningDischarged { player: self.players[scorer].number });
    }

    fn update_volatile_flashes(&mut self, dt: f64) {
        if !self.presentation {
            return;
        }
        for f in self.lightning_flashes.iter_mut() {
            f.age += dt;
        }
        self.lightning_flashes.retain(|f| f.age < LIGHTNING_FLASH_DURATION);
        for f in self.volatile_flashes.iter_mut() {
            f.age += dt;
        }
        self.volatile_flashes.retain(|f| f.age < VOLATILE_FLASH_DURATION);
    }

    fn apply_effect(&mut self, pos: Vec2, particles: u32, shake: f64, shake_scale: f64) {
        self.add_screen_shake(shake * shake_scale);
        self.emit_burst(pos.x, pos.y, particles);
    }

    fn add_screen_shake(&mut self, amount: f64) {
        if self.screen_shake_cooldown > 0.0 {
            return;
        }
        self.screen_shake = m::min(self.screen_shake + amount, SCREEN_SHAKE_MAX);
        self.screen_shake_cooldown = SCREEN_SHAKE_COOLDOWN;
    }

    fn trigger_game_over(&mut self, reason: GameOverReason) {
        self.game_over = true;
        self.game_over_reason = Some(reason);
        self.retry_delay = GAME_OVER_RETRY_DELAY;
        self.lasers.clear();
        self.banner = None;
        let scores = self.players.iter().map(|p| p.score).collect();
        self.events.push(SimEvent::GameOver { score: self.total_score(), scores, reason });
    }

    /// `finish` (online versus).
    pub fn finish(&mut self, reason: GameOverReason) -> &[SimEvent] {
        self.events.clear();
        if !self.game_over {
            self.trigger_game_over(reason);
        }
        &self.events
    }

    // --- particles (src/core/particles.ts) ---------------------------------------------------------------------------------

    /// `ParticleSystem.emit`: three random draws, always (the pool never runs out: the oldest slot is recycled).
    fn emit(&mut self, x: f64, y: f64, velocity: Vec2) {
        if !self.presentation {
            self.rng.skip(3);
            self.particle_next = (self.particle_next + 1) % PARTICLE_MAX;
            return;
        }
        let v = rotate(velocity, self.rng.uniform(-30.0, 30.0));
        let max_life = self.rng.uniform(0.3, 0.5);
        let size = self.rng.randint(2.0, 4.0);
        let p = &mut self.particles[self.particle_next];
        *p = Particle { active: true, x, y, vx: v.x, vy: v.y, life: 0.0, max_life, size };
        self.particle_next = (self.particle_next + 1) % PARTICLE_MAX;
    }

    fn emit_burst(&mut self, x: f64, y: f64, count: u32) {
        if !self.presentation {
            self.rng.skip(4 * count as usize);
            self.particle_next = (self.particle_next + count as usize) % PARTICLE_MAX;
            return;
        }
        for i in 0..count {
            let angle = (360.0 / count as f64) * i as f64 + self.rng.uniform(-15.0, 15.0);
            let d = forward(angle);
            self.emit(x, y, v2(d.x * PARTICLE_SPEED, d.y * PARTICLE_SPEED));
        }
    }

    fn update_particles(&mut self, dt: f64) {
        if !self.presentation {
            return;
        }
        let d = damping(PARTICLE_DAMPING_PER_FRAME, dt);
        for p in self.particles.iter_mut() {
            if !p.active {
                continue;
            }
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.life += dt;
            p.vx *= d;
            p.vy *= d;
            if p.life >= p.max_life {
                p.active = false;
            }
        }
    }

    #[doc(hidden)]
    pub fn scratch_capacity(&self) -> usize {
        self.hazards.capacity()
    }
}

fn set_grace(ufo: &mut Ufo, slot: usize, value: f64) {
    if slot >= ufo.contact_grace.len() {
        ufo.contact_grace.resize(slot + 1, 0.0);
    }
    ufo.contact_grace[slot] = value;
}

fn outside(p: Vec2, margin: f64) -> bool {
    p.x < -margin || p.x > SCREEN_WIDTH + margin || p.y < -margin || p.y > SCREEN_HEIGHT + margin
}

/// SPAWN_EDGES[edge].direction
fn edge_direction(edge: usize) -> Vec2 {
    match edge {
        0 => v2(1.0, 0.0),
        1 => v2(-1.0, 0.0),
        2 => v2(0.0, 1.0),
        _ => v2(0.0, -1.0),
    }
}
/// SPAWN_EDGES[edge].point(t)
fn edge_point(edge: usize, t: f64) -> Vec2 {
    match edge {
        0 => v2(-ASTEROID_MAX_RADIUS, t * SCREEN_HEIGHT),
        1 => v2(SCREEN_WIDTH + ASTEROID_MAX_RADIUS, t * SCREEN_HEIGHT),
        2 => v2(t * SCREEN_WIDTH, -ASTEROID_MAX_RADIUS),
        _ => v2(t * SCREEN_WIDTH, SCREEN_HEIGHT + ASTEROID_MAX_RADIUS),
    }
}

/// `chooseHeading`.
fn choose_heading(ufo: &mut Ufo, rng: &mut Rng) {
    let d = forward(rng.uniform(0.0, 360.0));
    ufo.target_velocity = v2(d.x * ufo.speed, d.y * ufo.speed);
    if ufo.kind == UfoType::Small && rng.next() < UFO_SMALL_HORIZONTAL_CHANCE {
        let sign = [-1.0, 1.0][rng.pick(2)];
        ufo.target_velocity = v2(sign * ufo.speed, 0.0);
    }
}

fn get_points(a: &Asteroid) -> f64 {
    let base = match a.size {
        Size::Large => POINTS_LARGE_ASTEROID,
        Size::Medium => POINTS_MEDIUM_ASTEROID,
        Size::Small => POINTS_SMALL_ASTEROID,
    };
    let (_, mult, bonus) = ARCHETYPES[a.archetype as usize];
    (base * mult + bonus).trunc()
}

fn death_effect(size: Size) -> (u32, f64) {
    match size {
        Size::Large => (PARTICLE_COUNT_LARGE, SCREEN_SHAKE_LARGE),
        Size::Medium => (PARTICLE_COUNT_MEDIUM, SCREEN_SHAKE_MEDIUM),
        Size::Small => (PARTICLE_COUNT_SMALL, SCREEN_SHAKE_SMALL),
    }
}

pub fn combo_multiplier(count: u32) -> f64 {
    if (1..=5).contains(&count) {
        COMBO_MULTIPLIERS[count as usize - 1]
    } else {
        // `COMBO_MULTIPLIERS[count] ?? COMBO_MULTIPLIERS[5]`: 0 is not a key either, so a zero combo also reads 3.0.
        COMBO_MULTIPLIERS[4]
    }
}

fn milestone_for(count: u32, last: u32) -> Option<usize> {
    (0..KILL_STREAK_MILESTONES.len()).rev().find(|&i| count >= KILL_STREAK_MILESTONES[i].0 && KILL_STREAK_MILESTONES[i].0 > last)
}

fn laser_hits(l: &mut LaserBeam, id: u64, pos: Vec2, radius: f64) -> bool {
    if l.hit.contains(&id) {
        return false;
    }
    if distance_to_beam(l, pos) <= radius {
        l.hit.push(id);
        return true;
    }
    false
}

fn distance_to_beam(l: &LaserBeam, p: Vec2) -> f64 {
    let lx = l.end.x - l.start.x;
    let ly = l.end.y - l.start.y;
    let len = length(v2(lx, ly));
    if len == 0.0 {
        return m::hypot(p.x - l.start.x, p.y - l.start.y);
    }
    let nx = lx / len;
    let ny = ly / len;
    let proj = m::max(0.0, m::min(len, (p.x - l.start.x) * nx + (p.y - l.start.y) * ny));
    let cx = l.start.x + nx * proj;
    let cy = l.start.y + ny * proj;
    m::hypot(p.x - cx, p.y - cy)
}

fn make_stars(rng: &mut Rng) -> Vec<Star> {
    const LAYERS: [(f64, (f64, f64), (f64, f64)); 3] = [(0.5, (1.0, 1.0), (80.0, 120.0)), (0.3, (1.0, 2.0), (140.0, 180.0)), (0.2, (2.0, 3.0), (200.0, 255.0))];
    let mut stars = Vec::with_capacity(200);
    for (layer, (share, size, bright)) in LAYERS.iter().enumerate() {
        let count = (STARFIELD_STAR_COUNT * share).trunc() as usize;
        for _ in 0..count {
            let x = rng.uniform(0.0, SCREEN_WIDTH);
            let y = rng.uniform(0.0, SCREEN_HEIGHT);
            let s = rng.randint(size.0, size.1);
            let b = rng.randint(bright.0, bright.1);
            stars.push(Star { x, y, size: s, brightness: b, layer: layer as u8 });
        }
    }
    stars // already in parallax order; the TypeScript's stable sort leaves it unchanged
}

// --- the player (src/core/player.ts) -------------------------------------------------------------------------------------------

fn respawn_player(p: &mut Player, at: Vec2) {
    if p.lives <= 0 {
        return;
    }
    p.position = at;
    p.rotation = 0.0;
    p.velocity = v2(0.0, 0.0);
    p.motion = v2(0.0, 0.0);
    p.travel_heading = None;
    p.is_respawning = true;
    p.respawn_timer = PLAYER_RESPAWN_INVULNERABILITY;
    p.rapid_fire = OFF;
    p.multi_shot = OFF;
    p.chain_lightning = OFF;
    p.mega_power = OFF;
    p.shield_active = false;
    p.boost.active = false;
    p.boost.timer = 0.0;
    if p.boost.travel.is_some() {
        p.boost.travel = Some(0.0);
    }
}

fn eliminate_player(p: &mut Player) {
    p.velocity = v2(0.0, 0.0);
    p.motion = v2(0.0, 0.0);
    p.travel_heading = None;
    p.is_respawning = false;
    p.respawn_timer = 0.0;
    p.is_moving = false;
    p.rapid_fire = OFF;
    p.multi_shot = OFF;
    p.chain_lightning = OFF;
    p.mega_power = OFF;
    p.shield_active = false;
    p.boost.active = false;
    p.boost.timer = 0.0;
    if p.boost.travel.is_some() {
        p.boost.travel = Some(0.0);
    }
}

fn apply_boundary(p: &mut Player) -> Option<(Vec2, Vec2)> {
    let mut dir = v2(0.0, 0.0);
    let mut bounced = false;
    if p.position.x - p.radius < 0.0 {
        p.position.x = p.radius;
        dir.x = 1.0;
        bounced = true;
    }
    if p.position.x + p.radius > SCREEN_WIDTH {
        p.position.x = SCREEN_WIDTH - p.radius;
        dir.x = -1.0;
        bounced = true;
    }
    if p.position.y - p.radius < 0.0 {
        p.position.y = p.radius;
        dir.y = 1.0;
        bounced = true;
    }
    if p.position.y + p.radius > SCREEN_HEIGHT {
        p.position.y = SCREEN_HEIGHT - p.radius;
        dir.y = -1.0;
        bounced = true;
    }
    if !bounced {
        return None;
    }
    let n = normalize(dir);
    p.velocity = v2(n.x * BOUNDARY_BOUNCE_FORCE, n.y * BOUNDARY_BOUNCE_FORCE);
    Some((p.position, n))
}

/// `updatePlayer`.
fn update_player(
    p: &mut Player,
    input: &PlayerInput,
    dt: f64,
    clock: bool,
    command: bool,
    shots_out: &mut [Option<Shot>; 3],
    laser_out: &mut Option<LaserBeam>,
) -> PlayerUpdate {
    let mut r = PlayerUpdate { shots: 0, bounce: None, exhaust: None, laser: false, boost_started: false };
    if p.lives <= 0 {
        return r;
    }
    let (start_x, start_y) = (p.position.x, p.position.y);
    let timed = if clock { dt } else { 0.0 };
    p.shoot_timer -= timed;
    p.exhaust_timer -= timed;
    if p.laser.cooldown > 0.0 {
        p.laser.cooldown -= timed;
    }
    if p.boost.active {
        p.boost.timer -= timed;
        if command {
            if let Some(t) = &mut p.boost.travel {
                *t -= dt;
            }
        }
        if p.boost.timer <= 0.0 {
            p.boost.active = false;
        }
    }
    let boosted = p.boost.active && p.boost.travel.is_none_or(|t| t > 0.0);
    if p.boost.cooldown > 0.0 {
        p.boost.cooldown -= timed;
    }
    if p.is_respawning {
        p.respawn_timer -= timed;
        if p.respawn_timer <= 0.0 {
            p.is_respawning = false;
        }
    }
    if p.velocity.x != 0.0 || p.velocity.y != 0.0 {
        p.position.x += p.velocity.x * timed;
        p.position.y += p.velocity.y * timed;
        let d = damping(BOUNCE_DAMPING_PER_FRAME, timed);
        p.velocity.x *= d;
        p.velocity.y *= d;
        if length(p.velocity) < BOUNCE_STOP_SPEED {
            p.velocity = v2(0.0, 0.0);
        }
    }
    if p.mega_power.active {
        p.mega_power.timer -= timed;
        if p.mega_power.timer <= 0.0 {
            p.mega_power.active = false;
            p.rapid_fire.active = false;
            p.multi_shot.active = false;
        }
    }
    if p.rapid_fire.active && !p.mega_power.active {
        p.rapid_fire.timer -= timed;
        if p.rapid_fire.timer <= 0.0 {
            p.rapid_fire.active = false;
        }
    }
    if p.multi_shot.active && !p.mega_power.active {
        p.multi_shot.timer -= timed;
        if p.multi_shot.timer <= 0.0 {
            p.multi_shot.active = false;
        }
    }
    if p.chain_lightning.active {
        p.chain_lightning.timer = m::max(0.0, p.chain_lightning.timer - timed);
        if p.chain_lightning.timer <= 0.0 {
            p.chain_lightning.active = false;
        }
    }
    p.is_moving = false;

    let steer = if input.rotate == 0.0 { input.steer } else { None };
    if let Some(s) = steer {
        p.rotation = turn_toward(p.rotation, s.heading, TOUCH_STEER_TURN_SPEED * dt);
    } else if input.rotate != 0.0 {
        p.rotation = wrap(p.rotation + input.rotate * dt * PLAYER_TURN_SPEED, 360.0);
    }
    match steer {
        Some(s) if s.assist && input.mv > 0.0 => {
            p.travel_heading = Some(match p.travel_heading {
                None => s.heading,
                Some(t) => turn_toward(t, s.heading, ASSIST_TRAVEL_TURN_SPEED * dt),
            });
        }
        _ => p.travel_heading = None,
    }

    if input.mv != 0.0 {
        let f = forward(p.travel_heading.unwrap_or(p.rotation));
        let step = PLAYER_SPEED * p.speed_multiplier * (if boosted { BOOST_SPEED_MULTIPLIER } else { 1.0 }) * input.mv * dt;
        p.position.x += f.x * step;
        p.position.y += f.y * step;
        p.is_moving = true;
        r.bounce = apply_boundary(p);
    }

    if input.shoot && p.shoot_timer <= 0.0 && p.can_shoot && !p.boost.active {
        // tryShoot
        let offsets: &[f64] = if p.multi_shot.active { &[-MULTI_SHOT_ANGLE_SPREAD, 0.0, MULTI_SHOT_ANGLE_SPREAD] } else { &[0.0] };
        for (k, off) in offsets.iter().enumerate() {
            let d = forward(p.rotation + off);
            shots_out[k] = Some(Shot {
                net_id: 0,
                position: p.position,
                velocity: v2(d.x * PLAYER_SHOOT_SPEED, d.y * PLAYER_SHOOT_SPEED),
                radius: SHOT_RADIUS,
                owner: p.number,
                charged: p.chain_lightning.active,
                alive: true,
            });
        }
        r.shots = offsets.len() as u8;
        p.shoot_timer = if p.rapid_fire.active { RAPID_FIRE_COOLDOWN } else { p.shoot_cooldown };
    }

    if input.laser && !p.laser.key_held {
        // fireLaser
        if !(p.laser.cooldown > 0.0 || p.laser.shots_remaining <= 0) {
            let f = forward(p.rotation);
            let tip = v2(p.position.x + f.x * p.radius, p.position.y + f.y * p.radius);
            p.laser.cooldown = LASER_BEAM_COOLDOWN;
            p.laser.shots_remaining -= 1;
            *laser_out = Some(LaserBeam {
                start: tip,
                end: laser_end(tip, p.rotation),
                direction: p.rotation,
                owner: p.number,
                timer: 0.0,
                lifetime: LASER_BEAM_LIFETIME,
                hit: Vec::new(),
            });
            r.laser = true;
        }
        p.laser.key_held = true;
    } else if !input.laser {
        p.laser.key_held = false;
    }

    if input.boost && !p.boost.key_held {
        // activateBoost
        if !(p.boost.cooldown > 0.0 || p.boost.active) {
            p.boost.active = true;
            p.boost.timer = BOOST_DURATION;
            p.boost.travel = Some(BOOST_DURATION);
            p.boost.cooldown = BOOST_COOLDOWN;
            r.boost_started = true;
        }
        p.boost.key_held = true;
    } else if !input.boost {
        p.boost.key_held = false;
    }

    if p.is_moving && p.exhaust_timer <= 0.0 {
        p.exhaust_timer = EXHAUST_PARTICLE_SPAWN_RATE;
        let f = forward(p.rotation);
        let back = v2(-f.x, -f.y);
        r.exhaust = Some((v2(p.position.x + back.x * p.radius, p.position.y + back.y * p.radius), back));
    }

    p.motion = if dt > 0.0 { v2((p.position.x - start_x) / dt, (p.position.y - start_y) / dt) } else { v2(0.0, 0.0) };
    r
}

/// `laserEndPosition`.
fn laser_end(start: Vec2, direction: f64) -> Vec2 {
    let d = forward(direction);
    let mut reach = f64::INFINITY;
    let mut any = false;
    let mut consider = |t: f64| {
        if t > 0.0 {
            reach = if any { m::min(reach, t) } else { t };
            any = true;
        }
    };
    if d.x > 0.0 {
        consider((SCREEN_WIDTH - start.x) / d.x);
    } else if d.x < 0.0 {
        consider(-start.x / d.x);
    }
    if d.y > 0.0 {
        consider((SCREEN_HEIGHT - start.y) / d.y);
    } else if d.y < 0.0 {
        consider(-start.y / d.y);
    }
    let reach = if any { reach } else { m::max(SCREEN_WIDTH, SCREEN_HEIGHT) };
    v2(start.x + d.x * reach, start.y + d.y * reach)
}
