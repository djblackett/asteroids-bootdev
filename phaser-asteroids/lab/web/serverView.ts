/** The authoritative view: the server's own world, drawn as it arrives on the lab channel, with no interpolation or delay. */
import Phaser from 'phaser';
import { PLAYER_RADIUS, POWERUP_RADIUS, SCREEN_HEIGHT, SCREEN_WIDTH, SHOT_RADIUS, UFO_SHOT_RADIUS } from '../../src/core/constants';
import { UFO_STATS } from '../../src/core/ufo';
import { SHIP_BOOST, SHIP_MEGA, SHIP_MULTI, SHIP_RAPID, SHIP_RESPAWNING, SHIP_SHIELD } from '../../src/net/protocol';
import { decodeSnapshot, type DecodedSnapshot } from '../../src/net/snapshotCodec';
import { ONLINE_PALETTE, drawWorld, type WorldView } from '../../src/render/worldRenderer';
import type { ToPage } from '../shared/messages';
import { labLink } from './link';

let latest: DecodedSnapshot | null = null;

labLink({ t: 'hello', role: 'server-view' }, (m: ToPage) => {
  if (m.t === 'world') latest = decodeSnapshot({ t: 'snap', tick: m.tick, round: m.round, ack: -1, me: null, ...m.world });
});

function toWorld(s: DecodedSnapshot): WorldView {
  const at = (p: { x: number; y: number }) => ({ x: p.x, y: p.y });
  return {
    asteroids: s.asteroids.map((a) => ({ ...a, position: at(a), shakeOffset: { x: 0, y: 0 }, alive: true })),
    powerups: s.powerups.map((p) => ({ alive: true, type: p.type, position: at(p), radius: POWERUP_RADIUS, lifetime: p.lifetime })),
    shots: s.shots.map((p) => ({ alive: true, owner: p.owner, position: at(p), radius: SHOT_RADIUS, charged: p.charged, velocity: { x: p.vx, y: p.vy } })),
    ufos: s.ufos.map((u) => ({ alive: true, position: at(u), radius: UFO_STATS[u.type].radius, type: u.type, blinkState: u.blink })),
    ufoShots: s.ufoShots.map((p) => ({ alive: true, position: at(p), radius: UFO_SHOT_RADIUS })),
    players: s.ships.map((p) => ({
      playerNumber: p.playerNumber,
      position: at(p),
      rotation: p.rotation,
      radius: PLAYER_RADIUS,
      lives: p.lives,
      isRespawning: (p.flags & SHIP_RESPAWNING) !== 0,
      shieldActive: (p.flags & SHIP_SHIELD) !== 0,
      megaPower: { active: (p.flags & SHIP_MEGA) !== 0 },
      boost: { active: (p.flags & SHIP_BOOST) !== 0, timer: p.boostTimer },
      rapidFire: { active: (p.flags & SHIP_RAPID) !== 0 },
      multiShot: { active: (p.flags & SHIP_MULTI) !== 0 },
    })),
    pickupFlashes: s.pickupFlashes,
    particles: { particles: [] },
    volatileFlashes: s.volatileFlashes,
    lightningFlashes: s.lightningFlashes,
    lasers: s.lasers,
    isGameOver: s.over,
  };
}

class ServerScene extends Phaser.Scene {
  private gfx!: Phaser.GameObjects.Graphics;
  private label!: Phaser.GameObjects.Text;

  create(): void {
    this.gfx = this.add.graphics();
    this.label = this.add.text(12, 10, 'SERVER (authoritative)', { fontFamily: 'monospace', fontSize: '22px', color: '#ff8080' });
  }

  override update(time: number): void {
    const s = latest;
    if (!s) return;
    drawWorld(this.gfx, toWorld(s), time, { colorOf: (n) => ONLINE_PALETTE[s.ships.find((p) => p.playerNumber === n)?.color ?? 0] ?? 0xffffff });
    const scores = s.ships.map((p) => `ship ${p.playerNumber}: ${p.score} x${Math.max(0, p.lives)}`);
    this.label.setText([`SERVER (authoritative) · round ${s.round} · tick ${s.tick}`, scores.join('   ')]);
  }
}

new Phaser.Game({
  type: Phaser.AUTO,
  parent: 'game',
  backgroundColor: '#100608',
  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH, width: SCREEN_WIDTH, height: SCREEN_HEIGHT },
  scene: [ServerScene],
});
