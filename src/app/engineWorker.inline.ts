// Single-file build: the worker is bundled into the page and started from a blob URL as a classic
// script, because a page opened from file:// can load neither other files nor blob: module workers.
import EngineWorker from '../worker/engine.worker?worker&inline';

export function spawnEngineWorker(): Worker {
  return new EngineWorker();
}
