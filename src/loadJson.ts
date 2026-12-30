// The game's data files (the terrain's index, the buildings) fetched so that a connection dropped
// for a moment doesn't cost them: tried again a few times, waiting longer each time, and told apart
// from a file that simply isn't there.

/** The file isn't on the server (or the server answered with a page instead of it): no use asking again at once. */
export class MissingFile extends Error {}

export interface LoadJsonOptions {
  /** Waits before each try after the first, ms (as many tries as there are waits, and one). */
  waits?: readonly number[];
  /** A try that has taken this long is given up, ms. */
  timeout?: number;
  /** How the first try uses the browser's cache (the later ones always ask the server). */
  cache?: RequestCache;
}

/** In all ~7 s of waiting: past that the player is told, and can ask again (ui/sceneryNotice.ts). */
const WAITS = [1000, 2000, 4000] as const;
const TIMEOUT_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function loadJson<T>(url: string, { waits = WAITS, timeout = TIMEOUT_MS, cache }: LoadJsonOptions = {}): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await once<T>(url, timeout, i === 0 ? cache : 'no-cache');
    } catch (err) {
      if (err instanceof MissingFile || i >= waits.length) throw err;
      await sleep(waits[i]);
    }
  }
}

async function once<T>(url: string, timeout: number, cache: RequestCache | undefined): Promise<T> {
  const res = await fetch(url, { cache, signal: AbortSignal.timeout(timeout) });
  if (res.status === 404) throw new MissingFile(`${url} isn't on the server`);
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const text = await res.text();
  // (Vite answers a file it hasn't got with the game's own page.)
  if (/^\s*</.test(text)) throw new MissingFile(`${url} isn't on the server (it answered with a page)`);
  return JSON.parse(text) as T;
}
