// Malformed, hostile and borderline replays: every structural rule of validateReplayStructure, forged claims, JSON oddities
// (duplicate keys, exotic number spellings, deep nesting) and inputs at their extremes. The Rust verifier must give the same
// verdict, byte for byte, as the TypeScript one.
export interface AdversarialCase {
  name: string;
  text: string;
  options: { maxTicks?: number; requireGameOver?: boolean; timeLimitTicks?: number };
  /** The text is not valid JSON: both must reject it, but V8's SyntaxError wording is not reproduced. */
  parseError?: boolean;
}

interface FixtureLike {
  name: string;
  options: { maxTicks: number; requireGameOver: boolean; timeLimitTicks?: number };
  replay: unknown;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export function adversarialReplays(fixtures: readonly FixtureLike[]): AdversarialCase[] {
  const out: AdversarialCase[] = [];
  const base = fixtures.find((f) => f.name === 'stopped-early') ?? fixtures[0]!;
  const timed = fixtures.find((f) => f.name === 'time-limit') ?? base;
  const opts = base.options;
  const add = (name: string, mutate: (r: Any) => unknown, options: AdversarialCase['options'] = opts) => {
    const r = clone(base.replay) as Any;
    const res = mutate(r);
    out.push({ name, text: JSON.stringify(res === undefined ? r : res), options });
  };
  const raw = (name: string, text: string, parseError = false, options: AdversarialCase['options'] = opts) => out.push({ name, text, options, parseError });

  // Roots and headers.
  add('root is an array', () => [1, 2]);
  add('root is null', () => null);
  add('root is a number', () => 42);
  add('root is a string', () => 'replay');
  add('header missing', (r) => void delete r.header);
  add('header is an array', (r) => void (r.header = []));
  add('schemaVersion 2', (r) => void (r.header.schemaVersion = 2));
  add('schemaVersion "1"', (r) => void (r.header.schemaVersion = '1'));
  add('rulesVersion 1.1.0', (r) => void (r.header.rulesVersion = '1.1.0'));
  add('rulesVersion missing', (r) => void delete r.header.rulesVersion);
  for (const seed of [-1, 1.5, 4294967296, 4294967295, 0, '7', null, 1e21, -0])
    add(`seed ${JSON.stringify(seed)}`, (r) => void (r.header.seed = seed));
  add('seed object', (r) => void (r.header.seed = { a: 1 }));
  add('seed array', (r) => void (r.header.seed = [1, 2]));
  add('tickRate 30', (r) => void (r.header.tickRate = 30));
  add('playerCount 2', (r) => void (r.header.playerCount = 2));
  add('config missing', (r) => void delete r.header.config);
  add('config null', (r) => void (r.header.config = null));
  add('config array', (r) => void (r.header.config = []));
  add('config playerCount 2', (r) => void (r.header.config.playerCount = 2));
  add('livesMode shared', (r) => void (r.header.config.livesMode = 'shared'));
  add('livesMode bogus', (r) => void (r.header.config.livesMode = 'bogus'));
  add('friendlyFire on', (r) => void (r.header.config.friendlyFire = true));
  add('speed handicap', (r) => void (r.header.config.speed = [2, 0.5]));
  add('speed string', (r) => void (r.header.config.speed = 'fast'));
  add('many issues at once', (r) => void Object.assign(r.header, { schemaVersion: 9, rulesVersion: 'x', seed: -4, tickRate: 1, playerCount: 0 }));

  // totalTicks.
  for (const t of [0, -5, 1.5, '900', null, 108000, 108001, 1e9])
    add(`totalTicks ${JSON.stringify(t)}`, (r) => void (r.totalTicks = t));
  add('totalTicks below last input', (r) => void (r.totalTicks = r.inputs[r.inputs.length - 1].tick));

  // Inputs.
  add('inputs missing', (r) => void delete r.inputs);
  add('inputs object', (r) => void (r.inputs = {}));
  add('inputs empty', (r) => void (r.inputs = []));
  add('first input at tick 1', (r) => void (r.inputs[0].tick = 1));
  add('duplicate tick', (r) => void r.inputs.splice(1, 0, clone(r.inputs[0])));
  add('decreasing ticks', (r) => void r.inputs.reverse());
  add('input entry null', (r) => void (r.inputs[1] = null));
  add('input entry number', (r) => void (r.inputs[1] = 7));
  add('tick string', (r) => void (r.inputs[1].tick = '5'));
  add('tick negative', (r) => void (r.inputs[0].tick = -1));
  add('tick fractional', (r) => void (r.inputs[1].tick = 2.5));
  add('input missing', (r) => void delete r.inputs[1].input);
  for (const v of [1.0001, -1.5, '1', null, 1e308])
    add(`rotate ${JSON.stringify(v)}`, (r) => void (r.inputs[1].input.rotate = v));
  for (const v of [2, -1.0000001, true])
    add(`move ${JSON.stringify(v)}`, (r) => void (r.inputs[1].input.move = v));
  add('shoot number', (r) => void (r.inputs[1].input.shoot = 1));
  add('laser string', (r) => void (r.inputs[1].input.laser = 'yes'));
  add('laser null', (r) => void (r.inputs[1].input.laser = null));
  add('boost number', (r) => void (r.inputs[1].input.boost = 0));
  add('steer null', (r) => void (r.inputs[1].input.steer = null));
  add('steer heading string', (r) => void (r.inputs[1].input.steer = { heading: '90', mode: 'point' }));
  add('steer mode bogus', (r) => void (r.inputs[1].input.steer = { heading: 90, mode: 'warp' }));
  add('steer heading huge', (r) => void (r.inputs.forEach((c: Any) => (c.input.steer = { heading: 1e300, mode: 'assist' }))));
  add('steer heading negative', (r) => void (r.inputs.forEach((c: Any, i: number) => (c.input.steer = { heading: -720.5 - i, mode: i % 2 ? 'point' : 'assist' }))));
  add('steer as array', (r) => void (r.inputs[1].input.steer = [90, 'point']));
  add('extremes: rotate/move -1..1 alternating', (r) => void r.inputs.forEach((c: Any, i: number) => Object.assign(c.input, { rotate: i % 2 ? 1 : -1, move: i % 3 ? -1 : 1, laser: true, boost: true })));
  add('extra fields everywhere', (r) => {
    r.extra = { nested: [1, 2, 3] };
    r.header.extra = true;
    r.inputs.forEach((c: Any) => ((c.junk = 'x'), (c.input.junk = null)));
  });
  add('tiny rotate -0', (r) => void (r.inputs[1].input.rotate = -0));
  add('denormal inputs', (r) => void Object.assign(r.inputs[1].input, { rotate: 5e-324, move: -5e-324 }));

  // Claims.
  add('claimed score off by one', (r) => void (r.claimedResult = { ...(r.claimedResult ?? {}), totalTicks: r.totalTicks, score: 1, gameOverReason: null, phase: 'playing' }));
  add('claimed ticks wrong', (r) => void (r.claimedResult = { totalTicks: r.totalTicks - 1, score: 0, gameOverReason: null, phase: 'playing' }));
  add('claimed reason wrong', (r) => void (r.claimedResult = { totalTicks: r.totalTicks, score: 0, gameOverReason: 'all_eliminated', phase: 'gameOver' }));
  add('claimed endReason time_limit', (r) => void (r.claimedResult = { totalTicks: r.totalTicks, score: 0, gameOverReason: null, phase: 'playing', endReason: 'time_limit' }));
  add('claimedResult null', (r) => void (r.claimedResult = null));
  add('claimedResult string', (r) => void (r.claimedResult = 'trust me'));

  // Options paths.
  add('requireGameOver false', () => undefined, { ...opts, requireGameOver: false });
  add('maxTicks below length', () => undefined, { ...opts, maxTicks: 10 });
  add('no options at all', () => undefined, {});
  add('timeLimitTicks equal length', (r) => r, { requireGameOver: true, timeLimitTicks: (base.replay as Any).totalTicks });
  add('timeLimitTicks other length', (r) => r, { requireGameOver: true, timeLimitTicks: (base.replay as Any).totalTicks + 1 });
  const t = clone(timed.replay) as Any;
  out.push({ name: 'time-limit fixture, limit removed', text: JSON.stringify(t), options: { maxTicks: timed.options.maxTicks, requireGameOver: true } });
  out.push({ name: 'time-limit fixture, run one tick longer', text: JSON.stringify({ ...t, totalTicks: t.totalTicks + 1 }), options: timed.options });

  // JSON text oddities (all valid JSON).
  const text = JSON.stringify(base.replay);
  raw('whitespace everywhere', JSON.stringify(base.replay, null, '\t').replace(/\n/g, ' \r\n  '));
  raw('duplicate header key (last wins)', text.replace('{"header":', '{"header":{"schemaVersion":7},"header":'));
  raw('duplicate seed key', text.replace('"seed":', '"seed":-1,"seed":'));
  raw('exponent spellings', text.replace(/"tickRate":60/, '"tickRate":6.0e1').replace(/"schemaVersion":1/, '"schemaVersion":1E0'));
  raw('escaped key names', text.replace('"totalTicks"', '"total\\u0054icks"'));
  raw('unicode in gameVersion', text.replace(/"gameVersion":"[^"]*"/, '"gameVersion":"\\ud83d\\ude80 é \\u0000"'));
  raw('lone surrogate in a string', text.replace(/"gameVersion":"[^"]*"/, '"gameVersion":"\\ud800"'));
  raw('deep nesting in an ignored field', text.replace('{"header":', `{"junk":${'['.repeat(400)}${']'.repeat(400)},"header":`));
  raw('numbers with many digits', text.replace(/"tickRate":60/, '"tickRate":60.000000000000000000000001'));
  raw('-0 seed', text.replace(/"seed":\d+/, '"seed":-0'));
  raw('seed 4294967295.0', text.replace(/"seed":\d+/, '"seed":4294967295.0'));
  raw('5000 levels of nesting (V8 parses any depth)', '['.repeat(5000) + ']'.repeat(5000));
  raw('BOM-free leading whitespace', `\n\n   ${text}   \n`);

  // Not JSON at all.
  raw('empty text', '', true);
  raw('truncated', text.slice(0, text.length - 5), true);
  raw('trailing comma', text.replace(/}$/, ',}'), true);
  raw('single quotes', "{'header':1}", true);
  raw('NaN literal', text.replace(/"tickRate":60/, '"tickRate":NaN'), true);
  raw('trailing garbage', `${text}x`, true);
  raw('leading zero number', text.replace(/"tickRate":60/, '"tickRate":060'), true);
  raw('control char in string', text.replace(/"gameVersion":"/, '"gameVersion":"\u0001'), true);
  return out;
}
