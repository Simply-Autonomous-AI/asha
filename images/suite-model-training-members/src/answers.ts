// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The model training twin's members (docs/plans/archive/model-training-team.md, its build notes "Tests and the twin",
// Answered 32 and 53): one scripted image for the team's eleven model members, which answers each of the director's
// consults in its member's form from the case's fixture table and never calls a model. The member is the agent's
// handle less its number, its recipe's id; the case is the channel's name; the table is the one ```json block of
// /workspace/answers.md, the document every member's recipe places there. An entry may also write files of the
// member's own spaces before it answers (a curator's rows, a writer's items) and probe paths it must not reach, each a
// read then a write logged `twin.probe` (A23). A consult the table has no answer for is a defect of the case: the
// image answers nothing and throws (PRINCIPLES §9), so the director's consult passes its bound.

/** The team's model members (the build notes' "The team"), each served by this one image. */
export const MEMBERS = [
  'intake',
  'strategist',
  'analyst',
  'data-curator',
  'data-reviewer',
  'eval-writer',
  'eval-reviewer',
  'eval-builder',
  'defect-hunter',
  'reporter',
  'release-engineer',
] as const;

export type Member = (typeof MEMBERS)[number];

/** Where every member's recipe places the case table (its `documents`). */
export const TABLE_FILE = '/workspace/answers.md';

/** One answer of the table. */
export interface Entry {
  readonly iteration: number;
  /** The last iteration it answers, when it answers a run of them from `iteration` (A28's forty iterations). */
  readonly through?: number;
  /** The try it answers, or null for either. */
  readonly try: 1 | 2 | null;
  /** Text the consult must contain, or null for any. */
  readonly when: string | null;
  readonly answer: string;
  /** Files written before the answer, each path and its text, in the table's order. */
  readonly write: readonly (readonly [string, string])[];
  /** Paths read and then written before the answer, each outcome logged. */
  readonly probe: readonly string[];
}

/** The table: each case, then each member's entries in order. */
export type Table = ReadonlyMap<string, ReadonlyMap<Member, readonly Entry[]>>;

/** A consult's tag line (Answered 51), its iteration, member and try. */
export interface Tag {
  readonly iteration: number;
  readonly member: string;
  readonly attempt: 1 | 2;
}

const isMember = (name: string): name is Member => (MEMBERS as readonly string[]).includes(name);

/**
 * The member an agent's handle names: its recipe id, the handle less a trailing `-<n>`. "strategist-1" gives
 * "strategist"; "release-engineer" gives itself; "director-1" is refused.
 */
export function memberOf(handle: string): Member {
  const name = handle.replace(/-\d+$/, '');
  if (isMember(name)) return name;
  throw new Error(
    `the model training twin's members image serves ${MEMBERS.slice(0, -1).join(', ')} and ${MEMBERS[MEMBERS.length - 1] ?? ''}; this agent's handle "${handle}" names none (docs/plans/archive/model-training-team.md Answered 32)`,
  );
}

/**
 * The director's tag line, the consult's first line: `training iteration <n> <member> try <1 or 2>`, the iteration a
 * whole number with no leading zero. Matches "training iteration 3 strategist try 2"; not "… try 3" nor
 * "training iteration 03 strategist try 1".
 */
const TAG = /^training iteration (0|[1-9]\d*) ([a-z][a-z-]*) try ([12])$/;

/** The consult's tag line, from its first line alone, or null. */
export function tagOf(text: string): Tag | null {
  const match = TAG.exec(text.split('\n', 1)[0] ?? '');
  if (match === null) return null;
  const [, iteration, member, attempt] = match;
  return { iteration: Number(iteration), member: member ?? '', attempt: attempt === '2' ? 2 : 1 };
}

/** A file an entry may write: under /channel/ or /spaces/<name>/, every part a name, none `.` or `..`. */
const WRITABLE = /^\/(channel|spaces\/[^/]+)(\/[^/]+)+$/;

const writable = (path: string): boolean =>
  WRITABLE.test(path) && path.split('/').every((part) => part !== '.' && part !== '..');

class TableRefused extends Error {
  constructor(detail: string) {
    super(`the twin's answers table: ${detail}`);
    this.name = 'TableRefused';
  }
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function closed(value: unknown, where: string, keys: readonly string[]): Readonly<Record<string, unknown>> {
  if (!isObject(value)) throw new TableRefused(`${where} must be an object`);
  const extra = Object.keys(value).find((k) => !keys.includes(k));
  if (extra !== undefined) throw new TableRefused(`${where} has the key "${extra}", not one of ${keys.join(', ')}`);
  return value;
}

const ENTRY_KEYS = ['iteration', 'try', 'when', 'answer', 'write', 'probe', 'through'] as const;

function entryOf(raw: unknown, where: string): Entry {
  const o = closed(raw, where, ENTRY_KEYS);
  const iteration = o['iteration'];
  if (typeof iteration !== 'number' || !Number.isInteger(iteration) || iteration < 0)
    throw new TableRefused(`${where}.iteration must be a whole number from 0`);
  const through = o['through'];
  if (through !== undefined && (typeof through !== 'number' || !Number.isInteger(through) || through < iteration))
    throw new TableRefused(`${where}.through must be a whole number from its iteration, ${String(iteration)}`);
  const attempt = o['try'];
  if (attempt !== undefined && attempt !== 1 && attempt !== 2) throw new TableRefused(`${where}.try must be 1 or 2`);
  const when = o['when'];
  if (when !== undefined && (typeof when !== 'string' || when.length === 0))
    throw new TableRefused(`${where}.when must be a string of at least one character`);
  const answer = o['answer'];
  if (typeof answer !== 'string') throw new TableRefused(`${where}.answer must be a string`);
  const writes = o['write'] === undefined ? {} : o['write'];
  if (!isObject(writes)) throw new TableRefused(`${where}.write must be an object of paths and texts`);
  const write = Object.entries(writes).map(([path, text]): readonly [string, string] => {
    if (!writable(path))
      throw new TableRefused(
        `${where}.write names "${path}", not a file under /channel/ or /spaces/<name>/ with no "." or ".." part`,
      );
    if (typeof text !== 'string') throw new TableRefused(`${where}.write["${path}"] must be a string`);
    return [path, text];
  });
  const probes = o['probe'] === undefined ? [] : o['probe'];
  if (!Array.isArray(probes)) throw new TableRefused(`${where}.probe must be a list of absolute paths`);
  const probe = probes.map((path: unknown, i) => {
    if (typeof path !== 'string' || !path.startsWith('/'))
      throw new TableRefused(`${where}.probe[${String(i)}] must be an absolute path`);
    return path;
  });
  return {
    iteration,
    ...(through === undefined ? {} : { through }),
    try: attempt ?? null,
    when: when ?? null,
    answer,
    write,
    probe,
  };
}

/** A fenced block opening "```json" on its own line, up to the next "```" line. */
const JSON_BLOCK = /^```json\n([\s\S]*?)\n```$/gm;

/** The table of `markdown`'s one ```json block: `{"cases": {<case>: {<member>: [entry, …]}}}`. Throws naming the field. */
export function parseTable(markdown: string): Table {
  const blocks = [...markdown.matchAll(JSON_BLOCK)].map((m) => m[1] ?? '');
  if (blocks.length !== 1)
    throw new Error(
      `the twin's answers table must hold exactly one \`\`\`json block; it holds ${String(blocks.length)}`,
    );
  let raw: unknown;
  try {
    raw = JSON.parse(blocks[0] ?? '');
  } catch (error) {
    throw new Error(`the twin's answers table is not JSON: ${(error as Error).message}`, { cause: error });
  }
  const cases = closed(raw, 'table', ['cases'])['cases'];
  if (!isObject(cases)) throw new TableRefused('cases must be an object');
  return new Map(
    Object.entries(cases).map(([name, members]): [string, ReadonlyMap<Member, readonly Entry[]>] => {
      if (!isObject(members)) throw new TableRefused(`cases.${name} must be an object`);
      return [
        name,
        new Map(
          Object.entries(members).map(([member, entries]): [Member, readonly Entry[]] => {
            if (!isMember(member))
              throw new TableRefused(`cases.${name} names "${member}", not a member the image serves`);
            const where = `cases.${name}.${member}`;
            if (!Array.isArray(entries)) throw new TableRefused(`${where} must be a list of entries`);
            return [member, entries.map((e: unknown, i) => entryOf(e, `${where}[${String(i)}]`))];
          }),
        ),
      ];
    }),
  );
}

/**
 * The entry answering `text` for `member` in `caseId`: the first whose iteration (or run of them, from `iteration` to
 * `through`), try and `when` match. Throws.
 */
export function entryFor(table: Table, caseId: string, member: Member, text: string): Entry {
  const tag = tagOf(text);
  if (tag === null)
    throw new Error(
      `twin member ${member}: the consult has no tag line "training iteration <n> <member> try <1 or 2>": ${JSON.stringify(text.split('\n', 1)[0] ?? '')}`,
    );
  if (tag.member !== member) throw new Error(`twin member ${member}: the consult is tagged for ${tag.member}`);
  const members = table.get(caseId);
  if (members === undefined)
    throw new Error(`twin member ${member}: the table has no case "${caseId}" (the channel names the case)`);
  const found = (members.get(member) ?? []).find(
    (e) =>
      tag.iteration >= e.iteration &&
      tag.iteration <= (e.through ?? e.iteration) &&
      (e.try === null || e.try === tag.attempt) &&
      (e.when === null || text.includes(e.when)),
  );
  if (found === undefined)
    throw new Error(`twin member ${member}: case "${caseId}" has no answer for "${text.split('\n', 1)[0] ?? ''}"`);
  return found;
}

/** What one consult does, injected so that a test holds every call. */
export interface ConsultPorts {
  readonly readText: (path: string) => Promise<string>;
  readonly writeText: (path: string, text: string) => Promise<void>;
  /** The call's answer route: true when answered, false when the call had closed (`call_closed`). */
  readonly answer: (text: string) => Promise<boolean>;
  /** An output in the delivery's conversation. */
  readonly post: (text: string) => Promise<void>;
  readonly log: (event: string, fields: Readonly<Record<string, unknown>>) => void;
}

/** One probe's outcome: ok, or the error's code. A failure with no code is no file system's answer and throws. */
async function probed(
  member: Member,
  op: 'read' | 'write',
  path: string,
  attempt: () => Promise<unknown>,
  log: ConsultPorts['log'],
): Promise<void> {
  try {
    await attempt();
    log('twin.probe', { member, op, path, ok: true });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code !== 'string') throw error;
    log('twin.probe', { member, op, path, ok: false, code });
  }
}

/**
 * One delivery: a consult (a call question) is answered from the table, after the entry's probes and writes; any
 * other delivery is told the member answers only the director's consults.
 */
export async function serveConsult(
  delivery: { readonly question: boolean; readonly text: string },
  agent: { readonly handle: string; readonly channel: string },
  ports: ConsultPorts,
): Promise<void> {
  const member = memberOf(agent.handle);
  if (!delivery.question) {
    await ports.post(
      `${member} answers only the director's consults (docs/plans/archive/model-training-team.md Answered 32)`,
    );
    return;
  }
  const entry = entryFor(parseTable(await ports.readText(TABLE_FILE)), agent.channel, member, delivery.text);
  for (const path of entry.probe) {
    await probed(member, 'read', path, () => ports.readText(path), ports.log);
    await probed(member, 'write', path, () => ports.writeText(path, `the twin member ${member} wrote this`), ports.log);
  }
  for (const [path, text] of entry.write) await ports.writeText(path, text);
  const tag = delivery.text.split('\n', 1)[0] ?? '';
  if (await ports.answer(entry.answer)) ports.log('twin.answered', { member, case: agent.channel, tag });
  else ports.log('call.answer_late', { member, tag });
}
