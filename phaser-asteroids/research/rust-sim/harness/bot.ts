// The evasion-and-combat bot of server/testing/bot.mjs, for any ship of a room (that one reads `sim.player`). Mirrored exactly by
// crates/hh-sim/src/bot.rs so the TypeScript and Rust room benchmarks do the same work (checked by comparing final digests).
import type { GameSim } from '../../../src/core/game';
import type { PlayerInput, PlayerState } from '../../../src/core/player';

export function decide(sim: GameSim, p: PlayerState, tick: number, stress: boolean): PlayerInput {
  const px = p.position.x;
  const py = p.position.y;
  let dangerX = 0;
  let dangerY = 0;
  let anyDanger = false;
  let minD = Infinity;
  let closest: { position: { x: number; y: number } } | null = null;
  for (const a of sim.asteroids) {
    if (!a.alive || a.dying) continue;
    const dx = px - a.position.x;
    const dy = py - a.position.y;
    const d = Math.hypot(dx, dy);
    if (d < 300) {
      anyDanger = true;
      const force = (300 - d) / (d + 1);
      dangerX += (dx / d) * force;
      dangerY += (dy / d) * force;
      if (d < minD) {
        minD = d;
        closest = a;
      }
    }
  }
  for (const u of sim.ufos) {
    if (!u.alive) continue;
    const dx = px - u.position.x;
    const dy = py - u.position.y;
    const d = Math.hypot(dx, dy);
    if (d < 300) {
      anyDanger = true;
      dangerX += (dx / d) * 2;
      dangerY += (dy / d) * 2;
      if (d < minD) minD = d;
    }
  }
  for (const s of sim.ufoShots) {
    if (!s.alive) continue;
    const dx = px - s.position.x;
    const dy = py - s.position.y;
    const d = Math.hypot(dx, dy);
    if (d < 150) {
      anyDanger = true;
      dangerX += (dx / d) * 4;
      dangerY += (dy / d) * 4;
    }
  }
  if (px < 200) dangerX += (200 - px) / 40;
  if (px > 1080) dangerX -= (px - 1080) / 40;
  if (py < 150) dangerY += (150 - py) / 40;
  if (py > 570) dangerY -= (py - 570) / 40;

  let targetAngle = 0;
  let move = 0;
  let boost = false;
  let laser = false;
  if (minD < 120 && closest && p.boost.cooldown <= 0 && tick % 2 === 0) {
    boost = true;
    move = 1;
    const rdx = closest.position.x - px;
    const rdy = closest.position.y - py;
    targetAngle = ((((Math.atan2(-rdx, rdy) * 180) / Math.PI) % 360) + 360) % 360;
  } else if (anyDanger) {
    targetAngle = ((((Math.atan2(-dangerX, dangerY) * 180) / Math.PI) % 360) + 360) % 360;
    move = 1;
    if (minD < 220 && (stress || tick % 2 === 0)) laser = true;
  }
  return { rotate: 0, move, shoot: stress ? true : tick % 4 === 0, boost, laser, steer: { mode: 'assist', heading: targetAngle } };
}
