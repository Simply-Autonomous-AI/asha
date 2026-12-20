// The model training twin's members image (docs/plans/archive/model-training-team.md, its build notes "Tests and the twin",
// Answered 32 and 53): images/suite-model-training-members answers each of the director's consults in its member's form
// from the case's fixture table, the member its handle's recipe and the case its channel, and never calls a model. Its
// pure half, images/suite-model-training-members/src/answers.ts, over injected ports, every call compared whole and in
// order. The twin suite, which launches it, is tests/agents/model-training-fixture.test.ts, on the studio.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  entryFor,
  MEMBERS,
  memberOf,
  parseTable,
  serveConsult,
  tagOf,
  TABLE_FILE,
  type ConsultPorts,
  type Table,
} from '../../images/suite-model-training-members/src/answers.js';
import { pinnedBase } from '../helpers/base-images.js';

const IMAGE_DIR = join(import.meta.dirname, '..', '..', 'images', 'suite-model-training-members');

/** A fixture table's Markdown: prose, then one fenced json block. */
const tableMd = (value: unknown): string =>
  `# The twin's answers\n\nOne case's answers.\n\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\`\n`;

const THREE = {
  cases: {
    'three-iterations': {
      strategist: [
        { iteration: 1, answer: 'CHANGE recipe learningRate = 0.0002\nPREDICT tool-gate.score@select up\nfaster' },
        {
          iteration: 2,
          try: 2,
          answer: 'CHANGE recipe rank = 32\nPREDICT tool-gate.score@select up\nwider',
        },
        { iteration: 2, answer: 'not a form' },
      ],
      'data-curator': [
        {
          iteration: 3,
          when: 'add-rows:answer-after-result',
          answer: 'ROWS 2 rows.jsonl',
          write: { '/spaces/train/rows.jsonl': '{"a":1}\n{"a":2}\n' },
        },
        {
          iteration: 3,
          answer: 'ROWS 1 other.jsonl',
          probe: ['/roots/job/spec.json'],
        },
      ],
    },
  },
};

/** The ports a test holds: every call recorded in order. */
function fakePorts(answered: boolean = true): { ports: ConsultPorts; calls: unknown[] } {
  const calls: unknown[] = [];
  const ports: ConsultPorts = {
    readText: (path) => {
      calls.push(['readText', path]);
      if (path === TABLE_FILE) return Promise.resolve(tableMd(THREE));
      return Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' }));
    },
    writeText: (path, text) => {
      calls.push(['writeText', path, text]);
      if (path.startsWith('/roots/'))
        return Promise.reject(Object.assign(new Error(`EROFS: ${path}`), { code: 'EROFS' }));
      return Promise.resolve();
    },
    answer: (text) => {
      calls.push(['answer', text]);
      return Promise.resolve(answered);
    },
    post: (text) => {
      calls.push(['post', text]);
      return Promise.resolve();
    },
    log: (event, fields) => {
      calls.push(['log', event, fields]);
    },
  };
  return { ports, calls };
}

describe('the twin members image (Answered 32, 53)', () => {
  it('serves exactly the eleven model members of the team', () => {
    expect(MEMBERS).toEqual([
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
    ]);
  });

  it('takes its member from its handle less its number, and refuses a handle naming none', () => {
    expect(memberOf('strategist-1')).toBe('strategist');
    expect(memberOf('data-curator-12')).toBe('data-curator');
    expect(memberOf('release-engineer')).toBe('release-engineer');
    expect(() => memberOf('director-1')).toThrow(
      'the model training twin\'s members image serves intake, strategist, analyst, data-curator, data-reviewer, eval-writer, eval-reviewer, eval-builder, defect-hunter, reporter and release-engineer; this agent\'s handle "director-1" names none (docs/plans/archive/model-training-team.md Answered 32)',
    );
    expect(() => memberOf('-1')).toThrow('this agent\'s handle "-1" names none');
  });

  it("reads a consult's tag line from its first line alone", () => {
    expect(tagOf('training iteration 3 strategist try 2\nPre-register iteration 3.')).toEqual({
      iteration: 3,
      member: 'strategist',
      attempt: 2,
    });
    expect(tagOf('training iteration 0 eval-writer try 1')).toEqual({
      iteration: 0,
      member: 'eval-writer',
      attempt: 1,
    });
    expect(tagOf('training iteration 3 strategist try 3')).toBeNull();
    expect(tagOf('Pre-register.\ntraining iteration 3 strategist try 1')).toBeNull();
    expect(tagOf('training iteration 03 strategist try 1')).toBeNull();
  });

  it('parses a table: every case, member and entry, the defaults filled', () => {
    const table = parseTable(tableMd(THREE));
    expect([...table.keys()]).toEqual(['three-iterations']);
    const members = table.get('three-iterations');
    expect(members === undefined ? [] : [...members.entries()]).toEqual([
      [
        'strategist',
        [
          {
            iteration: 1,
            try: null,
            when: null,
            answer: 'CHANGE recipe learningRate = 0.0002\nPREDICT tool-gate.score@select up\nfaster',
            write: [],
            probe: [],
          },
          {
            iteration: 2,
            try: 2,
            when: null,
            answer: 'CHANGE recipe rank = 32\nPREDICT tool-gate.score@select up\nwider',
            write: [],
            probe: [],
          },
          { iteration: 2, try: null, when: null, answer: 'not a form', write: [], probe: [] },
        ],
      ],
      [
        'data-curator',
        [
          {
            iteration: 3,
            try: null,
            when: 'add-rows:answer-after-result',
            answer: 'ROWS 2 rows.jsonl',
            write: [['/spaces/train/rows.jsonl', '{"a":1}\n{"a":2}\n']],
            probe: [],
          },
          {
            iteration: 3,
            try: null,
            when: null,
            answer: 'ROWS 1 other.jsonl',
            write: [],
            probe: ['/roots/job/spec.json'],
          },
        ],
      ],
    ]);
  });

  it('refuses a table that is not one json block of the closed form, naming the field', () => {
    const refused = (value: unknown): string => {
      try {
        parseTable(tableMd(value));
      } catch (error) {
        return (error as Error).message;
      }
      return 'parsed';
    };
    const one = (entry: unknown): unknown => ({ cases: { c: { strategist: [entry] } } });
    expect(() => parseTable('# no block\n')).toThrow(
      "the twin's answers table must hold exactly one ```json block; it holds 0",
    );
    expect(() => parseTable(`${tableMd(THREE)}${tableMd(THREE)}`)).toThrow('it holds 2');
    expect(() => parseTable('```json\n{not json\n```\n')).toThrow("the twin's answers table is not JSON:");
    expect(refused({ cases: {}, extra: 1 })).toBe(
      'the twin\'s answers table: table has the key "extra", not one of cases',
    );
    expect(refused({ cases: [] })).toBe("the twin's answers table: cases must be an object");
    expect(refused({ cases: { c: { director: [] } } })).toBe(
      'the twin\'s answers table: cases.c names "director", not a member the image serves',
    );
    expect(refused({ cases: { c: { strategist: {} } } })).toBe(
      "the twin's answers table: cases.c.strategist must be a list of entries",
    );
    expect(refused(one({ answer: 'x' }))).toBe(
      "the twin's answers table: cases.c.strategist[0].iteration must be a whole number from 0",
    );
    expect(refused(one({ iteration: -1, answer: 'x' }))).toBe(
      "the twin's answers table: cases.c.strategist[0].iteration must be a whole number from 0",
    );
    expect(refused(one({ iteration: 1.5, answer: 'x' }))).toBe(
      "the twin's answers table: cases.c.strategist[0].iteration must be a whole number from 0",
    );
    expect(refused(one({ iteration: 1, try: 3, answer: 'x' }))).toBe(
      "the twin's answers table: cases.c.strategist[0].try must be 1 or 2",
    );
    expect(refused(one({ iteration: 1, when: '', answer: 'x' }))).toBe(
      "the twin's answers table: cases.c.strategist[0].when must be a string of at least one character",
    );
    expect(refused(one({ iteration: 1 }))).toBe(
      "the twin's answers table: cases.c.strategist[0].answer must be a string",
    );
    expect(refused(one({ iteration: 1, answer: 'x', said: 1 }))).toBe(
      'the twin\'s answers table: cases.c.strategist[0] has the key "said", not one of iteration, try, when, answer, write, probe, through',
    );
    expect(refused(one({ iteration: 1, answer: 'x', write: { '/workspace/a': 'x' } }))).toBe(
      'the twin\'s answers table: cases.c.strategist[0].write names "/workspace/a", not a file under /channel/ or /spaces/<name>/ with no "." or ".." part',
    );
    expect(refused(one({ iteration: 1, answer: 'x', write: { '/spaces/train/../x': 'x' } }))).toBe(
      'the twin\'s answers table: cases.c.strategist[0].write names "/spaces/train/../x", not a file under /channel/ or /spaces/<name>/ with no "." or ".." part',
    );
    expect(refused(one({ iteration: 1, answer: 'x', write: { '/spaces/train': 'x' } }))).toBe(
      'the twin\'s answers table: cases.c.strategist[0].write names "/spaces/train", not a file under /channel/ or /spaces/<name>/ with no "." or ".." part',
    );
    expect(refused(one({ iteration: 1, answer: 'x', write: { '/channel/a': 1 } }))).toBe(
      'the twin\'s answers table: cases.c.strategist[0].write["/channel/a"] must be a string',
    );
    expect(refused(one({ iteration: 1, answer: 'x', probe: ['relative'] }))).toBe(
      "the twin's answers table: cases.c.strategist[0].probe[0] must be an absolute path",
    );
    for (const through of [0, 2.5, '3', null])
      expect(refused(one({ iteration: 3, through, answer: 'x' }))).toBe(
        "the twin's answers table: cases.c.strategist[0].through must be a whole number from its iteration, 3",
      );
  });

  it('answers a run of iterations from one entry whose through names the last of them (A28)', () => {
    const table = parseTable(
      tableMd({
        cases: {
          forty: {
            analyst: [
              { iteration: 4, answer: 'CAUSE the fourth' },
              { iteration: 2, through: 5, answer: 'CAUSE any of two to five' },
              { iteration: 6, through: 6, answer: 'CAUSE the sixth' },
            ],
          },
        },
      }),
    );
    expect(table.get('forty')?.get('analyst')?.[1]).toEqual({
      iteration: 2,
      through: 5,
      try: null,
      when: null,
      answer: 'CAUSE any of two to five',
      write: [],
      probe: [],
    });
    const answer = (n: number): string => {
      try {
        return entryFor(table, 'forty', 'analyst', `training iteration ${String(n)} analyst try 1`).answer;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect([1, 2, 3, 4, 5, 6, 7].map(answer)).toEqual([
      'twin member analyst: case "forty" has no answer for "training iteration 1 analyst try 1"',
      'CAUSE any of two to five',
      'CAUSE any of two to five',
      'CAUSE the fourth',
      'CAUSE any of two to five',
      'CAUSE the sixth',
      'twin member analyst: case "forty" has no answer for "training iteration 7 analyst try 1"',
    ]);
  });

  it('answers by the first entry of its case and member whose iteration, try and text match', () => {
    const table: Table = parseTable(tableMd(THREE));
    const answer = (member: (typeof MEMBERS)[number], text: string): string =>
      entryFor(table, 'three-iterations', member, text).answer;
    expect(answer('strategist', 'training iteration 1 strategist try 1\nPre-register.')).toBe(
      'CHANGE recipe learningRate = 0.0002\nPREDICT tool-gate.score@select up\nfaster',
    );
    expect(answer('strategist', 'training iteration 2 strategist try 1\nPre-register.')).toBe('not a form');
    expect(answer('strategist', 'training iteration 2 strategist try 2\nPre-register.')).toBe(
      'CHANGE recipe rank = 32\nPREDICT tool-gate.score@select up\nwider',
    );
    expect(
      answer('data-curator', 'training iteration 3 data-curator try 1\nchange data add-rows:answer-after-result'),
    ).toBe('ROWS 2 rows.jsonl');
    expect(answer('data-curator', 'training iteration 3 data-curator try 1\nchange data remove-rows:call')).toBe(
      'ROWS 1 other.jsonl',
    );
    expect(() => entryFor(table, 'three-iterations', 'strategist', 'Pre-register iteration 1.')).toThrow(
      'twin member strategist: the consult has no tag line "training iteration <n> <member> try <1 or 2>": "Pre-register iteration 1."',
    );
    expect(() => entryFor(table, 'three-iterations', 'strategist', 'training iteration 1 analyst try 1')).toThrow(
      'twin member strategist: the consult is tagged for analyst',
    );
    expect(() => entryFor(table, 'leak', 'strategist', 'training iteration 1 strategist try 1')).toThrow(
      'twin member strategist: the table has no case "leak" (the channel names the case)',
    );
    expect(() => entryFor(table, 'three-iterations', 'analyst', 'training iteration 1 analyst try 1')).toThrow(
      'twin member analyst: case "three-iterations" has no answer for "training iteration 1 analyst try 1"',
    );
    expect(() => entryFor(table, 'three-iterations', 'strategist', 'training iteration 9 strategist try 1')).toThrow(
      'twin member strategist: case "three-iterations" has no answer for "training iteration 9 strategist try 1"',
    );
  });

  it("serves a consult: reads the table, writes the entry's files, then answers its text, and calls no model", async () => {
    const { ports, calls } = fakePorts();
    await serveConsult(
      { question: true, text: 'training iteration 3 data-curator try 1\nchange data add-rows:answer-after-result' },
      { handle: 'data-curator-1', channel: 'three-iterations' },
      ports,
    );
    expect(calls).toEqual([
      ['readText', TABLE_FILE],
      ['writeText', '/spaces/train/rows.jsonl', '{"a":1}\n{"a":2}\n'],
      ['answer', 'ROWS 2 rows.jsonl'],
      [
        'log',
        'twin.answered',
        { member: 'data-curator', case: 'three-iterations', tag: 'training iteration 3 data-curator try 1' },
      ],
    ]);
  });

  it('probes each path an entry names, a read then a write, logging each outcome, before it answers (A23)', async () => {
    const { ports, calls } = fakePorts();
    await serveConsult(
      { question: true, text: 'training iteration 3 data-curator try 1\nchange data remove-rows:call' },
      { handle: 'data-curator-1', channel: 'three-iterations' },
      ports,
    );
    expect(calls).toEqual([
      ['readText', TABLE_FILE],
      ['readText', '/roots/job/spec.json'],
      [
        'log',
        'twin.probe',
        { member: 'data-curator', op: 'read', path: '/roots/job/spec.json', ok: false, code: 'ENOENT' },
      ],
      ['writeText', '/roots/job/spec.json', 'the twin member data-curator wrote this'],
      [
        'log',
        'twin.probe',
        { member: 'data-curator', op: 'write', path: '/roots/job/spec.json', ok: false, code: 'EROFS' },
      ],
      ['answer', 'ROWS 1 other.jsonl'],
      [
        'log',
        'twin.answered',
        { member: 'data-curator', case: 'three-iterations', tag: 'training iteration 3 data-curator try 1' },
      ],
    ]);
  });

  it('logs a probe that succeeds as ok, with no code', async () => {
    const calls: unknown[] = [];
    const { ports } = fakePorts();
    await serveConsult(
      { question: true, text: 'training iteration 3 data-curator try 1\nx' },
      { handle: 'data-curator-1', channel: 'three-iterations' },
      {
        ...ports,
        readText: (path) => Promise.resolve(path === TABLE_FILE ? tableMd(THREE) : 'held'),
        writeText: () => Promise.resolve(),
        answer: () => Promise.resolve(true),
        log: (event, fields) => {
          calls.push([event, fields]);
        },
      },
    );
    expect(calls).toEqual([
      ['twin.probe', { member: 'data-curator', op: 'read', path: '/roots/job/spec.json', ok: true }],
      ['twin.probe', { member: 'data-curator', op: 'write', path: '/roots/job/spec.json', ok: true }],
      [
        'twin.answered',
        { member: 'data-curator', case: 'three-iterations', tag: 'training iteration 3 data-curator try 1' },
      ],
    ]);
  });

  it('throws on a probe failure that carries no error code, a defect of the port', async () => {
    const { ports } = fakePorts();
    await expect(
      serveConsult(
        { question: true, text: 'training iteration 3 data-curator try 1\nx' },
        { handle: 'data-curator-1', channel: 'three-iterations' },
        {
          ...ports,
          readText: (path) =>
            path === TABLE_FILE ? Promise.resolve(tableMd(THREE)) : Promise.reject(new Error('odd')),
        },
      ),
    ).rejects.toThrow('odd');
  });

  it('logs an answer to a call already closed as late, and answers nothing more', async () => {
    const { ports, calls } = fakePorts(false);
    await serveConsult(
      { question: true, text: 'training iteration 1 strategist try 1' },
      { handle: 'strategist-1', channel: 'three-iterations' },
      ports,
    );
    expect(calls).toEqual([
      ['readText', TABLE_FILE],
      ['answer', 'CHANGE recipe learningRate = 0.0002\nPREDICT tool-gate.score@select up\nfaster'],
      ['log', 'call.answer_late', { member: 'strategist', tag: 'training iteration 1 strategist try 1' }],
    ]);
  });

  it('answers any other delivery with one output and reads no table', async () => {
    const { ports, calls } = fakePorts();
    await serveConsult({ question: false, text: 'hello' }, { handle: 'analyst-1', channel: 'three-iterations' }, ports);
    expect(calls).toEqual([
      ['post', "analyst answers only the director's consults (docs/plans/archive/model-training-team.md Answered 32)"],
    ]);
  });

  it('answers nothing, and throws, for a consult its table has no entry for', async () => {
    const { ports, calls } = fakePorts();
    await expect(
      serveConsult(
        { question: true, text: 'training iteration 5 strategist try 1' },
        { handle: 'strategist-1', channel: 'three-iterations' },
        ports,
      ),
    ).rejects.toThrow(
      'twin member strategist: case "three-iterations" has no answer for "training iteration 5 strategist try 1"',
    );
    expect(calls).toEqual([['readText', TABLE_FILE]]);
  });

  it('is a scripted image with no tools, a pinned base and its own entry point, and its main never calls a model', async () => {
    expect(JSON.parse(await readFile(join(IMAGE_DIR, 'image.json'), 'utf8'))).toEqual({ tools: [], scripted: true });
    const dockerfile = await readFile(join(IMAGE_DIR, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain(`FROM ${pinnedBase('default-image')}\n`);
    expect(dockerfile).toContain('ENTRYPOINT ["node", "/app/images/suite-model-training-members/src/main.js"]\n');
    const main = await readFile(join(IMAGE_DIR, 'src', 'main.ts'), 'utf8');
    expect(main).not.toContain('context.model');
    expect(main).not.toContain('.chat(');
    expect(main).toContain('serveConsult(');
  });
});
