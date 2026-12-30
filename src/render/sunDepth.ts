// How much air lies between a point and the sun, worked out once into a texture (atmosphere.ts).

import * as THREE from 'three';


/** Top of the air above the ground, m, and the scale the sun-depth table stores at (half floats). */
export const TOP = 100000;
export const DEPTH_SCALE = 1000;
const LIGHT_STEPS = 6;

/**
 * The shader's light march, done once: Rayleigh / Mie optical depth from a point toward the sun
 * to the top of the air, by height (v = sqrt(h / top)) and the sun's cos-zenith there (u = 0.5 +
 * 0.5 sign(mu) sqrt|mu|, dense near the horizon). Same 6 midpoint samples the shader took per
 * point, so the sky comes out the same; one lookup instead of 6 samples x 24 points per pixel.
 */
export function sunDepthTable(): THREE.DataTexture {
  const W = 256;
  const H = 128;
  const R = 6371e3;
  const RA = R + TOP;
  const data = new Uint16Array(W * H * 4);
  for (let j = 0; j < H; j++) {
    const v = j / (H - 1);
    const h = v * v * TOP;
    const r = R + h;
    for (let i = 0; i < W; i++) {
      const x = (i / (W - 1)) * 2 - 1;
      const mu = Math.sign(x) * x * x;
      const sinA = Math.sqrt(Math.max(0, 1 - mu * mu));
      // Far intersection with the top of the air (the shader's hitSphere(p, sun, Ra).y).
      const b = r * mu;
      const len = -b + Math.sqrt(Math.max(0, b * b - (r * r - RA * RA)));
      const segL = len / LIGHT_STEPS;
      let odR = 0;
      let odM = 0;
      for (let k = 0; k < LIGHT_STEPS; k++) {
        const t = segL * (k + 0.5);
        const hh = Math.max(Math.hypot(t * sinA, r + t * mu) - R, -500);
        odR += Math.exp(-hh / 8000) * segL;
        odM += Math.exp(-hh / 1200) * segL;
      }
      const k4 = (j * W + i) * 4;
      data[k4] = THREE.DataUtils.toHalfFloat(Math.min(65000, odR / DEPTH_SCALE));
      data[k4 + 1] = THREE.DataUtils.toHalfFloat(Math.min(65000, odM / DEPTH_SCALE));
      data[k4 + 3] = THREE.DataUtils.toHalfFloat(1);
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}
