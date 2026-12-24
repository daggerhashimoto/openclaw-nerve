let running = 0;

/** Code that is fetched ahead of its use is being fetched, and a failure costs nobody anything yet. */
export function isFetchingAhead(): boolean {
  return running > 0;
}

/**
 * Fetches code before anyone asked for it. When that fails the page stays as it is: the view fetches
 * its code again when it is opened, and only then a missing build matters (register.ts).
 */
export async function fetchAhead(loads: readonly (() => Promise<unknown>)[]): Promise<void> {
  running += 1;
  try {
    await Promise.all(loads.map((load) => load().catch(() => {})));
  } finally {
    running -= 1;
  }
}
