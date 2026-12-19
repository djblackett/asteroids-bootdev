// Online multiplayer, four real browsers at once: npm run test:online (builds the game and the server first).
//
// Starts the multiplayer server serving the production build on one port, opens four isolated Chromium pages (each its own
// player: separate storage, separate WebSocket), and plays through the whole flow a person would:
//   host: title screen -> ONLINE -> name -> CREATE ROOM;  three friends: the invite link -> name -> straight into the room
//   host: START -> countdown -> four ships flying, shooting and scoring at once
//   then checks that all four browsers show the same world, that each ship answers its own player at once (prediction), that a
//   reloaded tab gets its seat back, that a closed tab frees its seat for the others, and that the single-player game still starts.
// Screenshots of every browser go to scripts/.smoke-output/online-*.png.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'scripts', '.smoke-output');
fs.mkdirSync(outDir, { recursive: true });
const PORT = Number(process.env.ONLINE_PORT ?? 4397);
const BASE = `http://127.0.0.1:${PORT}/`;
/**
 * How long the server keeps a dropped player's seat: the shipped default, read from the server's own source so the suite cannot
 * drift from it. (The suite used to shorten it to 8 s so a closed tab cleared sooner; a reload on a busy machine then outlasted
 * the seat, which tested the machine, not the resume. Production gives a reloaded tab 15 s, so that is what is checked.)
 */
const GRACE_SECONDS = Number(/disconnectGraceTicks: (\d+) \* SERVER_TICK_RATE/.exec(fs.readFileSync(path.join(root, 'src', 'net', 'server', 'room.ts'), 'utf8'))?.[1]);
if (!Number.isFinite(GRACE_SECONDS) || GRACE_SECONDS < 1) throw new Error('could not read the default seat grace from src/net/server/room.ts');
const MP = `ws://127.0.0.1:${PORT}/mp`;
const QUERY = `?debug&mp=${encodeURIComponent(MP)}`;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error('No Chrome/Chromium found. Set CHROME_PATH to a browser executable.');
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
let total = 0;
function check(name, ok, detail = '') {
  total++;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`);
}

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    const ok = await new Promise((resolve) => {
      http.get(`${BASE}health`, (res) => (res.resume(), resolve(res.statusCode === 200))).on('error', () => resolve(false));
    });
    if (ok) return;
    await sleep(100);
  }
  throw new Error('multiplayer server did not start');
}

const server = spawn(process.execPath, [path.join(root, 'dist-mp', 'server.js')], {
  cwd: root,
  env: { ...process.env, MP_PORT: String(PORT), MP_HOST: '127.0.0.1', MP_STATIC: path.join(root, 'dist'), MP_LOG: '0' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

// --- page helpers ------------------------------------------------------------------------------------------------------------

/** Everything a test needs from a page's online client, in one round trip. */
const probe = (page) =>
  page.evaluate(() => {
    const o = window.__ONLINE__;
    if (!o) return null;
    const g = o.game;
    const f = g.frame();
    const newest = g.buffer.newest;
    return {
      conn: o.conn.state,
      id: o.conn.id,
      room: g.room && { code: g.room.code, phase: g.room.phase, round: g.room.round, members: g.room.members.map((m) => ({ id: m.id, name: m.name, color: m.color, ship: m.ship, connected: m.connected })) },
      driving: g.driving,
      myShip: f?.myShip ?? null,
      me: f?.me ? { x: f.me.position.x, y: f.me.position.y, lives: f.me.lives } : null,
      ships: f?.ships.map((s) => ({ n: s.playerNumber, x: s.drawX, y: s.drawY, score: s.score, lives: s.lives, color: s.color })) ?? [],
      asteroids: f?.world.asteroids.length ?? 0,
      shots: f?.world.shots.length ?? 0,
      snaps: g.snapshotsReceived,
      corrections: g.predictor.corrections,
      unacked: g.predictor.unacknowledged,
      rtt: o.conn.rttMs,
      buffered: g.buffer.snapshots.map((s) => ({ tick: s.tick, round: s.round, ships: s.ships.map((x) => [x.playerNumber, x.x, x.y, x.score, x.lives]), ast: s.asteroids.map((a) => [a.id, a.x, a.y]) })),
      newestTick: newest?.tick ?? -1,
      screen: document.querySelector('[data-online-lobby]')?.hidden ? 'none' : document.querySelector('[data-screen]')?.getAttribute('data-screen') ?? 'none',
    };
  });

async function waitFor(page, what, fn, timeout = 15000) {
  try {
    await page.waitForFunction(fn, null, { timeout, polling: 50 });
  } catch (e) {
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(await probe(page).catch(() => null))?.slice(0, 600)}`);
  }
}

async function enterName(page, name) {
  await page.waitForSelector('[data-screen="name"] #hh-name', { timeout: 15000 });
  await page.fill('#hh-name', name);
  await page.click('[data-action="connect"]');
}

/** Holds keys for `ms` on a page (real keyboard events, through the game's own key tracker). */
async function hold(page, keys, ms) {
  for (const k of keys) await page.keyboard.down(k);
  await sleep(ms);
  for (const k of keys) await page.keyboard.up(k);
}

/** Turns toward the nearest asteroid and fires (real key events) until this player's ship has scored. */
async function hunt(page, timeoutMs) {
  const t0 = Date.now();
  let turning = null;
  await page.keyboard.down('Space');
  try {
    while (Date.now() - t0 < timeoutMs) {
      const s = await page.evaluate(() => {
        const g = window.__ONLINE__.game;
        const f = g.frame();
        if (!f?.me) return null;
        const mine = f.ships.find((x) => x.playerNumber === f.myShip);
        const rocks = f.world.asteroids.filter((a) => !a.dying).map((a) => a.position);
        return { x: f.me.position.x, y: f.me.position.y, rot: f.me.rotation, score: mine?.score ?? 0, rocks };
      });
      if (!s) { await sleep(50); continue; }
      if (s.score > 0) return { score: s.score, ms: Date.now() - t0 };
      const target = s.rocks.sort((a, b) => Math.hypot(a.x - s.x, a.y - s.y) - Math.hypot(b.x - s.x, b.y - s.y))[0];
      let want = null;
      if (target) {
        // Pygame convention: 0 = down, 90 = left.
        const heading = ((Math.atan2(-(target.x - s.x), target.y - s.y) * 180) / Math.PI + 360) % 360;
        let diff = heading - s.rot;
        while (diff < -180) diff += 360;
        while (diff > 180) diff -= 360;
        want = diff < -6 ? 'KeyA' : diff > 6 ? 'KeyD' : null;
      }
      if (want !== turning) {
        if (turning) await page.keyboard.up(turning);
        if (want) await page.keyboard.down(want);
        turning = want;
      }
      await sleep(30);
    }
    return { score: 0, ms: Date.now() - t0 };
  } finally {
    if (turning) await page.keyboard.up(turning);
    await page.keyboard.up('Space');
  }
}

// --- the run -------------------------------------------------------------------------------------------------------------------

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
  });
  const names = ['Ada', 'Bix', 'Cyd', 'Dot'];
  const contexts = [];
  const pages = [];
  for (let i = 0; i < 4; i++) {
    const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
    await context.addInitScript(() => {
      try {
        localStorage.setItem('asteroids.musicTrack', 'original');
        localStorage.setItem('asteroids.musicVolume', '0');
      } catch {}
    });
    contexts.push(context);
    const page = await context.newPage();
    page.on('pageerror', (e) => console.log(`[page ${i + 1}] ${e.message}`));
    pages.push(page);
  }
  const [host, ...guests] = pages;

  // 1. The host finds ONLINE on the title screen and creates a room.
  await host.goto(`${BASE}${QUERY}`);
  await host.waitForFunction(() => window.__game?.scene.isActive('StartScene') && window.__game.scene.getScene('StartScene').menu?.controller.snapshot().items.length > 0, null, { timeout: 20000 });
  await sleep(400);
  const onlineButton = await host.evaluate(() => window.__game.scene.getScene('StartScene').menuSnapshot().items.find((i) => i.id === 'online') ?? null);
  check('the title screen offers ONLINE when a server is configured', !!onlineButton, onlineButton?.label);
  if (onlineButton) {
    const c = await host.evaluate(() => { const r = document.querySelector('canvas').getBoundingClientRect(); return { left: r.left, top: r.top, scale: r.width / 1280 }; });
    await host.mouse.click(c.left + (onlineButton.x + onlineButton.w / 2) * c.scale, c.top + (onlineButton.y + onlineButton.h / 2) * c.scale);
  } else {
    await host.keyboard.press('KeyO');
  }
  await enterName(host, names[0]);
  await host.waitForSelector('[data-screen="home"] [data-action="create"]', { timeout: 15000 });
  // Versus is experimental and the server has it off (MP_VERSUS unset): the lobby offers no choice of mode at all.
  const modeButtons = await host.evaluate(() => [...document.querySelectorAll('[data-screen="home"] [data-action^="mode-"]')].map((b) => b.getAttribute('data-action')));
  check('the lobby does not offer VERSUS while the server has it off', modeButtons.length === 0 && !/versus/i.test(await host.evaluate(() => document.querySelector('[data-online-lobby]').textContent)), JSON.stringify(modeButtons));
  await host.click('[data-action="create"]');
  await host.waitForSelector('[data-screen="room"] [data-code]', { timeout: 15000 });
  const code = await host.getAttribute('[data-code]', 'data-code');
  const invite = await host.inputValue('[data-invite]');
  check('creating a room shows its code and an invite link', /^[A-Z]{4}$/.test(code ?? '') && invite.includes(`room=${code}`), `${code} ${invite}`);

  // 2. Three friends follow the invite link (with the test's server override), type a name, and land in the room.
  const inviteUrl = new URL(invite);
  inviteUrl.searchParams.set('debug', '');
  await Promise.all(guests.map(async (page, i) => {
    await page.goto(inviteUrl.toString());
    await enterName(page, names[i + 1]);
  }));
  await Promise.all(pages.map((page) => waitFor(page, 'four players in the room', () => window.__ONLINE__?.game.room?.members.length === 4)));
  const rosters = await Promise.all(pages.map((p) => probe(p)));
  check('all four browsers list the same four players', rosters.every((r) => JSON.stringify(r.room.members) === JSON.stringify(rosters[0].room.members)), rosters[0].room.members.map((m) => m.name).join(', '));
  check('every player has a unique identity and colour', new Set(rosters[0].room.members.map((m) => m.id)).size === 4 && new Set(rosters[0].room.members.map((m) => m.color)).size === 4);
  check('only the host can start', (await host.$('[data-action="start"]')) !== null && (await guests[0].$('[data-action="start"]')) === null);
  check('the room offers no mode switch while versus is off', (await host.$('[data-action="room-versus"]')) === null && (await host.$('[data-action="room-coop"]')) === null);
  // The room holds four (MP_MAX_PLAYERS): a fifth player is refused. This one is a bare WebSocket on purpose: a fifth browser
  // window would take the focus and the CPU of the four that are being measured. (The lobby's wording is covered by the unit tests.)
  const fifthAnswer = await new Promise((resolve) => {
    const ws = new WebSocket(MP);
    const codes = [];
    const done = () => { try { ws.close(); } catch {} resolve(codes); };
    const timer = setTimeout(done, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', v: 1, name: 'Eve' }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.t === 'welcome') ws.send(JSON.stringify({ t: 'join', code: invite.match(/room=([A-Z0-9]+)/i)?.[1] ?? '' }));
      else if (m.t === 'error') { codes.push(m.code); clearTimeout(timer); done(); }
    };
    ws.onerror = done;
  });
  check('a fifth player is told the room is full and is not seated', fifthAnswer.includes('room_full') && (await probe(host)).room.members.length === 4, fifthAnswer.join(','));
  await host.screenshot({ path: path.join(outDir, 'online-lobby.png') });

  // 3. START: a countdown, then four ships in one world.
  await host.click('[data-action="start"]');
  await Promise.all(pages.map((page) => waitFor(page, 'driving with four ships', () => {
    const g = window.__ONLINE__?.game;
    return g?.driving && g.frame()?.ships.length === 4;
  }, 20000)));
  check('the round starts on all four browsers with four ships', true);

  // 4. Everyone plays at once for a while: different controls per browser, all real key events.
  const scripts = [
    hold(host, ['KeyA', 'Space'], 2500).then(() => hold(host, ['KeyW', 'Space'], 1500)),
    hold(guests[0], ['KeyW', 'Space'], 1200).then(() => hold(guests[0], ['KeyD', 'Space'], 2800)),
    hold(guests[1], ['KeyD', 'KeyW'], 800).then(() => host.waitForTimeout(10)).then(() => hold(guests[1], ['ShiftLeft', 'KeyW', 'Space'], 3200)),
    hold(guests[2], ['Space'], 2000).then(() => hold(guests[2], ['KeyE'], 100)).then(() => hold(guests[2], ['KeyA', 'Space'], 1900)),
  ];
  // Meanwhile Ada hunts: turns toward the nearest asteroid and fires until the team has scored.
  await Promise.all(scripts);
  const hunted = await hunt(host, 20000);
  check('combat happened: shots fired, an asteroid destroyed, points scored', hunted.score > 0, `score ${hunted.score} after ${hunted.ms} ms`);
  // Responsiveness: Bix pushes backward and its own ship moves on its own screen at once, on input the server has not yet
  // acknowledged (the client predicts it), instead of waiting a round trip for the server to answer.
  const before = await probe(guests[0]);
  await guests[0].keyboard.down('KeyS');
  const moved = await guests[0].evaluate(async (start) => {
    for (let frames = 1; frames <= 30; frames++) {
      await new Promise((r) => requestAnimationFrame(r));
      const g = window.__ONLINE__.game;
      const me = g.frame()?.me;
      if (!me) return { frames: -1 };
      if (Math.hypot(me.position.x - start.x, me.position.y - start.y) > 0.5) return { frames, unacked: g.predictor.unacknowledged };
    }
    return { frames: 99 };
  }, before.me);
  await guests[0].keyboard.up('KeyS');
  check('your own ship answers your controls at once, ahead of the server (client-side prediction)', moved.frames > 0 && moved.frames <= 3 && moved.unacked > 0, JSON.stringify(moved));

  // Let everything settle, then compare what the four browsers have.
  await sleep(700);
  const views = await Promise.all(pages.map((p) => probe(p)));
  for (const [i, v] of views.entries()) {
    await pages[i].screenshot({ path: path.join(outDir, `online-player${i + 1}.png`) });
  }
  check('every browser draws four ships', views.every((v) => v.ships.length === 4), views.map((v) => v.ships.length).join(','));
  // A snapshot tick every browser still holds: the same ships, scores, lives and asteroids everywhere.
  const common = views
    .map((v) => new Set(v.buffered.map((s) => `${s.round}:${s.tick}`)))
    .reduce((a, b) => new Set([...a].filter((x) => b.has(x))));
  const at = [...common].pop();
  const same = at && views.every((v) => JSON.stringify(v.buffered.find((s) => `${s.round}:${s.tick}` === at)) === JSON.stringify(views[0].buffered.find((s) => `${s.round}:${s.tick}` === at)));
  check('all four browsers received an identical world for the same server tick', !!same, `tick ${at}, ${views[0].buffered.at(-1)?.ast.length ?? 0} asteroids`);
  // Where each browser draws each ship agrees once nothing moves.
  let worst = 0;
  for (const v of views) for (const s of v.ships) {
    const ref = views[0].ships.find((r) => r.n === s.n);
    if (ref) worst = Math.max(worst, Math.hypot(ref.x - s.x, ref.y - s.y));
  }
  check('every browser draws every ship in the same place (settled)', worst < 2, `worst ${worst.toFixed(2)} px`);
  const scores = views[0].ships.map((s) => s.score);
  check('every browser shows the same scores', views.every((v) => JSON.stringify([...v.ships].sort((a, b) => a.n - b.n).map((s) => s.score)) === JSON.stringify([...views[0].ships].sort((a, b) => a.n - b.n).map((s) => s.score))), `scores ${scores.join(', ')}`);
  check('each browser predicts its own ship where the server has it', views.every((v) => v.me && Math.hypot(v.me.x - v.ships.find((s) => s.n === v.myShip).x, v.me.y - v.ships.find((s) => s.n === v.myShip).y) < 2));
  check('snapshots keep arriving at ~30 per second', views.every((v) => v.snaps > 100), views.map((v) => v.snaps).join(','));

  // 5. Cyd reloads the tab: the same seat and ship come back (session token), and they play on.
  // The seat is only held for GRACE_SECONDS, so the reload itself has to finish inside it. How long it took is timed and reported
  // either way: a slow machine (a reload that outlasts the grace) must read as that, not as a fault in resuming a seat.
  const cydShip = views[2].myShip;
  const reloadStart = Date.now();
  await guests[1].reload();
  const reloadMs = Date.now() - reloadStart;
  await waitFor(guests[1], 'Cyd back in the round', () => window.__ONLINE__?.game.driving === true, 20000);
  const backMs = Date.now() - reloadStart;
  const cyd = await probe(guests[1]);
  const timing = `reload ${reloadMs} ms, back in the round ${backMs} ms, seat held ${GRACE_SECONDS * 1000} ms`;
  const resumed = cyd.myShip === cydShip && cyd.id === views[2].id;
  check('a reloaded tab resumes the same seat and ship', resumed, resumed ? `ship ${cyd.myShip}; ${timing}` : `ship ${cyd.myShip}; ${timing}${backMs >= GRACE_SECONDS * 1000 ? ' -- ENVIRONMENT: the tab was not back before the server let the seat go, so resuming was never tried; rerun on a quieter machine' : ' -- the tab was back inside the grace period: a real resume fault'}`);

  // 6. Dot closes the tab: the others see them drop, then (after the grace period) leave the round.
  // Dot's player has a browser context of their own, so closing it is closing their whole browser: every connection goes with it.
  // (`page.close()` alone returns at once but leaves the page's WebSocket open here; the server only gives up on it at its 20 s
  // idle limit, so the others would see nobody leave, a fault of the harness and not of the game. Measured on this machine,
  // identically on the committed HEAD.)
  const closeStart = Date.now();
  await contexts[3].close();
  const closeMs = Date.now() - closeStart;
  await waitFor(host, `Dot shown as reconnecting (closing the tab took ${closeMs} ms; the seat is held ${GRACE_SECONDS * 1000} ms)`, () => window.__ONLINE__.game.room.members.some((m) => !m.connected), 5000);
  check('the others see a dropped player as disconnected', true);
  await Promise.all(pages.slice(0, 3).map((p) => waitFor(p, 'Dot removed', () => window.__ONLINE__.game.room.members.length === 3 && window.__ONLINE__.game.frame()?.ships.length === 3, GRACE_SECONDS * 1000 + 15000)));
  check('after the grace period the seat and ship are gone everywhere', true);
  await host.screenshot({ path: path.join(outDir, 'online-after-leave.png') });

  // 7. The host leaves to the title screen and plays a normal single-player game: nothing about it changed.
  // Escape opens the pause menu only while a round is being flown; between rounds (results, countdown) it acts on the lobby panel,
  // and after the 15 s wait above the round may have ended, so wait for the next one.
  try {
    await waitFor(host, 'a round in progress to pause', () => window.__ONLINE__?.game.room?.phase === 'playing', 30000);
  } catch (error) {
    console.log('room at the timeout:', JSON.stringify(await host.evaluate(() => ({ ...window.__ONLINE__?.game.room, members: undefined }))));
    throw error;
  }
  await host.keyboard.press('Escape');
  await host.waitForSelector('[data-screen="menu"] [data-action="leave"]', { timeout: 5000 });
  await host.click('[data-action="leave"]');
  await host.waitForSelector('[data-screen="home"]', { timeout: 5000 });
  await host.click('[data-screen="home"] [data-action="title"]');
  await host.waitForFunction(() => window.__game.scene.isActive('StartScene'), null, { timeout: 10000 });
  await sleep(500);
  await host.keyboard.press('Space');
  await host.waitForFunction(() => window.__game.scene.isActive('GameScene'), null, { timeout: 10000 });
  await hold(host, ['KeyW'], 400);
  const solo = await host.evaluate(() => { const s = window.__game.scene.getScene('GameScene').sim; return { players: s.players.length, y: s.player.position.y, over: s.isGameOver }; });
  check('single-player still starts from the title and flies', solo.players === 1 && !solo.over, JSON.stringify(solo));
  await sleep(300);
  check('the remaining players carry on without the host (host role passed on)', (await probe(guests[0])).room.members.length === 2);

  // 8. Bix's link drops and the seat cannot be resumed (as after an expired grace period or a server restart).
  await guests[0].evaluate(() => {
    const conn = window.__ONLINE__.conn;
    conn.token = '0'.repeat(32);
    conn.socket.close();
  });
  await guests[0].waitForSelector('[data-screen="home"]', { timeout: 10000 });
  await sleep(300);
  const lost = await guests[0].evaluate(() => ({
    room: window.__ONLINE__.game.room,
    told: /lost your seat/.test(document.querySelector('[data-online-lobby]').textContent),
    tokenStored: sessionStorage.getItem('asteroids.onlineSeat') === window.__ONLINE__.conn.token,
  }));
  check('a seat that cannot be resumed returns to the online menu, says so and keeps the new token', lost.room === null && lost.told && lost.tokenStored, JSON.stringify(lost));
} catch (e) {
  failures++;
  console.log(`FAIL  ${e instanceof Error ? e.stack : e}`);
} finally {
  await browser?.close();
  server.kill();
}

console.log(`\n${total - failures}/${total} checks passed${failures ? `, ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
