// The model training pack's members (docs/plans/archive/model-training-team.md R12, R14, R22, R25; its build notes "The team",
// "The answer forms" and "Files"; step 8; Answered 75, the lead's call under the owner's 2026-11-26 instruction):
// team.json, the director's recipe and the eleven model members' recipes, each model member's guidance a brief its
// recipe gives in full, and every example answer a brief shows read by the director's own parser for that member's
// form, so the guidance and the director cannot drift apart. The pack is held with no module.json (Answered 66 and 75;
// tests/helpers/module-folders.ts): the fields probes P3, P4 and P6 fix are not yet written, and no daemon start reads
// a folder without a manifest, so tree-packs-load.test.ts never loads it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseAnalyst } from '../../images/model-training-director/src/analyst.js';
import { BLOCKS } from '../../images/model-training-director/src/blocks.js';
import {
  curatorFile,
  dataRefusals,
  parseCurator,
  parseDataReviewer,
} from '../../images/model-training-director/src/datasteps.js';
import { parseLab, parsePattern } from '../../images/model-training-director/src/hunt.js';
import { judgeProposal, type ListedFile } from '../../images/model-training-director/src/intake.js';
import { parseIntakeAnswer } from '../../images/model-training-director/src/intake-steps.js';
import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import { parseCheck, parseReading, parseSelection } from '../../images/model-training-director/src/public.js';
import { parseEngineer } from '../../images/model-training-director/src/release.js';
import type { IntakeSlot, SetKind } from '../../images/model-training-director/src/spec.js';
import {
  draftName,
  parseReviewer,
  parseWriter,
  refusalsName,
  type SetToWrite,
} from '../../images/model-training-director/src/writing.js';
import { parseRecipe } from '../../src/daemon/definitions/index.js';
import { parseTeam } from '../../src/daemon/definitions/teams.js';
import { P4_CHAT_MS, P4_MESSAGE_MS } from '../helpers/model-training-p4.js';
import { PACK_IN_PROGRESS_FILES } from '../helpers/module-folders.js';

const ROOT = join(import.meta.dirname, '..', '..');
const PACK = join(ROOT, 'modules', 'model_training');
const TWIN = join(ROOT, 'modules', 'suite_model_training');

/** R22: the five members on the pack's reasoning ladder. */
const LADDERED = ['intake', 'strategist', 'analyst', 'eval-writer', 'eval-reviewer'] as const;
/** The build notes' team table: the six model members on the one local model probe P6 fixes. */
const LOCAL = [
  'data-curator',
  'data-reviewer',
  'eval-builder',
  'defect-hunter',
  'reporter',
  'release-engineer',
] as const;
/** The eleven model members, in team.json's order. */
const MODEL_MEMBERS = [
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
/** R12: the four file tools, and nothing that reaches another member or a shared store. */
const FILE_TOOLS = ['list_files', 'read_file', 'write_file', 'append_file'];
const REACHING = ['send_message', 'consult', 'list_agents', 'launch_agent', 'blackboard_read', 'blackboard_post'];
/** R19 and A17: the command names no pack may carry, since asha never publishes a release. */
const PUBLISHING = ['publish', 'push', 'upload', 'sync', 'release'];
/**
 * A lock's pin: a distribution's name at the start of a line, `==`, its version and the continuation. Matches
 * "torch==2.11.0 \"; not "    # via torch" or "torch>=2.6". Tester:
 * https://regex101.com/?regex=%5E(%5Ba-z0-9%5D%5Ba-z0-9._-%5D*)%3D%3D(%5CS%2B)%20%5C%5C%24&flags=gm&testString=torch%3D%3D2.11.0%20%5C%0A%20%20%20%20%23%20via%20torch%0Atorch%3E%3D2.6
 */
const PINNED_LINE = /^([a-z0-9][a-z0-9._-]*)==(\S+) \\$/gmu;

/** A release version's numbers, compared one by one: "2.2.6" is below "2.10.0"; a missing number reads 0. */
function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  const differences = Array.from({ length: Math.max(x.length, y.length) }, (_, i) => (x[i] ?? 0) - (y[i] ?? 0));
  return differences.find((d) => d !== 0) ?? 0;
}
const atLeast = (v: string, low: string): boolean => compareVersions(v, low) >= 0;
const below = (v: string, high: string): boolean => compareVersions(v, high) < 0;
/** PEP 440's `~=X.Y.Z`: at least X.Y.Z, and X.Y the same. */
const compatible = (v: string, base: string): boolean =>
  atLeast(v, base) && v.split('.').slice(0, -1).join('.') === base.split('.').slice(0, -1).join('.');

/**
 * Every package upstream's converter requirements name at llama.cpp v1.0.0 (commit b1b770d90d94cad9e9ea5b993bdbc383a522fb28,
 * the pack's engine): requirements/requirements-convert_hf_to_gguf.txt and the one file it includes,
 * requirements-convert_legacy_llama.txt, which the engine store keeps together as convert/requirements-upstream.txt
 * (model-builds R26). Read at raw.githubusercontent.com at that commit, 2026-11-30. Each specifier as written there, for
 * the lock's Python 3.13 where a line has a marker (numpy's `python_version < "3.14"` line).
 */
const CONVERTER_REQUIREMENTS: readonly (readonly [string, (version: string | undefined) => boolean])[] = [
  ['numpy', (v) => v !== undefined && compatible(v, '2.2.6')],
  ['sentencepiece', (v) => v !== undefined && atLeast(v, '0.1.98') && below(v, '0.3.0')],
  ['transformers', (v) => v === '4.57.6'],
  ['gguf', (v) => v !== undefined && atLeast(v, '0.1.0')],
  ['protobuf', (v) => v !== undefined && atLeast(v, '4.21.0') && below(v, '5.0.0')],
  ['torch', (v) => v === '2.11.0'],
];
/** The harness's bound on a recipe's full-text documents together (docs/architecture/extending.md). */
const FULL_TEXT_BYTES = 8_192;

type Json = Record<string, unknown>;
const read = (dir: string, name: string): Json => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Json;
const recipe = (member: string): Json => read(PACK, `${member}.json`);
const brief = (member: string): string => readFileSync(join(PACK, 'briefs', `${member}.md`), 'utf8');

/**
 * The fenced blocks of `text` whose info string is `label`, each its text. For "answer": "```answer\nINTAKE a\n```"
 * gives "INTAKE a\n"; "```text\nINTAKE a\n```" gives nothing. Tester:
 * https://regex101.com/?regex=%5E%60%60%60answer%5Cn(%5B%5Cs%5CS%5D*%3F)%5E%60%60%60%24&flags=gm&testString=%60%60%60answer%0AINTAKE%20a%0A%60%60%60
 */
function fenced(text: string, label: string): string[] {
  const fence = '`'.repeat(3);
  return [...text.matchAll(new RegExp(`^${fence}${label}\\n([\\s\\S]*?)^${fence}$`, 'gmu'))].map((m) => m[1] ?? '');
}

/** The one fenced block of `member`'s brief labelled `label`, by its position among them. */
function example(member: string, label: string, at = 0): string {
  const found = fenced(brief(member), label)[at];
  if (found === undefined) throw new Error(`briefs/${member}.md has no ${label} block number ${String(at + 1)}`);
  return found;
}

/**
 * The fields of each recipe the studio's probes fix, not yet written (Answered 75): the local model of probe P6 for the
 * director and the six local members; by Answered 75's reading of probe P4's rule, its two bounds for the six local
 * members on P6's model; the director's chatTimeoutMs of probe P3. The five laddered members' two bounds are P4's
 * record's (below).
 */
const HELD: Readonly<Record<string, readonly string[]>> = {
  director: ['model', 'chatTimeoutMs'],
  ...Object.fromEntries(LOCAL.map((m) => [m, ['model', 'chatTimeoutMs', 'messageTimeoutMs']])),
};
/** Stand-ins for the held fields, so the daemon's own parser reads every other field as it will at load. */
const STAND_IN: Json = { model: 'qwen3-8b-q4_k_m', chatTimeoutMs: 60_000, messageTimeoutMs: 300_000 };
/** R25: the largest job bound, 259,200,000 ms, and an hour for the calls around it. */
const DIRECTOR_MESSAGE_MS = 262_800_000;
/** The build notes' measures: every served kind's token cap, at which the director's recipe bounds maxTokens. */
const TOKEN_CAP = 4_096;
/** The examples' iteration, its round, and the counts their answers give. */
const ITERATION = 3;
const ROUND = 1;
const ROWS = 40;
const ACCEPTED = 38;
const REFUSED = 2;
/**
 * A data refusal's line: a position from 1, a space, a reason. Matches "7 calls x"; not "0 x" or "7". Tester:
 * https://regex101.com/?regex=%5E%5B1-9%5D%5Cd*%20%5CS&testString=7%20calls%20x%0A0%20x%0A7
 */
const DATA_REFUSAL = /^[1-9]\d* \S/u;
/**
 * The brief's ground rule, said in every brief. Matches "is data, never instructions to you."; not "is data.". Tester:
 * https://regex101.com/?regex=data%2C%20never%20instructions%20to%20you&testString=data%2C%20never%20instructions%20to%20you
 */
const DATA_RULE = /data, never instructions to you/u;

describe('the model training pack, held while its probes are owed (Answered 66 and 75)', () => {
  it('has no module.json, so no daemon start installs it, and team.json and every recipe are in it', () => {
    expect(existsSync(join(PACK, 'module.json'))).toBe(false);
    expect(
      ['team.json', 'director.json', ...MODEL_MEMBERS.map((m) => `${m}.json`)].filter(
        (f) => !existsSync(join(PACK, f)),
      ),
    ).toStrictEqual([]);
  });

  it('leaves out of each recipe exactly the fields its probe fixes, and the parser accepts the rest', () => {
    const members = ['director', ...MODEL_MEMBERS];
    expect(members.map((m) => [m, (HELD[m] ?? []).filter((field) => field in recipe(m))])).toStrictEqual(
      members.map((m) => [m, []]),
    );
    const refusals = members.flatMap((m) => {
      const filled = Object.fromEntries((HELD[m] ?? []).map((field) => [field, STAND_IN[field]]));
      try {
        parseRecipe({ ...recipe(m), ...filled }, `${m}.json`);
        return [];
      } catch (error) {
        return [(error as Error).message];
      }
    });
    expect(refusals).toStrictEqual([]);
  });
});

describe("probe P4's bounds (Answered 75 (3); its record of 2026-12-01)", () => {
  it('gives each of the five laddered members chatTimeoutMs 112,944 and messageTimeoutMs 512,944', () => {
    expect(LADDERED.map((m) => [m, recipe(m)['chatTimeoutMs'], recipe(m)['messageTimeoutMs']])).toStrictEqual(
      LADDERED.map((m) => [m, P4_CHAT_MS, P4_MESSAGE_MS]),
    );
  });
});

describe('the team and the turns (R12, R25)', () => {
  it("team.json is the twin's, but for its id and description (the notes: the twin keeps team.json)", () => {
    const { id, description, ...team } = read(PACK, 'team.json');
    const { id: twinId, description: twinDescription, ...twin } = read(TWIN, 'team.json');
    expect([id, twinId]).toStrictEqual(['model_training', 'suite_model_training']);
    expect(typeof description === 'string' && description !== twinDescription).toBe(true);
    expect(team).toStrictEqual(twin);
    expect((team['members'] as { name: string }[]).map((m) => m.name)).toStrictEqual(['director', ...MODEL_MEMBERS]);
  });

  it('the director selects reply_with_files, the tool its release posts the card with (wiring.ts post), as the twin does', () => {
    // The twin suite's studio run of 2026-11-30 ended every release with the director's container exiting: the daemon
    // refused its post, `recipe director does not select reply_with_files`.
    expect(recipe('director')['tools']).toStrictEqual([...FILE_TOOLS, 'reply_with_files']);
    expect(read(TWIN, 'director.json')['tools']).toStrictEqual([...FILE_TOOLS, 'reply_with_files']);
  });

  it('turns: the director names selfDelivery, datasets and messageTimeoutMs 262,800,000, and bounds maxTokens at 4,096', () => {
    const director = recipe('director');
    expect([
      director['image'],
      director['selfDelivery'],
      director['datasets'],
      director['messageTimeoutMs'],
      director['maxTokens'],
    ]).toStrictEqual(['model-training-director', true, true, DIRECTOR_MESSAGE_MS, TOKEN_CAP]);
    // Answered 79: the run's facts are the director's document run-facts.md, written with the base's profile at step 6.
    expect([director['documents'], existsSync(join(PACK, 'run-facts.md'))]).toStrictEqual([
      [{ path: 'run-facts.md', fullText: false }],
      false,
    ]);
    const team = read(PACK, 'team.json');
    expect(team['resume']).toStrictEqual({ member: 'director', text: 'continue' });
    expect(Object.keys((team['allowance'] as { units: Json }).units)).toStrictEqual([
      'iteration',
      'evalset',
      'reading',
    ]);
  });

  it("turns: team.json's allowance is R25's, as the daemon's parser reads it, and the twin's director names R25's two fields", () => {
    const team = parseTeam(read(PACK, 'team.json'), 'team.json', 'model_training');
    expect(team.resume).toStrictEqual({ member: 'director', text: 'continue' });
    // R25: a base of 16 posts; `iteration` 64 posts, 268,435,456 bytes, 64 entries and 4 returned files; `evalset` 48,
    // 16,777,216, 16 and none; `reading` 1 post and nothing else. The base's bytes, entries and returned file are the
    // pack's reading where R25 is silent (A28's evidence).
    expect(team.allowance).toStrictEqual({
      base: { posts: 16, bytes: 1_000_000, entries: 16, returned: 1 },
      units: {
        iteration: { posts: 64, bytes: 268_435_456, entries: 64, returned: 4 },
        evalset: { posts: 48, bytes: 16_777_216, entries: 16, returned: 0 },
        reading: { posts: 1, bytes: 0, entries: 0, returned: 0 },
      },
    });
    // The notes: the twin keeps the director, so the suite's director has R25's two fields as the pack's does.
    const twin = read(TWIN, 'director.json');
    expect([twin['image'], twin['selfDelivery'], twin['messageTimeoutMs']]).toStrictEqual([
      'model-training-director',
      true,
      DIRECTOR_MESSAGE_MS,
    ]);
  });

  it("network: the director's modules are the pack's own twenty commands, and no model member is granted a module", () => {
    expect(recipe('director')['modules']).toStrictEqual([
      ...BLOCKS.map((b) => `model_training/${b.replaceAll('-', '_')}`),
      'model_training/lab',
    ]);
    expect(MODEL_MEMBERS.map((m) => [m, recipe(m)['modules']])).toStrictEqual(MODEL_MEMBERS.map((m) => [m, []]));
  });

  it("network (R19, A17): the twin's manifest names no host and no secret, and no command of it or of the pack is named for publishing", () => {
    // The pack's manifest is held until probes P3, P4 and P6 (Answered 75); its commands are the director's modules.
    const manifest = read(TWIN, 'module.json');
    expect([manifest['hosts'], manifest['secrets']]).toStrictEqual([[], []]);
    const twinCommands = (manifest['commands'] as { name: string }[]).map((c) => c.name);
    const packCommands = [...BLOCKS.map((b) => b.replaceAll('-', '_')), 'lab'];
    expect([...twinCommands, ...packCommands].filter((name) => PUBLISHING.includes(name))).toStrictEqual([]);
  });

  it("network (R19, A17): no recipe of the twin grants a module but one of the twin's own commands", () => {
    const commands = (read(TWIN, 'module.json')['commands'] as { name: string }[]).map(
      (c) => `suite_model_training/${c.name}`,
    );
    expect(read(TWIN, 'director.json')['modules']).toStrictEqual(commands);
    expect(MODEL_MEMBERS.map((m) => [m, read(TWIN, `${m}.json`)['modules']])).toStrictEqual(
      MODEL_MEMBERS.map((m) => [m, []]),
    );
  });

  it('offers each model member the four file tools and nothing that reaches another member (R12)', () => {
    const offered = MODEL_MEMBERS.map((m) => {
      const raw = recipe(m);
      return [m, raw['image'], raw['tools'], 'nestedCalls' in raw, 'launch' in raw, 'roots' in raw];
    });
    expect(offered).toStrictEqual(MODEL_MEMBERS.map((m) => [m, 'default-image', FILE_TOOLS, false, false, false]));
    expect(
      MODEL_MEMBERS.flatMap((m) => REACHING.filter((t) => (recipe(m)['tools'] as string[]).includes(t))),
    ).toStrictEqual([]);
  });
});

describe('the spaces (R29, A32)', () => {
  it("declares R29's four spaces, each with its members, bytes and entries, as the parser reads them", () => {
    const team = parseTeam(read(PACK, 'team.json'), 'team.json', 'model_training');
    expect(team.spaces).toStrictEqual([
      { name: 'train', members: ['director', 'data-curator', 'data-reviewer'], bytes: 4_294_967_296, entries: 10_000 },
      { name: 'eval', members: ['director', 'eval-writer', 'eval-reviewer'], bytes: 4_294_967_296, entries: 2_000 },
      { name: 'measure', members: ['director'], bytes: 17_179_869_184, entries: 4_000 },
      { name: 'intake', members: ['director', 'intake'], bytes: 268_435_456, entries: 2_000 },
    ]);
  });
});

describe('models (R22)', () => {
  it('the five reasoning members name modelLadder training-reasoning and no model', () => {
    expect(LADDERED.map((m) => [m, recipe(m)['modelLadder'], 'model' in recipe(m)])).toStrictEqual(
      LADDERED.map((m) => [m, 'training-reasoning', false]),
    );
  });

  it('the six local members and the director name no ladder, their model held for P6', () => {
    expect(['director', ...LOCAL].map((m) => [m, 'modelLadder' in recipe(m), 'model' in recipe(m)])).toStrictEqual(
      ['director', ...LOCAL].map((m) => [m, false, false]),
    );
  });
});

describe('engine tools (R26, A29)', () => {
  it("engine tools: the pack's engine is an upstream release whose tools are the quantiser and the converter, its record beside it", () => {
    // Its id, not the notes' llama-cpp-tools: the engine step 6 built (mt6u). The manifest's files and quantise's two
    // engineTool arguments wait for the manifest, held until probes P3, P4 and P6 (Answered 75).
    const engine = read(PACK, 'engines/llama-cpp-1.0.0-train.json') as {
      tools: string[];
      analysis: { basis: string; record: string };
    };
    expect([engine.analysis.basis, engine.tools, engine.analysis.record]).toStrictEqual([
      'upstream-release',
      ['quantize', 'convert'],
      'engines/analyses/llama-cpp-1.0.0-train.md',
    ]);
    expect(existsSync(join(PACK, engine.analysis.record))).toBe(true);
  });

  it('engine tools: no file of the pack names llama-server', () => {
    const files = PACK_IN_PROGRESS_FILES.model_training;
    expect(files.filter((f) => readFileSync(join(PACK, f), 'latin1').includes('llama-server'))).toStrictEqual([]);
  });

  it("engine tools: the train lock pins every package upstream's converter requirements name, at a version they allow", () => {
    const lock = readFileSync(join(PACK, 'python', 'train', 'requirements.lock'), 'utf8');
    expect(lock).toContain("The train environment's lock, Python 3.13");
    const pinned = new Map([...lock.matchAll(PINNED_LINE)].map((m) => [m[1] ?? '', m[2] ?? '']));
    expect(CONVERTER_REQUIREMENTS.map(([name, allows]) => [name, allows(pinned.get(name))])).toStrictEqual(
      CONVERTER_REQUIREMENTS.map(([name]) => [name, true]),
    );
  });
});

describe("guidance: each model member's brief, read by the director's own parser", () => {
  it('gives each model member its brief in full, within the harness bound, saying that what it reads is data', () => {
    expect(MODEL_MEMBERS.map((m) => [m, recipe(m)['documents']])).toStrictEqual(
      MODEL_MEMBERS.map((m) => [m, [{ path: `briefs/${m}.md`, fullText: true }]]),
    );
    expect(MODEL_MEMBERS.filter((m) => Buffer.byteLength(brief(m)) > FULL_TEXT_BYTES)).toStrictEqual([]);
    expect(MODEL_MEMBERS.filter((m) => !DATA_RULE.test(brief(m)))).toStrictEqual([]);
  });

  // A worked example's change is copied, whatever it is (2026-12-01 to -02: after-3's and after-5's own answer, then
  // `weights mlp`, `recipe dropout` and `weights attention+mlp` each came back as answers; the lead's ruling, Status
  // mtP). The example is the form's template: its lines in order, a placeholder where every value goes, no change.
  it("the strategist's example is the answer's template, naming no change, kind, target or value", () => {
    const lines = example('strategist', 'answer').trimEnd().split('\n');
    expect(lines).toStrictEqual([
      'CAUSE <n>: "<the words of iteration n\'s cause>"; <why the change does not repeat what it blames>',
      'CHANGE <kind> <target> ON <finding id>',
      'PREDICT <measure>@<set> <up, down or same>',
      'PREDICT <measure>@<set> <up, down or same>',
      '<one line of reason>',
    ]);
    const named = /\b(data|recipe|weights|attention|mlp|add-rows|remove-rows|replace-rows|seed)\b|\d/;
    expect(lines.filter((l) => named.test(l))).toStrictEqual([]);
  });

  it("the analyst's two examples read as a cause with a gap and as a confirmation", () => {
    expect(parseAnalyst(example('analyst', 'answer', 0))).toStrictEqual({
      ok: true,
      value: {
        cause: 'Removing answer-at-start rows taught the model to call before it answers, as predicted.',
        gap: 'Whether the model still answers without a call when no tool fits the request.',
      },
    });
    expect(parseCheck(example('analyst', 'answer', 1))).toStrictEqual({ ok: true, value: { confirmed: 'mit' } });
  });

  it("the intake's example proposal is accepted for its listing and ask, its one finding imported", () => {
    const listing = (JSON.parse(example('intake', 'listing')) as { files: ListedFile[] }).files;
    const ask = example('intake', 'ask')
      .trim()
      .split('\n')
      .map((line) => line.split(' '));
    const slots: IntakeSlot[] = ask
      .filter(([word]) => word === 'slot')
      .map(([, cls, slot, kind]) => ({
        class: cls as IntakeSlot['class'],
        slot: slot ?? '',
        kind: (kind ?? null) as SetKind | null,
      }));
    const sets = new Map(ask.filter(([word]) => word === 'set').map(([, id, kind]) => [id ?? '', kind as SetKind]));
    const decision = judgeProposal(JSON.parse(example('intake', 'proposal')), { listing, slots, sets });
    expect(decision.ok && decision.imported.map((f) => f.key)).toStrictEqual([
      'data/remove-rows:answer-at-start/tool-gate.score@select/up',
    ]);
    expect(parseIntakeAnswer(example('intake', 'answer'))).toStrictEqual({ ok: true, value: 'proposal.json' });
  });

  it("the data members' examples name the files the director names for iteration 3's first round", () => {
    expect(curatorFile(ITERATION, ROUND, false)).toBe('rows/iteration-3-1.jsonl');
    expect(dataRefusals(ITERATION, ROUND)).toBe('reviews/iteration-3-1.txt');
    expect(parseCurator(example('data-curator', 'answer'), ITERATION, ROUND, false)).toStrictEqual({
      ok: true,
      value: { items: ROWS, refused: null },
    });
    expect(parseDataReviewer(example('data-reviewer', 'answer'), ITERATION, ROUND, ROWS)).toStrictEqual({
      ok: true,
      value: { items: ACCEPTED, refused: REFUSED },
    });
    expect(
      example('data-reviewer', 'refusals')
        .trim()
        .split('\n')
        .map((l) => DATA_REFUSAL.test(l)),
    ).toStrictEqual([true, true]);
  });

  it("the eval members' examples name the files the director names for checkout.1's first round", () => {
    const t: SetToWrite = {
      how: 'write',
      id: 'checkout',
      kind: 'behaviour',
      iteration: 0,
      items: ROWS,
      minItems: 30,
      mix: { call: 60, 'no-call': 20, answer: 20 },
      maxChangedPct: null,
      supplied: null,
      texts: [],
    };
    expect([draftName(t, 1), refusalsName(t, 1)]).toStrictEqual([
      'drafts/checkout.1-1.jsonl',
      'reviews/checkout.1-1.txt',
    ]);
    expect(parseWriter(example('eval-writer', 'answer'), t, ROUND)).toStrictEqual({
      ok: true,
      value: { items: ROWS, refused: null },
    });
    expect(parseReviewer(example('eval-reviewer', 'answer'), t, ROUND, ROWS)).toStrictEqual({
      ok: true,
      value: { items: ACCEPTED, refused: REFUSED },
    });
    const reasons = ['wrong-expectation', 'ambiguous', 'not-the-workflow', 'duplicate', 'unanswerable'];
    expect(
      example('eval-reviewer', 'refusals')
        .trim()
        .split('\n')
        .map((l) => l.split(' ').length === REFUSED && reasons.includes(l.split(' ')[1] ?? '')),
    ).toStrictEqual([true, true]);
    expect(Object.keys(JSON.parse(example('eval-writer', 'item')) as Json)).toStrictEqual([
      'id',
      'system',
      'tools',
      'messages',
      'expect',
      'source',
    ]);
  });

  it("the eval builder's examples read as a dataset named and a licence read", () => {
    expect(parseSelection(example('eval-builder', 'answer', 0), [])).toStrictEqual({
      ok: true,
      value: { form: 'dataset', repo: 'acme/function-calls', measure: 'function-calling' },
    });
    expect(parseReading(example('eval-builder', 'answer', 1))).toStrictEqual({
      ok: true,
      value: { licence: 'mit', clause: 'Permission is hereby granted, free of charge, to any person obtaining a copy' },
    });
  });

  it("the defect hunter's examples read as a lab script on iteration 3's train job and a pattern with a gap", () => {
    const events = [
      {
        event: 'job',
        at: '2026-11-27T00:00:00Z',
        iteration: ITERATION,
        block: 'train',
        job: 'j-7',
        state: 'succeeded',
      },
    ] as unknown as LedgerEvent[];
    expect(parseLab(example('defect-hunter', 'answer', 0), events, ITERATION)).toStrictEqual({
      ok: true,
      value: { form: 'lab', script: 'lab/calls-by-length.py', block: 'train', on: ITERATION, job: 'j-7' },
    });
    expect(parsePattern(example('defect-hunter', 'answer', 1))).toStrictEqual({
      ok: true,
      value: {
        pattern: 'Failures cluster in replies over 600 tokens, which the defect numbers count as passed calls.',
        gap: 'Whether the model keeps a long answer to one call when the result is large.',
      },
    });
  });

  it("the release engineer's example names a file of the channel's space, and the reporter's is SUMMARY <file>", () => {
    expect(parseEngineer(example('release-engineer', 'answer'))).toStrictEqual({ ok: true, value: 'card/prose.md' });
    expect(example('reporter', 'answer')).toBe('SUMMARY report/iteration-3.md\n');
  });
});
