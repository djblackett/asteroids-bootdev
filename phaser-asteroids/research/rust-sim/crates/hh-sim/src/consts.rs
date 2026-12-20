//! src/core/constants.ts (rules 1.2.0), only what the simulation reads. Expressions are written as the TypeScript writes them so
//! that derived values round identically.
#![allow(dead_code)]

pub const SCREEN_WIDTH: f64 = 1280.0;
pub const SCREEN_HEIGHT: f64 = 720.0;
pub const REFERENCE_FPS: f64 = 60.0;

pub const ASTEROID_MIN_RADIUS: f64 = 20.0;
pub const ASTEROID_KINDS: f64 = 3.0;
pub const ASTEROID_MAX_RADIUS: f64 = ASTEROID_MIN_RADIUS * ASTEROID_KINDS;
pub const ASTEROID_SPAWN_RATE: f64 = 0.5;

pub const CHAIN_LIGHTNING_DURATION: f64 = 7.0;
pub const CHAIN_LIGHTNING_MAX_TARGETS: usize = 2;
pub const CHAIN_LIGHTNING_RANGE: f64 = 160.0;

/// (hitPoints, pointsMultiplier, pointsBonus) for standard, armored, volatile.
pub const ARCHETYPES: [(i32, f64, f64); 3] = [(1, 1.0, 0.0), (2, 1.5, 10.0), (1, 1.75, 20.0)];
pub const ARCHETYPE_UNLOCKS: [f64; 3] = [0.0, 25.0, 60.0];
pub const ARCHETYPE_WEIGHTS: [f64; 3] = [1.0, 0.35, 0.12];

pub const ASTEROID_ARMORED_HIT_FLASH_DURATION: f64 = 0.12;
pub const ASTEROID_ARMORED_HIT_PARTICLES: u32 = 4;
pub const ASTEROID_ARMORED_HIT_SHAKE: f64 = 1.0;
pub const ASTEROID_DEATH_DURATION: f64 = 0.15;
pub const ASTEROID_DEATH_DURATION_MAX: f64 = 0.15;
pub const ASTEROID_SHAKE_INTENSITY: f64 = 3.0;
pub const VOLATILE_EXPLOSION_RADIUS: f64 = 110.0;
pub const VOLATILE_EXPLOSION_SHAKE: f64 = 6.0;

pub const POINTS_LARGE_ASTEROID: f64 = 10.0;
pub const POINTS_MEDIUM_ASTEROID: f64 = 20.0;
pub const POINTS_SMALL_ASTEROID: f64 = 50.0;

pub const PLAYER_RADIUS: f64 = 20.0;
pub const PLAYER_TURN_SPEED: f64 = 300.0;
pub const PLAYER_SPEED: f64 = 300.0;
pub const TOUCH_STEER_TURN_SPEED: f64 = PLAYER_TURN_SPEED;
pub const ASSIST_TRAVEL_TURN_SPEED: f64 = 600.0;
pub const PLAYER_LIVES: i32 = 3;
pub const PLAYER_RESPAWN_INVULNERABILITY: f64 = 2.0;
pub const GAME_START_COOLDOWN: f64 = 0.2;
pub const PLAYER_START_X: f64 = 640.0; // Math.floor(SCREEN_WIDTH / 2)
pub const PLAYER_START_Y: f64 = 360.0; // Math.floor(SCREEN_HEIGHT / 2)
pub const PLAYER_SPAWNS: [(f64, f64); 2] = [(SCREEN_WIDTH * 0.25, 360.0), (SCREEN_WIDTH * 0.75, 360.0)];
pub const SHARED_LIVES_POOL: i32 = 6;
pub const REVIVE_LIVES: i32 = 3;
pub const REVIVE_SPAWN_CHANCE: f64 = 0.3;

pub const SHOT_RADIUS: f64 = 5.0;
pub const PLAYER_SHOOT_SPEED: f64 = 500.0;
pub const PLAYER_SHOOT_COOLDOWN: f64 = 0.3;
pub const SHOT_CULL_MARGIN: f64 = 50.0;

pub const POWERUP_RADIUS: f64 = 15.0;
pub const POWERUP_LIFETIME: f64 = 12.0;
pub const REVIVE_LIFETIME: f64 = 15.0;
pub const POWERUP_SPEED: f64 = 30.0;
pub const POWERUP_SPAWN_CHANCE: f64 = 0.12;
pub const MEGA_POWER_SPAWN_CHANCE: f64 = 0.015;
pub const RAPID_FIRE_DURATION: f64 = 5.0;
pub const RAPID_FIRE_COOLDOWN: f64 = 0.1;
pub const MULTI_SHOT_DURATION: f64 = 8.0;
pub const MULTI_SHOT_ANGLE_SPREAD: f64 = 15.0;
pub const SLOW_MOTION_DURATION: f64 = 6.0;
pub const SLOW_MOTION_FACTOR: f64 = 0.4;
pub const MEGA_POWER_DURATION: f64 = 6.0;

pub const COMBO_TIMEOUT: f64 = 3.0;
/// COMBO_MULTIPLIERS[1..=5]; counts above 5 use the last.
pub const COMBO_MULTIPLIERS: [f64; 5] = [1.0, 1.5, 2.0, 2.5, 3.0];
/// (kills, name, color)
pub const KILL_STREAK_MILESTONES: [(u32, &str, u32); 7] = [
    (15, "KILLING SPREE!", 0xffc832),
    (30, "RAMPAGE!", 0xff9600),
    (50, "DOMINATING!", 0xff64ff),
    (75, "UNSTOPPABLE!", 0xff3232),
    (100, "GODLIKE!", 0xff0000),
    (150, "LEGENDARY!", 0xffd700),
    (200, "BEYOND LEGENDARY!", 0x00ffff),
];
pub const KILL_STREAK_NOTIFICATION_DURATION: f64 = 2.5;

pub const UFO_MAX_ACTIVE: usize = 2;
/// (radius, speed, shootCooldown, accuracy, points) for large, small.
pub const UFO_STATS: [(f64, f64, f64, f64, i64); 2] = [(30.0, 100.0, 2.0, 0.0, 200), (20.0, 180.0, 1.5, 0.7, 500)];
pub const UFO_SHOT_SPEED: f64 = 350.0;
pub const UFO_SHOT_RADIUS: f64 = 6.0;
pub const UFO_DIRECTION_CHANGE_MIN: f64 = 2.0;
pub const UFO_DIRECTION_CHANGE_MAX: f64 = 4.0;
pub const UFO_VELOCITY_EASE_RATE: f64 = 2.0;
pub const UFO_SMALL_HORIZONTAL_CHANCE: f64 = 0.4;
pub const UFO_FIRST_SHOT_MIN: f64 = 0.5;
pub const UFO_FIRST_SHOT_MAX: f64 = 1.5;
pub const UFO_BLINK_INTERVAL: f64 = 0.3;
pub const UFO_CONTINUOUS_SPAWN_TIME: f64 = 5.0;
pub const UFO_CONTINUOUS_RESPAWN_TIME: f64 = 15.0;
pub const UFO_SPAWN_EDGE_MIN: f64 = 0.2;
pub const UFO_SPAWN_EDGE_MAX: f64 = 0.8;
pub const UFO_SMALL_PROGRESSION: [(u32, f64); 4] = [(2, 0.1), (4, 0.2), (8, 0.4), (12, 0.6)];
pub const UFO_SHIELD_CONTACT_GRACE: f64 = 1.0;
pub const UFO_DESTROY_SHAKE: f64 = 6.0;
pub const UFO_DESTROY_PARTICLES: u32 = 10;
pub const LASER_HITS_UFOS: bool = true;

pub const LASER_BEAM_MAX_SHOTS: i32 = 15;
pub const LASER_BEAM_COOLDOWN: f64 = 1.0;
pub const LASER_BEAM_LIFETIME: f64 = 0.3;

pub const BOOST_DURATION: f64 = 3.0;
pub const BOOST_SPEED_MULTIPLIER: f64 = 2.5;
pub const BOOST_COOLDOWN: f64 = 8.0;
pub const BOUNDARY_BOUNCE_FORCE: f64 = 150.0;
pub const BOUNCE_DAMPING_PER_FRAME: f64 = 0.85;
pub const BOUNCE_STOP_SPEED: f64 = 0.05;
pub const BOUNDARY_PARTICLE_COUNT: u32 = 6;
pub const BOUNDARY_SHAKE_AMOUNT: f64 = 4.0;
pub const BOUNDARY_SPARK_INTERVAL: f64 = 1.0 / 60.0;

pub const SCREEN_SHAKE_LARGE: f64 = 8.0;
pub const SCREEN_SHAKE_MEDIUM: f64 = 5.0;
pub const SCREEN_SHAKE_SMALL: f64 = 2.0;
pub const SCREEN_SHAKE_DECAY: f64 = 20.0;
pub const SCREEN_SHAKE_MAX: f64 = 12.0;
pub const SCREEN_SHAKE_COOLDOWN: f64 = 0.1;

pub const PARTICLE_COUNT_LARGE: u32 = 12;
pub const PARTICLE_COUNT_MEDIUM: u32 = 8;
pub const PARTICLE_COUNT_SMALL: u32 = 5;
pub const PARTICLE_SPEED: f64 = 100.0;
pub const PARTICLE_MAX: usize = 500;
pub const PARTICLE_DAMPING_PER_FRAME: f64 = 0.95;
pub const EXHAUST_PARTICLE_SPAWN_RATE: f64 = 0.05;
pub const EXHAUST_PARTICLE_SPEED: f64 = 80.0;
pub const EXHAUST_PARTICLE_SPREAD: f64 = 20.0;

pub const DIFFICULTY_INCREASE_INTERVAL: f64 = 30.0;
pub const DIFFICULTY_SPEED_INCREMENT: f64 = 0.15;
pub const DIFFICULTY_SPAWN_RATE_INCREMENT: f64 = 0.05;
pub const DIFFICULTY_SPAWN_RATE_MIN: f64 = 0.2;
pub const GAME_OVER_RETRY_DELAY: f64 = 1.5;

pub const STARFIELD_STAR_COUNT: f64 = 200.0;
pub const STARFIELD_PARALLAX_FACTORS: [f64; 3] = [0.1, 0.3, 0.5];
pub const MAX_FRAME_DT: f64 = 0.1;
pub const MAX_SUBSTEP_DT: f64 = 1.0 / 30.0;

pub const PICKUP_FLASH_DURATION: f64 = 0.4;
pub const VOLATILE_FLASH_DURATION: f64 = 0.32;
pub const VOLATILE_FLASH_LIMIT: usize = 32;
pub const LIGHTNING_FLASH_DURATION: f64 = 0.16;
pub const LIGHTNING_FLASH_LIMIT: usize = 24;

// src/replay/constants.ts
pub const REPLAY_SCHEMA_VERSION: f64 = 1.0;
pub const GAMEPLAY_RULES_VERSION: &str = "1.2.0";
pub const FIXED_TICK_RATE: f64 = 60.0;
pub const FIXED_DT: f64 = 1.0 / FIXED_TICK_RATE;
pub const MAX_REPLAY_TICKS: f64 = 30.0 * 60.0 * FIXED_TICK_RATE;
pub const MAX_REPLAY_INPUT_CHANGES: usize = 100_000;
