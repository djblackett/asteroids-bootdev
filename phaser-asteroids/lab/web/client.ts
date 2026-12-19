/**
 * A lab client: the real game's boot and online scenes, flown by the autopilot and watched by the probe. Nothing in here is part
 * of a production build.
 */
import Phaser from 'phaser';
import { SCREEN_HEIGHT, SCREEN_WIDTH } from '../../src/core/constants';
import { NO_INPUT, type PlayerInput } from '../../src/core/player';
import { rememberNickname } from '../../src/ranked/localScores';
import { BootScene } from '../../src/scenes/BootScene';
import { SCENE_ONLINE, SCENE_START } from '../../src/scenes/keys';
import { OnlineScene } from '../../src/scenes/OnlineScene';
import type { PredictionStrategyName } from '../../src/net/client/prediction';
import type { InterpolationStrategyName } from '../../src/net/client/interpolation';
import { FIXED_DT } from '../../src/replay/constants';
import type { PlayerKey } from '../shared/conditions';
import type { OverlayKind } from '../shared/commands';
import { PLAYER_NAMES, type ToPage } from '../shared/messages';
import { botViewOf, createBot, type BotView } from './bot';
import { duellist } from './duellist';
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
let prediction: PredictionStrategyName | null = null;
let interpolation: InterpolationStrategyName | null = null;
let overlays: Record<OverlayKind, boolean> = { predicted: false, authoritative: false, rendered: false, interp: false };
let probe: Probe | null = null;
/** Arrival gaps of the lab's clock messages: a browser stall shows here whatever the game's link does. */
let lastClockAt: number | null = null;
const controlGaps: number[] = [];
/** Hidden time not yet reported. A hidden page draws nothing and sends no samples, so it says afterwards how long it was away. */
let hiddenSince: number | null = document.hidden ? performance.now() : null;
let hiddenMs = 0;
document.addEventListener('visibilitychange', () => {
  const now = performance.now();
  if (document.hidden) hiddenSince ??= now;
  else if (hiddenSince !== null) {
    hiddenMs += now - hiddenSince;
    hiddenSince = null;
  }
});

const bot = createBot(seed * 7919 + Number(player.slice(1)));
/** A tour with `"bot": "duellist"` flies the pages as duellists instead (docs/multiplayer-combat.md). */
const duel = params.get('bot') === 'duellist' ? duellist(seed * 7919 + Number(player.slice(1))) : null;
const overlay = new Overlay();

const send = labLink({ t: 'hello', role: 'client', player, renderer: gpuName(), browser: navigator.userAgent }, (m: ToPage) => {
  if (m.t === 'clock') {
    clock = m;
    const now = performance.now();
    if (lastClockAt !== null && !document.hidden) controlGaps.push(now - lastClockAt);
    lastClockAt = now;
  }
  else if (m.t === 'truth') {
    truth = m;
    probe?.addTruth(m);
  }
  else if (m.t === 'state') {
    autopilot = m.state.bots[player];
    prediction = m.state.prediction[player];
    interpolation = m.state.interpolation[player];
    overlays = m.state.overlays;
  }
});

function gpuName(): string {
  const gl = document.createElement('canvas').getContext('webgl');
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  return String((info && gl?.getParameter(info.UNMASKED_RENDERER_WEBGL)) || 'unknown');
}

function botView(): BotView | null {
  return botViewOf(probe?.frame ?? null, probe?.online.room?.mode === 'versus');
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
      if (duel) return duel({ frame: probe?.frame ?? null, now: performance.now() });
      const view = botView();
      return view ? bot(view, FIXED_DT) : NO_INPUT;
    };
  }
  if (s.online && prediction && s.online.predictor.strategyName !== prediction) s.online.predictor.setStrategy(prediction);
  if (s.online && interpolation && s.online.interpolator.strategyName !== interpolation) s.online.interpolator.setStrategy(interpolation);
  // The probe and the `interp` overlay read every drawn entity.
  if (s.online) s.online.interpolator.record = true;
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
  overlay.draw(game.canvas, overlays, probe.frame, probe.online.predictor.state?.position ?? null, overlays.authoritative ? truth : null, probe.online.interpolator);
});

setInterval(() => {
  if (probe && !document.hidden) {
    send({ t: 'sample', player, sample: { ...probe.take(), controlGapMs: controlGaps.splice(0), hiddenMs: Math.round(hiddenMs) } });
    hiddenMs = 0;
  }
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
