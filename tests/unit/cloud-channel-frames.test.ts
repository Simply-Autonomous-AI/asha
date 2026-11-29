// Cloud Connect 3's six frame kinds (the web plan cloud-connect-live-channels.md, Frames and The frames' fields; R3,
// R4, R32, R33; A2): the registry entries, the shared vectors the website tests too, and the action reader.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hostBodyOk, readChannelFrame, type HostChannelKind } from '../../src/daemon/cloud/channel-frames.js';
import {
  FRAME_KINDS,
  kindOf,
  readTabFrame,
  registryProblems,
  writeHostFrame,
  type FrameKind,
} from '../../src/daemon/cloud/relay-frames.js';

interface Vectors {
  readonly kinds: readonly FrameKind[];
  readonly valid: readonly Record<string, unknown>[];
  readonly invalid: readonly Record<string, unknown>[];
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'relay-channel-vectors.json'), 'utf8'),
) as Vectors;

const CHANNEL_KINDS = ['ch_action', 'ch_ack', 'ch_reply', 'ch_list', 'ch_event', 'ch_delta'];
const HOST_KINDS: readonly string[] = ['ch_reply', 'ch_list', 'ch_event', 'ch_delta'];

/** Whether this side takes a vector: a tab kind read as the host reads it, a host kind checked as it writes it. */
function accepted(value: Record<string, unknown>): boolean {
  const kind = String(value['k']);
  if (HOST_KINDS.includes(kind)) return hostBodyOk(kind as HostChannelKind, value);
  return readTabFrame(Buffer.from(JSON.stringify(value))).ok;
}

describe('the registry with Cloud Connect 3 (R4, R32, R33, A2)', () => {
  it("holds the shared file's six entries exactly, after project 2's six", () => {
    const added = FRAME_KINDS.filter((each) => CHANNEL_KINDS.includes(each.kind)).map(
      ({ kind, direction, burst, everySeconds, maxBytes, whenFull, roles }) => ({
        kind,
        direction,
        burst,
        everySeconds,
        maxBytes,
        whenFull,
        roles,
      }),
    );
    expect(added).toEqual(VECTORS.kinds);
    expect(FRAME_KINDS.map((each) => each.kind)).toEqual([
      'open',
      'heartbeat',
      'bye',
      'caps',
      'heartbeat_ack',
      'telemetry',
      ...CHANNEL_KINDS,
      'file_req',
      'file_info',
    ]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it("with Cloud Connect 4's two kinds makes 3.28 frames a second from the tab and 11.67 from the host, inside 12", () => {
    const rate = (direction: string): number =>
      FRAME_KINDS.filter((each) => each.direction === direction).reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    expect(rate('tab>host')).toBeCloseTo(3.2833333333, 9);
    expect(rate('host>tab')).toBeCloseTo(11.6666666667, 9);
  });

  it('adds 2.2 frames a second from the tab and 10.5 from the host, inside 12 with project 2 (R4)', () => {
    const rate = (direction: string, kinds: readonly string[]): number =>
      FRAME_KINDS.filter((each) => each.direction === direction && kinds.includes(each.kind)).reduce(
        (sum, each) => sum + 1 / each.everySeconds,
        0,
      );
    expect(rate('tab>host', CHANNEL_KINDS)).toBeCloseTo(2.2, 10);
    expect(rate('host>tab', CHANNEL_KINDS)).toBeCloseTo(10.5, 10);
  });

  it("fails when ch_delta's rate is raised to 6 a second (A2)", () => {
    const raised = FRAME_KINDS.map((each) => (each.kind === 'ch_delta' ? { ...each, everySeconds: 1 / 6 } : each));
    expect(registryProblems(raised)).toEqual([
      'the host>tab kinds add up to 13.666666666666666 frames a second, over 12',
    ]);
  });

  it('opens ch_action and ch_ack to the role owner alone (R33)', () => {
    expect([kindOf('ch_action')?.roles, kindOf('ch_ack')?.roles]).toEqual([['owner'], ['owner']]);
  });

  it("binds project 2's 3 KB to its own kinds only, and every kind to one AppSync event once sealed", () => {
    const event = kindOf('ch_event');
    if (event === undefined) throw new Error('no ch_event');
    expect(
      registryProblems([...FRAME_KINDS.filter((each) => each.kind !== 'ch_event'), { ...event, maxBytes: 200_000 }]),
    ).toEqual(['ch_event is over one AppSync event once sealed']);
    const small = kindOf('caps');
    if (small === undefined) throw new Error('no caps');
    expect(registryProblems([...FRAME_KINDS, { ...small, kind: 'big', maxBytes: 3_069 }])).toEqual([
      'big is over 3 KB once padded',
    ]);
  });
});

describe('the shared vectors (The frames’ fields)', () => {
  it.each(VECTORS.valid.map((each) => [JSON.stringify(each), each] as const))('takes %s', (_name, value) => {
    expect(accepted(value)).toBe(true);
  });

  it.each(VECTORS.invalid.map((each) => [JSON.stringify(each), each] as const))('refuses %s', (_name, value) => {
    expect(accepted(value)).toBe(false);
  });
});

describe('reading an action (R3)', () => {
  it('reads each of the six into its exact fields', () => {
    expect(
      readChannelFrame('ch_action', { k: 'ch_action', id: 3, a: 'say', channel: 'chat', text: 'hi', to: 'a-1' }),
    ).toEqual({
      kind: 'ch_action',
      id: 3,
      action: { a: 'say', channel: 'chat', text: 'hi', to: 'a-1' },
    });
    expect(
      readChannelFrame('ch_action', { k: 'ch_action', id: 4, a: 'subscribe', channel: 'c', details: true }),
    ).toEqual({
      kind: 'ch_action',
      id: 4,
      action: { a: 'subscribe', channel: 'c', details: true },
    });
    expect(readChannelFrame('ch_ack', { k: 'ch_ack' })).toEqual({ kind: 'ch_ack' });
  });

  it('refuses a channel of 129 characters and takes one of 128', () => {
    const at = (length: number): unknown =>
      readChannelFrame('ch_action', { k: 'ch_action', id: 1, a: 'stop', channel: 'c'.repeat(length) });
    expect([at(128) !== undefined, at(129) !== undefined]).toEqual([true, false]);
  });

  it("reads a tab's ch_action through the registry, and drops a host kind sent by the tab", () => {
    const read = (value: unknown): ReturnType<typeof readTabFrame> => readTabFrame(Buffer.from(JSON.stringify(value)));
    expect(read({ k: 'ch_action', id: 1, a: 'list' })).toMatchObject({
      ok: true,
      frame: { kind: 'ch_action', id: 1, action: { a: 'list' } },
    });
    expect(read({ k: 'ch_list', mode: 'on', channels: [] })).toEqual({ ok: false, why: 'wrong-direction' });
    expect(read({ k: 'ch_action', id: 1, a: 'say', channel: 'c', text: 'x'.repeat(70_000) })).toEqual({
      ok: false,
      why: 'too-large',
    });
  });
});

describe('writing a host frame', () => {
  it('writes a body of its exact form, and throws on one that is not', () => {
    expect(writeHostFrame({ kind: 'ch_reply', body: { id: 1, ok: false, why: 'input_off' } }).toString('utf8')).toBe(
      '{"k":"ch_reply","id":1,"ok":false,"why":"input_off"}',
    );
    expect(() => writeHostFrame({ kind: 'ch_reply', body: { id: 1, ok: false, why: 'relay_off' } })).toThrow(
      'a ch_reply frame is not of its form',
    );
    expect(() => writeHostFrame({ kind: 'ch_delta', body: { pieces: [], cut: [], extra: 'x'.repeat(10) } })).toThrow(
      'a ch_delta frame is not of its form',
    );
  });
});
