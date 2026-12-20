// AI teammates in a real browser: npm run test:online:bots (builds the game and the server first). docs/multiplayer-bots.md.
//
// Starts the multiplayer server with bots on (MP_BOTS=1, and MP_BOT_NET=1 so the lobby also offers simulated networks) serving the
// production build, opens one Chromium page and plays what a host does: a LISTED room offers no bots; a PRIVATE room offers
// + ADD BOT; three bots are added (one on a simulated "wifi" link), marked BOT everywhere; the room is full; one is removed and
// replaced; START; the bots fly, shoot and score beside the person; their name tags say BOT; the person leaves, and the server
// has no bot, room or connection left. Screenshots go to scripts/.smoke-output/online-bots-*.png.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'scripts', '.smoke-output');
fs.mkdirSync(outDir, { recursive: true });
const PORT = Number(process.env.ONLINE_BOTS_PORT ?? 4398);
const BASE = `http://127.0.0.1:${PORT}/`;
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
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  -- ${detail}` : ''}`);
}

const health = () =>
  new Promise((resolve) => {
    http
      .get(`${BASE}health`, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch {
            resolve(null);
          }
        });
      })
      .on('error', () => resolve(null));
  });

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    if (await health()) return;
    await sleep(100);
  }
  throw new Error('multiplayer server did not start');
}

const server = spawn(process.execPath, [path.join(root, 'dist-mp', 'server.js')], {
  cwd: root,
  env: { ...process.env, MP_PORT: String(PORT), MP_HOST: '127.0.0.1', MP_STATIC: path.join(root, 'dist'), MP_LOG: '0', MP_BOTS: '1', MP_BOT_NET: '1' },
  stdio: ['ignore', 'inherit', 'inherit'],
});

let browser;
try {
  await waitForServer();
  browser = await chromium.launch({
    executablePath: findChrome(),
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
  await context.addInitScript(() => {
    try {
      localStorage.setItem('asteroids.musicTrack', 'original');
      localStorage.setItem('asteroids.musicVolume', '0');
    } catch {}
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log(`[page] ${e.message}`));

  await page.goto(`${BASE}${QUERY}`);
  await page.waitForFunction(() => window.__game?.scene.isActive('StartScene') && window.__game.scene.getScene('StartScene').menu?.controller.snapshot().items.length > 0, null, { timeout: 20000 });
  await sleep(400);
  const onlineButton = await page.evaluate(() => window.__game.scene.getScene('StartScene').menuSnapshot().items.find((i) => i.id === 'online') ?? null);
  if (onlineButton) {
    const c = await page.evaluate(() => { const r = document.querySelector('canvas').getBoundingClientRect(); return { left: r.left, top: r.top, scale: r.width / 1280 }; });
    await page.mouse.click(c.left + (onlineButton.x + onlineButton.w / 2) * c.scale, c.top + (onlineButton.y + onlineButton.h / 2) * c.scale);
  } else {
    await page.keyboard.press('KeyO');
  }
  await page.waitForSelector('[data-screen="name"] #hh-name', { timeout: 15000 });
  await page.fill('#hh-name', 'Ada');
  await page.click('[data-action="connect"]');
  await page.waitForSelector('[data-screen="home"] [data-action="create"]', { timeout: 15000 });

  // 1. A LISTED room (the default) is public: no bots.
  await page.click('[data-action="create"]');
  await page.waitForSelector('[data-screen="room"] [data-code]', { timeout: 15000 });
  check('a LISTED room offers no bots', (await page.$('[data-action="add-bot"]')) === null);
  await page.click('[data-screen="room"] [data-action="leave"]');
  await page.waitForSelector('[data-screen="home"] [data-action="create"]', { timeout: 15000 });

  // 2. A PRIVATE room does.
  await page.click('[data-action="listed"]');
  check('the toggle says PRIVATE', /PRIVATE/.test(await page.textContent('[data-action="listed"]')));
  await page.click('[data-action="create"]');
  await page.waitForSelector('[data-screen="room"] [data-action="add-bot"]', { timeout: 15000 });
  check('a PRIVATE room offers + ADD BOT, and simulated networks on this development server', (await page.$('select[data-bot-profile]')) !== null);
  const profiles = await page.$$eval('select[data-bot-profile] option', (o) => o.map((x) => x.value));
  check('the network choices are the lab presets', profiles.includes('wifi') && profiles.includes('mobile'), profiles.join(','));

  const botTags = () => page.$$eval('[data-screen="room"] [data-list="members"] [data-bot]', (e) => e.map((x) => x.textContent));
  const waitBots = async (n) => page.waitForFunction((k) => document.querySelectorAll('[data-screen="room"] [data-list="members"] [data-bot]').length === k, n, { timeout: 8000 });
  await page.click('[data-action="add-bot"]');
  await waitBots(1);
  await sleep(450);
  await page.selectOption('select[data-bot-profile]', 'wifi');
  await page.click('[data-action="add-bot"]');
  await waitBots(2);
  await sleep(450);
  await page.selectOption('select[data-bot-profile]', '');
  await page.click('[data-action="add-bot"]');
  await waitBots(3);
  const tags = await botTags();
  check('three bots are seated and marked BOT in the lobby', tags.length === 3, JSON.stringify(tags));
  check('the bot on a simulated network says which', tags.some((t) => /WIFI/.test(t)));
  const label = await page.textContent('[data-screen="room"] .hh-label');
  check('the room is full (4/4) and the button says so', /4\/4/.test(label) && (await page.getAttribute('[data-action="add-bot"]', 'disabled')) !== null, `${label} / ${await page.textContent('[data-action="add-bot"]')}`);
  check('only bots have a REMOVE button', (await page.$$('[data-action="remove-bot"]')).length === 3);
  await page.screenshot({ path: path.join(outDir, 'online-bots-lobby.png') });

  // 3. Remove one, add another.
  await sleep(450);
  await page.click('[data-action="remove-bot"]');
  await waitBots(2);
  check('REMOVE sends a bot away', (await botTags()).length === 2);
  await sleep(450);
  await page.click('[data-action="add-bot"]');
  await waitBots(3);

  // 4. Play.
  await page.click('[data-action="start"]');
  await page.waitForFunction(() => window.__ONLINE__?.game.driving && window.__ONLINE__.game.frame()?.ships.length === 4, null, { timeout: 20000 });
  check('START: four ships fly, one person and three bots', true);
  await sleep(10000);
  const play = await page.evaluate(() => {
    const o = window.__ONLINE__;
    const f = o.game.frame();
    const members = o.game.room.members;
    const named = (n) => members.find((m) => m.ship === n);
    return {
      ships: f.ships.map((s) => ({ n: s.playerNumber, score: s.score, lives: s.lives, bot: !!named(s.playerNumber)?.bot })),
      tags: [...o.scene.tags.values()].filter((t) => t.visible).map((t) => t.text),
      errors: o.game.lastError,
    };
  });
  const botShips = play.ships.filter((s) => s.bot);
  check('the three bots are flying', botShips.length === 3, JSON.stringify(play.ships));
  check('the bots score as anyone does', botShips.some((s) => s.score > 0), botShips.map((s) => s.score).join(','));
  check('their name tags say BOT, and the person\'s says YOU', play.tags.filter((t) => /^BOT /.test(t)).length >= 2 && play.tags.includes('YOU'), play.tags.join(' | '));
  await page.screenshot({ path: path.join(outDir, 'online-bots-play.png') });
  const mid = await health();
  check('the server counts the bots', mid?.bots === 3 && mid?.players === 1 && mid?.botLoad?.active === 3, JSON.stringify({ bots: mid?.bots, players: mid?.players }));

  // 5. Leave: nothing is left running.
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-screen="menu"] [data-action="leave"]', { timeout: 5000 });
  check('the pause menu lists the bots with REMOVE for the host', (await page.$$('[data-screen="menu"] [data-action="remove-bot"]')).length === 3);
  await page.click('[data-screen="menu"] [data-action="leave"]');
  let end = null;
  for (let i = 0; i < 40; i++) {
    end = await health();
    if (end && end.rooms === 0 && end.bots === 0) break;
    await sleep(100);
  }
  check('after the person leaves no room, bot or extra connection remains', end?.rooms === 0 && end?.bots === 0 && end?.botLoad?.active === 0 && end?.sessions <= 1, JSON.stringify({ rooms: end?.rooms, bots: end?.bots, sessions: end?.sessions }));
} catch (e) {
  failures++;
  console.log(`FAIL  ${e instanceof Error ? e.stack : e}`);
} finally {
  await browser?.close();
  server.kill();
  console.log(failures === 0 ? 'ALL PASSED' : `${failures} FAILED`);
  setTimeout(() => process.exit(failures === 0 ? 0 : 1), 200);
}
