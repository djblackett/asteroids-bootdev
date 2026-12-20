/**
 * Simulated network conditions for individual AI teammates (docs/multiplayer-bots.md): the lab's own presets (lab/presets.json),
 * parsed by the lab's own command language and carried out by the lab's own `Shaper`, wrapped around a bot's in-memory connection
 * at the message layer. It is the same model as a lab player's `net` command, so a bot on "mobile" meets what a lab client does.
 *
 * Development only: the production host never loads it (a host opts in with `MP_BOT_NET=1`, and only a host that did advertises
 * profiles, so a player cannot ask for one). The message layer is all there is: a bot has no TCP stream or packets under it.
 */
import { readFileSync } from 'node:fs';
import { seededRng } from '../../src/core/rng';
import type { BotLink, BotNetwork } from '../../src/net/server/botManager';
import type { TickClock } from '../../src/net/server/tickClock';
import { cleanLink, type Link } from '../shared/conditions';
import { Shaper } from './shaper';
import { expandPreset, type Presets } from './tours';

/** A preset as the link each direction of it stands for. */
export function linksOf(name: string, presets: Presets): { up: Link; down: Link } {
  const links = { up: cleanLink(), down: cleanLink() };
  for (const command of expandPreset({ type: 'preset', name, targets: ['p1'] }, presets)) {
    if (command.type !== 'net') continue;
    for (const dir of command.dirs) Object.assign(links[dir], command.patch);
  }
  return links;
}

export function makeBotNetwork(presets: Presets): BotNetwork {
  // `clean` is a profile too: a bot on a link with nothing added (useful to compare with).
  const profiles = Object.keys(presets).filter((n) => /^[a-z0-9_-]{1,24}$/.test(n));
  return {
    profiles,
    link(profile: string, clock: TickClock, seed: number): BotLink | null {
      const links = linksOf(profile, presets);
      const shaper = (dir: 'up' | 'down', salt: number): Shaper => new Shaper(() => links[dir], () => false, seededRng(seed * 31 + salt), clock);
      return { up: shaper('up', 1), down: shaper('down', 2) };
    },
  };
}

/** The presets file of a checkout (`root` is the project directory). */
export function loadBotNetwork(root: string): BotNetwork {
  return makeBotNetwork(JSON.parse(readFileSync(`${root}/lab/presets.json`, 'utf8')) as Presets);
}
