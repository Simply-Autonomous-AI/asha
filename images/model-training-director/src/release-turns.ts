// The release's turns (docs/plans/archive/model-training-team.md R16, R18; its build notes "The director", unit 6): each
// delivery does the one step `releaseStep` names — the specification's `inspect` again with the shipped files' chat
// templates checked; one step of a release reading; the readings' `reading` event and its judgement; the
// release-engineer consulted; its prose checked and filled and `card` started with it (the gather's delivery, as the
// analyst's runs its `screen`); the card's files collected and posted, and the result. The turns' own steps (a block's
// job, a reading's step, the result) are theirs, passed in as `ReleaseKit`, so that a reading here is the very
// reading of an iteration.

import type { ArgumentValue } from './arguments.js';
import { failureLine, type Block, type BlockResult } from './blocks.js';
import { checkCardProse } from './card-prose.js';
import { consultStep, type ConsultTry } from './consults.js';
import { readingPosts, type JobView } from './director.js';
import type { JobEvent, LedgerEvent, VerdictEvent } from './ledger.js';
import { brandingOf, intakeOf } from './intake-steps.js';
import { inJob, keyOf } from './prelude.js';
import {
  ENGINEER,
  engineerAsk,
  parseEngineer,
  RELEASE_INSPECT,
  releaseJudgement,
  releaseSets,
  releaseStep,
  shippedTemplateFault,
  type ReleaseStep,
} from './release.js';
import { frozenSets, iterationStartFault } from './sets.js';
import type { Spec } from './spec.js';
import type { RunFacts, TurnInput, TurnPorts } from './turns.js';

/** A consult's try: its first, or the one more R3 allows. */
type Attempt = 1 | 2;
const FIRST: Attempt = 1;
const SECOND: Attempt = 2;

/** The job folder, `inspect`'s `spec` (Answered 81; the turns' JOB_FOLDER, which this module cannot import). */
const JOB_FOLDER = '/roots/job';
/** The folder the specification's `inspect` also writes it to, for a collect (Answered 83; the turns' SPEC_COPY). */
const SPEC_COPY = 'space:measure/spec';
/** The ledger's file as a `card` job reads it, of the channel's space (R18: the card is drawn from the ledger alone). */
const LEDGER = '/channel/ledger.jsonl';
/** The specification, the file the run launched from (the job folder's `spec.json`). */
const SPEC_FILE = 'spec.json';
/** The write path of `card`: the card's small files, which the director's collect copies into the channel's space (Answered 87). */
const CARD_OUT = '/channel/card/release';
/** That write path as a name of the channel's space, which the director's ports take. */
const CARD_OUT_NAME = 'card/release';
/**
 * The card's small files the director posts, each copied from the collected write path to the channel's top level as
 * `release-<name>`: a reply returns only `/channel/<name>` or an upload's file, never a folder or a file two folders
 * deep (agent-files R12; the gate's `file_refused` of `/channel/card/release`, 2026-11-30). `branding/` stays in the
 * card job's folder with the weights.
 */
const CARD_POSTED = ['README.md', 'LICENSE', 'NOTICE'] as const;

/** What the release does through the turns' own steps. */
export interface ReleaseKit {
  readonly ports: TurnPorts;
  readonly facts: RunFacts;
  readonly at: () => string;
  /** The specification the launch accepted (R2). */
  readonly spec: (events: readonly LedgerEvent[]) => Promise<Spec>;
  /** One block's job and its read result, or null once the run has ended with its line. */
  readonly block: (
    block: Block,
    args: Readonly<Record<string, ArgumentValue>>,
  ) => Promise<{ readonly view: JobView; readonly result: BlockResult } | null>;
  /** Appends the `job` event of `view` at iteration `n`. */
  readonly job: (n: number, block: Block, view: JobView, extra?: Pick<JobEvent, 'of'>) => Promise<void>;
  /** One step of one reading, as an iteration's readings take it. */
  readonly reading: (
    n: number,
    events: readonly LedgerEvent[],
    step: Extract<ReleaseStep, { step: 'reading' }>,
  ) => Promise<void>;
  readonly end: (result: string) => Promise<void>;
  /** The tag line of a consult's try (Answered 51). */
  readonly tag: (n: number, member: string, attempt: Attempt) => string;
  /** The try a gather's tag line names, when it is of `member`'s consult at iteration `n`; else null. */
  readonly tried: (tag: string, n: number, member: string) => Attempt | null;
}

/** The candidate's job of `block`: a sweep's, of the arm its verdict names as standing for it (Answered 48, 63). */
const jobOf = (events: readonly LedgerEvent[], n: number, block: Block): string => {
  const arm = events.find((e): e is VerdictEvent => e.event === 'verdict' && e.iteration === n)?.arm;
  const job = events.find(
    (e): e is JobEvent => e.event === 'job' && e.iteration === n && e.block === block && e.arm === arm,
  )?.job;
  if (job === undefined) throw new Error(`the release candidate ${String(n)} has no ${block} job`);
  return job;
};

/** One delivery of the release of candidate `n` (unit 6): the step the ledger is at, or the release-engineer's gather. */
export async function releaseTurn(
  kit: ReleaseKit,
  events: readonly LedgerEvent[],
  n: number,
  input: TurnInput,
): Promise<void> {
  const step = releaseStep(events, n, kit.facts.chatTimeoutMs);
  if (input.kind === 'gather') {
    // A gather of another step or try answers nothing the ledger waits for (R4 re-enters by the ledger).
    const attempt = step.step === 'engineer' ? kit.tried(input.tag, n, ENGINEER) : null;
    if (attempt !== null) await engineerTried(kit, events, n, attempt, input.tried);
    return;
  }
  switch (step.step) {
    case 'inspect':
      return releaseInspect(kit, events, n);
    case 'reading':
      return kit.reading(n, events, step);
    case 'judge': {
      const judged = releaseJudgement(events, n, kit.at());
      await kit.ports.append(judged.reading);
      if (judged.miss !== null) return kit.end(judged.miss);
      return kit.ports.continueWith(NEXT_STEP);
    }
    case 'engineer':
      return askEngineer(kit, events, n, FIRST, null);
    case 'publish':
      return publish(kit, step.card);
  }
}

/** The self-delivery that hands the director its next step (`turns.ts` NEXT). */
const NEXT_STEP = 'next step';

/**
 * R2 and R16 before the release check: the shipped files' chat templates against the profile's, the release readings'
 * posts sized (R25), and the specification's `inspect` again with every frozen set as the ledger recorded it.
 */
async function releaseInspect(kit: ReleaseKit, events: readonly LedgerEvent[], n: number): Promise<void> {
  const shipped = await Promise.all(
    (['fuse', 'quantise'] as const).map(async (block) => {
      const view = await kit.ports.jobs.status(jobOf(events, n, block));
      if ('ok' in view) throw new Error(`the ${block} job of the release candidate could not be read: ${view.reason}`);
      return view.result;
    }),
  );
  const fault = shippedTemplateFault(shipped, kit.facts.profile.chatTemplateSha256);
  if (fault !== null) return kit.end(fault);
  const items = new Map(frozenSets(events).map((f) => [keyOf(f), f.items]));
  const sets = releaseSets(events).map((r) => ({
    runtime: r.runtime,
    items: items.get(r.set) as number,
    defects: r.defects,
  }));
  await kit.ports.size({ reading: readingPosts(sets, 1, kit.facts.chatTimeoutMs) });
  const ran = await kit.block('inspect', { spec: JOB_FOLDER, copy: SPEC_COPY });
  if (ran === null) return undefined;
  const spec = ran.view.outputs?.find((o) => o.path === 'spec.json');
  if (spec === undefined) throw new Error(`inspect job ${ran.view.id} sealed no spec.json`);
  const changed = await iterationStartFault({
    events,
    specSha256: spec.sha256,
    status: (id) => kit.ports.jobs.status(id),
  });
  if (changed !== null) return kit.end(changed.result);
  await kit.job(n, 'inspect', ran.view, { of: RELEASE_INSPECT });
  return kit.ports.continueWith(NEXT_STEP);
}

/** The release-engineer consulted on the candidate's scoreboard and the specification's release. */
async function askEngineer(
  kit: ReleaseKit,
  events: readonly LedgerEvent[],
  n: number,
  attempt: Attempt,
  why: string | null,
): Promise<void> {
  const { release } = await kit.spec(events);
  const text = engineerAsk({ events, n, tag: kit.tag(n, ENGINEER, attempt), release, base: kit.facts.profile.id, why });
  const opened = await kit.ports.consult(ENGINEER, text);
  if (!opened.ok) await engineerTried(kit, events, n, attempt, { kind: 'refused', reason: opened.reason });
}

/**
 * The release-engineer's answer through `consultStep` (R3): asked once more, or the end; then its prose checked and
 * filled by `card-prose.ts` (R18), a refusal ending the run `stopped: block card failed (<the refusal>)` with no
 * `card` job; else the finished prose and its `NOTICE` lines written and `card` started with them.
 */
async function engineerTried(
  kit: ReleaseKit,
  events: readonly LedgerEvent[],
  n: number,
  attempt: Attempt,
  tried: ConsultTry,
): Promise<void> {
  const step = consultStep(ENGINEER, attempt, tried, parseEngineer);
  if (step.next === 'end') return kit.end(step.result);
  if (step.next === 'ask-again') return askEngineer(kit, events, n, SECOND, step.why);
  const spec = await kit.spec(events);
  const checked = checkCardProse({
    prose: await kit.ports.readText(step.value),
    events,
    candidate: n,
    release: spec.release,
    base: { id: kit.facts.profile.id, licence: kit.facts.baseLicence },
    dataLicence: spec.data.licence,
    // No public dataset is frozen for training before R28 (4) is built: the job's own rows are the run's data.
    trainingDatasets: [],
    compatible: kit.facts.compatible,
  });
  if (!checked.ok) return kit.end(failureLine('card', checked.refusal));
  const branding = await brandingArguments(kit, spec, events);
  const prose = await kit.ports.writeText('card/prose.md', checked.text);
  const notice = await kit.ports.writeText('card/NOTICE', checked.notice.map((line) => `${line}\n`).join(''));
  const ran = await kit.block('card', {
    ledger: LEDGER,
    prose,
    notice,
    fused: jobOf(events, n, 'fuse'),
    quantised: jobOf(events, n, 'quantise'),
    base: kit.facts.profile.id,
    spec: inJob(SPEC_FILE),
    out: CARD_OUT,
    ...branding,
  });
  if (ran === null) return undefined;
  await kit.job(n, 'card', ran.view);
  return kit.ports.continueWith(NEXT_STEP);
}

/**
 * The card's branding (R18, R36; Answered 64 and 77): the specification's one path when it names one; else the files
 * the intake applied as `branding`, by `input/` and a place file of the space `intake` naming each and its listed
 * sha256 in path order, written first; else none.
 */
async function brandingArguments(
  kit: ReleaseKit,
  spec: Spec,
  events: readonly LedgerEvent[],
): Promise<Readonly<Record<string, ArgumentValue>>> {
  const { branding } = spec.release;
  if (branding !== null) return { branding: inJob(branding) };
  const intake = intakeOf(events);
  const files = intake === undefined ? [] : brandingOf(intake);
  if (files.length === 0) return {};
  // Always a place, even of one file: `card` has no sha256 argument, and the place file carries each file's.
  const name = 'places/branding-card.json';
  await kit.ports.writeSpace('intake', name, `${JSON.stringify({ files })}\n`);
  return { branding: inJob('input'), place: `space:intake/${name}` };
}

/**
 * The card's small files collected into the channel's space, copied to its top level and posted, naming its job; then
 * the result (R18, R3).
 */
async function publish(kit: ReleaseKit, card: string): Promise<void> {
  const got = await kit.ports.jobs.collect(card);
  if (!got.ok) return kit.end(failureLine('card', `${got.reason}: ${got.detail}`));
  const files: string[] = [];
  for (const name of CARD_POSTED)
    files.push(await kit.ports.writeText(`release-${name}`, await kit.ports.readText(`${CARD_OUT_NAME}/${name}`)));
  await kit.ports.post(`the release folder is the output of card job ${card}`, files);
  return kit.end('release candidate');
}
