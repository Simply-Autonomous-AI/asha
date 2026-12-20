// The licence agreement at the terminal (docs/plans/archive/licence-agreement.md R6). A command that launches — `--launch`,
// `--run-workflow`, a message (its file= too) and each line of `--interactive` — runs its action through
// withLicences: on a `licences_not_agreed` refusal it shows the agreement on stderr and asks for the typed word `yes`
// (at a terminal; `--accept-all-licenses` agrees without asking), posts the yes to `POST /v1/licences` and repeats the
// action once; a second refusal fails it. Nothing here starts anything: the daemon's check (R3) is what refuses.

import { withTimeout } from '../shared/abort.js';
import {
  EXIT,
  LICENCES_NOT_AGREED_LINE,
  LICENCES_NO_TERMINAL_LINE,
  LICENCES_QUESTION,
  agreementText,
  daemonRefusedLine,
  errorLine,
} from '../shared/lines.js';
import { Routes, type AgreementHow, type LicencesNotAgreedEvent, type LicencesRequest } from '../shared/protocol.js';
import type { Ctx } from './commands.js';
import { confirm } from './modules.js';

/** R4's answers that repeat the action: agreed (200), or the lists changed or the file is invalid (409). */
const AGREED_STATUS = 200;
const CHANGED_STATUS = 409;
const REPEATING_STATUSES: readonly number[] = [AGREED_STATUS, CHANGED_STATUS];

/** The daemon a refusal came from: where its yes is posted. */
interface RefusingDaemon {
  readonly port: number;
  readonly credential: string;
}

/** An action refused for licences not agreed (R3): the refusal, and the daemon that refused it. */
export class LicencesRefused {
  constructor(
    readonly event: LicencesNotAgreedEvent,
    readonly daemon: RefusingDaemon,
  ) {}
}

/**
 * How a command asks its question: true for the exact word `yes`. `confirm` (src/cli/modules.ts) for a command; the
 * session's own line reader in `--interactive`. Called only once standard input and standard error are known to be
 * terminals.
 */
export type AskYes = (question: string) => Promise<boolean>;

/**
 * Runs `attempt` — a launching action, its exit code or its refusal — and, on a refusal, asks for the agreement and
 * repeats it once (R6): the exit code of the action, of a question not answered `yes`, or of the second refusal.
 */
export async function withLicences(
  ctx: Ctx,
  attempt: () => Promise<number | LicencesRefused>,
  ask: AskYes = (question) => confirm(ctx, question, false),
): Promise<number> {
  const first = await attempt();
  if (!(first instanceof LicencesRefused)) return first;
  const refused = await agree(ctx, first, ask);
  if (refused !== undefined) return refused;
  const second = await attempt();
  if (!(second instanceof LicencesRefused)) return second;
  ctx.stderr(errorLine(second.event));
  return EXIT.failed;
}

/**
 * withLicences' agreement: the agreement shown and the yes posted (undefined: repeat the action), or the exit code once
 * a refusal is printed — no terminal and no flag, an answer not `yes`, an interrupt, or the post failing.
 */
async function agree(ctx: Ctx, refused: LicencesRefused, ask: AskYes): Promise<number | undefined> {
  const how: AgreementHow = ctx.acceptAllLicenses ? 'flag' : 'terminal';
  // Asked only where the user sees the question and answers it: stderr captured (`2>log`) would hide it while the
  // command waited on the terminal (the code review of step 3, R1-DESIGN-001).
  if (how === 'terminal' && !(ctx.input.isTerminal && ctx.terminal.stderr)) {
    ctx.stderr(LICENCES_NO_TERMINAL_LINE);
    return EXIT.failed;
  }
  ctx.stderr(agreementText(refused.event.agreement));
  if (how === 'terminal') {
    const yes = await ask(LICENCES_QUESTION);
    // An interrupt while asking (--run-workflow's, or --interactive's Ctrl-C) is said by its command.
    if (ctx.signal.aborted) return EXIT.interrupted;
    if (!yes) {
      ctx.stderr(LICENCES_NOT_AGREED_LINE);
      return EXIT.failed;
    }
  }
  return postAgreement(ctx, refused, how);
}

/**
 * R4's call, bounded by the stream idle bound: a 200 (agreed) or a 409 (the lists changed, or the file is invalid —
 * the repeat's refusal or failure then says so) repeats the action (undefined); any other answer, or none in time,
 * is printed and fails it.
 */
async function postAgreement(ctx: Ctx, refused: LicencesRefused, how: AgreementHow): Promise<number | undefined> {
  const signal = withTimeout(ctx.timing.streamIdleMs, ctx.signal);
  const body: LicencesRequest = { how, agreement: refused.event.agreement };
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(refused.daemon.port)}${Routes.licences}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${refused.daemon.credential}` },
      body: JSON.stringify(body),
      signal,
    });
    const text = await response.text();
    if (REPEATING_STATUSES.includes(response.status)) return undefined;
    ctx.stderr(daemonRefusedLine('refused the licence agreement', response.status, text));
    return EXIT.failed;
  } catch (error) {
    if (ctx.signal.aborted) return EXIT.interrupted;
    // Not interrupted, so its bound passed.
    if (signal.aborted) {
      ctx.stderr(`✗ the licence agreement: no answer in ${String(ctx.timing.streamIdleMs)} ms\n`);
      return EXIT.failed;
    }
    throw error;
  }
}
