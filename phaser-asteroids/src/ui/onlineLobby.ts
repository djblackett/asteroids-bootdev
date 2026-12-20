import { normalizeRoomCode, type MemberInfo, type RoomInfo, type RoomMode, type RoomSummary } from '../net/protocol';
import { ONLINE_PALETTE } from '../render/worldRenderer';
import { toCss } from '../render/colors';
import './online.css';

/** Which panel is shown. `none`: the game is being played (or counted down) and the field is clear. */
export type LobbyScreen = 'name' | 'connecting' | 'home' | 'room' | 'results' | 'menu' | 'none';

export interface LobbyActions {
  connect(name: string): void;
  create(mode: RoomMode, isPublic: boolean): void;
  join(code: string): void;
  refresh(): void;
  leave(): void;
  start(): void;
  setMode(mode: RoomMode): void;
  addBot(profile?: string): void;
  removeBot(id: string): void;
  resume(): void;
  toTitle(): void;
  changeName(): void;
}

/** What the panels show, read fresh every frame. */
export interface LobbyModel {
  screen: LobbyScreen;
  name: string;
  error: string;
  status: string;
  rooms: readonly RoomSummary[];
  room: RoomInfo | null;
  you: string;
  isHost: boolean;
  /** Seconds left before the next round (results), or null. */
  nextRoundIn: number | null;
  inviteLink: string;
  /** The room modes this server offers (versus is a feature flag that production leaves off). */
  modes: readonly RoomMode[];
  /** The server's bots offer (private co-op rooms), or null. `profiles` are simulated networks, development servers only. */
  bots: { max: number; profiles: readonly string[] } | null;
}

type Child = Node | string | null | undefined | false;

/** Tiny element builder. Text is always set as text, never parsed as HTML: player names come from other players. */
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key === 'text') el.textContent = String(value);
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value as EventListener);
    else if (key === 'style') el.setAttribute('style', String(value));
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}

const MODE_LABEL: Record<RoomMode, string> = { coop: 'CO-OP', versus: 'VERSUS' };
const MODE_HELP: Record<RoomMode, string> = {
  coop: 'Everyone against the asteroids and UFOs. Shots pass through teammates; REVIVE pickups bring a downed teammate back.',
  versus: 'Every ship for itself. Shots and lasers hurt other ships (+250 a life), and the last ship flying wins the round (+500).',
};

/**
 * The online menus as DOM over the canvas (typing a name or a room code needs real inputs). Rebuilt only when what it shows
 * changes, so typing and focus are never disturbed by the 60 fps update.
 */
export class OnlineLobby {
  readonly root: HTMLDivElement;
  private shownKey = '';
  private screen: LobbyScreen = 'none';
  private createMode: RoomMode = 'coop';
  private createPublic = true;
  private nameInput: HTMLInputElement | null = null;
  private codeInput: HTMLInputElement | null = null;

  constructor(
    private readonly actions: LobbyActions,
    private readonly doc: Document = document,
  ) {
    this.root = h('div', { class: 'hh-online', 'data-online-lobby': true });
    this.root.hidden = true;
    // Keys typed into the panel belong to the panel: the game's own key handling (and Phaser's) never sees them.
    this.root.addEventListener('keydown', (e) => {
      const typing = e.target instanceof HTMLInputElement;
      if (e.key === 'Escape') {
        e.stopPropagation();
        this.escape();
        return;
      }
      if (typing || e.key === 'Enter' || e.key === ' ') e.stopPropagation();
    });
    this.root.addEventListener('keyup', (e) => e.stopPropagation());
    this.doc.body.append(this.root);
  }

  destroy(): void {
    this.root.remove();
  }

  /** Whether a panel is up (the game then ignores keys and pad buttons meant for the menus). */
  get open(): boolean {
    return this.screen !== 'none';
  }

  get currentScreen(): LobbyScreen {
    return this.screen;
  }

  /** Escape (or the pad's B / BACK) on a panel. */
  escape(): void {
    if (this.screen === 'menu') this.actions.resume();
    else if (this.screen === 'room' || this.screen === 'results') this.actions.leave();
    else if (this.screen === 'home' || this.screen === 'name' || this.screen === 'connecting') this.actions.toTitle();
  }

  update(model: LobbyModel): void {
    const key = this.keyOf(model);
    if (key === this.shownKey) return;
    const screenChanged = model.screen !== this.screen;
    this.shownKey = key;
    this.screen = model.screen;
    this.root.hidden = model.screen === 'none';
    if (model.screen === 'none') {
      this.root.replaceChildren();
      return;
    }
    // Keep what the player is typing across a redraw of the same screen.
    const typedName = this.nameInput?.value;
    const typedCode = this.codeInput?.value;
    const focused = this.doc.activeElement;
    const refocus = focused === this.nameInput ? 'name' : focused === this.codeInput ? 'code' : null;
    this.root.replaceChildren(this.build(model));
    if (!screenChanged) {
      if (typedName !== undefined && this.nameInput) this.nameInput.value = typedName;
      if (typedCode !== undefined && this.codeInput) this.codeInput.value = typedCode;
      if (refocus === 'name') this.nameInput?.focus();
      if (refocus === 'code') this.codeInput?.focus();
    } else {
      (this.nameInput ?? this.root.querySelector<HTMLElement>('[data-autofocus]'))?.focus();
    }
  }

  private keyOf(m: LobbyModel): string {
    const base = `${m.screen}|${m.error}|${m.status}|${this.createMode}|${this.createPublic}`;
    switch (m.screen) {
      case 'home':
        return `${base}|${m.name}|${JSON.stringify(m.rooms)}`;
      case 'room':
      case 'results':
      case 'menu':
        return `${base}|${m.isHost}|${m.nextRoundIn}|${JSON.stringify(m.room)}`;
      default:
        return base;
    }
  }

  private build(m: LobbyModel): HTMLElement {
    this.nameInput = null;
    this.codeInput = null;
    switch (m.screen) {
      case 'name':
      case 'connecting':
        return this.buildName(m);
      case 'home':
        return this.buildHome(m);
      case 'room':
        return this.buildRoom(m);
      case 'results':
        return this.buildResults(m);
      case 'menu':
        return this.buildMenu(m);
      default:
        return h('div');
    }
  }

  private footer(m: LobbyModel): HTMLElement[] {
    return [h('p', { class: 'hh-error', role: 'alert', text: m.error }), h('p', { class: 'hh-status', text: m.status })];
  }

  private buildName(m: LobbyModel): HTMLElement {
    const busy = m.screen === 'connecting';
    const input = h('input', {
      class: 'hh-input',
      id: 'hh-name',
      type: 'text',
      maxlength: 32,
      autocomplete: 'nickname',
      spellcheck: 'false',
      placeholder: 'Anonymous',
      'aria-label': 'Your name',
      disabled: busy,
    });
    input.value = m.name;
    this.nameInput = input;
    const go = (): void => this.actions.connect(input.value);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
    });
    return h(
      'div',
      { class: 'hh-panel hh-compact', 'data-screen': 'name' },
      h('h2', { class: 'hh-title', text: 'PLAY ONLINE' }),
      h('p', { class: 'hh-sub', text: this.tagline(m) }),
      h('label', { class: 'hh-label', for: 'hh-name', text: 'YOUR NAME' }),
      input,
      h(
        'div',
        { class: 'hh-row' },
        h('button', { class: 'hh-btn hh-quiet', type: 'button', 'data-action': 'title', onclick: () => this.actions.toTitle(), text: 'BACK' }),
        h('button', { class: 'hh-btn hh-primary', type: 'button', 'data-action': 'connect', disabled: busy, onclick: go, text: busy ? 'CONNECTING...' : 'CONNECT' }),
      ),
      ...this.footer(m),
    );
  }

  private tagline(m: LobbyModel): string {
    return m.modes.includes('versus') ? 'Co-op or versus, in a room of friends.' : 'Fly together against the asteroids and UFOs.';
  }

  private buildHome(m: LobbyModel): HTMLElement {
    const code = h('input', {
      class: 'hh-input hh-code',
      id: 'hh-code',
      type: 'text',
      maxlength: 6,
      autocomplete: 'off',
      autocapitalize: 'characters',
      spellcheck: 'false',
      placeholder: 'CODE',
      'aria-label': 'Room code',
    });
    this.codeInput = code;
    const join = (): void => {
      const normal = normalizeRoomCode(code.value);
      if (normal) this.actions.join(normal);
      else code.focus();
    };
    code.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') join();
    });
    const toggle = (label: string, pressed: boolean, onclick: () => void, action: string): HTMLButtonElement =>
      h('button', { class: 'hh-btn hh-toggle', type: 'button', 'aria-pressed': String(pressed), 'data-action': action, onclick, text: label });

    const rooms = m.rooms.length
      ? m.rooms.map((r) =>
          h(
            'li',
            { 'data-room': r.code },
            h('span', { class: 'hh-grow' }, `${r.code}  `, h('span', { class: 'hh-dim', text: `${MODE_LABEL[r.mode]} · ${r.host} · ${r.phase === 'lobby' ? 'WAITING' : 'IN PLAY'}` })),
            h('span', { text: `${r.players}/${r.maxPlayers}` }),
            h('button', { class: 'hh-btn', type: 'button', 'data-action': 'join-listed', onclick: () => this.actions.join(r.code), text: 'JOIN' }),
          ),
        )
      : [h('li', { class: 'hh-empty', text: 'No open rooms right now. Create one!' })];

    return h(
      'div',
      { class: 'hh-panel', 'data-screen': 'home' },
      h('h2', { class: 'hh-title', text: 'PLAY ONLINE' }),
      h('p', { class: 'hh-sub' }, 'Playing as ', h('span', { style: 'color:#64c8ff', text: m.name }), '  ', h('button', { class: 'hh-btn hh-quiet', type: 'button', style: 'min-height:32px;font-size:14px', 'data-action': 'rename', onclick: () => this.actions.changeName(), text: 'CHANGE' })),
      h('span', { class: 'hh-label', text: 'NEW ROOM' }),
      h(
        'div',
        { class: 'hh-row' },
        // Only the modes the server offers: with one, there is nothing to choose.
        ...(m.modes.length > 1
          ? m.modes.map((mode) => toggle(MODE_LABEL[mode], this.createMode === mode, () => this.setCreate(mode, this.createPublic, m), `mode-${mode}`))
          : []),
        toggle(this.createPublic ? 'LISTED' : 'PRIVATE', this.createPublic, () => this.setCreate(this.createMode, !this.createPublic, m), 'listed'),
      ),
      h('p', { class: 'hh-status', style: 'text-align:left;margin:0', text: MODE_HELP[this.createMode] }),
      h(
        'div',
        { class: 'hh-row' },
        h('button', { class: 'hh-btn hh-primary', type: 'button', 'data-action': 'create', 'data-autofocus': true, onclick: () => this.actions.create(this.createMode, this.createPublic), text: 'CREATE ROOM' }),
      ),
      h('span', { class: 'hh-label', text: 'JOIN WITH A CODE' }),
      h('div', { class: 'hh-row' }, code, h('button', { class: 'hh-btn hh-gold', type: 'button', 'data-action': 'join', onclick: join, text: 'JOIN' })),
      h(
        'span',
        { class: 'hh-label', style: 'display:flex;justify-content:space-between;align-items:center' },
        'OPEN ROOMS',
        h('button', { class: 'hh-btn hh-quiet', type: 'button', style: 'min-height:32px;font-size:14px', 'data-action': 'refresh', onclick: () => this.actions.refresh(), text: 'REFRESH' }),
      ),
      h('ul', { class: 'hh-list', 'data-list': 'rooms' }, ...rooms),
      h('div', { class: 'hh-row' }, h('button', { class: 'hh-btn hh-quiet', type: 'button', 'data-action': 'title', onclick: () => this.actions.toTitle(), text: 'BACK TO TITLE' })),
      ...this.footer(m),
    );
  }

  private setCreate(mode: RoomMode, isPublic: boolean, m: LobbyModel): void {
    this.createMode = mode;
    this.createPublic = isPublic;
    this.shownKey = '';
    this.update(m);
  }

  private members(m: LobbyModel, room: RoomInfo, extra: (member: MemberInfo) => Child = () => null): HTMLElement {
    return h(
      'ul',
      { class: 'hh-list', 'data-list': 'members' },
      ...room.members.map((member) =>
        h(
          'li',
          { 'data-member': member.id },
          h('span', { class: 'hh-swatch', style: `background:${toCss(ONLINE_PALETTE[member.color] ?? 0xffffff)}` }),
          h('span', { class: 'hh-grow', text: member.name }),
          member.bot && h('span', { class: 'hh-tag hh-bot', 'data-bot': true, text: member.profile ? `BOT · ${member.profile.toUpperCase()}` : 'BOT' }),
          member.id === m.you && h('span', { class: 'hh-tag hh-you', text: 'YOU' }),
          member.host && h('span', { class: 'hh-tag', text: 'HOST' }),
          !member.connected && h('span', { class: 'hh-tag hh-away', text: 'RECONNECTING' }),
          extra(member),
          h('span', { class: 'hh-dim', text: member.wins && room.mode === 'versus' ? `${member.wins} WIN${member.wins > 1 ? 'S' : ''}` : '' }),
        ),
      ),
    );
  }

  /** The host's REMOVE beside each bot. */
  private removeButton(m: LobbyModel): (member: MemberInfo) => Child {
    return (member) =>
      m.isHost && member.bot
        ? h('button', { class: 'hh-btn hh-quiet hh-small', type: 'button', 'data-action': 'remove-bot', 'data-bot-id': member.id, onclick: () => this.actions.removeBot(member.id), text: 'REMOVE' })
        : null;
  }

  /**
   * The host's way to fill the room with AI teammates, on servers that offer them and in rooms that can have them (private
   * co-op). A server that offers simulated networks (development) adds a choice of one for the next bot.
   */
  private botRow(m: LobbyModel, room: RoomInfo): Child {
    if (!m.bots || !m.isHost || room.mode !== 'coop' || room.public) return null;
    const bots = room.members.filter((x) => x.bot).length;
    const can = bots < m.bots.max && room.members.length < room.maxPlayers;
    const profile = m.bots.profiles.length
      ? h(
          'select',
          { class: 'hh-input hh-profile', 'data-bot-profile': true, 'aria-label': 'Simulated network for the next bot' },
          h('option', { value: '', text: 'NO SIMULATED NETWORK' }),
          ...m.bots.profiles.map((p) => h('option', { value: p, text: p.toUpperCase() })),
        )
      : null;
    return h(
      'div',
      { class: 'hh-row', 'data-row': 'bots' },
      h('button', {
        class: 'hh-btn',
        type: 'button',
        'data-action': 'add-bot',
        disabled: !can,
        onclick: () => this.actions.addBot(profile?.value || undefined),
        text: can ? '+ ADD BOT' : room.members.length >= room.maxPlayers ? 'ROOM FULL' : 'BOT LIMIT',
      }),
      profile,
    );
  }

  private inviteRow(m: LobbyModel): HTMLElement {
    const link = h('input', { class: 'hh-input', type: 'text', readonly: true, 'aria-label': 'Invite link', 'data-invite': true });
    link.value = m.inviteLink;
    const copy = h('button', {
      class: 'hh-btn',
      type: 'button',
      'data-action': 'copy',
      text: 'COPY LINK',
      onclick: () => {
        link.select();
        void navigator.clipboard?.writeText(m.inviteLink).then(
          () => (copy.textContent = 'COPIED'),
          () => undefined,
        );
      },
    });
    return h('div', { class: 'hh-link' }, link, copy);
  }

  private buildRoom(m: LobbyModel): HTMLElement {
    const room = m.room as RoomInfo;
    const hostRow = m.isHost && m.modes.length > 1
      ? h(
          'div',
          { class: 'hh-row' },
          ...m.modes.map((mode) =>
            h('button', { class: 'hh-btn hh-toggle', type: 'button', 'aria-pressed': String(room.mode === mode), 'data-action': `room-${mode}`, onclick: () => this.actions.setMode(mode), text: MODE_LABEL[mode] }),
          ),
        )
      : h('p', { class: 'hh-status', text: m.isHost ? `${MODE_LABEL[room.mode]} · press START when everyone is here` : `${MODE_LABEL[room.mode]} · waiting for the host to start` });
    const counting = room.phase === 'countdown';
    return h(
      'div',
      { class: 'hh-panel', 'data-screen': 'room' },
      h('p', { class: 'hh-sub', style: 'margin:0', text: 'ROOM CODE' }),
      h('h2', { class: 'hh-bigcode', 'data-code': room.code, text: room.code }),
      this.inviteRow(m),
      h('span', { class: 'hh-label', text: `PLAYERS ${room.members.length}/${room.maxPlayers}` }),
      this.members(m, room, this.removeButton(m)),
      this.botRow(m, room),
      m.modes.length > 1 || !m.isHost ? h('span', { class: 'hh-label', text: 'MODE' }) : null,
      hostRow,
      h('p', { class: 'hh-status', style: 'text-align:left;margin:0', text: MODE_HELP[room.mode] }),
      h(
        'div',
        { class: 'hh-row hh-sticky' },
        h('button', { class: 'hh-btn hh-quiet', type: 'button', 'data-action': 'leave', onclick: () => this.actions.leave(), text: 'LEAVE' }),
        m.isHost &&
          h('button', { class: 'hh-btn hh-primary', type: 'button', 'data-action': 'start', 'data-autofocus': true, disabled: counting, onclick: () => this.actions.start(), text: counting ? 'STARTING...' : 'START' }),
      ),
      ...this.footer(m),
    );
  }

  private buildResults(m: LobbyModel): HTMLElement {
    const room = m.room as RoomInfo;
    const result = room.lastResult;
    const winner = result?.standings.find((s) => s.id === result.winnerId);
    const team = (result?.standings ?? []).reduce((sum, s) => sum + s.score, 0);
    const top = result?.standings[0];
    // Co-op is one team against the field: the headline is the team's score, not a winner.
    const headline =
      room.mode === 'coop' ? `TEAM SCORE ${team}` : !winner ? 'ROUND OVER' : winner.id === m.you ? 'YOU WIN THE ROUND!' : `${winner.name} WINS THE ROUND`;
    const why =
      result?.reason === 'last_ship_standing'
        ? 'Last ship standing'
        : result?.reason === 'humans_away'
          ? 'Nobody was flying, so the round was stopped'
          : result?.reason === 'time_limit'
            ? 'Round time limit'
            : room.mode === 'coop'
          ? top && result && result.standings.length > 1
            ? `Every ship is out · top score ${top.name} (${top.score})`
            : 'Every ship is out'
          : 'Every ship is out';
    return h(
      'div',
      { class: 'hh-panel', 'data-screen': 'results' },
      h('h2', { class: 'hh-title', text: `ROUND ${result?.round ?? room.round}` }),
      h('p', { class: 'hh-winner', 'data-winner': result?.winnerId ?? '', text: headline }),
      h('p', { class: 'hh-sub', text: why }),
      h(
        'ul',
        { class: 'hh-list', 'data-list': 'standings' },
        ...(result?.standings ?? []).map((s, i) =>
          h(
            'li',
            { 'data-member': s.id },
            h('span', { class: 'hh-dim', style: 'width:1.5em', text: `${i + 1}.` }),
            h('span', { class: 'hh-swatch', style: `background:${toCss(ONLINE_PALETTE[s.color] ?? 0xffffff)}` }),
            h('span', { class: 'hh-grow', text: s.name }),
            s.bot && h('span', { class: 'hh-tag hh-bot', text: 'BOT' }),
            s.id === m.you && h('span', { class: 'hh-tag hh-you', text: 'YOU' }),
            room.mode === 'versus' && s.survived && h('span', { class: 'hh-tag', text: 'SURVIVED' }),
            h('span', { text: String(s.score) }),
          ),
        ),
      ),
      h('p', { class: 'hh-status', 'data-next': true, text: m.nextRoundIn !== null ? `Next round in ${m.nextRoundIn}...` : '' }),
      h('div', { class: 'hh-row' }, h('button', { class: 'hh-btn hh-quiet', type: 'button', 'data-action': 'leave', onclick: () => this.actions.leave(), text: 'LEAVE ROOM' })),
      ...this.footer(m),
    );
  }

  private buildMenu(m: LobbyModel): HTMLElement {
    const room = m.room;
    return h(
      'div',
      { class: 'hh-panel hh-compact', 'data-screen': 'menu' },
      h('h2', { class: 'hh-title', text: 'MENU' }),
      h('p', { class: 'hh-sub', text: room ? `ROOM ${room.code} · the game keeps running` : 'The game keeps running' }),
      room ? this.inviteRow(m) : null,
      room ? this.members(m, room, this.removeButton(m)) : null,
      h(
        'div',
        { class: 'hh-row hh-sticky' },
        h('button', { class: 'hh-btn hh-quiet', type: 'button', 'data-action': 'leave', onclick: () => this.actions.leave(), text: 'LEAVE ROOM' }),
        h('button', { class: 'hh-btn hh-primary', type: 'button', 'data-action': 'resume', 'data-autofocus': true, onclick: () => this.actions.resume(), text: 'RESUME' }),
      ),
      ...this.footer(m),
    );
  }
}
