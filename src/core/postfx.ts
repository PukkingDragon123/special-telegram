import * as THREE from 'three';
import {
  EffectComposer, RenderPass, EffectPass, BloomEffect, ToneMappingEffect, ToneMappingMode, VignetteEffect,
  SMAAEffect, SMAAPreset, ChromaticAberrationEffect, DepthOfFieldEffect, Effect, BlendFunction, EffectAttribute,
} from 'postprocessing';
import { N8AOPostPass } from 'n8ao';
import { InkEdgePass, InkEffect, InkSettings, CEL, INK_ON, INK_DEFAULTS, installMaterialPatch, updateInkHulls, InkParams, LOOK_STYLE, SAFE_HEAD } from './ink';

export type Quality = 'low' | 'medium' | 'high' | 'ultra';

/** Colour grading (lift / gamma / gain / saturation / contrast / tint) applied after tone mapping. */
class GradeEffect extends Effect {
  constructor() {
    super('GradeEffect', /* glsl */ `
      uniform vec3 lift; uniform vec3 gammaV; uniform vec3 gain; uniform vec3 tint;
      uniform float saturation; uniform float contrast; uniform float fade;
      uniform vec3 shadowTint; uniform vec3 highTint; uniform float split;
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        vec3 c = inputColor.rgb;
        c = c * gain + lift * (1.0 - c);
        c = pow(max(c, vec3(0.0)), 1.0 / gammaV);
        float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        // split toning: cool/teal shadows, warm highlights (film look), luminance preserving
        vec3 st = mix(shadowTint, highTint, smoothstep(0.05, 0.75, l));
        c = mix(c, c * st / max(dot(st, vec3(0.2126, 0.7152, 0.0722)), 0.001), split);
        l = dot(c, vec3(0.2126, 0.7152, 0.0722));
        c = mix(vec3(l), c, saturation);
        // contrast as a soft S-curve around mid grey (no hard clipping of highlights / crushed blacks)
        vec3 s = clamp(c, 0.0, 1.0);
        vec3 sc = s * s * (3.0 - 2.0 * s);
        c = mix(c, mix(s, sc, 0.5), clamp(contrast - 1.0, 0.0, 1.0) * 2.0);
        c = (c - 0.5) * min(contrast, 1.0) + 0.5;
        c *= tint;
        c = mix(c, vec3(0.0), fade);
        // the scene alpha is the ink mask (anime look) or garbage from blended / custom materials: from here on
        // the image is opaque — an alpha-0 pixel must never show the page background (black) through the canvas
        outputColor = vec4(clamp(c, 0.0, 1.0), 1.0);
      }`, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map<string, THREE.Uniform>([
        ['lift', new THREE.Uniform(new THREE.Vector3(0.0, 0.0, 0.0))],
        ['gammaV', new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ['gain', new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ['tint', new THREE.Uniform(new THREE.Vector3(1, 1, 1))],
        ['saturation', new THREE.Uniform(1.0)],
        ['contrast', new THREE.Uniform(1.0)],
        ['fade', new THREE.Uniform(0.0)],
        ['shadowTint', new THREE.Uniform(new THREE.Vector3(0.94, 1.0, 1.06))],
        ['highTint', new THREE.Uniform(new THREE.Vector3(1.05, 1.0, 0.93))],
        ['split', new THREE.Uniform(0.0)],
      ]),
    });
  }
  u(name: string) { return this.uniforms.get(name)!; }
}

/**
 * Sun shafts + aerial haze (one full-screen effect, HDR, before tone mapping).
 *  - crepuscular rays: march the depth buffer toward the sun's screen position, open sky (depth = 1)
 *    between buildings / through the cable tangle scatters light back along the ray
 *  - Mie glow: distant geometry seen toward the sun picks up warm in-scattered light (humid haze)
 * Driven by PostFX.setSun() (the world's sky); fades to nothing when no scene feeds it.
 */
class SunShaftsEffect extends Effect {
  constructor(samples = 28) {
    super('SunShaftsEffect', /* glsl */ `
      uniform vec2 sunUv; uniform vec3 sunDirV; uniform vec3 sunCol; uniform float shaftK; uniform float hazeK; uniform float hazeDist;
      uniform mat4 projInv;
      float sHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
      void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
        vec3 col = inputColor.rgb;
        // view ray of this pixel
        vec4 ndc = vec4(uv * 2.0 - 1.0, 1.0, 1.0);
        vec4 vr = projInv * ndc; vec3 rd = normalize(vr.xyz / vr.w);
        float mu = max(dot(rd, sunDirV), 0.0);
        // --- aerial Mie haze toward the sun (geometry only; the sky shader has its own glow)
        if (depth < 0.9999 && hazeK > 0.0) {
          float vz = -getViewZ(depth);
          float fk = 1.0 - exp(-vz / hazeDist);
          float phase = pow(mu, 6.0) * 0.8 + pow(mu, 32.0) * 1.2 + 0.06;
          col += sunCol * phase * fk * hazeK;
        }
        // --- crepuscular rays
        if (shaftK > 0.0) {
          vec2 d = sunUv - uv;
          float len = length(d);
          float reach = 0.85;
          vec2 stepv = d * min(1.0, reach / max(len, 1e-4)) / float(SHAFT_SAMPLES);
          vec2 p = uv + stepv * sHash(uv * 917.0 + fract(time));
          float acc = 0.0, w = 1.0, wsum = 0.0;
          for (int i = 0; i < SHAFT_SAMPLES; i++) {
            vec2 q = clamp(p, 0.001, 0.999);
            float open = step(0.99995, readDepth(q));
            acc += open * w; wsum += w; w *= 0.955; p += stepv;
          }
          acc /= wsum;
          // only rays that actually got occluded somewhere read as shafts; open sky itself is handled by the sky shader
          float occl = depth < 0.9999 ? 1.0 : 0.35;
          float fall = pow(mu, 3.0) * smoothstep(1.4, 0.15, len);
          col += sunCol * acc * fall * occl * shaftK;
        }
        outputColor = vec4(col, inputColor.a);
      }`, {
      attributes: EffectAttribute.DEPTH,
      blendFunction: BlendFunction.NORMAL,
      defines: new Map([['SHAFT_SAMPLES', String(samples)]]),
      uniforms: new Map<string, THREE.Uniform>([
        ['sunUv', new THREE.Uniform(new THREE.Vector2(0.5, 0.5))],
        ['sunDirV', new THREE.Uniform(new THREE.Vector3(0, 0, -1))],
        ['sunCol', new THREE.Uniform(new THREE.Color(1, 0.9, 0.75))],
        ['shaftK', new THREE.Uniform(0)],
        ['hazeK', new THREE.Uniform(0)],
        ['hazeDist', new THREE.Uniform(120)],
        ['projInv', new THREE.Uniform(new THREE.Matrix4())],
      ]),
    });
  }
  u(name: string) { return this.uniforms.get(name)!; }
}

/**
 * Camera motion blur by reprojection: every pixel's world position (from depth) is projected with LAST frame's
 * view-projection; the screen-space difference is the motion vector, sampled along both ways. Covers turning AND
 * moving (parallax-correct). Pixels nearer than 1 m to the camera (first-person viewmodel, camera-attached 3D
 * cards) are never blurred; the DOM HUD and the 3D hotbar are drawn after post, so they never smear either.
 * Shutter: blur length = motion during `strength/60` s, so the look is the same at 30, 60 or 144 fps.
 * Lives in the depth pass after the main pass (shares it with the sun shafts: one depth reader, no feedback loop).
 */
const _q4 = new THREE.Quaternion();
class MotionBlurEffect extends Effect {
  constructor(samples = 8) {
    super('MotionBlurEffect', /* glsl */ `
      uniform mat4 mbProjInv; uniform mat4 mbCamWorld; uniform mat4 mbPrevVP; uniform float mbScale; uniform float mbMax;
      void mainImage(const in vec4 inputColor, const in vec2 uv, const in float depth, out vec4 outputColor) {
        outputColor = inputColor;
        if (mbScale <= 0.0) return;
        vec4 fr = mbProjInv * vec4(uv * 2.0 - 1.0, 1.0, 1.0);
        vec3 far = fr.xyz / fr.w;
        float vz = depth >= 0.9999 ? far.z : getViewZ(depth);
        if (-vz < 1.0) return;                         // viewmodel / camera-attached UI
        vec3 vp = far * (vz / far.z);
        vec4 wp = mbCamWorld * vec4(vp, 1.0);
        vec4 pc = mbPrevVP * wp;
        if (pc.w <= 0.0) return;
        vec2 puv = pc.xy / pc.w * 0.5 + 0.5;
        vec2 vel = (uv - puv) * mbScale;
        float l = length(vel);
        if (l < 0.0006) return;
        vel *= min(1.0, mbMax / l);
        vec3 acc = inputColor.rgb; float wsum = 1.0;
        for (int i = 1; i <= MB_SAMPLES; i++) {
          float t = float(i) / float(MB_SAMPLES) - 0.5 / float(MB_SAMPLES);
          float w = 1.0 - t * 0.6;
          vec2 a = clamp(uv - vel * t * 0.5, 0.001, 0.999), b = clamp(uv + vel * t * 0.5, 0.001, 0.999);
          // don't drag the near viewmodel into the background blur
          float da = readDepth(a), db = readDepth(b);
          float wa = -getViewZ(da) < 1.0 ? 0.0 : w, wb = -getViewZ(db) < 1.0 ? 0.0 : w;
          acc += texture2D(inputBuffer, a).rgb * wa + texture2D(inputBuffer, b).rgb * wb;
          wsum += wa + wb;
        }
        outputColor = vec4(acc / wsum, inputColor.a);
      }`, {
      attributes: EffectAttribute.DEPTH | EffectAttribute.CONVOLUTION,
      blendFunction: BlendFunction.NORMAL,
      defines: new Map([['MB_SAMPLES', String(samples)]]),
      uniforms: new Map<string, THREE.Uniform>([
        ['mbProjInv', new THREE.Uniform(new THREE.Matrix4())],
        ['mbCamWorld', new THREE.Uniform(new THREE.Matrix4())],
        ['mbPrevVP', new THREE.Uniform(new THREE.Matrix4())],
        ['mbScale', new THREE.Uniform(0)],
        ['mbMax', new THREE.Uniform(0.035)],
      ]),
    });
  }
  u(name: string) { return this.uniforms.get(name)!; }
}

/**
 * Film grain whose cell is a fixed fraction of the screen height (1/1080), so it looks the same at 720p, 4K or
 * supersampled — never a fizzing per-pixel noise at high resolutions. Mid-tones only, very subtle.
 */
class GrainEffect extends Effect {
  constructor() {
    super('GrainEffect', /* glsl */ `
      uniform float grainK;
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        float cell = max(1.0, resolution.y / 1080.0);
        vec2 c = floor(uv * resolution / cell);
        float t = floor(time * 24.0);
        float n = fract(sin(dot(c + t * vec2(17.13, 41.71), vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
        float l = clamp(dot(inputColor.rgb, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
        float w = 0.35 + 2.6 * l * (1.0 - l);
        outputColor = vec4(inputColor.rgb + n * grainK * w, inputColor.a);
      }`, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map<string, THREE.Uniform>([['grainK', new THREE.Uniform(0.022)]]),
    });
  }
  u(name: string) { return this.uniforms.get(name)!; }
}

/**
 * Last pass, internal resolution → screen:
 *  - supersampled (ultra): 4 bilinear taps per output pixel (≈ tent over the footprint) = clean downsample
 *  - upscaled (adaptive resolution under load): bilinear, then sharpened
 *  - contrast-adaptive sharpening (AMD CAS-style, lite) after the resample
 *  - anime IMPACT FRAME: 2–3 frames of inverted / black-ink-on-paper flash with a radial burst, then a
 *    halftone burst that fades (driven by PostFX.impact())
 */
class FinalEffect extends Effect {
  constructor() {
    super('FinalEffect', /* glsl */ `
      uniform vec2 dstTexel;
      uniform vec2 outRes;
      uniform float ss;
      uniform float sharp;
      uniform float impT;
      uniform float impK;
      uniform vec2 impC;
      uniform float impSeed;
      vec3 S(vec2 uv) {
        if (ss > 1.05) {
          vec2 o = dstTexel * 0.375;
          return 0.25 * (texture2D(inputBuffer, uv + vec2(-o.x, -o.y)).rgb + texture2D(inputBuffer, uv + vec2(o.x, -o.y)).rgb
                       + texture2D(inputBuffer, uv + vec2(-o.x, o.y)).rgb + texture2D(inputBuffer, uv + vec2(o.x, o.y)).rgb);
        }
        return texture2D(inputBuffer, uv).rgb;
      }
      void mainImage(const in vec4 inputColor, const in vec2 uv, out vec4 outputColor) {
        vec3 c = S(uv);
        if (sharp > 0.001) {
          vec3 n = S(uv + vec2(0.0, dstTexel.y)), s = S(uv - vec2(0.0, dstTexel.y));
          vec3 e = S(uv + vec2(dstTexel.x, 0.0)), w = S(uv - vec2(dstTexel.x, 0.0));
          vec3 mn = min(c, min(min(n, s), min(e, w)));
          vec3 mx = max(c, max(max(n, s), max(e, w)));
          vec3 amp = sqrt(clamp(min(mn, 1.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
          vec3 wgt = -amp * mix(0.07, 0.2, clamp(sharp, 0.0, 1.0));
          c = clamp((c + (n + s + e + w) * wgt) / (1.0 + 4.0 * wgt), 0.0, 1.0);
        }
        if (impT >= 0.0 && impK > 0.0) {
          float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
          vec2 d = (uv - impC) * vec2(outRes.x / outRes.y, 1.0);
          float r = length(d);
          float a = atan(d.y, d.x) / 6.2831853 * 46.0;
          float id = floor(a);
          float rnd = fract(sin(id * 12.9898 + impSeed * 78.233) * 43758.5453);
          float ray = step(abs(fract(a) - 0.5), 0.08 + 0.3 * rnd) * smoothstep(0.06 + 0.22 * rnd, 0.55, r);
          float cell = 7.0 * outRes.y / 1080.0;
          vec2 g = mat2(0.7071, -0.7071, 0.7071, 0.7071) * (uv * outRes / cell);
          float dd = length(fract(g) - 0.5);
          float rad = clamp(0.64 - r * 0.85, 0.0, 0.64);
          float dots = 1.0 - smoothstep(rad - 0.07, rad + 0.07, dd);
          vec3 o;
          if (impT < 0.05) {
            float bw = smoothstep(0.3, 0.42, l);
            o = mix(vec3(1.0 - bw), vec3(1.0), ray * 0.9);
          } else if (impT < 0.1) {
            float bw = smoothstep(0.16, 0.3, l);
            o = mix(vec3(0.015, 0.012, 0.01), vec3(1.0, 0.97, 0.92), bw);
            o = mix(o, vec3(0.015, 0.012, 0.01), ray * 0.85);
          } else {
            float k = 1.0 - smoothstep(0.1, 0.34, impT);
            o = mix(c, c * 0.2, dots * k * 0.75);
            o = mix(o, vec3(1.0, 0.98, 0.94), ray * k * 0.3);
          }
          c = mix(c, o, impK);
        }
        outputColor = vec4(c, 1.0);
      }`, {
      attributes: EffectAttribute.CONVOLUTION,
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map<string, THREE.Uniform>([
        ['dstTexel', new THREE.Uniform(new THREE.Vector2(1 / 1280, 1 / 720))],
        ['outRes', new THREE.Uniform(new THREE.Vector2(1280, 720))],
        ['ss', new THREE.Uniform(1)],
        ['sharp', new THREE.Uniform(0)],
        ['impT', new THREE.Uniform(-1)],
        ['impK', new THREE.Uniform(0)],
        ['impC', new THREE.Uniform(new THREE.Vector2(0.5, 0.5))],
        ['impSeed', new THREE.Uniform(0)],
      ]),
    });
  }
  u(name: string) { return this.uniforms.get(name)!; }
}

export interface GradeParams {
  lift?: [number, number, number];
  gamma?: [number, number, number];
  gain?: [number, number, number];
  tint?: [number, number, number];
  saturation?: number;
  contrast?: number;
  /** split-toning strength (cool shadows / warm highlights) */
  split?: number;
}

/** Named looks for the opt-in anime style (?look=anime): punchy, saturated, cel-friendly. */
const LOOKS_ANIME: Record<string, GradeParams> = {
  // anime-sunny Thai afternoon: warm saturated highlights, clean teal-leaning shadows, punchy but not crushed
  thaiDay: { lift: [0.008, 0.01, 0.014], gamma: [1.03, 1.01, 0.97], gain: [1.08, 1.03, 0.95], saturation: 1.17, contrast: 1.1, tint: [1.01, 1, 0.98], split: 0.42 },
  golden: { lift: [0.018, 0.01, 0.004], gamma: [1.04, 0.99, 0.9], gain: [1.16, 1.01, 0.8], saturation: 1.22, contrast: 1.13, tint: [1.01, 0.98, 0.92], split: 0.55 },
  // moody teal night with neon that pops: teal-lifted shadows, warm/neon highlights split off, extra saturation
  night: { lift: [0.0, 0.009, 0.016], gamma: [0.96, 1.0, 1.04], gain: [1.03, 1.0, 1.04], saturation: 1.14, contrast: 1.18, tint: [0.98, 1, 1.02], split: 0.7 },
  casino: { lift: [0.02, 0.0, 0.0], gamma: [1.04, 0.98, 0.9], gain: [1.12, 0.98, 0.8], saturation: 1.15, contrast: 1.08, tint: [1, 0.97, 0.9] },
  dream: { lift: [0.06, 0.05, 0.08], gamma: [1.06, 1.02, 1.1], gain: [1.0, 0.98, 1.05], saturation: 1.2, contrast: 0.92, tint: [1, 0.98, 1.04] },
  album: { lift: [0.03, 0.02, 0.0], gamma: [1.05, 1.0, 0.86], gain: [1.08, 1.0, 0.8], saturation: 1.08, contrast: 1.05, tint: [1, 0.98, 0.9] },
  neutral: {},
};
/**
 * Named looks for the default REALISTIC style: photographic grades on top of ACES filmic (which already
 * adds contrast + saturation): humid tropical daylight with a hint of warmth, real golden hour, sodium/LED
 * night with cool shadows. Kept close to neutral so PBR materials read as the real thing.
 */
const LOOKS_REAL: Record<string, GradeParams> = {
  // filmic photo grade: ACES already adds contrast/saturation, so stay near neutral (no poster-colour cartoon look)
  thaiDay: { lift: [0.005, 0.006, 0.008], gamma: [1.0, 1.0, 0.99], gain: [1.03, 1.015, 0.985], saturation: 1.03, contrast: 1.03, tint: [1, 1, 0.99], split: 0.2 },
  golden: { lift: [0.012, 0.007, 0.003], gamma: [1.02, 0.99, 0.94], gain: [1.08, 1.01, 0.88], saturation: 1.05, contrast: 1.04, tint: [1.01, 0.99, 0.95], split: 0.35 },
  night: { lift: [0.002, 0.005, 0.01], gamma: [0.98, 1.0, 1.03], gain: [1.02, 1.0, 1.02], saturation: 1.0, contrast: 1.05, tint: [0.99, 1, 1.01], split: 0.4 },
  casino: { lift: [0.012, 0.0, 0.0], gamma: [1.03, 0.98, 0.92], gain: [1.08, 0.99, 0.85], saturation: 1.08, contrast: 1.05, tint: [1, 0.98, 0.93] },
  dream: LOOKS_ANIME.dream,
  album: LOOKS_ANIME.album,
  neutral: {},
};
/** Named looks. Modules may blend between them (day cycle, night, casino, dream). */
export const LOOKS: Record<string, GradeParams> = LOOK_STYLE === 'anime' ? LOOKS_ANIME : LOOKS_REAL;

export class PostFX {
  composer: EffectComposer;
  renderPass: RenderPass;
  ao: any;
  bloom: BloomEffect;
  tone: ToneMappingEffect;
  grade: GradeEffect;
  vignette: VignetteEffect;
  /** film grain (resolution-independent; was a NoiseEffect) */
  noise: GrainEffect;
  ca: ChromaticAberrationEffect;
  smaa: SMAAEffect;
  dof: DepthOfFieldEffect;
  shafts: SunShaftsEffect;
  /** screen-space ink: edge mask pass (after the RenderPass) + composite (first effect of the main pass) */
  inkPass: InkEdgePass;
  ink: InkEffect;
  final: FinalEffect;
  private shaftsPass: EffectPass | null = null;
  private mainPass: EffectPass;
  private shaftsOn = true;
  mblur!: MotionBlurEffect;
  /** motion blur shutter (0 = off; 0.5 = half-frame at 60 fps). Off at low. ?mblur=<k> overrides. */
  mblurStrength = 0.5;
  private mbPrev = new THREE.Matrix4();
  private mbCur = new THREE.Matrix4();
  private mbPrevPos = new THREE.Vector3();
  private mbPrevQ = new THREE.Quaternion();
  private mbHave = false;
  private mbOn = false;
  private sunStamp = 0;
  private caPass: EffectPass;
  private smaaPass: EffectPass;
  private dofPass: EffectPass;
  private finalPass: EffectPass;
  quality: Quality = 'high';
  /** internal render scale relative to the drawing buffer (ultra supersamples > 1, adaptive < 1) */
  scale = 1;
  /** contrast-adaptive sharpening after the resample (0..1) */
  sharpen = 0;
  private cssW = 1;
  private cssH = 1;
  private intW = 1;
  private intH = 1;
  private impStart = -1;
  private impDur = 0.34;
  private finalOnScreen = true;
  private scene: THREE.Scene;
  private camera: THREE.Camera;

  constructor(private renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
    installMaterialPatch();
    this.scene = scene;
    this.camera = camera;
    this.composer = new EffectComposer(renderer, { frameBufferType: THREE.HalfFloatType, multisampling: 0 });
    this.composer.autoRenderToScreen = false;
    // shader warm-up compiles against this target (same output colour space as the real scene render)
    (renderer as any).__hpScene = this.composer.inputBuffer;
    this.renderPass = new RenderPass(scene, camera);
    this.composer.addPass(this.renderPass);

    // ink edge mask: reads the RenderPass colour (ink-mask alpha) + depth, writes its own R8 target (no swap)
    this.inkPass = new InkEdgePass(camera);
    this.inkPass.setScene(scene);
    this.inkPass.enabled = InkSettings.ink;
    this.composer.addPass(this.inkPass);

    const w = renderer.domElement.width, h = renderer.domElement.height;
    this.ao = new N8AOPostPass(scene, camera, w, h);
    // street-scale AO: wide enough to darken recesses, balcony soffits and the gap under awnings,
    // with a warm-black tint (bounce light in the soi is dusty/brown, never pure black)
    Object.assign(this.ao.configuration, {
      aoRadius: 2.2, distanceFalloff: 1.1, intensity: 2.6, aoSamples: 12, denoiseSamples: 6, denoiseRadius: 10,
      halfRes: true, depthAwareUpsampling: true, gammaCorrection: false, color: new THREE.Color(0x0e0907), screenSpaceRadius: false,
    });
    this.composer.addPass(this.ao);
    // N8AO auto-detects transparent materials and then re-renders the scene twice per frame (transparent objects
    // only) — with shadowMap.autoUpdate on, each of those renders also re-rendered (and emptied) every shadow map.
    // The main RenderPass already produced this frame's shadows: freeze them while the AO pass runs.
    installCheapAoTransparency(this.ao);
    const aoRender = this.ao.render.bind(this.ao);
    this.ao.render = (r: THREE.WebGLRenderer, inputBuffer: any, outputBuffer: any, dt?: number, mask?: boolean) => {
      const sm = r.shadowMap, au = sm.autoUpdate, nu = sm.needsUpdate;
      sm.autoUpdate = false; sm.needsUpdate = false;
      try { aoRender(r, inputBuffer, outputBuffer, dt, mask); } finally { sm.autoUpdate = au; sm.needsUpdate = nu; }
    };

    this.dof = new DepthOfFieldEffect(camera, { focusDistance: 0.02, focalLength: 0.05, bokehScale: 3.0, height: 360 });
    this.dofPass = new EffectPass(camera, this.dof);
    this.dofPass.enabled = false;
    this.composer.addPass(this.dofPass);

    this.ink = new InkEffect(this.inkPass.target.texture);
    if (InkSettings.ink && InkSettings.strength > 1) this.inkPass.setParams({ silPx: INK_DEFAULTS.silPx * InkSettings.strength });
    this.bloom = new BloomEffect({ mipmapBlur: true, intensity: 0.55, luminanceThreshold: 0.88, luminanceSmoothing: 0.22, radius: 0.68 });
    // bloom input guard: whatever wrote a NaN / Inf pixel (custom ShaderMaterials aren't patched), the mip blur
    // must never spread it into a flashing black square
    {
      const lm: any = (this.bloom as any).luminanceMaterial;
      const key = 'vec4 texel=texture2D(inputBuffer,vUv);';
      if (lm?.fragmentShader?.includes(key)) {
        lm.fragmentShader = lm.fragmentShader.replace('varying vec2 vUv;', SAFE_HEAD + 'varying vec2 vUv;').replace(key, key + 'texel.rgb=hpSafeColor(texel.rgb);');
        lm.needsUpdate = true;
      }
    }
    // realistic: ACES filmic (photographic contrast + highlight roll-off); anime: AgX (flatter, cel-friendly)
    this.tone = new ToneMappingEffect({ mode: LOOK_STYLE === 'anime' ? ToneMappingMode.AGX : ToneMappingMode.ACES_FILMIC });
    this.grade = new GradeEffect();
    this.vignette = new VignetteEffect({ offset: 0.32, darkness: LOOK_STYLE === 'anime' ? 0.5 : 0.34 });
    this.noise = new GrainEffect();
    this.shafts = new SunShaftsEffect(28);
    this.mainPass = this.makeMainPass(camera, true);
    this.composer.addPass(this.mainPass);
    this.mblur = new MotionBlurEffect(8);
    this.shaftsPass = new EffectPass(camera, this.mblur, this.shafts);
    this.composer.addPass(this.shaftsPass);

    // subtle: crisp ink lines should not grow colour fringes
    this.ca = new ChromaticAberrationEffect({ offset: new THREE.Vector2(0.0003, 0.00025), radialModulation: true, modulationOffset: 0.45 });
    this.caPass = new EffectPass(camera, this.ca);
    this.composer.addPass(this.caPass);

    this.smaa = new SMAAEffect({ preset: SMAAPreset.HIGH });
    this.smaaPass = new EffectPass(camera, this.smaa);
    this.composer.addPass(this.smaaPass);

    this.final = new FinalEffect();
    this.finalPass = new EffectPass(camera, this.final);
    this.composer.addPass(this.finalPass);
    this.syncOutput(true);
    this.setLook('thaiDay');
  }

  private makeMainPass(camera: THREE.Camera, _shafts: boolean) {
    return new EffectPass(camera, this.ink, this.bloom, this.tone, this.grade, this.vignette, this.noise);
  }
  /** shafts read the depth texture: they run in their own pass right after the main pass. With AO on and DOF
   *  off that is an even number of buffer swaps, so they read the buffer that owns the depth attachment and
   *  write the other one (no feedback loop). Any other pass layout → shafts off. (The ink pass never swaps.) */
  private syncShaftsPass() {
    if (this.shaftsPass) this.shaftsPass.enabled = (this.shaftsOn || this.mbOn) && this.ao.enabled && !this.dofPass.enabled;
  }

  /** The final resample/sharpen/impact pass only runs when it has something to do; otherwise SMAA goes to screen. */
  private syncOutput(force = false) {
    const need = Math.abs(this.scale - 1) > 0.01 || this.sharpen > 0.001 || this.impStart >= 0;
    if (!force && need === this.finalOnScreen) return;
    this.finalOnScreen = need;
    this.finalPass.enabled = need;
    this.finalPass.renderToScreen = need;
    this.smaaPass.renderToScreen = !need;
  }

  /** Sun for shafts + aerial haze: world-space direction to the sun, colour (HDR), strengths. Call every frame. */
  setSun(dir: THREE.Vector3 | null, color?: THREE.Color, shafts = 0.25, haze = 0.15, hazeDist = 140) {
    const u = (n: string) => this.shafts.u(n);
    if (!dir) { u('shaftK').value = 0; u('hazeK').value = 0; return; }
    this.sunStamp = performance.now();
    const cam = this.camera as THREE.PerspectiveCamera;
    const v = _v.copy(dir).transformDirection(cam.matrixWorldInverse);
    u('sunDirV').value.copy(v);
    const p = _p.copy(cam.position).addScaledVector(dir, 1000).project(cam);
    // behind the camera: push the point far away (no rays)
    if (v.z > 0) p.set(p.x * -50, p.y * -50, 1);
    u('sunUv').value.set(p.x * 0.5 + 0.5, p.y * 0.5 + 0.5);
    if (color) u('sunCol').value.copy(color);
    u('shaftK').value = this.shaftsOn ? shafts : 0;
    u('hazeK').value = haze;
    u('hazeDist').value = hazeDist;
  }

  /** filmic exposure (applied by the tone mapper) */
  set exposure(v: number) { this.renderer.toneMappingExposure = v; }
  get exposure() { return this.renderer.toneMappingExposure; }

  setView(scene: THREE.Scene, camera: THREE.Camera) {
    this.scene = scene;
    this.camera = camera;
    this.renderPass.mainScene = scene;
    this.renderPass.mainCamera = camera;
    this.ao.scene = scene;
    this.ao.camera = camera;
    for (const p of this.composer.passes) (p as any).mainCamera = camera;
    (this.dof as any).camera = camera;
    this.inkPass.setScene(scene);
  }

  setQuality(q: Quality) {
    this.quality = q;
    // AO (+ the god-ray / haze / motion-blur pass that reads its depth) is high/ultra only: on medium it was
    // the single most expensive GPU pass (half-res 8-sample AO + denoise + a full-screen 6-tap blur)
    this.ao.enabled = q === 'high' || q === 'ultra';
    if (q !== 'low') {
      // transparency-aware AO re-renders every transparent object twice per frame (+3 scene traversals):
      // kept on high/ultra, medium trades that CPU/GPU time for slight AO showing through glass / smoke
      this.ao.autoDetectTransparency = q !== 'medium';
      if (q === 'medium') this.ao.configuration.transparencyAware = false;
      this.ao.configuration.halfRes = q !== 'ultra';
      this.ao.configuration.aoSamples = q === 'ultra' ? 16 : q === 'high' ? 12 : 8;
      this.ao.configuration.denoiseSamples = q === 'medium' ? 4 : 6;
    }
    this.caPass.enabled = q === 'high' || q === 'ultra';
    this.bloom.intensity = q === 'low' ? 0.35 : 0.55;
    // shafts/haze: off at low (and with ?noshafts)
    this.shaftsOn = q !== 'low' && !new URLSearchParams(location.search).has('noshafts');
    {
      const qp = new URLSearchParams(location.search);
      const mbq = qp.get('mblur');
      this.mblurStrength = mbq !== null ? Math.max(0, Number(mbq) || 0) : q === 'low' ? 0 : q === 'medium' ? 0.4 : 0.5;
      this.mbOn = this.mblurStrength > 0;
      this.mblur.defines.set('MB_SAMPLES', String(q === 'ultra' ? 12 : q === 'high' ? 10 : 6));
      (this.mblur as any).setChanged?.();
    }
    this.syncShaftsPass();
    // ink: creases are the expensive/noisy part → lighter at low; ultra gets the finest SMAA
    // (realistic + ink: silhouettes only at low — creases are the costly, noisy part)
    this.inkPass.setParams(LOOK_STYLE === 'anime'
      ? (q === 'low' ? { creaseK: 0.5, jitter: 0.4 } : { creaseK: 0.85, jitter: 0.6 })
      : (q === 'low' ? { creaseK: 0, jitter: 0.15 } : { creaseK: q === 'medium' ? 0.4 : 0.55, jitter: 0.25 }));
    this.smaa.applyPreset(q === 'ultra' ? SMAAPreset.ULTRA : q === 'low' ? SMAAPreset.MEDIUM : SMAAPreset.HIGH);
    this.noise.u('grainK').value = q === 'low' ? 0 : 0.022;
    this.sharpen = q === 'high' ? 0.3 : q === 'ultra' ? 0.18 : 0;
    this.syncOutput();
  }

  /** Internal render scale (1 = native drawing buffer). Engine drives this (ultra supersampling, adaptive). */
  setScale(s: number) {
    const v = Math.max(0.5, Math.min(2.5, s));
    if (Math.abs(v - this.scale) < 1e-3) return;
    this.scale = v;
    this.setSize(this.cssW, this.cssH);
  }

  /** Tune the screen-space ink (widths, thresholds, fade). */
  setInk(p: Partial<InkParams> & { on?: boolean; strength?: number; tint?: number; glow?: number }) {
    this.inkPass.setParams(p);
    if (p.on !== undefined) { InkSettings.ink = p.on; this.inkPass.enabled = p.on; this.ink.u('inkK').value = p.on ? (p.strength ?? 1) : 0; }
    else if (p.strength !== undefined) this.ink.u('inkK').value = InkSettings.ink ? p.strength : 0;
    if (p.tint !== undefined) this.ink.u('tintK').value = p.tint;
    if (p.glow !== undefined) this.ink.u('glowK').value = p.glow;
  }
  /** Player outline strength (0 = off … 1.5): line opacity + hull width. Persisted in localStorage. */
  setOutline(k: number, persist = true) {
    const v = Math.max(0, Math.min(1.5, k));
    InkSettings.ink = v > 0;
    InkSettings.strength = v > 0 ? v : InkSettings.strength;
    this.inkPass.enabled = InkSettings.ink;
    this.ink.u('inkK').value = InkSettings.ink ? Math.min(1, v) : 0;
    // above 1: thicker silhouettes instead of a stronger-than-black line
    this.inkPass.setParams({ silPx: INK_DEFAULTS.silPx * Math.max(1, v) });
    if (persist) { try { localStorage.setItem('hp.outline', String(v)); } catch { /* storage blocked */ } }
  }
  get outline() { return InkSettings.ink ? InkSettings.strength : 0; }
  /** Cel banding strength (0 = plain PBR). */
  setCel(k: number, shadow = k > 0 ? 0.6 : 0) { CEL.uCelK.value = k; CEL.uCelShadow.value = shadow; }

  /**
   * Anime impact frame: 2–3 frames of inverted / ink-on-paper flash + radial burst, then a fading halftone burst.
   * `at` = world point (projected with the current camera) or null for the screen centre.
   */
  impact(at: THREE.Vector3 | null = null, strength = 1) {
    if (params_noImpact) return;
    const now = performance.now() / 1000;
    if (this.impStart >= 0 && now - this.impStart < 0.5 && strength <= this.final.u('impK').value) return;
    let x = 0.5, y = 0.5;
    if (at) {
      const p = _p.copy(at).project(this.camera as THREE.PerspectiveCamera);
      if (p.z < 1) { x = THREE.MathUtils.clamp(p.x * 0.5 + 0.5, 0.1, 0.9); y = THREE.MathUtils.clamp(p.y * 0.5 + 0.5, 0.1, 0.9); }
    }
    this.impStart = now;
    this.final.u('impC').value.set(x, y);
    this.final.u('impK').value = Math.max(0, Math.min(1, strength));
    this.final.u('impSeed').value = Math.random() * 100;
    this.syncOutput();
  }

  /** Blend towards a grading look. `k`=1 → fully that look. */
  setLook(name: string | GradeParams, k = 1) {
    const L = typeof name === 'string' ? LOOKS[name] ?? {} : name;
    const g = this.grade;
    const mix3 = (u: string, v: [number, number, number] | undefined, def: number) => {
      const cur = g.u(u).value as THREE.Vector3;
      const t = v ?? [def, def, def];
      cur.set(cur.x + (t[0] - cur.x) * k, cur.y + (t[1] - cur.y) * k, cur.z + (t[2] - cur.z) * k);
    };
    mix3('lift', L.lift, 0);
    mix3('gammaV', L.gamma, 1);
    mix3('gain', L.gain, 1);
    mix3('tint', L.tint, 1);
    g.u('saturation').value += ((L.saturation ?? 1) - g.u('saturation').value) * k;
    g.u('contrast').value += ((L.contrast ?? 1) - g.u('contrast').value) * k;
    g.u('split').value += ((L.split ?? 0) - g.u('split').value) * k;
  }

  /** 0 = normal, 1 = black (used for fades through the grade pass, no DOM overlay needed). */
  set fade(v: number) { this.grade.u('fade').value = v; }
  get fade() { return this.grade.u('fade').value; }

  /** Depth of field for menus / skill tree / cutscenes. focusDist in metres. */
  setDOF(on: boolean, focusDist = 3, bokeh = 3) {
    // perf: the bokeh DOF is a cutscene nicety but costs several full-screen passes (+ a first-use shader
    // compile hitch) — only on high/ultra, at a reduced internal height, with the kernel capped
    if (on && !(this.quality === 'high' || this.quality === 'ultra') && !new URLSearchParams(location.search).has('dof')) on = false;
    if (on) bokeh = Math.min(bokeh, this.quality === 'ultra' ? 4 : 3);
    if (this.dofPass.enabled === on && !on) return;
    this.dofPass.enabled = on;
    this.syncShaftsPass();
    if (on) {
      const cam = this.camera as THREE.PerspectiveCamera;
      this.dof.cocMaterial.focusDistance = this.dof.calculateFocusDistance ? (this.dof as any).calculateFocusDistance(new THREE.Vector3(0, 0, -focusDist).applyMatrix4(cam.matrixWorld)) : focusDist / cam.far;
      this.dof.bokehScale = bokeh;
    }
  }
  /** Focus DOF on a world point. */
  focusOn(p: THREE.Vector3) {
    if (this.dofPass.enabled) (this.dof as any).target = p;
  }

  /** CSS size; buffers = drawing buffer × scale. */
  setSize(w: number, h: number) {
    this.cssW = w; this.cssH = h;
    this.composer.setSize(w, h, false);
    const db = this.renderer.getDrawingBufferSize(_sz);
    const ow = Math.max(1, db.x), oh = Math.max(1, db.y);
    this.intW = Math.max(1, Math.round(ow * this.scale));
    this.intH = Math.max(1, Math.round(oh * this.scale));
    if (this.intW !== ow || this.intH !== oh) {
      this.composer.inputBuffer.setSize(this.intW, this.intH);
      this.composer.outputBuffer.setSize(this.intW, this.intH);
      for (const p of this.composer.passes) p.setSize(this.intW, this.intH);
    }
    this.final.u('dstTexel').value.set(1 / ow, 1 / oh);
    this.final.u('outRes').value.set(ow, oh);
    this.final.u('ss').value = this.scale;
    this.final.u('sharp').value = this.scale < 0.99 ? Math.max(this.sharpen, 0.45) : this.sharpen;
    this.syncOutput();
  }
  /** internal (render) resolution in pixels */
  get renderSize() { return { w: this.intW, h: this.intH }; }

  /** feed the reprojection matrices; returns the blur scale this frame (0 = nothing to do) */
  private updateMotionBlur(dt: number): number {
    const cam = this.camera as THREE.PerspectiveCamera;
    const u = (n: string) => this.mblur.u(n);
    if (!this.mbOn || !cam.isPerspectiveCamera || dt <= 0) { u('mbScale').value = 0; this.mbHave = false; return 0; }
    cam.updateMatrixWorld();
    this.mbCur.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    cam.getWorldPosition(_v);
    let k = 0;
    if (this.mbHave) {
      // cuts / teleports / respawns: no smear across them
      const jump = _v.distanceTo(this.mbPrevPos) > 2.5 || cam.getWorldQuaternion(_q4).angleTo(this.mbPrevQ) > 0.9;
      if (!jump) k = Math.min(1, (this.mblurStrength / 60) / Math.max(dt, 1e-3));
    }
    u('mbProjInv').value.copy(cam.projectionMatrixInverse);
    u('mbCamWorld').value.copy(cam.matrixWorld);
    u('mbPrevVP').value.copy(this.mbHave ? this.mbPrev : this.mbCur);
    u('mbScale').value = k;
    this.mbPrev.copy(this.mbCur);
    this.mbPrevPos.copy(_v);
    cam.getWorldQuaternion(this.mbPrevQ);
    this.mbHave = true;
    return k;
  }

  render(dt: number) {
    // nobody fed the sun recently (menu / other scenes): no shafts or haze
    if (performance.now() - this.sunStamp > 400) { this.shafts.u('shaftK').value = 0; this.shafts.u('hazeK').value = 0; }
    else this.shafts.u('projInv').value.copy((this.camera as THREE.PerspectiveCamera).projectionMatrixInverse);
    // modules toggle ao / dof directly: re-check the buffer-swap parity every frame (and skip the pass when idle)
    const mbK = this.updateMotionBlur(dt);
    if (this.shaftsPass) this.shaftsPass.enabled = this.ao.enabled && !this.dofPass.enabled
      && ((this.shaftsOn && (this.shafts.u('shaftK').value > 0.001 || this.shafts.u('hazeK').value > 0.001)) || mbK > 0);
    // impact frame clock (real time: slow-mo must not stretch the flash)
    if (this.impStart >= 0) {
      const t = performance.now() / 1000 - this.impStart;
      if (t > this.impDur) { this.impStart = -1; this.final.u('impT').value = -1; this.final.u('impK').value = 0; }
      else this.final.u('impT').value = t;
    }
    this.final.u('sharp').value = this.scale < 0.99 ? Math.max(this.sharpen, 0.45) : this.sharpen;
    this.syncOutput();
    this.inkPass.enabled = InkSettings.ink;
    INK_ON.value = InkSettings.ink ? 1 : 0;
    updateInkHulls(this.intH, this.intW, this.camera);
    // The composer's depth texture lives on its FIRST buffer only. AO swaps the buffers, so a DOF pass right
    // after it would sample that depth while writing into the very buffer it is attached to (WebGL "feedback
    // loop" every frame of the casino / cutscene DOF shots, undefined results). DOF shots skip AO for the frame
    // (the bokeh hides it anyway); the modules' own ao.enabled choice is restored right after.
    const aoUser = this.ao.enabled;
    if (aoUser && this.dofPass.enabled) this.ao.enabled = false;
    try { this.composer.render(dt); } finally { this.ao.enabled = aoUser; }
  }
}

/**
 * N8AO's transparency-aware mode re-renders the transparent objects into two masks every frame. Its stock
 * implementation walks the whole scene three times per frame to hide / restore every object's `visible` flag and
 * allocates a Map entry per object (thousands → garbage → GC stutter). Same output, cheaper: the transparent
 * objects (and the lights, so shader programs stay identical) are tagged with two spare layers, refreshed by one
 * traversal every 30 frames, and the two mask renders just switch the camera's layer mask.
 */
const L_DW_OFF = 30, L_DW_ON = 29;
function installCheapAoTransparency(ao: any) {
  if (typeof ao.renderTransparency !== 'function') return;
  let frame = 0, built = -1e9, builtFor: THREE.Object3D | null = null;
  let tagged: THREE.Object3D[] = [];
  const rebuild = (scene: THREE.Object3D) => {
    for (const o of tagged) { o.layers.disable(L_DW_OFF); o.layers.disable(L_DW_ON); }
    tagged = [];
    scene.traverse((o: any) => {
      if (o.isLight) { o.layers.enable(L_DW_OFF); o.layers.enable(L_DW_ON); tagged.push(o); return; }
      const m = o.material;
      if (!m) return;
      const mm = Array.isArray(m) ? m[0] : m;
      const off = (mm.transparent && !mm.depthWrite && !o.userData.treatAsOpaque) || !!o.userData.cannotReceiveAO;
      const on = mm.transparent && mm.depthWrite && !o.userData.treatAsOpaque;
      if (off) o.layers.enable(L_DW_OFF);
      if (on) o.layers.enable(L_DW_ON);
      if (off || on) tagged.push(o);
    });
    built = frame; builtFor = scene;
  };
  ao.renderTransparency = function (renderer: THREE.WebGLRenderer) {
    frame++;
    const scene: THREE.Scene = this.scene, camera: THREE.Camera = this.camera;
    if (builtFor !== scene || frame - built >= 30) rebuild(scene);
    const oldBackground = scene.background;
    const oldClear = renderer.getClearColor(_cc), oldAlpha = renderer.getClearAlpha();
    const oldAutoClearDepth = renderer.autoClearDepth;
    const oldMask = camera.layers.mask;
    scene.background = null;
    renderer.autoClearDepth = false;
    renderer.setClearColor(_black, 0);
    this.depthCopyPass.material.uniforms.depthTexture.value = this.depthTexture;
    try {
      camera.layers.set(L_DW_OFF);
      renderer.setRenderTarget(this.transparencyRenderTargetDWFalse);
      renderer.clear(true, true, true);
      this.depthCopyPass.render(renderer);
      renderer.render(scene, camera);
      camera.layers.set(L_DW_ON);
      renderer.setRenderTarget(this.transparencyRenderTargetDWTrue);
      renderer.clear(true, true, true);
      this.depthCopyPass.render(renderer);
      renderer.render(scene, camera);
    } finally {
      camera.layers.mask = oldMask;
      renderer.setClearColor(oldClear, oldAlpha);
      scene.background = oldBackground;
      renderer.autoClearDepth = oldAutoClearDepth;
    }
  };
}
const _cc = new THREE.Color(), _black = new THREE.Color(0, 0, 0);

// the full-screen inverted / halftone impact frame is an anime device: off in the realistic look unless ?impact=1
const params_noImpact = (() => { const q = new URLSearchParams(location.search); return q.has('noimpact') || (LOOK_STYLE !== 'anime' && q.get('impact') !== '1'); })();
const _sz = new THREE.Vector2();
const _v = new THREE.Vector3(), _p = new THREE.Vector3();
