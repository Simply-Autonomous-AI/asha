// The modeler_3d checker on the real manifold3d wheel (docs/plans/archive/nonneural-3d-modeler-removal.md R15; A18). The
// checker, modules/modeler_3d/checks/, and its csg lock stay after the retired team that used them, and the
// Neural 3D Modeler reuses them; its unit test runs export.py under Homebrew's Python against a stand-in for the
// wheel, so the real geometry is proved here, in the image the installer builds from that lock and checks/.
//
// No team is launched and no model is loaded. The image is built through the installer's own path: a throwaway
// TeamPack `checker_csg`, written to a temporary folder, holds checks/ and python/csg/ read byte for byte from
// modules/modeler_3d/, a one-member team and its never-launched recipe, every file listed with its sha256
// (writeModuleDir), and `./asha --install-module` in this suite's own home builds
// `asha-env-checker_csg-csg:<digest>` from python-base-3.14, the lock's wheels and checks/ — or finds that tag in
// colima and builds nothing. Its own repository name keeps the image clear of the prune of any real pack's tags.

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { envRepository, installedEnvDigest } from '../../src/daemon/python/env-image.js';
import { pythonEnv, pythonPackManifest, writeModuleDir } from '../helpers/modules.js';
import { REPO, agentSuite, type AgentSuite } from './support.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';

/** The throwaway pack's id: its environment image is `asha-env-checker_csg-csg`. */
const PACK = 'checker_csg';
/** The kept checker's folder, whose checks/ and python/csg/ the throwaway pack carries. */
const CHECKER = join(REPO, 'modules', 'modeler_3d');
/** The install's bound: the first on a machine downloads the lock's wheels and builds the image. */
const INSTALL_MS = 900_000;
/** One `docker run` of a driver: the container's start and every export it runs. */
const RUN_MS = 600_000;
/** `csg_run`'s own bound on one call (its timeoutMs): a detailed model's export must finish inside it. */
const CSG_RUN_BOUND_MS = 180_000;
/** The most a driver's stdout may hold: its JSON summary of every export it ran. */
const DRIVER_STDOUT_BYTES = 1_048_576;
/** The never-launched member's bounds, the writer recipe's it was copied from. */
const HOLDER_STARTUP_MS = 60_000;
const HOLDER_MESSAGE_MS = 300_000;
/** JSON files written as the repository writes them: two-space indent. */
const JSON_INDENT = 2;

let suite: AgentSuite;
let parent: string;
let pack: string;

/** Every file under `dir`, as paths relative to `base`, skipping Python's bytecode caches (never part of the pack). */
async function filesUnder(dir: string, base: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && !join(e.parentPath, e.name).split('/').includes('__pycache__'))
    .map((e) => relative(base, join(e.parentPath, e.name)));
}

/** The throwaway pack's files: the checker's checks/ and csg lock and licences, read as bytes, and its one member. */
async function packFiles(): Promise<Record<string, string | Buffer>> {
  const kept = [
    ...(await filesUnder(join(CHECKER, 'checks'), CHECKER)),
    'python/csg/requirements.lock',
    'python/csg/licences.json',
  ];
  const files: Record<string, string | Buffer> = Object.fromEntries(
    await Promise.all(kept.map(async (path) => [path, await readFile(join(CHECKER, path))] as const)),
  );
  files['team.json'] = `${JSON.stringify(
    {
      id: PACK,
      description: 'A throwaway pack that carries the modeler_3d checker, so the installer builds its csg image.',
      entry: 'holder',
      members: [{ name: 'holder', recipe: 'holder.json' }],
    },
    null,
    JSON_INDENT,
  )}\n`;
  // The writer's recipe of modules/suite_image_generation, its grants empty (it held none): the team must load for the
  // install, and this member is never launched.
  files['holder.json'] = `${JSON.stringify(
    {
      id: 'holder',
      image: 'default-image',
      description: 'Holds the pack; never launched.',
      prompt: 'Reply with one word.',
      model: 'qwen3-8b-q4_k_m',
      startupTimeoutMs: HOLDER_STARTUP_MS,
      messageTimeoutMs: HOLDER_MESSAGE_MS,
      chat: { temperature: 0 },
      tools: [],
      modules: [],
    },
    null,
    JSON_INDENT,
  )}\n`;
  return files;
}

beforeAll(async () => {
  suite = await agentSuite('csg-checker', 'main');
  parent = await mkdtemp(join(tmpdir(), 'asha-csg-checker-'));
  pack = await writeModuleDir(
    pythonPackManifest(PACK, [{ ...pythonEnv('csg', 'container'), limits: { memoryGiB: 4, cpus: 2 } }]),
    await packFiles(),
    parent,
  );
  const install = await suite.asha(['--install-module', `path=${pack}`, '--yes'], INSTALL_MS);
  expect(install.code, `${install.stdout}\n${install.stderr}`).toBe(0);
}, INSTALL_MS);

afterAll(async () => {
  await suite.finish();
  await rm(parent, { recursive: true, force: true });
});

/** The installed environment's image: `asha-env-checker_csg-csg:<the digest over the lock, its wheels and checks/>`. */
async function checkerImage(): Promise<string> {
  const digest = await installedEnvDigest(pack, 'python/csg/requirements.lock');
  return `${envRepository(PACK, 'csg')}:${digest.slice('sha256:'.length)}`;
}

/** Runs `driver` in the checker's image with no network, labelled as this suite's: its stdout. */
async function runDriver(driver: string): Promise<string> {
  const { stdout } = await promisify(execFile)(
    'docker',
    [
      'run',
      '--rm',
      '--network',
      'none',
      '--label',
      'asha.test=csg-checker',
      await checkerImage(),
      'python',
      '-I',
      '-B',
      '-c',
      driver,
    ],
    {
      env: { ...process.env, DOCKER_HOST: await ashaDockerHost(new ExecCommandRunner()) },
      timeout: RUN_MS,
      maxBuffer: DRIVER_STDOUT_BYTES,
    },
  );
  return stdout;
}

/** The driver the structural test runs inside the pack's installed environment image, against its baked-in checks: each
 * case's source through `export.py` as csg_run runs it, and for the composed case the shared volume of the exported
 * parts, read back from the 3MF into the real wheel (R26(d); A23(d)). */
const STRUCTURE_DRIVER = `
import json, os, subprocess, sys
import numpy
CHECKS = "/opt/asha/checks"
SPEC = {"name": "stacked", "units": "mm", "dims": {"x": 10, "y": 10, "z": 20}, "tolerance_mm": 0.5,
        "parts": [{"name": "body", "colour": "#ff0000", "material": "PLA", "description": "the lower part"},
                  {"name": "cap", "colour": "#00ff00", "material": "PETG", "description": "the upper part"}],
        "formats": ["step", "3mf"], "engines": ["geometry"]}
HEAD = "import manifold3d as m\\nM = m.Manifold\\ndef parts():\\n"
CASES = {
    "composed": "    return [('body', M.cube((10, 10, 10))), ('cap', M.sphere(4, 64).translate((5, 5, 12)))]\\n",
    "disconnected": "    return [('body', M.cube((10, 10, 10))), ('cap', M.cube((10, 10, 10)).translate((0, 0, 13)))]\\n",
    "buried": "    return [('body', M.cube((10, 10, 10))), ('cap', M.sphere(1, 32).translate((5, 5, 5)))]\\n",
    "pinched": "    b = m.CrossSection([[(0, 0), (20, 0), (20, 20), (10, 8), (0, 20)]]).extrude(5).smooth_out(60).refine(2)\\n"
               "    return [('body', b), ('cap', M.cube((20, 20, 5)).translate((0, 0, 5)))]\\n",
    # A 10 mm cube with a sealed 8 mm cavity, the cap on its top face: the trim keeps the cavity (R2-DESIGN-003).
    "hollow": "    b = M.cube((10, 10, 10)) - M.cube((8, 8, 8)).translate((1, 1, 1))\\n"
              "    return [('body', b), ('cap', M.cube((10, 10, 10)).translate((0, 0, 10)))]\\n",
    # The same hollow body, the cap a ball loose at the centre of its cavity, 2 mm from every wall.
    "rattle": "    b = M.cube((10, 10, 10)) - M.cube((8, 8, 8)).translate((1, 1, 1))\\n"
              "    return [('body', b), ('cap', M.sphere(2, 32).translate((5, 5, 5)))]\\n",
}
out = {}
for case, body in CASES.items():
    build = "/tmp/" + case + "/build-1"
    os.makedirs(build + "/candidates", exist_ok=True)
    with open(build + "/spec.json", "w") as handle:
        json.dump(SPEC, handle)
    run = subprocess.run([sys.executable, "-I", "-B", CHECKS + "/export.py", build + "/spec.json",
                          build + "/candidates/geometry/", HEAD + body], capture_output=True, text=True, timeout=170)
    out[case] = {"status": run.returncode, "stdout": run.stdout, "stderr": run.stderr}
    if case in ("composed", "hollow") and run.returncode == 0:
        sys.path.insert(0, CHECKS)
        import threemf
        import manifold3d as m
        solids = {}
        for name, rec in threemf.read(build + "/candidates/geometry/model.3mf").items():
            mesh = m.Mesh(vert_properties=numpy.array(rec["vertices"], dtype="float32"),
                          tri_verts=numpy.array(rec["triangles"], dtype="uint32"))
            solids[name] = m.Manifold(mesh)
        out[case]["shared_volume"] = round((solids["body"] ^ solids["cap"]).volume(), 6)
        out[case]["body_volume"] = round(solids["body"].volume(), 3)
        out[case]["cap_volume"] = round(solids["cap"].volume(), 3)
json.dump(out, sys.stdout)
`;

/** The six parts of the detailed model, in the spec's order: five limbs, then the body they overlap, listed last so
 * every pair of limbs — which never touch — is searched by the join test (the R26 code review's R1-DESIGN-001). */
const DETAILED_PARTS = ['arm-left', 'arm-right', 'leg-front', 'leg-back', 'head', 'body'];

/** Each limb's centre in the detailed model, in mm: 12 from the body's, overlapping it by 3 mm. */
const LIMB_AT: Readonly<Record<string, readonly [number, number, number]>> = {
  'arm-left': [-12, 0, 0],
  'arm-right': [12, 0, 0],
  'leg-front': [0, -12, 0],
  'leg-back': [0, 12, 0],
  head: [0, 0, 12],
};
/** How far out a limb `apart` moves, its centre 18 mm from the body's: 3 mm off its surface. */
const APART_SCALE = 1.5;

/** A detailed model through `export.py` in the image, timed: five 256-segment spheres of radius 5 at 12 mm from the
 * centre, each overlapping a 256-segment body sphere of radius 10 and none touching another (about 228,000 triangles
 * in all, under the 500,000 cap) — but each limb named in `apart` moved out to 18 mm, 3 mm off the body. Its 3MF only:
 * the STEP's decimation is not what this case times. */
function detailedDriver(apart: readonly string[]): string {
  const limbs = Object.entries(LIMB_AT).map(([name, at]) => {
    const [x, y, z] = apart.includes(name) ? at.map((c) => c * APART_SCALE) : at;
    return `('${name}', s(${String(x)}, ${String(y)}, ${String(z)}))`;
  });
  return `
import json, os, subprocess, sys, time
CHECKS = "/opt/asha/checks"
NAMES = ${JSON.stringify(DETAILED_PARTS)}
SPEC = {"name": "figure", "units": "mm", "dims": {"x": 44, "y": 44, "z": 32}, "tolerance_mm": 0.5,
        "parts": [{"name": n, "colour": "#%02x0000" % (40 * i), "material": "PLA", "description": "part " + n}
                  for i, n in enumerate(NAMES)],
        "formats": ["3mf"], "engines": ["geometry"]}
SOURCE = (
    "import manifold3d as m\\n"
    "M = m.Manifold\\n"
    "def parts():\\n"
    "    s = lambda x, y, z: M.sphere(5, 256).translate((x, y, z))\\n"
    "    return [${limbs.join(', ')}, ('body', M.sphere(10, 256))]\\n"
)
build = "/tmp/detailed/build-1"
os.makedirs(build + "/candidates", exist_ok=True)
with open(build + "/spec.json", "w") as handle:
    json.dump(SPEC, handle)
started = time.monotonic()
run = subprocess.run([sys.executable, "-I", "-B", CHECKS + "/export.py", build + "/spec.json",
                      build + "/candidates/geometry/", SOURCE], capture_output=True, text=True, timeout=190)
json.dump({"status": run.returncode, "stdout": run.stdout, "stderr": run.stderr,
           "ms": round((time.monotonic() - started) * 1000)}, sys.stdout)
`;
}

/** One detailed driver's result: the export's exit status, its output and how long it took. */
interface DetailedRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly ms: number;
}

describe('the exporter’s structural rules on the real wheel (docs/plans/archive/nonneural-3d-modeler.md R26(d); A23(d))', () => {
  it('the installed image trims overlaps and refuses floating, buried and pinched parts, each with its exact detail', async () => {
    const stdout = await runDriver(STRUCTURE_DRIVER);
    const glue = 'Every part must touch or overlap the part it attaches to';
    expect(JSON.parse(stdout)).toEqual({
      composed: {
        status: 0,
        stdout:
          'part body: 12 triangles (3mf)\npart cap: 1726 triangles (3mf)\nexported: /tmp/composed/build-1/candidates/geometry/\n',
        stderr: '',
        // The trim: the exported parts share no volume, and the cap lost the part of its sphere inside the body.
        shared_volume: 0,
        body_volume: 1000,
        cap_volume: 225.065,
      },
      disconnected: {
        status: 1,
        stdout: 'parts_disconnected\n',
        stderr: `the model is 2 separate groups, not one solid — cap: a piece 3.0 mm from the rest. ${glue}\n`,
      },
      buried: {
        status: 1,
        stdout: 'part_buried\n',
        stderr:
          'part cap: 0.0 % of it lies outside body, under 5 % — it is hidden inside it; move it out or make it larger\n',
      },
      pinched: {
        status: 1,
        stdout: 'pinched_surface\n',
        stderr:
          'part body: 15 of its 34 vertices share a position with another — the surface folds onto itself or meets another at only a point or an edge (smooth_out followed by refine folds a concave outline; parts that only graze each other leave such contacts): drop smooth_out, and make parts that meet overlap clearly\n',
      },
      // The hollow body exported with its cavity: its outer skin and the cavity's wall, 1,000 − 512 mm³ (the R26 code
      // review's R2-DESIGN-003; before, the trim dropped the wall and the body came out solid, 1,000 mm³).
      hollow: {
        status: 0,
        stdout:
          'part body: 24 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: /tmp/hollow/build-1/candidates/geometry/\n',
        stderr: '',
        shared_volume: 0,
        body_volume: 488,
        cap_volume: 1000,
      },
      // A ball loose in the cavity is apart from the shell around it by its gap to the cavity's wall (before, it was
      // joined to the body's outer skin at a gap of 0, and exported inside the solid body).
      rattle: {
        status: 1,
        stdout: 'parts_disconnected\n',
        stderr: `the model is 2 separate groups, not one solid — cap: a piece 2.0 mm from the rest. ${glue}\n`,
      },
    });
  }, 600_000);

  it('a detailed connected model of six parts, its limbs listed before the body, is exported within csg_run’s bound (the R26 code review’s R1-DESIGN-001)', async () => {
    const result = JSON.parse(await runDriver(detailedDriver([]))) as DetailedRun;
    // Before the fix the join test searched every pair of limbs over the whole model's diagonal, and the export ran
    // past its own 150 s bound (export_timeout); the join now searches only a little past the join gap.
    expect([result.status, result.stderr]).toEqual([0, '']);
    const lines = result.stdout.trimEnd().split('\n');
    expect(lines.at(-1)).toBe('exported: /tmp/detailed/build-1/candidates/geometry/');
    // One part's summary line: "part arm-left: 32768 triangles (3mf)" matches, "part body: 12 triangles (step)" does not.
    const counts = lines.slice(0, -1).map((line) => /^part ([a-z-]+): (\d+) triangles \(3mf\)$/.exec(line));
    expect(counts.map((m) => m?.[1])).toEqual(DETAILED_PARTS);
    const triangles = counts.map((m) => Number(m?.[2]));
    // Detailed: each limb keeps its 256-segment sphere's tens of thousands of triangles, the whole model under the cap.
    expect(triangles.every((n) => n >= 30_000)).toBe(true);
    const total = triangles.reduce((sum, n) => sum + n, 0);
    expect(total).toBeGreaterThan(180_000);
    expect(total).toBeLessThanOrEqual(500_000);
    expect(result.ms).toBeLessThan(CSG_RUN_BOUND_MS);
  }, 600_000);

  it.each([
    [['arm-left'], 'the model is 2 separate groups, not one solid — arm-left: a piece 3.0 mm from the rest'],
    [
      ['arm-left', 'arm-right'],
      'the model is 3 separate groups, not one solid — arm-left: a piece 3.0 mm from the rest; arm-right: a piece 3.0 mm from the rest',
    ],
  ])(
    'the detailed model with %j 3 mm off the body is parts_disconnected, naming each gap, within csg_run’s bound (the R26 code review’s R2-DESIGN-001)',
    async (apart, groups) => {
      const result = JSON.parse(await runDriver(detailedDriver(apart))) as DetailedRun;
      // Before the fix each apart limb's gap was searched over the whole model's diagonal: one limb took about 107 s,
      // two ran past the exporter's 150 s bound (export_timeout, no gap named). The search now doubles from 0.02 mm.
      expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({
        status: 1,
        stdout: 'parts_disconnected\n',
        stderr: `${groups}. Every part must touch or overlap the part it attaches to\n`,
      });
      expect(result.ms).toBeLessThan(CSG_RUN_BOUND_MS);
    },
    600_000,
  );
});
