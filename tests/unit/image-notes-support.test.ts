// How the Image Generation team's suites check its notes (tests/agents/image-notes-support.ts; docs/plans/
// image-team-decides.md R2; A14, A15): the notes a suite's sent builds imply, read from the transcripts ./asha printed,
// each on the channel its message named; every message kept, a refused build's too; the server's list read with the
// daemon's credential, any other answer an error; and two lists equal only when they hold the same notes as often.

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { lookAsk } from '../../images/image-generation-director/src/protocol.js';
import { keepingSent, noteList, notesLeft, teamNotes, texts } from '../agents/image-notes-support.js';
import type { AgentSuite } from '../agents/support.js';

/** One internal message as ./asha --verbose prints it: its first line, then each other indented by four spaces. */
const internal = (from: string, to: string, text: string): string =>
  `› internal ${from} → ${to}: ${text.split('\n').join('\n    ')}`;
const ANALYSIS = {
  case: 'edit-build',
  image: '/channel/b1.png',
  change: 'the UFO at the far left, the sky darker',
  items: ['the UFO at the far left', 'the sky darker'],
} as const;
const LOOK = lookAsk(2, 'move it', 'edit=rung-x s=9 quality=default', ANALYSIS, '/channel/b1.png');
/** The critic's answer: the UFO in the centre, the sky darker. */
const MISSED =
  'SEEN: a UFO.\nBOX 1: [400, 100, 600, 200]\nBOX 2: none\nITEM 1: not met\nITEM 2: met\nREVISE: move the UFO';
const STDERR = [internal('director-1', 'critic-1', LOOK), internal('critic-1', 'director-1', MISSED)].join('\n');
const run = { stdout: 'a reply', stderr: STDERR };

describe('the notes a suite’s builds imply', () => {
  it('reads each build’s looks from its own transcript, on its own channel', () => {
    const sent = { channel: 'notes-a', run };
    expect(texts(sent, 'director-1', 'critic-1')).toEqual([LOOK]);
    expect(
      noteList(notesLeft([sent, { channel: 'notes-b', run }, { channel: 'c', run: { stdout: '', stderr: '' } }])),
    ).toEqual([
      'notes-a rung-other edit:rung-x outcome=met b2',
      'notes-a rung-placement edit:rung-x outcome=missed b2',
      'notes-b rung-other edit:rung-x outcome=met b2',
      'notes-b rung-placement edit:rung-x outcome=missed b2',
    ]);
  });

  it('keeps every message sent, on the channel it named or the suite’s own, and gives the run back', async () => {
    const result = { ...run, args: [], code: 1, startedAt: '', ms: 1, events: [] };
    const send = vi.fn<AgentSuite['send']>().mockResolvedValue(result);
    const kept = keepingSent({ channel: 'main', home: '/h', send } as unknown as AgentSuite);
    const context = {} as Parameters<AgentSuite['send']>[0];
    expect(await kept.suite.send(context, ['message=a'], 5, { cwd: '/w' })).toBe(result);
    await kept.suite.send(context, ['channel=notes-b', 'message=b'], 6);
    expect(send.mock.calls).toEqual([
      [context, ['message=a'], 5, { cwd: '/w' }],
      [context, ['channel=notes-b', 'message=b'], 6, undefined],
    ]);
    expect(kept.sent).toEqual([
      { channel: 'main', run: result },
      { channel: 'notes-b', run: result },
    ]);
    expect([kept.suite.home, kept.suite.channel]).toEqual(['/h', 'main']);
  });

  it('a note twice, or of another text, is another list', () => {
    const [one, two] = notesLeft([{ channel: 'a', run }]);
    if (one === undefined || two === undefined) throw new Error('the look left two notes');
    expect(noteList([two, one])).toEqual(noteList([one, two]));
    expect(noteList([one, two, two])).not.toEqual(noteList([one, two]));
    expect(noteList([{ ...one, text: 'outcome=met' }, two])).not.toEqual(noteList([one, two]));
  });
});

describe('the server’s notes', () => {
  const daemon = { port: 4100, credential: 'made-up' };

  it('are read from GET /v1/notes for the team, with the daemon’s credential', async () => {
    const notes = [{ id: 'n' }];
    const get = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ notes, files: 1, bytes: 2 }));
    const { signal } = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(signal);
    onTestFinished(() => {
      timeout.mockRestore();
    });
    expect(await teamNotes(daemon, 'image_generation', get)).toEqual(notes);
    expect(get.mock.calls).toEqual([
      [
        'http://127.0.0.1:4100/v1/notes?team=image_generation',
        { headers: { authorization: 'Bearer made-up' }, signal },
      ],
    ]);
    expect(timeout.mock.calls).toEqual([[10_000]]);
  });

  it('any other answer is an error naming it, never the credential', async () => {
    const get = vi.fn<typeof fetch>().mockResolvedValue(new Response('no', { status: 401 }));
    await expect(teamNotes(daemon, 't', get)).rejects.toThrow(new Error('GET /v1/notes?team=t answered 401: no'));
  });
});
