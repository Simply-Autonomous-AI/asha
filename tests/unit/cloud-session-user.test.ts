// Chat part 2 (docs/plans/chat.md): `userOfSession`, the one place that says which daemon user a website
// session is. For an application with an API the owner is this Mac's account and a shared person is the id made from
// their account (`sharedUserOf`); for any other channel the owner is the stored website user, and a shared person is
// undefined while no id is stored, as the relay has always had it. A guard reads the cloud folder's code: the places
// that make a session's user are counted, and a second one anywhere fails (a ratchet: the relay's own `userOf` is
// the one old place left, until the step that moves it here lowers its count to nothing).

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { sharedUserOf } from '../../src/daemon/cloud/channel-content.js';
import { userOfSession } from '../../src/daemon/cloud/session-user.js';
import { byCodeUnit } from '../../src/shared/order.js';

/** An account's `cal` is 40 lowercase hex digits; `calOf` makes one of a two-digit pair repeated. */
const CAL_LENGTH = 40;
const PAIR = 2;
const calOf = (pair: string): string => pair.repeat(CAL_LENGTH / PAIR);
const OWNER_CAL = calOf('aa');
const OPERATOR_CAL = calOf('b1');
/**
 * The relay reads the stored user twice and makes no user itself (T9: its `userOf` and the list of who left call
 * `userOfSession`): one read is passed to that rule, the other decides `channels.say`.
 */
const RELAY_READS = 2;
const LOGIN_USER = 'mac-user';
const STORED_USER = 'website-user';
/** The characters of a shared person's id after its `c`: the first 31 of their account's `cal`. */
const SHARED_ID_LENGTH = 32;

/**
 * A shared person's user: `c` and 31 lowercase hex digits. Matches `c` and 31 `b`s; rejects 30 of them and a capital C.
 * https://regex101.com/?regex=%5Ec%5B0-9a-f%5D%7B31%7D%24&testString=cbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
 */
const SHARED_ID = /^c[0-9a-f]{31}$/;

const owner = { role: 'owner', cal: OWNER_CAL } as const;
const operator = { role: 'operator', cal: OPERATOR_CAL } as const;

describe('userOfSession', () => {
  it('is this Mac’s account for the owner on an application with an API, whatever user is stored', () => {
    expect(userOfSession(owner, { loginUser: LOGIN_USER, stored: STORED_USER, api: true })).toBe(LOGIN_USER);
    expect(userOfSession(owner, { loginUser: LOGIN_USER, stored: undefined, api: true })).toBe(LOGIN_USER);
  });

  it('is sharedUserOf the account for an operator on an application with an API, whatever user is stored', () => {
    const expected = sharedUserOf(OPERATOR_CAL);
    expect(userOfSession(operator, { loginUser: LOGIN_USER, stored: STORED_USER, api: true })).toBe(expected);
    expect(userOfSession(operator, { loginUser: LOGIN_USER, stored: undefined, api: true })).toBe(expected);
    expect(expected).toMatch(SHARED_ID);
    expect(expected).toHaveLength(SHARED_ID_LENGTH);
  });

  it('is the stored website user for the owner on any other channel, and undefined while none is stored', () => {
    expect(userOfSession(owner, { loginUser: LOGIN_USER, stored: STORED_USER, api: false })).toBe(STORED_USER);
    expect(userOfSession(owner, { loginUser: LOGIN_USER, stored: undefined, api: false })).toBeUndefined();
  });

  it('is sharedUserOf the account for an operator on any other channel, and undefined while no id is stored', () => {
    expect(userOfSession(operator, { loginUser: LOGIN_USER, stored: STORED_USER, api: false })).toBe(
      sharedUserOf(OPERATOR_CAL),
    );
    expect(userOfSession(operator, { loginUser: LOGIN_USER, stored: undefined, api: false })).toBeUndefined();
  });

  it('gives two people two users and never the owner’s to a shared person, with or without an API', () => {
    const other = { role: 'operator', cal: calOf('c2') } as const;
    [true, false].forEach((api) => {
      const rules = { loginUser: LOGIN_USER, stored: STORED_USER, api };
      const users = [userOfSession(owner, rules), userOfSession(operator, rules), userOfSession(other, rules)];
      expect(new Set(users).size).toBe(users.length);
    });
  });

  it('refuses a cal that is not 40 lowercase hex for an operator whose user it makes, naming no secret', () => {
    const bad = { role: 'operator', cal: 'not-a-cal' } as const;
    expect(() => userOfSession(bad, { loginUser: LOGIN_USER, stored: STORED_USER, api: false })).toThrow('cal');
    expect(() => userOfSession(bad, { loginUser: LOGIN_USER, stored: undefined, api: true })).toThrow('cal');
    expect(userOfSession(bad, { loginUser: LOGIN_USER, stored: undefined, api: false })).toBeUndefined();
  });
});

/** The cloud folder's code, as the guard below reads it: each file's text by its name within the folder. */
function cloudSources(): Record<string, string> {
  const folder = join(import.meta.dirname, '..', '..', 'src', 'daemon', 'cloud');
  return Object.fromEntries(
    readdirSync(folder, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => [name, readFileSync(join(folder, name), 'utf8')]),
  );
}

/**
 * A block comment, from its opening to the first closing after it. Matches a doc comment on one line or on many;
 * rejects a line comment.
 * https://regex101.com/?regex=%5C%2F%5C*%5B%5Cs%5CS%5D*%3F%5C*%5C%2F&testString=%2F**%20a%20note%20*%2F
 */
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g;
/**
 * A line comment that starts a line or follows a space, so the `//` of a web address is not one. Matches
 * `x // note` and `// note`; rejects `https://example.org`.
 * https://regex101.com/?regex=%28%5E%7C%5Cs%29%5C%2F%5C%2F.*%24&testString=x%20%2F%2F%20note
 */
const LINE_COMMENT = /(^|\s)\/\/.*$/gm;
/**
 * Any mention of the function that makes a shared person's user, in whatever form: a call, an import under its own name
 * or another (`import { sharedUserOf as make }`), a re-export, a namespace's member (`content.sharedUserOf`) or a
 * reference that is not called. Matches `sharedUserOf(cal)` and `{ sharedUserOf as make }`; rejects `sharedUserOfAll`.
 * https://regex101.com/?regex=%5CbsharedUserOf%5Cb&testString=import%20%7B%20sharedUserOf%20as%20make%20%7D
 */
const MENTION = /\bsharedUserOf\b/g;
/**
 * A read of the stored user with a dot. Matches `settings.user` and `settings?.user`; rejects `settings.userName`.
 * https://regex101.com/?regex=%5Cbsettings%5C%3F%3F%5C.user%5Cb&testString=this.settings%3F.user
 */
const READ_DOT = /\bsettings\??\.user\b/g;
/**
 * A read of the stored user with a bracket. Matches `settings['user']`, `settings?.["user"]`; rejects `settings['users']`.
 * https://regex101.com/?regex=%5Cbsettings%5C%3F%3F%5C.%3F%5C%5B%5Cs*%5B%27%22%60%5Duser%5B%27%22%60%5D%5Cs*%5C%5D&testString=settings%5B%27user%27%5D
 */
const READ_BRACKET = /\bsettings\??\.?\[\s*['"`]user['"`]\s*\]/g;
/**
 * A read of the stored user by destructuring it out of the settings. Matches `const { user } = this.settings`, `const {
 * user: u, ...rest } = settings`; rejects `const { users } = settings`.
 * https://regex101.com/?regex=%5C%7B%5B%5E%7B%7D%5D*%5Cbuser%5Cb%5B%5E%7B%7D%5D*%5C%7D%5Cs*%3D%5Cs*%5B(%5Cw.%3F!%5D*%5Cbsettings%5Cb&testString=const%20%7B%20user%20%7D%20%3D%20this.settings
 */
const READ_DESTRUCTURE = /\{[^{}]*\buser\b[^{}]*\}\s*=\s*[(\w.?!]*\bsettings\b/g;
/**
 * A read of the stored user by destructuring the settings out of something that holds them. Matches `{ settings: {
 * user } }`; rejects `{ settings: { users } }`.
 * https://regex101.com/?regex=%5Cbsettings%5Cs*%3A%5Cs*%5C%7B%5B%5E%7B%7D%5D*%5Cbuser%5Cb&testString=%7B%20settings%3A%20%7B%20user%20%7D%20%7D
 */
const READ_NESTED = /\bsettings\s*:\s*\{[^{}]*\buser\b/g;
/** Every way the stored user is read that the guard knows. It is a ratchet over what is written, not a proof: a read through an alias of the settings is not seen. */
const READS = [READ_DOT, READ_BRACKET, READ_DESTRUCTURE, READ_NESTED];

/** Code with its comments taken out: block comments, and line comments that start a line or follow a space. */
function withoutComments(text: string): string {
  return text.replace(BLOCK_COMMENT, '').replace(LINE_COMMENT, '$1');
}

/** How often each file makes a user: mentions of `sharedUserOf` (its definition and each import count) and reads of the stored user. */
function userMakers(sources: Record<string, string>): Record<string, { calls: number; reads: number }> {
  return Object.fromEntries(
    Object.entries(sources)
      .map(([name, text]) => {
        const code = withoutComments(text);
        return [
          name,
          {
            calls: [...code.matchAll(MENTION)].length,
            reads: READS.reduce((total, read) => total + [...code.matchAll(read)].length, 0),
          },
        ] as const;
      })
      .filter(([, counts]) => counts.calls + counts.reads > 0),
  );
}

/**
 * Where a user is made, as the code stands, in mentions of `sharedUserOf` (`calls`; an import counts as one) and reads
 * of the stored user: the definition (`channel-content.ts`), the one call that is the rule (`session-user.ts`: its
 * import and its call), the host list's people (`relay.ts`, who are not a session: import and call) and, until the
 * relay's own `userOf` is moved to `userOfSession`, its import, call and three reads of the stored user
 * (`channel-relay.ts`).
 */
const WHERE = {
  'channel-content.ts': { calls: 1, reads: 0 },
  'session-user.ts': { calls: 2, reads: 0 },
  'relay.ts': { calls: 2, reads: 0 },
  'channel-relay.ts': { calls: 0, reads: RELAY_READS },
};

/** The files whose count of user-making differs from {@link WHERE}, as a reader would say it. */
function stray(sources: Record<string, string>): string[] {
  const found = userMakers(sources);
  return [...new Set([...Object.keys(found), ...Object.keys(WHERE)])].toSorted(byCodeUnit).flatMap((name) => {
    const had = found[name] ?? { calls: 0, reads: 0 };
    const allowed = Object.entries(WHERE).find(([each]) => each === name)?.[1] ?? { calls: 0, reads: 0 };
    return had.calls === allowed.calls && had.reads === allowed.reads
      ? []
      : [
          `${name}: ${String(had.calls)} mentions of sharedUserOf and ${String(had.reads)} reads of settings.user, not ${String(allowed.calls)} and ${String(allowed.reads)}`,
        ];
  });
}

describe('the one place a session’s user is made', () => {
  it('is the one rule, with no other place in the cloud folder that makes a user', () => {
    expect(stray(cloudSources())).toEqual([]);
  });

  it('fails when a second place makes one: in a file of its own, or beside the allowed ones', () => {
    const real = cloudSources();
    expect(stray({ ...real, 'new-feature.ts': 'const user = sharedUserOf(cal);' })).toEqual([
      'new-feature.ts: 1 mentions of sharedUserOf and 0 reads of settings.user, not 0 and 0',
    ]);
    expect(stray({ ...real, 'new-feature.ts': 'const user = this.settings?.user;' })).toEqual([
      'new-feature.ts: 0 mentions of sharedUserOf and 1 reads of settings.user, not 0 and 0',
    ]);
    expect(
      stray({ ...real, 'session-user.ts': `${real['session-user.ts'] ?? ''}\nconst again = sharedUserOf(cal);` }),
    ).toEqual(['session-user.ts: 3 mentions of sharedUserOf and 0 reads of settings.user, not 2 and 0']);
    expect(
      stray({ ...real, 'channel-relay.ts': `${real['channel-relay.ts'] ?? ''}\nconst u = settings.user;` }),
    ).toEqual(['channel-relay.ts: 0 mentions of sharedUserOf and 3 reads of settings.user, not 0 and 2']);
  });

  it.each([
    ['a user destructured out of the settings', 'const { user } = this.settings;', 0, 1],
    ['a user destructured and renamed, among others', 'const { id, user: owner, ...rest } = this.deps.settings;', 0, 1],
    ['a user read with a bracket', "const owner = settings['user'];", 0, 1],
    ['a user read with an optional bracket and double quotes', 'const owner = this.settings?.["user"];', 0, 1],
    ['a user destructured out of an object that holds the settings', 'const { settings: { user } } = this;', 0, 1],
    [
      'the function imported under another name',
      "import { sharedUserOf as makeUser } from './channel-content.js';",
      1,
      0,
    ],
    ['the function reached through a namespace', 'const owner = content.sharedUserOf(cal);', 1, 0],
    ['the function passed on, not called', 'const make = sharedUserOf;', 1, 0],
    ['the function re-exported', "export { sharedUserOf } from './channel-content.js';", 1, 0],
  ])('fails when %s is planted, in a file of its own and beside an allowed place', (_what, line, mentions, reads) => {
    const real = cloudSources();
    expect(stray({ ...real, 'new-feature.ts': line })).toEqual([
      `new-feature.ts: ${String(mentions)} mentions of sharedUserOf and ${String(reads)} reads of settings.user, not 0 and 0`,
    ]);
    expect(stray({ ...real, 'relay.ts': `${real['relay.ts'] ?? ''}\n${line}` })).toEqual([
      `relay.ts: ${String(2 + mentions)} mentions of sharedUserOf and ${String(reads)} reads of settings.user, not 2 and 0`,
    ]);
    expect(stray({ ...real, 'channel-relay.ts': `${real['channel-relay.ts'] ?? ''}\n${line}` })).toEqual([
      `channel-relay.ts: ${String(mentions)} mentions of sharedUserOf and ${String(RELAY_READS + reads)} reads of settings.user, not 0 and ${String(RELAY_READS)}`,
    ]);
  });

  it('fails when an allowed place disappears without its count being lowered', () => {
    const rest = Object.fromEntries(Object.entries(cloudSources()).filter(([name]) => name !== 'channel-relay.ts'));
    expect(stray(rest)).toEqual([
      'channel-relay.ts: 0 mentions of sharedUserOf and 0 reads of settings.user, not 0 and 2',
    ]);
  });

  it('does not count a comment, a doc comment, or a name that only starts like the function or the field', () => {
    const real = cloudSources();
    const mentions = [
      '// sharedUserOf(cal) is how a user is made, and settings.user is the stored one',
      '/** The user: `sharedUserOf(cal)` or `settings.user`. */',
      'const url = "https://example.org"; // sharedUserOf(x)',
      'const all = sharedUserOfAll(cals);',
      "const { users } = this.settings; const names = settings['users'];",
      'const { settings: { userName } } = this;',
    ].join('\n');
    expect(stray({ ...real, 'new-feature.ts': mentions })).toEqual([]);
  });
});
