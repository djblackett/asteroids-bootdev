/** The offline lab's scenarios. Player 1 is the one watched; the other three are on the shared link and fly as usual. */
import type { Interruption, LinkSpec, SimScenario } from './netsim';

const broadband: LinkSpec = { latencyMs: 20, jitterMs: 3 };
const bad: LinkSpec = { latencyMs: 250, jitterMs: 120 };

export const SIM_SCENARIOS: readonly SimScenario[] = [
  { name: 'healthy', title: 'Broadband (20±3 ms each way), nothing wrong', seconds: 40, link: broadband },
  { name: 'far', title: 'Far server (70±8 ms each way)', seconds: 40, link: { latencyMs: 70, jitterMs: 8 } },
  { name: 'jitter', title: 'Uneven delay (40±40 ms each way)', seconds: 40, link: { latencyMs: 40, jitterMs: 40 } },
  { name: 'bad-up', title: 'P1 upload 250±120 ms', seconds: 40, link: broadband, up: bad },
  { name: 'bad-down', title: 'P1 download 250±120 ms', seconds: 40, link: broadband, down: bad },
  {
    name: 'up-stalls',
    title: 'P1 upload stalls of 0.5, 2 and 6 s (snapshots keep coming)',
    seconds: 42,
    link: broadband,
    interruptions: [
      { at: 4, seconds: 0.5, dirs: ['up'] },
      { at: 12, seconds: 2, dirs: ['up'] },
      { at: 24, seconds: 6, dirs: ['up'] },
    ],
  },
  {
    // Short upload hiccups, as on Wi-Fi: the server should make these up, not discard them.
    name: 'up-hiccups',
    title: 'P1 upload hiccups of 0.2 to 0.45 s, every 4 s',
    seconds: 40,
    link: broadband,
    interruptions: [0.2, 0.3, 0.4, 0.25, 0.35, 0.45, 0.2, 0.3, 0.4].map((seconds, i): Interruption => ({ at: 3 + 4 * i, seconds, dirs: ['up'] })),
  },
  {
    name: 'down-stalls',
    title: 'P1 download stalls of 0.5, 2 and 6 s (inputs keep arriving)',
    seconds: 42,
    link: broadband,
    interruptions: [
      { at: 4, seconds: 0.5, dirs: ['down'] },
      { at: 12, seconds: 2, dirs: ['down'] },
      { at: 24, seconds: 6, dirs: ['down'] },
    ],
  },
  {
    name: 'stalls',
    title: 'P1 stalls both ways, 0.5, 2 and 5 s',
    seconds: 40,
    link: broadband,
    interruptions: [
      { at: 4, seconds: 0.5, dirs: ['up', 'down'] },
      { at: 12, seconds: 2, dirs: ['up', 'down'] },
      { at: 24, seconds: 5, dirs: ['up', 'down'] },
    ],
  },
  {
    // Any silence (a download stall, or a page frozen for a moment) comes before the upload stalls: they must still be recognised.
    name: 'down-then-up',
    title: 'P1 download stall of 1 s, then upload stalls of 2 and 4 s',
    seconds: 40,
    link: broadband,
    interruptions: [
      { at: 4, seconds: 1, dirs: ['down'] },
      { at: 12, seconds: 2, dirs: ['up'] },
      { at: 24, seconds: 4, dirs: ['up'] },
    ],
  },
  {
    name: 'combat',
    title: 'Versus: P1 stalls 2 s, upload 3 s, download 3 s, then everyone 2 s',
    seconds: 44,
    mode: 'versus',
    link: broadband,
    interruptions: [
      { at: 4, seconds: 2, dirs: ['up', 'down'] },
      { at: 13, seconds: 3, dirs: ['up'] },
      { at: 23, seconds: 3, dirs: ['down'] },
      { at: 34, seconds: 2, dirs: ['up', 'down'], everyone: true },
    ],
  },
];
