// The modeler_3d checker's Python under Homebrew's interpreter (docs/plans/archive/nonneural-3d-modeler.md A13, A14):
// check.py over the committed fixtures, one per defect code of R17 and one per rule sharing a code, each
// failing with exactly its code and no other; publish.py's refusals. That interpreter is a prerequisite of
// the unit suite on every machine, beside gitleaks (rules/gate-and-tests.md): the failure names the
// install, never a skip.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { fileNameProblem } from '../../src/shared/files.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { resolvePluginPath } from '../../src/daemon/modules/paths.js';
import { hostPython314 } from '../helpers/host-platform.js';

const REPO = join(import.meta.dirname, '..', '..');
const CHECKS = join(REPO, 'modules', 'modeler_3d', 'checks');
const PYTHON = hostPython314();

/** The committed good cube's report, as check.py writes it under the good spec: its bboxes, triangles and file sizes. */
const GOOD_REPORT = {
  ok: true,
  defects: [],
  measures: {
    bbox_3mf: [
      [0, 0, 0],
      [10, 10, 20],
    ],
    bbox_step: [
      [0, 0, 0],
      [10, 10, 20],
    ],
    triangles: 24,
    // The committed fixture files' sizes (wc -c modules/modeler_3d/checks/fixtures/good/*).
    bytes: { 'candidate.json': 212, 'model.3mf': 1291, 'model.step': 17730, 'spec.json': 469 },
  },
};
/** The not_watertight fixture's missing triangle, as check.py names its three open edges. */
const OPEN_EDGES = {
  code: 'not_watertight',
  detail: "body: [('4-7', 1), ('3-7', 1), ('3-4', 1)] — every undirected edge must be in exactly 2 triangles",
};
/** The bbox fixture's 12 mm x axis against the good spec's 10 ± 0.5. */
const WIDE_X = { code: 'bbox', detail: "axis x: the bbox is 12.000, over the spec's 10.000 + 0.5" };
/** A bounding box from the origin to (`x`, 10, `z`): every fixture's parts stand on the origin. */
const box = (z: number, x = 10) => [
  [0, 0, 0],
  [x, 10, z],
];
/** The file sizes of a fixture with no STEP (spec.json 457 bytes, candidate.json 191) and its 3MF of `model3mf` bytes. */
const meshOnly = (model3mf: number) => ({ 'candidate.json': 191, 'model.3mf': model3mf, 'spec.json': 457 });
/** The good cube's files, which most STEP fixtures copy but for the one file each breaks. */
const GOOD_BYTES = GOOD_REPORT.measures.bytes;
/** A failing report: `defects` in order, and its measures. */
const failing = (
  defects: readonly { code: string; detail: string }[],
  bbox3mf: unknown,
  bboxStep: unknown,
  triangles: number,
  bytes: Readonly<Record<string, number>>,
) => ({ ok: false, defects, measures: { bbox_3mf: bbox3mf, bbox_step: bboxStep, triangles, bytes } });
const defect = (code: string, detail: string) => ({ code, detail });

/**
 * The committed fixture set: the folder's name → the whole report check.py writes for it under its own spec — each
 * defect's code and detail in order, and the measures (wc -c of each fixture's files; run on 2026-10-27).
 */
const FIXTURES: Readonly<
  Record<string, { ok: boolean; defects: readonly { code: string; detail: string }[]; measures?: unknown }>
> = {
  good: GOOD_REPORT,
  // R24(c): a three-part object whose parts are placed relative to each other passes beside the good cube.
  composed: {
    ok: true,
    defects: [],
    measures: {
      bbox_3mf: [
        [-10, 0, 0],
        [20, 10, 10],
      ],
      bbox_step: [
        [-10, 0, 0],
        [20, 10, 10],
      ],
      triangles: 36,
      bytes: { 'candidate.json': 212, 'model.3mf': 1379, 'model.step': 26_241, 'spec.json': 605 },
    },
  },
  // R24(c): the brick — both parts pinned at the origin — and the same part placed twice.
  parts_coincident: failing(
    [
      defect(
        'parts_coincident',
        "every part starts at the union's minimum corner [0.0, 0.0, 0.0]: the parts are piled at one corner instead of being placed relative to each other — a brick",
      ),
    ],
    box(10),
    box(10),
    24,
    { 'candidate.json': 212, 'model.3mf': 1275, 'model.step': 17_716, 'spec.json': 467 },
  ),
  parts_identical: failing(
    [defect('parts_coincident', 'cap and extra have identical bounding boxes: the same part is placed twice')],
    box(10, 20),
    box(10, 20),
    36,
    { 'candidate.json': 212, 'model.3mf': 1378, 'model.step': 26_193, 'spec.json': 590 },
  ),
  bad_3mf: failing([defect('bad_3mf', 'not a zip: File is not a zip file')], null, box(20), 0, {
    ...GOOD_BYTES,
    'candidate.json': 211,
    'model.3mf': 17,
  }),
  missing_part: failing(
    [defect('missing_part', "the spec's part cap has no 3MF object")],
    box(10),
    null,
    12,
    meshOnly(1173),
  ),
  unknown_part: failing(
    [defect('unknown_part', 'the 3MF object extra is not a spec part')],
    box(20),
    null,
    36,
    meshOnly(1389),
  ),
  wrong_colour: failing(
    [defect('wrong_colour', "cap is #0000ff, the spec's is #00ff00")],
    box(20),
    null,
    24,
    meshOnly(1291),
  ),
  not_watertight: failing([OPEN_EDGES], box(20), null, 23, meshOnly(1285)),
  bad_winding: failing(
    [defect('bad_winding', 'body: the directed edge 0->1 is not matched by 1->0 exactly once')],
    box(20),
    null,
    24,
    meshOnly(1298),
  ),
  // R17 (d)'s volume rule alone (code review round 17, R17-COVERAGE-001): body's every triangle reversed, in the 3MF
  // and the STEP, so every edge still pairs once each way and only the signed volume is wrong.
  inside_out: failing(
    [defect('bad_winding', 'body: the signed volume is -1000.000, not positive')],
    box(20),
    box(20),
    24,
    { ...GOOD_BYTES, 'model.3mf': 1301, 'model.step': 17_744 },
  ),
  bbox: failing([WIDE_X], box(20, 12), null, 24, meshOnly(1296)),
  bad_step: failing([defect('bad_step', 'list index out of range')], box(20), null, 24, {
    ...GOOD_BYTES,
    'model.step': 42,
  }),
  step_parts: failing(
    [
      defect('step_parts', 'no PRODUCT named cap'),
      defect('step_parts', 'the file holds 1 MANIFOLD_SOLID_BREPs for 2 spec parts'),
    ],
    box(20),
    box(10),
    24,
    { ...GOOD_BYTES, 'model.step': 9271 },
  ),
  step_open_shell: failing(
    [
      defect('step_open_shell', 'body: EDGE_CURVE #26 is referenced 3 time(s), orientations [True, False, False]'),
      defect('step_open_shell', 'body: EDGE_CURVE #33 is referenced 1 time(s), orientations [True]'),
    ],
    box(20),
    box(20),
    24,
    GOOD_BYTES,
  ),
  step_bbox: failing(
    [defect('step_bbox', "body: axis z bbox 0.900..10.900 against the 3MF's 0.000..10.000")],
    box(20),
    [
      [0, 0, 0.9],
      [10, 10, 20],
    ],
    24,
    GOOD_BYTES,
  ),
  step_colour: failing(
    [defect('step_colour', "cap: COLOUR_RGB [0, 255, 102] against the spec's [0, 255, 0]")],
    box(20),
    box(20),
    24,
    GOOD_BYTES,
  ),
  candidate_json: failing(
    [defect('candidate_json', "triangles 99 is not the 3MF's 24")],
    box(20),
    box(20),
    24,
    GOOD_BYTES,
  ),
  // R17 (h)'s files rule alone (R17-COVERAGE-001): the good candidate, its candidate.json leaving out model.step.
  candidate_files: failing(
    [
      defect(
        'candidate_json',
        "files ['candidate.json', 'model.3mf', 'spec.json'] is not exactly the folder's ['candidate.json', 'model.3mf', 'model.step', 'spec.json']",
      ),
    ],
    box(20),
    box(20),
    24,
    { ...GOOD_BYTES, 'candidate.json': 194 },
  ),
  materials_single: failing(
    [defect('materials_single', 'materials is single, but the spec has 2 colours and 2 materials')],
    box(20),
    box(20),
    24,
    { ...GOOD_BYTES, 'candidate.json': 213 },
  ),
  // file_too_large and step_too_detailed are tests/unit/modeler-3d-checks-tree.test.ts's, an internal twin: each
  // fixture holds a file over the public export's 5 MB (oss-release R12, R16), which the published tree leaves out.
};

/** The bound on one checker run: its spawn's, and the test's around it. */
const CHECK_TIMEOUT_MS = 120_000;
/** One pack script's run: check.py exits 1 on a failing candidate, so the status comes back, not a throw. */
const run = (script: string, args: readonly string[]): { status: number; stdout: string; stderr: string } => {
  const out = spawnSync(PYTHON, ['-I', '-B', join(CHECKS, script), ...args], {
    encoding: 'utf8',
    timeout: CHECK_TIMEOUT_MS,
  });
  if (out.error !== undefined) throw out.error;
  return { status: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
};

/** Every scratch directory the tests made, removed once the file's tests have run. */
const scratchDirs: string[] = [];
afterAll(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
/** A fresh scratch directory named `asha-<prefix>-…`, removed after the file's tests. */
const scratch = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `asha-${prefix}-`));
  scratchDirs.push(dir);
  return dir;
};
/** A scratch directory for a test's candidate folders. */
const tempDir = (): { path: string } => ({ path: scratch('modeler') });

describe('the modeler_3d checker over the committed fixtures (docs/plans/archive/nonneural-3d-modeler.md R17; A13)', () => {
  it('python3.14 is present (brew install python@3.14)', () => {
    expect(
      existsSync(PYTHON),
      `${PYTHON} is missing: the unit suite needs Homebrew's python@3.14 (brew install python@3.14; rules/gate-and-tests.md)`,
    ).toBe(true);
  });

  it('numpy and Pillow import under the isolated interpreter (brew install numpy pillow)', () => {
    // The pack's rasterizer and preparer import both, and `-I` ignores the user site: a pip --user install is
    // not enough, and the failure must name the formulae, never surface as a bare ModuleNotFoundError.
    const probe = spawnSync(PYTHON, ['-I', '-B', '-c', 'import numpy, PIL'], { encoding: 'utf8', timeout: 30_000 });
    expect(
      probe.status,
      `numpy and Pillow must be importable by ${PYTHON} -I (brew install numpy pillow; rules/gate-and-tests.md): ${probe.stderr}`,
    ).toBe(0);
  });

  it('the pack’s own Python compiles under the interpreter that runs it', () => {
    expect(
      () =>
        execFileSync(
          PYTHON,
          [
            '-I',
            '-B',
            '-c',
            "import sys; [compile(open(f, 'rb').read(), f, 'exec') for f in sys.argv[1:]]",
            join(CHECKS, 'threemf.py'),
            join(CHECKS, 'step21.py'),
            join(CHECKS, 'check.py'),
            join(CHECKS, 'fixtures.py'),
            join(CHECKS, 'export.py'),
            join(CHECKS, 'prepare.py'),
            join(CHECKS, 'raster.py'),
          ],
          { timeout: 30_000 },
        ),
      'checks/*.py must compile',
    ).not.toThrow();
  });

  for (const [name, report] of Object.entries(FIXTURES)) {
    it(
      report.ok
        ? 'the perfect two-part cube passes, its whole report exact'
        : `the ${name} fixture fails with exactly its defects, each detail and the measures exact, and nothing on stderr`,
      () => {
        const folder = join(CHECKS, 'fixtures', name);
        const out = run('check.py', [folder, join(folder, 'spec.json')]);
        expect([out.status, out.stderr]).toEqual([report.ok ? 0 : 1, '']);
        expect(JSON.parse(out.stdout)).toEqual(report);
      },
      // The checker's own spawn bound (`run`, CHECK_TIMEOUT_MS): a fixture's check is real Python work, 2.4 s alone
      // and 5.1 s beside the full suite's eight workers (2026-11-03), so vitest's default 5 s failed it at random.
      CHECK_TIMEOUT_MS,
    );
  }
});

const sha256Of = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');

/** Every file under `dir`, relative, in code-unit order. */
function treeOf(dir: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[]).map((p) => p.split('\\').join('/')).sort(byCodeUnit);
}

const ROOT_SPEC = {
  name: 'two-part bracket',
  units: 'mm',
  dims: { x: 10, y: 10, z: 20 },
  tolerance_mm: 0.5,
  parts: [
    { name: 'body', colour: '#ff0000', material: 'PLA', description: 'the lower cube' },
    { name: 'cap', colour: '#00ff00', material: 'PETG', description: 'the upper cube' },
  ],
  formats: ['step', '3mf'],
  engines: ['geometry'],
};

describe('only publish writes the channel root (docs/plans/archive/nonneural-3d-modeler.md R16, corrected 2026-10-26)', () => {
  // A write path is the model's argument, and the channel root is where reply_with_files returns a file from: a
  // command that wrote there would put an uncertified file in a member's reach. Every command but publish writes
  // inside one build's folder, and its script refuses any other folder before writing (checks/folders.py).
  it('each container script refuses its write path at the channel root, exit 1, and writes nothing', () => {
    const dir = tempDir();
    const channel = join(dir.path, 'channel');
    mkdirSync(join(channel, 'build-1', 'candidates'), { recursive: true });
    const spec = join(channel, 'build-1', 'spec.json');
    writeFileSync(spec, JSON.stringify(ROOT_SPEC));
    const before = treeOf(channel);
    const BUILD = 'is not a build folder /channel/build-<n>/';
    const CANDIDATE = 'is not a candidate folder /channel/build-<n>/candidates/<member>/';
    const REVIEW = 'is not a review folder /channel/build-<n>/review/';
    const cases: readonly [string, readonly string[], string][] = [
      ['spec.py', [channel, JSON.stringify(ROOT_SPEC)], `build: ${channel} ${BUILD}`],
      ['export.py', [spec, channel, 'def parts():\n    return []\n'], `out: ${channel} ${CANDIDATE}`],
      ['prepare.py', [spec, join(channel, 'build-1', 'candidates'), channel], `review: ${channel} ${REVIEW}`],
      [
        'fixtures.py',
        ['--candidate', channel, join(channel, 'candidates', 'fixture-bad')],
        `build: ${channel} ${BUILD}`,
      ],
    ];
    for (const [script, args, why] of cases) {
      expect(run(script, args), `${script} ${args[0] ?? ''}`).toEqual({
        status: 1,
        stdout: `invalid: ${why}\n`,
        stderr: '',
      });
      expect(treeOf(channel), script).toEqual(before);
    }
  });

  it('a write path of the right shape elsewhere is refused too: a candidate folder not under candidates/, a review not in a build', () => {
    const dir = tempDir();
    const spec = join(dir.path, 'build-1', 'spec.json');
    mkdirSync(join(dir.path, 'build-1'));
    writeFileSync(spec, JSON.stringify(ROOT_SPEC));
    const before = treeOf(dir.path);
    const refused = (stdout: string) => ({ status: 1, stdout, stderr: '' });
    expect(run('export.py', [spec, join(dir.path, 'build-1', 'geometry'), 'x'])).toEqual(
      refused(
        `invalid: out: ${join(dir.path, 'build-1', 'geometry')} is not a candidate folder /channel/build-<n>/candidates/<member>/\n`,
      ),
    );
    expect(run('prepare.py', [spec, join(dir.path, 'build-1', 'candidates'), join(dir.path, 'review')])).toEqual(
      refused(`invalid: review: ${join(dir.path, 'review')} is not a review folder /channel/build-<n>/review/\n`),
    );
    expect(run('spec.py', [join(dir.path, 'build-0'), JSON.stringify(ROOT_SPEC)])).toEqual(
      refused(`invalid: build: ${join(dir.path, 'build-0')} is not a build folder /channel/build-<n>/\n`),
    );
    // Each refused before writing: the tree is as it was.
    expect(treeOf(dir.path)).toEqual(before);
  });
});

describe('the exporter’s refusals that need no image (docs/plans/archive/nonneural-3d-modeler.md R14; A13’s unit half)', () => {
  it('a call without the three arguments is a usage error, exit 2', () => {
    expect(run('export.py', [])).toEqual({
      status: 2,
      stdout: '',
      stderr: 'usage: python -I -B export.py <spec_path> <out_dir> <source>\n',
    });
  });

  it('a source that does not even parse is export_failed, the code as stdout’s last line (the modeler fixes and reruns)', () => {
    const dir = tempDir();
    const spec = join(dir.path, 'spec.json');
    writeFileSync(
      spec,
      JSON.stringify({
        name: 'x',
        units: 'mm',
        dims: { x: 10, y: 10, z: 20 },
        tolerance_mm: 0.5,
        parts: [
          { name: 'body', colour: '#ff0000', material: 'PLA', description: 'b' },
          { name: 'cap', colour: '#00ff00', material: 'PETG', description: 'c' },
        ],
        formats: ['step', '3mf'],
        engines: ['geometry'],
      }),
    );
    const out = run('export.py', [spec, join(dir.path, 'build-1', 'candidates', 'geometry'), 'def broken(:']);
    // The code alone on stdout; the error's type and message, bounded, on stderr (export.py's _refuse).
    expect(out).toEqual({
      status: 1,
      stdout: 'export_failed\n',
      stderr: 'SyntaxError: invalid syntax (build.py, line 1)\n',
    });
    // The source it ran is kept beside the candidate, with the failure record that supersedes any earlier round's
    // candidate (code review cr3 R1), and nothing else is written.
    expect(treeOf(dir.path)).toEqual([
      'build-1',
      'build-1/candidates',
      'build-1/candidates/geometry',
      'build-1/candidates/geometry/build.py',
      'build-1/candidates/geometry/candidate.json',
      'spec.json',
    ]);
    expect(readFileSync(join(dir.path, 'build-1', 'candidates', 'geometry', 'build.py'), 'utf8')).toBe('def broken(:');
    expect(readFileSync(join(dir.path, 'build-1', 'candidates', 'geometry', 'candidate.json'), 'utf8')).toBe(
      '{\n  "member": "geometry",\n  "failed": "export_failed"\n}\n',
    );
  });
});

describe('the rasterizer (docs/plans/archive/nonneural-3d-modeler.md B13; A13’s unit half)', () => {
  /**
   * Runs raster.render over `vertices`, `triangles` and `colours` and returns, from its JSON: each image's shape and
   * dtype, the RGB of each [view, row, column] in `pixels`, and whether each view is blank (white everywhere).
   */
  const rendered = (
    vertices: readonly (readonly number[])[],
    triangles: readonly (readonly number[])[],
    colours: readonly (readonly number[])[],
    pixels: readonly (readonly [number, number, number])[],
  ): unknown => {
    const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(CHECKS)})
import numpy as np
import raster
v, t, c, pixels = json.loads(sys.argv[1])
images = raster.render(np.asarray(v, dtype=np.float64), np.asarray(t), np.asarray(c, dtype=np.uint8))
print(json.dumps({
    'images': [[list(im.shape), str(im.dtype)] for im in images],
    'pixels': [images[view][row, col].tolist() for view, row, col in pixels],
    'blank': [bool((im == 255).all()) for im in images],
}))
`;
    const proc = spawnSync(PYTHON, ['-I', '-B', '-c', script, JSON.stringify([vertices, triangles, colours, pixels])], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(proc.stderr).toBe('');
    expect(proc.status).toBe(0);
    return JSON.parse(proc.stdout) as unknown;
  };
  /** Four 512×512 RGB images of uint8, as render returns them. */
  const FOUR = Array.from({ length: 4 }, () => [[512, 512, 3], 'uint8']);

  // Worked by hand from B13 for the triangle (0,0,0), (10,0,0), (5,0,10). Front view: d = (0,1,0), up = (0,0,1),
  // so r = d × up = (1,0,0) and u = r × d = (0,0,1); the projection is (x, z), its extent 10 on both axes, so the scale
  // is 0.8 × 512 / 10 = 40.96 about the centre (5, 5). The corners land at columns 51.2, 460.8, 256 and rows 460.8,
  // 460.8, 51.2: the centroid is row 324.3, column 256. The face normal (10,0,0) × (5,0,10) = (0,−100,0) is −y; with
  // l = (−0.3,−0.5,0.8)/√0.98, n·l = 0.5/0.98995 = 0.50508, so the shade is 0.35 + 0.65 × 0.50508 = 0.67830, and red
  // 255 × 0.67830 = 172.97, stored as uint8: 172. The right view (d = (−1,0,0): r = (0,1,0)) and the top view
  // (d = (0,0,−1), up (0,1,0): r = (1,0,0), u = (0,1,0)) both see the triangle edge-on (every corner's y is 0) and draw
  // nothing.
  const TRIANGLE = [
    [0, 0, 0],
    [10, 0, 0],
    [5, 0, 10],
  ];

  it('renders the four 512×512 views, flat-shaded in the triangle’s colour, the light’s factor exact', () => {
    expect(
      rendered(
        TRIANGLE,
        [[0, 1, 2]],
        [[255, 0, 0]],
        [
          [0, 324, 256],
          [0, 0, 0],
          [0, 40, 256],
        ],
      ),
    ).toEqual({
      images: FOUR,
      // The centroid lit; the corner, and a pixel just above the apex (row 51.2), white.
      pixels: [
        [172, 0, 0],
        [255, 255, 255],
        [255, 255, 255],
      ],
      // Front and isometric see the face; right and top see it edge-on.
      blank: [false, true, true, false],
    });
  });

  it('a back face is drawn, not culled: the same triangle wound the other way shows in the front view at the 0.35 ambient shade', () => {
    // Wound (0, 2, 1), its normal is +y, away from the front viewer: n·l = −0.50508 < 0, so the shade is 0.35 alone,
    // and red 255 × 0.35 = 89.25, stored as 89. Projection and centroid are the triangle's above.
    expect(rendered(TRIANGLE, [[0, 2, 1]], [[255, 0, 0]], [[0, 324, 256]])).toEqual({
      images: FOUR,
      pixels: [[89, 0, 0]],
      blank: [false, true, true, false],
    });
  });

  it('draws each of the four views from its own direction, upright, the bbox filling 80 % of the frame about the centre', () => {
    // Worked by hand from B13 for the tetrahedron O (0,0,0), X (10,0,0), Y (0,10,0), Z (0,0,20), each face wound
    // outward and coloured its own: OXZ (y = 0) red, OYZ (x = 0) green, OXY (z = 0) blue, XYZ yellow. The shades, as
    // above: a −y normal 0.67830 (172); −x, n·l = 0.3/0.98995, so 0.35 + 0.65 × 0.30305 = 0.54698 (139); XYZ's normal
    // (2,2,1)/3 has n·l < 0, so 0.35 (89).
    // Front, (x, z), extent 20: scale 20.48 about (5, 10), so x = (col + 0.5 − 256)/20.48 + 5 and
    // z = 10 − (row + 0.5 − 256)/20.48; the face seen is OXZ (y = 0, nearer than XYZ's y = 10 − x − z/2): red where
    // x/10 + z/20 ≤ 1. Row 112, col 174 is (1.02, 17.01): inside, and its left-right mirror (8.98, 17.01) is not;
    // row 419, col 317 is (8.00, 2.02): inside, and its up-down mirror (8.00, 17.98) is not — so a flipped view fails.
    // The bottom edge z = 0 lands at row 256 + 0.4 × 512 = 460.8 and the left edge x = 0 at col 256 − 102.4 = 153.6:
    // rows ≤ 460 and cols ≥ 154 inside, 461 and 153 outside — a fill other than 80 %, or off centre, moves them.
    // Right, d = (−1,0,0): r = (0,1,0), u = (0,0,1), the projection (y, z): the same triangle, so the same pixels; the
    // face seen is XYZ (x = 10 − y − z/2, nearer than OYZ's x = 0): yellow.
    // Top, d = (0,0,−1), up (0,1,0): r = (1,0,0), u = (0,1,0), the projection (x, y), extent 10: scale 40.96 about
    // (5, 5); XYZ seen (z = 20 − 2x − 2y over OXY's 0): yellow. Row 133, col 92 is (1.01, 7.99), its left-right mirror
    // (8.97, 7.99) outside; row 419, col 378 is (7.99, 1.01), its up-down mirror (7.99, 8.97) outside; the edge y = 0
    // at row 460.8.
    // Iso, d = (1,1,−1)/√3, up (0,0,1): r = (1,−1,0)/√2, u = (1,1,2)/√6. O → (0, 0), X → (7.071, 4.082),
    // Y → (−7.071, 4.082), Z → (0, 16.330): extent 16.330, scale 25.083 about (0, 8.165), so on the image O is
    // (256, 460.8), X (433.4, 358.4), Y (78.6, 358.4), Z (256, 51.2). Seen: OXZ (red, right of col 256) and OYZ (green,
    // left). Row 370, col 400 lies between edge O–X (row 377.4 there) and edge Z–X (row 301.5): red; its left-right
    // mirror col 111 green; its up-down mirror, row 141, above Z–X: white. Row 60, col 257 lies under Z (edge Z–X at
    // row 53.8 there): red, where a fill of 70 % would have Z at row 76.8.
    const at = (view: number, cells: readonly (readonly [number, number])[]) =>
      cells.map(([row, col]) => [view, row, col] as [number, number, number]);
    const edge: (readonly [number, number])[] = [
      [112, 174],
      [419, 317],
      [460, 200],
      [461, 200],
      [300, 154],
      [300, 153],
    ];
    const RED = [172, 0, 0];
    const YELLOW = [89, 89, 0];
    const WHITE = [255, 255, 255];
    expect(
      rendered(
        [
          [0, 0, 0],
          [10, 0, 0],
          [0, 10, 0],
          [0, 0, 20],
        ],
        [
          [0, 1, 3],
          [0, 3, 2],
          [0, 2, 1],
          [1, 2, 3],
        ],
        [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
          [255, 255, 0],
        ],
        [
          ...at(0, edge),
          ...at(1, edge),
          ...at(2, [
            [133, 92],
            [419, 378],
            [460, 200],
            [461, 200],
          ]),
          ...at(3, [
            [370, 400],
            [370, 111],
            [141, 400],
            [60, 257],
          ]),
        ],
      ),
    ).toEqual({
      images: FOUR,
      pixels: [
        ...[RED, RED, RED, WHITE, RED, WHITE],
        ...[YELLOW, YELLOW, YELLOW, WHITE, YELLOW, WHITE],
        ...[YELLOW, YELLOW, YELLOW, WHITE],
        ...[RED, [0, 139, 0], WHITE, RED],
      ],
      blank: [false, false, false, false],
    });
  });

  it('the z-buffer keeps the nearer triangle, whichever is drawn last', () => {
    // A red triangle nearer the front viewer (y = −5) over a blue one behind it (y = −1). The projection is (x, z), its
    // extent 20, so the scale is 0.8 × 512 / 20 = 20.48 about (10, 10): the red centroid (10, 6.67) lands at row 324.3,
    // column 256, inside the blue triangle too (x 2..18, z 2..10). Both faces are −y, so each is shaded 0.67830: red
    // 172, and blue, had it won, (0, 0, 172). Drawn in both orders, the nearer red wins.
    const v = [
      [0, -5, 0],
      [20, -5, 0],
      [10, -5, 20],
      [2, -1, 2],
      [18, -1, 2],
      [10, -1, 10],
    ];
    const colours = [
      [255, 0, 0],
      [0, 0, 255],
    ];
    const nearFirst = rendered(
      v,
      [
        [0, 1, 2],
        [3, 4, 5],
      ],
      colours,
      [[0, 324, 256]],
    );
    const nearLast = rendered(
      v,
      [
        [3, 4, 5],
        [0, 1, 2],
      ],
      [...colours].reverse(),
      [[0, 324, 256]],
    );
    // Each triangle lies in a plane y = constant: the right and top views see both edge-on.
    const scene = { images: FOUR, pixels: [[172, 0, 0]], blank: [false, true, true, false] };
    expect([nearFirst, nearLast]).toEqual([scene, scene]);
  });
});

/** A build's candidates folder holding the named committed fixtures, each as the member given; and its review folder. */
function preparedBuild(members: Readonly<Record<string, string>>): {
  candidates: string;
  review: string;
  spec: string;
} {
  const dir = tempDir();
  // The build's folders, as the preparer's prompt names them: prepare refuses a review folder of any other shape.
  const candidates = join(dir.path, 'build-1', 'candidates');
  mkdirSync(candidates, { recursive: true });
  for (const [member, fixture] of Object.entries(members))
    cpSync(join(CHECKS, 'fixtures', fixture), join(candidates, member), { recursive: true });
  return {
    candidates,
    review: join(dir.path, 'build-1', 'review'),
    spec: join(CHECKS, 'fixtures', 'good', 'spec.json'),
  };
}

/** The look_at list summary.json gives the reviewer: each member's four previews, as the channel names them. */
function lookAt(build: string, members: readonly string[]): string[] {
  return members.flatMap((m) => [1, 2, 3, 4].map((v) => `/channel/${build}/review/${m}/preview-${String(v)}.png`));
}

/**
 * check.py's bad_step for a candidate with no model.step under a spec whose formats name step: Python's own ENOENT
 * text naming the file, in full in the report; summary.json cuts a detail to its first 100 characters (R15).
 */
const noStep = (candidates: string, member: string, cut = false) => {
  const detail = `[Errno 2] No such file or directory: '${join(candidates, member, 'model.step')}'`;
  return { code: 'bad_step', detail: cut ? detail.slice(0, 100) : detail };
};

describe('the preparer over candidate folders (docs/plans/archive/nonneural-3d-modeler.md R15, B13; A13’s unit half)', () => {
  it('writes the report, exactly 4 previews of 512×512, the bounded summary and the PREPARED line', () => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'good', 'geometry-b': 'not_watertight' });
    const out = run('prepare.py', [spec, candidates, review]);
    expect(out).toEqual({ status: 0, stdout: 'PREPARED 2: geometry ok, geometry-b not_watertight\n', stderr: '' });
    expect(JSON.parse(readFileSync(join(review, 'geometry.json'), 'utf8'))).toEqual(GOOD_REPORT);
    // Under the good spec, which asks for step, the not_watertight fixture (3mf only) also lacks its STEP.
    expect(JSON.parse(readFileSync(join(review, 'geometry-b.json'), 'utf8'))).toEqual({
      ok: false,
      defects: [OPEN_EDGES, noStep(candidates, 'geometry-b')],
      measures: {
        bbox_3mf: [
          [0, 0, 0],
          [10, 10, 20],
        ],
        bbox_step: null,
        triangles: 23,
        bytes: { 'candidate.json': 191, 'model.3mf': 1285, 'spec.json': 457 },
      },
    });
    const previews = readdirSync(join(review, 'geometry')).sort(byCodeUnit);
    expect(previews).toEqual(['preview-1.png', 'preview-2.png', 'preview-3.png', 'preview-4.png']);
    const probe = spawnSync(
      PYTHON,
      [
        '-I',
        '-B',
        '-c',
        `from PIL import Image; import json, sys
print(json.dumps([[list(Image.open(name).size), Image.open(name).mode] for name in sys.argv[1:]]))`,
        ...previews.map((p) => join(review, 'geometry', p)),
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect([probe.status, probe.stderr, JSON.parse(probe.stdout) as unknown]).toEqual([
      0,
      '',
      Array.from({ length: 4 }, () => [[512, 512], 'RGB']),
    ]);
    // Each part in its own 3MF colour (B13): the front view (x, z) of the 10 × 10 × 20 stack, scale 20.48 about (5, 10),
    // so row 400 (z 2.94) is the body and row 100 (z 17.6) the cap, at col 256 (x 5.02); each seen through its −y face,
    // shaded 0.67830 as in the rasterizer's tests: the body's #ff0000 as (172, 0, 0), the cap's #00ff00 as (0, 172, 0).
    const shades = spawnSync(
      PYTHON,
      [
        '-I',
        '-B',
        '-c',
        `from PIL import Image; import json, sys
image = Image.open(sys.argv[1])
print(json.dumps([list(image.getpixel((256, 400))), list(image.getpixel((256, 100)))]))`,
        join(review, 'geometry', 'preview-1.png'),
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect([shades.status, shades.stderr, JSON.parse(shades.stdout) as unknown]).toEqual([
      0,
      '',
      [
        [172, 0, 0],
        [0, 172, 0],
      ],
    ]);
    // R15, amended 2026-10-26: the summary carries the reviewer's decision — the flag, the ready REVISE line, and
    // next, the verdict line the reviewer's answer copies, each entry's score hint 5 when ok, else 1; amended
    // 2026-10-27: and look_at, the paths its one look_at copies, every candidate's four, under the build's own number.
    expect(JSON.parse(readFileSync(join(review, 'summary.json'), 'utf8'))).toEqual({
      look_at: lookAt('build-1', ['geometry', 'geometry-b']),
      candidates: [
        { member: 'geometry', ok: true, defects: [], score_hint: 5 },
        {
          member: 'geometry-b',
          ok: false,
          defects: [OPEN_EDGES, noStep(candidates, 'geometry-b', true)],
          score_hint: 1,
        },
      ],
      all_ok: false,
      revise: 'geometry-b: not_watertight',
      next: 'REVISE: geometry-b: not_watertight',
    });
    expect(statSync(join(review, 'summary.json')).size).toBeLessThan(4_000);
  });

  it('two failing candidates: the REVISE line names both, joined by ", " as R15 writes it', () => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'bbox', 'geometry-b': 'not_watertight' });
    expect(run('prepare.py', [spec, candidates, review])).toEqual({
      status: 0,
      stdout: 'PREPARED 2: geometry bbox, geometry-b not_watertight\n',
      stderr: '',
    });
    expect(JSON.parse(readFileSync(join(review, 'summary.json'), 'utf8'))).toEqual({
      look_at: lookAt('build-1', ['geometry', 'geometry-b']),
      candidates: [
        { member: 'geometry', ok: false, defects: [WIDE_X, noStep(candidates, 'geometry', true)], score_hint: 1 },
        {
          member: 'geometry-b',
          ok: false,
          defects: [OPEN_EDGES, noStep(candidates, 'geometry-b', true)],
          score_hint: 1,
        },
      ],
      all_ok: false,
      revise: 'geometry: bbox, geometry-b: not_watertight',
      next: 'REVISE: geometry: bbox, geometry-b: not_watertight',
    });
  });

  it('every candidate ok: all_ok, an empty revise and next ACCEPT; a folder without candidate.json is no candidate', () => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'good', 'geometry-b': 'good' });
    mkdirSync(join(candidates, 'fixture-bad'));
    expect(run('prepare.py', [spec, candidates, review])).toEqual({
      status: 0,
      stdout: 'PREPARED 2: geometry ok, geometry-b ok\n',
      stderr: '',
    });
    expect(JSON.parse(readFileSync(join(review, 'summary.json'), 'utf8'))).toEqual({
      look_at: lookAt('build-1', ['geometry', 'geometry-b']),
      candidates: [
        { member: 'geometry', ok: true, defects: [], score_hint: 5 },
        { member: 'geometry-b', ok: true, defects: [], score_hint: 5 },
      ],
      all_ok: true,
      revise: '',
      next: 'ACCEPT',
    });
    expect(readdirSync(review).sort(byCodeUnit)).toEqual([
      'geometry',
      'geometry-b',
      'geometry-b.json',
      'geometry.json',
      'summary.json',
    ]);
  });

  it('no candidate at all is no_candidates, exit 1, and no review written — never a REVISE naming no member', () => {
    const { candidates, review, spec } = preparedBuild({});
    mkdirSync(join(candidates, 'fixture-bad'));
    expect(run('prepare.py', [spec, candidates, review])).toEqual({
      status: 1,
      stdout: `no_candidates: ${candidates} holds no candidate folder with an exported candidate.json\n`,
      stderr: '',
    });
    expect(existsSync(review)).toBe(false);
  });

  /** prepare.py run with its summary bound set to `bound` bytes, in the script's own module. */
  const preparedWithBound = (bound: number) => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'good' });
    const script = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(CHECKS)})`,
      'import prepare',
      `prepare.MAX_SUMMARY_BYTES = ${String(bound)}`,
      'raise SystemExit(prepare.main(sys.argv[1:]))',
    ].join('\n');
    const out = spawnSync(PYTHON, ['-I', '-B', '-c', script, spec, candidates, review], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    return { out: { status: out.status, stdout: out.stdout, stderr: out.stderr }, review };
  };
  /** The one-candidate summary, compact as prepare writes it: its look_at the candidate's four previews. */
  const ONE_OK = JSON.stringify({
    look_at: lookAt('build-1', ['geometry']),
    candidates: [{ member: 'geometry', ok: true, defects: [], score_hint: 5 }],
    all_ok: true,
    revise: '',
    next: 'ACCEPT',
  });
  const ONE_OK_BYTES = Buffer.byteLength(ONE_OK);

  it('a summary over its bound fails the call naming its size in bytes, and writes no summary.json', () => {
    const { out, review } = preparedWithBound(ONE_OK_BYTES - 1);
    expect(out).toEqual({
      status: 1,
      stdout: '',
      stderr: `review/summary.json is ${String(ONE_OK_BYTES)} bytes, over ${String(ONE_OK_BYTES - 1)}\n`,
    });
    expect(existsSync(join(review, 'summary.json'))).toBe(false);
  });

  it("a summary carries each candidate's first 6 defects of a report holding 7 (R15)", () => {
    const { candidates, review } = preparedBuild({ geometry: 'good' });
    // The good stack under a spec twice its size, its two colours swapped: 7 defects, in check.py's order.
    const good = JSON.parse(readFileSync(join(CHECKS, 'fixtures', 'good', 'spec.json'), 'utf8')) as {
      parts: Record<string, unknown>[];
    };
    const spec = join(candidates, '..', 'spec.json');
    writeFileSync(
      spec,
      JSON.stringify({
        ...good,
        // dims smaller than the model on every axis, so each one is over the spec's box (the (e) rule of 2026-11-02
        // refuses an extent over the dims; a smaller model would instead be one scrap defect).
        dims: { x: 5, y: 5, z: 10 },
        parts: [
          { ...good.parts[0], colour: '#00ff00' },
          { ...good.parts[1], colour: '#ff0000' },
        ],
      }),
    );
    const seven = [
      { code: 'wrong_colour', detail: "body is #ff0000, the spec's is #00ff00" },
      { code: 'wrong_colour', detail: "cap is #00ff00, the spec's is #ff0000" },
      { code: 'bbox', detail: "axis x: the bbox is 10.000, over the spec's 5.000 + 0.5" },
      { code: 'bbox', detail: "axis y: the bbox is 10.000, over the spec's 5.000 + 0.5" },
      { code: 'bbox', detail: "axis z: the bbox is 20.000, over the spec's 10.000 + 0.5" },
      { code: 'step_colour', detail: "body: COLOUR_RGB [255, 0, 0] against the spec's [0, 255, 0]" },
      { code: 'step_colour', detail: "cap: COLOUR_RGB [0, 255, 0] against the spec's [255, 0, 0]" },
    ];
    expect(run('prepare.py', [spec, candidates, review])).toEqual({
      status: 0,
      stdout: 'PREPARED 1: geometry wrong_colour\n',
      stderr: '',
    });
    expect((JSON.parse(readFileSync(join(review, 'geometry.json'), 'utf8')) as { defects: unknown }).defects).toEqual(
      seven,
    );
    expect(JSON.parse(readFileSync(join(review, 'summary.json'), 'utf8'))).toEqual({
      look_at: lookAt('build-1', ['geometry']),
      candidates: [{ member: 'geometry', ok: false, defects: seven.slice(0, 6), score_hint: 1 }],
      all_ok: false,
      revise: 'geometry: wrong_colour',
      next: 'REVISE: geometry: wrong_colour',
    });
  });

  it('a summary of exactly its bound is written: at most, not under (R15)', () => {
    const { out, review } = preparedWithBound(ONE_OK_BYTES);
    expect(out).toEqual({ status: 0, stdout: 'PREPARED 1: geometry ok\n', stderr: '' });
    expect(readFileSync(join(review, 'summary.json'), 'utf8')).toBe(`${ONE_OK}\n`);
  });
});

describe('publish: certification is structural (docs/plans/archive/nonneural-3d-modeler.md R16, B14; A14)', () => {
  /**
   * Writes preview `view`: the PNG signature and its own name, so no two previews have the same bytes. publish never
   * opens a preview — it checks each is a file and copies its bytes (publish.py) — so no image library is spawned.
   */
  const png = (path: string, view: number): void => {
    writeFileSync(
      path,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from(`preview-${String(view)}`),
      ]),
    );
  };

  /**
   * A channel holding the committed `fixture` as build 1's candidate `member` (at `candidate`, by default
   * build-1/candidates/<member>) and its four previews (all but those in `without`): the four publish arguments.
   */
  function publishable(
    fixture: string,
    {
      member = 'geometry',
      candidateAt,
      without = [],
    }: { member?: string; candidateAt?: string; without?: number[] } = {},
  ) {
    const dir = tempDir();
    const dest = join(dir.path, 'channel');
    const candidate = join(dest, candidateAt ?? join('build-1', 'candidates', member));
    const previews = join(dest, 'build-1', 'review', member);
    cpSync(join(CHECKS, 'fixtures', fixture), candidate, { recursive: true });
    mkdirSync(previews, { recursive: true });
    for (const view of [1, 2, 3, 4])
      if (!without.includes(view)) png(join(previews, `preview-${String(view)}.png`), view);
    // The build's own spec, where spec_write puts it: publish refuses any other (code review cr3 R1).
    const spec = join(dest, 'build-1', 'spec.json');
    cpSync(join(candidate, 'spec.json'), spec);
    return { dest, candidate, previews, args: [spec, candidate, previews, dest] };
  }

  it('a candidate with no report at all whose checker run passes is published: 6 single-component copies, each its source byte for byte', () => {
    const { dest, candidate, previews, args } = publishable('good');
    const names = [
      'build1-geometry-model.step',
      'build1-geometry-model.3mf',
      'build1-geometry-preview-1.png',
      'build1-geometry-preview-2.png',
      'build1-geometry-preview-3.png',
      'build1-geometry-preview-4.png',
    ];
    // The published line carries the dest as the command sees it — /channel/ in the container.
    expect(run('publish.py', args)).toEqual({
      status: 0,
      stdout: names.map((name) => `published: ${dest}/${name}\n`).join(''),
      stderr: '',
    });
    expect(readdirSync(dest).sort(byCodeUnit)).toEqual([
      // The channel's own build folder beside the published copies at its root.
      'build-1',
      'build1-geometry-model.3mf',
      'build1-geometry-model.step',
      'build1-geometry-preview-1.png',
      'build1-geometry-preview-2.png',
      'build1-geometry-preview-3.png',
      'build1-geometry-preview-4.png',
    ]);
    const sources = [
      join(candidate, 'model.step'),
      join(candidate, 'model.3mf'),
      ...[1, 2, 3, 4].map((view) => join(previews, `preview-${String(view)}.png`)),
    ];
    // Six distinct sources (each preview its own colour), and each copy holds exactly its own source's bytes.
    expect(new Set(sources.map(sha256Of)).size).toBe(6);
    expect(names.map((name) => sha256Of(join(dest, name)))).toEqual(sources.map(sha256Of));
  });

  it('a passing candidate with no STEP, under a spec that asks for none, is published: 5 copies, no model.step (R16)', () => {
    const { dest, candidate, previews, args } = publishable('good');
    // The good stack as a 3mf-only candidate: its STEP gone, the build's spec, its copy beside the candidate and
    // candidate.json's files saying so.
    rmSync(join(candidate, 'model.step'));
    const spec = JSON.parse(readFileSync(join(candidate, 'spec.json'), 'utf8')) as Record<string, unknown>;
    const buildSpec = present(args[0], 'the build spec');
    for (const path of [buildSpec, join(candidate, 'spec.json')])
      writeFileSync(path, JSON.stringify({ ...spec, formats: ['3mf'] }));
    const made = JSON.parse(readFileSync(join(candidate, 'candidate.json'), 'utf8')) as Record<string, unknown>;
    writeFileSync(
      join(candidate, 'candidate.json'),
      JSON.stringify({ ...made, files: ['candidate.json', 'model.3mf', 'spec.json'] }),
    );
    const names = [
      'build1-geometry-model.3mf',
      'build1-geometry-preview-1.png',
      'build1-geometry-preview-2.png',
      'build1-geometry-preview-3.png',
      'build1-geometry-preview-4.png',
    ];
    expect(run('publish.py', [buildSpec, candidate, previews, dest])).toEqual({
      status: 0,
      stdout: names.map((name) => `published: ${dest}/${name}\n`).join(''),
      stderr: '',
    });
    expect(readdirSync(dest).sort(byCodeUnit)).toEqual(['build-1', ...names]);
    const sources = [
      join(candidate, 'model.3mf'),
      ...[1, 2, 3, 4].map((view) => join(previews, `preview-${String(view)}.png`)),
    ];
    expect(names.map((name) => sha256Of(join(dest, name)))).toEqual(sources.map(sha256Of));
  });

  it('a failing candidate is refused not_certified with nothing copied', () => {
    const { dest, args } = publishable('not_watertight');
    const before = treeOf(dest);
    expect(run('publish.py', args)).toEqual({ status: 1, stdout: 'not_certified: not_watertight\n', stderr: '' });
    // Nothing was added at the root, or anywhere.
    expect(treeOf(dest)).toEqual(before);
  });

  it('a forged review report saying ok beside a failing candidate changes nothing: no verdict file is read', () => {
    const { dest, previews, args } = publishable('not_watertight');
    // The forged verdict where the preparer writes the report, review/<member>.json beside the previews folder (A14),
    // and in the previews folder itself, the one place beside the candidate publish reads.
    const forged = JSON.stringify({ ok: true, defects: [] });
    writeFileSync(join(dest, 'build-1', 'review', 'geometry.json'), forged);
    writeFileSync(join(previews, 'geometry.json'), forged);
    const before = treeOf(dest);
    expect(run('publish.py', args)).toEqual({ status: 1, stdout: 'not_certified: not_watertight\n', stderr: '' });
    expect(treeOf(dest)).toEqual(before);
  });

  it('a passing candidate missing a preview is refused previews_missing, naming the first missing, with nothing copied', () => {
    const { dest, args } = publishable('good', { without: [3, 4] });
    const before = treeOf(dest);
    expect(run('publish.py', args)).toEqual({ status: 1, stdout: 'previews_missing: preview-3.png\n', stderr: '' });
    expect(treeOf(dest)).toEqual(before);
  });

  it('a passing candidate outside build-<n>/candidates/<member>/ is refused candidate_path, with nothing copied', () => {
    const { dest, args } = publishable('good', { candidateAt: join('build-1', 'geometry') });
    const before = treeOf(dest);
    expect(run('publish.py', args)).toEqual({
      status: 1,
      stdout: '',
      stderr: 'candidate_path: the candidate is not /channel/build-<n>/candidates/<member>/\n',
    });
    expect(treeOf(dest)).toEqual(before);
  });

  it('a call without its four arguments is a usage error, exit 2, with nothing copied', () => {
    const { dest, args } = publishable('good');
    const before = treeOf(dest);
    expect(run('publish.py', args.slice(0, 3))).toEqual({
      status: 2,
      stdout: '',
      stderr: 'usage: python -I -B publish.py <spec_path> <candidate_dir> <previews_dir> <dest>\n',
    });
    expect(treeOf(dest)).toEqual(before);
  });

  it('reply_with_files admits no candidate path, and the runner admits /channel/ as publish’s write path (R32)', () => {
    expect(fileNameProblem('/channel/build-1/candidates/geometry/model.step', { returned: true })).toBe(
      'the name is "." or "..", or holds "/", NUL or another control character',
    );
    expect(fileNameProblem('build1-geometry-model.3mf', { returned: true })).toBeUndefined();
    const resolved = resolvePluginPath(
      { name: 'dest', value: '/channel/', mode: 'write', recursive: false },
      [],
      '/home/u/.asha',
      [],
    );
    expect(resolved).toEqual({
      kind: 'channel',
      name: 'dest',
      rel: '',
      container: '/channel',
      mode: 'write',
      recursive: false,
    });
  });
});

// ------------------------------------------------- what the checker refuses rather than certifies (code review cr3, round 1)

/** A copy of a committed fixture, as a candidate folder of build 1, with its 3MF model's text edited. */
function edited3mf(fixture: string, edits: readonly (readonly [string, string])[]): string {
  const dir = tempDir();
  const folder = join(dir.path, 'build-1', 'candidates', 'geometry');
  cpSync(join(CHECKS, 'fixtures', fixture), folder, { recursive: true });
  const script = [
    'import json, sys, zipfile',
    'path, edits = sys.argv[1], json.loads(sys.argv[2])',
    'with zipfile.ZipFile(path) as z:',
    '    entries = {n: z.read(n) for n in z.namelist()}',
    "text = entries['3D/3dmodel.model'].decode()",
    'for old, new in edits:',
    '    assert old in text, old',
    '    text = text.replace(old, new, 1)',
    "entries['3D/3dmodel.model'] = text.encode()",
    "with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED) as z:",
    '    for n, b in entries.items(): z.writestr(n, b)',
  ].join('\n');
  execFileSync(PYTHON, ['-I', '-B', '-c', script, join(folder, 'model.3mf'), JSON.stringify(edits)], {
    timeout: 30_000,
  });
  return folder;
}

/** check.py's verdict on a candidate folder against the good fixture's spec: its exit status and defects. */
function verdict(folder: string): { status: number; defects: { code: string; detail: string }[]; stderr: string } {
  const out = run('check.py', [folder, join(CHECKS, 'fixtures', 'good', 'spec.json')]);
  const defects =
    out.stdout === '' ? [] : (JSON.parse(out.stdout) as { defects: { code: string; detail: string }[] }).defects;
  return { status: out.status, defects, stderr: out.stderr };
}

describe('the 3MF reader refuses a model it cannot certify (R17 (a), B11; code review cr3 R1)', () => {
  // An unreadable 3MF counts no triangles, so candidate.json's 24 no longer matches: (h) reports that too.
  const bad3mf = (detail: string) => ({
    status: 1,
    defects: [
      { code: 'bad_3mf', detail },
      { code: 'candidate_json', detail: "triangles 24 is not the 3MF's 0" },
    ],
    stderr: '',
  });

  it('a NaN or infinite coordinate is bad_3mf, never a model every comparison passes', () => {
    expect(verdict(edited3mf('good', [['<vertex x="10" y="0" z="0"/>', '<vertex x="nan" y="0" z="0"/>']]))).toEqual(
      bad3mf('object body: vertex 1 has x nan, not a finite number'),
    );
    expect(verdict(edited3mf('good', [['<vertex x="0" y="0" z="10"/>', '<vertex x="0" y="0" z="inf"/>']]))).toEqual(
      bad3mf('object body: vertex 4 has z inf, not a finite number'),
    );
  });

  it('a vertex index outside the object’s vertices is bad_3mf: a negative one never wraps, a large one never crashes', () => {
    expect(verdict(edited3mf('good', [['<triangle v1="0" v2="2"', '<triangle v1="-1" v2="2"']]))).toEqual(
      bad3mf('object body: triangle 0 has v1 -1, not a vertex index in 0..7'),
    );
    expect(verdict(edited3mf('good', [['<triangle v1="0" v2="2"', '<triangle v1="8" v2="2"']]))).toEqual(
      bad3mf('object body: triangle 0 has v1 8, not a vertex index in 0..7'),
    );
  });

  it('a negative colour index is bad_3mf, never the group’s last colour', () => {
    // Every corner's index the same -1, so the triangle is one colour and the range is what refuses it.
    const edits = Array.from(
      { length: 12 },
      () => ['pid="2" p1="0" p2="0" p3="0"', 'pid="2" p1="-1" p2="-1" p3="-1"'] as const,
    );
    expect(verdict(edited3mf('good', edits))).toEqual(
      bad3mf('object body: p1 -1 does not resolve in colour group 2 (2 colours)'),
    );
  });

  // R11-SECURITY-002: the Materials Extension colours each corner by its own index, so a triangle is one colour only
  // when p2 and p3 are its p1; and a triangle with no pid or p1 takes the object's, which the check never reads.
  it('a p2 or p3 that is not the triangle’s p1 is bad_3mf: in range, out of it, negative, or with no p1 at all', () => {
    const tri = 'pid="2" p1="0" p2="0" p3="0"';
    const greenCorners = Array.from({ length: 12 }, () => [tri, 'pid="2" p1="0" p2="1" p3="1"'] as const);
    expect(verdict(edited3mf('good', greenCorners))).toEqual(
      bad3mf('object body: triangle 0 has p2 1, not its p1 0: one colour a triangle'),
    );
    expect(verdict(edited3mf('good', [[tri, 'pid="2" p1="0" p2="0" p3="99"']]))).toEqual(
      bad3mf('object body: triangle 0 has p3 99, not its p1 0: one colour a triangle'),
    );
    expect(verdict(edited3mf('good', [[tri, 'pid="2" p1="0" p2="-5" p3="0"']]))).toEqual(
      bad3mf('object body: triangle 0 has p2 -5, not its p1 0: one colour a triangle'),
    );
    expect(verdict(edited3mf('good', [[tri, 'pid="2" p2="0" p3="0"']]))).toEqual(
      bad3mf('object body: triangle 0 has p2 0 and no p1'),
    );
  });

  it('an object whose triangles carry pid or p1 only in part is bad_3mf: the rest would take the object’s colour', () => {
    const tri = 'pid="2" p1="0" p2="0" p3="0"';
    expect(verdict(edited3mf('good', [[tri, '']]))).toEqual(
      bad3mf("object body: 11 of 12 triangles carry pid; the rest would take the object's"),
    );
    expect(verdict(edited3mf('good', [[tri, 'pid="2"']]))).toEqual(
      bad3mf("object body: 11 of 12 triangles carry p1; the rest would take the object's"),
    );
  });

  it('a missing required attribute is bad_3mf, never a value of 0', () => {
    expect(verdict(edited3mf('good', [['<vertex x="10" y="0" z="0"/>', '<vertex x="10" z="0"/>']]))).toEqual(
      bad3mf('object body: vertex 1 has no y'),
    );
    expect(verdict(edited3mf('good', [['<triangle v1="0" v2="2" v3="1"', '<triangle v1="0" v3="1"']]))).toEqual(
      bad3mf('object body: triangle 0 has no v2'),
    );
  });

  it('the triangles’ pid must name the colour group by its id, not by the literal "2"', () => {
    const edits: (readonly [string, string])[] = [
      ['<basematerials id="1">', '<basematerials id="2">'],
      ['<m:colorgroup id="2">', '<m:colorgroup id="9">'],
      ['name="body" pid="1"', 'name="body" pid="2"'],
      ['name="cap" pid="1"', 'name="cap" pid="2"'],
    ];
    expect(verdict(edited3mf('good', edits))).toEqual(bad3mf('object body: pid 2 is not a colour group'));
  });

  it('only built objects are parts: an object no build item names is not one', () => {
    expect(verdict(edited3mf('good', [['<item objectid="4"/>', '']]))).toEqual({
      status: 1,
      defects: [
        { code: 'missing_part', detail: "the spec's part cap has no 3MF object" },
        // The body alone still fits the box and reaches it on x, so (e) is silent: the missing cap is named above.
        { code: 'candidate_json', detail: "triangles 24 is not the 3MF's 12" },
      ],
      stderr: '',
    });
  });

  it('a build item’s transform is bad_3mf: the checker measures the mesh as written, so it refuses one it would mis-size', () => {
    expect(
      verdict(
        edited3mf('good', [['<item objectid="3"/>', '<item objectid="3" transform="100 0 0 0 100 0 0 0 100 0 0 0"/>']]),
      ),
    ).toEqual(bad3mf('build item 3 carries a transform, which the checker does not apply'));
  });
});

/** A copy of a committed fixture, as a candidate folder of build 1, with its STEP's text edited. */
function editedStep(fixture: string, from: string, to: string): string {
  const dir = tempDir();
  const folder = join(dir.path, 'build-1', 'candidates', 'geometry');
  cpSync(join(CHECKS, 'fixtures', fixture), folder, { recursive: true });
  const text = readFileSync(join(folder, 'model.step'), 'utf8');
  expect(text).toContain(from);
  writeFileSync(join(folder, 'model.step'), text.replace(from, to));
  return folder;
}

describe('the 3MF writer: the material by the object’s pindex, the package reproducible (R17, B11; code review cr3 R7)', () => {
  it("names each object's material by pid and pindex, the 3MF core's object attributes, and never p1, a triangle's", () => {
    // The committed good cube's model part, each <object>'s attributes as the package holds them.
    const script = [
      'import sys, zipfile',
      'from xml.etree import ElementTree as ET',
      "model = zipfile.ZipFile(sys.argv[1]).read('3D/3dmodel.model')",
      "core = '{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}'",
      "for obj in ET.fromstring(model).iter(core + 'object'): print(sorted(obj.attrib.items()))",
    ].join('\n');
    const out = spawnSync(PYTHON, ['-I', '-B', '-c', script, join(CHECKS, 'fixtures', 'good', 'model.3mf')], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect([out.status, out.stdout, out.stderr]).toEqual([
      0,
      "[('id', '3'), ('name', 'body'), ('pid', '1'), ('pindex', '0'), ('type', 'model')]\n" +
        "[('id', '4'), ('name', 'cap'), ('pid', '1'), ('pindex', '1'), ('type', 'model')]\n",
      '',
    ]);
  });

  it('writes the same bytes from the same parts: two fixture runs, each pack, and the committed fixtures, alike', () => {
    const dir = tempDir();
    const names = readdirSync(join(CHECKS, 'fixtures')).filter((name) => name !== 'bad_3mf');
    const runs = [
      [CHECKS, 'a'],
      [CHECKS, 'b'],
    ].map(([checks, out]) => {
      const run = spawnSync(
        PYTHON,
        ['-I', '-B', join(present(checks, 'checks'), 'fixtures.py'), join(dir.path, present(out, 'out'))],
        {
          encoding: 'utf8',
          timeout: 120_000,
        },
      );
      expect(run.status, run.stderr).toBe(0);
      return names.map((name) => sha256Of(join(dir.path, present(out, 'out'), name, 'model.3mf')));
    });
    const committed = names.map((name) => sha256Of(join(CHECKS, 'fixtures', name, 'model.3mf')));
    expect(runs).toEqual([committed, committed]);
  });
});

describe('the STEP writer’s representation context (R17; code review cr3, round 4)', () => {
  it('is one AP214 complex entity carrying the units and the uncertainty, named by every shape representation', () => {
    const text = readFileSync(join(CHECKS, 'fixtures', 'good', 'model.step'), 'ascii');
    const contexts = [
      ...text.matchAll(
        /^#(\d+)=\(GEOMETRIC_REPRESENTATION_CONTEXT\(3\)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT\(\(#\d+\)\)GLOBAL_UNIT_ASSIGNED_CONTEXT\(\(#\d+,#\d+,#\d+\)\)REPRESENTATION_CONTEXT\('','3D'\)\);$/gm,
      ),
    ].map((m) => m[1]);
    expect(contexts).toHaveLength(1);
    // No context of the old shape: a bare GEOMETRIC_REPRESENTATION_CONTEXT or GLOBAL_*_CONTEXT entity of its own.
    expect(text).not.toMatch(
      /^#\d+=(GEOMETRIC_REPRESENTATION_CONTEXT|GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT|GLOBAL_UNIT_ASSIGNED_CONTEXT)\(/m,
    );
    const named = [
      ...text.matchAll(
        /^#\d+=(ADVANCED_BREP_SHAPE_REPRESENTATION|MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION)\(.*,#(\d+)\);$/gm,
      ),
    ];
    // The good cube's two solids and the one presentation of their colours.
    expect(named.map((m) => [m[1], m[2]])).toEqual([
      ['ADVANCED_BREP_SHAPE_REPRESENTATION', contexts[0]],
      ['ADVANCED_BREP_SHAPE_REPRESENTATION', contexts[0]],
      ['MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION', contexts[0]],
    ]);
  });
});

describe('the STEP reader refuses a malformed entity as bad_step, never a crash (R17 (f), B11; code review cr3 R1)', () => {
  it('a PRODUCT_DEFINITION with too few arguments', () => {
    expect(
      verdict(editedStep('good', 'ENDSEC;\nEND-ISO', "#999999=PRODUCT_DEFINITION('x');\nENDSEC;\nEND-ISO")),
    ).toEqual({
      status: 1,
      defects: [{ code: 'bad_step', detail: '#999999 PRODUCT_DEFINITION has 1 argument(s), fewer than 3' }],
      stderr: '',
    });
  });

  it('an ORIENTED_EDGE missing its orientation', () => {
    expect(verdict(editedStep('good', "#27=ORIENTED_EDGE('',*,*,#26,.T.);", "#27=ORIENTED_EDGE('',*,*,#26);"))).toEqual(
      {
        status: 1,
        defects: [{ code: 'bad_step', detail: '#27 ORIENTED_EDGE has 4 argument(s), fewer than 5' }],
        stderr: '',
      },
    );
  });
});

describe('spec_write answers a malformed list with invalid, never a traceback (R13; code review cr3 R1)', () => {
  it('an engine or a format that is not a string', () => {
    const dir = tempDir();
    const build = join(dir.path, 'build-1');
    expect(run('spec.py', [build, JSON.stringify({ ...ROOT_SPEC, engines: [['geometry']] })])).toEqual({
      status: 1,
      stdout: "invalid: engines: ['geometry'] is not a modeler name\n",
      stderr: '',
    });
    expect(run('spec.py', [build, JSON.stringify({ ...ROOT_SPEC, formats: [{}] })])).toEqual({
      status: 1,
      stdout: 'invalid: formats: each format is step or 3mf\n',
      stderr: '',
    });
    expect(existsSync(build)).toBe(false);
  });
});

// Moved here when the team's pack test went (nonneural-3d-modeler-removal step 9, R1-SEM-007): spec.py is the kept
// checker's, and its refusals and its write were asserted only in modeler-3d-pack.test.ts.
describe("spec_write's refusals, each naming the field, and its whole write (R13; A12)", () => {
  /** spec.py over `spec` into a fresh build-1: its run, and whether it made the build folder. */
  const specWrite = (spec: unknown) => {
    const build = join(tempDir().path, 'build-1');
    const out = run('spec.py', [build, JSON.stringify(spec)]);
    return { out, build, made: existsSync(build) };
  };
  /** spec.py's refusal of `spec`: status 1, `invalid: <why>` on stdout, nothing on stderr, nothing written. */
  const refused = (why: string) => ({
    out: { status: 1, stdout: `invalid: ${why}\n`, stderr: '' },
    made: false,
  });
  /** `n` parts, each with its own name, a colour and a material. */
  const parts = (n: number) =>
    Array.from({ length: n }, (_v, i) => ({
      name: `part-${String(i)}`,
      colour: '#ff0000',
      material: 'PLA',
      description: 'a part',
    }));
  const without = (key: string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(ROOT_SPEC).filter(([k]) => k !== key));

  it.each([
    ['a spec missing dims', without('dims'), 'dims: missing'],
    ['a spec with 33 parts', { ...ROOT_SPEC, parts: parts(33) }, 'parts: too_many_parts'],
    [
      'a spec whose colour is not #rrggbb',
      { ...ROOT_SPEC, parts: [{ ...present(ROOT_SPEC.parts[0], 'parts[0]'), colour: 'red' }] },
      'parts[0].colour: a colour matching ^#[0-9a-f]{6}$',
    ],
    [
      'a spec with four engines',
      { ...ROOT_SPEC, engines: ['geometry', 'geometry-two', 'geometry-three', 'geometry-four'] },
      'engines: 1 to 3 distinct engines',
    ],
    [
      'a spec naming an engine the team lacks',
      { ...ROOT_SPEC, engines: ['geometry', 'lathe'] },
      "engines: lathe is not one of the team's modelers (geometry)",
    ],
  ])('%s is refused naming the field, and nothing is written', (_name, spec, why) => {
    const { out, made } = specWrite(spec);
    expect({ out, made }).toEqual(refused(why));
  });

  it('a spec with 32 parts, the most, is written', () => {
    const { out, build } = specWrite({ ...ROOT_SPEC, parts: parts(32) });
    expect(out).toEqual({ status: 0, stdout: `spec written: ${join(build, 'spec.json')}\n`, stderr: '' });
  });

  it('a good spec is written: spec.json lands in the build folder and holds the validated object, whole', () => {
    const { out, build } = specWrite(ROOT_SPEC);
    expect(out).toEqual({ status: 0, stdout: `spec written: ${join(build, 'spec.json')}\n`, stderr: '' });
    expect(readdirSync(build)).toEqual(['spec.json']);
    expect(JSON.parse(readFileSync(join(build, 'spec.json'), 'utf8'))).toEqual(ROOT_SPEC);
  });
});

describe("spec_write's reference_image is a /channel/ path whose names are ones an attachment may have (agent-files R13; code review cr3 R7)", () => {
  /** spec.py of `checks` over ROOT_SPEC with `reference_image` and the pack's first modeler, into a fresh build-1. */
  const written = (checks: string, reference: string) => {
    const engine = present(
      (JSON.parse(readFileSync(join(checks, 'modelers.json'), 'utf8')) as string[])[0],
      `${checks}'s first modeler`,
    );
    const build = join(tempDir().path, 'build-1');
    const out = spawnSync(
      PYTHON,
      [
        '-I',
        '-B',
        join(checks, 'spec.py'),
        build,
        JSON.stringify({ ...ROOT_SPEC, engines: [engine], reference_image: reference }),
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    if (out.error !== undefined) throw out.error;
    const spec = join(build, 'spec.json');
    return {
      out: { status: out.status, stdout: out.stdout, stderr: out.stderr },
      reference: existsSync(spec)
        ? (JSON.parse(readFileSync(spec, 'utf8')) as Record<string, unknown>)['reference_image']
        : null,
      spec,
    };
  };

  it.each([CHECKS])("%s: a screenshot's name, spaces and all, is written as given", (checks) => {
    const reference = '/channel/uploads/Screenshot 2026-10-27 at 10.00.00.png';
    const { out, spec, reference: kept } = written(checks, reference);
    expect([out, kept]).toEqual([{ status: 0, stdout: `spec written: ${spec}\n`, stderr: '' }, reference]);
  });

  it.each([CHECKS])(
    '%s: a name climbing out, a dot, an empty name, a control character or a path outside /channel is refused, nothing written',
    (checks) => {
      for (const reference of [
        '/channel/../etc/passwd',
        '/channel/uploads/./in.png',
        '/channel//in.png',
        '/channel/uploads/in\u0001.png',
        '/channel/uploads/in\u0085.png',
        '/channel/',
        '/tmp/in.png',
      ])
        expect(written(checks, reference), reference).toEqual({
          out: {
            status: 1,
            stdout:
              'invalid: reference_image: a /channel/… path, each name without a control character, never . or ..\n',
            stderr: '',
          },
          reference: null,
          spec: expect.any(String) as unknown,
        });
    },
  );
});

/** A channel with build 1 holding the named fixture as candidate geometry, its spec at build-1/spec.json, 4 previews. */
function publishable(
  fixture: string,
  spec: Record<string, unknown> = ROOT_SPEC,
): {
  channel: string;
  candidate: string;
  previews: string;
  spec: string;
} {
  const dir = tempDir();
  const channel = join(dir.path, 'channel');
  const candidate = join(channel, 'build-1', 'candidates', 'geometry');
  const previews = join(channel, 'build-1', 'review', 'geometry');
  cpSync(join(CHECKS, 'fixtures', fixture), candidate, { recursive: true });
  writeFileSync(join(channel, 'build-1', 'spec.json'), JSON.stringify(spec));
  mkdirSync(previews, { recursive: true });
  for (const view of [1, 2, 3, 4])
    execFileSync(
      PYTHON,
      [
        '-I',
        '-B',
        '-c',
        "from PIL import Image; import sys; Image.new('RGB', (4, 4), 'white').save(sys.argv[1])",
        join(previews, `preview-${String(view)}.png`),
      ],
      { timeout: 30_000 },
    );
  return { channel, candidate, previews, spec: join(channel, 'build-1', 'spec.json') };
}

describe('publish certifies only what its checker run looked at, against the build’s own spec (R16; code review cr3 R1)', () => {
  it('a spec asking for 3mf alone publishes no model.step, whatever the candidate holds', () => {
    const p = publishable('good', { ...ROOT_SPEC, formats: ['3mf'] });
    writeFileSync(join(p.candidate, 'model.step'), 'GARBAGE not a step file');
    const out = run('publish.py', [p.spec, p.candidate, p.previews, p.channel]);
    expect(out).toEqual({
      status: 0,
      stdout: ['model.3mf', 'preview-1.png', 'preview-2.png', 'preview-3.png', 'preview-4.png']
        .map((f) => `published: ${p.channel}/build1-geometry-${f}\n`)
        .join(''),
      stderr: '',
    });
    expect(readdirSync(p.channel).sort(byCodeUnit)).toEqual([
      'build-1',
      'build1-geometry-model.3mf',
      'build1-geometry-preview-1.png',
      'build1-geometry-preview-2.png',
      'build1-geometry-preview-3.png',
      'build1-geometry-preview-4.png',
    ]);
  });

  it('a spec that is not the candidate’s build’s spec.json is refused, nothing copied', () => {
    const p = publishable('bbox');
    const lenient = join(p.candidate, 'spec.json');
    writeFileSync(lenient, JSON.stringify({ ...ROOT_SPEC, tolerance_mm: 1000 }));
    expect(run('publish.py', [lenient, p.candidate, p.previews, p.channel])).toEqual({
      status: 1,
      stdout: `invalid: spec: ${lenient} is not the candidate's build spec ${p.spec}\n`,
      stderr: '',
    });
    expect(readdirSync(p.channel)).toEqual(['build-1']);
  });

  it('a previews folder that is not the candidate’s own review/<member>/ is refused, nothing copied (cr3 round 4)', () => {
    const p = publishable('bbox');
    // Another member's folder in the same build, holding four previews of its own: never published as geometry's.
    const other = join(p.channel, 'build-1', 'review', 'geometry-b');
    mkdirSync(other, { recursive: true });
    for (const view of [1, 2, 3, 4])
      copyFileSync(join(p.previews, `preview-${String(view)}.png`), join(other, `preview-${String(view)}.png`));
    expect(run('publish.py', [p.spec, p.candidate, other, p.channel])).toEqual({
      status: 1,
      stdout: `invalid: previews: ${other} is not the candidate's previews ${p.previews}\n`,
      stderr: '',
    });
    expect(readdirSync(p.channel)).toEqual(['build-1']);
  });

  it('the build’s spec.json is validated before it certifies anything', () => {
    const p = publishable('bbox', { ...ROOT_SPEC, tolerance_mm: 1000 });
    expect(run('publish.py', [p.spec, p.candidate, p.previews, p.channel])).toEqual({
      status: 1,
      stdout: 'invalid: spec: tolerance_mm: a real in (0, 5]\n',
      stderr: '',
    });
    expect(readdirSync(p.channel)).toEqual(['build-1']);
  });
});

describe('the preparer reports every candidate, an unreadable one included (R15, B13; code review cr3 R1)', () => {
  it('a bad_3mf candidate gets its report and the summary’s REVISE, no previews; the others are prepared as usual', () => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'bad_3mf', 'geometry-b': 'good' });
    expect(run('prepare.py', [spec, candidates, review])).toEqual({
      status: 0,
      stdout: 'PREPARED 2: geometry bad_3mf, geometry-b ok\n',
      stderr: '',
    });
    expect(readdirSync(review).sort(byCodeUnit)).toEqual([
      'geometry-b',
      'geometry-b.json',
      'geometry.json',
      'summary.json',
    ]);
    // look_at names the drawn candidate's previews only: geometry has none, and look_at would refuse a missing path.
    expect(JSON.parse(readFileSync(join(review, 'summary.json'), 'utf8'))).toMatchObject({
      look_at: lookAt('build-1', ['geometry-b']),
      all_ok: false,
      revise: 'geometry: bad_3mf',
      next: 'REVISE: geometry: bad_3mf',
    });
  });

  it('a mesh over the drawing cap is decimated part by part, so each drawn triangle keeps its own part’s colour', () => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'good' });
    // The cap lowered so the 24-triangle candidate is over it, the decimation replaced by one that keeps a part's
    // first 4 triangles, and the rasterizer replaced by a recorder of what it is given.
    const script = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(CHECKS)})`,
      'import prepare, raster',
      'prepare.DRAW_TRIANGLE_CAP = 10',
      'seen = []',
      'prepare._drawing_mesh = lambda v, t, tol, cap: (seen.append((len(t), cap)) or (v, t[:4]))',
      'given = []',
      'raster.render = lambda v, t, c: given.append((t.tolist(), c.tolist())) or []',
      'prepare.main(sys.argv[1:])',
      'print(json.dumps({"decimated": seen, "triangles": given[0][0], "colours": given[0][1]}))',
    ].join('\n');
    const out = spawnSync(PYTHON, ['-I', '-B', '-c', script, spec, candidates, review], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(out.stderr).toBe('');
    const last = present(out.stdout.trim().split('\n').at(-1), 'the recorder printed nothing');
    expect(JSON.parse(last)).toEqual({
      decimated: [
        [12, 5],
        [12, 5],
      ],
      triangles: [
        [0, 2, 1],
        [0, 3, 2],
        [4, 5, 6],
        [4, 6, 7],
        [8, 10, 9],
        [8, 11, 10],
        [12, 13, 14],
        [12, 14, 15],
      ],
      colours: [
        [255, 0, 0],
        [255, 0, 0],
        [255, 0, 0],
        [255, 0, 0],
        [0, 255, 0],
        [0, 255, 0],
        [0, 255, 0],
        [0, 255, 0],
      ],
    });
  });

  it('the rasterizer refuses colours that are not one row per triangle', () => {
    const script = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(CHECKS)})`,
      'import numpy as np, raster',
      'v = np.asarray([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], dtype=np.float64)',
      't = np.asarray([[0, 1, 2], [0, 2, 3]], dtype=np.int64)',
      'try:',
      '    raster.render(v, t, np.asarray([[255, 0, 0]], dtype=np.uint8))',
      'except ValueError as error:',
      '    print(error)',
    ].join('\n');
    const out = spawnSync(PYTHON, ['-I', '-B', '-c', script], { encoding: 'utf8', timeout: 60_000 });
    expect([out.stdout, out.stderr]).toEqual(['colours is (1, 3), not one RGB row per triangle of 2\n', '']);
  });
});

/**
 * A stand-in for manifold3d, defined by the build source itself (the exporter imports manifold3d only after it runs
 * the source, and the host interpreter has no wheel): a Manifold over a fixed mesh, `simplify` returning its `small`
 * mesh when given one, else itself — a decimation that makes no progress.
 */
/** A stand-in for manifold3d under Homebrew's Python, which has no wheel: a Manifold is a mesh, or several pieces
 * (`pieces=`), and the structural calls the exporter makes (R26(d)) are box arithmetic on the pieces' bounding
 * boxes — `decompose` the pieces, `volume` their boxes' (or a `vol=` given), `min_gap` the nearest boxes' distance,
 * `-` each piece clipped to the box the other leaves of it (a new mesh, so the trim shows in the exported files; a
 * cut that leaves no box keeps only its volume, for the burial rule, and refuses to be meshed), `+` the pieces together, `^` the overlap. A box
 * with a sealed cavity (`cavity=`) decomposes as the real wheel's does, into its outer and the cavity's wall of
 * negative volume (a hole): a box in a hole is cut by nothing around it and is its gap to the hole's walls from it,
 * and `^` of a part with one of its own pieces is every piece of the part within that piece's box. Exact for the
 * boxes the tests build; the real wheel's geometry is proved in the checker's own image by
 * `tests/agents/csg-checker.test.ts` (docs/plans/archive/nonneural-3d-modeler-removal.md R15). */
const FAKE_MANIFOLD = [
  'import sys, types',
  'import fixtures',
  "m = types.ModuleType('manifold3d')",
  'class Error:',
  '    NoError = 0',
  "    InvalidConstruction = 'Error.InvalidConstruction'",
  "    NonFiniteVertex = 'Error.NonFiniteVertex'",
  'class OpType:',
  '    Add = 0',
  'class _Mesh:',
  '    def __init__(self, v, t):',
  '        self.vert_properties, self.tri_verts = v, t',
  'def _box(v):',
  '    return [min(p[i] for p in v) for i in range(3)] + [max(p[i] for p in v) for i in range(3)]',
  'def _overlap(a, b):',
  '    s = 1.0',
  '    for i in range(3):',
  '        s *= max(0.0, min(a[i + 3], b[i + 3]) - max(a[i], b[i]))',
  '    return s',
  'def _gap(a, b):',
  '    return sum(max(0.0, b[i] - a[i + 3], a[i] - b[i + 3]) ** 2 for i in range(3)) ** 0.5',
  'def _inside(a, b):',
  '    return all(b[i] <= a[i] and a[i + 3] <= b[i + 3] for i in range(3))',
  'def _split(m):',
  '    ps = m.decompose()',
  '    return [_box(p.v) for p in ps if p.volume() >= 0], [_box(p.v) for p in ps if p.volume() < 0]',
  'def _hole(box, around, holes):',
  '    return next((n for n in holes if _inside(box, n) and _inside(n, around)), None)',
  'def _between(a, b, a_holes, b_holes):',
  '    for box, around, holes in ((a, b, b_holes), (b, a, a_holes)):',
  '        n = _hole(box, around, holes)',
  '        if n is not None:',
  '            return min(min(box[i] - n[i], n[i + 3] - box[i + 3]) for i in range(3))',
  '    return _gap(a, b)',
  '_HOLLOW = "hollow"',
  'def _clip(b, q):',
  '    if b == _HOLLOW or _overlap(b, q) == 0:',
  '        return b',
  '    free = [i for i in range(3) if q[i] > b[i] or q[i + 3] < b[i + 3]]',
  '    if not free:',
  '        return None',
  '    i = free[0]',
  '    if len(free) > 1 or (q[i] > b[i] and q[i + 3] < b[i + 3]):',
  '        return _HOLLOW',
  '    c = list(b)',
  '    c[i], c[i + 3] = (q[i + 3], b[i + 3]) if q[i] <= b[i] else (b[i], q[i])',
  '    return c',
  'class Manifold:',
  '    def __init__(self, v=None, t=None, small=None, pieces=None, vol=None, bad=None, hollow=False, cavity=None):',
  '        self.v, self.t, self.small, self.pieces, self.vol, self.bad = v or [], t or [], small, pieces, vol, bad',
  '        self.hollow, self.cavity = hollow, cavity',
  '    def decompose(self):',
  '        if self.pieces is not None:',
  '            return list(self.pieces)',
  '        if self.cavity is not None:',
  '            return [Manifold(self.v, self.t), Manifold(self.cavity.v, self.cavity.t, vol=-self.cavity.volume())]',
  '        return [self] if self.v else []',
  '    def status(self):',
  '        return self.bad if self.bad is not None else Error.NoError',
  '    def num_tri(self):',
  '        return sum(len(p.t) for p in self.decompose())',
  '    def to_mesh(self):',
  '        v, t = [], []',
  '        for p in self.decompose():',
  '            if p.hollow:',
  "                raise ValueError('the stand-in cannot mesh a box with a cut that leaves no box')",
  '            t += [[i + len(v) for i in tri] for tri in p.t]',
  '            v += p.v',
  '        return _Mesh(v, t)',
  '    def simplify(self, t):',
  '        return self.small if self.small is not None else self',
  '    def bounding_box(self):',
  '        b = [_box(p.v) for p in self.decompose()]',
  '        return tuple([min(x[i] for x in b) for i in range(3)] + [max(x[i + 3] for x in b) for i in range(3)])',
  '    def volume(self):',
  '        if self.pieces is not None or self.cavity is not None:',
  '            return sum(p.volume() for p in self.decompose())',
  '        if not self.v:',
  '            return 0.0',
  '        b = _box(self.v)',
  '        return self.vol if self.vol is not None else (b[3] - b[0]) * (b[4] - b[1]) * (b[5] - b[2])',
  '    def _cover(self, other):',
  '        return sum(_overlap(_box(p.v), _box(q.v)) for p in self.decompose() for q in other.decompose())',
  '    def min_gap(self, other, search):',
  '        (mine, my_holes), (theirs, their_holes) = _split(self), _split(other)',
  '        return min(search, min(_between(p, q, my_holes, their_holes) for p in mine for q in theirs))',
  '    def __add__(self, other):',
  '        return Manifold(pieces=self.decompose() + other.decompose())',
  '    def __xor__(self, other):',
  '        if other.pieces is None and other.cavity is None and other.v and _box(other.v) in _split(self)[0]:',
  '            return Manifold(pieces=[p for p in self.decompose() if _inside(_box(p.v), _box(other.v))])',
  '        return Manifold(pieces=[], vol=None) if self._cover(other) == 0 else Manifold(*fixtures.cube(0, 0, 0, 1), vol=self._cover(other))',
  '    def __sub__(self, other):',
  '        (_mine, my_holes), (theirs, their_holes) = _split(self), _split(other)',
  '        kept = []',
  '        for p in self.decompose():',
  '            b = _box(p.v)',
  '            if p.volume() < 0:',
  '                kept.append(p)',
  '                continue',
  '            for q in theirs:',
  '                if _hole(_box(p.v), q, their_holes) is None and _hole(q, _box(p.v), my_holes) is None:',
  '                    b = _clip(b, q) if b is not None else None',
  '            if b == _box(p.v):',
  '                kept.append(p)',
  '            elif b == _HOLLOW:',
  '                kept.append(Manifold(p.v, p.t, p.small, vol=p.volume() - p._cover(other), hollow=True))',
  '            elif b is not None:',
  '                kept.append(Manifold(*fixtures.box(b[0], b[1], b[2], b[3] - b[0], b[4] - b[1], b[5] - b[2])))',
  '        return Manifold(pieces=kept)',
  '    @staticmethod',
  '    def compose(parts):',
  '        return Manifold.batch_boolean(parts, OpType.Add)',
  '    @staticmethod',
  '    def batch_boolean(parts, op):',
  '        ps = [p for part in parts for p in part.decompose()]',
  '        return ps[0] if len(ps) == 1 else Manifold(pieces=ps)',
  'm.Error, m.Manifold, m.OpType = Error, Manifold, OpType',
  "sys.modules['manifold3d'] = m",
  '',
].join('\n');

/** One csg_run of `source` (after the stand-in) into build 1's candidate geometry, against the good fixture's spec. */
function exportRun(folder: string, body: string): { status: number; stdout: string; stderr: string } {
  return run('export.py', [join(CHECKS, 'fixtures', 'good', 'spec.json'), folder, FAKE_MANIFOLD + body]);
}

/** The good fixture's spec with these `formats` and its first `parts` parts, written as the build's spec.json. */
function specFor(candidate: string, formats: readonly string[], parts: number): string {
  const good = JSON.parse(readFileSync(join(CHECKS, 'fixtures', 'good', 'spec.json'), 'utf8')) as {
    parts: unknown[];
  };
  const build = join(candidate, '..', '..');
  mkdirSync(build, { recursive: true });
  const path = join(build, 'spec.json');
  writeFileSync(path, JSON.stringify({ ...good, parts: good.parts.slice(0, parts), formats }));
  return path;
}

/** check.py's verdict on a candidate folder against `spec`: its exit status, `ok` and defects. */
function certified(
  folder: string,
  spec: string,
): { status: number; ok: boolean; defects: { code: string; detail: string }[]; stderr: string } {
  const out = run('check.py', [folder, spec]);
  const report = JSON.parse(out.stdout) as { ok: boolean; defects: { code: string; detail: string }[] };
  return { status: out.status, ok: report.ok, defects: report.defects, stderr: out.stderr };
}

/** A source returning these (name, Manifold) parts: each a `fixtures.box` call or a raw Python expression. */
function partsSource(parts: readonly (readonly [string, string])[]): string {
  const pairs = parts.map(([name, made]) => '("' + name + '", ' + made + ')').join(', ');
  return `def parts():\n    return [${pairs}]\n`;
}

/** Each part's bounding box in a candidate's model.3mf, `[x0, y0, z0, x1, y1, z1]`, read back with the checker's reader. */
function exportedBoxes(folder: string): Record<string, number[]> {
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(CHECKS)})`,
    'import threemf',
    'parts = threemf.read(sys.argv[1])',
    'box = lambda vs: [min(v[i] for v in vs) for i in range(3)] + [max(v[i] for v in vs) for i in range(3)]',
    'print(json.dumps({name: box(part["vertices"]) for name, part in parts.items()}))',
  ].join('\n');
  const out = spawnSync(PYTHON, ['-I', '-B', '-c', script, join(folder, 'model.3mf')], {
    encoding: 'utf8',
    timeout: CHECK_TIMEOUT_MS,
  });
  if (out.error !== undefined) throw out.error;
  expect([out.status, out.stderr]).toEqual([0, '']);
  return JSON.parse(out.stdout) as Record<string, number[]>;
}

/** Source lines that make the stand-in's `min_gap` append each call to `log`, one line a call: the two manifolds'
 * bounding boxes and the search length, as `[x0, y0, z0, x1, y1, z1] [x0, …] search`. */
function gapLog(log: string): string {
  return [
    '_min_gap = Manifold.min_gap',
    'def _logged(self, other, search):',
    `    with open(${JSON.stringify(log)}, "a") as handle:`,
    '        handle.write(" ".join(repr([float(x) for x in one.bounding_box()]) for one in (self, other)) + " " + repr(search) + "\\n")',
    '    return _min_gap(self, other, search)',
    'Manifold.min_gap = _logged',
    '',
  ].join('\n');
}

describe('the exporter’s structural rules (docs/plans/archive/nonneural-3d-modeler.md R26(d); A23(d))', () => {
  const candidateFolder = (): string => join(tempDir().path, 'build-1', 'candidates', 'geometry');
  const refused = (folder: string, code: string): void => {
    expect(treeOf(folder)).toEqual(['build.py', 'candidate.json']);
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual({
      member: 'geometry',
      failed: code,
    });
  };

  it('InvalidConstruction names the clockwise outline as its usual cause; another bad status is named bare', () => {
    const folder = candidateFolder();
    expect(
      exportRun(
        folder,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          ['cap', 'Manifold(bad=Error.InvalidConstruction)'],
        ]),
      ),
    ).toEqual({
      status: 1,
      stdout: 'not_manifold\n',
      stderr:
        'part cap: Manifold.status() is Error.InvalidConstruction — most often an m.CrossSection outline listed clockwise, which makes it empty (its .area() is 0) so its extrude or revolve builds nothing: list the points counter-clockwise, or reverse them\n',
    });
    refused(folder, 'not_manifold');
    const other = candidateFolder();
    expect(
      exportRun(other, partsSource([['body', 'Manifold(*fixtures.cube(0, 0, 0, 10), bad=Error.NonFiniteVertex)']])),
    ).toEqual({
      status: 1,
      stdout: 'not_manifold\n',
      stderr: 'part body: Manifold.status() is Error.NonFiniteVertex\n',
    });
    refused(other, 'not_manifold');
  });

  it('parts that touch at a face are one solid and exported: a face contact is a gap of 0', () => {
    const folder = candidateFolder();
    const out = exportRun(
      folder,
      partsSource([
        ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        ['cap', 'Manifold(*fixtures.cube(0, 0, 10, 10))'],
      ]),
    );
    expect(out).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
  });

  it.each([
    [
      'a part 3 mm from the rest',
      [
        ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        ['cap', 'Manifold(*fixtures.cube(0, 0, 13, 10))'],
      ],
      'cap: a piece 3.0 mm from the rest',
    ],
    // cap, a 6 mm cube at the centre of body's 18 mm cavity, is 6 mm from every wall of it (R2-DESIGN-003).
    [
      'a part loose in another’s sealed cavity, its gap the cavity wall’s',
      [
        ['body', 'Manifold(*fixtures.cube(-10, -10, -10, 20), cavity=Manifold(*fixtures.cube(-9, -9, -9, 18)))'],
        ['cap', 'Manifold(*fixtures.cube(-3, -3, -3, 6))'],
      ],
      'cap: a piece 6.0 mm from the rest',
    ],
    // body: the hollow cube, and in its cavity a 2 mm cube of its own, 8 mm from the nearest wall; cap on top: the
    // nested piece is a separate solid, apart from the shell around it (R2-DESIGN-003).
    [
      'a piece nested in its own part’s cavity',
      [
        [
          'body',
          'Manifold(pieces=Manifold(*fixtures.cube(-10, -10, -10, 20), cavity=Manifold(*fixtures.cube(-9, -9, -9, 18))).decompose() + [Manifold(*fixtures.cube(-1, -1, -1, 2))])',
        ],
        ['cap', 'Manifold(*fixtures.cube(-10, -10, 10, 20))'],
      ],
      'body: a piece 8.0 mm from the rest',
    ],
  ] as const)('%s is parts_disconnected, naming it and its gap, nothing written', (_case, parts, apart) => {
    const folder = candidateFolder();
    const out = exportRun(folder, partsSource(parts));
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr: `the model is 2 separate groups, not one solid — ${apart}. Every part must touch or overlap the part it attaches to\n`,
    });
    refused(folder, 'parts_disconnected');
  });

  it('a gap under 0.1 mm is named to the hundredth, and a part of several pieces names each piece apart', () => {
    const out = exportRun(
      candidateFolder(),
      partsSource([
        ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        [
          'cap',
          'Manifold(pieces=[Manifold(*fixtures.cube(0, 0, 10, 10)), Manifold(*fixtures.cube(10.05, 0, 0, 1)), Manifold(*fixtures.cube(30, 0, 0, 1))])',
        ],
      ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr:
        'the model is 3 separate groups, not one solid — cap: a piece 20.0 mm from the rest; cap: a piece 0.05 mm from the rest. Every part must touch or overlap the part it attaches to\n',
    });
  });

  it('past six pieces apart the detail names six and counts the rest', () => {
    const far = Array.from({ length: 8 }, (_unused, i) => `Manifold(*fixtures.cube(${String(20 + i * 5)}, 0, 0, 1))`);
    const out = exportRun(
      candidateFolder(),
      partsSource([
        ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        ['cap', `Manifold(pieces=[Manifold(*fixtures.cube(0, 0, 10, 10)), ${far.join(', ')}])`],
      ]),
    );
    const named = [45, 40, 35, 30, 25, 20].map((gap) => `cap: a piece ${String(gap)}.0 mm from the rest`).join('; ');
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr: `the model is 9 separate groups, not one solid — ${named}; and 2 more. Every part must touch or overlap the part it attaches to\n`,
    });
  });

  it('more than 200 pieces is refused before any gap is measured', () => {
    const log = join(scratch('gaps'), 'reaches.txt');
    const out = exportRun(
      candidateFolder(),
      gapLog(log) +
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          ['cap', 'Manifold(pieces=[Manifold(*fixtures.cube(20 + 2 * i, 0, 0, 1)) for i in range(200)])'],
        ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr: 'the model is 201 separate pieces, over 200: every part must touch or overlap the part it attaches to\n',
    });
    // No min_gap call at all: the log the stand-in appends to on every call was never written.
    expect(existsSync(log)).toBe(false);
  });

  it('the join test searches only a little past the join gap, and the whole model only for the pieces apart (the R26 code review’s R1-DESIGN-001)', () => {
    const log = join(scratch('gaps'), 'reaches.txt');
    const out = exportRun(
      candidateFolder(),
      gapLog(log) +
        partsSource([
          ['body', 'Manifold(*fixtures.box(0, 0, 0, 4, 4, 4))'],
          [
            'cap',
            'Manifold(pieces=[Manifold(*fixtures.box(0, 0, 4, 4, 4, 1)), Manifold(*fixtures.box(0, 0, 6, 4, 4, 1))])',
          ],
        ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr:
        'the model is 2 separate groups, not one solid — cap: a piece 1.0 mm from the rest. Every part must touch or overlap the part it attaches to\n',
    });
    // The three pairs of pieces at 0.02 mm (body joins the cap's lower piece; the upper is tried against each), then
    // the upper piece's gap to the main group (body and the lower piece, z 0 to 5), its search doubled from 0.02 mm
    // until it finds the 1 mm gap, at 1.28 mm — short of the model's 9 mm diagonal (the R26 code review's R2-DESIGN-001).
    const body = '[0.0, 0.0, 0.0, 4.0, 4.0, 4.0]';
    const lower = '[0.0, 0.0, 4.0, 4.0, 4.0, 5.0]';
    const upper = '[0.0, 0.0, 6.0, 4.0, 4.0, 7.0]';
    const main = '[0.0, 0.0, 0.0, 4.0, 4.0, 5.0]';
    expect(readFileSync(log, 'utf8')).toBe(
      [
        `${body} ${lower} 0.02`,
        `${body} ${upper} 0.02`,
        `${lower} ${upper} 0.02`,
        ...['0.02', '0.04', '0.08', '0.16', '0.32', '0.64', '1.28'].map((search) => `${upper} ${main} ${search}`),
        '',
      ].join('\n'),
    );
  });

  it('the named gap’s search stops at the model’s diagonal: a piece 6 mm off a 1 × 4 × 1 box is found at the 9 mm diagonal (R2-DESIGN-001; the R26 unit review’s R3-REL-001)', () => {
    const log = join(scratch('gaps'), 'reaches.txt');
    const out = exportRun(
      candidateFolder(),
      gapLog(log) +
        partsSource([
          ['body', 'Manifold(*fixtures.box(0, 0, 0, 1, 4, 1))'],
          ['cap', 'Manifold(*fixtures.box(0, 0, 7, 1, 4, 1))'],
        ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr:
        'the model is 2 separate groups, not one solid — cap: a piece 6.0 mm from the rest. Every part must touch or overlap the part it attaches to\n',
    });
    // The join test, then 0.02 mm doubled to 5.12 mm, and the next doubling, 10.24 mm, cut to the 1 × 4 × 8 model's
    // diagonal, √81 = 9 mm: a whole number, so Python's `** 0.5` prints it exactly on any libm (R3-REL-001: √66 by
    // pow and by sqrt differ on some machines).
    const cap = '[0.0, 0.0, 7.0, 1.0, 4.0, 8.0]';
    const body = '[0.0, 0.0, 0.0, 1.0, 4.0, 1.0]';
    const doubled = ['0.02', '0.04', '0.08', '0.16', '0.32', '0.64', '1.28', '2.56', '5.12', '9.0'];
    expect(readFileSync(log, 'utf8')).toBe(
      [`${body} ${cap} 0.02`, ...doubled.map((search) => `${cap} ${body} ${search}`), ''].join('\n'),
    );
  });

  it('a candidate over 500,000 triangles is too_many_triangles before the structural rules: no gap is measured (R1-DESIGN-001)', () => {
    const folder = candidateFolder();
    const log = join(scratch('gaps'), 'reaches.txt');
    // cap is inside body, which the first structural rule would refuse as part_buried (and the last, the gap search,
    // never reach); its 500,000 triangles (one repeated, which only num_tri reads) and body's 12 are over the cap
    // first (the R26 unit-test review's R2-SEM-003).
    const out = exportRun(
      folder,
      gapLog(log) +
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          ['cap', 'Manifold(fixtures.box(2, 2, 2, 3, 3, 3)[0], [[0, 1, 2]] * 500_000)'],
        ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'too_many_triangles\n',
      stderr: 'the candidate holds 500012 triangles, over 500000\n',
    });
    refused(folder, 'too_many_triangles');
    expect(existsSync(log)).toBe(false);
  });

  it('a candidate of exactly 500,000 triangles passes the cap: the structural rules run, and refuse its gap (R2-SEM-004)', () => {
    const folder = candidateFolder();
    const out = exportRun(
      folder,
      partsSource([
        ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        ['cap', 'Manifold(fixtures.cube(0, 0, 13, 10)[0], [[0, 1, 2]] * 499_988)'],
      ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr:
        'the model is 2 separate groups, not one solid — cap: a piece 3.0 mm from the rest. Every part must touch or overlap the part it attaches to\n',
    });
    refused(folder, 'parts_disconnected');
  });

  it('a trim that takes the candidate over 500,000 triangles is too_many_triangles, counting the trimmed parts (R2-DESIGN-002)', () => {
    const folder = candidateFolder();
    const log = join(scratch('gaps'), 'reaches.txt');
    // The stand-in's cut is made to add the cutter's surface as a real cut does: 10 triangles on every piece it
    // returns. body and cap, face to face, are 500,000 triangles as the source made them; the trim leaves cap 10 more.
    const grows = [
      '_cut = Manifold.__sub__',
      'def _grows(self, other):',
      '    return Manifold(pieces=[Manifold(p.v, p.t + [[0, 1, 2]] * 10) for p in _cut(self, other).decompose()])',
      'Manifold.__sub__ = _grows',
      '',
    ].join('\n');
    const out = exportRun(
      folder,
      gapLog(log) +
        grows +
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          ['cap', 'Manifold(fixtures.cube(0, 0, 10, 10)[0], [[0, 1, 2]] * 499_988)'],
        ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'too_many_triangles\n',
      stderr: 'the candidate holds 500010 triangles after the trim, over 500000\n',
    });
    refused(folder, 'too_many_triangles');
    // Refused before the gap search, which grows with the triangles too.
    expect(existsSync(log)).toBe(false);
  });

  it('a hollow part keeps its sealed cavity through the trim: its outer and its cavity’s wall are exported (R2-DESIGN-003)', () => {
    const folder = candidateFolder();
    // body: a 20 mm cube with an 18 mm cavity, which decompose() gives as two pieces, the cavity's of negative volume;
    // cap sits on its top face.
    const out = exportRun(
      folder,
      partsSource([
        ['body', 'Manifold(*fixtures.cube(-10, -10, -10, 20), cavity=Manifold(*fixtures.cube(-9, -9, -9, 18)))'],
        ['cap', 'Manifold(*fixtures.cube(-10, -10, 10, 20))'],
      ]),
    );
    expect(out).toEqual({
      status: 0,
      stdout: `part body: 24 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
    expect(exportedBoxes(folder)).toEqual({ body: [-10, -10, -10, 10, 10, 10], cap: [-10, -10, 10, 10, 10, 30] });
  });

  it('a gap of exactly 0.01 mm joins, and one of 0.011 mm does not (JOIN_GAP_MM; the R26 unit-test review’s R1-SEM-005)', () => {
    // body spans x -10 to 0, so cap's x is its gap exactly.
    const joined = candidateFolder();
    expect(
      exportRun(
        joined,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(-10, 0, 0, 10))'],
          ['cap', 'Manifold(*fixtures.cube(0.01, 0, 0, 10))'],
        ]),
      ),
    ).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${joined}\n`,
      stderr: '',
    });
    const apart = candidateFolder();
    expect(
      exportRun(
        apart,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(-10, 0, 0, 10))'],
          ['cap', 'Manifold(*fixtures.cube(0.011, 0, 0, 10))'],
        ]),
      ),
    ).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr:
        'the model is 2 separate groups, not one solid — cap: a piece 0.01 mm from the rest. Every part must touch or overlap the part it attaches to\n',
    });
    refused(apart, 'parts_disconnected');
  });

  it('a gap of 0.1 mm is named with one decimal, and one just under it to the hundredth (R1-SEM-005)', () => {
    // body spans x -10 to 0: one cap piece starts at x 0.1, the other ends at x -10.099.
    const out = exportRun(
      candidateFolder(),
      partsSource([
        ['body', 'Manifold(*fixtures.cube(-10, 0, 0, 10))'],
        [
          'cap',
          'Manifold(pieces=[Manifold(*fixtures.cube(0.1, 0, 0, 1)), Manifold(*fixtures.cube(-11.099, 0, 0, 1))])',
        ],
      ]),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'parts_disconnected\n',
      stderr:
        'the model is 3 separate groups, not one solid — cap: a piece 0.1 mm from the rest; cap: a piece 0.10 mm from the rest. Every part must touch or overlap the part it attaches to\n',
    });
  });

  it('a part inside another is part_buried, whichever is listed first: burial is measured against all the others', () => {
    const later = candidateFolder();
    // cap, inside body, comes after it in the spec.
    expect(
      exportRun(
        later,
        partsSource([
          ['cap', 'Manifold(*fixtures.box(2, 2, 2, 3, 3, 3))'],
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        ]),
      ),
    ).toEqual({
      status: 1,
      stdout: 'part_buried\n',
      stderr:
        'part cap: 0.0 % of it lies outside body, under 5 % — it is hidden inside it; move it out or make it larger\n',
    });
    refused(later, 'part_buried');
    // body, inside cap, comes first in the spec: the trim never cuts it, and it is still buried.
    expect(
      exportRun(
        candidateFolder(),
        partsSource([
          ['body', 'Manifold(*fixtures.box(2, 2, 2, 3, 3, 3))'],
          ['cap', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
        ]),
      ),
    ).toEqual({
      status: 1,
      stdout: 'part_buried\n',
      stderr:
        'part body: 0.0 % of it lies outside cap, under 5 % — it is hidden inside it; move it out or make it larger\n',
    });
  });

  it('a part with 4 % outside the earlier one is buried, and one with 10 % is kept, trimmed to the part outside it', () => {
    // cap is 10 × 10 × 10 from z 10.4: 0.4 of its 10 mm height (4 %) is above body, which reaches z 20.
    expect(
      exportRun(
        candidateFolder(),
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 20))'],
          ['cap', 'Manifold(*fixtures.cube(0, 0, 10.4, 10))'],
        ]),
      ),
    ).toEqual({
      status: 1,
      stdout: 'part_buried\n',
      stderr:
        'part cap: 4.0 % of it lies outside body, under 5 % — it is hidden inside it; move it out or make it larger\n',
    });
    const folder = candidateFolder();
    expect(
      exportRun(
        folder,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 20))'],
          ['cap', 'Manifold(*fixtures.cube(0, 0, 11, 10))'],
        ]),
      ),
    ).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
    // The 3MF holds the trimmed cap (R17 amended): only its 1 mm above body, z 20 to 21; body, first, is uncut.
    expect(exportedBoxes(folder)).toEqual({ body: [0, 0, 0, 20, 20, 20], cap: [0, 0, 20, 10, 10, 21] });
  });

  it('a small part of its own is never a sliver: 0.064 mm³ touching the body is exported', () => {
    const folder = candidateFolder();
    expect(
      exportRun(
        folder,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          ['cap', 'Manifold(*fixtures.cube(0, 0, 10, 0.4))'],
        ]),
      ),
    ).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
  });

  it('a part the trim leaves as a remainder and a sliver is exported as the remainder alone: the sliver is cut away', () => {
    // cap: a cube on body's top face and a 0.6 × 1 × 1 box 0.2 mm into body's side, which the trim leaves 0.4 mm³.
    const folder = candidateFolder();
    expect(
      exportRun(
        folder,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          [
            'cap',
            'Manifold(pieces=[Manifold(*fixtures.cube(0, 0, 10, 10)), Manifold(*fixtures.box(9.8, 0, 0, 0.6, 1, 1))])',
          ],
        ]),
      ),
    ).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
    expect(exportedBoxes(folder)).toEqual({ body: [0, 0, 0, 10, 10, 10], cap: [0, 0, 10, 10, 10, 20] });
  });

  it('a part the trim leaves as slivers alone is part_buried, naming the slivers’ floor', () => {
    // cap: an 8 mm cube inside body (512 mm³) and 60 cubes of 0.78 mm on body's top face (28.5 mm³, 5.3 % — so not
    // buried); the trim cuts the inside cube away and leaves 60 pieces each under 0.5 mm³.
    const grains = 'Manifold(*fixtures.cube(0.5 + (i % 10) * 0.9, 0.5 + (i // 10) * 0.9, 10, 0.78))';
    const folder = candidateFolder();
    expect(
      exportRun(
        folder,
        partsSource([
          ['body', 'Manifold(*fixtures.cube(0, 0, 0, 10))'],
          ['cap', `Manifold(pieces=[Manifold(*fixtures.cube(1, 1, 1, 8))] + [${grains} for i in range(60)])`],
        ]),
      ),
    ).toEqual({
      status: 1,
      stdout: 'part_buried\n',
      stderr:
        'part cap: the parts before it in the spec cover all of it but slivers under 0.5 mm³ — move it out or make it larger\n',
    });
    refused(folder, 'part_buried');
  });

  it('a part whose distinct vertices share a position is pinched_surface, naming the cause and the remedy', () => {
    const folder = candidateFolder();
    const pinched = [
      'def parts():',
      '    v, t = fixtures.cube(0, 0, 0, 10)',
      '    v.append(list(v[0]))',
      '    t[0] = [8, t[0][1], t[0][2]]',
      '    return [("body", Manifold(v, t)), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]',
      '',
    ].join('\n');
    expect(exportRun(folder, pinched)).toEqual({
      status: 1,
      stdout: 'pinched_surface\n',
      stderr:
        'part body: 1 of its 9 vertices share a position with another — the surface folds onto itself or meets another at only a point or an edge (smooth_out followed by refine folds a concave outline; parts that only graze each other leave such contacts): drop smooth_out, and make parts that meet overlap clearly\n',
    });
    refused(folder, 'pinched_surface');
  });

  it('the mesh’s own merge is applied first: a vertex split for its properties is one vertex, never a pinch', () => {
    const folder = candidateFolder();
    const split = [
      'def parts():',
      '    v, t = fixtures.cube(0, 0, 0, 10)',
      '    v.append(list(v[0]))',
      '    t[0] = [8, t[0][1], t[0][2]]',
      '    body = Manifold(v, t)',
      '    mesh = _Mesh(v, t)',
      '    mesh.merge_from_vert, mesh.merge_to_vert = [8], [0]',
      '    body.to_mesh = lambda: mesh',
      '    return [("body", body), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]',
      '',
    ].join('\n');
    expect(exportRun(folder, split)).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
    expect(verdict(folder)).toEqual({ status: 0, defects: [], stderr: '' });
  });
});

describe('the exporter refuses rather than writes a candidate certain to fail (R14, R17; code review cr3 R1)', () => {
  const candidateFolder = (): string => join(tempDir().path, 'build-1', 'candidates', 'geometry');

  it('parts() that is not a list of (name, Manifold) pairs is export_failed, the code as stdout’s last line', () => {
    const bare = exportRun(
      candidateFolder(),
      'def parts():\n    return [Manifold(*fixtures.cube(0, 0, 0, 10)), Manifold(*fixtures.cube(0, 0, 10, 10))]\n',
    );
    expect(bare).toEqual({
      status: 1,
      stdout: 'export_failed\n',
      stderr: 'parts() yielded a Manifold item, not a (name, Manifold) pair\n',
    });
    const scalar = exportRun(candidateFolder(), 'def parts():\n    return 5\n');
    expect(scalar).toEqual({
      status: 1,
      stdout: 'export_failed\n',
      stderr: 'parts() returned int, not a list of (name, Manifold) pairs\n',
    });
  });

  // R11-RELIABILITY-007: a name given to two parts is a file the checker refuses (two objects named body), so the
  // exporter refuses it, naming it, before it writes anything.
  it('a part name given more than once is duplicate_part, before any file is written', () => {
    const folder = candidateFolder();
    const out = exportRun(
      folder,
      [
        'def parts():',
        '    return [("body", Manifold(*fixtures.cube(0, 0, 0, 10))), ("body", Manifold(*fixtures.cube(0, 0, 5, 10))),',
        '            ("cap", Manifold(*fixtures.cube(0, 0, 10, 10))), ("body", Manifold(*fixtures.cube(0, 0, 0, 5)))]',
        '',
      ].join('\n'),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'duplicate_part\n',
      stderr: 'part body is given 3 times; each spec part is one Manifold\n',
    });
    expect(treeOf(folder)).toEqual(['build.py', 'candidate.json']);
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual({
      member: 'geometry',
      failed: 'duplicate_part',
    });
  });

  // R11-RELIABILITY-008: the harness keeps a long stdout's head, so the source's own prints never reach stdout — the
  // code stays its last line — and their last bytes reach stderr as one note, the whole stderr within 2,000 bytes.
  it('the source’s own output never reaches stdout: its end is one bounded stderr note, the refusal code still stdout’s last line', () => {
    const out = exportRun(
      candidateFolder(),
      ['print("x" * 25000)', 'def parts():', '    print("in parts")', '    raise ValueError("nope")', ''].join('\n'),
    );
    const header = "the source's own output, 25010 bytes, its end:";
    const printed = `${'x'.repeat(25_000)}\nin parts\n`;
    const body = printed.slice(printed.length - (1_000 - header.length - 2));
    expect(out).toEqual({
      status: 1,
      stdout: 'export_failed\n',
      stderr: `${header}\n${body}\nValueError: nope\n`,
    });
    expect(Buffer.byteLength(out.stderr, 'utf8')).toBeLessThanOrEqual(2_000);
  });

  it('a passing source’s prints and raw writes to fd 1 and 2 are noted on stderr; stdout is the summary alone', () => {
    const folder = candidateFolder();
    const out = exportRun(
      folder,
      [
        'import os',
        'os.write(1, b"raw\\n")',
        'def parts():',
        '    print("debug")',
        '    os.write(2, b"err\\n")',
        '    return [("body", Manifold(*fixtures.cube(0, 0, 0, 10))), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]',
        '',
      ].join('\n'),
    );
    expect(out).toEqual({
      status: 0,
      stdout: `part body: 12 triangles (3mf)\npart cap: 12 triangles (3mf)\nexported: ${folder}\n`,
      stderr: "the source's own output, 14 bytes:\nraw\nerr\ndebug\n\n",
    });
  });

  it('a refusal’s detail is cut to the 999 bytes the note leaves, whole characters only', () => {
    const out = exportRun(candidateFolder(), 'def parts():\n    raise ValueError("é" * 5000)\n');
    expect(out).toEqual({ status: 1, stdout: 'export_failed\n', stderr: `ValueError: ${'é'.repeat(493)}\n` });
  });

  it('the STEP cap is the whole file’s: two parts each under it but over it together are step_too_detailed', () => {
    const out = exportRun(
      candidateFolder(),
      [
        'def parts():',
        '    return [("body", Manifold(*fixtures.subdivided_cube(0, 0, 0, 10, 32))),',
        '            ("cap", Manifold(*fixtures.subdivided_cube(0, 0, 10, 10, 32)))]',
        '',
      ].join('\n'),
    );
    expect(out).toEqual({
      status: 1,
      stdout: 'step_too_detailed\n',
      stderr: 'the STEP would hold 24576 triangles after decimation, over 20000\n',
    });
  });

  it('two parts over the cap together are decimated against their shares of it, and exported', () => {
    const folder = candidateFolder();
    const out = exportRun(
      folder,
      [
        'def parts():',
        '    return [("body", Manifold(*fixtures.subdivided_cube(0, 0, 0, 10, 32), small=Manifold(*fixtures.cube(0, 0, 0, 10)))),',
        '            ("cap", Manifold(*fixtures.subdivided_cube(0, 0, 10, 10, 32), small=Manifold(*fixtures.cube(0, 0, 10, 10))))]',
        '',
      ].join('\n'),
    );
    expect(out).toEqual({
      status: 0,
      stdout: `part body: 12288 triangles (3mf)\npart cap: 12288 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toMatchObject({
      step: 'faceted-decimated',
      triangles: 24576,
    });
    expect(verdict(folder)).toEqual({ status: 0, defects: [], stderr: '' });
  });

  // R13-DESIGN-001: the STEP is the spec's to ask for. The checker reads model.step and its cap (k) only when the
  // spec's formats name step, and publish copies it only then — so a 3MF-only spec gets no STEP, and the STEP's cap
  // never refuses its candidate; a spec that names step still fails step_too_detailed (the whole-file test above).
  it('a 3MF-only spec over the STEP cap is exported with no STEP, and the checker certifies it (code review R13-DESIGN-001)', () => {
    const folder = candidateFolder();
    const spec = specFor(folder, ['3mf'], 2);
    const out = run('export.py', [
      spec,
      folder,
      FAKE_MANIFOLD +
        [
          'def parts():',
          '    return [("body", Manifold(*fixtures.subdivided_cube(0, 0, 0, 10, 32))),',
          '            ("cap", Manifold(*fixtures.subdivided_cube(0, 0, 10, 10, 32)))]',
          '',
        ].join('\n'),
    ]);
    expect(out).toEqual({
      status: 0,
      stdout: `part body: 12288 triangles (3mf)\npart cap: 12288 triangles (3mf)\nexported: ${folder}\n`,
      stderr: '',
    });
    expect(treeOf(folder)).toEqual(['build.py', 'candidate.json', 'model.3mf']);
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual({
      member: 'geometry',
      model: 'manifold3d',
      files: ['build.py', 'candidate.json', 'model.3mf'],
      materials: 'multi',
      step: 'none',
      triangles: 24576,
    });
    expect(certified(folder, spec)).toEqual({ status: 0, ok: true, defects: [], stderr: '' });
  });

  it('a failed rerun supersedes the earlier candidate: its candidate.json says so, the checker refuses the folder, prepare skips it', () => {
    const folder = candidateFolder();
    const good =
      'def parts():\n    return [("body", Manifold(*fixtures.cube(0, 0, 0, 10))), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]\n';
    expect(exportRun(folder, good).status).toBe(0);
    expect(verdict(folder)).toEqual({ status: 0, defects: [], stderr: '' });
    const rerun = exportRun(folder, 'def broken(:');
    expect(rerun.status).toBe(1);
    expect(rerun.stdout).toBe('export_failed\n');
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual({
      member: 'geometry',
      failed: 'export_failed',
    });
    expect(verdict(folder)).toEqual({
      status: 1,
      defects: [{ code: 'candidate_json', detail: 'the last export failed: export_failed' }],
      stderr: '',
    });
    const candidates = join(folder, '..');
    const review = join(candidates, '..', 'review');
    expect(run('prepare.py', [join(CHECKS, 'fixtures', 'good', 'spec.json'), candidates, review])).toEqual({
      status: 1,
      stdout: `no_candidates: ${candidates} holds no candidate folder with an exported candidate.json\n`,
      stderr: '',
    });
  });
});

// ------------------------------------------------- what the checker and the exporter refuse (code review cr3, round 2)

describe('the readers refuse a value the checker cannot measure, never a crash (R17; code review cr3 R2)', () => {
  it('an infinite COLOUR_RGB real, or one outside 0..1, is bad_step', () => {
    expect(
      verdict(editedStep('good', "#238=COLOUR_RGB('',1.0,0.0,0.0);", "#238=COLOUR_RGB('',1.E999,0.0,0.0);")),
    ).toEqual({
      status: 1,
      defects: [{ code: 'bad_step', detail: '#238 COLOUR_RGB has a component inf, not a real in 0..1' }],
      stderr: '',
    });
    expect(verdict(editedStep('good', "#238=COLOUR_RGB('',1.0,0.0,0.0);", "#238=COLOUR_RGB('',2.0,0.0,0.0);"))).toEqual(
      {
        status: 1,
        defects: [{ code: 'bad_step', detail: '#238 COLOUR_RGB has a component 2.0, not a real in 0..1' }],
        stderr: '',
      },
    );
  });

  it('a CARTESIAN_POINT with a non-finite coordinate is bad_step', () => {
    expect(
      verdict(
        editedStep('good', "#24=CARTESIAN_POINT('',(10.0,10.0,0.0));", "#24=CARTESIAN_POINT('',(1.E999,10.0,0.0));"),
      ),
    ).toEqual({
      status: 1,
      defects: [{ code: 'bad_step', detail: '#24 CARTESIAN_POINT is not three finite reals: [inf, 10.0, 0.0]' }],
      stderr: '',
    });
  });

  it('an m:color that is not hex, and a build naming no object, are bad_3mf', () => {
    const notHex = edited3mf('good', [['<m:color color="#ff0000ff"/>', '<m:color color="#GG0000ff"/>']]);
    expect(verdict(notHex).defects[0]).toEqual({
      code: 'bad_3mf',
      detail: 'an m:color has color #GG0000ff, not #rrggbb or #rrggbbaa',
    });
    const empty = edited3mf('good', [
      ['<item objectid="3"/>', ''],
      ['<item objectid="4"/>', ''],
    ]);
    expect(verdict(empty).defects[0]).toEqual({ code: 'bad_3mf', detail: 'the build names no object' });
  });

  it('prepare writes every candidate’s report and the summary when one cannot be drawn', () => {
    const { candidates, review, spec } = preparedBuild({ geometry: 'good', 'geometry-b': 'good' });
    const notHex = edited3mf('good', [['<m:color color="#ff0000ff"/>', '<m:color color="#GG0000ff"/>']]);
    cpSync(join(notHex, 'model.3mf'), join(candidates, 'geometry', 'model.3mf'));
    expect(run('prepare.py', [spec, candidates, review])).toEqual({
      status: 0,
      stdout: 'PREPARED 2: geometry bad_3mf, geometry-b ok\n',
      stderr: '',
    });
    expect(existsSync(join(review, 'summary.json'))).toBe(true);
  });

  it('the rasterizer draws a mesh of no triangles as four white images', () => {
    const script = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(CHECKS)})`,
      'import numpy as np, raster',
      'images = raster.render(np.zeros((0, 3)), np.zeros((0, 3), dtype=np.int64), np.zeros((0, 3), dtype=np.uint8))',
      'print(len(images), all(i.shape == (512, 512, 3) and int(i.min()) == 255 for i in images))',
    ].join('\n');
    const out = spawnSync(PYTHON, ['-I', '-B', '-c', script], { encoding: 'utf8', timeout: 60_000 });
    expect([out.stdout, out.stderr]).toEqual(['4 True\n', '']);
  });
});

describe('a csg_run that ends without a candidate supersedes the earlier one (R14; code review cr3 R2)', () => {
  const good =
    'def parts():\n    return [("body", Manifold(*fixtures.cube(0, 0, 0, 10))), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]\n';
  const failureRecord = { member: 'geometry', failed: 'export_failed' };

  for (const [name, source, stderr] of [
    ['sys.exit(0)', 'import sys\nsys.exit(0)\n', 'SystemExit: 0\n'],
    ['raise SystemExit(3)', 'raise SystemExit(3)\n', 'SystemExit: 3\n'],
  ] as const) {
    it(`a source that runs ${name} is export_failed, its record superseding the earlier candidate`, () => {
      const folder = join(tempDir().path, 'build-1', 'candidates', 'geometry');
      expect(exportRun(folder, good).status).toBe(0);
      expect(exportRun(folder, source)).toEqual({ status: 1, stdout: 'export_failed\n', stderr });
      expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual(failureRecord);
    });
  }
});

// ------------------------------------------------- the exporter's own bound (code review R14-DESIGN-001)

/**
 * One export run with the exporter's bound cut to `bound` seconds, after `prelude` (Python lines run first). The bound
 * is the module constant `RUN_BOUND_S`, never an argument or an environment variable, so nothing a call carries can
 * set it: the test sets it on the imported module before `main` runs.
 */
function boundedExport(
  bound: number,
  args: readonly string[],
  prelude: readonly string[] = [],
): { status: number; stdout: string; stderr: string } {
  const script = [
    'import sys',
    `sys.path.insert(0, ${JSON.stringify(CHECKS)})`,
    ...prelude,
    'import export',
    `export.RUN_BOUND_S = ${String(bound)}`,
    'raise SystemExit(export.main(sys.argv[1:]))',
  ].join('\n');
  const out = spawnSync(PYTHON, ['-I', '-B', '-c', script, ...args], { encoding: 'utf8', timeout: 120_000 });
  if (out.error !== undefined) throw out.error;
  return { status: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
}

describe('the exporter bounds its own work under the command’s, so a run past it still writes its failure record back (R14; code review R14-DESIGN-001)', () => {
  // The harness writes nothing back from a call past the command's bound, and the container's copy of the candidate
  // folder starts empty: these runs start from an empty folder, as there, and the source (or the GLB's load) sleeps
  // 3 s, past a bound of 0.5 s — unbounded, each would export a candidate that passes.
  const good =
    'def parts():\n    return [("body", Manifold(*fixtures.cube(0, 0, 0, 10))), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]\n';
  const passedBound = 'the export ran past its bound of 0.5 s and was stopped\n';

  it('csg_run: a source past the bound is export_timeout, the folder holding its build.py and the failure record alone', () => {
    const folder = join(tempDir().path, 'build-1', 'candidates', 'geometry');
    const source = `${FAKE_MANIFOLD}import time\ntime.sleep(3)\n${good}`;
    expect(boundedExport(0.5, [join(CHECKS, 'fixtures', 'good', 'spec.json'), folder, source])).toEqual({
      status: 1,
      stdout: 'export_timeout\n',
      stderr: passedBound,
    });
    expect(readdirSync(folder).sort(byCodeUnit)).toEqual(['build.py', 'candidate.json']);
    expect(readFileSync(join(folder, 'candidate.json'), 'utf8')).toBe(
      '{\n  "member": "geometry",\n  "failed": "export_timeout"\n}\n',
    );
  });

  it('a source that kills its own process is export_failed, named by the signal, the code still stdout’s last line', () => {
    const folder = join(tempDir().path, 'build-1', 'candidates', 'geometry');
    expect(exportRun(folder, 'import os, signal\nos.kill(os.getpid(), signal.SIGKILL)\n')).toEqual({
      status: 1,
      stdout: 'export_failed\n',
      stderr: 'the export ended by signal SIGKILL\n',
    });
    expect(readFileSync(join(folder, 'candidate.json'), 'utf8')).toBe(
      '{\n  "member": "geometry",\n  "failed": "export_failed"\n}\n',
    );
  });

  // The work process's group is set by one call, never two. On macOS two processes calling setpgid for one process at
  // once (the shell idiom: the parent for the child, and the child for itself) make one of them fail with EPERM about
  // once in a thousand forks, more under load: the exporter then ended 1 with a PermissionError traceback and no
  // candidate (the unit case "a spec that does not load" failed once, in a vitest related run under load; reproduced
  // 2026-11-28 at 1 in 800 loops of four runs under 14 busy processes). The stand-in below is that failure made
  // deterministic: it refuses, with EPERM, any second call naming a process.
  it('the work process’s group is set by one setpgid call: a second for the same process is refused with EPERM, as a racing one is on macOS', () => {
    const root = tempDir().path;
    const folder = join(root, 'build-1', 'candidates', 'geometry');
    const marks = join(root, 'setpgid');
    const prelude = [
      'import os',
      '_real_setpgid = os.setpgid',
      'def _once(pid, pgid):',
      '    target = pid or os.getpid()',
      '    try:',
      `        os.close(os.open(${JSON.stringify(marks)} + "." + str(target), os.O_CREAT | os.O_EXCL))`,
      '    except FileExistsError:',
      '        raise PermissionError(1, "Operation not permitted")',
      '    _real_setpgid(pid, pgid)',
      'os.setpgid = _once',
    ];
    const out = boundedExport(
      60,
      [join(CHECKS, 'fixtures', 'good', 'spec.json'), folder, FAKE_MANIFOLD + good],
      prelude,
    );
    expect({ status: out.status, stderr: out.stderr }).toEqual({ status: 0, stderr: '' });
    expect(readdirSync(root).filter((name) => name.startsWith('setpgid.'))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toMatchObject({ member: 'geometry' });
  });
});

// ------------------------------------------------- the exporter's spec (code review cr3, round 3)

describe('the exporter refuses what it cannot run (R14; code review cr3 R3)', () => {
  const good =
    'def parts():\n    return [("body", Manifold(*fixtures.cube(0, 0, 0, 10))), ("cap", Manifold(*fixtures.cube(0, 0, 10, 10)))]\n';

  it('a spec that does not load is export_failed, its record superseding the earlier candidate', () => {
    const folder = join(tempDir().path, 'build-1', 'candidates', 'geometry');
    expect(exportRun(folder, good).status).toBe(0);
    const notJson = join(folder, '..', '..', 'not-a-spec.json');
    writeFileSync(notJson, 'not json');
    expect(run('export.py', [notJson, folder, good])).toEqual({
      status: 1,
      stdout: 'export_failed\n',
      stderr: 'the spec does not load: JSONDecodeError: Expecting value: line 1 column 1 (char 0)\n',
    });
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual({
      member: 'geometry',
      failed: 'export_failed',
    });
    const summary = join(folder, '..', '..', 'summary.json');
    writeFileSync(summary, JSON.stringify({ candidates: [] }));
    expect(exportRun(folder, good).status).toBe(0);
    const rerun = run('export.py', [summary, folder, good]);
    expect([rerun.status, rerun.stdout]).toEqual([1, 'export_failed\n']);
    expect(rerun.stderr).toMatch(/^the spec does not load: ValueError: /);
    expect(JSON.parse(readFileSync(join(folder, 'candidate.json'), 'utf8'))).toEqual({
      member: 'geometry',
      failed: 'export_failed',
    });
  });
});
