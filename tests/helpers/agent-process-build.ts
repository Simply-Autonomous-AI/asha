// A test image's agent as a program of its own (docs/plans/chat.md, step 12a): the images' `src/main.ts` compiled with the
// repository's own TypeScript settings into a folder of the test's own, laid out as an image lays its files out under
// /app: `package.json` of type module, the SDK and `src/shared` beside the image's code, its `image.json`, and
// `node_modules` linked to the repository's, which the SDK's OpenTelemetry packages are read from. Node cannot run the
// sources as they are (the SDK uses syntax Node's type stripping does not take, and its imports name `.js` files that
// are `.ts` here), and the real build's `dist/` is what `npm run build` last wrote, not the tree under test.

import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const ROOT = resolve(import.meta.dirname, '..', '..');
/** The most a compile may take: the whole compile of two images takes a few seconds on an idle machine. */
const COMPILE_TIMEOUT_MS = 120_000;
/** What `buildAgents` needs to fail cleanly: its compile's bound, and the folder it removes after one that ran out. */
const CLEAN_FAILURE_MS = 10_000;
/**
 * The time a test's `beforeAll` gives `buildAgents`: more than its own bound, so a compile that runs out is killed and its
 * folder removed by `buildAgents` itself, and never abandoned by a hook that gave up first, with its compiler running on
 * (a hook's default is 10 s, which a busy machine's compile can pass).
 */
export const BUILD_AGENTS_BUDGET_MS = COMPILE_TIMEOUT_MS + CLEAN_FAILURE_MS;
/** The time `remove()` is given: one folder's removal. */
export const REMOVE_AGENTS_BUDGET_MS = CLEAN_FAILURE_MS;

/** One image's compiled agent: the folder it is in, and the file a program runs. */
export interface BuiltAgents {
  readonly folder: string;
  /** The file `node` runs for the image of that name. */
  main(image: string): string;
  /** Removes the folder. */
  remove(): Promise<void>;
}

/**
 * Compiles the agents of `images` (each `images/<name>/src/main.ts`), fails with tsc's own words when one does not
 * compile, and lays them out as above.
 */
export async function buildAgents(images: readonly string[]): Promise<BuiltAgents> {
  const folder = await mkdtemp(join(tmpdir(), 'asha-agents-'));
  try {
    const out = join(folder, 'out');
    const project = join(folder, 'tsconfig.json');
    await writeFile(
      project,
      JSON.stringify({
        extends: join(ROOT, 'tsconfig.json'),
        compilerOptions: {
          noEmit: false,
          outDir: out,
          rootDir: ROOT,
          typeRoots: [join(ROOT, 'node_modules', '@types')],
        },
        include: [],
        files: images.map((name) => join(ROOT, 'images', name, 'src', 'main.ts')),
      }),
    );
    // Its exit status is read: an image that does not compile fails here, naming tsc's errors.
    await run(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', project], {
      cwd: ROOT,
      timeout: COMPILE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    await writeFile(join(out, 'package.json'), '{"type":"module"}\n');
    await symlink(join(ROOT, 'node_modules'), join(out, 'node_modules'), 'dir');
    await Promise.all(
      images.map(async (name) => {
        await mkdir(join(out, 'images', name), { recursive: true });
        await cp(join(ROOT, 'images', name, 'image.json'), join(out, 'images', name, 'image.json'));
      }),
    );
    return {
      folder,
      main: (image) => join(out, 'images', image, 'src', 'main.js'),
      remove: () => rm(folder, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}
