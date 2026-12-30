// Scenery that wouldn't load (the ground, the buildings, the towns across the water): the player is
// told, and it's asked for again when they say so or when the connection comes back. The game flies
// on without it meanwhile, and it appears once it has come.

import { MissingFile } from '../loadJson';

/** The note on screen: what's missing (empty: nothing, no note), and what its button does. */
export interface NoticeView {
  show(missing: readonly string[], retrying: boolean): void;
}

export interface SceneryLoader {
  /**
   * Load a part of the scenery, named as the player would ("the terrain"). The promise is kept once
   * the part has loaded, however many tries that takes; it's never broken. onFailed: each time it
   * was given up on (for what waits for it).
   */
  load<T>(name: string, get: () => Promise<T>, onFailed?: (failed: boolean) => void): Promise<T>;
  /** Try everything that failed again. */
  retry(): void;
}

/** quiet: a file that isn't on the server is only logged (developing without the map data). */
export function createSceneryLoader(view: NoticeView, quiet = false): SceneryLoader {
  /** What failed: its name, and how to try it again. */
  const failed = new Map<string, () => void>();
  /** Being tried again now (still named in the note, until they've come). */
  const trying = new Set<string>();
  const show = () => view.show([...failed.keys(), ...trying], failed.size === 0);

  function load<T>(name: string, get: () => Promise<T>, onFailed?: (failed: boolean) => void): Promise<T> {
    return new Promise((resolve) => {
      const attempt = () => {
        get().then(
          (value) => {
            onFailed?.(false);
            if (trying.delete(name)) show();
            resolve(value);
          },
          (err: unknown) => {
            console.error(`${name} failed to load`, err);
            onFailed?.(true);
            trying.delete(name);
            if (quiet && err instanceof MissingFile) return;
            failed.set(name, attempt);
            show();
          },
        );
      };
      attempt();
    });
  }

  function retry(): void {
    if (!failed.size) return;
    const again = [...failed];
    failed.clear();
    for (const [name] of again) trying.add(name);
    show();
    for (const [, attempt] of again) attempt();
  }

  return { load, retry };
}

/** "the terrain, the buildings and South Padre Island" */
export function listOf(names: readonly string[]): string {
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The note itself, put in the page (hidden) now. */
export function createSceneryNotice(onRetry: () => void): NoticeView {
  const box = document.createElement('div');
  box.id = 'scenery-notice';
  box.setAttribute('role', 'status');
  box.className = 'hidden';
  box.innerHTML = '<span></span><button data-act="retry">Try again</button><button data-act="hide" aria-label="Dismiss" title="Dismiss">×</button>';
  document.body.append(box);
  const text = box.querySelector('span')!;
  const again = box.querySelector<HTMLButtonElement>('[data-act="retry"]')!;
  again.addEventListener('click', () => {
    onRetry();
    // (Not left in focus: Space would press it again in flight.)
    again.blur();
  });
  box.querySelector('[data-act="hide"]')!.addEventListener('click', () => box.classList.add('hidden'));
  window.addEventListener('online', onRetry);
  return {
    show(missing, retrying) {
      box.classList.toggle('hidden', !missing.length);
      if (!missing.length) return;
      text.textContent = retrying ? `Loading ${listOf(missing)}…` : `Couldn’t load ${listOf(missing)}. You can fly without.`;
      again.hidden = retrying;
    },
  };
}
