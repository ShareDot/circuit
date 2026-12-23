// Shared paths take only added lines: two claims may name one exactly, and an open PR that only
// adds lines to one doesn't overlap there. Configured per-repository in `circuit.config.json`.
import { loadConfig } from '../config.mjs';

export function sharedPaths(cwd = process.cwd()) {
  return loadConfig({ cwd }).sharedPaths;
}

export const isSharedPath = (p, paths = sharedPaths()) => paths.includes(p);
