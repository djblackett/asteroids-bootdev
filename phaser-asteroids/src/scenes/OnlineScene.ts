import Phaser from 'phaser';
import { getAudio, type AudioDirector } from '../audio/phaserAudio';
import { SCREEN_HEIGHT, SCREEN_WIDTH } from '../core/constants';
import type { SimEvent } from '../core/game';
import { NO_INPUT, type PlayerInput } from '../core/player';
import { defaultRng } from '../core/rng';
import { Starfield } from '../core/starfield';
import { getHaptics } from '../haptics/gameHaptics';
import type { HapticManager } from '../haptics/hapticManager';
import { getGamepadHub } from '../input/gameGamepads';
import { getHeldKeys } from '../input/gameKeys';
import { getInputMode, getTouchControls } from '../input/gameTouch';
import type { GamepadHub } from '../input/gamepadHub';
import type { HeldKeys } from '../input/heldKeys';
import { createKeyPressRouter } from '../input/keyPress';
import { keySchemesFor } from '../input/keyboardControls';
import { readPlayerInputs } from '../input/playerInputs';
import type { TouchControls } from '../input/touchControls';
import { ConnectionError, NetConnection } from '../net/client/connection';
import { OnlineGame, type OnlineFrame } from '../net/client/onlineGame';
import { isPredictionStrategy, type PredictionMode, type PredictionStrategyName } from '../net/client/prediction';
import { isInterpolationStrategy, type InterpolationStrategyName } from '../net/client/interpolation';
import { inviteLink, multiplayerUrl } from '../net/client/serverUrl';
import { SERVER_TICK_RATE, normalizeRoomCode, type ServerMessage } from '../net/protocol';
import { nativeBack } from '../platform/nativeBack';
import { lastNickname, rememberNickname } from '../ranked/localScores';
import { sanitizeNickname } from '../ranked/nickname';
import { toCss } from '../render/colors';
import { ONLINE_PALETTE, drawStarfield, drawWorld } from '../render/worldRenderer';
import { AbilityHud, CachedText, ComboHud, KillStreakBanner } from '../ui/hud';
import { OnlineLobby, type LobbyModel, type LobbyScreen } from '../ui/onlineLobby';
import { addText, COLORS } from '../ui/text';
import { abilityLabels } from '../ui/touchLabels';
import { SCENE_ONLINE, SCENE_START } from './keys';

const TOKEN_KEY = 'asteroids.onlineSeat';
const FEED_LINES = 5;
const FEED_MS = 6000;
/** The link warning stays up this long after the controls come back (ms), so a flickering link reads as one warning. */
const LINK_WARNING_LINGER_MS = 600;
const LINK_WARNING_COLOR = 0xffb040;
const LINK_WARNINGS: Record<Exclude<PredictionMode, 'live'>, string> = {
  starved: 'CONNECTION UNSTABLE · YOUR CONTROLS ARE NOT REACHING THE SERVER',
  blind: 'CONNECTION UNSTABLE · NO UPDATES FROM THE SERVER · CONTROLS PAUSED',
};

interface FeedLine {
  text: string;
  color: string;
  at: number;
}

/** Session storage for the resume token: a reload of this tab gets its seat back; another tab is another player. */
function seatStorage(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * Online play. The scene owns the connection, the lobby panels (DOM, see ui/onlineLobby.ts) and the drawing; `OnlineGame` owns
 * everything about the network (prediction, interpolation). The world is whatever the server says it is: this scene only sends
 * the local controls and draws.
 */
export class OnlineScene extends Phaser.Scene {
  /** For browser tests (`?debug`): the live client. */
  online: OnlineGame | null = null;
  conn: NetConnection | null = null;

  private lobby!: OnlineLobby;
  private starfield!: Starfield;
  private starGfx!: Phaser.GameObjects.Graphics;
  private worldGfx!: Phaser.GameObjects.Graphics;
  private linkGfx!: Phaser.GameObjects.Graphics;
  private linkText!: CachedText;
  private linkWarning: { mode: Exclude<PredictionMode, 'live'>; at: number } | null = null;
  /** `?prediction=legacy` (and the other strategy names) for comparing prediction by hand. */
  private prediction: PredictionStrategyName | undefined;
  /** `?interpolation=fixed` (and the other strategy names) for comparing how other players and the world are drawn. */
  private interpolation: InterpolationStrategyName | undefined;
  private held!: HeldKeys;
  private pads!: GamepadHub;
  private touch!: TouchControls;
  private touchUi = false;
  private audio!: AudioDirector;
  private haptics!: HapticManager;
  private abilityHud!: AbilityHud;
  private comboHud!: ComboHud;
  private streakBanner!: KillStreakBanner;
  private scoreText!: CachedText;
  private livesText!: CachedText;
  private roomText!: CachedText;
  private centerText!: CachedText;
  private centerSub!: CachedText;
  private board: CachedText[] = [];
  private feedTexts: CachedText[] = [];
  private tags = new Map<number, Phaser.GameObjects.Text>();
  private feed: FeedLine[] = [];
  private lastFrameTime: number | null = null;
  private lastFrame: OnlineFrame | null = null;

  private name = '';
  private error = '';
  private status = '';
  private connecting = false;
  private menuOpen = false;
  private wantRoom: string | null = null;
  private leaving = false;
  private stopNativeBack: (() => void) | null = null;

  constructor() {
    super(SCENE_ONLINE);
  }

  init(): void {
    this.online = null;
    this.conn = null;
    this.feed = [];
    this.tags = new Map();
    this.board = [];
    this.feedTexts = [];
    this.lastFrameTime = null;
    this.lastFrame = null;
    this.error = '';
    this.status = '';
    this.connecting = false;
    this.menuOpen = false;
    this.leaving = false;
    const params = new URLSearchParams(window.location.search);
    this.wantRoom = normalizeRoomCode(params.get('room') ?? '');
    const prediction = params.get('prediction') ?? '';
    this.prediction = isPredictionStrategy(prediction) ? prediction : undefined;
    const interpolation = params.get('interpolation') ?? '';
    this.interpolation = isInterpolationStrategy(interpolation) ? interpolation : undefined;
    this.linkWarning = null;
    const stored = lastNickname();
    this.name = stored && stored !== 'Anonymous' ? stored : '';
  }

  create(): void {
    this.starfield = new Starfield(defaultRng);
    this.starGfx = this.add.graphics().setDepth(0);
    this.worldGfx = this.add.graphics().setDepth(1);
    this.linkGfx = this.add.graphics().setDepth(2);
    this.held = getHeldKeys(this);
    this.pads = getGamepadHub(this);
    this.pads.disarmAll('online scene');
    this.touch = getTouchControls(this);
    this.touchUi = getInputMode(this).isTouch;
    this.audio = getAudio(this);
    this.haptics = getHaptics(this);
    this.haptics.reset();
    this.audio.music.beginRun();
    this.audio.startMusicWhenUnlocked();

    const scale = this.touchUi ? 1.3 : 1;
    this.scoreText = new CachedText(addText(this, 10, 10, '', { size: Math.round(28 * scale), color: COLORS.white }).setDepth(10), COLORS.white, Math.round(28 * scale));
    this.livesText = new CachedText(addText(this, 10, 46, '', { size: Math.round(20 * scale), color: COLORS.white }).setDepth(10), COLORS.white, Math.round(20 * scale));
    this.abilityHud = new AbilityHud(this, 0, scale);
    this.comboHud = new ComboHud(this, true);
    this.streakBanner = new KillStreakBanner(this);
    this.roomText = new CachedText(addText(this, SCREEN_WIDTH / 2, 12, '', { size: 18, color: COLORS.dim, originX: 0.5 }).setDepth(10), COLORS.dim, 18);
    this.centerText = new CachedText(addText(this, SCREEN_WIDTH / 2, SCREEN_HEIGHT / 2 - 20, '', { size: 72, originX: 0.5, originY: 0.5 }).setDepth(12), COLORS.white, 72);
    this.centerSub = new CachedText(addText(this, SCREEN_WIDTH / 2, SCREEN_HEIGHT / 2 + 40, '', { size: 24, color: COLORS.hint, originX: 0.5, originY: 0.5 }).setDepth(12), COLORS.hint, 24);
    const warningCss = toCss(LINK_WARNING_COLOR);
    this.linkText = new CachedText(addText(this, SCREEN_WIDTH / 2, 38, '', { size: 18, color: warningCss, originX: 0.5 }).setDepth(11), warningCss, 18);
    for (let i = 0; i < 8; i++) {
      this.board.push(new CachedText(addText(this, SCREEN_WIDTH - 10, 10 + i * 24, '', { size: 18, originX: 1 }).setDepth(10), COLORS.white, 18));
    }
    for (let i = 0; i < FEED_LINES; i++) {
      this.feedTexts.push(new CachedText(addText(this, 10, SCREEN_HEIGHT - 30 - i * 24, '', { size: 17 }).setDepth(10), COLORS.white, 17));
    }

    this.lobby = new OnlineLobby({
      connect: (name) => this.connect(name),
      create: (mode, isPublic) => this.online?.create(mode, isPublic),
      join: (code) => {
        this.error = '';
        this.online?.join(code);
      },
      refresh: () => this.online?.listRooms(),
      leave: () => {
        this.menuOpen = false;
        this.online?.leave();
      },
      start: () => this.online?.start(),
      setMode: (mode) => this.online?.setMode(mode),
      addBot: (profile) => this.online?.addBot(profile),
      removeBot: (id) => this.online?.removeBot(id),
      resume: () => (this.menuOpen = false),
      toTitle: () => this.toTitle(),
      changeName: () => this.disconnect(),
    });

    const keyboard = this.input.keyboard;
    keyboard?.on(Phaser.Input.Keyboard.Events.ANY_KEY_DOWN, createKeyPressRouter((code) => this.onKey(code)));
    const stopPause = this.touch.onPauseTap(() => this.toggleMenu());
    this.stopNativeBack = nativeBack.setHandler(() => {
      this.back();
      return true;
    });
    this.events.once(Phaser.Scenes.Events.SHUTDOWN, () => {
      stopPause();
      this.stopNativeBack?.();
      this.touch.setLayer('off');
      this.lobby.destroy();
      this.online?.dispose();
      this.conn?.close();
      this.audio.sfx.stopAll();
      this.audio.music.setMegaPowerActive(false);
      this.haptics.reset();
      for (const tag of this.tags.values()) tag.destroy();
      if (new URLSearchParams(window.location.search).has('debug')) delete (window as unknown as { __ONLINE__?: unknown }).__ONLINE__;
    });

    // Back in this tab after a reload: take the seat back at once. Arriving with an invite and a known name: straight in.
    const seat = seatStorage()?.getItem(TOKEN_KEY);
    if (seat || (this.wantRoom && this.name)) this.connect(this.name || 'Anonymous', seat ?? undefined);
  }

  // --- connection ---------------------------------------------------------------------------------------------------------------

  private connect(rawName: string, token?: string): void {
    if (this.connecting) return;
    const checked = sanitizeNickname(rawName);
    if (!checked.ok) {
      this.error = checked.message;
      return;
    }
    this.name = checked.value;
    rememberNickname(checked.value);
    this.error = '';
    this.status = '';
    this.connecting = true;
    this.disposeConnection();
    // A seat this tab still holds is asked for again, so connecting after a lost connection cannot leave two of one player.
    const seat = token ?? seatStorage()?.getItem(TOKEN_KEY) ?? undefined;
    const conn = new NetConnection({ url: multiplayerUrl(window.location), name: this.name, ...(seat ? { token: seat } : {}) });
    const online = new OnlineGame(conn, { prediction: this.prediction, interpolation: this.interpolation });
    this.conn = conn;
    this.online = online;
    if (new URLSearchParams(window.location.search).has('debug')) {
      (window as unknown as { __ONLINE__?: unknown }).__ONLINE__ = { game: online, conn, scene: this };
    }
    online.on((m) => this.onMessage(m));
    conn.onState((state) => {
      if (state === 'closed' && this.conn === conn && !this.leaving) {
        this.error = conn.closeReason || 'Disconnected from the server.';
        this.disposeConnection();
      }
    });
    conn.connect().then(
      () => {
        if (this.conn !== conn) return;
        this.connecting = false;
        // A resumed seat is already in its room (the server re-sends it); only a fresh connection follows the invite.
        if (!online.room && !conn.resumed) {
          if (this.wantRoom) online.join(this.wantRoom);
          else online.listRooms();
        }
        this.wantRoom = null;
      },
      (e: unknown) => {
        if (this.conn !== conn) return;
        this.connecting = false;
        this.error = e instanceof ConnectionError ? e.message : 'Could not reach the multiplayer server.';
        this.status = `Server: ${multiplayerUrl(window.location)}`;
        this.disposeConnection();
      },
    );
  }

  private disposeConnection(): void {
    this.online?.dispose();
    this.conn?.close();
    this.online = null;
    this.conn = null;
    this.connecting = false;
    this.menuOpen = false;
  }

  /** CHANGE (name): back to the name panel, giving up the seat. */
  private disconnect(): void {
    seatStorage()?.removeItem(TOKEN_KEY);
    this.leaving = true;
    this.disposeConnection();
    this.leaving = false;
  }

  private onMessage(m: ServerMessage): void {
    switch (m.t) {
      case 'welcome':
        // Every welcome, not only the first: a resume that failed comes with a new token.
        if (this.conn) seatStorage()?.setItem(TOKEN_KEY, this.conn.token);
        break;
      case 'error':
        // A seat that is gone is not an error to show; if the player was in a room, 'left' has already said so.
        if (m.code === 'resume_failed') this.online?.listRooms();
        else this.error = m.msg;
        break;
      case 'room':
        this.error = '';
        break;
      case 'left':
        this.feed = [];
        this.menuOpen = false;
        this.online?.listRooms();
        if (m.reason === 'removed') this.error = 'You were away too long and lost your seat.';
        break;
      default:
        break;
    }
  }

  private toTitle(): void {
    seatStorage()?.removeItem(TOKEN_KEY);
    this.leaving = true;
    if (this.online?.room) this.online.leave();
    this.scene.start(SCENE_START);
  }

  // --- input ------------------------------------------------------------------------------------------------------------------

  private onKey(code: string): void {
    if (code === 'KeyM') return void this.audio.music.toggleMuted();
    if (code === 'Escape') return this.back();
  }

  private back(): void {
    if (this.lobby.open) this.lobby.escape();
    else this.toggleMenu();
  }

  private toggleMenu(): void {
    if (!this.online?.room) return;
    this.menuOpen = !this.menuOpen;
    if (this.menuOpen) this.touch.releaseAll();
  }

  private readInput(): PlayerInput {
    if (this.lobby.open) return NO_INPUT;
    return readPlayerInputs(this.held, this.pads, keySchemesFor(1), this.touchUi ? this.touch : undefined)[0] ?? NO_INPUT;
  }

  private handlePads(): void {
    for (const press of this.pads.drainPresses()) {
      if (press.button === 'start') this.toggleMenu();
      else if (press.button === 'back' || (press.button === 'b' && this.lobby.open)) this.back();
    }
  }

  // --- frame ------------------------------------------------------------------------------------------------------------------

  override update(time: number): void {
    const dt = this.lastFrameTime === null ? 0 : Math.max(0, (time - this.lastFrameTime) / 1000);
    this.lastFrameTime = time;
    this.handlePads();
    const online = this.online;
    const events = online ? online.update(dt, () => this.readInput()) : [];
    const frame = online?.room && (online.room.phase === 'playing' || online.room.phase === 'results') ? online.frame() : null;
    if (frame) this.lastFrame = frame;

    this.starfield.scroll({ x: 6 * dt, y: 3 * dt });
    drawStarfield(this.starGfx, this.starfield);
    this.handleEvents(events, time, frame);
    this.drawFrame(frame, time);
    this.updateHud(frame, time);
    this.drawLinkWarning(frame, time);
    this.lobby.update(this.lobbyModel());

    const driving = !!online?.driving && !this.lobby.open;
    if (this.touchUi) {
      // 'menu' (not 'off') outside play: it carries the system controls, i.e. the Fullscreen button, over the lobby, pause and results.
      this.touch.setLayer(driving ? 'play' : 'menu');
      if (driving && frame?.me) this.touch.setAbilities(abilityLabels(frame.me));
    }
    this.audio.music.setMegaPowerActive(!!frame?.me?.megaPower.active);
  }

  private colorOf(playerNumber: number): number {
    const ship = this.lastFrame?.ships.find((s) => s.playerNumber === playerNumber);
    return ONLINE_PALETTE[ship?.color ?? 0] ?? 0xffffff;
  }

  private nameOf(playerNumber: number | undefined): string {
    if (playerNumber === undefined) return '?';
    const member = this.online?.room?.members.find((m) => m.ship === playerNumber);
    if (!member) return `Ship ${playerNumber}`;
    // An AI teammate is marked by the server's flag, not by what it is called.
    return member.bot && !member.name.startsWith('BOT ') ? `BOT ${member.name}` : member.name;
  }

  private drawFrame(frame: OnlineFrame | null, time: number): void {
    if (!frame) {
      this.worldGfx.clear();
      for (const tag of this.tags.values()) tag.setVisible(false);
      return;
    }
    drawWorld(this.worldGfx, frame.world, time, { colorOf: (n) => this.colorOf(n) });
    const s = frame.over ? 0 : frame.shake;
    if (s > 0) this.worldGfx.setPosition(Phaser.Math.FloatBetween(-s, s), Phaser.Math.FloatBetween(-s, s));
    else this.worldGfx.setPosition(0, 0);

    // Name tags above every ship still flying.
    const seen = new Set<number>();
    for (const ship of frame.ships) {
      if (ship.lives <= 0) continue;
      seen.add(ship.playerNumber);
      let tag = this.tags.get(ship.playerNumber);
      if (!tag) {
        tag = addText(this, 0, 0, '', { size: 14, originX: 0.5, originY: 1 }).setDepth(9);
        this.tags.set(ship.playerNumber, tag);
      }
      const mine = ship.playerNumber === frame.myShip;
      const label = mine ? 'YOU' : this.nameOf(ship.playerNumber);
      if (tag.text !== label) tag.setText(label);
      const color = toCss(ONLINE_PALETTE[ship.color] ?? 0xffffff);
      if (tag.style.color !== color) tag.setColor(color);
      tag.setPosition(ship.drawX, ship.drawY - 28).setVisible(true).setAlpha(mine ? 0.7 : 1);
    }
    for (const [n, tag] of this.tags) if (!seen.has(n)) tag.setVisible(false);
  }

  /**
   * When the connection is too poor to predict the ship (see `PredictionMode`), say so, and ring the ship: it is now showing what
   * the server does with it, or coasting with the controls paused, not following the controls.
   */
  private drawLinkWarning(frame: OnlineFrame | null, time: number): void {
    const mode = this.online?.predictor.mode ?? 'live';
    const flying = !!frame?.me && !frame.over && this.online?.driving === true;
    if (flying && mode !== 'live') this.linkWarning = { mode, at: time };
    const warning = flying && this.linkWarning && time - this.linkWarning.at < LINK_WARNING_LINGER_MS ? this.linkWarning : null;
    this.linkGfx.clear();
    this.linkText.set(warning ? LINK_WARNINGS[warning.mode] : '');
    this.linkText.setVisible(!!warning);
    if (!warning || !frame?.me) return;
    const pulse = 0.55 + 0.35 * Math.sin(time / 120);
    const { x, y } = frame.me.position;
    this.linkGfx.lineStyle(3, LINK_WARNING_COLOR, pulse);
    this.linkGfx.strokeCircle(x, y, frame.me.radius + 12);
    // A gap in the ring: from a glance, it is not a shield.
    this.linkGfx.lineStyle(5, 0x000000, 1);
    this.linkGfx.beginPath();
    this.linkGfx.arc(x, y, frame.me.radius + 12, -Math.PI / 2 - 0.35, -Math.PI / 2 + 0.35);
    this.linkGfx.strokePath();
  }

  private handleEvents(events: readonly SimEvent[], time: number, frame: OnlineFrame | null): void {
    if (events.length === 0) return;
    this.audio.sfx.handle(events);
    const mine = frame?.myShip ?? null;
    if (this.touchUi) this.haptics.handle(events.filter((e) => !('player' in e) || e.player === undefined || e.player === mine));
    for (const e of events) {
      if (e.type === 'player_hit' && e.player !== undefined) {
        const victim = this.nameOf(e.player);
        const text =
          e.by !== undefined
            ? `${this.nameOf(e.by)} shot down ${victim}`
            : e.source === 'ufo' || e.source === 'ufo_shot'
              ? `A UFO got ${victim}`
              : `${victim} hit an asteroid`;
        this.pushFeed(text, toCss(this.colorOf(e.by ?? e.player)), time);
      } else if (e.type === 'player_eliminated') {
        this.pushFeed(`${this.nameOf(e.player)} is OUT`, '#ff6464', time);
      } else if (e.type === 'player_revived') {
        this.pushFeed(`${this.nameOf(e.by)} revived ${this.nameOf(e.player)}`, '#00ff64', time);
      } else if (e.type === 'ufo_destroyed' && e.player !== undefined) {
        this.pushFeed(`${this.nameOf(e.player)} downed a UFO (+${e.points})`, toCss(this.colorOf(e.player)), time);
      } else if (e.type === 'kill_streak') {
        this.pushFeed(`TEAM STREAK: ${e.name}`, toCss(e.color), time);
      }
    }
  }

  private pushFeed(text: string, color: string, at: number): void {
    this.feed.unshift({ text, color, at });
    this.feed.length = Math.min(this.feed.length, FEED_LINES);
  }

  private updateHud(frame: OnlineFrame | null, time: number): void {
    const online = this.online;
    const room = online?.room ?? null;
    const me = frame?.me ?? null;
    const inRound = !!frame && room !== null;

    this.scoreText.setVisible(inRound);
    this.livesText.setVisible(inRound);
    if (inRound && frame) {
      const myShip = frame.ships.find((s) => s.playerNumber === frame.myShip);
      this.scoreText.set(`Score: ${myShip?.score ?? 0}`, toCss(ONLINE_PALETTE[myShip?.color ?? 0] ?? 0xffffff));
      this.livesText.set(myShip ? `Lives: ${Math.max(0, myShip.lives)}` : 'SPECTATING', myShip ? COLORS.white : COLORS.dim);
    }
    const abilityView = {
      players: me ? [me] : [],
      isGameOver: !frame || frame.over,
      reviveOnField: !!frame?.world.powerups.some((p) => p.type === 'revive'),
      slowMotion: { active: (frame?.slowMotion ?? 0) > 0, timer: frame?.slowMotion ?? 0 },
      config: { livesMode: 'independent' as const },
    };
    this.abilityHud.update(abilityView, time);
    this.comboHud.update({ combo: { count: frame?.comboCount ?? 0 }, isGameOver: !frame || frame.over });
    this.streakBanner.update({ streakBanner: frame?.banner ?? null, isGameOver: !frame || frame.over });

    // Top centre: where you are and how the link is.
    const rtt = this.conn?.rttMs;
    const link = this.conn?.state === 'reconnecting' ? 'RECONNECTING...' : rtt != null ? `${Math.round(rtt)} ms` : '';
    this.roomText.set(room ? `ROOM ${room.code} · ${room.mode === 'coop' ? 'CO-OP' : 'VERSUS'} · ROUND ${Math.max(1, room.round)} · ${link}` : '');
    this.roomText.setVisible(!!room && room.phase !== 'lobby');

    // Scoreboard (top right): everyone in the round, best first.
    const ships = [...(frame?.ships ?? [])].sort((a, b) => b.score - a.score);
    this.board.forEach((line, i) => {
      const ship = ships[i];
      line.setVisible(!!ship && inRound);
      if (!ship) return;
      const out = ship.lives <= 0;
      line.set(`${this.nameOf(ship.playerNumber).slice(0, 12).padEnd(12)} ${String(ship.score).padStart(6)}  ${out ? 'OUT' : `x${ship.lives}`}`, out ? COLORS.dead : toCss(ONLINE_PALETTE[ship.color] ?? 0xffffff));
    });

    // Kill feed (bottom left), newest at the bottom.
    this.feed = this.feed.filter((f) => time - f.at < FEED_MS);
    this.feedTexts.forEach((line, i) => {
      const entry = this.feed[i];
      line.setVisible(!!entry && inRound);
      if (entry) {
        line.set(entry.text, entry.color);
        line.text.setAlpha(Math.min(1, (FEED_MS - (time - entry.at)) / 1000));
      }
    });

    // Centre: countdown, spectating, out, reconnecting.
    let big = '';
    let sub = '';
    if (room?.phase === 'countdown') {
      big = String(Math.max(1, Math.ceil(this.phaseSecondsLeft(room.phaseTicks))));
      sub = `ROUND ${room.round + 1} · ${room.mode === 'coop' ? 'CO-OP' : 'VERSUS'}`;
    } else if (this.conn?.state === 'reconnecting') {
      big = '';
      sub = 'CONNECTION LOST · RECONNECTING...';
    } else if (room?.phase === 'playing' && frame && !frame.over && !this.lobby.open) {
      const myShip = frame.ships.find((s) => s.playerNumber === frame.myShip);
      if (!myShip) sub = 'SPECTATING · YOU JOIN THE NEXT ROUND';
      else if (myShip.lives <= 0) sub = room.mode === 'coop' ? 'YOU ARE OUT · A TEAMMATE CAN REVIVE YOU' : 'YOU ARE OUT · WATCH THEM FIGHT IT OUT';
    }
    this.centerText.set(big);
    this.centerSub.set(sub);
    this.centerText.setVisible(big !== '');
    this.centerSub.setVisible(sub !== '');
  }

  /** The countdown / results timer, counted down locally from the last room update. */
  private phaseAnchor: { round: number; phase: string; ticks: number; at: number } | null = null;

  private phaseSecondsLeft(ticks: number): number {
    const room = this.online?.room;
    if (!room) return 0;
    const now = this.time.now;
    const a = this.phaseAnchor;
    if (!a || a.round !== room.round || a.phase !== room.phase || a.ticks !== ticks) this.phaseAnchor = { round: room.round, phase: room.phase, ticks, at: now };
    const anchor = this.phaseAnchor as NonNullable<OnlineScene['phaseAnchor']>;
    return Math.max(0, anchor.ticks / SERVER_TICK_RATE - (now - anchor.at) / 1000);
  }

  private lobbyModel(): LobbyModel {
    const online = this.online;
    const room = online?.room ?? null;
    let screen: LobbyScreen;
    if (!online || !this.conn) screen = this.connecting ? 'connecting' : 'name';
    else if (this.connecting || this.conn.state === 'connecting') screen = 'connecting';
    else if (!room) screen = 'home';
    else if (room.phase === 'lobby') screen = 'room';
    else if (room.phase === 'results') screen = 'results';
    else screen = this.menuOpen ? 'menu' : 'none';
    if (screen !== 'menu' && screen !== 'none') this.menuOpen = false;
    return {
      screen,
      name: this.name,
      error: this.error,
      status: this.status,
      rooms: online?.rooms ?? [],
      room,
      you: online?.you ?? '',
      isHost: online?.isHost ?? false,
      nextRoundIn: room?.phase === 'results' ? Math.max(1, Math.ceil(this.phaseSecondsLeft(room.phaseTicks))) : null,
      inviteLink: room ? inviteLink(window.location.href, room.code) : '',
      modes: this.conn?.modes ?? ['coop'],
      bots: this.conn?.bots ?? null,
    };
  }
}
