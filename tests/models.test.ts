// The vehicle models as shipped: the parts the game moves are there under their names, and each
// engine is stored once, not once for every place it's fitted.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Gltf {
  nodes: { name?: string; mesh?: number; children?: number[] }[];
}
function gltf(name: string): { json: Gltf; bytes: number } {
  const b = readFileSync(new URL(`../public/models/${name}.glb`, import.meta.url));
  return { json: JSON.parse(b.subarray(20, 20 + b.readUInt32LE(12)).toString()) as Gltf, bytes: b.length };
}
const meshesOf = (g: Gltf, name: RegExp) => new Set(g.nodes.filter((n) => name.test(n.name ?? '')).map((n) => n.mesh));
const count = (g: Gltf, name: RegExp) => g.nodes.filter((n) => name.test(n.name ?? '')).length;

describe('the vehicle models', () => {
  it('booster: 13 steered engines and 20 fixed ones, all the one mesh, and its three fins', () => {
    const { json, bytes } = gltf('booster');
    expect(count(json, /^Engine_\d\d$/)).toBe(13);
    expect(count(json, /^Fixed_\d\d$/)).toBe(20);
    expect(meshesOf(json, /^(Engine_\d\d_Mesh|Fixed_\d\d)$/).size).toBe(1);
    expect(count(json, /^GridFin_(Catch_A|Catch_B|Rudder)$/)).toBe(3);
    expect(bytes).toBeLessThan(2.5e6);
  });

  it('ship: 6 engines of two kinds, four flaps and the payload door', () => {
    const { json } = gltf('ship');
    expect(count(json, /^Engine_\d\d$/)).toBe(6);
    expect(meshesOf(json, /^Engine_\d\d_Mesh$/).size).toBe(2);
    expect(count(json, /^Flap_(Fwd|Aft)_[LR]$/)).toBe(4);
    expect(count(json, /Cargo Door/)).toBeGreaterThan(0);
  });
});
