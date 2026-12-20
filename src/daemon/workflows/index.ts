// The workflows the daemon lists (docs/plans/archive/workflows.md R2): each folder of `workflows/` under the daemon's root,
// its `workflow.json` read and parsed at each request (src/shared/workflow.ts), its team looked up in the daemon's own
// definitions — a team it cannot launch, or a `to` naming none of that team's members, is the workflow's problem, said
// before any launch. A folder that holds no workflow is listed with its problem, never dropped (R1); a dot entry
// (Finder's .DS_Store) is no folder of workflows and is not listed. An installed release ships no workflows/ folder:
// `shipped` false, as it ships no demo pages.

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import type { ModuleManifest } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import { isHostPack } from '../modules/auto-install.js';
import {
  WORKFLOW_NAME,
  parseWorkflow,
  type Workflow,
  type WorkflowProblem,
  type WorkflowsResponse,
} from '../../shared/workflow.js';

export interface WorkflowSourceProps {
  /** The daemon's root: the workflows are under `workflows/` there. */
  readonly root: string;
  /**
   * The team's members' names, as a launch of it would bring them online; or why the daemon cannot launch it (its
   * pack not installed, its definition refused), as a string; or, while the boot installs its host pack, its members
   * and what to say of it (host-pack-auto-install R6).
   */
  readonly teamMembers: (team: string) => Promise<TeamMembers>;
}

/**
 * A team whose host pack the boot's second stage is installing (host-pack-auto-install R6): its members, as its
 * definition names them without the install, and the note its workflows are listed with. A launch of it waits for the
 * install (R3 there), so its workflows still run.
 */
interface TeamInstalling {
  readonly members: readonly string[];
  readonly installing: string;
}

/** The listing's answer for one team: its members; why it cannot be launched; or its members while it installs. */
export type TeamMembers = readonly string[] | string | TeamInstalling;

/**
 * One folder's workflow, or its problem (part of listWorkflows); or nothing, for the gate's own workflow when the
 * listing does not ask for all (R2: `?all=1`).
 */
async function workflowOf(
  props: WorkflowSourceProps,
  dir: string,
  name: string,
  all: boolean,
): Promise<Workflow | WorkflowProblem | undefined> {
  if (!WORKFLOW_NAME.test(name)) return { name, problem: `the folder's name must match ${String(WORKFLOW_NAME)}` };
  let text: string;
  try {
    text = await readFile(join(dir, name, 'workflow.json'), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { name, problem: 'it holds no workflow.json' };
    throw error;
  }
  const parsed = parseWorkflow(text);
  if (!parsed.ok) return { name, problem: parsed.problem };
  if (parsed.definition.gate === true && !all) return undefined;
  const { team, to } = parsed.definition;
  const answer = await props.teamMembers(team);
  if (typeof answer === 'string') return { name, problem: `team ${team}: ${answer}` };
  // While its host pack installs, `to` is checked against the members its definition names, which need no install.
  const members = 'installing' in answer ? answer.members : answer;
  // A launch brings each member online as `<member>-1` on a channel new to the daemon, which a run's always is (R3).
  const handles = members.map((m) => `${m}-1`);
  if (!handles.includes(to))
    return { name, problem: `to: ${to} is none of team ${team}'s members (${handles.join(', ')})` };
  if ('installing' in answer) return { name, ...parsed.definition, installing: `team ${team}: ${answer.installing}` };
  return { name, ...parsed.definition };
}

/**
 * Every folder of workflows/, in code-unit order; `{shipped: false, workflows: []}` with no workflows/ folder (R2).
 * A workflow marked `gate` is left out unless `all`: it exists for the gate's runs, not to be offered to a user.
 */
export async function listWorkflows(props: WorkflowSourceProps, all = false): Promise<WorkflowsResponse> {
  const dir = join(props.root, 'workflows');
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => !n.startsWith('.')).sort(byCodeUnit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { shipped: false, workflows: [] };
    throw error;
  }
  const workflows: (Workflow | WorkflowProblem)[] = [];
  for (const name of names) {
    const entry = await workflowOf(props, dir, name, all);
    if (entry !== undefined) workflows.push(entry);
  }
  return { shipped: true, workflows };
}

export interface InstalledTeamProps {
  /** The daemon's root, against which a tree pack's folder is named in the install command. */
  readonly root: string;
  /** The packs the definitions resolve teams from, installed or not: a pack's team id is the pack's id. */
  readonly packs: readonly { readonly id: string; readonly dir: string; readonly manifest: ModuleManifest }[];
  /** Whether the daemon's launches act on the pack as installed (compose's moduleSources, read at each request). */
  readonly installed: (id: string) => boolean;
  /** Whether the boot's host-pack stage is still running (host-pack-auto-install R6): the listing never waits for it. */
  readonly installing: () => boolean;
  /** A pack's failure at the boot's latest install of it (R5 there), undefined when none. */
  readonly installFailure: (id: string) => Error | undefined;
  /** The definitions' answer, which names a tree pack's members whether or not it is installed. */
  readonly teamMembers: (team: string) => Promise<readonly string[] | string>;
}

/**
 * The listing's `teamMembers` (R2: "its pack not installed … MUST be listed as the problem"): a pack with a `host`
 * environment, which the boot installs in its second stage and which never acts as installed from the tree, answers
 * its failure when the boot's latest install of it failed (R5 there), an earlier copy installed or not, since every
 * launch of it is then refused (the code review's R1-DESIGN-001); else, until it is installed, its state: while that
 * stage runs, the definitions' members and the note that it is being installed, the listing never waiting for it and
 * its workflows still runnable, since a run is a launch, which waits for the stage (host-pack-auto-install R6, R3; the
 * studio's wf-t2i-a of 2026-11-05: a fresh daemon's run was refused as a problem, exit 1 after 2.7 s); else not
 * installed, naming the install command. Every other team, and an installed host pack, is the definitions' answer.
 * (The code review of text-to-image step 4, R1-DESIGN-005: the listing asked the definitions alone, which resolve
 * every tree pack, so the Image Generation workflow listed as runnable and failed at its launch.)
 */
export function installedTeamMembers(props: InstalledTeamProps): (team: string) => Promise<TeamMembers> {
  return async (team) => {
    const pack = props.packs.find((p) => p.id === team);
    if (pack === undefined || !isHostPack(pack.manifest)) return props.teamMembers(team);
    // The failure first: an earlier copy left installed by a failed reinstall is refused at every launch (launch.ts).
    const failure = props.installFailure(pack.id);
    if (failure === undefined && props.installed(pack.id)) return props.teamMembers(team);
    const command = `asha --install-module path=${relative(props.root, pack.dir)} --yes`;
    if (failure !== undefined)
      return `its pack ${pack.id} could not be installed: ${failure.message}: ${command} installs it (docs/plans/archive/host-pack-auto-install.md R5)`;
    if (!props.installing()) return `its pack ${pack.id} is not installed: ${command} installs it`;
    const members = await props.teamMembers(team);
    // A definition refused is the team's problem, installing or not: no launch of it would start.
    if (typeof members === 'string') return members;
    return {
      members,
      installing: `its pack ${pack.id} is being installed: the daemon's start is building its venv and downloading its models (docs/plans/archive/host-pack-auto-install.md R6)`,
    };
  };
}
