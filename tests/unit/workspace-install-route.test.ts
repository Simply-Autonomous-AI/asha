// The coding team's install route's work (docs/plans/archive/coding-team.md R36, R35; A33's route half): who may ask, once a
// run, of a pack that lists its registries, with a body naming a manager of the two; the install itself injected.

import { describe, expect, it } from 'vitest';

import type { RepoAgent } from '../../src/daemon/repo/routes.js';
import { InstallRefused, type InstallTarget } from '../../src/daemon/workspace/install.js';
import {
  INSTALL_ASKED,
  INSTALL_NO_HOSTS,
  INSTALL_NO_RUN,
  INSTALL_STOPPED_RUN,
  InstallRoute,
  type InstallPlace,
} from '../../src/daemon/workspace/route.js';
import { NO_FOLDER } from '../../src/daemon/repo/routes.js';
import type { InstallAnswer, InstallRequest } from '../../src/shared/workspace.js';

const HOSTS = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
const RUN = '0123456789abcdef';
const OWNER = { kind: 'team', id: 'coding_team' } as const;
const DIRECTOR: RepoAgent = {
  container: 'asha-h-coding_team-director',
  gone: new AbortController().signal,
  held: [],
  folder: { owner: OWNER, path: '/Users/u/project' },
  run: RUN,
};
const PLACE: InstallPlace = {
  image: 'asha-coding-team-director:abc',
  workspace: `asha-h-run-${RUN}-workspace`,
  packages: `asha-h-run-${RUN}-packages`,
  hosts: HOSTS,
};
const BODY = { manager: 'npm', inputs: ['package.json', 'package-lock.json'], timeoutMs: 600_000 };
const ANSWER: InstallAnswer = {
  ok: true,
  fetch: { exit: 0, ms: 10, output: '', boundHit: false },
  build: { exit: 0, ms: 20, output: '', boundHit: false },
};

function rig(
  options: {
    readonly agents?: Readonly<Record<string, RepoAgent>>;
    readonly place?: InstallPlace;
    readonly install?: (target: InstallTarget, request: InstallRequest, signal: AbortSignal) => Promise<InstallAnswer>;
  } = {},
) {
  const installs: [InstallTarget, InstallRequest][] = [];
  const stops: [string, AbortController][] = [];
  const route = new InstallRoute({
    agent: (token) => (options.agents ?? { director: DIRECTOR })[token],
    place: (agent) => {
      expect(agent.run).toBe(RUN);
      return options.place ?? PLACE;
    },
    install: (target, request, signal) => {
      installs.push([target, request]);
      return options.install?.(target, request, signal) ?? Promise.resolve(ANSWER);
    },
    stop: (run, controller) => {
      stops.push([run, controller]);
      return Promise.resolve();
    },
  });
  return { route, installs, stops };
}

describe("the install route's work (coding-team R36, R35; A33)", () => {
  it("runs one install for the folder member's run, in its director's container, with the body's request", async () => {
    const r = rig();
    expect(await r.route.install('director', BODY)).toEqual(ANSWER);
    expect(r.installs).toEqual([
      [
        {
          run: RUN,
          director: 'asha-h-coding_team-director',
          image: 'asha-coding-team-director:abc',
          workspace: `asha-h-run-${RUN}-workspace`,
          packages: `asha-h-run-${RUN}-packages`,
          hosts: HOSTS,
        },
        BODY,
      ],
    ]);
  });

  it("refuses a model member's token, which holds no folder, and a folder agent of no workspace team", async () => {
    const analyst: RepoAgent = { ...DIRECTOR, container: 'asha-h-coding_team-analyst', folder: undefined };
    const single: RepoAgent = { ...DIRECTOR, run: undefined };
    const r = rig({ agents: { analyst, single } });
    expect(await r.route.install('analyst', BODY)).toEqual({ ok: false, reason: NO_FOLDER, detail: '' });
    expect(await r.route.install('single', BODY)).toEqual({ ok: false, reason: INSTALL_NO_RUN, detail: '' });
    expect(r.installs).toEqual([]);
  });

  it('refuses an install asked of a pack that lists no registry (R35)', async () => {
    const r = rig({ place: { ...PLACE, hosts: [] } });
    expect(await r.route.install('director', BODY)).toEqual({ ok: false, reason: INSTALL_NO_HOSTS, detail: '' });
    expect(r.installs).toEqual([]);
  });

  it('refuses a second install in one run, and takes a run forgotten once its team stopped anew', async () => {
    const r = rig();
    expect(await r.route.install('director', BODY)).toEqual(ANSWER);
    expect(await r.route.install('director', BODY)).toEqual({ ok: false, reason: INSTALL_ASKED, detail: '' });
    expect(r.installs).toHaveLength(1);
    r.route.forget(RUN);
    expect(await r.route.install('director', BODY)).toEqual(ANSWER);
    expect(r.installs).toHaveLength(2);
  });

  it('refuses a manager outside the two and a body that is not the request, neither counted as the run’s install', async () => {
    const r = rig();
    expect(await r.route.install('director', { ...BODY, manager: 'yarn' })).toEqual({
      ok: false,
      reason: 'the install request is refused: manager must be "npm" or "pip"',
      detail: '',
    });
    expect(await r.route.install('director', { ...BODY, argv: ['sh'] })).toEqual({
      ok: false,
      reason: 'the install request is refused: the body must be exactly {manager, inputs, timeoutMs}',
      detail: '',
    });
    expect(r.installs).toEqual([]);
    expect(await r.route.install('director', BODY)).toEqual(ANSWER);
  });

  it("answers the install's own refusal with its reason and detail, the run's install then taken", async () => {
    const r = rig({
      install: () => Promise.reject(new InstallRefused('package-lock.json is not a regular file', 'a link')),
    });
    expect(await r.route.install('director', BODY)).toEqual({
      ok: false,
      reason: 'package-lock.json is not a regular file',
      detail: 'a link',
    });
    expect(await r.route.install('director', BODY)).toEqual({ ok: false, reason: INSTALL_ASKED, detail: '' });
  });

  it('throws what is not a refusal, and a token no live agent holds, loudly', async () => {
    const r = rig({ install: () => Promise.reject(new Error('docker is gone')) });
    await expect(r.route.install('director', BODY)).rejects.toThrow('docker is gone');
    await expect(r.route.install('nobody', BODY)).rejects.toThrow('the install route from a token no live agent holds');
  });

  it("stops a run's install with its team: the install in flight given the controller stop aborts, a later request refused (R8)", async () => {
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    const r = rig({
      install: (_target, _request, given) => {
        signal = given;
        return new Promise((resolve) => {
          finish = () => {
            resolve(ANSWER);
          };
        });
      },
    });
    const asked = r.route.install('director', BODY);
    await Promise.resolve();
    await r.route.stop(RUN);
    expect(r.stops).toHaveLength(1);
    const [stopped, controller] = r.stops[0] ?? ['', new AbortController()];
    expect(stopped).toBe(RUN);
    expect(controller.signal).toBe(signal);
    finish();
    await asked;
    expect(await r.route.install('director', BODY)).toEqual({ ok: false, reason: INSTALL_STOPPED_RUN, detail: '' });
    // A run that never asked is stopped all the same: its controller made at the stop.
    await r.route.stop('feedfacefeedface');
    expect(r.stops.map(([run]) => run)).toEqual([RUN, 'feedfacefeedface']);
  });
});
