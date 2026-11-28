// The contact sheet the studio's evals write for the owner (docs/plans/archive/text-to-image.md R10; image-generation R19):
// previews at 512 px in a grid of `columns`, each labelled beneath, composed by Pillow in Homebrew's Python (the unit
// suite's existing need) — the sheet is written by the run, from the previews the team's own commands made, never
// drawn. Pillow's default font draws ASCII alone, so a label says " - ", never an em dash (one drew as a box on the
// sheet of 239a0d08).

import { spawnSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { expect } from 'vitest';

/** The interpreter that composes the sheet: Homebrew's, with Pillow. */
const PYTHON = '/opt/homebrew/bin/python3.14';
/** Pillow's bound: seconds for a few dozen thumbnails. */
const SHEET_MS = 60_000;

const SCRIPT = [
  'import sys',
  'from PIL import Image, ImageDraw',
  'out, n, cols = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])',
  'ims = [Image.open(p).convert("RGB") for p in sys.argv[4:4 + n]]',
  'labels = sys.argv[4 + n:]',
  'side, pad, text_h = 512, 16, 40',
  'rows = (n + cols - 1) // cols',
  'sheet = Image.new("RGB", (cols * side + (cols + 1) * pad, rows * (side + pad + text_h) + pad), (255, 255, 255))',
  'draw = ImageDraw.Draw(sheet)',
  'for i, (im, label) in enumerate(zip(ims, labels)):',
  '    im.thumbnail((side, side))',
  '    x = pad + (i % cols) * (side + pad)',
  '    y = pad + (i // cols) * (side + pad + text_h)',
  '    sheet.paste(im, (x, y))',
  '    draw.text((x, y + side + 8), label[:80], fill=(0, 0, 0))',
  'sheet.save(out, optimize=True)',
].join('\n');

/**
 * Writes `out`, a sheet of `previews` (PNG bytes) labelled by `labels`, `columns` to a row; the previews are staged in
 * `dir` (the run's own folder) and removed after.
 */
export async function writeSheet(props: {
  readonly out: string;
  readonly dir: string;
  readonly previews: readonly Buffer[];
  readonly labels: readonly string[];
  readonly columns: number;
}): Promise<void> {
  expect(props.labels.length, 'one label a preview').toBe(props.previews.length);
  const name = basename(props.out, '.png');
  const inputs = await Promise.all(
    props.previews.map(async (png, i) => {
      const file = join(props.dir, `in-${name}-${String(i + 1)}.png`);
      await writeFile(file, png);
      return file;
    }),
  );
  const made = spawnSync(
    PYTHON,
    ['-I', '-c', SCRIPT, props.out, String(inputs.length), String(props.columns), ...inputs, ...props.labels],
    { encoding: 'utf8', timeout: SHEET_MS },
  );
  if (made.error !== undefined) throw made.error;
  expect(made.status, made.stderr).toBe(0);
  await Promise.all(inputs.map((file) => rm(file)));
}
