// An agent erases one thread of one user from its channel's transcripts (docs/plans/chat.md, step 11; design 5.13; R14,
// R53, R55): `AgentSupervisor.eraseThread(token, user, thread)` is allowed only while the agent holds a delivery in a
// conversation of that user or an API call for that user, on the agent's own channel; any other is refused 403 with
// nothing read. The archive is told the channel, the user, the thread and the conversations of that thread the channel
// holds (the writer stops writing lines of them); what is logged is the channel and the counts, never the thread or the user.
// The real supervisor and channel over the persistence harness, a recording archive as the transcripts.

import { describe, expect, it } from 'vitest';

import { AgentRequestForbidden, AgentRequestInvalid } from '../../src/daemon/agents/index.js';
import {
  ThreadEraseFailed,
  type TranscriptArchive,
  type TranscriptChannel,
} from '../../src/daemon/transcripts/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { harness, until, type Harness } from '../helpers/persistence.js';

const THREAD = 'week-42';

interface Asked {
  readonly channel: string;
  readonly user: string;
  readonly thread: string;
  readonly open: readonly string[] | undefined;
}

/** An archive that keeps what it is asked and answers `erased`, or fails as `failure` says. */
function recordingArchive(erased = { lines: 7, bytes: 900 }, failure?: Error) {
  const asked: Asked[] = [];
  const archive: TranscriptArchive = {
    channels: (): readonly TranscriptChannel[] => [],
    remove: () => [],
    eraseUser: () => ({ lines: 0, bytes: 0 }),
    eraseThread: (channel, user, thread, open) => {
      asked.push({ channel, user, thread, open });
      return failure === undefined ? Promise.resolve(erased) : Promise.reject(failure);
    },
  };
  return { archive, asked };
}

/** The keeper online on main: its token. */
async function keeper(h: Harness): Promise<string> {
  await h.supervisor.launchNew('keeper', h.main, h.sink);
  return present(h.tokens.get(h.container()), 'the keeper token');
}

/** `user`'s input to the keeper, in `thread` when it has one: its conversation. */
function ask(h: Harness, user: string, thread?: string): string {
  const claimed = h.main.claimUser(user);
  return h.main.postToConversation({
    from: claimed.id,
    kind: 'input',
    text: `from ${user}`,
    ...(thread === undefined ? {} : { thread }),
  }).conversation;
}

/** The keeper's inbox, once it holds a delivery: a persisted member is given its first delivery on a later turn. */
async function given(h: Harness): Promise<Delivery[]> {
  await until(() => {
    expect(present(h.inbox.get(h.container()), 'the keeper inbox').length).toBeGreaterThan(0);
  });
  return present(h.inbox.get(h.container()), 'the keeper inbox');
}

/** What the keeper holds now, acknowledged away: it holds no delivery of anyone. */
async function acknowledgeAll(h: Harness): Promise<void> {
  for (const delivery of await given(h)) h.ack(h.container(), delivery);
}

/** What the daemon logged of an erase, as text: where a thread or a user would show if a record named one. */
const erasesLogged = (h: Harness): string => JSON.stringify(h.logger.entries.filter((e) => e.event.includes('erase')));

describe('who may erase a thread (R55)', () => {
  it('lets an agent holding a delivery of the user erase their thread, and says the counts', async () => {
    const { archive, asked } = recordingArchive({ lines: 7, bytes: 900 });
    const h = await harness({ transcripts: archive });
    const token = await keeper(h);
    const conversation = ask(h, 'ivy', THREAD);
    await expect(h.supervisor.eraseThread(token, 'ivy', THREAD)).resolves.toEqual({ lines: 7, bytes: 900 });
    expect(asked).toEqual([{ channel: 'main', user: 'ivy', thread: THREAD, open: [conversation] }]);
  });

  it('refuses a user whose delivery the agent does not hold: another user, and the user once the delivery is acknowledged', async () => {
    const { archive, asked } = recordingArchive();
    const h = await harness({ transcripts: archive });
    const token = await keeper(h);
    ask(h, 'ivy', THREAD);
    await expect(h.supervisor.eraseThread(token, 'ann', THREAD)).rejects.toBeInstanceOf(AgentRequestForbidden);
    await acknowledgeAll(h);
    await expect(h.supervisor.eraseThread(token, 'ivy', THREAD)).rejects.toBeInstanceOf(AgentRequestForbidden);
    // Nothing was read: the archive was never asked.
    expect(asked).toEqual([]);
  });

  it('lets an agent holding an API call of the user erase, with no delivery, and refuses one whose call is for another user', async () => {
    const { archive, asked } = recordingArchive();
    const users = new Map<string, readonly string[]>();
    const h = await harness({ transcripts: archive, apiUsers: (token) => users.get(token) ?? [] });
    const token = await keeper(h);
    await expect(h.supervisor.eraseThread(token, 'ann', THREAD)).rejects.toBeInstanceOf(AgentRequestForbidden);
    users.set(token, ['ann']);
    await expect(h.supervisor.eraseThread(token, 'ann', THREAD)).resolves.toEqual({ lines: 7, bytes: 900 });
    await expect(h.supervisor.eraseThread(token, 'ivy', THREAD)).rejects.toBeInstanceOf(AgentRequestForbidden);
    expect(asked).toEqual([{ channel: 'main', user: 'ann', thread: THREAD, open: [] }]);
  });

  it('is refused for a token that is no online agent', async () => {
    const { archive, asked } = recordingArchive();
    const h = await harness({ transcripts: archive });
    await expect(h.supervisor.eraseThread('no-such-token', 'ivy', THREAD)).rejects.toBeInstanceOf(AgentRequestInvalid);
    expect(asked).toEqual([]);
  });
});

describe('what the archive is told, and what is logged (R53, R55)', () => {
  it("names the user's conversations of that thread, ended or open, and no one else's, nor another thread's", async () => {
    const { archive, asked } = recordingArchive();
    const h = await harness({ transcripts: archive });
    const token = await keeper(h);
    const first = ask(h, 'ivy', THREAD);
    ask(h, 'ivy', 'week-43');
    ask(h, 'ivy');
    ask(h, 'ann', THREAD);
    const second = ask(h, 'ivy', THREAD);
    await h.supervisor.eraseThread(token, 'ivy', THREAD);
    expect(asked.map((a) => a.open)).toEqual([[first, second]]);
  });

  it('logs the channel and the counts, and neither the thread nor the user, whether it is allowed or refused', async () => {
    const { archive } = recordingArchive({ lines: 3, bytes: 42 });
    const h = await harness({ transcripts: archive });
    const token = await keeper(h);
    ask(h, 'ivy', THREAD);
    await h.supervisor.eraseThread(token, 'ivy', THREAD);
    await expect(h.supervisor.eraseThread(token, 'zed-user', THREAD)).rejects.toThrow(AgentRequestForbidden);
    const entries = h.logger.entries.filter((e) => e.event.startsWith('state.') && e.event.includes('erase'));
    expect(entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      [
        'info',
        'state.thread_erased',
        // The counts of the record of unsaved messages (the one input of ivy's) and of what the applications forgot (R61).
        { channel: 'main', lines: 3, bytes: 42, pending: 1, prompts: 0, resent: 0 },
      ],
      ['warn', 'state.erase_thread_refused', { channel: 'main' }],
    ]);
    for (const word of ['ivy', 'zed-user', THREAD]) expect(erasesLogged(h)).not.toContain(word);
  });

  it('tells the failure of a file as it is, logs no erase that did not happen, and the error names no user or thread', async () => {
    const failure = new ThreadEraseFailed([{ file: 'x/2026-12-15.jsonl', error: new Error('disk full') }], 3, {
      lines: 2,
      bytes: 20,
    });
    const { archive } = recordingArchive(undefined, failure);
    const h = await harness({ transcripts: archive });
    const token = await keeper(h);
    ask(h, 'ivy', THREAD);
    await expect(h.supervisor.eraseThread(token, 'ivy', THREAD)).rejects.toBe(failure);
    expect(h.logger.events()).not.toContain('state.thread_erased');
    expect(failure.message).toBe('the erase failed in 1 of 3 files; 2 lines were erased from the others');
  });
});
