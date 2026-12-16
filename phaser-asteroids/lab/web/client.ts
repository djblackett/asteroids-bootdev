/**
 * A lab client: the real game's boot and online scenes, flown by the autopilot and watched by the probe. Nothing in here is part
 * of a production build.
 */
import Phaser from 'phaser';
import { SCREEN_HEIGHT, SCREEN_WIDTH, UFO_SHOT_RADIUS } from '../../src/core/constants';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { rememberNickname } from '../../src/ranked/localScores';
import { BootScene } from '../../src/scenes/BootScene';
import { SCENE_ONLINE, SCENE_START } from '../../src/scenes/keys';
import { OnlineScene } from '../../src/scenes/OnlineScene';
import { FIXED_DT } from '../../src/replay/constants';
import type { PlayerKey } from '../shared/conditions';
import type { OverlayKind } from '../shared/commands';
import { PLAYER_NAMES, type ToPage } from '../shared/messages';
import { createBot, type BotView } from './bot';
import { labLink } from './link';
import { Overlay, type Truth } from './overlay';
import { Probe, type ServerClockMark } from './probe';

const params = new URLSearchParams(window.location.search);
const player = (params.get('player') ?? 'p1') as PlayerKey;
const seed = Number(params.get('seed') ?? 1);
const mode = params.get('mode') === 'versus' ? 'versus' : 'coop';
const name = PLAYER_NAMES[player];

rememberNickname(name);
localStorage.setItem('asteroids.musicVolume', '0');
localStorage.setItem('asteroids.sfxVolume', '0');

/** The online scene's members the lab drives, which TypeScript keeps private. */
interface DrivenScene {
  online: OnlineScene['online'];
  conn: OnlineScene['conn'];
  connecting: boolean;
  connect(name: string): void;
  readInput(): PlayerInput;
}

/** Stands where the title screen would, and goes straight online. */
class LabStartScene extends Phaser.Scene {
  constructor() {
    super(SCENE_START);
  }
  create(): void {
    this.scene.start(SCENE_ONLINE);
  }
}

let clock: (ServerClockMark & { roomCode: string | null }) | null = null;
let truth: Truth | null = null;
let autopilot = true;
let overlays: Record<OverlayKind, boolean> = { predicted: false, authoritative: false, rendered: false };
let probe: Probe | null = null;

const bot = createBot(seed * 7919 + Number(player.slice(1)));
const overlay = new Overlay();

const send = labLink({ t: 'hello', role: 'client', player, renderer: gpuName(), browser: navigator.userAgent }, (m: ToPage) => {
  if (m.t === 'clock') clock = m;
  else if (m.t === 'truth') truth = m;
  else if (m.t === 'state') {
    autopilot = m.state.bots[player];
    overlays = m.state.overlays;
    if (!overlays.authoritative) truth = null;
  }
});

function gpuName(): string {
  const gl = document.createElement('canvas').getContext('webgl');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  return String((info && gl?.getParameter(info.UNMASKED_RENDERER_WEBGL)) || 'unknown');
}

function botView(): BotView | null {
  const frame = probe?.frame;
  if (!frame?.me) return null;
  const { world, me, myShip } = frame;
  const body = (p: { position: { x: number; y: number } }, r: number) => ({ x: p.position.x, y: p.position.y, r });
  return {
    me: { x: me.position.x, y: me.position.y, rotation: me.rotation },
    targets: [...world.asteroids.filter((a) => !a.dying).map((a) => body(a, a.radius)), ...world.ufos.map((u) => body(u, u.radius))],
    hazards: world.ufoShots.map((s) => body(s, UFO_SHOT_RADIUS)),
    ships: frame.ships.filter((s) => s.playerNumber !== myShip && s.lives > 0).map((s) => ({ x: s.drawX, y: s.drawY, r: 20 })),
    hostile: probe?.online.room?.mode === 'versus',
  };
}

const game = new Phaser.Game({
  type: Phaser.AUTO,
  parent: 'game',
  backgroundColor: '#000000',
  scale: { mode: Phaser.Scale.FIT, autoCenter: Phaser.Scale.CENTER_BOTH, width: SCREEN_WIDTH, height: SCREEN_HEIGHT },
  scene: [BootScene, LabStartScene, OnlineScene],
});

const scene = (): DrivenScene | null => (game.scene.isActive(SCENE_ONLINE) ? (game.scene.getScene(SCENE_ONLINE) as unknown as DrivenScene) : null);

const patched = new WeakSet<object>();
let lastFrameAt: number | null = null;

game.events.on(Phaser.Core.Events.PRE_STEP, () => {
  const s = scene();
  if (!s) return;
  if (!patched.has(s)) {
    patched.add(s);
    const fromControls = s.readInput.bind(s);
    s.readInput = () => {
      if (!autopilot) return fromControls();
      const view = botView();
      return view ? bot(view, FIXED_DT) : NO_INPUT;
    };
  }
  if (s.online && probe?.online !== s.online) {
    probe = new Probe(s.online);
    // Held here: by the time this hears of a close, the scene has already let go of the connection.
    const conn = s.conn;
    if (conn) {
      const report = (state: typeof conn.state): void => {
        if (state !== 'connecting') send({ t: 'event', player, text: `client connection ${state}${state === 'closed' && conn.closeReason ? `: ${conn.closeReason}` : ''}` });
      };
      // A local server can have answered before the first frame that sees the connection.
      report(conn.state);
      conn.onState(report);
    }
  }
});

game.events.on(Phaser.Core.Events.POST_RENDER, () => {
  const now = performance.now();
  const frameMs = lastFrameAt === null ? null : now - lastFrameAt;
  lastFrameAt = now;
  game.sound.mute = true;
  if (!probe || frameMs === null || document.hidden) return;
  probe.measure(frameMs, clock);
  overlay.draw(game.canvas, overlays, probe.frame, probe.online.predictor.state?.position ?? null, truth);
});

setInterval(() => {
  if (probe && !document.hidden) send({ t: 'sample', player, sample: probe.take() });
}, 500);

/** Does what a person would: connect, create or join the lab's room, and (the host) start once everyone is in. */
setInterval(() => {
  const s = scene();
  if (!s) return;
  if (!s.conn) {
    if (!s.connecting) s.connect(name);
    return;
  }
  const online = s.online;
  if (!online || s.conn.state !== 'open') return;
  if (!online.room) {
    if (clock?.roomCode) online.join(clock.roomCode);
    else if (player === 'p1' && clock) online.create(mode, false);
  } else if (online.isHost && online.room.phase === 'lobby' && online.room.members.length >= 4) {
    online.start();
  }
}, 700);

window.addEventListener('error', (e) => send({ t: 'event', player, text: `page error: ${e.message}` }));
window.addEventListener('unhandledrejection', (e) => send({ t: 'event', player, text: `page error: ${String(e.reason)}` }));

(window as unknown as { __LAB__: unknown }).__LAB__ = { game, probe: () => probe };
