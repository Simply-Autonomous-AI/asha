// The Image Generation team's notes as its suites check them (docs/plans/archive/image-team-decides.md R2; A14, A15): what every
// build a suite sent implies, read from the builds' own transcripts, against what the server holds.

import { byCodeUnit } from '../../src/shared/order.js';
import { Routes, type NotesListResponse, type TeamNote } from '../../src/shared/protocol.js';
import type { ReadNote } from '../../images/image-generation-director/src/team-notes.js';
import { lookNotes } from './image-generation-support.js';
import { parseTranscript, type AgentSuite, type Run } from './support.js';

/** The bound on one read of the notes: a read of one small file through the daemon. */
const READ_MS = 10_000;

/** One message a suite sent, and the channel it went to. */
export interface Sent {
  readonly channel: string;
  readonly run: Pick<Run, 'stdout' | 'stderr'>;
}

/** The suite with every message it sends kept, a failed scenario's too: a build that fails a check has still written
 * its notes. */
export function keepingSent(suite: AgentSuite): { readonly suite: AgentSuite; readonly sent: readonly Sent[] } {
  const sent: Sent[] = [];
  const send: AgentSuite['send'] = async (context, args, timeoutMs, options) => {
    const run = await suite.send(context, args, timeoutMs, options);
    const named = args.find((a) => a.startsWith('channel='))?.slice('channel='.length);
    sent.push({ channel: named ?? suite.channel, run });
    return run;
  };
  return { suite: { ...suite, send }, sent };
}

/** The director's and a member's messages to each other in one run, by direction. */
export const texts = (sent: Sent, from: string, to: string): string[] =>
  parseTranscript(sent.run.stderr, sent.channel).flatMap((e) =>
    e.type === 'internal' && e.from === from && e.to === to ? [e.text] : [],
  );

/** The notes the builds' looks leave by R2, in the order they were made. */
export const notesLeft = (sent: readonly Sent[]): ReadNote[] =>
  sent.flatMap((s) =>
    lookNotes(s.channel, texts(s, 'director-1', 'critic-1'), texts(s, 'critic-1', 'director-1')).flat(),
  );

/** The team's notes on the server, newest first (`GET /v1/notes`). */
export async function teamNotes(
  daemon: { readonly port: number; readonly credential: string },
  team: string,
  get: typeof fetch = fetch,
): Promise<readonly TeamNote[]> {
  const path = `${Routes.notes}?team=${encodeURIComponent(team)}`;
  const response = await get(`http://127.0.0.1:${String(daemon.port)}${path}`, {
    headers: { authorization: `Bearer ${daemon.credential}` },
    signal: AbortSignal.timeout(READ_MS),
  });
  const text = await response.text();
  if (response.status !== 200) throw new Error(`GET ${path} answered ${String(response.status)}: ${text}`);
  return (JSON.parse(text) as NotesListResponse).notes;
}

/** A note as one line, for two lists to be compared whole whatever the clock put first. */
const noteLine = (n: ReadNote): string => `${n.origin.channel} ${n.kind} ${n.key} ${n.text} ${n.evidence.join(',')}`;

/** Notes as their lines, sorted: equal lists hold the same notes as often. */
export const noteList = (notes: readonly ReadNote[]): string[] => notes.map(noteLine).sort(byCodeUnit);
