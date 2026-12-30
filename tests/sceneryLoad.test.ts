import { afterEach, describe, expect, it, vi } from 'vitest';
import { MissingFile, loadJson } from '../src/loadJson';
import { createSceneryLoader, listOf } from '../src/ui/sceneryNotice';

const answer = (body: string, status = 200) => new Response(body, { status });
/** A server that gives these answers in turn (an Error: the connection dropped). */
function server(...answers: (Response | Error)[]) {
  const f = vi.fn(async (_url: string, _init?: RequestInit) => {
    const a = answers.shift()!;
    if (a instanceof Error) throw a;
    return a;
  });
  vi.stubGlobal('fetch', f);
  return f;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const waits = [1, 1, 1];

describe('loading a data file', () => {
  it('tries again after a dropped connection, a server error and half a file, past the browser cache', async () => {
    const f = server(new TypeError('dropped'), answer('', 503), answer('{"a":'), answer('{"a":1}'));
    expect(await loadJson('x.json', { waits })).toEqual({ a: 1 });
    expect(f).toHaveBeenCalledTimes(4);
    expect(f.mock.calls[0][1]?.cache).toBeUndefined();
    expect(f.mock.calls[1][1]?.cache).toBe('no-cache');
  });

  it('gives up after the last try', async () => {
    const f = server(...[1, 2, 3, 4].map(() => new TypeError('dropped')));
    await expect(loadJson('x.json', { waits })).rejects.toThrow('dropped');
    expect(f).toHaveBeenCalledTimes(4);
  });

  it('a file that is not there, or a page in its place, is not asked for again', async () => {
    let f = server(answer('', 404));
    await expect(loadJson('x.json', { waits })).rejects.toBeInstanceOf(MissingFile);
    expect(f).toHaveBeenCalledTimes(1);
    f = server(answer('<!doctype html><html></html>'));
    await expect(loadJson('x.json', { waits })).rejects.toBeInstanceOf(MissingFile);
    expect(f).toHaveBeenCalledTimes(1);
  });
});

describe('scenery that would not load', () => {
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it('is named, and what waits for it gets it once a retry brings it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const shown: [string[], boolean][] = [];
    const s = createSceneryLoader({ show: (m, r) => shown.push([[...m], r]) });
    let up = false;
    const get = async () => {
      if (!up) throw new Error('down');
      return 42;
    };
    const failed: boolean[] = [];
    const got: number[] = [];
    void s.load('the terrain', get, (f) => failed.push(f)).then((v) => got.push(v));
    void s.load('the buildings', get).then((v) => got.push(v));
    await settle();
    expect(shown.at(-1)).toEqual([['the terrain', 'the buildings'], false]);
    // Still down: named again, not forgotten.
    s.retry();
    expect(shown.at(-1)![1]).toBe(true);
    await settle();
    expect(shown.at(-1)).toEqual([['the terrain', 'the buildings'], false]);
    expect(got).toEqual([]);
    up = true;
    s.retry();
    await settle();
    expect(got).toEqual([42, 42]);
    expect(failed).toEqual([true, true, false]);
    expect(shown.at(-1)![0]).toEqual([]);
  });

  it('says nothing of map data that is not installed while developing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const show = vi.fn();
    void createSceneryLoader({ show }, true).load('the terrain', () => Promise.reject(new MissingFile('x')));
    await settle();
    expect(show).not.toHaveBeenCalled();
  });

  it('lists names as a sentence would', () => {
    expect([listOf(['a']), listOf(['a', 'b']), listOf(['a', 'b', 'c'])]).toEqual(['a', 'a and b', 'a, b and c']);
  });
});
