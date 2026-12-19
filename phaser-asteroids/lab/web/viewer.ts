/**
 * The lab console: the four real clients and the server view in frames, with the controls, the active conditions, the live
 * measurements and a card for every change. The frames are placed with styles and never moved in the document (that would reload
 * them), and every one keeps rendering whichever is large.
 */
import { PLAYERS, describePlayer, summarize, type PlayerKey } from '../shared/conditions';
import { OVERLAYS, VIEWS, type View } from '../shared/commands';
import { PLAYER_NAMES, type Diagnostics, type LabState, type Notice, type ToPage } from '../shared/messages';
import { labLink } from './link';

const TOAST_MS = 6000;
type Cell = PlayerKey | 'server';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
};

let state: LabState | null = null;
let disturbedAt = -Infinity;
const cells = new Map<Cell, { box: HTMLDivElement; label: HTMLButtonElement }>();
const send = labLink({ t: 'hello', role: 'viewer' }, onMessage);
const command = (line: string): void => send({ t: 'cmd', line });

async function buildStage(): Promise<void> {
  const config = (await (await fetch('/config')).json()) as { players: Record<PlayerKey, string>; mode: string; seed: number; bot?: string; frameHost?: string };
  for (const cell of [...PLAYERS, 'server' as const]) {
    const box = el('div', '', 'cell');
    const frame = el('iframe');
    frame.title = cell;
    frame.allow = 'autoplay';
    if (cell === 'server') frame.src = '/server.html';
    else {
      // A host name each, so the browser can give every client its own process (and its own storage).
      const query = new URLSearchParams({ player: cell, seed: String(config.seed), mode: config.mode, bot: config.bot ?? 'explorer', mp: config.players[cell], debug: '' });
      frame.src = `http://${(config.frameHost ?? '{cell}.localhost').replace('{cell}', cell)}:${window.location.port}/client.html?${query}`;
    }
    const label = el('button');
    label.onclick = () => command(`view ${state?.view === cell ? 'split' : cell}`);
    box.append(frame, label);
    $('stage').append(box);
    cells.set(cell, { box, label });
  }
  layout();
  labels();
}

/** Split: the four clients in a grid. Otherwise the chosen one large, with the rest in a strip underneath. */
function layout(): void {
  const view: View = state?.view ?? 'split';
  const place = (cell: Cell, left: number, top: number, width: number, height: number, hidden = false): void => {
    const c = cells.get(cell);
    if (!c) return;
    Object.assign(c.box.style, { left: `${left}%`, top: `${top}%`, width: `${width}%`, height: `${height}%` });
    c.box.classList.toggle('hidden', hidden);
  };
  if (view === 'split') {
    PLAYERS.forEach((p, i) => place(p, (i % 2) * 50, Math.floor(i / 2) * 50, 50, 50));
    place('server', 0, 0, 50, 50, true);
  } else {
    place(view, 0, 0, 100, 76);
    [...PLAYERS, 'server' as const].filter((c) => c !== view).forEach((c, i) => place(c, i * 25, 76, 25, 24));
  }
  for (const button of $('views').querySelectorAll('button')) button.classList.toggle('on', button.dataset.view === view);
}

function labels(): void {
  for (const [cell, c] of cells) {
    if (cell === 'server') {
      c.label.textContent = 'SERVER (authoritative)';
      continue;
    }
    const lines = state ? describePlayer(state.conditions[cell]) : [];
    const prediction = state ? ` [${state.prediction[cell]} / ${state.interpolation[cell]}]` : '';
    c.label.textContent = `${cell.toUpperCase()} ${PLAYER_NAMES[cell]}${prediction}${state && !state.bots[cell] ? ' (manual)' : ''}${lines.length ? ` · ${lines.join(' · ')}` : ''}`;
    c.box.classList.toggle('impaired', lines.length > 0);
  }
}

function renderState(next: LabState): void {
  state = next;
  layout();
  labels();
  const conditions = summarize(next.conditions);
  $('conditions').replaceChildren(
    ...(conditions.length ? conditions.map((g) => el('div', `${g.who}: ${g.lines.join('; ')}`)) : [el('div', 'Clean loopback: nothing added.', 'clean')]),
    el('div', `Server late commands: ${next.inputPolicy}. Prediction: ${PLAYERS.map((p) => `${p.toUpperCase()} ${next.prediction[p]}`).join(', ')}. Interpolation: ${PLAYERS.map((p) => `${p.toUpperCase()} ${next.interpolation[p]}`).join(', ')}.`),
  );
  for (const box of $('overlays').querySelectorAll('input')) box.checked = next.overlays[box.value as keyof LabState['overlays']];
  const select = $<HTMLSelectElement>('tour');
  if (select.options.length !== next.tours.length) select.replaceChildren(...next.tours.map((t) => new Option(t.title, t.name)));
  const t = next.tour;
  if (t) select.value = t.name;
  $('progress').textContent = t ? `${t.step}/${t.steps} ${t.stepTitle} · ${t.secondsLeft} s` : '';
}

const ROWS: Array<[string, (d: Diagnostics) => string, (d: Diagnostics) => boolean]> = [
  ['frame rate', (d) => d.fps.toFixed(0), (d) => d.fps < 50],
  ['frame p95 ms', (d) => d.frameP95Ms.toFixed(0), (d) => d.frameP95Ms > 25],
  ['rtt ms', (d) => (d.rttMs === null ? '-' : d.rttMs.toFixed(0)), (d) => (d.rttMs ?? 0) > 150],
  ['snapshot age ms', (d) => d.snapshotAgeMs.toFixed(0), (d) => d.snapshotAgeMs > 100],
  ['buffer ahead ms', (d) => d.bufferMs.toFixed(0), (d) => d.bufferMs < 0],
  ['buffer starved %', (d) => d.starvedPct.toFixed(0), (d) => d.starvedPct > 5],
  ['predict err p95 px', (d) => d.predictionErrorPx.toFixed(1), (d) => d.predictionErrorPx > 10],
  ['reconcile max px', (d) => d.reconcilePx.toFixed(1), (d) => d.reconcilePx > 20],
  ['visible jumps', (d) => String(d.jumps), (d) => d.jumps > 0],
  ['server input queue', (d) => String(d.serverQueue), (d) => d.serverQueue > 3],
  ['down kbit/s', (d) => d.downKbps.toFixed(0), () => false],
  ['up kbit/s', (d) => d.upKbps.toFixed(0), () => false],
  ['msgs dropped', (d) => String(d.dropped), () => false],
];

function renderDiagnostics(players: Record<PlayerKey, Diagnostics>): void {
  const head = el('tr');
  head.append(el('th'), ...PLAYERS.map((p) => el('th', p.toUpperCase())));
  const rows = ROWS.map(([title, value, bad]) => {
    const tr = el('tr');
    tr.append(el('td', title), ...PLAYERS.map((p) => (players[p].connected ? el('td', value(players[p]), bad(players[p]) ? 'bad' : '') : el('td', 'away', 'bad'))));
    return tr;
  });
  $('diag').replaceChildren(head, ...rows);
}

/** Whether the numbers can be believed: a stalled machine looks like a bad network. */
function renderHost(host: { serverHz: number; stallMs: number }): void {
  const now = performance.now();
  if (host.stallMs >= 100 || host.serverHz < 55) disturbedAt = now;
  const disturbed = now - disturbedAt < 5000;
  $('host').className = disturbed ? 'disturbed' : '';
  $('host').textContent = `host: server ${host.serverHz.toFixed(0)} Hz, stall ${host.stallMs.toFixed(0)} ms${disturbed ? ' · THIS MACHINE IS STALLING' : ''}`;
}

function showNotice(notice: Notice): void {
  const card = el('div', '', `toast ${notice.kind}`);
  card.append(el('b', notice.title), ...notice.lines.map((l) => el('div', l)));
  $('toasts').append(card);
  while ($('toasts').childElementCount > 4) $('toasts').firstElementChild?.remove();
  setTimeout(() => card.remove(), TOAST_MS);

  const item = el('li');
  item.append(el('time', new Date().toLocaleTimeString()), `${notice.title}: ${notice.lines.join(' · ')}`);
  $('log').prepend(item);
  while ($('log').childElementCount > 100) $('log').lastElementChild?.remove();
}

function onMessage(m: ToPage): void {
  if (m.t === 'state') renderState(m.state);
  else if (m.t === 'diag') {
    renderDiagnostics(m.players);
    renderHost(m.host);
  }
  else if (m.t === 'notice') showNotice(m);
}

for (const view of VIEWS) {
  const button = el('button', view === 'split' ? 'Split' : view === 'server' ? 'Server' : view.toUpperCase());
  button.dataset.view = view;
  button.onclick = () => command(`view ${view}`);
  $('views').append(button);
}
for (const kind of OVERLAYS) {
  const label = el('label');
  const box = el('input');
  box.type = 'checkbox';
  box.value = kind;
  box.onchange = () => command(`overlay ${kind} ${box.checked ? 'on' : 'off'}`);
  label.append(box, kind);
  $('overlays').append(label);
}
$('run').onclick = () => command(`tour run ${$<HTMLSelectElement>('tour').value}`);
$('stop').onclick = () => command('tour stop');
$<HTMLFormElement>('command').onsubmit = (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('line');
  if (input.value.trim()) command(input.value);
  input.value = '';
};
window.addEventListener('keydown', (e) => {
  if (e.target instanceof HTMLInputElement || e.ctrlKey || e.metaKey || e.altKey) return;
  const views: Record<string, View> = { '1': 'p1', '2': 'p2', '3': 'p3', '4': 'p4', '0': 'server', s: 'split' };
  if (views[e.key]) command(`view ${views[e.key]}`);
  else if (e.key === 'o') command(`overlay all ${state && Object.values(state.overlays).some(Boolean) ? 'off' : 'on'}`);
});

void buildStage();
