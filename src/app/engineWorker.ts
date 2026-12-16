/**
 * Starts the analysis worker from its own module file (dev server and the normal build).
 * The single-file build swaps this module for `engineWorker.inline.ts` (see vite.config.ts).
 */
export function spawnEngineWorker(): Worker {
  return new Worker(new URL('../worker/engine.worker.ts', import.meta.url), { type: 'module' });
}
