// Snapshots of the flight kept small. As the objects they come as, five minutes of them take well over
// 100 MB: every number, name and little list a thing of its own. But one is laid out like the next, so
// the layout is kept once, and each snapshot as a row of plain numbers in it; what isn't a number (a
// name, yes or no, nothing) is a number too, its place in a list of all those seen. And most of them
// stay the same for seconds on end (the engines that aren't lit, the other tower): those are kept once
// for each block of snapshots. One asked for is built again just as it was, to the last digit.

/** How a value is laid out: a number, something else simple, a list, or an object and its fields. */
type Layout = 'number' | 'other' | Layout[] | { keys: string[]; of: Layout[] };

/** Snapshots of one layout, in a row. */
interface Block {
  layout: Layout;
  /** Numbers in each. */
  width: number;
  rows: Float64Array;
  count: number;
  /** Once it's full: which numbers change within it (rows holds only those), and one whole snapshot for the rest. */
  packed: { changing: Uint16Array; whole: Float64Array } | null;
}

const BLOCK = 150;

export class SnapshotStore<S extends object> {
  private blocks: Block[] = [];
  private others: unknown[] = [];
  private otherIx = new Map<unknown, number>();
  private count = 0;
  /** The last few built again, by place (playback asks for the same two for many frames). */
  private built = new Map<number, S>();
  /** Where write() has got to. */
  private at = 0;

  /** Keeps at least this many, dropping the oldest (a block at a time). */
  constructor(private capacity: number) {}

  get length(): number {
    return this.count;
  }

  clear(): void {
    this.blocks = [];
    this.others = [];
    this.otherIx.clear();
    this.count = 0;
    this.built.clear();
  }

  push(s: S): void {
    this.built.clear();
    let b = this.blocks[this.blocks.length - 1];
    if (!b || b.count === BLOCK || !this.writeRow(b, s)) {
      const layout = b && b.count === BLOCK && this.fits(b, s) ? b.layout : layoutOf(s);
      if (b) pack(b);
      const width = widthOf(layout);
      b = { layout, width, rows: new Float64Array(BLOCK * width), count: 0, packed: null };
      this.blocks.push(b);
      this.writeRow(b, s);
    }
    b.count++;
    this.count++;
    while (this.count - this.blocks[0].count >= this.capacity) this.count -= this.blocks.shift()!.count;
  }

  /** The snapshot in this place (0: the oldest kept). */
  get(i: number): S {
    let s = this.built.get(i);
    if (s) return s;
    const [b, row] = this.find(i);
    this.at = 0;
    s = this.read(b.layout, rowOf(b, row)) as S;
    if (this.built.size >= 4) this.built.delete(this.built.keys().next().value!);
    this.built.set(i, s);
    return s;
  }

  /** A number at the top of the snapshot in this place (its time), without building the rest. */
  number(i: number, key: keyof S & string): number {
    const [b, row] = this.find(i);
    const top = b.layout as { keys: string[]; of: Layout[] };
    let at = 0;
    for (let k = 0; top.keys[k] !== key; k++) at += widthOf(top.of[k]);
    if (!b.packed) return b.rows[row * b.width + at];
    const k = b.packed.changing.indexOf(at);
    return k < 0 ? b.packed.whole[at] : b.rows[row * b.packed.changing.length + k];
  }

  /** What it all takes, bytes (near enough: the numbers). */
  get bytes(): number {
    return this.blocks.reduce((n, b) => n + b.rows.byteLength + (b.packed ? b.packed.whole.byteLength + b.packed.changing.byteLength : 0), 0);
  }

  private find(i: number): [Block, number] {
    let n = i;
    for (const b of this.blocks) {
      if (n < b.count) return [b, n];
      n -= b.count;
    }
    throw new RangeError(`no snapshot ${i}`);
  }

  private fits(b: Block, s: S): boolean {
    this.at = 0;
    return this.write(b.layout, s, new Float64Array(b.width));
  }

  /** Writes it as the block's next row; false (and nothing kept) if it's laid out some other way. */
  private writeRow(b: Block, s: S): boolean {
    this.at = b.count * b.width;
    return this.write(b.layout, s, b.rows);
  }

  private write(l: Layout, x: unknown, out: Float64Array): boolean {
    if (l === 'number') {
      if (typeof x !== 'number') return false;
      out[this.at++] = x;
      return true;
    }
    if (l === 'other') {
      if (typeof x === 'number' || (typeof x === 'object' && x !== null)) return false;
      let ix = this.otherIx.get(x);
      if (ix === undefined) {
        ix = this.others.length;
        this.others.push(x);
        this.otherIx.set(x, ix);
      }
      out[this.at++] = ix;
      return true;
    }
    if (typeof x !== 'object' || x === null) return false;
    if (Array.isArray(l)) {
      if (!Array.isArray(x) || x.length !== l.length) return false;
      for (let i = 0; i < l.length; i++) if (!this.write(l[i], x[i], out)) return false;
      return true;
    }
    if (Array.isArray(x)) return false;
    let i = 0;
    for (const key in x) {
      if (l.keys[i] !== key || !this.write(l.of[i], (x as Record<string, unknown>)[key], out)) return false;
      i++;
    }
    return i === l.keys.length;
  }

  private read(l: Layout, rows: Float64Array): unknown {
    if (l === 'number') return rows[this.at++];
    if (l === 'other') return this.others[rows[this.at++]];
    if (Array.isArray(l)) return l.map((x) => this.read(x, rows));
    const out: Record<string, unknown> = {};
    for (let i = 0; i < l.keys.length; i++) out[l.keys[i]] = this.read(l.of[i], rows);
    return out;
  }
}

/** A block no more is written to: only the numbers that change within it are kept for each snapshot. */
function pack(b: Block): void {
  const { width, rows, count } = b;
  const changing: number[] = [];
  for (let k = 0; k < width; k++) {
    for (let i = 1; i < count; i++) {
      if (Object.is(rows[i * width + k], rows[k])) continue;
      changing.push(k);
      break;
    }
  }
  const n = changing.length;
  const out = new Float64Array(count * n);
  for (let i = 0; i < count; i++) for (let k = 0; k < n; k++) out[i * n + k] = rows[i * width + changing[k]];
  b.packed = { changing: Uint16Array.from(changing), whole: rows.slice(0, width) };
  b.rows = out;
}

function rowOf(b: Block, row: number): Float64Array {
  if (!b.packed) return b.rows.subarray(row * b.width, (row + 1) * b.width);
  const { changing, whole } = b.packed;
  const out = whole.slice();
  for (let k = 0; k < changing.length; k++) out[changing[k]] = b.rows[row * changing.length + k];
  return out;
}

function layoutOf(x: unknown): Layout {
  if (typeof x === 'number') return 'number';
  if (typeof x !== 'object' || x === null) return 'other';
  if (Array.isArray(x)) return x.map(layoutOf);
  const keys = Object.keys(x);
  return { keys, of: keys.map((k) => layoutOf((x as Record<string, unknown>)[k])) };
}

function widthOf(l: Layout): number {
  if (typeof l === 'string') return 1;
  return (Array.isArray(l) ? l : l.of).reduce((n, x) => n + widthOf(x), 0);
}
