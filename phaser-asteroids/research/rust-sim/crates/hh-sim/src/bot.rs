//! Test tooling: the evasion-and-combat bot of `server/testing/bot.mjs` for any ship of a room (research/rust-sim/harness/bot.ts is
//! the TypeScript twin). Not part of the simulation.
use crate::game::*;
use crate::jsmath as m;

pub fn decide(sim: &GameSim, p: &Player, tick: u64, stress: bool) -> PlayerInput {
    let (px, py) = (p.position.x, p.position.y);
    let (mut danger_x, mut danger_y) = (0.0f64, 0.0f64);
    let mut any = false;
    let mut min_d = f64::INFINITY;
    let mut closest: Option<Vec2> = None;
    for a in &sim.asteroids {
        if !a.alive || a.dying {
            continue;
        }
        let (dx, dy) = (px - a.position.x, py - a.position.y);
        let d = m::hypot(dx, dy);
        if d < 300.0 {
            any = true;
            let force = (300.0 - d) / (d + 1.0);
            danger_x += (dx / d) * force;
            danger_y += (dy / d) * force;
            if d < min_d {
                min_d = d;
                closest = Some(a.position);
            }
        }
    }
    for u in &sim.ufos {
        if !u.alive {
            continue;
        }
        let (dx, dy) = (px - u.position.x, py - u.position.y);
        let d = m::hypot(dx, dy);
        if d < 300.0 {
            any = true;
            danger_x += (dx / d) * 2.0;
            danger_y += (dy / d) * 2.0;
            if d < min_d {
                min_d = d;
            }
        }
    }
    for s in &sim.ufo_shots {
        if !s.alive {
            continue;
        }
        let (dx, dy) = (px - s.position.x, py - s.position.y);
        let d = m::hypot(dx, dy);
        if d < 150.0 {
            any = true;
            danger_x += (dx / d) * 4.0;
            danger_y += (dy / d) * 4.0;
        }
    }
    if px < 200.0 {
        danger_x += (200.0 - px) / 40.0;
    }
    if px > 1080.0 {
        danger_x -= (px - 1080.0) / 40.0;
    }
    if py < 150.0 {
        danger_y += (150.0 - py) / 40.0;
    }
    if py > 570.0 {
        danger_y -= (py - 570.0) / 40.0;
    }
    let heading = |y: f64, x: f64| ((((m::atan2(y, x) * 180.0) / m::PI) % 360.0) + 360.0) % 360.0;
    let (mut target, mut mv, mut boost, mut laser) = (0.0, 0.0, false, false);
    if let (true, Some(c)) = (min_d < 120.0 && p.boost.cooldown <= 0.0 && tick % 2 == 0, closest) {
        boost = true;
        mv = 1.0;
        target = heading(-(c.x - px), c.y - py);
    } else if any {
        target = heading(-danger_x, danger_y);
        mv = 1.0;
        if min_d < 220.0 && (stress || tick % 2 == 0) {
            laser = true;
        }
    }
    PlayerInput { rotate: 0.0, mv, shoot: if stress { true } else { tick % 4 == 0 }, laser, boost, steer: Some(Steer { heading: target, assist: true }) }
}
