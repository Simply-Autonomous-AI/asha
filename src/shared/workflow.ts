// A workflow's definition and its listing (docs/plans/archive/workflows.md R1, R2): one folder `workflows/<name>/` under the
// daemon's root holding `workflow.json`, a closed object naming one team, the member addressed and one prompt, and
// how the run ends. Parsed here as data — the daemon's listing, the CLI and the portal share the types — and a fault
// is a problem naming the first one, in the order title, team, to, prompt, end, never a dropped folder. Each run is on
// a channel of its own, `<name>-<8 hex>`, its suffix random: two runs never share one, and each run's saved files are
// under a folder of its own (R3).

import { NAME_PATTERN } from './protocol.js';

/** A workflow's folder name: its channel `<name>-<8 hex>` fits NAME_PATTERN's 32 characters (R1). */
export const WORKFLOW_NAME = /^[a-z][a-z0-9-]{0,22}$/;
/**
 * A team pack's id: modules.ts's MODULE_ID_PATTERN, which the portal's build cannot import (modules.ts uses Node's
 * Buffer), so copied here, the two held equal by tests/unit/workflows.test.ts.
 */
export const PACK_ID = /^[a-z][a-z0-9_]{0,31}$/;
/** A team's id: a folder team's (`teams/<id>`, NAME_PATTERN, hyphens) or a pack's (PACK_ID, underscores) (R1). */
const WORKFLOW_TEAM = /^(?:[a-z][a-z0-9-]{0,31}|[a-z][a-z0-9_]{0,31})$/;
const TITLE_MAX = 80;
const PROMPT_MAX = 4000;
/** `\uXXXX-\uYYYY`, for a character class built from code points rather than control characters in a literal. */
const range = (start: number, end: number): string =>
  `\\u${start.toString(16).padStart(4, '0')}-\\u${end.toString(16).padStart(4, '0')}`;
/** Every C0 and C1 control character and DEL but line feed and tab (R1). */
const CONTROL = new RegExp(`[${range(0x00, 0x08)}${range(0x0b, 0x1f)}${range(0x7f, 0x9f)}]`);

/** v1-0's end (1), the default, or (3) (R1). */
type WorkflowEnd = 'stop' | 'stay';

/** What `workflow.json` holds, parsed (R1). */
interface WorkflowDefinition {
  readonly title: string;
  readonly team: string;
  readonly to: string;
  readonly prompt: string;
  readonly end: WorkflowEnd;
  /** `true` for the gate's own workflow: runnable by name, but not offered in a listing unless one asks for all (R2). */
  readonly gate?: true;
}

/**
 * One listed workflow (R2): its definition and its name; and, while the boot installs its team's host pack, what to
 * say of it (`team <team>: its pack <id> is being installed: …`) — still runnable, since a run is a launch, which
 * waits for that install (docs/plans/archive/host-pack-auto-install.md R6, R3).
 */
export interface Workflow extends WorkflowDefinition {
  readonly name: string;
  readonly installing?: string;
}

/** A folder that does not hold a workflow, and why (R1). */
export interface WorkflowProblem {
  readonly name: string;
  readonly problem: string;
}

/** `GET /v1/workflows` (R2): `shipped` false, and none, when the root holds no `workflows/` folder. */
export interface WorkflowsResponse {
  readonly shipped: boolean;
  readonly workflows: readonly (Workflow | WorkflowProblem)[];
}

const KEYS = ['title', 'team', 'to', 'prompt', 'end', 'gate'] as const;

/** A string field's fault, or undefined (part of parseWorkflow). */
function stringFault(value: unknown, key: string, max: number): string | undefined {
  if (typeof value !== 'string') return `${key}: must be a string`;
  if (value === '') return `${key}: must not be empty`;
  if (value.length > max) return `${key}: is ${String(value.length)} characters, over ${String(max)}`;
  return undefined;
}

/** The first fault of the closed object's keys (part of parseWorkflow). */
function keysFault(body: Readonly<Record<string, unknown>>): string | undefined {
  const extra = Object.keys(body).filter((k) => !(KEYS as readonly string[]).includes(k));
  if (extra.length > 0) return `unknown key(s): ${extra.join(', ')}`;
  const missing = KEYS.filter((k) => k !== 'end' && k !== 'gate' && !(k in body));
  return missing.length > 0 ? `missing key(s): ${missing.join(', ')}` : undefined;
}

/** `workflow.json` parsed (R1): its definition, or its first fault. */
export type ParsedWorkflow =
  { readonly ok: true; readonly definition: WorkflowDefinition } | { readonly ok: false; readonly problem: string };

const refused = (problem: string): ParsedWorkflow => ({ ok: false, problem });

/** `workflow.json`'s text, parsed; or its first fault (R1). */
export function parseWorkflow(text: string): ParsedWorkflow {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    return refused(`workflow.json is not JSON: ${(error as Error).message}`);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return refused('workflow.json must hold an object');
  const record = body as Readonly<Record<string, unknown>>;
  const { title, team, to, prompt, end, gate } = record;
  const fault =
    keysFault(record) ??
    stringFault(title, 'title', TITLE_MAX) ??
    (typeof team === 'string' && WORKFLOW_TEAM.test(team)
      ? undefined
      : `team: must be a team's id, a folder's (${String(NAME_PATTERN)}) or a pack's (${String(PACK_ID)})`) ??
    (typeof to === 'string' && NAME_PATTERN.test(to) ? undefined : `to: must match ${String(NAME_PATTERN)}`) ??
    stringFault(prompt, 'prompt', PROMPT_MAX) ??
    (CONTROL.test(prompt as string) ? 'prompt: holds a control character other than line feed and tab' : undefined) ??
    (end === undefined || end === 'stop' || end === 'stay' ? undefined : 'end: must be "stop" or "stay"') ??
    (gate === undefined || gate === true ? undefined : 'gate: must be true when present');
  if (fault !== undefined) return refused(fault);
  const definition: WorkflowDefinition = {
    title: title as string,
    team: team as string,
    to: to as string,
    prompt: prompt as string,
    end: (end ?? 'stop') as WorkflowEnd,
    ...(gate === true ? { gate: true } : {}),
  };
  return { ok: true, definition };
}

/** Whether a listed entry is a workflow, not a problem. */
export function isWorkflow(entry: Workflow | WorkflowProblem): entry is Workflow {
  return !('problem' in entry);
}

/** A run's own channel (R3): `<name>-` and four random bytes in hex, from the caller's random source. */
export function workflowChannel(name: string, random: Uint8Array): string {
  if (random.length !== 4)
    throw new RangeError(`a workflow channel takes 4 random bytes, not ${String(random.length)}`);
  return `${name}-${[...random].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * What a run says, the CLI and the portal alike, when its team's host pack is still being installed: the run goes on,
 * its launch waiting for the install (docs/plans/archive/host-pack-auto-install.md R6, R3).
 */
export function workflowInstallingLine(name: string, installing: string): string {
  return `workflow ${name}: ${installing}; its launch waits for the install`;
}

/** R3's line for a run whose team is left online: under `end: "stay"`, or when the team asked the user a question. */
export function workflowStaysLine(channel: string, asked: boolean): string {
  const why = asked ? ' to hear your answer' : '';
  return `its agents stay online on channel ${channel}${why}; asha --stop channel=${channel} ends them\n`;
}
