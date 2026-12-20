// The rules for an application's facts (docs/plans/chat.md R25, design 5.14): `title`, `summary`, `teams` and the
// manifest's `stageStandIn`, written once in src/shared/application-facts.ts, which the manifest's reader and the
// bundler both import. Every case of tests/fixtures/apps/facts-vectors.json, a file the website holds byte for byte
// (its tests/unit/fixtures/app-facts-vectors.json, which pins the same sha256 and, where the harness is checked out beside
// it, is compared with this one), is run through the shared checker; the
// two readers' own tests run the same cases through the manifest parse (modules-application.test.ts) and the bundler
// (apps-bundle.test.ts), so a rule has one place and every reader of it is held to it.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  APPLICATION_KEYS,
  APPLICATION_OPTIONAL,
  APP_SUMMARY_MAX,
  APP_TEAMS_MAX,
  APP_TITLE_MAX,
  MODULE_ID_PATTERN,
  appTextProblem,
  closedProblem,
  stageStandInProblem,
  teamsProblem,
  type FactProblem,
} from '../../src/shared/application-facts.js';

const ROOT = join(import.meta.dirname, '..', '..');
const VECTORS_PATH = join(ROOT, 'tests', 'fixtures', 'apps', 'facts-vectors.json');
/** The shared file's own sha256: the website's test pins the same, so the two copies are one. */
const VECTORS_SHA256 = 'bb2028c909d18a4d2ccec9f64dc2015310be469dca7fc5a9d453fd41c5e0630d';
/** What R54 and R25 state of the limits. */
const TITLE_LIMIT = 40;
const SUMMARY_LIMIT = 200;
const TEAMS_LIMIT = 8;
/** Every fact has at least this many refusals among the cases, so no fact is tried with a few easy ones. */
const LEAST_REFUSED = 8;

type Fact = 'title' | 'summary' | 'teams' | 'stage';

interface Case {
  readonly fact: Fact;
  readonly name: string;
  readonly value: unknown;
  readonly teams?: readonly string[];
  readonly problem: { readonly path: string; readonly detail: string } | null;
}

const VECTORS = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as { readonly cases: readonly Case[] };
const FACTS: readonly Fact[] = ['title', 'summary', 'teams', 'stage'];

/** The manifest's key for a fact: the bundle's `stage` is the manifest's `stageStandIn`. */
const KEYS: Readonly<Record<Fact, string>> = {
  title: 'title',
  summary: 'summary',
  teams: 'teams',
  stage: 'stageStandIn',
};

/** Each fact's shared checker, given a case and the field it is asked about. */
const CHECKERS: Readonly<Record<Fact, (c: Case, field: string) => FactProblem | undefined>> = {
  title: (c, field) => appTextProblem(c.value, field, APP_TITLE_MAX),
  summary: (c, field) => appTextProblem(c.value, field, APP_SUMMARY_MAX),
  teams: (c, field) => teamsProblem(c.value, field),
  stage: (c, field) => stageStandInProblem(c.value, field, c.teams ?? []),
};

describe('the cases the website holds as well (R25)', () => {
  it('are the file the website holds, byte for byte', () => {
    expect(createHash('sha256').update(readFileSync(VECTORS_PATH)).digest('hex')).toBe(VECTORS_SHA256);
  });

  it('name each fact, accepted and refused, and every refusal with its path and its words', () => {
    const count = (fact: Fact, refused: boolean): number =>
      VECTORS.cases.filter((c) => c.fact === fact && (c.problem !== null) === refused).length;
    FACTS.forEach((fact) => {
      expect(count(fact, false), `${fact} accepted`).toBeGreaterThanOrEqual(1);
      expect(count(fact, true), `${fact} refused`).toBeGreaterThanOrEqual(LEAST_REFUSED);
    });
    expect(new Set(VECTORS.cases.map((c) => c.name)).size).toBe(VECTORS.cases.length);
  });

  it.each(VECTORS.cases)('$name', (c) => {
    const field = `application.${KEYS[c.fact]}`;
    const expected = c.problem === null ? undefined : { field: `${field}${c.problem.path}`, detail: c.problem.detail };
    expect(CHECKERS[c.fact](c, field)).toEqual(expected);
  });
});

describe('the shared constants', () => {
  it('hold the module id and the limits R54 and R25 state', () => {
    expect(String(MODULE_ID_PATTERN)).toBe('/^[a-z][a-z0-9_]{0,31}$/');
    expect([APP_TITLE_MAX, APP_SUMMARY_MAX, APP_TEAMS_MAX]).toEqual([TITLE_LIMIT, SUMMARY_LIMIT, TEAMS_LIMIT]);
    expect(APPLICATION_KEYS).toEqual(['slug', 'title', 'summary', 'entry', 'teams', 'contract', 'api', 'stageStandIn']);
    expect(APPLICATION_OPTIONAL).toEqual(['api', 'stageStandIn']);
  });
});

describe('closedProblem', () => {
  const keys = ['a', 'b', 'c'];
  it('accepts exactly its keys, an optional one left out', () => {
    expect(closedProblem({ a: 'x', b: 'x', c: 'x' }, 'x', keys, [])).toBeUndefined();
    expect(closedProblem({ a: 'x', b: 'x' }, 'x', keys, ['c'])).toBeUndefined();
  });

  it('names an unknown key, a missing one and a value that is no object, with the field it was asked about', () => {
    expect(closedProblem({ a: 'x', b: 'x', c: 'x', d: 'x' }, 'x', keys, [])).toEqual({
      field: 'x.d',
      detail: 'unknown field',
    });
    expect(closedProblem({ a: 'x', b: 'x' }, 'x', keys, [])).toEqual({ field: 'x.c', detail: 'missing' });
    expect(closedProblem({ a: 'x', b: 'x' }, '', keys, [])).toEqual({ field: 'c', detail: 'missing' });
    const problems = [null, 'a', true, [], undefined].map((bad) => closedProblem(bad, 'x', keys, []));
    expect(problems).toEqual(problems.map(() => ({ field: 'x', detail: 'must be an object' })));
  });
});

describe("the tree's own applications", () => {
  it('hold facts every rule accepts: the strictest rule leaves no manifest of the tree refused', () => {
    const folders = readdirSync(join(ROOT, 'modules'), { withFileTypes: true }).filter(
      (each) => each.isDirectory() && each.name.startsWith('app_'),
    );
    expect(folders.length).toBeGreaterThanOrEqual(1);
    folders.forEach((folder) => {
      const raw = JSON.parse(readFileSync(join(ROOT, 'modules', folder.name, 'module.json'), 'utf8')) as {
        application: Record<string, unknown>;
      };
      const app = raw.application;
      const stand = app['stageStandIn'];
      const problems = [
        closedProblem(app, 'application', APPLICATION_KEYS, APPLICATION_OPTIONAL),
        appTextProblem(app['title'], 'application.title', APP_TITLE_MAX),
        appTextProblem(app['summary'], 'application.summary', APP_SUMMARY_MAX),
        teamsProblem(app['teams'], 'application.teams'),
        stand === undefined
          ? undefined
          : stageStandInProblem(stand, 'application.stageStandIn', app['teams'] as string[]),
      ];
      expect(problems, folder.name).toEqual(problems.map(() => undefined));
    });
  });
});
