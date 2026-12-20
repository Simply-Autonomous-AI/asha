// The boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md) over the repository's own Image Generation pack
// and workflow: GET /v1/workflows answers while the host packs' stage is held (host-pack-auto-install R6, A7).
// Shipped with the image_generation pack from 0.2.11 (docs/plans/archive/oss-release.md R2, R12; until then an internal
// twin, its subject the pack the export left out); the boot's other cases are in boot-module-ensure.test.ts.

import { cp, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModuleServicesProps } from '../../src/daemon/modules/index.js';
import type { EnsureTreeModulesProps } from '../../src/daemon/modules/auto-install.js';
import { STOPPED, doubles, startedDaemon } from '../helpers/boot-ensure-daemon.js';

/**
 * The ensure, controlled: each boot's call recorded, and the host packs' stage held (host-pack-auto-install R3) until
 * the test releases it, its progress line sent before it waits; the first stage installs the tree's ToolModule.
 */
const ensure = vi.hoisted((): { calls: EnsureTreeModulesProps[]; holdHosts: Promise<void> | undefined } => ({
  calls: [],
  holdHosts: undefined,
}));

vi.mock('../../src/daemon/modules/auto-install.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/modules/auto-install.js')>();
  return {
    ...actual,
    ensureTreeModules: async (props: EnsureTreeModulesProps) => {
      ensure.calls.push(props);
      if (props.which === 'hosts') {
        if (ensure.holdHosts !== undefined) await ensure.holdHosts;
        props.io.progress('› python h: building its venv\n');
        return { installed: [], unchanged: [], failed: [] };
      }
      props.io.progress("module fixture_tool: not installed; installing the repository's copy\n");
      return { installed: ['fixture_tool'], unchanged: [], failed: [] };
    },
  };
});

/** What compose.ts handed createModuleServices: the boot's own decisions, captured for the tests to read. */
const built = vi.hoisted(() => ({ moduleServices: [] as ModuleServicesProps[] }));

vi.mock('../../src/daemon/modules/index.js', async (original) => {
  const actual = await original<typeof import('../../src/daemon/modules/index.js')>();
  return {
    ...actual,
    createModuleServices: (props: ModuleServicesProps) => {
      built.moduleServices.push(props);
      return actual.createModuleServices(props);
    },
  };
});

afterEach(() => {
  ensure.calls.length = 0;
  ensure.holdHosts = undefined;
  built.moduleServices.length = 0;
});

/** A daemon over the fakes (tests/helpers/boot-ensure-daemon.ts), its module services the ones the boot built. */
const started = (tree?: (root: string) => Promise<void>) => startedDaemon(() => built.moduleServices.at(-1), tree);

describe("the boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md)", () => {
  it("GET /v1/workflows answers at once while the host packs' stage is held, the Image Generation workflow listed whole, runnable, its pack being installed; after it, a problem (host-pack-auto-install R6, A7)", async () => {
    let release!: () => void;
    ensure.holdHosts = new Promise<void>((resolve) => (release = resolve));
    // The repository's own Image Generation pack and workflow, as the tree ships them.
    const repo = join(import.meta.dirname, '../..');
    const u = await started(async (root) => {
      await cp(join(repo, 'modules', 'image_generation'), join(root, 'modules', 'image_generation'), {
        recursive: true,
      });
      await cp(join(repo, 'workflows', 'image-generation'), join(root, 'workflows', 'image-generation'), {
        recursive: true,
      });
    });
    const listed = async (): Promise<unknown> => {
      const answer = await u.api('/v1/workflows');
      return [answer.status, await answer.json()];
    };
    try {
      // The first stage settled and the second begun, and held: the listing answers all the same, never waiting —
      // the workflow whole, its `to` checked against the pack's own team file, and runnable: a run is a launch, which
      // waits for the stage (R3; the studio's wf-t2i-a of 2026-11-05 was refused here as a problem).
      await u.services.ensured?.([]);
      expect(ensure.calls.map((c) => c.which)).toEqual(['others', 'hosts']);
      const definition = JSON.parse(
        await readFile(join(repo, 'workflows', 'image-generation', 'workflow.json'), 'utf8'),
      ) as Record<string, unknown>;
      expect(await listed()).toEqual([
        200,
        {
          shipped: true,
          workflows: [
            {
              name: 'image-generation',
              end: 'stop',
              ...definition,
              installing:
                "team image_generation: its pack image_generation is being installed: the daemon's start is building its venv and downloading its models (docs/plans/archive/host-pack-auto-install.md R6)",
            },
          ],
        },
      ]);
      expect([definition['team'], definition['to']]).toEqual(['image_generation', 'director-1']);
      // Released, the stage settles having installed nothing (the fake's): the pack is no longer being installed.
      release();
      await u.daemon.bootEnsured;
      expect(await listed()).toEqual([
        200,
        {
          shipped: true,
          workflows: [
            {
              name: 'image-generation',
              problem:
                'team image_generation: its pack image_generation is not installed: asha --install-module path=modules/image_generation --yes installs it',
            },
          ],
        },
      ]);
    } finally {
      release();
      await u.daemon.stop();
    }
    expect(doubles(u)).toEqual(STOPPED);
  });
});
