import type { EnvKey } from '../src/config/env';

/** Whether the continuous integration runs the specs, where nothing may be skipped. */
export const inCi = (): boolean => Boolean(process.env['CI']);

let original: NodeJS.ProcessEnv | undefined;

/** Sets variables until the function it answers puts back the environment it found. */
export function setEnv(values: Partial<Record<EnvKey, string | undefined>>): () => void {
  const found = process.env;
  const next: NodeJS.ProcessEnv = { ...found };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  process.env = next;

  return () => {
    process.env = found;
  };
}

/**
 * Sets variables for the current test; `undefined` unsets one. The environment the test started
 * with comes back after it, so a spec never leaks values into the next.
 */
export function withEnv(values: Partial<Record<EnvKey, string | undefined>>): void {
  original ??= process.env;
  setEnv(values);
}

afterEach(() => {
  if (original) {
    process.env = original;
    original = undefined;
  }
});
