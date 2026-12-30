// The layers the scene is drawn in, and what every glowing effect (exhaust, smoke, plasma, rain) shares
// so that it fades behind cloud and into fog (atmosphere.ts sets it each frame).

import * as THREE from 'three';


export const FX_LAYER = 1;
/**
 * The two halves of the solid scene, drawn apart (set each frame from setBackground's roots):
 * the background (terrain, the globe, the Moon, stars), which the clouds are marched against,
 * and everything else (vehicles, the pad, buildings), drawn over the clouds and the air with
 * its own smooth (multisampled) edges.
 */
export const BG_LAYER = 2;
export const NEAR_LAYER = 3;

/**
 * Uniforms shared by the atmosphere pass and every glowing effect (smoke, plumes, sparks,
 * rain...): the effects fade behind clouds and into fog, per fragment (fxVisibility below).
 */
export const FX_SHARED = {
  tCloudTex: { value: null as THREE.Texture | null },
  tCloudDist: { value: null as THREE.Texture | null },
  uClouds: { value: 0 },
  uScreen: { value: new THREE.Vector2(1, 1) },
  uInvProj: { value: new THREE.Matrix4() },
  uCamWorld: { value: new THREE.Matrix4() },
  uCenter: { value: new THREE.Vector3() },
  uRg: { value: 6371e3 },
  uFog: { value: 0 },
  uRainMist: { value: 0 },
};

/**
 * Ground fog where the camera is (uFog, from the weather there): extinction FOG_K (1/m) at the
 * ground, thinning with height (scale FOG_H). Optical depth along a ray from ro (relative to the
 * Earth's centre) over distance t (flat ground: fine over tens of km). Fog banks seen from afar
 * are drawn by the clouds (the weather map has them as cloud at the ground).
 */
export const FOG_GLSL = /* glsl */ `
  float fogDepth(vec3 ro, vec3 rd, float t) {
    if (uFog <= 0.0 && uRainMist <= 0.0) return 0.0;
    const float FOG_K = 2.4e-3;
    const float FOG_H = 140.0;
    vec3 up = normalize(ro);
    float hc = max(length(ro) - uRg, 0.0);
    float a = dot(rd, up);
    float hEnd = max(hc + a * t, 0.0);
    float od = abs(a) < 1e-4 ? t * exp(-hc / FOG_H) : FOG_H / a * (exp(-hc / FOG_H) - exp(-hEnd / FOG_H));
    // (And the rain's: the falling rain greys the distance out, a few km of visibility, all the
    // way up to the cloud base.)
    const float RAIN_K = 2.8e-4;
    const float RAIN_H = 900.0;
    float odR = abs(a) < 1e-4 ? t * exp(-hc / RAIN_H) : RAIN_H / a * (exp(-hc / RAIN_H) - exp(-hEnd / RAIN_H));
    return uFog * FOG_K * max(od, 0.0) + uRainMist * RAIN_K * max(odR, 0.0);
  }
`;

/** Added to every effect's shaders: how much of it shows past the clouds and fog. */
const FX_OCCLUSION_GLSL = /* glsl */ `
  uniform sampler2D tCloudTex;
  uniform sampler2D tCloudDist;
  uniform float uClouds;
  uniform vec2 uScreen;
  uniform mat4 uCamWorld;
  uniform vec3 uCenter;
  uniform float uRg;
  uniform float uFog;
  uniform float uRainMist;
  varying vec3 vFxView;
  ${FOG_GLSL}
  float fxVisibility(vec3 viewPos) {
    float d = length(viewPos);
    float v = 1.0;
    if (uClouds > 0.5) {
      vec2 uv = gl_FragCoord.xy / uScreen;
      if (d > texture2D(tCloudDist, uv).r * 1000.0) v *= texture2D(tCloudTex, uv).a;
    }
    vec3 rd = normalize((uCamWorld * vec4(viewPos / max(d, 1e-3), 0.0)).xyz);
    return v * exp(-fogDepth(-uCenter, rd, d));
  }
`;

/** Patch an effect's shader so it fades behind clouds and into fog (once). */
export function occludeFx(m: THREE.ShaderMaterial): void {
  if (m.userData.fxOccluded) return;
  m.userData.fxOccluded = true;
  const lastBrace = (src: string) => src.lastIndexOf('}');
  const v = m.vertexShader;
  const vi = lastBrace(v);
  m.vertexShader =
    'uniform mat4 uInvProj;\nvarying vec3 vFxView;\n' + v.slice(0, vi) + '  { vec4 fxv = uInvProj * gl_Position; vFxView = fxv.xyz / fxv.w; }\n' + v.slice(vi);
  const f = m.fragmentShader;
  const fi = lastBrace(f);
  m.fragmentShader = FX_OCCLUSION_GLSL + f.slice(0, fi) + '  gl_FragColor.a *= fxVisibility(vFxView);\n' + f.slice(fi);
  Object.assign(m.uniforms, FX_SHARED);
  m.needsUpdate = true;
}

/** Put an object and all its descendants on the effects layer. */
export function toFxLayer(obj: THREE.Object3D): void {
  obj.traverse((o) => o.layers.set(FX_LAYER));
}
