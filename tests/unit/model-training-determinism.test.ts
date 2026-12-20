// The pure parts of A40's studio half (docs/plans/archive/model-training-team.md R37, probe P7): tests/helpers/
// model-training-determinism.ts, which tests/studio/model-training-determinism.test.ts runs on the studio; and that
// test's fixture set, read as the director reads a frozen tool-gate set.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseFrozenSet } from '../../images/model-training-director/src/collect.js';
import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import type { ChatResponse } from '../../src/shared/protocol.js';
import {
  answerBytes,
  baseReadings,
  differingItems,
  measurementFlags,
  missingFromHelp,
  executableOf,
  runModelFile,
  runModelProcess,
  utcStamp,
} from '../helpers/model-training-determinism.js';

const REPO = join(import.meta.dirname, '..', '..');

describe('measurementFlags', () => {
  it("reads R37's 25 arguments, in order, from the daemon's own measurementArgs", () => {
    const source = readFileSync(join(REPO, 'src', 'daemon', 'model-server', 'index.ts'), 'utf8');
    expect(measurementFlags(source)).toEqual([
      '--parallel',
      '--ctx-size',
      '--jinja',
      '--skip-chat-parsing',
      '--no-prefill-assistant',
      '--no-cache-prompt',
      '--cache-ram',
      '--no-cache-idle-slots',
      '--cache-reuse',
      '--slot-prompt-similarity',
      '--no-context-shift',
      '--cache-type-k',
      '--cache-type-v',
      '--samplers',
      '--top-k',
      '--temp',
      '--seed',
      '--repeat-penalty',
      '--presence-penalty',
      '--frequency-penalty',
      '--dry-multiplier',
      '--xtc-probability',
      '--typical',
      '--top-nsigma',
      '--mirostat',
    ]);
  });

  it('throws on a source with no measurementArgs, and on one whose list holds no flag', () => {
    expect(() => measurementFlags('const x = 1;')).toThrow('measurementFlags: no measurementArgs in the source');
    expect(() =>
      measurementFlags("function measurementArgs(n: number): string[] {\n  return [\n    '0',\n  ];"),
    ).toThrow('measurementFlags: measurementArgs holds no flag');
  });
});

describe('missingFromHelp', () => {
  const help = [
    '-t,    --threads N                     number of threads',
    '--temp N                               temperature (default: 0.8)',
    '--cache-reuse-x N                      not the flag',
    '-np,   --parallel N',
    '--samplers=SAMPLERS',
    '--top-k N, --top-k-x',
  ].join('\n');

  it('finds a flag at a line start, after a comma or space, before a space, a comma, = or the end', () => {
    expect(missingFromHelp(help, ['--temp', '--parallel', '--samplers', '--top-k', '--threads'])).toEqual([]);
  });

  it('names, in order, each flag found only inside a longer one or not at all', () => {
    expect(missingFromHelp(help, ['--cache-reuse', '--temp', '--mirostat', '--top'])).toEqual([
      '--cache-reuse',
      '--mirostat',
      '--top',
    ]);
  });

  it("reads a flag's characters literally", () => {
    expect(missingFromHelp('--top.k N', ['--top-k'])).toEqual(['--top-k']);
  });
});

describe('runModelProcess', () => {
  const server = (pid: number, alias: string): string =>
    `  ${String(pid)} /opt/homebrew/bin/llama-server --model /h/jobs/j1/model.gguf --alias ${alias} --host 127.0.0.1 --port 0 --api-key-file /h/k --parallel 1`;

  it("finds the one llama-server whose alias is the job's run alias: its pid, binary and arguments", () => {
    const ps = [
      '  101 /usr/sbin/syslogd',
      server(202, 'qwen3-8b-q4_k_m'),
      server(303, 'run-j1-0123456789abcdef'),
      server(404, 'run-j10-0123456789abcdef'),
      '  505 grep run-j1-',
    ].join('\n');
    expect(runModelProcess(ps, 'j1')).toEqual({
      pid: 303,
      binary: '/opt/homebrew/bin/llama-server',
      args: [
        '--model',
        '/h/jobs/j1/model.gguf',
        '--alias',
        'run-j1-0123456789abcdef',
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--api-key-file',
        '/h/k',
        '--parallel',
        '1',
      ],
    });
  });

  it("finds it by a bare argv[0], as the daemon's watch starts `llama-server` from PATH and ps shows that name", () => {
    const bare = `  303 llama-server --model /h/jobs/j1/model.gguf --alias run-j1-0123456789abcdef --port 0`;
    expect(
      runModelProcess([bare, '  404 /usr/bin/not-llama-server --alias run-j1-0123456789abcdef'].join('\n'), 'j1'),
    ).toEqual({
      pid: 303,
      binary: 'llama-server',
      args: ['--model', '/h/jobs/j1/model.gguf', '--alias', 'run-j1-0123456789abcdef', '--port', '0'],
    });
  });

  it('throws naming the count when none, or two, hold the alias', () => {
    expect(() => runModelProcess(server(202, 'qwen3-8b-q4_k_m'), 'j1')).toThrow(
      'runModelProcess: 0 llama-servers hold an alias run-j1-, not one',
    );
    expect(() => runModelProcess([server(1, 'run-j1-aaaa'), server(2, 'run-j1-bbbb')].join('\n'), 'j1')).toThrow(
      'runModelProcess: 2 llama-servers hold an alias run-j1-, not one',
    );
  });
});

describe('executableOf', () => {
  it("is the first txt file of `lsof -a -p <pid> -d txt -Fn`: the process's own executable", () => {
    const lsof = [
      'p303',
      'ftxt',
      'n/opt/homebrew/Cellar/llama.cpp/1/bin/llama-server',
      'ftxt',
      'n/usr/lib/dyld',
      '',
    ].join('\n');
    expect(executableOf(lsof, 303)).toBe('/opt/homebrew/Cellar/llama.cpp/1/bin/llama-server');
  });

  it('throws naming the pid when lsof lists no file, or another process', () => {
    expect(() => executableOf('', 303)).toThrow('executableOf: lsof names no executable for pid 303');
    expect(() => executableOf(['p404', 'ftxt', 'n/bin/zsh'].join('\n'), 303)).toThrow(
      'executableOf: lsof names no executable for pid 303',
    );
  });
});

const answer = (text: string, server: number, completionTokens = 9): ChatResponse => ({
  ok: true,
  text,
  toolCalls: [],
  measurement: { finishReason: 'stop', promptTokens: 120, completionTokens, server },
});

describe('answerBytes', () => {
  it("is the answer's JSON whole, or without its server", () => {
    expect(answerBytes(answer('hi', 4))).toBe(
      '{"ok":true,"text":"hi","toolCalls":[],"measurement":{"finishReason":"stop","promptTokens":120,"completionTokens":9,"server":4}}',
    );
    expect(answerBytes(answer('hi', 4), false)).toBe(
      '{"ok":true,"text":"hi","toolCalls":[],"measurement":{"finishReason":"stop","promptTokens":120,"completionTokens":9}}',
    );
  });

  it('throws for a failed call and for an answer with no measurement', () => {
    expect(() => answerBytes({ ok: false, reason: 'timeout', detail: 'no first chunk in 60 s' })).toThrow(
      'answerBytes: the call failed, timeout: no first chunk in 60 s',
    );
    expect(() => answerBytes({ ok: true, text: 'hi', toolCalls: [] })).toThrow(
      'answerBytes: the answer carries no measurement',
    );
  });
});

describe('differingItems', () => {
  const inOrder = [
    { id: 'a', answer: answer('one', 1) },
    { id: 'b', answer: answer('two', 1) },
    { id: 'c', answer: answer('three', 1) },
  ];

  it('matches items by id whatever the order, and finds none differing in the reverse of an equal collection', () => {
    expect(differingItems(inOrder, inOrder.toReversed())).toEqual([]);
  });

  it("names in the first collection's order each item whose text, token count or server differs", () => {
    const other = [
      { id: 'c', answer: answer('three', 1, 10) },
      { id: 'b', answer: answer('two', 1) },
      { id: 'a', answer: answer('One', 1) },
    ];
    expect(differingItems(inOrder, other)).toEqual(['a', 'c']);
    const restarted = inOrder.map((c) => ({ ...c, answer: answer((c.answer as { text: string }).text, 2) }));
    expect(differingItems(inOrder, restarted)).toEqual(['a', 'b', 'c']);
    expect(differingItems(inOrder, restarted, false)).toEqual([]);
  });

  it('throws for two collections not of the same items', () => {
    const what = 'differingItems: the two collections are not of the same items';
    expect(() => differingItems(inOrder, inOrder.slice(1))).toThrow(what);
    expect(() => differingItems(inOrder, [...inOrder.slice(1), { id: 'd', answer: answer('x', 1) }])).toThrow(what);
    expect(() => differingItems(inOrder, [inOrder[0], inOrder[0], inOrder[1]] as typeof inOrder)).toThrow(what);
  });
});

describe('baseReadings', () => {
  const at = '2026-11-30T12:00:00.000Z';
  const served = (reading: number, server: number, iteration = 0, set = 'select.0'): LedgerEvent => ({
    event: 'served',
    at,
    iteration,
    model: 'job q0/model-q4_k_m.gguf',
    base: 'qwen3-8b-q4_k_m',
    sha256: 'a'.repeat(64),
    server,
    chatTemplateSha256: 'b'.repeat(64),
    arguments: 'R37',
    set,
    reading,
  });
  const scored = (reading: number, iteration = 0, of = 'select.0'): LedgerEvent => ({
    event: 'job',
    at,
    iteration,
    block: 'score',
    job: `s${String(iteration)}${String(reading)}`,
    state: 'succeeded',
    of,
    reading,
  });
  const run: LedgerEvent[] = [
    served(1, 1),
    scored(1),
    served(2, 2),
    scored(2),
    served(3, 3),
    scored(3),
    served(1, 4, 1),
    scored(1, 1),
  ];

  it("answers the base's three readings, each with the server of the last served event before its score", () => {
    expect(baseReadings(run, 'select.0')).toEqual([
      { reading: 1, server: 1 },
      { reading: 2, server: 2 },
      { reading: 3, server: 3 },
    ]);
    // A reading voided and served again (R34): its later served event is the one it follows.
    const voided = [served(1, 1), served(1, 7), ...run.slice(1)];
    expect(baseReadings(voided, 'select.0')[0]).toEqual({ reading: 1, server: 7 });
  });

  it('throws for a reading with no score job, one whose served event comes after its score, and shared servers', () => {
    expect(() => baseReadings(run.slice(0, 4), 'select.0')).toThrow(
      "baseReadings: no score job of select.0 for the base's reading 3",
    );
    expect(() => baseReadings([scored(1), served(1, 1), ...run.slice(2)], 'select.0')).toThrow(
      "baseReadings: the base's reading 1 of select.0 follows no served event",
    );
    expect(() => baseReadings([served(2, 1), scored(1), ...run.slice(2)], 'select.0')).toThrow(
      "baseReadings: the base's reading 1 of select.0 follows no served event",
    );
    expect(() => baseReadings([served(1, 2), ...run.slice(1)], 'select.0')).toThrow(
      'baseReadings: the base\'s readings of select.0 share a server: [{"reading":1,"server":2},{"reading":2,"server":2},{"reading":3,"server":3}]',
    );
  });

  it('reads only the named set', () => {
    expect(() => baseReadings(run, 'other.0')).toThrow(
      "baseReadings: no score job of other.0 for the base's reading 1",
    );
  });
});

describe("the determinism test's fixture set (tests/studio/model-training-determinism-set.jsonl)", () => {
  const text = readFileSync(join(REPO, 'tests', 'studio', 'model-training-determinism-set.jsonl'), 'utf8');

  it('is 20 tool-gate items of unique ids, each read as the director reads a frozen tool-gate set', () => {
    const items = parseFrozenSet(text, 'tool-gate');
    expect(items.map((i) => i.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `det-${String(i + 1).padStart(2, '0')}`),
    );
    expect(new Set(items.map((i) => i.tools.map((t) => t.name).join(',')))).toEqual(
      new Set(['lookup_order,cancel_order,track_parcel']),
    );
  });

  it('holds det-01, whose one right reply is a call, and items carrying a call and its result', () => {
    const items = parseFrozenSet(text, 'tool-gate');
    expect(items[0]?.messages).toEqual([{ role: 'user', content: 'Use the lookup_order tool to look up order A1.' }]);
    expect(items[10]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
    expect(items[14]?.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);
  });
});

describe('runModelFile', () => {
  it("reads a run model's job and path", () => {
    expect(runModelFile('job 9f3c2a7b/model-q4_k_m.gguf')).toEqual({ job: '9f3c2a7b', path: 'model-q4_k_m.gguf' });
    expect(runModelFile('job 9f3c/sub/m.gguf')).toEqual({ job: '9f3c', path: 'sub/m.gguf' });
  });

  it('throws for a name that is no run model', () => {
    expect(() => runModelFile('qwen3-8b-q4_k_m')).toThrow('runModelFile: "qwen3-8b-q4_k_m" is no run model');
    expect(() => runModelFile('job /x.gguf')).toThrow('runModelFile: "job /x.gguf" is no run model');
  });
});

describe('utcStamp', () => {
  it("is the time's ISO form less its separators and milliseconds", () => {
    expect(utcStamp(new Date('2026-11-30T06:51:16.123Z'))).toBe('20261130T065116Z');
    expect(utcStamp(new Date('2026-01-02T03:04:05.000Z'))).toBe('20260102T030405Z');
  });
});
