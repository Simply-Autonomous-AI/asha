// The person's time zone on the real daemon with Chat's real agent process (docs/plans/chat-vera.md R3, R4, A3, A4): a send
// with `timeZone: "America/Chicago"` reaches the model as a note in that zone's local time, said as the person's, with the
// zone's name nowhere: not in the request, not in the transcript; it is in no row of the person's store, no file under the daemon's home or the agent's folders
// (its logs, its record of unsaved deliveries), no line the daemon logged and no request the agent relayed back. A zone the
// daemon cannot use (`Mars/Olympus`, a 65-character name, a number) is dropped with one `conversation.time_zone_dropped`, the
// send answered and the note then the server's. The model and the search are scripted (tests/helpers/chat-world.ts).

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { sentNote } from '../../images/chat/src/answer.js';
import { present } from '../../src/shared/assert-present.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { isRecord } from '../helpers/apps-world.js';
import { AGENT_ZONE, ChatWorld, type ModelRequest } from '../helpers/chat-world.js';

const ZONE = 'America/Chicago';
const MINUTE_MS = 60_000;
/** How many minutes before the request the message may have been sent: a start that holds it, a slow page. */
const WINDOW_MINUTES = 15;
const LONGEST = 64;

let agents: BuiltAgents | undefined;
let world: ChatWorld | undefined;

beforeAll(async () => {
  agents = await buildAgents(['chat']);
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  const closing = world;
  world = undefined;
  await closing?.close();
}, 60_000);

/** Whether a frame of a conversation is the agent's reply. */
const isReply = (frame: unknown): boolean =>
  isRecord(frame) &&
  frame['type'] === 'message' &&
  isRecord(frame['message']) &&
  frame['message']['kind'] === 'output' &&
  String(frame['message']['from']).startsWith('chat-');

/** A world with Chat up, one message sent with `timeZone` (as given) and its reply waited for: the model's one request. */
async function askedWith(timeZone: unknown): Promise<{ readonly w: ChatWorld; readonly request: ModelRequest }> {
  world = await ChatWorld.make(present(agents, 'the built agents'));
  const w = world;
  await w.start();
  const key = await w.keyOf();
  await w.run(key);
  w.model.plan = () => ({ content: 'Noted.' });
  const sent = await w.say(key, { message: 'weather today?', key: 'k1', thread: 'c1', timeZone });
  await sent.frame('the reply', isReply);
  await sent.close();
  expect(w.model.requests).toHaveLength(1);
  return { w, request: present(w.model.requests[0], 'the model request') };
}

/** The person's newest turn of the request. */
function newestTurn(request: ModelRequest): string {
  return present(request.messages.findLast((turn) => turn.role === 'user')?.content ?? undefined, 'a user turn');
}

/** Whether `turn` ends with the note `sentNote` writes for a minute of the window before now, with the person's zone `zone`. */
function endsWithNote(turn: string, zone: string | undefined): boolean {
  const minute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
  for (let back = 0; back <= WINDOW_MINUTES; back += 1)
    if (turn.endsWith(`\n\n${sentNote(new Date(minute - back * MINUTE_MS), AGENT_ZONE, zone)}`)) return true;
  return false;
}

const dropped = (w: ChatWorld): unknown[] =>
  w.logger.entries.filter((entry) => entry.event === 'conversation.time_zone_dropped').map((entry) => entry.fields);

describe('the person’s zone, from the page to the model', () => {
  it('reaches the model as the note in the person’s local time, with the zone’s name nowhere: no request, row, file, transcript or log', async () => {
    const { w, request } = await askedWith(ZONE);
    expect(endsWithNote(newestTurn(request), ZONE), newestTurn(request).slice(-420)).toBe(true);
    expect(newestTurn(request)).toContain(" in the person's time zone; the server's clock is not used. ");
    await w.settled();
    expect(dropped(w)).toEqual([]);
    // The name is in no model request, no relayed request, no file under the daemon's home or the agent's folders (the
    // person's store, the agent's logs, the daemon's logs and transcripts, the pending records) and no line logged.
    for (const name of [ZONE, 'Chicago']) {
      expect(JSON.stringify(request), name).not.toContain(name);
      expect(JSON.stringify(w.model.requests), name).not.toContain(name);
      expect(await w.everywhere(name), name).toEqual([]);
      expect(JSON.stringify(w.logger.entries), name).not.toContain(name);
      expect(
        w.relay.seen.filter((each) => each.body.includes(name)).map((each) => each.path),
        name,
      ).toEqual([]);
      expect(JSON.stringify(await w.agentLog()), name).not.toContain(name);
    }
  });

  it.each([
    ['Mars/Olympus', 'unknown'],
    [`A/${'b'.repeat(LONGEST - 1)}`, 'too-long'],
    [7, 'not-a-string'],
  ])('drops %j: one time_zone_dropped (%s), the send answered, and the note the server’s', async (value, reason) => {
    const { w, request } = await askedWith(value);
    expect(endsWithNote(newestTurn(request), undefined), newestTurn(request).slice(-420)).toBe(true);
    expect(newestTurn(request)).toContain("by this server's clock; the person's own time zone is not known.");
    expect(dropped(w)).toEqual([{ channel: w.channel, reason }]);
    // Nothing of the value in any line the daemon logged (a string; the number has no text of its own to look for).
    if (typeof value === 'string') expect(JSON.stringify(w.logger.entries)).not.toContain(value);
  });
});
