// The CLI's and the page's shared lines (src/shared/lines.ts), each asserted alone: the licence agreement's text and
// refusal (docs/plans/archive/licence-agreement.md R5, R6), a refusal's body read as JSON or as text, and the defect each
// printer raises for an event its protocol does not have.

import { describe, expect, it } from 'vitest';

import {
  AGREEMENT_CLOSING,
  ConversationTracker,
  DeltaPrinter,
  LaunchPrinter,
  WatchPrinter,
  agreementText,
  durationWords,
  elapsedClock,
  errorReasonOf,
  formatWatchEvent,
  leftWords,
  licencesRefusalOf,
  observeWatchEvent,
  parseRefusal,
  spaceEvent,
  stepWords,
  toolCallWords,
  toolOutcomeWords,
  toolProgressWords,
  wholeSeconds,
  type Out,
  type WatchObserver,
} from '../../src/shared/lines.js';
import type {
  ConversationEvent,
  LaunchEvent,
  SpaceEvent,
  ToolDoneEvent,
  ToolProgressEvent,
  ToolStartEvent,
  WatchEvent,
} from '../../src/shared/protocol.js';

/** An Out that collects what it is handed, each kind apart. */
function collect(): Out & { readonly out: string[]; readonly err: string[]; readonly progressed: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const progressed: string[] = [];
  return {
    out,
    err,
    progressed,
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    progress: (line: string) => progressed.push(line),
  };
}

/** An observer no event reaches before the defect is raised. */
const NOBODY: WatchObserver = {
  watching: () => {
    throw new Error('watching not expected');
  },
  message: () => {
    throw new Error('message not expected');
  },
  joined: () => {
    throw new Error('joined not expected');
  },
  left: () => {
    throw new Error('left not expected');
  },
  delta: () => {
    throw new Error('delta not expected');
  },
  done: () => {
    throw new Error('done not expected');
  },
  toolStarted: () => {
    throw new Error('toolStarted not expected');
  },
  toolProgress: () => {
    throw new Error('toolProgress not expected');
  },
  toolDone: () => {
    throw new Error('toolDone not expected');
  },
  error: () => {
    throw new Error('error not expected');
  },
};

/** A value that is not text, where a reason is read. */
const NOT_TEXT = 7;

describe('the licence agreement as text (licence-agreement R5, R6)', () => {
  it('lists each licence by id with each model and its source, then each notice in full, then the closing sentence', () => {
    expect(
      agreementText({
        licences: [
          {
            id: 'apache-2.0',
            models: [
              { id: 'one', source: 'https://example.test/one', fingerprint: 'f1' },
              { id: 'two', source: 'https://example.test/two', fingerprint: 'f2' },
            ],
          },
        ],
        notices: [{ pack: 'p', text: 'first line\nsecond line', fingerprint: 'f3' }],
      }),
    ).toBe(
      'Launching this needs your agreement to these model licences and pack notices:\n' +
        '  apache-2.0\n' +
        '    one: https://example.test/one\n' +
        '    two: https://example.test/two\n' +
        "  the p pack's notice:\n" +
        '    first line\n' +
        '    second line\n' +
        'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.\n',
    );
    expect(AGREEMENT_CLOSING).toBe(
      'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.',
    );
  });

  it('licencesRefusalOf is the event itself for a licences_not_agreed error, and undefined for anything else', () => {
    const refusal = {
      type: 'error',
      reason: 'licences_not_agreed',
      detail: 'd',
      agreement: { licences: [], notices: [], digest: 'x' },
    };
    expect([
      licencesRefusalOf(refusal),
      licencesRefusalOf({ type: 'error', reason: 'launch_failed', detail: 'd' }),
      licencesRefusalOf({ type: 'launched', reason: 'licences_not_agreed' }),
      licencesRefusalOf(null),
      licencesRefusalOf('licences_not_agreed'),
    ]).toEqual([refusal, undefined, undefined, undefined, undefined]);
    expect(licencesRefusalOf(refusal)).toBe(refusal);
  });

  it('errorReasonOf reads only an error event’s string reason', () => {
    expect([
      errorReasonOf({ type: 'error', reason: 'r' }),
      errorReasonOf({ type: 'error', reason: NOT_TEXT }),
      errorReasonOf({ type: 'phase', reason: 'r' }),
      errorReasonOf(undefined),
      errorReasonOf(NOT_TEXT),
    ]).toEqual(['r', undefined, undefined, undefined, undefined]);
  });
});

/** A body longer than the 200 characters kept, and what is kept of its x's after the six of `<html>`. */
const LONG = 300;
const KEPT_AFTER_TAG = 194;

describe('a refusal’s body', () => {
  it('reads JSON’s string error and reason, and anything else as its first 200 characters of text', () => {
    expect([
      parseRefusal('{"error":"e","reason":"r"}'),
      parseRefusal('{"error":1,"reason":null}'),
      parseRefusal('null'),
      parseRefusal(`<html>${'x'.repeat(LONG)}`),
    ]).toEqual([{ error: 'e', reason: 'r' }, {}, { error: 'null' }, { error: `<html>${'x'.repeat(KEPT_AFTER_TAG)}` }]);
  });
});

describe("a tool call's lines (docs/plans/archive/portal-agent-activity.md R5, R6)", () => {
  const start: ToolStartEvent = {
    type: 'tool_start',
    handle: 'director-1',
    conversation: 'c0123456789abcdef',
    call: '0123456789abcdef',
    module: 'image_generation',
    tool: 'generate',
    summary: 'prompt "a red fox", aspect square',
    at: '2026-11-05T10:01:02.345Z',
  };
  const done: ToolDoneEvent = {
    type: 'tool_done',
    handle: 'director-1',
    conversation: 'c0123456789abcdef',
    call: '0123456789abcdef',
    module: 'image_generation',
    tool: 'generate',
    at: '2026-11-05T10:03:55.345Z',
    durationMs: 173_000,
    outcome: 'ok',
  };
  const failed: ToolDoneEvent = { ...done, durationMs: 2_449, outcome: 'timeout' };

  it('says a duration to a tenth below 10 s and in whole seconds from there; an elapsed time as m:ss', () => {
    expect([0, 2_449, 9_949, 9_960, 10_000, 172_600].map(durationWords)).toEqual([
      '0.0 s',
      '2.4 s',
      '9.9 s',
      '10.0 s',
      '10 s',
      '173 s',
    ]);
    expect([-5, 0, 999, 7_000, 102_000, 3_665_000].map(elapsedClock)).toEqual([
      '0:00',
      '0:00',
      '0:00',
      '0:07',
      '1:42',
      '61:05',
    ]);
  });

  it('names who calls which tool with its summary, none for an empty one, and how it ended', () => {
    expect([toolCallWords(start), toolCallWords({ ...start, summary: '' })]).toEqual([
      'director-1 → generate (prompt "a red fox", aspect square)',
      'director-1 → generate',
    ]);
    expect([toolOutcomeWords(done), toolOutcomeWords(failed)]).toEqual([
      'done in 173 s',
      'failed (timeout) after 2.4 s',
    ]);
  });

  it("--watch prints both on stdout, with the time and the conversation's first 8 characters", () => {
    expect([formatWatchEvent(start), formatWatchEvent(done), formatWatchEvent(failed)]).toEqual([
      '10:01:02Z [c0123456] tool director-1 → generate (prompt "a red fox", aspect square)\n',
      '10:03:55Z [c0123456] tool director-1 → generate done in 173 s\n',
      '10:03:55Z [c0123456] tool director-1 → generate failed (timeout) after 2.4 s\n',
    ]);
    const sink = collect();
    const printer = new WatchPrinter(sink, new DeltaPrinter(sink.progress), '; Ctrl-C to stop');
    expect([printer.handle(start), printer.handle(done)]).toEqual([undefined, undefined]);
    expect([sink.out, sink.err, sink.progressed]).toEqual([
      [
        '10:01:02Z [c0123456] tool director-1 → generate (prompt "a red fox", aspect square)\n',
        '10:03:55Z [c0123456] tool director-1 → generate done in 173 s\n',
      ],
      [],
      [],
    ]);
  });

  it("a message's conversation prints both as progress, and they settle nothing", () => {
    const sink = collect();
    const tracker = new ConversationTracker(sink, { sameBuild: true, deltas: null });
    expect([tracker.handle(start), tracker.handle(failed)]).toEqual([undefined, undefined]);
    expect([sink.out, sink.err, sink.progressed]).toEqual([
      [],
      [],
      [
        '› tool director-1 → generate (prompt "a red fox", aspect square)\n',
        '› tool director-1 → generate failed (timeout) after 2.4 s\n',
      ],
    ]);
  });

  it("hands each to its observer's method", () => {
    const seen: string[] = [];
    const observer: WatchObserver = {
      ...NOBODY,
      toolStarted: (e) => seen.push(`started ${e.call}`),
      toolDone: (e) => seen.push(`done ${e.call} ${e.outcome}`),
    };
    observeWatchEvent(start, observer);
    observeWatchEvent(failed, observer);
    expect(seen).toEqual(['started 0123456789abcdef', 'done 0123456789abcdef timeout']);
  });
});

describe("a laddered tool call's estimate and progress (docs/plans/archive/image-generation.md R25; A20)", () => {
  const ids = {
    handle: 'director-1',
    conversation: 'c0123456789abcdef',
    call: '0123456789abcdef',
    module: 'image_generation',
    tool: 'generate',
  };
  const start: ToolStartEvent = {
    type: 'tool_start',
    ...ids,
    summary: 'pipeline hidream-i1-fast',
    at: '2026-11-05T10:01:02.345Z',
    estimateSeconds: 48,
  };
  /** Step 3 of 16, the daemon's time left 41.6 s: about 42. */
  const progress: ToolProgressEvent = {
    type: 'tool_progress',
    ...ids,
    step: 3,
    total: 16,
    elapsedMs: 9_600,
    leftMs: 41_600,
    at: '2026-11-05T10:01:11.945Z',
  };
  /** The first step of a call with no estimate: no time left to tell. */
  const untold: ToolProgressEvent = {
    type: 'tool_progress',
    ...ids,
    step: 1,
    total: 16,
    elapsedMs: 9_600,
    at: '2026-11-05T10:01:11.945Z',
  };

  it("the time left is the event's leftMs in whole seconds, rounded, never said below 0; with none, the step alone", () => {
    expect([wholeSeconds(41_600), wholeSeconds(41_499), wholeSeconds(500), wholeSeconds(0)]).toEqual([42, 41, 1, 0]);
    expect([leftWords(42), leftWords(0), leftWords(-3)]).toEqual([
      'about 42 s left',
      'about 0 s left',
      'about 0 s left',
    ]);
    expect([stepWords(3, 16, 42), stepWords(1, 16, undefined), toolProgressWords(progress)]).toEqual([
      'step 3 of 16 · about 42 s left',
      'step 1 of 16',
      'step 3 of 16 · about 42 s left',
    ]);
    // The words read leftMs, not the elapsed time: 9.6 s at step 3 of 16 says nothing of itself.
    expect([
      toolProgressWords({ ...progress, step: 16, leftMs: 0 }),
      toolProgressWords({ ...progress, leftMs: 4_508_000 }),
      toolProgressWords(untold),
    ]).toEqual(['step 16 of 16 · about 0 s left', 'step 3 of 16 · about 4508 s left', 'step 1 of 16']);
  });

  it("--watch says a laddered call's first run here has no estimate yet, never a time (image-generation R26; A21)", () => {
    const firstRun: ToolStartEvent = { ...start, estimateSeconds: undefined, firstRunHere: true };
    expect(formatWatchEvent(firstRun)).toBe(
      '10:01:02Z [c0123456] tool director-1 → generate (pipeline hidream-i1-fast) · first run here, no estimate yet\n',
    );
  });

  it('--watch prints the estimate after the start, a line per progress event, and a start with no estimate as before', () => {
    const unladdered: ToolStartEvent = { ...start, estimateSeconds: undefined };
    expect([
      formatWatchEvent(start),
      formatWatchEvent(progress),
      formatWatchEvent(untold),
      formatWatchEvent(unladdered),
    ]).toEqual([
      '10:01:02Z [c0123456] tool director-1 → generate (pipeline hidream-i1-fast) · about 48 s\n',
      '10:01:11Z [c0123456] tool director-1 → generate step 3 of 16 · about 42 s left\n',
      '10:01:11Z [c0123456] tool director-1 → generate step 1 of 16\n',
      '10:01:02Z [c0123456] tool director-1 → generate (pipeline hidream-i1-fast)\n',
    ]);
    const sink = collect();
    const printer = new WatchPrinter(sink, new DeltaPrinter(sink.progress), '; Ctrl-C to stop');
    expect([printer.handle(start), printer.handle(progress)]).toEqual([undefined, undefined]);
    expect([sink.out, sink.err, sink.progressed]).toEqual([
      [
        '10:01:02Z [c0123456] tool director-1 → generate (pipeline hidream-i1-fast) · about 48 s\n',
        '10:01:11Z [c0123456] tool director-1 → generate step 3 of 16 · about 42 s left\n',
      ],
      [],
      [],
    ]);
  });

  it("a message's conversation prints both as progress, and they settle nothing", () => {
    const sink = collect();
    const tracker = new ConversationTracker(sink, { sameBuild: true, deltas: null });
    expect([tracker.handle(start), tracker.handle(progress)]).toEqual([undefined, undefined]);
    expect([sink.out, sink.err, sink.progressed]).toEqual([
      [],
      [],
      [
        '› tool director-1 → generate (pipeline hidream-i1-fast) · about 48 s\n',
        '› tool director-1 → generate step 3 of 16 · about 42 s left\n',
      ],
    ]);
  });

  it("hands a progress event to its observer's toolProgress", () => {
    const seen: ToolProgressEvent[] = [];
    observeWatchEvent(progress, { ...NOBODY, toolProgress: (e) => seen.push(e) });
    expect(seen).toEqual([progress]);
  });
  it('prints nothing for a model call begun and hands it to no observer (applications R125)', () => {
    const begun: WatchEvent = {
      type: 'model_start',
      handle: 'analyst-1',
      conversation: 'c1',
      call: 'k1',
      model: 'chat-model',
    };
    const sink = collect();
    expect(formatWatchEvent(begun)).toBeUndefined();
    expect(new WatchPrinter(sink, new DeltaPrinter(sink.progress), 'Ctrl-C').handle(begun)).toBeUndefined();
    const called: string[] = [];
    const told = Object.fromEntries(
      Object.keys(NOBODY).map((name) => [name, () => called.push(name)]),
    ) as unknown as typeof NOBODY;
    observeWatchEvent(begun, told);
    expect([sink.out, sink.err, sink.progressed, called]).toEqual([[], [], [], []]);
  });
});

describe('an event a printer’s protocol does not have is a defect, raised naming it', () => {
  const ODD = { type: 'odd' };

  /** A printer's sink: the defect is raised before anything is written to it. */
  type Sink = ReturnType<typeof collect>;

  it.each([
    [
      'the conversation tracker',
      (sink: Sink) =>
        new ConversationTracker(sink, { sameBuild: true, deltas: null }).handle(ODD as unknown as ConversationEvent),
      'unknown conversation event: {"type":"odd"}',
    ],
    // Named for what holds them: these two are given no sink, so nothing could be written (the unit-test review of
    // licence-agreement step 3, round 2, R2-SEM-004); the empty sink is asserted of the rows that are given one.
    [
      'formatWatchEvent (pure, given no sink)',
      () => formatWatchEvent(ODD as unknown as Parameters<typeof formatWatchEvent>[0]),
      'unknown watch event: {"type":"odd"}',
    ],
    [
      'the watch printer',
      (sink: Sink) =>
        new WatchPrinter(sink, new DeltaPrinter(sink.progress), 'Ctrl-C').handle(ODD as unknown as WatchEvent),
      'unknown watch event: {"type":"odd"}',
    ],
    [
      'observeWatchEvent (given NOBODY, no sink)',
      () => {
        observeWatchEvent(ODD as unknown as WatchEvent, NOBODY);
      },
      'unknown watch event: {"type":"odd"}',
    ],
    [
      'the launch printer',
      (sink: Sink) =>
        new LaunchPrinter(sink, new DeltaPrinter(sink.progress), { team: false, follow: false }).handle(
          ODD as unknown as LaunchEvent,
        ),
      'unknown launch event: {"type":"odd"}',
    ],
    [
      'spaceEvent',
      (sink: Sink) => spaceEvent(sink, ODD as unknown as SpaceEvent),
      'unknown space event: {"type":"odd"}',
    ],
  ])('%s, writing nothing', (_name, handle: (sink: Sink) => unknown, message) => {
    const sink = collect();
    expect(() => handle(sink)).toThrow(new Error(message));
    expect([sink.out, sink.err, sink.progressed]).toEqual([[], [], []]);
  });

  it("a recipe's launch streaming a team's team_launched is a defect, raised naming the event, writing nothing", () => {
    const sink = collect();
    const printer = new LaunchPrinter(sink, new DeltaPrinter(sink.progress), { team: false, follow: true });
    const event = { type: 'team_launched', team: 'crew', agents: [] } as unknown as LaunchEvent;
    expect(() => printer.handle(event)).toThrow(
      new Error(`a recipe's launch streamed a team's event: ${JSON.stringify(event)}`),
    );
    expect([sink.out, sink.err, sink.progressed]).toEqual([[], [], []]);
  });
});

describe("the kept results' phase (docs/plans/archive/coding-team.md R21, A21): on stderr, with or without --verbose", () => {
  it("prints a launch's kept_results line on stderr, never as progress", () => {
    const sink = collect();
    const printer = new LaunchPrinter(sink, new DeltaPrinter(sink.progress), { team: true, follow: false });
    printer.handle({
      type: 'phase',
      phase: 'kept_results',
      detail: 'no record under /h/coding-team-runs holds a result.bundle',
    });
    expect([sink.out, sink.err, sink.progressed]).toEqual([
      [],
      ['› kept_results: no record under /h/coding-team-runs holds a result.bundle\n'],
      [],
    ]);
  });
});

describe("the model ladder's phase (docs/plans/archive/model-ladder.md R7, A7): on stderr, with or without --verbose", () => {
  type Sink = ReturnType<typeof collect>;
  const LADDER = 'coding: mid-model (rung 2 of 3, 41 GiB of 83 GiB); skipped big-model (needs 340 GiB)';
  const ladder = { type: 'phase', phase: 'model_ladder', detail: LADDER } as const;
  const model = { type: 'phase', phase: 'model', detail: 'mid-model cached' } as const;
  const line = `› model_ladder: ${LADDER}\n`;

  it.each([
    [
      'a launch',
      (sink: Sink) => {
        const printer = new LaunchPrinter(sink, new DeltaPrinter(sink.progress), { team: false, follow: false });
        return [printer.handle(ladder), printer.handle(model)];
      },
    ],
    [
      "a message's own launch",
      (sink: Sink) => {
        const tracker = new ConversationTracker(sink, { sameBuild: true, deltas: null });
        return [tracker.handle(ladder), tracker.handle(model)];
      },
    ],
    ["a space's launch", (sink: Sink) => [spaceEvent(sink, ladder), spaceEvent(sink, model)]],
  ])('%s prints the ladder line on stderr and every other phase as progress', (_name, handle) => {
    const sink = collect();
    expect(handle(sink)).toEqual([undefined, undefined]);
    expect([sink.out, sink.err, sink.progressed]).toEqual([[], [line], ['› model: mid-model cached\n']]);
  });
});
