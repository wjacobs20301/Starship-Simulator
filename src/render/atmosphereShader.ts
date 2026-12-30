// The atmosphere's shader passes (GLSL): the air over the scene, the clouds marched at low resolution,
// and those sharpened over several frames (drawn by atmosphere.ts).

import { RE, RP } from '../sim/constants';
import { DEPTH_SCALE, TOP } from './sunDepth';
import { FOG_GLSL } from './fxLayer';
import { CLOUD_GLSL } from './cloudShader';


export const vertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const ATMO_COMMON = /* glsl */ `
  uniform sampler2D tDepth;

  uniform vec2 uTanHalf;    // view-space ray slope per unit NDC (1 / proj[0][0], 1 / proj[1][1])
  uniform mat4 uCamWorld;
  uniform vec3 uCenter;     // Earth's center relative to the camera, world axes (m)
  uniform float uRg;        // ground radius under the camera (m)
  uniform float uRa;        // top of the atmosphere (m)
  uniform vec2 uDepthDecode; // projection terms (c, d): view distance along -z = d / (depth + c)
  uniform vec3 uSun;        // unit vector toward the sun
  uniform float uSunI;
  uniform sampler2D tSunDepth; // optical depth toward the sun (sunDepthTable)
  // Clouds (weather.ts): the noise volume, and the weather.
  uniform highp sampler3D tNoise;
  uniform float uClouds;       // 0 = off
  uniform sampler2D tWxA0;     // the weather map, two bakes (weather.ts)
  uniform sampler2D tWxB0;
  uniform sampler2D tWxA1;
  uniform sampler2D tWxB1;
  uniform sampler2D tWxC0;     // and deep convection (thunderstorms)
  uniform sampler2D tWxC1;
  uniform float uWxBlend;      // between the two bakes
  uniform mat3 uWorldToEcef;   // world -> Earth-fixed directions (the map's axes)
  uniform vec3 uDrift;         // the fine detail's slow drift (noise-space offset)
  uniform vec2 uStormShift;    // the storm cells' drift on the cube faces, m (weather/storms.ts stormShift)
  uniform float uCloudSun;     // brightness of sunlit cloud
  uniform float uRainAny;      // rain anywhere within ~150 km (else no rain curtains to look for)
  uniform vec4 uFlash;         // lightning in the clouds: where (from the Earth's centre, the march's space), how bright
  uniform float uFog;          // ground fog where the camera is, 0..1
  uniform float uRainMist;     // and rain, 0..1
  uniform float uPixAng;       // angle one cloud-pass pixel spans, rad
  uniform float uRc;           // the clouds' ground radius: the equator's (see cloudFragment)
  uniform vec3 uPolar;         // the Earth's axis (world)
  uniform vec2 uProjOff;       // projection off-centre terms (elements 8, 9)

  const vec3 BR = vec3(5.8e-6, 13.5e-6, 33.1e-6); // Rayleigh scattering at sea level, 1/m
  // Ozone's absorption, per metre of the air's (Rayleigh) depth: its layer is high up, so it
  // barely tints the noon sun, but the long low paths at sunset lose their green and red to it:
  // the twilight sky blue overhead, not a yellow-grey. (Its column against the air's, roughly.)
  const vec3 BO = vec3(1.24e-6, 3.57e-6, 0.16e-6);
  const float BM = 7e-6;                          // Mie scattering at sea level, 1/m (a clear Gulf day)
  const float HR = 8000.0;                        // Rayleigh scale height, m
  const float HM = 1200.0;                        // Mie scale height, m
  const float G = 0.8;                            // Mie anisotropy
  const int N = 24;

  // Texel centres: table row / column k sits at (k + 0.5) / size.
  vec2 sunDepth(float h, float mu) {
    float u = 0.5 + 0.5 * sign(mu) * sqrt(abs(mu));
    float v = sqrt(clamp(h, 0.0, ${TOP}.0) / ${TOP}.0);
    vec2 uv = vec2(u * 255.0 + 0.5, v * 127.0 + 0.5) / vec2(256.0, 128.0);
    return textureLod(tSunDepth, uv, 0.0).xy * ${DEPTH_SCALE}.0;
  }

  // Ray-sphere intersection distances (near, far) for a sphere of radius r at the origin.
  vec2 hitSphere(vec3 ro, vec3 rd, float r) {
    float b = dot(ro, rd);
    float c = dot(ro, ro) - r * r;
    float h = b * b - c;
    if (h < 0.0) return vec2(1e30, -1e30);
    h = sqrt(h);
    return vec2(-b - h, -b + h);
  }

  // Whether p (from the Earth's centre) is in the Earth's shadow: the way to the sun runs into
  // the ground (radius r). (Not when the line misses the Earth altogether: with the sun low, from
  // high up it does, and that's sunlight. Counted as shadow, the sky went dark with the sun
  // still a few degrees up, and every cloud with it.)
  bool earthShadow(vec3 p, float r) {
    vec2 t = hitSphere(p, uSun, r);
    return t.x > 0.0 && t.x < 1e29;
  }


  ${FOG_GLSL}

  // The view ray through this pixel, from the Earth's centre, and the distance to the solid
  // there (reversed-Z depth: 0 = nothing / far plane).
  void viewRay(vec2 uv, out vec3 ro, out vec3 rd, out float sceneDist, out float mu) {
    float d = texture(tDepth, uv).x;
    // View ray straight from the projection's field of view (unprojecting a far-plane point
    // loses all precision with a 1e8 far / near ratio).
    // (uProjOff: the projection's off-centre terms, e.g. the menu framing the scene to one side.)
    vec3 viewDir = normalize(vec3((uv * 2.0 - 1.0 + uProjOff) * uTanHalf, -1.0));
    rd = normalize((uCamWorld * vec4(viewDir, 0.0)).xyz);
    ro = -uCenter;
    sceneDist = d <= 0.0 ? 1e30 : (uDepthDecode.y / (d + uDepthDecode.x)) / max(1e-4, -viewDir.z);
    mu = dot(rd, uSun);
  }

  ${CLOUD_GLSL}
`;

export const fragment = /* glsl */ `
  uniform sampler2D tColor;
  uniform sampler2D tCloudTex;   // the cloud pass: light and transmittance
  uniform sampler2D tCloudDist;  // and the clouds' distance, km (this frame's samples; their shadows in .gb)
  uniform sampler2D tCloudFar;   // the clouds' distance at their full resolution, km
  uniform vec2 uCloudTexel;      // the half-resolution pass's texel, uv
  uniform vec2 uFullSize;        // the clouds' own resolution (the screen's or less)
  uniform float uLocalSun;       // the scene's sunlight already dimmed by cloud over the camera, 0..1
  uniform float uHazeMin;        // the fewest steps the haze takes along a ray (the shortest)
  uniform sampler2D tNear;       // the near solids (vehicles, the pad, buildings): premultiplied, alpha = coverage
  uniform sampler2D tNearDepth;
  uniform vec2 uScreen;          // the screen's size, pixels
  varying vec2 vUv;
  ${ATMO_COMMON}


  // The air along a ray, added up step by step (see main): the light it scatters toward the
  // camera (Rayleigh, Mie), its optical depth, and the same up to the near solid; and what gets
  // through to the clouds, once a step reaches them.
  struct HazeSums {
    vec3 sumR;
    vec3 sumM;
    vec3 sumRN;
    vec3 sumMN;
    float odR;
    float odM;
    float odRN;
    float odMN;
    vec3 transToCloud;
    bool pastCloud;
  };

  // One step, from a0 to a1 of the way (spaced quadratically: dense near the camera, where the
  // air is thickest along near-horizontal rays that run for 1000+ km). tCloud: the clouds'
  // distance; nearDist: the near solid's; clT: what the clouds let through.
  void hazeStep(float a0, float a1, vec3 ro, vec3 rd, float t0, float len, float tCloud, float nearDist, float clT, inout HazeSums z) {
    float seg = len * (a1 * a1 - a0 * a0);
    float tm = t0 + len * 0.5 * (a0 * a0 + a1 * a1);
    vec3 p = ro + rd * tm;
    // Clamped: the ground sphere only approximates the ellipsoid, so rays can dip a little
    // below it; never let the density blow up.
    float h = max(length(p) - uRg, -500.0);
    float hr = exp(-h / HR) * seg;
    float hm = exp(-h / HM) * seg;
    // How much of this step lies in front of the clouds (proportional, not all-or-nothing: from
    // orbit a step is tens of km, and switching a whole one as the clouds' distance wobbles
    // would make their edges flicker).
    float s0 = t0 + len * a0 * a0;
    float front = clamp((tCloud - s0) / max(seg, 1.0), 0.0, 1.0);
    if (!z.pastCloud && front < 1.0) {
      z.pastCloud = true;
      z.transToCloud = exp(-(BR * (z.odR + hr * front) + BM * 1.1 * (z.odM + hm * front)));
    }
    z.odR += hr;
    z.odM += hm;
    // (The share of this step in front of the near solid.)
    float fN = clamp((nearDist - s0) / max(seg, 1.0), 0.0, 1.0);
    z.odRN += hr * fN;
    z.odMN += hm * fN;
    // In the Earth's shadow: no sunlight to scatter, only the sky's own light scattered again
    // (multiple scattering, roughly): the air over it, above the shadow's edge, still sunlit, and
    // the bright sky toward the sun light it from above and the side. At twilight that is what
    // lights the sky overhead, its deep blue (the sunlight there has crossed the ozone the long
    // way), not black.
    if (earthShadow(p, uRg)) {
      float rq = length(p);
      float mq = dot(p, uSun) / rq;
      // (How high the shadow's edge is over p: the sun's ray through it just grazes the ground.)
      float rs = uRg / sqrt(max(1.0 - mq * mq, 1e-4));
      float top = rs - uRg + 2000.0;
      vec2 lt = sunDepth(min(top, 99000.0), mq);
      vec3 ms = exp(-((BR + BO) * (z.odR + lt.x) + BM * 1.1 * (z.odM + lt.y))) * exp(-max(rs - rq, 0.0) / 9000.0)
              * (1.0 - smoothstep(40000.0, 90000.0, top)) * 0.35;
      float behindS = mix(clT, 1.0, front);
      z.sumR += ms * hr * behindS;
      z.sumRN += ms * hr * behindS * fN;
      return;
    }
    float rp = length(p);
    vec2 l = sunDepth(rp - uRg, dot(p, uSun) / rp);
    // (Under an overcast, the air in front of the clouds is in their shade as the ground is: lit
    // by what gets through. Sunlit haze there washed the ground out pale under a dark sky.)
    vec3 att = exp(-((BR + BO) * (z.odR + l.x) + BM * 1.1 * (z.odM + l.y))) * mix(1.0, uLocalSun, front);
    // Air behind the clouds only shows through what they let through.
    float behind = mix(clT, 1.0, front);
    z.sumR += att * hr * behind;
    z.sumM += att * hm * behind;
    z.sumRN += att * hr * behind * fN;
    z.sumMN += att * hm * behind * fN;
  }

  // The clouds at uv, scaled up to the screen's resolution from their own (often 1.6 to 2.5
  // times coarser) with a Catmull-Rom filter (five bilinear taps), not bilinear alone: that blurs
  // every edge over two of the clouds' pixels, four or five of the screen's.
  vec4 cloudTexAt(vec2 uv) {
    vec2 sp = uv * uFullSize;
    vec2 tc = floor(sp - 0.5) + 0.5;
    vec2 f = sp - tc;
    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    vec2 w3 = f * f * (-0.5 + 0.5 * f);
    vec2 w12 = w1 + w2;
    vec2 t0 = (tc - 1.0) / uFullSize;
    vec2 t3 = (tc + 2.0) / uFullSize;
    vec2 t12 = (tc + w2 / w12) / uFullSize;
    vec4 mid = texture2D(tCloudTex, t12);
    vec4 r = texture2D(tCloudTex, vec2(t12.x, t0.y)) * (w12.x * w0.y) + texture2D(tCloudTex, vec2(t0.x, t12.y)) * (w0.x * w12.y)
           + mid * (w12.x * w12.y) + texture2D(tCloudTex, vec2(t3.x, t12.y)) * (w3.x * w12.y)
           + texture2D(tCloudTex, vec2(t12.x, t3.y)) * (w12.x * w3.y);
    r /= w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y;
    // (The filter overshoots at an edge: held to no brighter than half again of what's there,
    // nor under nothing, so a cloud's edge gets no bright or dark line drawn along it.)
    return vec4(clamp(r.rgb, vec3(0.0), mid.rgb * 1.5 + 0.02), clamp(r.a, 0.0, 1.0));
  }

  // The clouds at a screen pixel (sky: nothing solid there), and how far off (tf, m): from the
  // four of the clouds' own pixels round it, those on its side of the skyline only. (The clouds
  // are drawn coarser than the screen: at the skyline a row of land took a share of the cloud
  // in the sky above it, a pale line along the top of the land, and the sky's lowest row a
  // share of the land's "no cloud"; and the test that should have kept the sky's clouds off the
  // land went by this frame's samples, so the line came and went with every frame.) Away from
  // any edge: the smooth filter's.
  vec4 cloudsHere(vec2 uv, bool sky, out float tf) {
    vec2 sp = uv * uFullSize - 0.5;
    vec2 b = floor(sp);
    vec2 f = sp - b;
    vec4 sum = vec4(0.0);
    float wsum = 0.0;
    bool edge = false;
    tf = 1e30;
    float tAny = 1e30;
    for (int j = 0; j < 2; j++) {
      for (int i = 0; i < 2; i++) {
        vec2 tuv = (clamp(b + vec2(float(i), float(j)), vec2(0.0), uFullSize - 1.0) + 0.5) / uFullSize;
        float dk = 1000.0 * texture2D(tCloudFar, tuv).r;
        tAny = min(tAny, dk);
        if ((texture2D(tDepth, tuv).x <= 0.0) != sky) {
          edge = true;
          continue;
        }
        tf = min(tf, dk);
        float w = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y) + 0.01;
        sum += w * texture2D(tCloudTex, tuv);
        wsum += w;
      }
    }
    if (tf > 1e29) tf = tAny;
    if (!edge) return cloudTexAt(uv);
    return wsum > 0.0 ? sum / wsum : (sky ? cloudTexAt(uv) : vec4(0.0, 0.0, 0.0, 1.0));
  }

  void main() {
    vec4 col = texture2D(tColor, vUv);
    vec3 ro;
    vec3 rd;
    float sceneDist;
    float mu0;
    viewRay(vUv, ro, rd, sceneDist, mu0);
    bool sky = sceneDist >= 1e30;
    // The near solids here, and how far. (Their depth is one sample of the four: at an edge it
    // can miss the solid the colour has a share of; then the nearest of the neighbours'.)
    vec4 near = texture2D(tNear, vUv);
    float nearD = 0.0;
    float nearDist = 1e30;
    if (near.a > 0.002) {
      nearD = texture2D(tNearDepth, vUv).x;
      if (nearD <= 0.0) {
        vec2 e = 1.0 / uScreen;
        nearD = max(max(texture2D(tNearDepth, vUv + vec2(e.x, 0.0)).x, texture2D(tNearDepth, vUv - vec2(e.x, 0.0)).x),
                    max(texture2D(tNearDepth, vUv + vec2(0.0, e.y)).x, texture2D(tNearDepth, vUv - vec2(0.0, e.y)).x));
      }
      vec3 vd = normalize(vec3((vUv * 2.0 - 1.0 + uProjOff) * uTanHalf, -1.0));
      if (nearD > 0.0) nearDist = (uDepthDecode.y / (nearD + uDepthDecode.x)) / max(1e-4, -vd.z);
      // (Behind the ground or sea: hidden.)
      if (nearD <= 0.0 || nearDist > sceneDist * 1.001 + 0.5) near = vec4(0.0);
    }
    if (near.a <= 0.002) near = vec4(0.0);
    gl_FragDepthEXT = near.a > 0.5 ? nearD : texture2D(tDepth, vUv).x;

    vec2 ta = hitSphere(ro, rd, uRa);
    vec2 tg = hitSphere(ro, rd, uRg);
    float t0 = max(ta.x, 0.0);
    float t1 = min(ta.y, sceneDist);
    if (tg.x > 0.0) t1 = min(t1, tg.x);
    if (ta.y < 0.0 || t1 <= t0) {
      // Out in space, clear of the air: the sun's disk as it is (in the map, from orbit).
      if (sky && (tg.x < 0.0 || tg.y < 0.0)) col.rgb += smoothstep(0.99996, 0.99999, mu0) * 40.0;
      gl_FragColor = vec4(col.rgb * (1.0 - near.a) + near.rgb, 1.0);
      return;
    }

    // Samples spaced quadratically: dense near the camera, where the air is thickest along
    // near-horizontal rays that run for 1000+ km.
    // Clouds in front of whatever is here: their light, what they let through, and how far away
    // they are (the air beyond them is hidden by them too).
    // (Drawn by the cloud pass, put together at full resolution over the last frames; not over
    // anything solid nearer than them.)
    float tCloud = 1e30;
    vec4 cl = vec4(0.0, 0.0, 0.0, 1.0);
    if (uClouds > 0.5) {
      // (And their distance: the nearest of the clouds' pixels round this one, each its own
      // ray's, so at a cloud's edge it's the cloud's, not a blend with the sky's "none" behind it.)
      float tf;
      vec4 c4 = cloudsHere(vUv, sky, tf);
      if (c4.a < 0.999 && !(sceneDist < tf * 0.97)) {
        cl = c4;
        tCloud = tf;
      }
    }
    vec3 transToCloud = vec3(1.0);
    bool pastCloud = false;

    float len = t1 - t0;
    // (Fewer steps along short rays, the ground near by: the air along them is all but the same
    // from end to end, and 8 or 16 steps add it up as well as 24 (within a level or three of 255,
    // measured at noon and sunset). The long rays, through the sky and to the horizon, where the
    // light changes along the way (sunset, the Earth's shadow), keep all 24.)
    // (Nor rays that climb or drop far through the air: looking down from high up with the sun
    // low, the light reddens all the way down.)
    float dhR = abs(length(ro + rd * t1) - length(ro + rd * t0));
    int n = int(clamp(uHazeMin + (24.0 - uHazeMin) * max((len - 15000.0) / 60000.0, dhR / 6000.0), uHazeMin, 24.0));
    // (Each count its own loop, of a fixed length: one the shader can unroll.)
    HazeSums z = HazeSums(vec3(0.0), vec3(0.0), vec3(0.0), vec3(0.0), 0.0, 0.0, 0.0, 0.0, vec3(1.0), false);
    if (n <= 8) {
      for (int i = 0; i < 8; i++) hazeStep(float(i) / 8.0, float(i + 1) / 8.0, ro, rd, t0, len, tCloud, nearDist, cl.a, z);
    } else if (n <= 16) {
      for (int i = 0; i < 16; i++) hazeStep(float(i) / 16.0, float(i + 1) / 16.0, ro, rd, t0, len, tCloud, nearDist, cl.a, z);
    } else {
      for (int i = 0; i < N; i++) hazeStep(float(i) / float(N), float(i + 1) / float(N), ro, rd, t0, len, tCloud, nearDist, cl.a, z);
    }
    vec3 sumR = z.sumR;
    vec3 sumM = z.sumM;
    vec3 sumRN = z.sumRN;
    vec3 sumMN = z.sumMN;
    float odR = z.odR;
    float odM = z.odM;
    float odRN = z.odRN;
    float odMN = z.odMN;
    if (z.pastCloud) {
      pastCloud = true;
      transToCloud = z.transToCloud;
    }
    float mu = dot(rd, uSun);
    float phaseR = 3.0 / (16.0 * 3.14159265) * (1.0 + mu * mu);
    float g2 = G * G;
    float phaseM = 3.0 / (8.0 * 3.14159265) * ((1.0 - g2) * (1.0 + mu * mu)) / ((2.0 + g2) * pow(1.0 + g2 - 2.0 * G * mu, 1.5));
    vec3 inscatter = uSunI * (sumR * BR * phaseR + sumM * BM * phaseM);
    vec3 trans = exp(-(BR * odR + BM * 1.1 * odM));
    if (!pastCloud) transToCloud = trans;
    // The clouds' shadows on the scene (the sunlight it's lit by; less of it where the whole scene
    // is dimmed already, the camera under an overcast).
    if (uClouds > 0.5) {
      // (Spread over a few of the cloud pass's pixels: one sample each, seen at a slant on the
      // sea, they showed as a hard, stair-stepped edge; a cloud's shadow has a wide soft one.)
      vec2 so = uCloudTexel * 1.5;
      vec2 shd = 0.36 * texture2D(tCloudDist, vUv).gb + 0.16 * (texture2D(tCloudDist, vUv + so).gb + texture2D(tCloudDist, vUv - so).gb
        + texture2D(tCloudDist, vUv + vec2(so.x, -so.y)).gb + texture2D(tCloudDist, vUv + vec2(-so.x, so.y)).gb);
      shd = 0.3 + 0.7 * shd;
      // (Water far less than land: most of what the sea shows is the sky it reflects, and a
      // cloud overhead takes only the sun's glitter and the light from within. Dimmed as land
      // is, a cloud's shadow on the sea was a black slick. The sea's shaders mark it in alpha.)
      float shdK = clamp(shd.x / max(uLocalSun, 0.05), 0.0, 1.0);
      float wet = clamp(2.0 * (1.0 - col.a), 0.0, 1.0);
      if (!sky) col.rgb *= mix(shdK, 1.0 - 0.4 * (1.0 - shdK), wet);
      near.rgb *= clamp(shd.y / max(uLocalSun, 0.05), 0.0, 1.0);
    }
    vec3 outc = col.rgb * trans * cl.a + cl.rgb * transToCloud + inscatter;
    // The near solid: through the air in front of it, and any cloud in front of it.
    vec3 nearC = vec3(0.0);
    if (near.a > 0.0) {
      vec3 transN = exp(-(BR * odRN + BM * 1.1 * odMN));
      float cf = tCloud < 1e29 ? 1.0 - smoothstep(0.97, 1.03, tCloud / nearDist) : 0.0;
      nearC = near.rgb * transN * mix(1.0, cl.a, cf) + near.a * (cl.rgb * transToCloud * cf + uSunI * (sumRN * BR * phaseR + sumMN * BM * phaseM));
    }
    // The sun's disk, reddened by the air in front of it (and hidden by cloud).
    // (No ground ahead: the ray misses it, or it's all behind the camera.)
    if (sky && (tg.x < 0.0 || tg.y < 0.0)) outc += trans * cl.a * smoothstep(0.99996, 0.99999, mu) * 40.0;
    // Guard against any stray non-finite value (bloom would smear it over the whole screen).
    // Ground fog: lit grey, by day; the scene fades into it with distance.
    float fogOD = fogDepth(ro, rd, min(sceneDist, 8e4));
    if (fogOD > 0.0) {
      vec3 up = normalize(ro);
      float day = smoothstep(-0.1, 0.25, dot(up, uSun));
      // (Under overcast, as dim as the light there.)
      vec3 fogCol = vec3(0.6, 0.63, 0.67) * (0.06 + 0.94 * day) * (0.35 + 0.65 * uLocalSun);
      outc = mix(fogCol, outc, exp(-fogOD));
      if (near.a > 0.0) nearC = mix(fogCol * near.a, nearC, exp(-fogDepth(ro, rd, min(nearDist, 8e4))));
    }
    outc = outc * (1.0 - near.a) + nearC;
    if (any(notEqual(outc, outc)) || any(greaterThan(outc, vec3(6e4)))) outc = col.rgb * (1.0 - near.a) + near.rgb;
    gl_FragColor = vec4(max(outc, vec3(0.0)), 1.0);
  }
`;
/** The cloud pass (half resolution, see resolveFragment): cloud light and transmittance, their distance and shadow. */
export const cloudVertex = /* glsl */ `
  out vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
export const cloudFragment = /* glsl */ `
  in vec2 vUv;
  layout(location = 0) out vec4 outCloud;
  layout(location = 1) out vec4 outDist;
  ${ATMO_COMMON}
  uniform vec2 uSub;       // this frame's sub-pixel: which of each 2x2 block of (cloud) pixels
  uniform vec2 uFullSize;  // the clouds' full resolution (the screen's, or less: see setPixelRatio)
  uniform sampler2D tNearDepth; // the near solids' depth (their shadows)
  void main() {
    vec3 ro;
    vec3 rd;
    float sceneDist;
    float mu;
    // (Drawn at half resolution, each pixel's ray through one of the four screen pixels it
    // covers, a different one each frame: cloudResolve puts them together.)
    vec2 uv = (2.0 * floor(gl_FragCoord.xy) + uSub + 0.5) / uFullSize;
    viewRay(uv, ro, rd, sceneDist, mu);
    // The clouds sit on the ellipsoid, not a sphere (its radius varies 21 km from the equator to
    // the poles: a sphere of the radius under the camera would put clouds under the ground in
    // places). Stretched along the axis, the ellipsoid becomes a sphere of the equator's radius:
    // march in that space (distances scale by k), where every height is measured right.
    vec3 rdS = rd + uPolar * (dot(rd, uPolar) * ${(RE / RP - 1).toExponential(8)});
    float k = length(rdS);
    rd = rdS / k;
    ro = ro + uPolar * (dot(ro, uPolar) * ${(RE / RP - 1).toExponential(8)});
    sceneDist = sceneDist < 1e29 ? sceneDist * k : sceneDist;
    vec2 tg = hitSphere(ro, rd, uRc);
    // Up to the ground (the ellipsoid), or anything solid well in front of it. (Not the globe's
    // own surface: its tiles are chords, sagging up to ~2 km below the ellipsoid from far off,
    // and would cut low clouds off in a stipple.)
    float tEnd = tg.x > 0.0 ? (sceneDist < tg.x * 0.97 - 50.0 ? sceneDist : tg.x) : sceneDist;
    float tFirst = 1e30;
    // (Each screen pixel's offset into the march's first step: interleaved gradient noise, the
    // same every frame (moving it on would make the clouds' edges shimmer).)
    vec2 fullPx = 2.0 * floor(gl_FragCoord.xy) + uSub;
    float jit = fract(52.9829189 * fract(dot(fullPx, vec2(0.06711056, 0.00583715))));
    vec4 c = uClouds > 0.5 ? clouds(ro, rd, tEnd, jit, tFirst) : vec4(0.0, 0.0, 0.0, 1.0);
    tFirst /= k;
    tEnd /= k;
    outCloud = c;
    // Where there's no cloud, store where the ray ends (the ground, or whatever's in front), not a
    // "none" value: the atmosphere pass reads this upscaled (blended between pixels), and a huge
    // value blended into a cloud edge would make the edge look farther than the ground behind it
    // and drop it, pixel by pixel, flickering as the view moves.
    // (And in .g: the clouds' shadow on whatever the ray ends at, the ground or the sea; in .b,
    // on the near solid there, if any (a vehicle, the pad, a building).)
    // (Through the middle of the pixel's 2x2 block, the same every frame: the sub-pixel moving
    // from frame to frame would make the shadows' edges shimmer.)
    float shadow = 1.0;
    float shadowNear = 1.0;
    if (uClouds > 0.5) {
      vec2 uvC = (2.0 * floor(gl_FragCoord.xy) + 1.0) / uFullSize;
      vec3 roC;
      vec3 rdC;
      float dC;
      float muC;
      viewRay(uvC, roC, rdC, dC, muC);
      vec3 rdCS = rdC + uPolar * (dot(rdC, uPolar) * ${(RE / RP - 1).toExponential(8)});
      float kC = length(rdCS);
      rdC = rdCS / kC;
      roC = roC + uPolar * (dot(roC, uPolar) * ${(RE / RP - 1).toExponential(8)});
      vec2 tgC = hitSphere(roC, rdC, uRc);
      float dS = dC < 1e29 ? dC * kC : dC;
      float tC = tgC.x > 0.0 ? (dS < tgC.x * 0.97 - 50.0 ? dS : tgC.x) : dS;
      // (Not from far off, a pixel spanning hundreds of metres: from orbit a cloud's shadow is
      // offset from it by a pixel or two.)
      // (Nor seen at a slant, low over the horizon: a pixel then spans a long strip of ground or
      // sea, and the shadows, one per 2x2 block, came out as pale stair-stepped blocks. There,
      // their average: as much darker as the clouds above cover.)
      vec3 PC = roC + rdC * tC;
      vec3 nC = normalize(PC);
      float slantC = tC * uPixAng / max(abs(dot(rdC, nC)), 0.02);
      float fade = smoothstep(250.0, 500.0, tC * uPixAng);
      float fadeS = smoothstep(100.0, 300.0, slantC);
      if (tC < 1e29 && fade < 1.0) {
        float s = fadeS < 1.0 ? cloudShadow(PC, tC) : 1.0;
        if (fadeS > 0.0) {
          vec4 wa;
          vec4 wb;
          weatherMap(nC, wa, wb);
          s = mix(s, 1.0 - 0.5 * smoothstep(0.015, 0.9, wa.x), fadeS);
        }
        shadow = mix(s, 1.0, fade);
      }
      float dN = texture(tNearDepth, uvC).x;
      if (dN > 0.0) {
        vec3 vd = normalize(vec3((uvC * 2.0 - 1.0 + uProjOff) * uTanHalf, -1.0));
        float tN = (uDepthDecode.y / (dN + uDepthDecode.x)) / max(1e-4, -vd.z) * kC;
        float fadeN = smoothstep(250.0, 500.0, tN * uPixAng);
        shadowNear = tN < tC * 1.001 + 1.0 ? (fadeN < 1.0 ? mix(cloudShadow(roC + rdC * tN, tN), 1.0, fadeN) : 1.0) : shadow;
      } else shadowNear = shadow;
    }
    outDist = vec4(min(tFirst < 1e29 ? tFirst : tEnd, 6e7) / 1000.0, shadow, shadowNear, 1.0);
  }
`;


/**
 * The clouds at full resolution from the half-resolution pass: each frame's samples are one of
 * the four screen pixels of each 2x2 block (a different one each frame), so the last four frames
 * hold them all. Kept in a history, moved with the camera (each pixel reprojected by its clouds'
 * distance), and held to the range of this frame's samples around it (where the history is
 * wrong, a solid moved, the view changed: this frame's, not a ghost).
 */
export const resolveFragment = /* glsl */ `
  in vec2 vUv;
  layout(location = 0) out vec4 outColor;
  // The clouds' distance at this pixel, km: its own ray's, kept from the frame it was drawn in
  // (as its light is), for the atmosphere pass. (That pass took it from this frame's samples
  // alone, one ray of each 2x2 block and a different one each frame: at the skyline, where one
  // row is land and the next sky, the distance it got for a pixel changed with which row had
  // been drawn, and the haze in front of the clouds with it: a line along the horizon that
  // flickered, frame on, frame off.)
  layout(location = 1) out vec4 outFar;
  uniform sampler2D tCur;      // this frame's samples (half resolution)
  uniform sampler2D tCurDist;  // their distance, km
  uniform sampler2D tHist;     // the history (full resolution)
  uniform sampler2D tHistDist; // and its clouds' distance, km
  uniform vec2 uSub;
  uniform vec2 uFullSize;
  uniform vec2 uHalfSize;
  uniform float uHistOk;       // 0: no usable history (first frame, resized)
  uniform vec2 uTanHalf;
  uniform vec2 uProjOff;
  uniform mat4 uCamWorld;
  uniform vec3 uCamMove;       // the camera's move since the last frame (world, m)
  uniform mat3 uPrevView;      // the last frame's world -> view rotation
  uniform vec2 uPrevTanHalf;
  uniform vec2 uPrevProjOff;

  // The history at uv, Catmull-Rom filtered (five bilinear taps). (Bilinear alone blurs it a
  // little more every frame it's moved: in flight, the clouds went soft.)
  vec4 histAt(vec2 uv) {
    vec2 sp = uv * uFullSize;
    vec2 tc = floor(sp - 0.5) + 0.5;
    vec2 f = sp - tc;
    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    vec2 w3 = f * f * (-0.5 + 0.5 * f);
    vec2 w12 = w1 + w2;
    vec2 t0 = (tc - 1.0) / uFullSize;
    vec2 t3 = (tc + 2.0) / uFullSize;
    vec2 t12 = (tc + w2 / w12) / uFullSize;
    vec4 r = texture(tHist, vec2(t12.x, t0.y)) * (w12.x * w0.y) + texture(tHist, vec2(t0.x, t12.y)) * (w0.x * w12.y)
           + texture(tHist, t12) * (w12.x * w12.y) + texture(tHist, vec2(t3.x, t12.y)) * (w3.x * w12.y)
           + texture(tHist, vec2(t12.x, t3.y)) * (w12.x * w3.y);
    return r / (w12.x * w0.y + w0.x * w12.y + w12.x * w12.y + w3.x * w12.y + w12.x * w3.y);
  }

  void main() {
    ivec2 px = ivec2(gl_FragCoord.xy);
    ivec2 h = px / 2;
    ivec2 hMax = ivec2(uHalfSize) - 1;
    vec4 here = texelFetch(tCur, min(h, hMax), 0);
    bool fresh = all(equal(px - 2 * h, ivec2(uSub)));
    // This frame's samples around: their range, and their blend at this pixel.
    vec4 lo = here;
    vec4 hi = here;
    for (int j = -1; j <= 1; j++) {
      for (int i = -1; i <= 1; i++) {
        vec4 c = texelFetch(tCur, clamp(h + ivec2(i, j), ivec2(0), hMax), 0);
        lo = min(lo, c);
        hi = max(hi, c);
      }
    }
    vec2 hp = (vec2(px) - uSub) * 0.5;
    vec2 uvHalf = (hp + 0.5) / uHalfSize;
    vec4 cur = texture(tCur, uvHalf);
    // Where this pixel's clouds were on screen last frame.
    vec2 uv = (vec2(px) + 0.5) / uFullSize;
    vec3 viewDir = normalize(vec3((uv * 2.0 - 1.0 + uProjOff) * uTanHalf, -1.0));
    vec3 rd = normalize((uCamWorld * vec4(viewDir, 0.0)).xyz);
    // (By the nearest of the four samples round it, not their blend: at a cloud's edge the blend
    // is somewhere between the cloud and the sky or sea far behind it, the place of neither, and
    // the edge was put back where it wasn't: in flight, every edge a staircase of stale blocks.)
    ivec2 i0 = ivec2(floor(hp));
    float d = 1000.0 * min(min(texelFetch(tCurDist, clamp(i0, ivec2(0), hMax), 0).r, texelFetch(tCurDist, clamp(i0 + ivec2(1, 0), ivec2(0), hMax), 0).r),
                           min(texelFetch(tCurDist, clamp(i0 + ivec2(0, 1), ivec2(0), hMax), 0).r, texelFetch(tCurDist, clamp(i0 + ivec2(1, 1), ivec2(0), hMax), 0).r));
    vec3 v = uPrevView * (rd * d + uCamMove);
    vec2 uvPrev = ((v.xy / max(-v.z, 1e-6)) / uPrevTanHalf - uPrevProjOff) * 0.5 + 0.5;
    bool ok = uHistOk > 0.5 && v.z < 0.0 && all(greaterThanEqual(uvPrev, vec2(0.0))) && all(lessThanEqual(uvPrev, vec2(1.0)));
    float dHere = texelFetch(tCurDist, min(h, hMax), 0).r;
    if (!ok) {
      outColor = fresh ? here : cur;
      outFar = vec4(fresh ? dHere : d / 1000.0, 0.0, 0.0, 1.0);
      return;
    }
    vec4 h0 = histAt(uvPrev);
    vec4 hist = clamp(h0, lo, hi);
    // How wrong the history was here (how far outside this frame's samples): where it was, this
    // frame's samples blended smoothly, not the history cut down to their range: that range is
    // one value per 2x2 block, and a moving cloud's edge came out in blocks.
    vec4 dv = abs(h0 - hist);
    float bad = smoothstep(0.03, 0.2, max(max(dv.r, max(dv.g, dv.b)) / (max(hi.r, max(hi.g, hi.b)) + 0.05), dv.a));
    // (And as the camera moves past the clouds, a little of this frame's every frame: a cloud has
    // no one distance, so its history drifts off by a fraction of a pixel a frame, and adds up.)
    float par = length(uCamMove) / max(d, 1.0) * uFullSize.y / (2.0 * uTanHalf.y);
    float fade = max(bad, 0.15 * smoothstep(0.5, 4.0, par));
    // (A pixel's new sample blended in, not swapped: steadier.)
    outColor = fresh ? mix(hist, here, max(0.2, fade)) : mix(hist, cur, fade);
    // (The distance: this frame's where it's this pixel's own, or the history was wrong; else
    // the history's, the nearest pixel's (a blend across a cloud's edge is the place of nothing).)
    float dHist = texelFetch(tHistDist, clamp(ivec2(uvPrev * uFullSize), ivec2(0), ivec2(uFullSize) - 1), 0).r;
    outFar = vec4(fresh ? dHere : (bad > 0.5 ? d / 1000.0 : dHist), 0.0, 0.0, 1.0);
  }
`;
