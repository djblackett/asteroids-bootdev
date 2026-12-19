import { describe, expect, it } from 'vitest';
import { parseCommand } from '../shared/commands';
import { cleanConditions, describePlayer, summaryText } from '../shared/conditions';

const command = (line: string) => {
  const parsed = parseCommand(line);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.command;
};
const error = (line: string) => {
  const parsed = parseCommand(line);
  return parsed.ok ? null : parsed.error;
};

describe('commands', () => {
  it('sets both directions of the message layer by default', () => {
    expect(command('net p2 latency=200 jitter=40 loss=5% bw=256k')).toEqual({
      type: 'net',
      targets: ['p2'],
      layer: 'message',
      dirs: ['up', 'down'],
      patch: { latencyMs: 200, jitterMs: 40, lossPct: 5, bandwidthKbps: 256 },
    });
  });

  it('takes a direction, a layer and a list of targets', () => {
    expect(command('net p1,p3 down stream latency=80ms bw=2m')).toMatchObject({ targets: ['p1', 'p3'], layer: 'stream', dirs: ['down'], patch: { bandwidthKbps: 2000 } });
    expect(command('net all loss=1')).toMatchObject({ targets: ['p1', 'p2', 'p3', 'p4'] });
  });

  it('refuses loss on a TCP stream, which a user-space proxy cannot do', () => {
    expect(error('net p1 stream loss=2')).toMatch(/packet layer/);
  });

  it('switches lag compensation by name, and refuses names the server would not take', () => {
    expect(command('compensate rewind:250')).toEqual({ type: 'compensate', name: 'rewind:250' });
    expect(command('compensate none')).toEqual({ type: 'compensate', name: 'none' });
    for (const line of ['compensate', 'compensate rewind', 'compensate rewind:0', 'compensate sideways:100']) expect(error(line), line).toBeTruthy();
  });

  it('rejects mistakes with a reason', () => {
    for (const line of ['', 'fly', 'net', 'net p5 latency=1', 'net p1 speed=3', 'net p1 latency=-4', 'net p1 loss=101', 'net p1', 'stall p1', 'stall p1 2 sideways', 'drop p1 0', 'view p9', 'overlay ghosts on', 'bot p1 maybe', 'tour run', 'predict p1', 'predict p1 psychic', 'inputs', 'inputs drop']) {
      expect(error(line), line).toBeTruthy();
    }
  });

  it('parses the timed and display commands', () => {
    expect(command('stall p2 1.5 up')).toEqual({ type: 'stall', targets: ['p2'], seconds: 1.5, dirs: ['up'] });
    expect(command('drop p3 20')).toEqual({ type: 'drop', targets: ['p3'], seconds: 20 });
    expect(command('clear')).toMatchObject({ targets: ['p1', 'p2', 'p3', 'p4'] });
    expect(command('overlay off')).toMatchObject({ on: false });
    expect(command('mark netem 2% loss on p1')).toEqual({ type: 'mark', text: 'netem 2% loss on p1' });
  });

  it('switches prediction per client and the server input policy', () => {
    expect(command('predict p1,p2 legacy')).toEqual({ type: 'predict', targets: ['p1', 'p2'], strategy: 'legacy' });
    expect(command('predict all bounded')).toMatchObject({ targets: ['p1', 'p2', 'p3', 'p4'], strategy: 'bounded' });
    expect(command('inputs trim')).toEqual({ type: 'inputs', policy: 'trim' });
  });
});

describe('describing conditions', () => {
  it('says what is wrong with whom, grouping identical players', () => {
    const c = cleanConditions();
    expect(summaryText(c)).toBe('clean (loopback)');
    for (const p of ['p1', 'p3'] as const) c[p].message.down.latencyMs = 50;
    c.p2.cut = true;
    expect(summaryText(c)).toBe('P1, P3: ↓ +50 ms [message] | P2: DISCONNECTED (connection cut)');
    expect(describePlayer(c.p4)).toEqual([]);
  });
});
