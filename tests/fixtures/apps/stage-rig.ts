// The kit's stage on the apps' fake DOM (tests/fixtures/apps/app-dom.ts) with a recording 2D context, as
// tests/unit/app-kit-stage.dom.test.ts and its internal twin, app-kit-stage-tree.dom.test.ts, build it: a host of
// 1280 × 470 in a window whose reduced motion, pixel ratio and 2D context a case sets.

import { browserEnv, type StageEnv } from '../../../src/app-kit/stage.js';
import type { DrawCall } from '../../helpers/fake-canvas.js';
import { AppCanvas, AppWindow, gradientContext, type AppElement } from './app-dom.js';

export interface Rig {
  readonly win: AppWindow;
  readonly host: AppElement;
  readonly calls: DrawCall[];
  readonly env: StageEnv;
}

export function rig(
  options: { readonly reduced?: boolean; readonly ratio?: number; readonly context?: boolean } = {},
): Rig {
  const win = new AppWindow();
  win.reducedMotion = options.reduced ?? false;
  win.devicePixelRatio = options.ratio ?? 1;
  const { ctx, calls } = gradientContext();
  win.document.canvasContext = () => (options.context === false ? null : ctx);
  const host = win.document.createElement('div');
  host.rect = { width: 1280, height: 470 };
  win.document.body.append(host);
  return { win, host, calls, env: browserEnv(win.asWindow()) };
}

/** The stage's canvas in `host`; throws when it has none. */
export const canvasOf = (host: AppElement): AppCanvas => {
  const canvas = host.children.find((c) => c instanceof AppCanvas);
  if (!(canvas instanceof AppCanvas)) throw new Error('the stage has no canvas');
  return canvas;
};
