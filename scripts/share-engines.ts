// Raptors stored once. The source models carry a full copy of the engine for every one there is: the
// steered ones each a mesh of its own, and the booster's fixed outer ring merged into its body, 20
// times over: most of the file. Here every steered engine that's a copy of another uses that one's
// mesh, and the outer ring's copies are cut out of the body and left as named, placed nodes
// (Fixed_00...) of the same mesh. Nothing is simplified: each copy is checked against the engine it
// is replaced by, vertex by vertex and triangle for triangle, and one that isn't the same is left
// alone.
//
// (render/models.ts joins the ring up again as it loads: as many draw calls as before.)

import type { Document, Node, Primitive } from '@gltf-transform/core';
import * as THREE from 'three';

/**
 * How far a copy's vertex may be from the engine's, m. (Blender reduced each copy separately: most
 * vertices came out within 3 mm of each other, the odd one 10; the engine is 3 m tall.)
 */
const TOLERANCE = 0.012;
/** How far they may be on average for a fit to be right. */
const FIT = 0.004;
const RING = 20;

const triangles = (p: Primitive) => p.getIndices()!.getCount() / 3;
const materialOf = (p: Primitive) => p.getMaterial()!.getName();

/** A primitive's vertices, moved by m. */
function points(p: Primitive, m: THREE.Matrix4): THREE.Vector3[] {
  const a = p.getAttribute('POSITION')!;
  const e = [0, 0, 0];
  return Array.from({ length: a.getCount() }, (_, i) => new THREE.Vector3(...(a.getElement(i, e) as [number, number, number])).applyMatrix4(m));
}

/** The nearest of a set of points, looked up by cell. */
class Near {
  private cells = new Map<string, number[]>();
  constructor(private pts: THREE.Vector3[], private cell: number) {
    pts.forEach((p, i) => {
      const k = this.key(p.x, p.y, p.z);
      const c = this.cells.get(k);
      if (c) c.push(i);
      else this.cells.set(k, [i]);
    });
  }
  private key = (x: number, y: number, z: number, dx = 0, dy = 0, dz = 0) => `${Math.floor(x / this.cell) + dx},${Math.floor(y / this.cell) + dy},${Math.floor(z / this.cell) + dz}`;
  /** All the points within r (at most a cell) of p. */
  within(p: THREE.Vector3, r: number): number[] {
    const out: number[] = [];
    for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (let z = -1; z <= 1; z++) {
      for (const i of this.cells.get(this.key(p.x, p.y, p.z, x, y, z)) ?? []) if (this.pts[i].distanceTo(p) <= r) out.push(i);
    }
    return out;
  }
}

const worldOf = (n: Node) => new THREE.Matrix4().fromArray(n.getWorldMatrix());

/** The turn about the vehicle's axis (up) and the shift that lay the engine on its copy, or null. */
function fit(engine: THREE.Vector3[], copy: THREE.Vector3[]): THREE.Matrix4 | null {
  const mean = (v: THREE.Vector3[]) => v.reduce((s, p) => s.add(p), new THREE.Vector3()).divideScalar(v.length);
  const [ce, cc] = [mean(engine), mean(copy)];
  const near = new Near(copy, 0.5);
  const some = engine.filter((_, i) => i % 23 === 0).map((p) => p.clone().sub(ce));
  const up = new THREE.Vector3(0, 1, 0);
  /** Mean distance to the copy, and the turn and shift that would make it less. */
  const step = (turn: number, reach: number) => {
    let d = 0, s = 0, c = 0;
    for (const p of some) {
      const w = p.clone().applyAxisAngle(up, turn).add(cc);
      let best = reach;
      let at: THREE.Vector3 | null = null;
      for (const i of near.within(w, reach)) {
        const r = copy[i].distanceTo(w);
        if (r < best) [best, at] = [r, copy[i]];
      }
      d += best;
      if (!at) continue;
      const q = at.clone().sub(cc);
      s += q.x * p.z - q.z * p.x;
      c += q.x * p.x + q.z * p.z;
    }
    // (three's turn about +y: x' = x cos + z sin, z' = z cos - x sin.)
    return { d: d / some.length, better: Math.atan2(s, c) };
  };
  let turn = 0, best = Infinity;
  for (let a = 0; a < 360; a += 1.5) {
    const { d } = step((a * Math.PI) / 180, 0.1);
    if (d < best) [best, turn] = [d, (a * Math.PI) / 180];
  }
  for (let i = 0; i < 25; i++) turn = step(turn, 0.1).better;
  if (step(turn, 0.1).d > FIT) return null;
  return new THREE.Matrix4().makeTranslation(cc).multiply(new THREE.Matrix4().makeRotationY(turn)).multiply(new THREE.Matrix4().makeTranslation(ce.clone().negate()));
}

/** How to move engine a (turned about the vertical, shifted) to lie on b, every vertex of it on one of b's: null if it can't. */
function onto(a: Node, b: Node): THREE.Matrix4 | null {
  const [pa, pb] = [a.getMesh()!.listPrimitives(), b.getMesh()!.listPrimitives()];
  const pairs = pa.map((p) => ({ p, q: pb.find((x) => x.getMaterial() === p.getMaterial() && triangles(x) === triangles(p)) }));
  if (pa.length !== pb.length || pairs.some((x) => !x.q)) return null;
  const [wa, wb] = [worldOf(a), worldOf(b)];
  // (Lined up by its largest part, and checked by all of them.)
  const main = pairs.reduce((m, x) => (triangles(x.p) > triangles(m.p) ? x : m));
  const m = fit(points(main.p, wa), points(main.q!, wb));
  if (!m) return null;
  const all = new THREE.Matrix4().multiplyMatrices(m, wa);
  const same = pairs.every(({ p, q }) => {
    const near = new Near(points(q!, wb), 0.05);
    return points(p, all).every((v) => near.within(v, TOLERANCE).length > 0);
  });
  return same ? m : null;
}

/** Put a node where its world matrix is m. */
function place(node: Node, m: THREE.Matrix4): void {
  const parent = node.getParentNode();
  const local = parent ? worldOf(parent).invert().multiply(m) : m;
  node.setMatrix(local.toArray() as Parameters<Node['setMatrix']>[0]);
}

export function shareEngines(doc: Document): string[] {
  const notes: string[] = [];
  const nodes = doc.getRoot().listNodes();
  const engines = nodes.filter((n) => /^Engine_\d\d_Mesh$/.test(n.getName()));

  // The steered engines: one mesh for all that are the same.
  const kinds: Node[] = [];
  for (const n of engines) {
    let found = false;
    for (const kind of kinds) {
      const m = kind.getMesh() === n.getMesh() ? null : onto(kind, n);
      found = !!m || kind.getMesh() === n.getMesh();
      if (!found) continue;
      if (m) {
        n.setMesh(kind.getMesh());
        place(n, m.multiply(worldOf(kind)));
      }
      break;
    }
    if (!found) kinds.push(n);
  }
  notes.push(`${engines.length} steered engines, ${kinds.length} different one${kinds.length === 1 ? '' : 's'}`);

  // The outer ring, merged in the booster's body.
  const body = nodes.find((n) => n.getName() === 'Booster_Body');
  if (!body?.getMesh() || !kinds.length) return notes;
  const engine = kinds[0];
  const [bodyAt, engineAt] = [worldOf(body), worldOf(engine)];
  const parts = engine.getMesh()!.listPrimitives().map((p) => ({ p, at: points(p, engineAt), from: body.getMesh()!.listPrimitives().filter((b) => b.getMaterial() === p.getMaterial()) }));
  // Where each stands, from a part no one else in the body is made of: exactly 20 engines' worth.
  const key = parts.filter((x) => x.from.length === 1 && triangles(x.from[0]) === RING * triangles(x.p)).sort((a, b) => triangles(b.p) - triangles(a.p)).find((x) => /499/.test(materialOf(x.p)));
  if (!key) return notes;
  const all = points(key.from[0], bodyAt);
  const slots: THREE.Vector3[][] = Array.from({ length: RING }, () => []);
  for (const v of all) slots[((Math.round(((Math.atan2(v.z, v.x) / Math.PI) * 180 - 9) / 18) % RING) + RING) % RING].push(v);
  const places = slots.map((s) => fit(key.at, s));
  if (places.some((m) => !m)) {
    notes.push(`the outer ring isn't copies of the engine (${places.filter((m) => !m).length} of ${RING} don't fit): left as it is`);
    return notes;
  }
  // Every triangle of the body that is one of a copy's. (Not only near it: all of each copy is found, or none is cut.)
  const cut = new Map<Primitive, Set<number>>();
  let worst = 0;
  for (const { p, at, from } of parts) {
    if (from.length !== 1) throw new Error(`${from.length} body parts of ${materialOf(p)}`);
    const own = points(from[0], bodyAt);
    const near = new Near(own, 0.05);
    const ix = from[0].getIndices()!;
    const drop = new Set<number>();
    for (const m of places as THREE.Matrix4[]) {
      const on = new Uint8Array(own.length);
      for (const v of at) {
        const w = v.clone().applyMatrix4(m);
        const hits = near.within(w, TOLERANCE);
        if (!hits.length) throw new Error(`a vertex of ${materialOf(p)} has no match in the ring`);
        worst = Math.max(worst, Math.min(...hits.map((i) => own[i].distanceTo(w))));
        for (const i of hits) on[i] = 1;
      }
      for (let t = 0; t < ix.getCount(); t += 3) if (on[ix.getScalar(t)] && on[ix.getScalar(t + 1)] && on[ix.getScalar(t + 2)]) drop.add(t);
    }
    const want = RING * triangles(p);
    if (drop.size !== want) throw new Error(`${materialOf(p)}: ${drop.size} triangles matched, ${want} expected`);
    cut.set(from[0], drop);
  }
  for (const [p, drop] of cut) {
    if (drop.size === triangles(p)) {
      body.getMesh()!.removePrimitive(p);
      p.dispose();
      continue;
    }
    // What's left keeps only the vertices it uses.
    const ix = p.getIndices()!;
    const kept: number[] = [];
    for (let t = 0; t < ix.getCount(); t += 3) if (!drop.has(t)) kept.push(ix.getScalar(t), ix.getScalar(t + 1), ix.getScalar(t + 2));
    const used = [...new Set(kept)];
    const to = new Map(used.map((v, i) => [v, i]));
    p.setIndices(ix.clone().setArray(new Uint32Array(kept.map((v) => to.get(v)!))));
    for (const s of p.listSemantics()) {
      const a = p.getAttribute(s)!;
      const n = a.getElementSize();
      const src = a.getArray()!;
      const arr = new (src.constructor as new (n: number) => typeof src)(used.length * n);
      used.forEach((v, i) => { for (let k = 0; k < n; k++) arr[i * n + k] = src[v * n + k]; });
      p.setAttribute(s, a.clone().setArray(arr));
    }
  }
  const parent = body.getParentNode();
  (places as THREE.Matrix4[]).forEach((m, i) => {
    const node = doc.createNode(`Fixed_${String(i).padStart(2, '0')}`).setMesh(engine.getMesh());
    if (parent) parent.addChild(node);
    else doc.getRoot().listScenes()[0].addChild(node);
    place(node, m.clone().multiply(engineAt));
  });
  notes.push(`${RING} outer engines cut out of the body and placed as copies (no vertex more than ${(worst * 1000).toFixed(1)} mm from where it was)`);
  return notes;
}
