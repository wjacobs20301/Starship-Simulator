// Earth's atmosphere: single-scattering Rayleigh (air molecules: blue sky, red sunsets) and
// Mie (haze: the bright glow around the sun and the whitish horizon), ray-marched per pixel.
// It draws the sky itself, black space above it, the thin blue limb seen from orbit, and the
// aerial perspective over everything solid (distant land fading into blue haze), using the
// scene's depth so the rocket beside the camera stays crisp.
//
// Render order within this pass: solid objects (layer 0) -> atmosphere over them -> glowing
// effects (FX_LAYER: exhaust, smoke, plasma) on top, still depth-tested against the solids. The
// effects are emissive and near the camera, so they shouldn't be dimmed as if far away.

import * as THREE from 'three';
import { FullScreenQuad, Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { RE } from '../sim/constants';
import { BG_LAYER, FX_LAYER, FX_SHARED, NEAR_LAYER, occludeFx } from './fxLayer';
import { sunDepthTable } from './sunDepth';
import { cloudFragment, cloudVertex, fragment, resolveFragment, vertex } from './atmosphereShader';

export { FX_LAYER, FX_SHARED, toFxLayer } from './fxLayer';
export { CLOUD_SHELL_HI, CLOUD_SHELL_LO } from './cloudShader';

/** The order the cloud pass visits each 2x2 block's pixels in, frame by frame. */
const SUBPIXELS: [number, number][] = [[0, 0], [1, 1], [1, 0], [0, 1]];

export class SceneAtmospherePass extends Pass {
  readonly uniforms = {
    tColor: { value: null as THREE.Texture | null },
    tDepth: { value: null as THREE.Texture | null },
    uTanHalf: { value: new THREE.Vector2(1, 1) },
    uCamWorld: FX_SHARED.uCamWorld,
    uCenter: FX_SHARED.uCenter,
    uRg: FX_SHARED.uRg,
    uRa: { value: 6371e3 + 100e3 },
    uDepthDecode: { value: new THREE.Vector2(0, 1) },
    uSun: { value: new THREE.Vector3(0, 1, 0) },
    // (Sunlight for the air's glow: the sky's colour from the ground. Brighter, looking down
    // from high up the haze over the ground was several times the ground's own light: a milky
    // wash over everything, the clouds included.)
    uSunI: { value: 10 },
    tSunDepth: { value: sunDepthTable() as THREE.Texture },
    tNoise: { value: null as THREE.Texture | null },
    tCloudTex: FX_SHARED.tCloudTex,
    tCloudDist: FX_SHARED.tCloudDist,
    /** The clouds' distance at their full resolution, km (the history's: each pixel its own ray's). */
    tCloudFar: { value: null as THREE.Texture | null },
    uCloudTexel: { value: new THREE.Vector2(1, 1) },
    uLocalSun: { value: 1 },
    uHazeMin: { value: 8 },
    tNear: { value: null as THREE.Texture | null },
    tNearDepth: { value: null as THREE.Texture | null },
    uScreen: FX_SHARED.uScreen,
    uClouds: FX_SHARED.uClouds,
    uFog: FX_SHARED.uFog,
    uRainMist: FX_SHARED.uRainMist,
    tWxA0: { value: null as THREE.Texture | null },
    tWxB0: { value: null as THREE.Texture | null },
    tWxA1: { value: null as THREE.Texture | null },
    tWxB1: { value: null as THREE.Texture | null },
    tWxC0: { value: null as THREE.Texture | null },
    tWxC1: { value: null as THREE.Texture | null },
    uWxBlend: { value: 0 },
    uWorldToEcef: { value: new THREE.Matrix3() },
    uDrift: { value: new THREE.Vector3() },
    uStormShift: { value: new THREE.Vector2() },
    uCloudSun: { value: 1.4 },
    uRainAny: { value: 0 },
    uFlash: { value: new THREE.Vector4() },
    uPixAng: { value: 0.001 },
    uRc: { value: RE },
    uPolar: { value: new THREE.Vector3(0, 1, 0) },
    uProjOff: { value: new THREE.Vector2() },
    uSub: { value: new THREE.Vector2() },
    uFullSize: { value: new THREE.Vector2(1, 1) },
  };
  private resolveUniforms = {
    tCur: { value: null as THREE.Texture | null },
    tCurDist: { value: null as THREE.Texture | null },
    tHist: { value: null as THREE.Texture | null },
    tHistDist: { value: null as THREE.Texture | null },
    uSub: this.uniforms.uSub,
    uFullSize: this.uniforms.uFullSize,
    uHalfSize: { value: new THREE.Vector2(1, 1) },
    uHistOk: { value: 0 },
    uTanHalf: this.uniforms.uTanHalf,
    uProjOff: this.uniforms.uProjOff,
    uCamWorld: this.uniforms.uCamWorld,
    uCamMove: { value: new THREE.Vector3() },
    uPrevView: { value: new THREE.Matrix3() },
    uPrevTanHalf: { value: new THREE.Vector2(1, 1) },
    uPrevProjOff: { value: new THREE.Vector2() },
  };
  private resolveQuad: FullScreenQuad;
  /** The clouds at full resolution (light + transmittance; and their distance), two (this frame's and the last's, swapped each frame). */
  private history = [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, count: 2, depthBuffer: false }));
  private frame = 0;
  private prevCenter = new THREE.Vector3();
  private histValid = false;
  private quad: FullScreenQuad;
  /** Clouds at half resolution (see resolveFragment): light + transmittance, and distance. */
  private cloudQuad: FullScreenQuad;
  private cloudTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, count: 2, depthBuffer: false });
  private clearColor = new THREE.Color();
  /** For the shadow map's own pass (see render): a target of one pixel, an eye that sees the casters' layer and nothing in it. */
  private shadowOnly = new THREE.WebGLRenderTarget(1, 1);
  private shadowEye = (() => {
    const c = new THREE.PerspectiveCamera(1, 1, 1, 2);
    c.position.set(0, 1e9, 0);
    c.lookAt(0, 2e9, 0);
    c.updateMatrixWorld();
    // (The near solids' layer: everything that casts. Not the background's: its tiles are never
    // culled, and all of the ground was drawn into this pass's one pixel, 1.4 million triangles
    // each time the map was due.)
    c.layers.set(NEAR_LAYER);
    return c;
  })();
  /** The background (see BG_LAYER) is drawn here, with its depth. */
  private sceneTarget: THREE.WebGLRenderTarget;
  /**
   * The near solids (see NEAR_LAYER), over nothing (alpha 0), multisampled (4x MSAA: smooth
   * edges). Only this target needs the samples: the atmosphere and everything after it work on
   * the resolved image, much cheaper than carrying 4 samples per pixel through every pass.
   */
  private nearTarget: THREE.WebGLRenderTarget;
  /** The background's roots (see BG_LAYER). */
  private background = new Set<THREE.Object3D>();

  constructor(
    private scene: THREE.Scene,
    private camera: THREE.PerspectiveCamera,
  ) {
    super();
    this.needsSwap = true;
    this.quad = new FullScreenQuad(
      // (Writes the solids' depth, both halves', for the effects drawn after: always. Under the
      // reversed depth buffer three.js swaps each test for its complement: "never" is drawn as
      // "always".)
      new THREE.ShaderMaterial({ vertexShader: vertex, fragmentShader: fragment, uniforms: this.uniforms, depthTest: true, depthWrite: true, depthFunc: THREE.NeverDepth }),
    );
    this.cloudQuad = new FullScreenQuad(
      new THREE.ShaderMaterial({
        vertexShader: cloudVertex,
        fragmentShader: cloudFragment,
        uniforms: this.uniforms,
        glslVersion: THREE.GLSL3,
        depthTest: false,
        depthWrite: false,
      }),
    );
    this.resolveQuad = new FullScreenQuad(
      new THREE.ShaderMaterial({
        vertexShader: cloudVertex,
        fragmentShader: resolveFragment,
        uniforms: this.resolveUniforms,
        glslVersion: THREE.GLSL3,
        depthTest: false,
        depthWrite: false,
      }),
    );
    for (const t of [this.cloudTarget, ...this.history]) {
      for (const tex of t.textures) {
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
      }
    }
    // (The background without multisampling: its edges are the horizon and hills, against the
    // sky's haze; the near solids, drawn apart, keep it. ~5 ms a frame at 2x pixel density.)
    this.sceneTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
    this.sceneTarget.depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType);
    this.nearTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4 });
    this.nearTarget.depthTexture = new THREE.DepthTexture(1, 1, THREE.FloatType);
  }

  /** The background's roots: drawn first, the clouds marched against them (see BG_LAYER). */
  setBackground(...roots: THREE.Object3D[]): void {
    for (const r of roots) this.background.add(r);
  }

  /** The clouds' resolution, as a share of the screen's (see setPixelRatio). */
  private cloudRes = 1;

  /**
   * The screen's pixel density: the clouds are drawn at no more than 1.25 pixels per point (on a
   * high-density screen, the soft clouds don't need every pixel; the upscale is invisible, and it
   * saves a third or more of their cost). Before setSize.
   */
  /** The clouds' pixels per point of the screen (lowered under load: see main's resolution governor). */
  cloudDensity = 1.25;

  setPixelRatio(ratio: number): void {
    this.cloudRes = Math.min(1, this.cloudDensity / ratio);
    // The near solids' multisampling: at a high pixel density the pixels are already small enough
    // that 2 samples smooth their edges as well as 4 (a 4x multisampled HDR target at 2x density
    // is a lot to clear and resolve every frame).
    const samples = ratio >= 1.5 ? 2 : 4;
    if (this.nearTarget.samples !== samples) {
      this.nearTarget.samples = samples;
      this.nearTarget.dispose();
    }
  }

  setSize(width: number, height: number): void {
    this.sceneTarget.setSize(width, height);
    this.nearTarget.setSize(width, height);
    const cw = Math.max(1, Math.round(width * this.cloudRes));
    const ch = Math.max(1, Math.round(height * this.cloudRes));
    this.cloudTarget.setSize(Math.max(1, Math.ceil(cw / 2)), Math.max(1, Math.ceil(ch / 2)));
    for (const h of this.history) h.setSize(cw, ch);
    this.uniforms.uFullSize.value.set(cw, ch);
    this.resolveUniforms.uHalfSize.value.set(this.cloudTarget.width, this.cloudTarget.height);
    this.uniforms.uCloudTexel.value.set(1 / this.cloudTarget.width, 1 / this.cloudTarget.height);
    this.histValid = false;
  }

  /**
   * earthCenter: Earth's center relative to the camera (world axes, m); groundRadius: the
   * ellipsoid's radius under the camera; sunDir: unit vector toward the sun.
   */
  setFrame(earthCenter: THREE.Vector3, groundRadius: number, sunDir: THREE.Vector3): void {
    this.uniforms.uCenter.value.copy(earthCenter);
    this.uniforms.uRg.value = groundRadius;
    this.uniforms.uRa.value = groundRadius + 100e3;
    this.uniforms.uSun.value.copy(sunDir).normalize();
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget): void {
    const cam = this.camera;
    const autoClear = renderer.autoClear;
    const shadowAuto = renderer.shadowMap.autoUpdate;
    const layers = cam.layers.mask;
    renderer.getClearColor(this.clearColor);
    const clearAlpha = renderer.getClearAlpha();
    const scene = this.sceneTarget;

    // 0. The shadow map, when it's due, by itself: drawn with a camera that sees the layer of
    // everything that casts, and looks at nothing. (three draws into the shadow map only what the camera of the pass it's
    // drawn in can see, by its layers: left to the background's pass below, the map had the
    // background in it and nothing else, no tower, tank or vehicle, and nothing on the pad cast
    // a shadow at all.)
    const fxAny = this.sortLayers();
    if (renderer.shadowMap.enabled && (renderer.shadowMap.autoUpdate || renderer.shadowMap.needsUpdate)) {
      renderer.setRenderTarget(this.shadowOnly);
      renderer.render(this.scene, this.shadowEye);
    }

    // 1. The background (terrain, the globe, the Moon, stars), with depth, over black (space).
    renderer.autoClear = false;
    renderer.setClearColor(0x000000, 1);
    cam.layers.set(BG_LAYER);
    renderer.setRenderTarget(scene);
    renderer.clear();
    renderer.render(this.scene, cam);
    // And the near solids apart, over nothing: put over the clouds and air after, their edges
    // smooth. (Drawn in with the background, the clouds' depth test would cut their edges to
    // the pixel, and the half-resolution clouds would leave a blocky fringe round them.)
    renderer.shadowMap.autoUpdate = false;
    renderer.setClearColor(0x000000, 0);
    cam.layers.set(NEAR_LAYER);
    renderer.setRenderTarget(this.nearTarget);
    renderer.clear();
    renderer.render(this.scene, cam);
    this.uniforms.tNear.value = this.nearTarget.texture;
    this.uniforms.tNearDepth.value = this.nearTarget.depthTexture;

    // 2. Atmosphere over them, into the composer's buffer.
    cam.updateMatrixWorld();
    const pe = cam.projectionMatrix.elements;
    this.uniforms.uTanHalf.value.set(1 / pe[0], 1 / pe[5]);
    this.uniforms.uProjOff.value.set(pe[8], pe[9]);
    this.uniforms.uCamWorld.value.copy(cam.matrixWorld);
    this.uniforms.uDepthDecode.value.set(pe[10], pe[14]);
    this.uniforms.tColor.value = scene.texture;
    this.uniforms.tDepth.value = scene.depthTexture;
    FX_SHARED.uInvProj.value.copy(cam.projectionMatrixInverse);
    FX_SHARED.uScreen.value.set(writeBuffer.width, writeBuffer.height);
    if (this.uniforms.uClouds.value > 0.5) {
      const u = this.uniforms;
      const r = this.resolveUniforms;
      u.uPixAng.value = (2 / pe[5]) / this.cloudTarget.height;
      const f = this.frame++;
      u.uSub.value.set(...SUBPIXELS[f % 4]);
      renderer.setRenderTarget(this.cloudTarget);
      this.cloudQuad.render(renderer);
      // Put together with the last frames, at full resolution.
      const [prev, next] = f % 2 ? [this.history[0], this.history[1]] : [this.history[1], this.history[0]];
      r.tCur.value = this.cloudTarget.textures[0];
      r.tCurDist.value = this.cloudTarget.textures[1];
      r.tHist.value = prev.textures[0];
      r.tHistDist.value = prev.textures[1];
      r.uHistOk.value = this.histValid ? 1 : 0;
      r.uCamMove.value.copy(this.prevCenter).sub(u.uCenter.value);
      renderer.setRenderTarget(next);
      this.resolveQuad.render(renderer);
      u.tCloudTex.value = next.textures[0];
      u.tCloudFar.value = next.textures[1];
      u.tCloudDist.value = this.cloudTarget.textures[1];
      // (This frame's view, for the next.)
      this.prevCenter.copy(u.uCenter.value);
      r.uPrevView.value.setFromMatrix4(cam.matrixWorld).transpose();
      r.uPrevTanHalf.value.copy(u.uTanHalf.value);
      r.uPrevProjOff.value.copy(u.uProjOff.value);
      this.histValid = true;
    } else {
      this.histValid = false;
    }
    renderer.setRenderTarget(writeBuffer);
    (this.quad.material as THREE.ShaderMaterial).depthFunc = renderer.capabilities.reversedDepthBuffer ? THREE.NeverDepth : THREE.AlwaysDepth;
    this.quad.render(renderer);

    // 3. The glowing effects on top, depth-tested against the solids (whose depth the pass above
    // wrote into this buffer).
    if (fxAny && writeBuffer.depthTexture) {
      renderer.setRenderTarget(writeBuffer);
      renderer.shadowMap.autoUpdate = false;
      cam.layers.set(FX_LAYER);
      renderer.render(this.scene, cam);
    }

    cam.layers.mask = layers;
    renderer.shadowMap.autoUpdate = shadowAuto;
    renderer.autoClear = autoClear;
    renderer.setClearColor(this.clearColor, clearAlpha);
  }

  /**
   * Compile every material ahead, as each pass will draw it (its target's colour space, the
   * lights it sees), so nothing is built mid-flight. Sorts the layers first (patching the
   * effects as a frame would). Whatever's hidden should be shown by the caller for the call.
   */
  compileAhead(renderer: THREE.WebGLRenderer): Promise<unknown> {
    this.sortLayers();
    const cam = this.camera;
    const layers = cam.layers.mask;
    const prev = renderer.getRenderTarget();
    const drawables: THREE.Object3D[] = [];
    this.scene.traverse((o) => {
      const d = o as THREE.Mesh;
      if (d.isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine || (o as THREE.Sprite).isSprite) drawables.push(o);
    });
    const waits: Promise<unknown>[] = [];
    // (The effects draw into the composer's buffer: linear like the scene's target, no lights.)
    for (const [layer, target] of [[BG_LAYER, this.sceneTarget], [NEAR_LAYER, this.nearTarget], [FX_LAYER, this.sceneTarget]] as const) {
      const hidden = drawables.filter((o) => o.visible && !(o.layers.mask & (1 << layer)));
      for (const o of hidden) o.visible = false;
      cam.layers.set(layer);
      renderer.setRenderTarget(target);
      waits.push(renderer.compileAsync(this.scene, cam));
      for (const o of hidden) o.visible = true;
    }
    cam.layers.mask = layers;
    renderer.setRenderTarget(prev);
    return Promise.all(waits);
  }

  /**
   * Each solid onto the background's layer or the near one (by its root: see setBackground),
   * lights onto both; effects patched to fade behind clouds and into fog. Whether any effect is
   * showing (exhaust, smoke, plasma...).
   */
  private sortLayers(): boolean {
    let fx = false;
    const BG = 1 << BG_LAYER;
    const NEAR = 1 << NEAR_LAYER;
    const FX = 1 << FX_LAYER;
    const visit = (o: THREE.Object3D, bg: boolean) => {
      if (!o.visible) return;
      bg ||= this.background.has(o);
      const L = o.layers;
      if ((o as THREE.Light).isLight) L.mask |= BG | NEAR;
      else if (L.mask & 1) L.mask = (L.mask & ~(BG | NEAR)) | (bg ? BG : NEAR);
      if (L.mask & FX) {
        const drawable = (o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || (o as THREE.Sprite).isSprite || (o as THREE.Line).isLine;
        if (drawable) {
          fx = true;
          // (Every effect fades behind clouds and into fog: patched the first time it's seen.)
          const mat = (o as THREE.Mesh).material as THREE.Material | THREE.Material[];
          for (const m of Array.isArray(mat) ? mat : [mat]) if ((m as THREE.ShaderMaterial).isShaderMaterial) occludeFx(m as THREE.ShaderMaterial);
        }
      }
      for (const c of o.children) visit(c, bg);
    };
    visit(this.scene, false);
    return fx;
  }

  dispose(): void {
    this.quad.dispose();
    this.cloudQuad.dispose();
    this.cloudTarget.dispose();
    this.resolveQuad.dispose();
    for (const h of this.history) h.dispose();
    this.sceneTarget.dispose();
    this.nearTarget.dispose();
  }
}
