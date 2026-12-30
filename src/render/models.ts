// Loads the Blender-built glTF models (see art/blender, `npm run models`).

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { MeshoptSimplifier } from 'three/examples/jsm/libs/meshopt_simplifier.module.js';

/**
 * Levels of detail for the vehicle models' heavier meshes, made at load time: from `distance`
 * (m, camera to the vehicle) on, draw `geometry` (same vertices, fewer triangles) instead.
 * The source models are ~0.9 M triangles for a full stack: far more than a few hundred metres
 * away can show.
 */
export const DETAIL_LEVELS = new WeakMap<THREE.BufferGeometry, { distance: number; error: number; geometry: THREE.BufferGeometry }[]>();

/** Simplification steps: allowed geometric error (m) and from what distance it's used. */
// (Each a quarter of a pixel or less where it starts, even on a Retina display (~1600 pixels
// per radian): no visible change. The first already halves the triangles of a stage seen from a
// few hundred metres, as the cameras mostly see one.)
const LOD_STEPS = [
  { distance: 120, error: 0.015 },
  { distance: 350, error: 0.045 },
  { distance: 900, error: 0.13 },
  { distance: 2500, error: 0.35 },
  { distance: 8000, error: 1.2 },
];

/** The booster's fixed outer engines: each a copy of the one engine mesh (scripts/share-engines.ts). */
const isFixedEngine = (o: THREE.Object3D) => /^Fixed_\d+$/.test(o.name);

function buildDetailLevels(root: THREE.Object3D): void {
  const done = new Set<THREE.BufferGeometry>();
  // (An engine's smaller parts too, where there's a whole ring of them.)
  const many = new Set<THREE.BufferGeometry>();
  root.traverse((o) => {
    if (isFixedEngine(o)) o.traverse((c) => c instanceof THREE.Mesh && many.add(c.geometry));
  });
  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    const g = o.geometry as THREE.BufferGeometry;
    if (done.has(g) || !g.index || g.index.count < (many.has(g) ? 300 : 6000)) return;
    done.add(g);
    const pos = g.attributes.position;
    const flat = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      flat[i * 3] = pos.getX(i);
      flat[i * 3 + 1] = pos.getY(i);
      flat[i * 3 + 2] = pos.getZ(i);
    }
    // Errors are relative to the mesh's size, in its own (possibly scaled) units.
    g.computeBoundingBox();
    const size = g.boundingBox!.getSize(new THREE.Vector3());
    const extent = Math.max(size.x, size.y, size.z) || 1;
    const scale = o.getWorldScale(new THREE.Vector3());
    const unitsPerMetre = 1 / Math.max(1e-6, Math.max(scale.x, scale.y, scale.z));
    const indices = new Uint32Array(g.index.array as ArrayLike<number>);
    const levels: { distance: number; error: number; geometry: THREE.BufferGeometry }[] = [];
    let last = indices.length;
    // (Each level from the last one: far fewer triangles to work through than the full mesh, and
    // the errors add up to no more than the coarser level's own allowance.)
    let from: Uint32Array = indices;
    for (const step of LOD_STEPS) {
      const [out] = MeshoptSimplifier.simplify(from, flat, 3, 0, (step.error * unitsPerMetre) / extent, ['LockBorder']);
      if (out.length > last * 0.7) continue; // not worth a level
      last = out.length;
      from = out;
      const lod = new THREE.BufferGeometry();
      for (const [name, attr] of Object.entries(g.attributes)) lod.setAttribute(name, attr);
      lod.setIndex(new THREE.BufferAttribute(pos.count < 65536 ? new Uint16Array(out) : out, 1));
      lod.boundingSphere = g.boundingSphere;
      lod.boundingBox = g.boundingBox;
      levels.push({ distance: step.distance, error: step.error, geometry: lod });
    }
    if (levels.length) DETAIL_LEVELS.set(g, levels);
  });
}

/**
 * The fixed outer engines joined into one mesh per material, their simpler versions too: drawn in as
 * few calls as when the file had them merged, though it now has the engine only once.
 */
function joinFixedEngines(root: THREE.Object3D): void {
  const engines: THREE.Object3D[] = [];
  root.traverse((o) => {
    if (isFixedEngine(o)) engines.push(o);
  });
  if (!engines.length) return;
  const parent = engines[0].parent!;
  const toParent = parent.matrixWorld.clone().invert();
  const partsOf = (e: THREE.Object3D) => {
    const parts: THREE.Mesh[] = [];
    e.traverse((c) => c instanceof THREE.Mesh && parts.push(c));
    return parts;
  };
  const all = engines.map(partsOf);
  all[0].forEach((first, k) => {
    const g = first.geometry as THREE.BufferGeometry;
    const n = g.attributes.position.count;
    const total = n * engines.length;
    const v = new THREE.Vector3();
    const at = new Float32Array(total * 3);
    // (Bytes and shorts, as the files have them, not floats: half the memory.)
    const normal = new Int8Array(total * 4);
    const normalMatrix = new THREE.Matrix3();
    all.forEach((parts, e) => {
      const m = toParent.clone().multiply(parts[k].matrixWorld);
      normalMatrix.getNormalMatrix(m);
      for (let i = 0; i < n; i++) {
        v.fromBufferAttribute(g.attributes.position, i).applyMatrix4(m).toArray(at, (e * n + i) * 3);
        v.fromBufferAttribute(g.attributes.normal, i).applyMatrix3(normalMatrix).normalize();
        normal.set([Math.round(v.x * 127), Math.round(v.y * 127), Math.round(v.z * 127)], (e * n + i) * 4);
      }
    });
    const box = new THREE.Box3().setFromArray(at);
    const centre = box.getCenter(new THREE.Vector3());
    const half = Math.max(...box.getSize(new THREE.Vector3()).toArray()) / 2;
    const position = new Int16Array(total * 4);
    for (let i = 0; i < total; i++) for (let c = 0; c < 3; c++) position[i * 4 + c] = Math.round(((at[i * 3 + c] - centre.getComponent(c)) / half) * 32767);
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(position, 4), 3, 0, true));
    out.setAttribute('normal', new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(normal, 4), 3, 0, true));
    for (const [name, a] of Object.entries(g.attributes)) {
      if (name === 'position' || name === 'normal') continue;
      const size = a.itemSize;
      const one = new Float32Array(n * size);
      for (let i = 0; i < n; i++) for (let c = 0; c < size; c++) one[i * size + c] = a.getComponent(i, c);
      const many = new Float32Array(total * size);
      for (let e = 0; e < engines.length; e++) many.set(one, e * one.length);
      out.setAttribute(name, new THREE.BufferAttribute(many, size));
    }
    const repeat = (ix: ArrayLike<number>) => {
      const many = new (total < 65536 ? Uint16Array : Uint32Array)(ix.length * engines.length);
      for (let e = 0; e < engines.length; e++) for (let i = 0; i < ix.length; i++) many[e * ix.length + i] = ix[i] + e * n;
      return new THREE.BufferAttribute(many, 1);
    };
    out.setIndex(repeat(g.index!.array));
    out.computeBoundingBox();
    out.computeBoundingSphere();
    const levels = DETAIL_LEVELS.get(g)?.map((l) => {
      const lod = new THREE.BufferGeometry();
      for (const [name, a] of Object.entries(out.attributes)) lod.setAttribute(name, a);
      lod.setIndex(repeat(l.geometry.index!.array));
      lod.boundingBox = out.boundingBox;
      lod.boundingSphere = out.boundingSphere;
      return { ...l, geometry: lod };
    });
    if (levels) DETAIL_LEVELS.set(out, levels);
    const mesh = new THREE.Mesh(out, first.material);
    mesh.name = `Fixed_Engines_${k}`;
    mesh.position.copy(centre);
    mesh.scale.setScalar(half);
    mesh.castShadow = first.castShadow;
    mesh.receiveShadow = first.receiveShadow;
    parent.add(mesh);
  });
  for (const e of engines) e.removeFromParent();
}

export interface ModelLibrary {
  booster: THREE.Object3D;
  ship: THREE.Object3D;
  pad: THREE.Object3D;
}

const NAMES = ['booster', 'ship', 'pad'] as const;

export async function loadModels(
  renderer: THREE.WebGLRenderer,
  onProgress: (fraction: number) => void,
): Promise<ModelLibrary> {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  const anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const progress = new Map<string, number>();
  const report = () => onProgress([...progress.values()].reduce((a, b) => a + b, 0) / NAMES.length);

  await MeshoptSimplifier.ready;
  const loaded = await Promise.all(
    NAMES.map((name) =>
      loader
        .loadAsync(`${import.meta.env.BASE_URL}models/${name}.glb`, (e) => {
          if (e.total) progress.set(name, e.loaded / e.total);
          report();
        })
        .then((gltf) => {
          progress.set(name, 1);
          report();
          gltf.scene.traverse((o) => {
            if (!(o instanceof THREE.Mesh)) return;
            o.castShadow = true;
            o.receiveShadow = true;
            const mats = Array.isArray(o.material) ? o.material : [o.material];
            for (const m of mats) {
              for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap'] as const) {
                const tex = (m as THREE.MeshStandardMaterial)[key];
                if (tex) tex.anisotropy = anisotropy;
              }
            }
          });
          if (name !== 'pad') {
            gltf.scene.updateMatrixWorld(true);
            buildDetailLevels(gltf.scene);
            joinFixedEngines(gltf.scene);
          }
          return gltf.scene;
        }),
    ),
  );
  return { booster: loaded[0], ship: loaded[1], pad: loaded[2] };
}

/** A pivot node from the models: rotates about its local +Y (Blender's local Z hinge axis). */
export class Pivot {
  private base: THREE.Quaternion;
  private q = new THREE.Quaternion();
  private static readonly AXIS = new THREE.Vector3(0, 1, 0);

  constructor(readonly node: THREE.Object3D) {
    this.base = node.quaternion.clone();
  }

  set angle(rad: number) {
    this.node.quaternion.copy(this.base).multiply(this.q.setFromAxisAngle(Pivot.AXIS, rad));
  }

  /** Hinge angle plus an extra rotation after it (e.g. a wrecked arm sagging off its hinge). */
  pose(rad: number, extra: THREE.Quaternion): void {
    this.node.quaternion.copy(this.base).multiply(this.q.setFromAxisAngle(Pivot.AXIS, rad)).multiply(extra);
  }
}

export function findPivot(root: THREE.Object3D, name: string): Pivot {
  const node = root.getObjectByName(name);
  if (!node) throw new Error(`model node "${name}" not found`);
  return new Pivot(node);
}
