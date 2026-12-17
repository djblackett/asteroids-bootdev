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

const named = (name: string): SimScenario => SIM_SCENARIOS.find((s) => s.name === name) as SimScenario;

/** Short download hiccups at irregular moments, as Wi-Fi and mobile links have: 0.08 to 0.45 s. */
const DOWN_HICCUPS = [0.12, 0.3, 0.08, 0.45, 0.2, 0.15, 0.35, 0.1, 0.25, 0.4, 0.18, 0.28];

/**
 * The interpolation lab's scenarios (`npm run lab:interp`): what player 1 sees of everything else. Downstream trouble is player 1's
 * own download; the catch-up input policy is seen in other players' ships, whose uploads misbehave.
 */
export const INTERP_SCENARIOS: readonly SimScenario[] = [
  named('healthy'),
  named('far'),
  named('jitter'),
  named('bad-down'),
  // As the live `interpolation` tour does it: the download turns bad while playing, and the client's clock has to find out.
  { name: 'bad-onset', title: 'P1 download turns 250±120 ms after 4 s', seconds: 30, link: broadband, down: bad, downFrom: 4 },
  {
    name: 'down-hiccups',
    title: 'P1 download hiccups of 0.08 to 0.45 s, every 3 s or so',
    seconds: 40,
    link: broadband,
    interruptions: DOWN_HICCUPS.map((seconds, i): Interruption => ({ at: 2 + i * 3.1 + (i % 3) * 0.4, seconds, dirs: ['down'] })),
  },
  named('down-stalls'),
  named('stalls'),
  {
    // The catch-up policy as others see it: these ships stop, then hurry along the path their player flew.
    name: 'others-hiccups',
    title: 'P2 to P4 upload hiccups of 0.2 to 0.45 s (their ships wait, then catch up)',
    seconds: 40,
    link: broadband,
    interruptions: [1, 2, 3].flatMap((p) => [0.2, 0.3, 0.4, 0.25, 0.35, 0.45, 0.3].map((seconds, i): Interruption => ({ at: 2 + p * 1.1 + 5 * i, seconds, dirs: ['up'], players: [p] }))),
  },
  {
    name: 'others-stalls',
    title: 'P2 upload stalls of 0.5, 2 and 6 s; P3 both ways 2 s',
    seconds: 40,
    link: broadband,
    interruptions: [
      { at: 4, seconds: 0.5, dirs: ['up'], players: [1] },
      { at: 12, seconds: 2, dirs: ['up'], players: [1] },
      { at: 22, seconds: 6, dirs: ['up'], players: [1] },
      { at: 8, seconds: 2, dirs: ['up', 'down'], players: [2] },
    ],
  },
  {
    name: 'versus-mixed',
    title: 'Versus: P1 download 40±40 ms with hiccups, P2 to P4 upload hiccups',
    seconds: 40,
    mode: 'versus',
    link: broadband,
    down: { latencyMs: 40, jitterMs: 40 },
    interruptions: [
      ...DOWN_HICCUPS.slice(0, 8).map((seconds, i): Interruption => ({ at: 3 + i * 4.6, seconds, dirs: ['down'] })),
      ...[1, 2, 3].flatMap((p) => [0.25, 0.4, 0.3].map((seconds, i): Interruption => ({ at: 4 + p * 1.7 + 11 * i, seconds, dirs: ['up'], players: [p] }))),
    ],
  },
  named('combat'),
];
