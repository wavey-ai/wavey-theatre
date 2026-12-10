// meet-filters.js — Highly Optimised Real-Time Bitneedle WebGL2 Look Grader + Authentic Cinema Film Grain
//
// Combines two zero-jank real-time visual pipelines:
//  1. BitneedleGpuGrader (1 SINGLE shared offscreen WebGL2 context for the entire room!):
//     - Implements Bitneedle's exact `artwork_treatment.rs` / `video-fx.mjs` pixel math:
//       adaptive luminance gamma ramp, exposure, shadow/highlight smoothstep masks,
//       target-anchored contrast, saturation, warmth vector, luminance-preserving `setLum` tint,
//       darkroom fade, radial vignette, all 15 W3C/Photoshop blend modes, and smooth `strength` mix.
//     - Fuses our organic 24 fps silver-halide emulsion grain texture directly into the SAME single
//       WebGL2 fragment pass (1 draw call total per active tile — ZERO readPixels, ZERO per-frame
//       allocations, ZERO WebGL context limit risk even in 16+ peer rooms!).
//     - Adaptive source luminance is sampled on a tiny 16x9 canvas at most once per 1.2s per tile
//       with exponential smoothing, preventing GPU-CPU readback stalls and exposure pumping.
//     - Uses `requestVideoFrameCallback` for local camera tiles so frames render strictly on new
//       camera frames (zero wasted redraws, zero `video.srcObject` resets).
//  2. CinemaGrainEngine (lightweight 24 fps 2D silver-halide emulsion overlay):
//     - Zero-upload fast path for the 5 pure Classic Cinema Grain stocks (35mm Pure, Vision3 250D,
//       Vision3 500T, 16mm Fine, Ilford HP5).

// ==================== EXACT BITNEEDLE KERNEL CONSTANTS ====================
// Mirrors `ARTWORK_TREATMENT_KERNEL` in bitneedle-native-core/src/artwork_treatment.rs
const KERNEL = {
  sourceLuminanceMin: 0.02,
  sourceLuminanceMax: 0.98,
  targetLuminanceMin: 0.12,
  targetLuminanceMax: 0.88,
  gammaMin: 0.24,
  gammaMax: 4.2,
  mappedLuminanceFloor: 0.02,
  shadowEdge: [0.05, 0.62],
  shadowGain: 0.34,
  highlightEdge: [0.38, 0.95],
  highlightGain: 0.28,
  warmthVector: [0.12, 0.035, -0.13],
  fadeLuminanceScale: 0.42,
  fadeColourMix: 0.76,
  vignetteUvScale: 1.42,
  vignetteEdge: [0.34, 0.78],
  vignetteGain: 0.72,
};

// ==================== PRESET CATALOG ====================
// 5 Pure Classic Cinema Grain Stocks + All 27 Bitneedle Image Editor Studio Looks (`CATALOG`)
export const FILM_PRESETS = {
  off: {
    id: 'off',
    label: 'Off',
    shortDesc: 'Clean digital',
    desc: 'Clean digital camera feed',
    category: 'cinema',
    engine: 'none',
    grainProfile: null,
    defaultIntensity: 0,
    defaultGrain: 0,
    blendMode: 'soft-light',
    videoFilter: 'none',
    swatch: null,
    fx: null,
  },

  // --- Kodak Vision3 35mm Optical Film Grain (3 pure neutral stocks, zero colour shift) ---
  '35mm-cinescope': {
    id: '35mm-cinescope',
    label: 'Vision3 50D',
    shortDesc: 'Fine daylight grain',
    desc: 'Fine 35mm daylight film grain with original colour.',
    category: 'cinema',
    engine: 'grain',
    grainProfile: '50d',
    defaultIntensity: 0.28,
    defaultGrain: 0.28,
    blendMode: 'soft-light',
    videoFilter: 'none',
    swatch: '#d6d3d1',
    fx: null,
  },
  '35mm-tungsten': {
    id: '35mm-tungsten',
    label: 'Vision3 250D',
    shortDesc: 'Natural 35mm grain',
    desc: 'Balanced 35mm film grain with original colour.',
    category: 'cinema',
    engine: 'grain',
    grainProfile: '35mm',
    defaultIntensity: 0.44,
    defaultGrain: 0.44,
    blendMode: 'soft-light',
    videoFilter: 'none',
    swatch: '#a8a29e',
    fx: null,
  },
  '35mm-silver': {
    id: '35mm-silver',
    label: 'Vision3 500T',
    shortDesc: 'Low-light grain',
    desc: 'Coarser low-light 35mm film grain with original colour.',
    category: 'cinema',
    engine: 'grain',
    grainProfile: '500t',
    defaultIntensity: 0.64,
    defaultGrain: 0.64,
    blendMode: 'soft-light',
    videoFilter: 'none',
    swatch: '#e5e7eb',
    fx: null,
  },

  // --- Bitneedle Image Editor Studio Looks (All 27 styled CATALOG looks — exact math!) ---
  'goblin-market': {
    id: 'goblin-market',
    label: 'Goblin Market',
    shortDesc: 'Velvet plum',
    desc: 'Bitneedle Goblin Market — rich dark velvet contrast, vivid color & plum tint',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.30,
    swatch: '#7b2fa0',
    fx: { targetLuminance: 0.40, exposure: -0.02, contrast: 1.40, highlights: 0.12, shadows: -0.14, saturation: 1.68, warmth: 0.16, tint: [0.44, 0.15, 0.54], tintAmount: 0.30, fade: 0.02, vignette: 0.34, grain: 0.30, blendModeCode: 0 },
  },
  'super-8': {
    id: 'super-8',
    label: 'Super 8',
    shortDesc: 'Warm amber',
    desc: 'Bitneedle Super 8 — sunlit amber wash, soft highlights & tactile grain',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '16mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.42,
    swatch: '#ff7a29',
    fx: { targetLuminance: 0.56, exposure: 0.05, contrast: 1.12, highlights: -0.18, shadows: 0.12, saturation: 1.28, warmth: 0.32, tint: [1.0, 0.48, 0.16], tintAmount: 0.16, fade: 0.18, vignette: 0.32, grain: 0.42, blendModeCode: 0 },
  },
  'velvet-room': {
    id: 'velvet-room',
    label: 'Velvet Room',
    shortDesc: 'Noir plum',
    desc: 'Bitneedle Velvet Room — deep lounge vignette & muted indigo-plum shadows',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#6b148a',
    fx: { targetLuminance: 0.39, exposure: 0.0, contrast: 1.18, highlights: -0.16, shadows: -0.1, saturation: 0.92, warmth: 0.04, tint: [0.32, 0.02, 0.42], tintAmount: 0.34, fade: 0.06, vignette: 0.4, grain: 0.0, blendModeCode: 0 },
  },
  'blue-hour': {
    id: 'blue-hour',
    label: 'Blue Hour',
    shortDesc: 'Twilight blue',
    desc: 'Bitneedle Blue Hour — cool cobalt dusk grade with deep cinema vignette',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#1d4ed8',
    fx: { targetLuminance: 0.35, exposure: -0.06, contrast: 1.28, highlights: -0.05, shadows: -0.18, saturation: 0.86, warmth: -0.3, tint: [0.04, 0.2, 0.84], tintAmount: 0.38, fade: 0.0, vignette: 0.42, grain: 0.0, blendModeCode: 0 },
  },
  'bleach-bypass': {
    id: 'bleach-bypass',
    label: 'Bleach Bypass',
    shortDesc: 'Silver cinema',
    desc: 'Bitneedle Bleach Bypass — retained silver SoftLight contrast & muted color',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '500t',
    defaultIntensity: 1.0,
    defaultGrain: 0.34,
    swatch: '#cbd5e1',
    fx: { targetLuminance: 0.46, exposure: -0.03, contrast: 1.48, highlights: -0.1, shadows: -0.2, saturation: 0.42, warmth: -0.08, tint: [1.0, 1.0, 1.0], tintAmount: 0.0, fade: 0.04, vignette: 0.24, grain: 0.34, blendModeCode: 8 },
  },
  'tungsten-800': {
    id: 'tungsten-800',
    label: 'Tungsten 800',
    shortDesc: 'Night 800T',
    desc: 'Bitneedle Tungsten 800 — cool urban night cinema stock with rich grain',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '500t',
    defaultIntensity: 1.0,
    defaultGrain: 0.44,
    swatch: '#2563eb',
    fx: { targetLuminance: 0.4, exposure: -0.05, contrast: 1.26, highlights: -0.06, shadows: -0.18, saturation: 1.12, warmth: -0.26, tint: [0.14, 0.28, 1.0], tintAmount: 0.24, fade: 0.06, vignette: 0.38, grain: 0.44, blendModeCode: 0 },
  },
  'silver-halide': {
    id: 'silver-halide',
    label: 'Silver Halide',
    shortDesc: 'Darkroom B&W',
    desc: 'Bitneedle Silver Halide — cool darkroom monochrome with organic grain',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: 'mono',
    defaultIntensity: 1.0,
    defaultGrain: 0.48,
    swatch: '#dbeafe',
    fx: { targetLuminance: 0.49, exposure: 0.0, contrast: 1.32, highlights: -0.08, shadows: -0.1, saturation: 0.0, warmth: 0.04, tint: [0.86, 0.9, 1.0], tintAmount: 0.07, fade: 0.09, vignette: 0.26, grain: 0.48, blendModeCode: 0 },
  },
  'cross-process': {
    id: 'cross-process',
    label: 'Cross Process',
    shortDesc: 'Teal E-6/C-41',
    desc: 'Bitneedle Cross Process — electric aqua HardLight chemical color shift',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.2,
    swatch: '#10e8c4',
    fx: { targetLuminance: 0.51, exposure: 0.0, contrast: 1.36, highlights: 0.1, shadows: -0.14, saturation: 1.58, warmth: -0.12, tint: [0.06, 0.92, 0.78], tintAmount: 0.28, fade: 0.05, vignette: 0.18, grain: 0.2, blendModeCode: 9 },
  },
  'infrared-bloom': {
    id: 'infrared-bloom',
    label: 'Infrared Bloom',
    shortDesc: 'Aerochrome',
    desc: 'Bitneedle Infrared Bloom — luminous magenta Screen glow',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.22,
    swatch: '#ff1f7a',
    fx: { targetLuminance: 0.55, exposure: 0.08, contrast: 1.3, highlights: 0.18, shadows: -0.12, saturation: 1.82, warmth: 0.18, tint: [1.0, 0.04, 0.46], tintAmount: 0.42, fade: 0.08, vignette: 0.16, grain: 0.22, blendModeCode: 2 },
  },
  klimt: {
    id: 'klimt',
    label: 'Klimt',
    shortDesc: 'Gold leaf',
    desc: 'Bitneedle Klimt — gilded amber Overlay warmth & painterly depth',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.16,
    swatch: '#f59e0b',
    fx: { targetLuminance: 0.52, exposure: 0.0, contrast: 1.45, highlights: 0.08, shadows: -0.1, saturation: 0.72, warmth: 0.38, tint: [1.0, 0.6, 0.04], tintAmount: 0.44, fade: 0.08, vignette: 0.18, grain: 0.16, blendModeCode: 3 },
  },
  afterimage: {
    id: 'afterimage',
    label: 'Afterimage',
    shortDesc: 'Mint echo',
    desc: 'Bitneedle Afterimage — electric mint Difference-blend chromatic inversion',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.18,
    swatch: '#1affc7',
    fx: { targetLuminance: 0.46, exposure: 0.0, contrast: 1.5, highlights: 0.18, shadows: -0.22, saturation: 1.65, warmth: -0.16, tint: [0.1, 1.0, 0.78], tintAmount: 0.26, fade: 0.0, vignette: 0.2, grain: 0.18, blendModeCode: 10 },
  },
  mercury: {
    id: 'mercury',
    label: 'Mercury',
    shortDesc: 'Liquid chrome',
    desc: 'Bitneedle Mercury — cool chrome ColorDodge highlight gleam',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.16,
    swatch: '#93c5fd',
    fx: { targetLuminance: 0.5, exposure: 0.0, contrast: 1.5, highlights: 0.25, shadows: -0.28, saturation: 0.4, warmth: -0.3, tint: [0.58, 0.82, 1.0], tintAmount: 0.25, fade: 0.0, vignette: 0.12, grain: 0.16, blendModeCode: 6 },
  },
  harlequin: {
    id: 'harlequin',
    label: 'Harlequin',
    shortDesc: 'Violet pop',
    desc: 'Bitneedle Harlequin — ultra-saturated violet Difference pop',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.16,
    swatch: '#d946ef',
    fx: { targetLuminance: 0.53, exposure: 0.04, contrast: 1.46, highlights: 0.2, shadows: -0.2, saturation: 2.0, warmth: 0.1, tint: [0.82, 0.02, 1.0], tintAmount: 0.18, fade: 0.0, vignette: 0.24, grain: 0.16, blendModeCode: 10 },
  },
  'red-signal': {
    id: 'red-signal',
    label: 'Red Signal',
    shortDesc: 'Crimson punch',
    desc: 'Bitneedle Red Signal — high-energy crimson Overlay broadcast grade',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.12,
    swatch: '#ef4444',
    fx: { targetLuminance: 0.48, exposure: 0.0, contrast: 1.48, highlights: 0.12, shadows: -0.18, saturation: 2.0, warmth: 0.36, tint: [1.0, 0.0, 0.06], tintAmount: 0.48, fade: 0.0, vignette: 0.22, grain: 0.12, blendModeCode: 3 },
  },
  'ghost-ink': {
    id: 'ghost-ink',
    label: 'Ghost Ink',
    shortDesc: 'Cyan X-ray',
    desc: 'Bitneedle Ghost Ink — spectral cyan Exclusion negative sheen',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '500t',
    defaultIntensity: 1.0,
    defaultGrain: 0.22,
    swatch: '#38bdf8',
    fx: { targetLuminance: 0.58, exposure: 0.05, contrast: 1.46, highlights: 0.16, shadows: -0.18, saturation: 0.25, warmth: -0.18, tint: [0.34, 0.86, 1.0], tintAmount: 0.25, fade: 0.12, vignette: 0.14, grain: 0.22, blendModeCode: 11 },
  },
  crt: {
    id: 'crt',
    label: 'CRT',
    shortDesc: 'Cyan cathode',
    desc: 'Bitneedle CRT — crisp phosphor-cyan HardLight contrast & broadcast grain',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '500t',
    defaultIntensity: 1.0,
    defaultGrain: 0.28,
    swatch: '#06b6d4',
    fx: { targetLuminance: 0.46, exposure: 0.0, contrast: 1.46, highlights: 0.12, shadows: -0.14, saturation: 1.55, warmth: -0.14, tint: [0.04, 0.92, 1.0], tintAmount: 0.18, fade: 0.0, vignette: 0.25, grain: 0.28, blendModeCode: 9 },
  },
  'neon-p': {
    id: 'neon-p',
    label: 'Neon P',
    shortDesc: 'House pink',
    desc: 'Bitneedle Neon P — signature Wavey hot-pink Overlay saturation',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.05,
    swatch: '#ff2582',
    fx: { targetLuminance: 0.5, exposure: 0.0, contrast: 1.34, highlights: 0.1, shadows: -0.1, saturation: 1.7, warmth: -0.08, tint: [1.0, 0.01, 0.56], tintAmount: 0.38, fade: 0.0, vignette: 0.22, grain: 0.05, blendModeCode: 3 },
  },
  signal: {
    id: 'signal',
    label: 'Signal',
    shortDesc: 'Tangerine',
    desc: 'Bitneedle Signal — blazing orange-red HardLight punch',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.06,
    swatch: '#f97316',
    fx: { targetLuminance: 0.54, exposure: 0.03, contrast: 1.38, highlights: 0.12, shadows: -0.14, saturation: 1.75, warmth: 0.25, tint: [1.0, 0.18, 0.01], tintAmount: 0.35, fade: 0.0, vignette: 0.18, grain: 0.06, blendModeCode: 9 },
  },
  'soft-focus': {
    id: 'soft-focus',
    label: 'Soft Focus',
    shortDesc: 'Rose pastel',
    desc: 'Bitneedle Soft Focus — gentle lifted shadows & warm rose pastel fade',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#f9a8d4',
    fx: { targetLuminance: 0.63, exposure: 0.07, contrast: 0.78, highlights: -0.22, shadows: 0.24, saturation: 0.86, warmth: 0.1, tint: [1.0, 0.72, 0.84], tintAmount: 0.1, fade: 0.26, vignette: 0.0, grain: 0.0, blendModeCode: 0 },
  },
  'moon-milk': {
    id: 'moon-milk',
    label: 'Moon Milk',
    shortDesc: 'Luminous pale',
    desc: 'Bitneedle Moon Milk — airy alabaster luminance & misty ice tint',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#e0f2fe',
    fx: { targetLuminance: 0.64, exposure: 0.08, contrast: 0.86, highlights: -0.18, shadows: 0.2, saturation: 0.12, warmth: -0.05, tint: [0.82, 0.91, 1.0], tintAmount: 0.08, fade: 0.14, vignette: 0.0, grain: 0.0, blendModeCode: 0 },
  },
  graphite: {
    id: 'graphite',
    label: 'Graphite',
    shortDesc: 'Matte B&W',
    desc: 'Bitneedle Graphite — architectural monochrome with controlled highlights',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: 'mono',
    defaultIntensity: 1.0,
    defaultGrain: 0.14,
    swatch: '#94a3b8',
    fx: { targetLuminance: 0.48, exposure: 0.0, contrast: 1.22, highlights: -0.08, shadows: 0.03, saturation: 0.0, warmth: -0.03, tint: [1.0, 1.0, 1.0], tintAmount: 0.0, fade: 0.0, vignette: 0.12, grain: 0.14, blendModeCode: 0 },
  },
  acid: {
    id: 'acid',
    label: 'Acid',
    shortDesc: 'Chartreuse',
    desc: 'Bitneedle Acid — electric lime-yellow studio tint',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#d9f90a',
    fx: { targetLuminance: 0.58, exposure: 0.03, contrast: 1.14, highlights: 0.04, shadows: -0.04, saturation: 1.34, warmth: 0.26, tint: [0.82, 1.0, 0.04], tintAmount: 0.34, fade: 0.0, vignette: 0.1, grain: 0.0, blendModeCode: 0 },
  },
  phosphor: {
    id: 'phosphor',
    label: 'Phosphor',
    shortDesc: 'Radar green',
    desc: 'Bitneedle Phosphor — oscilloscope emerald glow',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.06,
    swatch: '#22c55e',
    fx: { targetLuminance: 0.5, exposure: 0.0, contrast: 1.2, highlights: 0.06, shadows: -0.08, saturation: 1.22, warmth: -0.1, tint: [0.08, 1.0, 0.36], tintAmount: 0.42, fade: 0.0, vignette: 0.14, grain: 0.06, blendModeCode: 0 },
  },
  cyanotype: {
    id: 'cyanotype',
    label: 'Cyanotype',
    shortDesc: 'Sun blueprint',
    desc: 'Bitneedle Cyanotype — classic Prussian blue photographic print',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#2563eb',
    fx: { targetLuminance: 0.46, exposure: 0.0, contrast: 1.24, highlights: -0.04, shadows: -0.1, saturation: 0.52, warmth: -0.42, tint: [0.04, 0.38, 1.0], tintAmount: 0.5, fade: 0.05, vignette: 0.16, grain: 0.0, blendModeCode: 0 },
  },
  cardinal: {
    id: 'cardinal',
    label: 'Cardinal',
    shortDesc: 'Deep ruby',
    desc: 'Bitneedle Cardinal — rich velvet crimson studio wash',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#dc2626',
    fx: { targetLuminance: 0.46, exposure: 0.0, contrast: 1.26, highlights: 0.04, shadows: -0.08, saturation: 1.12, warmth: 0.12, tint: [0.92, 0.02, 0.1], tintAmount: 0.38, fade: 0.0, vignette: 0.18, grain: 0.0, blendModeCode: 0 },
  },
  'ultra-v': {
    id: 'ultra-v',
    label: 'Ultra V',
    shortDesc: 'Ultraviolet',
    desc: 'Bitneedle Ultra V — electric violet stage light wash',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.0,
    swatch: '#9333ea',
    fx: { targetLuminance: 0.45, exposure: 0.0, contrast: 1.26, highlights: 0.08, shadows: -0.1, saturation: 1.38, warmth: -0.14, tint: [0.58, 0.04, 1.0], tintAmount: 0.42, fade: 0.0, vignette: 0.22, grain: 0.0, blendModeCode: 0 },
  },
  contact: {
    id: 'contact',
    label: 'Contact',
    shortDesc: 'Crisp sheet',
    desc: 'Bitneedle Contact — subtle darkroom contact-sheet contrast & micro-grain',
    category: 'studio',
    engine: 'webgl2',
    grainProfile: '35mm',
    defaultIntensity: 1.0,
    defaultGrain: 0.04,
    defaultPaper: 0,
    swatch: '#f8fafc',
    fx: { targetLuminance: 0.5, exposure: 0.0, contrast: 1.04, highlights: 0.0, shadows: 0.0, saturation: 1.08, warmth: 0.0, tint: [1.0, 1.0, 1.0], tintAmount: 0.0, fade: 0.0, vignette: 0.0, grain: 0.02, blendModeCode: 0 },
  },
};

export const LENS_PRESETS = {
  none: {
    id: 'none',
    code: 0,
    label: 'Off',
    shortDesc: 'Clean optics',
    desc: 'Original camera optics.',
  },
  'leica-summilux': {
    id: 'leica-summilux',
    code: 1,
    label: 'Summilux-C',
    shortDesc: 'Crisp microcontrast',
    desc: 'Modern telecentric cinema prime with rich midtone separation and clean blacks.',
  },
  'leica-summicron': {
    id: 'leica-summicron',
    code: 2,
    label: 'Summicron-R',
    shortDesc: 'Soft highlight roll-off',
    desc: 'Vintage cinema prime with smooth highlight roll-off, gentle glare, and natural corner falloff.',
  },
  'leica-noctilux': {
    id: 'leica-noctilux',
    code: 3,
    label: 'Noctilux f/0.95',
    shortDesc: 'Wide-open glow',
    desc: 'Fast f/0.95 glass with spherical highlight bloom, deep vignetting, and warm halation.',
  },
};

export const LENS_PRESET_IDS = ['none', 'leica-summilux', 'leica-summicron', 'leica-noctilux'];

export const GRAIN_STOCK_PRESETS = {
  none: {
    id: 'none',
    label: 'Off',
    shortDesc: 'Clean frame',
    desc: 'Original image with no added grain.',
    grainProfile: null,
    defaultGrain: 0,
    pitch: 1.0,
  },
  '50d': {
    id: '50d',
    label: 'Vision3 50D',
    shortDesc: 'Fine daylight',
    desc: 'Fine 35mm daylight grain with original colour.',
    grainProfile: '50d',
    defaultGrain: 0.28,
    pitch: 0.85,
  },
  '250d': {
    id: '250d',
    label: 'Vision3 250D',
    shortDesc: 'Natural 35mm',
    desc: 'Balanced 35mm grain with original colour.',
    grainProfile: '35mm',
    defaultGrain: 0.44,
    pitch: 1.08,
  },
  '500t': {
    id: '500t',
    label: 'Vision3 500T',
    shortDesc: 'Low-light 35mm',
    desc: 'Coarser low-light 35mm grain with original colour.',
    grainProfile: '500t',
    defaultGrain: 0.64,
    pitch: 1.35,
  },
};

export const GRAIN_STOCK_IDS = ['none', '50d', '250d', '500t'];

// Exact Bitneedle App Print FX (`bitneedle-app/core/src/style_mixer.rs` + `print_fx.rs` + `fx.wgsl`)
export const PRINT_PRESETS = {
  none: {
    id: 'none',
    mode: 0,
    label: 'Off',
    shortDesc: 'Clean',
    desc: 'Original image with no print pass.',
    defaultAmount: 0,
    contrast: 1.0,
    shift: 0,
    levels: 0,
    threshold: 0,
    dot: 0,
    inks: [],
    stops: [],
  },
  duotone: {
    id: 'duotone',
    mode: 1,
    label: 'Duotone',
    shortDesc: 'Three-ink print',
    desc: 'Deep plum, rose ink, and cream highlight tonal ramp.',
    defaultAmount: 1.0,
    contrast: 1.3,
    shift: 0,
    levels: 0,
    threshold: 0,
    dot: 0,
    inks: [
      [0.11, 0.04, 0.24],
      [0.95, 0.22, 0.48],
      [0.98, 0.95, 0.86],
    ],
    stops: [0.0, 0.5, 1.0],
  },
  misprint: {
    id: 'misprint',
    mode: 2,
    label: 'Misprint',
    shortDesc: 'Plate shift',
    desc: 'Horizontal red and blue plate misregistration with contrast punch.',
    defaultAmount: 1.0,
    contrast: 1.15,
    shift: 0.014,
    levels: 0,
    threshold: 0,
    dot: 0,
    inks: [],
    stops: [],
  },
  poster: {
    id: 'poster',
    mode: 3,
    label: 'Poster',
    shortDesc: 'Four-level print',
    desc: 'Four-level silkscreen channel posterisation.',
    defaultAmount: 1.0,
    contrast: 1.25,
    shift: 0,
    levels: 4.0,
    threshold: 0,
    dot: 0,
    inks: [],
    stops: [],
  },
  solarize: {
    id: 'solarize',
    mode: 4,
    label: 'Solarize',
    shortDesc: 'Sabattier fold',
    desc: 'Smooth darkroom Sabattier tonal inversion.',
    defaultAmount: 1.0,
    contrast: 1.2,
    shift: 0,
    levels: 0,
    threshold: 0.5,
    dot: 0,
    inks: [],
    stops: [],
  },
  negative: {
    id: 'negative',
    mode: 5,
    label: 'Negative',
    shortDesc: 'Film invert',
    desc: 'High-contrast photographic negative inversion.',
    defaultAmount: 1.0,
    contrast: 1.15,
    shift: 0,
    levels: 0,
    threshold: 0,
    dot: 0,
    inks: [],
    stops: [],
  },
  halftone: {
    id: 'halftone',
    mode: 6,
    label: 'Halftone',
    shortDesc: '45° dot screen',
    desc: 'Anti-aliased 45° circular halftone dot screen in ink and warm stock.',
    defaultAmount: 1.0,
    contrast: 1.1,
    shift: 0,
    levels: 0,
    threshold: 0,
    dot: 0.016,
    inks: [
      [0.06, 0.05, 0.09],
      [0.97, 0.95, 0.9],
    ],
    stops: [0.0, 1.0],
  },
  dither: {
    id: 'dither',
    mode: 7,
    label: 'Dither',
    shortDesc: '8×8 ink screen',
    desc: 'Ordered 8×8 Bayer screen in dark ink and sage stock.',
    defaultAmount: 1.0,
    contrast: 1.25,
    shift: 0,
    levels: 0,
    threshold: 0,
    dot: 0,
    inks: [
      [0.04, 0.07, 0.05],
      [0.73, 0.82, 0.62],
    ],
    stops: [0.0, 1.0],
  },
  xerox: {
    id: 'xerox',
    mode: 8,
    label: 'Xerox',
    shortDesc: 'Photocopy toner',
    desc: 'Hard-threshold photocopy contrast with subtle toner speckle.',
    defaultAmount: 1.0,
    contrast: 1.9,
    shift: 0,
    levels: 0,
    threshold: 0.52,
    dot: 0,
    inks: [
      [0.08, 0.08, 0.09],
      [0.97, 0.97, 0.95],
    ],
    stops: [0.0, 1.0],
  },
  paper: {
    id: 'paper',
    mode: 9,
    label: 'Paper',
    shortDesc: 'Warm matte sheet',
    desc: 'Warm uncoated paper tooth, slow sheet drift, and soft matte lift.',
    defaultAmount: 0.72,
    contrast: 1.0,
    shift: 0,
    levels: 0,
    threshold: 0,
    dot: 0,
    inks: [],
    stops: [],
  },
};

export const PRINT_PRESET_IDS = [
  'none',
  'duotone',
  'misprint',
  'poster',
  'solarize',
  'negative',
  'halftone',
  'dither',
  'xerox',
  'paper',
];

export const CINEMA_PRESET_IDS = ['off', '35mm-cinescope', '35mm-tungsten', '35mm-silver'];
export const STUDIO_PRESET_IDS = Object.keys(FILM_PRESETS).filter((k) => FILM_PRESETS[k].category === 'studio');
export const PAPER_PRESET_IDS = [];

export function isGpuLook(presetId) {
  return FILM_PRESETS[presetId]?.engine === 'webgl2';
}

export function normalizeFilterSpec(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      preset: 'off',
      lens: 'none',
      grainStock: 'none',
      print: 'none',
      intensity: 0.45,
      grain: 0,
      paper: 0,
      printAmount: 1,
    };
  }
  const presetKey = typeof raw.preset === 'string' && FILM_PRESETS[raw.preset] ? raw.preset : 'off';
  const preset = FILM_PRESETS[presetKey];
  const lensKey = typeof raw.lens === 'string' && LENS_PRESETS[raw.lens] ? raw.lens : 'none';
  let grainStockKey =
    typeof raw.grainStock === 'string' && GRAIN_STOCK_PRESETS[raw.grainStock] ? raw.grainStock : 'none';
  if (grainStockKey === 'none') {
    if (presetKey === '35mm-cinescope') grainStockKey = '50d';
    else if (presetKey === '35mm-tungsten') grainStockKey = '250d';
    else if (presetKey === '35mm-silver') grainStockKey = '500t';
  }
  const printKey = typeof raw.print === 'string' && PRINT_PRESETS[raw.print] ? raw.print : 'none';
  const printDef = PRINT_PRESETS[printKey];
  const defInt = preset.defaultIntensity ?? 0.45;
  const intensity =
    typeof raw.intensity === 'number' && Number.isFinite(raw.intensity)
      ? Math.max(0.05, Math.min(1, Math.round(raw.intensity * 100) / 100))
      : defInt;
  const defGrain =
    grainStockKey !== 'none' ? GRAIN_STOCK_PRESETS[grainStockKey].defaultGrain : (preset.defaultGrain ?? 0);
  const grain =
    typeof raw.grain === 'number' && Number.isFinite(raw.grain)
      ? Math.max(0, Math.min(1, Math.round(raw.grain * 100) / 100))
      : preset.engine === 'grain'
        ? intensity
        : defGrain;
  const defPaper = preset.defaultPaper ?? 0;
  const paper =
    typeof raw.paper === 'number' && Number.isFinite(raw.paper)
      ? Math.max(0, Math.min(1, Math.round(raw.paper * 100) / 100))
      : defPaper;
  const defPrintAmount = printKey !== 'none' ? (printDef.defaultAmount ?? 1) : 1;
  const printAmount =
    typeof raw.printAmount === 'number' && Number.isFinite(raw.printAmount)
      ? Math.max(0, Math.min(1, Math.round(raw.printAmount * 100) / 100))
      : defPrintAmount;
  return {
    preset: presetKey,
    lens: lensKey,
    grainStock: grainStockKey,
    print: printKey,
    intensity,
    grain,
    paper,
    printAmount,
  };
}

// ==================== ORGANIC GAUSSIAN SILVER-HALIDE GRAIN SYNTHESIS ====================
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

// Separable 3-tap binomial blur with toroidal wrap so grain tiles seamlessly
function blurToroidal(src, w, h, weightCenter) {
  const side = (1 - weightCenter) * 0.5;
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const xm = x === 0 ? w - 1 : x - 1;
      const xp = x === w - 1 ? 0 : x + 1;
      tmp[row + x] = src[row + xm] * side + src[row + x] * weightCenter + src[row + xp] * side;
    }
  }
  for (let y = 0; y < h; y++) {
    const ym = (y === 0 ? h - 1 : y - 1) * w;
    const y0 = y * w;
    const yp = (y === h - 1 ? 0 : y + 1) * w;
    for (let x = 0; x < w; x++) {
      dst[y0 + x] = tmp[ym + x] * side + tmp[y0 + x] * weightCenter + tmp[yp + x] * side;
    }
  }
  return dst;
}

const PROFILE_PARAMS = {
  '50d': { size: 256, sigma: 11, blurCenter: 0.68, blurPasses: 1, chromaMix: 0.0, scale: 0.68 },
  '35mm': { size: 256, sigma: 14, blurCenter: 0.64, blurPasses: 1, chromaMix: 0.0, scale: 0.78 },
  '500t': { size: 256, sigma: 17, blurCenter: 0.56, blurPasses: 1, chromaMix: 0.0, scale: 0.88 },
  '16mm': { size: 256, sigma: 19, blurCenter: 0.52, blurPasses: 1, chromaMix: 0.0, scale: 0.96 },
  mono: { size: 256, sigma: 16, blurCenter: 0.60, blurPasses: 1, chromaMix: 0.0, scale: 0.82 },
};

const plateCache = new Map();

function getGrainPlates(profile) {
  if (plateCache.has(profile)) return plateCache.get(profile);
  const cfg = PROFILE_PARAMS[profile] || PROFILE_PARAMS['35mm'];
  const count = 8;
  const plates = [];
  const { size, sigma, blurCenter, blurPasses, chromaMix } = cfg;

  for (let p = 0; p < count; p++) {
    const rng = makeRng(0x9e3779b9 ^ (p * 0x85ebca6b) ^ profile.charCodeAt(0));
    let luma = new Float32Array(size * size);
    for (let i = 0; i < luma.length; i++) luma[i] = gaussian(rng) * sigma;
    for (let pass = 0; pass < blurPasses; pass++) luma = blurToroidal(luma, size, size, blurCenter);

    let cr = null;
    let cb = null;
    if (chromaMix > 0) {
      cr = new Float32Array(size * size);
      cb = new Float32Array(size * size);
      for (let i = 0; i < luma.length; i++) {
        cr[i] = gaussian(rng) * sigma * chromaMix;
        cb[i] = gaussian(rng) * sigma * chromaMix;
      }
      cr = blurToroidal(cr, size, size, 0.42);
      cb = blurToroidal(cb, size, size, 0.42);
    }

    const plate = document.createElement('canvas');
    plate.width = size;
    plate.height = size;
    const ctx = plate.getContext('2d');
    const img = ctx.createImageData(size, size);
    const data = img.data;
    for (let i = 0; i < size * size; i++) {
      const base = 128 + luma[i];
      const r = cr ? base + cr[i] : base;
      const g = cr && cb ? base - 0.35 * cr[i] - 0.35 * cb[i] : base;
      const b = cb ? base + cb[i] : base;
      const o = i * 4;
      data[o] = r < 0 ? 0 : r > 255 ? 255 : r | 0;
      data[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0;
      data[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0;
      data[o + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    plates.push(plate);
  }

  plateCache.set(profile, plates);
  return plates;
}

// Builds a single 256x256 seamless toroidal organic grain RGBA texture uploaded ONCE to WebGL2:
// RGB = fine organic silver-halide emulsion + subtle dye-cloud chroma; A = pure monochrome silver.
// Normalized to a calibrated RMS of 46/255 (~0.18) after toroidal clumping so every Vision3 stock
// reads clearly and consistently without clipping or losing contrast.
function buildGpuGrainTextureData(size = 256) {
  const rng = makeRng(0x517cc1b7);
  let luma = new Float32Array(size * size);
  let cr = new Float32Array(size * size);
  let cb = new Float32Array(size * size);
  for (let i = 0; i < luma.length; i++) {
    luma[i] = gaussian(rng);
    cr[i] = gaussian(rng);
    cb[i] = gaussian(rng);
  }
  luma = blurToroidal(luma, size, size, 0.72);
  cr = blurToroidal(cr, size, size, 0.48);
  cb = blurToroidal(cb, size, size, 0.48);

  let sumLumaSq = 0;
  let sumChromaSq = 0;
  for (let i = 0; i < luma.length; i++) {
    sumLumaSq += luma[i] * luma[i];
    sumChromaSq += cr[i] * cr[i];
  }
  const lumaScale = 46.0 / (Math.sqrt(sumLumaSq / luma.length) || 1);
  const chromaScale = 8.5 / (Math.sqrt(sumChromaSq / cr.length) || 1);

  const out = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const lv = luma[i] * lumaScale;
    const cvr = cr[i] * chromaScale;
    const cvb = cb[i] * chromaScale;
    const base = 128 + lv;
    const r = base + cvr;
    const g = base - 0.35 * cvr - 0.35 * cvb;
    const b = base + cvb;
    const o = i * 4;
    out[o] = r < 0 ? 0 : r > 255 ? 255 : r | 0;
    out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0;
    out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0;
    out[o + 3] = base < 0 ? 0 : base > 255 ? 255 : base | 0;
  }
  return { size, data: out };
}

// Builds a seamless 256x256 Bitneedle App Paper tile matching `bitneedle-app/core/src/print_fx.rs`:
// Per-pixel tooth (`pixel_noise`) + smooth 16px Hermite sheet colour drift (`drift_noise`), warm (1.0, 0.96, 0.90).
let cachedPaperTile = null;
function bnPixelNoiseJs(x, y, seed) {
  let h = (Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 2246822519 | 0)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}
function bnDriftNoiseJs(x, y, seed, gridMod) {
  const s = (seed ^ 0x9e37) | 0;
  const gx = (x >> 4) % gridMod;
  const gy = (y >> 4) % gridMod;
  const gx1 = (gx + 1) % gridMod;
  const gy1 = (gy + 1) % gridMod;
  const tx = (x & 15) / 16;
  const ty = (y & 15) / 16;
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const n00 = bnPixelNoiseJs(gx, gy, s);
  const n10 = bnPixelNoiseJs(gx1, gy, s);
  const n01 = bnPixelNoiseJs(gx, gy1, s);
  const n11 = bnPixelNoiseJs(gx1, gy1, s);
  const top = n00 + (n10 - n00) * sx;
  const bot = n01 + (n11 - n01) * sx;
  return top + (bot - top) * sy;
}
function buildGpuPaperTextureData(size = 256) {
  const seed = 1;
  const gridMod = Math.max(1, size >> 4);
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const tooth = (bnPixelNoiseJs(x, y, seed) - 0.5) * 42.0;
      const drift = (bnDriftNoiseJs(x, y, seed, gridMod) - 0.5) * (0.60 * 30.0);
      const lift = 0.07 * 90.0;
      const r = 128 + tooth + drift + lift;
      const g = 128 + tooth * 0.96 + drift * 0.96 + lift;
      const b = 128 + tooth * 0.90 + drift * 0.90 + lift;
      const o = (y * size + x) * 4;
      out[o] = r < 0 ? 0 : r > 255 ? 255 : r | 0;
      out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : g | 0;
      out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : b | 0;
      out[o + 3] = 255;
    }
  }
  return { size, data: out };
}

function getPaperTileCanvas() {
  if (cachedPaperTile) return cachedPaperTile;
  const { size, data } = buildGpuPaperTextureData(256);
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  img.data.set(data);
  ctx.putImageData(img, 0, 0);
  cachedPaperTile = c;
  return c;
}

// ==================== SINGLE-CONTEXT SHARED WEBGL2 GRADER ====================
const VERTEX_SRC = `#version 300 es
in vec2 corner;
out vec2 screen;
void main() {
  screen = corner * 0.5 + 0.5;
  gl_Position = vec4(corner, 0.0, 1.0);
}`;

// Exact Bitneedle `applyPixel` + `treatFrame` + fused 24 fps organic silver-halide grain pass
const FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform sampler2D picture;
uniform sampler2D grainTex;
uniform sampler2D paperTex;
uniform float p[31];
uniform float gammaVal;
uniform float scaleVal;
uniform vec4 grainXform; // xy = scale, zw = offset
uniform vec2 grainFlip;  // x = flipX (+1/-1), y = flipY (+1/-1)
uniform float grainMono; // 1.0 = pure monochrome silver, 0.0 = subtle color dye-cloud
uniform vec2 paperScale; // tiling repeat for archival paper fibers
uniform float paperAmt;  // 0.0..1.0 paper fiber tooth & matte ink-on-stock blend
uniform int uLensProfile; // 0=Off, 1=Summilux-C, 2=Summicron-R, 3=Noctilux f/0.95
uniform vec2 uTexelSize;  // 1.0 / renderResolution for optical kernels
uniform int uPrintMode;   // 0=Off, 1=Duotone, 2=Misprint, 3=Poster, 4=Solarize, 5=Negative, 6=Halftone, 7=Dither, 8=Xerox, 9=Paper
uniform vec4 uPrintA;     // x=amount, y=contrast, z=shift, w=posterStep
uniform vec4 uPrintB;     // x=threshold, y=dot, z=outW, w=outH
uniform vec3 uPrintInk0;
uniform vec3 uPrintInk1;
uniform vec3 uPrintInk2;
uniform int uPrintInkCount;
in vec2 screen;
out vec4 colour;

const int A_STRENGTH = 0;
const int A_TARGET = 1;
const int A_SHADOWS = 2;
const int A_HIGHLIGHTS = 3;
const int A_CONTRAST = 4;
const int A_SATURATION = 5;
const int A_WARMTH = 6;
const int A_TINT = 7;
const int A_TINT_AMOUNT = 10;
const int A_FADE = 11;
const int A_VIGNETTE = 12;
const int A_GRAIN = 13;
const int A_BLEND = 14;
const int A_SHADOW_EDGE = 15;
const int A_SHADOW_GAIN = 17;
const int A_HIGHLIGHT_EDGE = 18;
const int A_HIGHLIGHT_GAIN = 20;
const int A_WARMTH_VECTOR = 21;
const int A_FADE_SCALE = 24;
const int A_FADE_MIX = 25;
const int A_VIGNETTE_UV = 26;
const int A_VIGNETTE_EDGE = 27;
const int A_VIGNETTE_GAIN = 29;

float lum(vec3 c) { return c.r * 0.3 + c.g * 0.59 + c.b * 0.11; }
float sat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
float ease(float a, float b, float x) {
  float t = clamp((x - a) / (b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
vec3 clipColour(vec3 c) {
  float l = lum(c);
  float lo = min(c.r, min(c.g, c.b));
  float hi = max(c.r, max(c.g, c.b));
  if (lo < 0.0 && abs(l - lo) > 1e-7) c = vec3(l) + (c - vec3(l)) * l / (l - lo);
  if (hi > 1.0 && abs(hi - l) > 1e-7) c = vec3(l) + (c - vec3(l)) * (1.0 - l) / (hi - l);
  return clamp(c, 0.0, 1.0);
}
vec3 setLum(vec3 c, float l) { return clipColour(c + vec3(l - lum(c))); }
vec3 setSat(vec3 c, float s) {
  float lo = min(c.r, min(c.g, c.b));
  float range = max(c.r, max(c.g, c.b)) - lo;
  if (range <= 0.00001) return vec3(0.0);
  return (c - vec3(lo)) * s / range;
}
float blendChannel(float b, float s, int mode) {
  if (mode == 1) return b * s;
  if (mode == 2) return b + s - b * s;
  if (mode == 3) return b >= 0.5 ? 1.0 - 2.0 * (1.0 - b) * (1.0 - s) : 2.0 * b * s;
  if (mode == 4) return min(b, s);
  if (mode == 5) return max(b, s);
  if (mode == 6) return s >= 1.0 ? 1.0 : min(b / max(1.0 - s, 0.00001), 1.0);
  if (mode == 7) return s <= 0.0 ? 0.0 : 1.0 - min((1.0 - b) / s, 1.0);
  if (mode == 8) {
    if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b);
    float curve = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
    return b + (2.0 * s - 1.0) * (curve - b);
  }
  if (mode == 9) return s >= 0.5 ? 1.0 - 2.0 * (1.0 - b) * (1.0 - s) : 2.0 * b * s;
  if (mode == 10) return abs(b - s);
  if (mode == 11) return b + s - 2.0 * b * s;
  return s;
}
vec3 blend(vec3 b, vec3 s, int mode) {
  if (mode == 12) return setLum(setSat(s, sat(b)), lum(b));
  if (mode == 13) return setLum(setSat(b, sat(s)), lum(b));
  if (mode == 14) return setLum(s, lum(b));
  if (mode == 15) return setLum(b, lum(s));
  return vec3(blendChannel(b.r, s.r, mode), blendChannel(b.g, s.g, mode), blendChannel(b.b, s.b, mode));
}

// Optical Leica prime glass pass (applied before film grade & grain, matching real camera physics).
vec3 applyLensOptics(vec3 c, vec2 at, vec2 uv) {
  if (uLensProfile <= 0) return c;
  vec2 delta = uv - vec2(0.5);
  float r2 = dot(delta, delta) * 4.0; // 0 at center, ~1 at edge, ~2 at extreme corner
  vec2 radialDir = length(delta) > 1e-4 ? normalize(delta) : vec2(0.0);

  if (uLensProfile == 1) {
    // Leica Summilux-C: modern telecentric cinema prime.
    // Crisp midtone microcontrast (3D pop) with zero digital haloing, deep clean blacks, minimal falloff.
    vec2 t = uTexelSize * 1.25;
    vec3 nAvg = (
      texture(picture, clamp(at + vec2(t.x, 0.0), 0.0, 1.0)).rgb +
      texture(picture, clamp(at - vec2(t.x, 0.0), 0.0, 1.0)).rgb +
      texture(picture, clamp(at + vec2(0.0, t.y), 0.0, 1.0)).rgb +
      texture(picture, clamp(at - vec2(0.0, t.y), 0.0, 1.0)).rgb
    ) * 0.25;
    float l = lum(c);
    float midMask = clamp(4.0 * l * (1.0 - l), 0.0, 1.0);
    vec3 detail = clamp(c - nAvg, vec3(-0.14), vec3(0.14));
    vec3 outC = c + detail * (0.28 * midMask);
    // Clean, deep shadow toe without crushing detail
    vec3 anchored = smoothstep(vec3(0.016), vec3(1.0), outC);
    outC = mix(outC, anchored, 0.30);
    // Telecentric design: virtually flat illumination to edges
    float vig = 1.0 - clamp(r2 * 0.035, 0.0, 0.08);
    return clamp(outC * vig, 0.0, 1.0);
  }

  if (uLensProfile == 2) {
    // Leica Summicron-R: vintage analog prime.
    // Smooth highlight shoulder roll-off, gentle vintage glare bloom, subtle edge dispersion, classic cos^4 falloff.
    vec2 caShift = radialDir * uTexelSize * (0.75 * r2);
    vec3 caCol = vec3(
      texture(picture, clamp(at + caShift, 0.0, 1.0)).r,
      c.g,
      texture(picture, clamp(at - caShift, 0.0, 1.0)).b
    );
    vec3 outC = mix(c, caCol, clamp(r2 * 0.32, 0.0, 0.42));

    // Gentle highlight veiling glare from vintage lens coatings
    vec2 d = uTexelSize * 2.8;
    vec3 s1 = texture(picture, clamp(at + vec2(d.x, d.y), 0.0, 1.0)).rgb;
    vec3 s2 = texture(picture, clamp(at + vec2(-d.x, d.y), 0.0, 1.0)).rgb;
    vec3 s3 = texture(picture, clamp(at + vec2(d.x, -d.y), 0.0, 1.0)).rgb;
    vec3 s4 = texture(picture, clamp(at + vec2(-d.x, -d.y), 0.0, 1.0)).rgb;
    vec3 hiAvg = (
      max(s1 - 0.62, 0.0) + max(s2 - 0.62, 0.0) +
      max(s3 - 0.62, 0.0) + max(s4 - 0.62, 0.0)
    ) * 0.25;
    outC += hiAvg * vec3(1.03, 0.99, 0.94) * 0.22;

    // Organic highlight shoulder compression above 0.72
    vec3 shoulder = outC / (vec3(1.0) + max(outC - vec3(0.72), vec3(0.0)) * 0.42);
    outC = mix(outC, shoulder, smoothstep(0.68, 0.98, lum(outC)));

    // Classic mechanical cos^4 corner falloff
    float vig = pow(clamp(1.0 - r2 * 0.26, 0.0, 1.0), 1.45);
    return clamp(outC * vig, 0.0, 1.0);
  }

  // uLensProfile == 3: Leica Noctilux f/0.95 (wide-open fast glass).
  // Pronounced spherical aberration highlight bloom, warm optical halation, edge dispersion, deep f/0.95 barrel vignette.
  vec2 caShift = radialDir * uTexelSize * (1.15 * r2);
  vec3 caCol = vec3(
    texture(picture, clamp(at + caShift, 0.0, 1.0)).r,
    c.g,
    texture(picture, clamp(at - caShift, 0.0, 1.0)).b
  );
  vec3 outC = mix(c, caCol, clamp(r2 * 0.38, 0.0, 0.50));

  vec2 t1 = uTexelSize * 2.2;
  vec2 t2 = uTexelSize * 5.0;
  vec3 r1a = texture(picture, clamp(at + vec2(t1.x, 0.0), 0.0, 1.0)).rgb;
  vec3 r1b = texture(picture, clamp(at - vec2(t1.x, 0.0), 0.0, 1.0)).rgb;
  vec3 r1c = texture(picture, clamp(at + vec2(0.0, t1.y), 0.0, 1.0)).rgb;
  vec3 r1d = texture(picture, clamp(at - vec2(0.0, t1.y), 0.0, 1.0)).rgb;

  vec3 r2a = texture(picture, clamp(at + vec2(t2.x, t2.y), 0.0, 1.0)).rgb;
  vec3 r2b = texture(picture, clamp(at + vec2(-t2.x, t2.y), 0.0, 1.0)).rgb;
  vec3 r2c = texture(picture, clamp(at + vec2(t2.x, -t2.y), 0.0, 1.0)).rgb;
  vec3 r2d = texture(picture, clamp(at + vec2(-t2.x, -t2.y), 0.0, 1.0)).rgb;

  vec3 innerAvg = (r1a + r1b + r1c + r1d) * 0.25;
  // Subtle wide-open spherical dreaminess on bright detail
  outC = mix(outC, innerAvg, 0.14 * smoothstep(0.45, 0.90, lum(outC)));

  vec3 bloomNear = (
    max(r1a - 0.56, 0.0) + max(r1b - 0.56, 0.0) +
    max(r1c - 0.56, 0.0) + max(r1d - 0.56, 0.0)
  ) * 0.25;
  vec3 bloomFar = (
    max(r2a - 0.58, 0.0) + max(r2b - 0.58, 0.0) +
    max(r2c - 0.58, 0.0) + max(r2d - 0.58, 0.0)
  ) * 0.25;
  outC += (bloomNear * 0.26 + bloomFar * 0.22);

  // Warm optical halation around intense specular highlights (> 0.80)
  float specHalo = (
    max(lum(r2a) - 0.80, 0.0) + max(lum(r2b) - 0.80, 0.0) +
    max(lum(r2c) - 0.80, 0.0) + max(lum(r2d) - 0.80, 0.0)
  ) * 0.25;
  outC += vec3(1.0, 0.34, 0.14) * specHalo * 0.45;

  // Signature wide-open f/0.95 physical barrel vignetting drawing focus inward
  float vig = pow(clamp(1.0 - r2 * 0.44, 0.0, 1.0), 1.65);
  return clamp(outC * vig, 0.0, 1.0);
}

// Kodak Vision3 35mm optical silver-halide grain:
// Pure luminance-weighted structure (heaviest in shadows & midtones, clean in highlights, zero colour shift).
vec3 applyEmulsionGrain(vec3 c, vec2 uv, float amount) {
  vec2 guv = uv * grainFlip * grainXform.xy + grainXform.zw;
  vec4 gs = texture(grainTex, guv);
  vec3 grainRgb = mix(gs.rgb, vec3(gs.a), grainMono);
  vec3 delta = (grainRgb - vec3(0.5)) * 2.0;
  float l = lum(c);
  float shadowToe = smoothstep(0.015, 0.14, l);
  float highlightRoll = 1.0 - smoothstep(0.70, 0.99, l);
  float density = 0.22 + 0.78 * (shadowToe * highlightRoll);
  float gain = clamp(amount, 0.0, 1.0) * 0.26 * density;
  return clamp(c + delta * gain, 0.0, 1.0);
}

// Exact Bitneedle App resolve_paper_fx + paper_pass (bitneedle-app/core/src/print_fx.rs):
// Per-pixel tooth + smooth 16px Hermite sheet colour drift (warm 1.0 / 0.96 / 0.90) + gentle matte lift.
float bnPixelNoise(vec2 p) {
  vec2 ip = floor(p);
  float h = fract(sin(dot(ip, vec2(127.1, 311.7))) * 43758.5453123);
  return h;
}
float bnDriftNoise(vec2 p) {
  vec2 g = floor(p / 16.0);
  vec2 t = fract(p / 16.0);
  vec2 s = t * t * (3.0 - 2.0 * t);
  float n00 = bnPixelNoise(g + vec2(17.0, 31.0));
  float n10 = bnPixelNoise(g + vec2(18.0, 31.0));
  float n01 = bnPixelNoise(g + vec2(17.0, 32.0));
  float n11 = bnPixelNoise(g + vec2(18.0, 32.0));
  return mix(mix(n00, n10, s.x), mix(n01, n11, s.x), s.y);
}
vec3 applyPaperTexture(vec3 c, vec2 uv, float amount) {
  float eased = smoothstep(0.0, 1.0, clamp(amount, 0.0, 1.0));
  vec2 px = uv * paperScale * 256.0;
  float tooth = (bnPixelNoise(px) - 0.5) * (eased * (42.0 / 255.0));
  float drift = (bnDriftNoise(px) - 0.5) * (eased * 0.60 * (30.0 / 255.0));
  float lift = eased * 0.07 * (90.0 / 255.0);
  vec3 warm = vec3(1.0, 0.96, 0.90);
  return clamp(c + (tooth + drift) * warm + vec3(lift), 0.0, 1.0);
}

// Exact Bitneedle App Print FX (bitneedle-app/core/src/print_fx.rs + web/js/gpu/fx.wgsl)
float bnSrgbToLinear(float v) {
  return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4);
}
float bnRec709Lum(vec3 c) {
  return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}
float bnLinearLum(vec3 c) {
  return 0.2126 * bnSrgbToLinear(c.r) + 0.7152 * bnSrgbToLinear(c.g) + 0.0722 * bnSrgbToLinear(c.b);
}
float bnSpread(float v, float contrast) {
  return clamp((v - 0.5) * contrast + 0.5, 0.0, 1.0);
}
vec3 bnSpread3(vec3 c, float contrast) {
  return clamp((c - vec3(0.5)) * contrast + vec3(0.5), 0.0, 1.0);
}
float bnSabattier(float v, float center) {
  float blendT = ease(center - 0.12, center + 0.12, v);
  return v + (1.0 - 2.0 * v) * blendT;
}
vec3 bnDuotoneRamp(float l) {
  if (uPrintInkCount >= 3) {
    return l < 0.5 ? mix(uPrintInk0, uPrintInk1, l * 2.0) : mix(uPrintInk1, uPrintInk2, (l - 0.5) * 2.0);
  }
  return mix(uPrintInk0, uPrintInk1, l);
}
float bnHalftoneCoverage(vec2 px, float cell, float lumVal) {
  const float s45 = 0.7071067811865476;
  float invCell = 1.0 / cell;
  float stepV = s45 * invCell;
  float u = (px.x + px.y) * stepV;
  float v = (px.y - px.x) * stepV;
  float dist = length(vec2(fract(u) - 0.5, fract(v) - 0.5));
  float aa = 0.75 * invCell;
  float maxRadius = s45 + 2.0 * aa;
  float dotRadius = sqrt(clamp(1.0 - lumVal, 0.0, 1.0)) * maxRadius - aa;
  float t = clamp((dotRadius + aa - dist) / (2.0 * aa), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
float bnBayer8(int x, int y) {
  int m = x ^ y;
  int v = (((m & 1) << 5) | ((x & 1) << 4)
         | (((m >> 1) & 1) << 3) | (((x >> 1) & 1) << 2)
         | (((m >> 2) & 1) << 1) | ((x >> 2) & 1));
  return (float(v) + 0.5) / 64.0;
}

vec3 applyPixel(vec3 c, vec2 uv) {
  float goal = p[A_TARGET];
  float luminance = lum(c);
  float shadowMask = 1.0 - ease(p[A_SHADOW_EDGE], p[A_SHADOW_EDGE + 1], luminance);
  float highlightMask = ease(p[A_HIGHLIGHT_EDGE], p[A_HIGHLIGHT_EDGE + 1], luminance);
  c += vec3(p[A_SHADOWS] * shadowMask * p[A_SHADOW_GAIN]);
  c += vec3(p[A_HIGHLIGHTS] * highlightMask * p[A_HIGHLIGHT_GAIN]);
  c = (c - vec3(goal)) * p[A_CONTRAST] + vec3(goal);
  luminance = lum(c);
  vec3 warmth = vec3(p[A_WARMTH_VECTOR], p[A_WARMTH_VECTOR + 1], p[A_WARMTH_VECTOR + 2]);
  c = mix(vec3(luminance), c, p[A_SATURATION]) + warmth * p[A_WARMTH];
  float tintAmount = p[A_TINT_AMOUNT];
  float fade = p[A_FADE];
  if (tintAmount > 0.0 || fade > 0.0) {
    vec3 tint = setLum(vec3(p[A_TINT], p[A_TINT + 1], p[A_TINT + 2]), lum(c));
    c = mix(c, tint, tintAmount);
    vec3 faded = mix(vec3(goal * p[A_FADE_SCALE]), c, p[A_FADE_MIX]);
    c = mix(c, faded, fade);
  }
  float vignette = 1.0;
  if (p[A_VIGNETTE] > 0.0) {
    vec2 d = (uv - vec2(0.5)) * p[A_VIGNETTE_UV];
    vignette = 1.0 - ease(p[A_VIGNETTE_EDGE], p[A_VIGNETTE_EDGE + 1], length(d)) * p[A_VIGNETTE] * p[A_VIGNETTE_GAIN];
  }
  c = clamp(c * vignette, 0.0, 1.0);
  int mode = int(p[A_BLEND] + 0.5);
  if (mode != 0) {
    c = clamp(blend(vec3(goal), c, mode), 0.0, 1.0);
  }
  return c;
}

vec3 gradeFrame(vec2 at, vec2 uv) {
  vec3 source = texture(picture, at).rgb;
  if (uLensProfile > 0) {
    source = applyLensOptics(source, at, uv);
  }
  float strength = p[A_STRENGTH];
  vec3 outCol = source;
  if (strength > 0.0) {
    vec3 ramped = pow(max(source, vec3(0.0001)), vec3(gammaVal)) * scaleVal;
    vec3 treated = applyPixel(ramped, uv);
    outCol = clamp(mix(source, treated, strength), 0.0, 1.0);
  }
  return outCol;
}

vec3 applyPrintFx(vec3 c, vec2 at, vec2 uv) {
  float amount = uPrintA.x;
  if (uPrintMode <= 0 || amount <= 0.001) return c;
  float contrast = uPrintA.y;
  vec2 px = uv * vec2(uPrintB.z, uPrintB.w);
  float minDim = min(uPrintB.z, uPrintB.w);
  vec3 goal = c;

  if (uPrintMode == 1) {
    // Duotone: Rec.709 contrasted luminance across multi-stop ink ramp
    float l = clamp((bnRec709Lum(c) - 0.5) * contrast + 0.5, 0.0, 1.0);
    goal = bnDuotoneRamp(l);
  } else if (uPrintMode == 2) {
    // Misprint: horizontal RGB plate misregistration + contrast spread
    float shiftUv = max(uPrintA.z, 1.0 / max(uPrintB.z, 1.0));
    vec2 atL = vec2(clamp(at.x - shiftUv, 0.0, 1.0), at.y);
    vec2 atR = vec2(clamp(at.x + shiftUv, 0.0, 1.0), at.y);
    float rCh = gradeFrame(atL, vec2(clamp(uv.x - shiftUv, 0.0, 1.0), uv.y)).r;
    float bCh = gradeFrame(atR, vec2(clamp(uv.x + shiftUv, 0.0, 1.0), uv.y)).b;
    goal = vec3(bnSpread(rCh, contrast), bnSpread(c.g, contrast), bnSpread(bCh, contrast));
  } else if (uPrintMode == 3) {
    // Poster: quantized channel steps
    float stepV = max(uPrintA.w, 0.01);
    vec3 sp = bnSpread3(c, contrast);
    goal = clamp(floor(sp / stepV + 0.5) * stepV, 0.0, 1.0);
  } else if (uPrintMode == 4) {
    // Solarize: smooth per-channel Sabattier curve
    float center = clamp(uPrintB.x, 0.05, 0.95);
    vec3 sp = bnSpread3(c, contrast);
    goal = vec3(bnSabattier(sp.r, center), bnSabattier(sp.g, center), bnSabattier(sp.b, center));
  } else if (uPrintMode == 5) {
    // Negative: high-contrast channel invert
    goal = vec3(1.0) - bnSpread3(c, contrast);
  } else if (uPrintMode == 6) {
    // Halftone: anti-aliased 45-degree circular dot screen on linear luminance
    float cell = max(uPrintB.y * minDim, 4.5);
    float linL = clamp((bnLinearLum(c) - 0.5) * contrast + 0.5, 0.0, 1.0);
    float cov = bnHalftoneCoverage(px, cell, linL);
    goal = mix(uPrintInk1, uPrintInk0, cov);
  } else if (uPrintMode == 7) {
    // Dither: ordered 8x8 Bayer matrix on linear luminance (resolution-normalized cell pitch)
    float dScale = max(1.0, floor(minDim / 300.0));
    vec2 dpx = floor(px / dScale);
    int bx = int(mod(dpx.x, 8.0)) & 7;
    int by = int(mod(dpx.y, 8.0)) & 7;
    float thr = bnBayer8(bx, by);
    float linL = clamp((bnLinearLum(c) - 0.5) * contrast + 0.5, 0.0, 1.0);
    goal = linL < thr ? uPrintInk0 : uPrintInk1;
  } else if (uPrintMode == 8) {
    // Xerox / Photocopy: contrasted luminance + per-pixel toner speckle threshold
    float xScale = max(1.0, floor(minDim / 480.0));
    float speck = (bnPixelNoise(floor(px / xScale)) - 0.5) * 0.12;
    float l = clamp((bnRec709Lum(c) - 0.5) * contrast + 0.5, 0.0, 1.0);
    goal = (l + speck) < uPrintB.x ? uPrintInk0 : uPrintInk1;
  } else if (uPrintMode == 9) {
    // Paper: exact Bitneedle resolve_paper_fx + paper_pass
    return applyPaperTexture(c, uv, amount);
  }

  return clamp(mix(c, goal, amount), 0.0, 1.0);
}

void main() {
  vec2 at = vec2(screen.x, 1.0 - screen.y);
  vec3 outCol = gradeFrame(at, screen);
  float grainAmt = p[A_GRAIN];
  if (grainAmt > 0.001) {
    outCol = applyEmulsionGrain(outCol, screen, grainAmt);
  }
  if (paperAmt > 0.001 && uPrintMode != 9) {
    outCol = applyPaperTexture(outCol, screen, paperAmt);
  }
  if (uPrintMode > 0) {
    outCol = applyPrintFx(outCol, at, screen);
  }
  colour = vec4(clamp(outCol, 0.0, 1.0), 1.0);
}`;

function clampNum(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Single Shared Offscreen WebGL2 Grader for all Bitneedle Studio Looks.
 * - Uses EXACTLY 1 WebGL2 context across the entire room regardless of participant count.
 * - Pre-allocates uniform buffer and textures (zero GC churn on hot video frames).
 * - Samples adaptive source luminance lazily (16x9, <= 1 Hz per tile, EMA-smoothed) to avoid GPU stalls.
 * - Steps organic silver-halide grain at authentic 24 fps cinema cadence.
 */
export class BitneedleGpuGrader {
  constructor() {
    this.canvas = null;
    this.gl = null;
    this.program = null;
    this.texPool = new Map(); // `${w}x${h}` -> WebGLTexture (zero texture realloc across mixed resolutions!)
    this.grainTex = null;
    this.grainTexSize = 256;
    this.u = null;
    this.ready = false;
    this.failed = false;

    // Reusable 31-float uniform buffer (zero per-frame allocation)
    this.head = new Float32Array(31);
    this.head[15] = KERNEL.shadowEdge[0];
    this.head[16] = KERNEL.shadowEdge[1];
    this.head[17] = KERNEL.shadowGain;
    this.head[18] = KERNEL.highlightEdge[0];
    this.head[19] = KERNEL.highlightEdge[1];
    this.head[20] = KERNEL.highlightGain;
    this.head[21] = KERNEL.warmthVector[0];
    this.head[22] = KERNEL.warmthVector[1];
    this.head[23] = KERNEL.warmthVector[2];
    this.head[24] = KERNEL.fadeLuminanceScale;
    this.head[25] = KERNEL.fadeColourMix;
    this.head[26] = KERNEL.vignetteUvScale;
    this.head[27] = KERNEL.vignetteEdge[0];
    this.head[28] = KERNEL.vignetteEdge[1];
    this.head[29] = KERNEL.vignetteGain;

    // Lazy 16x9 luminance probe (EMA-smoothed per tileKey, <= 1 Hz)
    this.lumaCanvas = null;
    this.lumaCtx = null;
    this.tileLuma = new Map(); // tileKey -> { luma, lastSampleMs }

    // 24 fps grain gate clock (deterministic pseudo-random UV jitter per 41.67 ms tick)
    this.lastGrainTick = -1;
    this.grainOffX = 0;
    this.grainOffY = 0;
    this.grainFlipX = 1;
    this.grainFlipY = 1;

    // Live performance telemetry
    this.renderCount = 0;
    this.emaMs = 0;
    this.lastMs = 0;
    this.lastThumbBatchMs = 0;
    this.thumbSourceCanvas = null;
    this.thumbSourceCtx = null;
  }

  ensureInit() {
    if (this.ready) return true;
    if (this.failed) return false;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 960;
      canvas.height = 540;
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      });
      if (!gl) {
        this.failed = true;
        return false;
      }

      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          throw new Error(`WebGL2 shader error: ${gl.getShaderInfoLog(s)}`);
        }
        return s;
      };

      const program = gl.createProgram();
      gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SRC));
      gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SRC));
      gl.bindAttribLocation(program, 0, 'corner');
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        throw new Error(`WebGL2 link error: ${gl.getProgramInfoLog(program)}`);
      }

      const vbo = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

      // Upload organic silver-halide grain texture ONCE on TEXTURE1
      const { size, data } = buildGpuGrainTextureData(256);
      this.grainTexSize = size;
      const grainTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, grainTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);

      // Upload archival cotton/rag paper fiber texture ONCE on TEXTURE2
      const paperBuilt = buildGpuPaperTextureData(256);
      this.paperTexSize = paperBuilt.size;
      const paperTex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, paperTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, paperBuilt.size, paperBuilt.size, 0, gl.RGBA, gl.UNSIGNED_BYTE, paperBuilt.data);

      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'picture'), 0);
      gl.uniform1i(gl.getUniformLocation(program, 'grainTex'), 1);
      gl.uniform1i(gl.getUniformLocation(program, 'paperTex'), 2);

      this.canvas = canvas;
      this.gl = gl;
      this.program = program;
      this.vbo = vbo;
      this.grainTex = grainTex;
      this.paperTex = paperTex;
      this.u = {
        p: gl.getUniformLocation(program, 'p[0]'),
        gammaVal: gl.getUniformLocation(program, 'gammaVal'),
        scaleVal: gl.getUniformLocation(program, 'scaleVal'),
        grainXform: gl.getUniformLocation(program, 'grainXform'),
        grainFlip: gl.getUniformLocation(program, 'grainFlip'),
        grainMono: gl.getUniformLocation(program, 'grainMono'),
        paperScale: gl.getUniformLocation(program, 'paperScale'),
        paperAmt: gl.getUniformLocation(program, 'paperAmt'),
        uLensProfile: gl.getUniformLocation(program, 'uLensProfile'),
        uTexelSize: gl.getUniformLocation(program, 'uTexelSize'),
        uPrintMode: gl.getUniformLocation(program, 'uPrintMode'),
        uPrintA: gl.getUniformLocation(program, 'uPrintA'),
        uPrintB: gl.getUniformLocation(program, 'uPrintB'),
        uPrintInk0: gl.getUniformLocation(program, 'uPrintInk0'),
        uPrintInk1: gl.getUniformLocation(program, 'uPrintInk1'),
        uPrintInk2: gl.getUniformLocation(program, 'uPrintInk2'),
        uPrintInkCount: gl.getUniformLocation(program, 'uPrintInkCount'),
      };
      this.ready = true;
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  sampleTileLuminance(tileKey, source) {
    const now = performance.now();
    let entry = this.tileLuma.get(tileKey);
    if (!entry) {
      entry = { luma: 0.46, lastSampleMs: 0 };
      this.tileLuma.set(tileKey, entry);
    }
    // Sample at most once every 1200 ms per tile on a tiny 16x9 buffer (~0.01 ms amortized)
    if (now - entry.lastSampleMs < 1200) return entry.luma;
    entry.lastSampleMs = now;
    try {
      if (!this.lumaCanvas) {
        this.lumaCanvas = document.createElement('canvas');
        this.lumaCanvas.width = 16;
        this.lumaCanvas.height = 9;
        this.lumaCtx = this.lumaCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
      }
      this.lumaCtx.drawImage(source, 0, 0, 16, 9);
      const data = this.lumaCtx.getImageData(0, 0, 16, 9).data;
      let sum = 0;
      const count = 16 * 9;
      for (let i = 0; i < data.length; i += 4) {
        sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      }
      const measured = sum / (count * 255);
      if (Number.isFinite(measured) && measured > 0.01) {
        entry.luma = entry.luma * 0.72 + measured * 0.28;
      }
    } catch {
      // Keep smoothed estimate if source is temporarily unavailable
    }
    return entry.luma;
  }

  stepGrainGate(forcedTick = null) {
    // 24 fps cinema gate cadence (41.67 ms), or exact frame tick during offline export
    const tick = forcedTick !== null ? forcedTick : Math.floor(performance.now() / 41.6667);
    if (tick !== this.lastGrainTick) {
      this.lastGrainTick = tick;
      let x = (tick * 0x9e3779b1) >>> 0;
      x ^= x >>> 15;
      x = Math.imul(x, 0x85ebca6b) >>> 0;
      this.grainOffX = (x & 0xffff) / 65536;
      this.grainOffY = ((x >>> 16) & 0xffff) / 65536;
      this.grainFlipX = (x & 1) ? -1 : 1;
      this.grainFlipY = (x & 2) ? -1 : 1;
    }
  }

  bindPrintUniforms(printDef, rawAmount, outW, outH) {
    const gl = this.gl;
    if (!printDef || printDef.mode <= 0 || rawAmount <= 0.001) {
      gl.uniform1i(this.u.uPrintMode, 0);
      gl.uniform4f(this.u.uPrintA, 0, 1, 0, 1);
      gl.uniform4f(this.u.uPrintB, 0.5, 0.016, outW, outH);
      return;
    }
    const amount = clampNum(rawAmount, 0, 1);
    const eased = amount * amount * (3 - 2 * amount);
    const contrast = 1.0 + ((printDef.contrast ?? 1.0) - 1.0) * eased;
    const shift = (printDef.shift ?? 0) * eased;
    const levels = Math.max(2, Math.round(printDef.levels || 4));
    const step = 1.0 / (levels - 1.0);
    const threshold = printDef.threshold ?? 0.5;
    const dot = printDef.dot ?? 0.016;
    const inks = printDef.inks || [];
    const ink0 = inks[0] || [0.06, 0.05, 0.09];
    const ink1 = inks[1] || [0.97, 0.95, 0.9];
    const ink2 = inks[2] || ink1;

    gl.uniform1i(this.u.uPrintMode, printDef.mode);
    gl.uniform4f(this.u.uPrintA, amount, contrast, shift, step);
    gl.uniform4f(this.u.uPrintB, threshold, dot, outW, outH);
    gl.uniform3f(this.u.uPrintInk0, ink0[0], ink0[1], ink0[2]);
    gl.uniform3f(this.u.uPrintInk1, ink1[0], ink1[1], ink1[2]);
    gl.uniform3f(this.u.uPrintInk2, ink2[0], ink2[1], ink2[2]);
    gl.uniform1i(this.u.uPrintInkCount, inks.length);
  }

  /**
   * Grade one frame (`VideoFrame` or `HTMLVideoElement`) with a Bitneedle look
   * and blit directly into `destCanvas` (2D context) with zero `readPixels`.
   */
  renderToCanvas(source, destCanvas, filterSpec, tileKey = 'self', maxWidth = 960, forcedGrainTick = null) {
    if (!source || !destCanvas) return false;
    const spec = normalizeFilterSpec(filterSpec);
    const preset = FILM_PRESETS[spec.preset];
    const lensDef = LENS_PRESETS[spec.lens] || LENS_PRESETS.none;
    const grainStockDef = GRAIN_STOCK_PRESETS[spec.grainStock] || GRAIN_STOCK_PRESETS.none;
    const printDef = PRINT_PRESETS[spec.print] || PRINT_PRESETS.none;
    const isColorLook = Boolean(preset?.fx);
    const hasLens = lensDef.code > 0;
    const hasPrint = printDef.mode > 0 && (spec.printAmount ?? 1) > 0.001;
    const hasGrainOrPaper = spec.grain > 0.001 || spec.paper > 0.001;
    if (!preset || (!isColorLook && !hasLens && !hasPrint && !hasGrainOrPaper)) return false;

    const srcW = source.displayWidth || source.videoWidth || source.width || 0;
    const srcH = source.displayHeight || source.videoHeight || source.height || 0;
    if (!srcW || !srcH) return false;

    // Cap working resolution and keep even dimensions for hardware VideoEncoder compatibility
    const scale = srcW > maxWidth ? maxWidth / srcW : 1;
    const outW = Math.max(2, Math.round(srcW * scale) & ~1);
    const outH = Math.max(2, Math.round(srcH * scale) & ~1);

    if (destCanvas.width !== outW || destCanvas.height !== outH) {
      destCanvas.width = outW;
      destCanvas.height = outH;
    }

    const ctx2d = destCanvas._ctx2d || (destCanvas._ctx2d = destCanvas.getContext('2d', { alpha: false }));
    if (!ctx2d) return false;

    if (!this.ensureInit()) {
      // Graceful fallback if WebGL2 is disabled in the browser
      ctx2d.drawImage(source, 0, 0, outW, outH);
      return true;
    }

    const t0 = performance.now();
    const gl = this.gl;
    // Grow shared offscreen framebuffer monotonically so mixed tile sizes NEVER reallocate FBO storage!
    if (outW > this.canvas.width || outH > this.canvas.height) {
      this.canvas.width = Math.max(this.canvas.width, outW);
      this.canvas.height = Math.max(this.canvas.height, outH);
    }

    const fx = preset.fx || FILM_PRESETS['raw-clean'].fx;
    const srcLuma = clampNum(this.sampleTileLuminance(tileKey, source), KERNEL.sourceLuminanceMin, KERNEL.sourceLuminanceMax);
    const target = clampNum(fx.targetLuminance, KERNEL.targetLuminanceMin, KERNEL.targetLuminanceMax);
    const gamma = clampNum(Math.log(target) / Math.log(srcLuma), KERNEL.gammaMin, KERNEL.gammaMax);
    const mapped = Math.pow(srcLuma, gamma);
    const scaleVal = (target / Math.max(mapped, KERNEL.mappedLuminanceFloor)) * Math.pow(2, clampNum(fx.exposure, -1, 1));

    const h = this.head;
    h[0] = isColorLook ? clampNum(spec.intensity, 0, 1) : 0.0;
    h[1] = target;
    h[2] = fx.shadows;
    h[3] = fx.highlights;
    h[4] = Math.max(0, fx.contrast);
    h[5] = Math.max(0, fx.saturation);
    h[6] = clampNum(fx.warmth, -1, 1);
    h[7] = fx.tint[0];
    h[8] = fx.tint[1];
    h[9] = fx.tint[2];
    h[10] = clampNum(fx.tintAmount, 0, 1);
    h[11] = clampNum(fx.fade, 0, 1);
    h[12] = clampNum(fx.vignette, 0, 1);
    h[13] = clampNum(spec.grain, 0, 1);
    h[14] = fx.blendModeCode || 0;

    this.stepGrainGate(forcedGrainTick);
    const profilePitch =
      grainStockDef.id !== 'none'
        ? grainStockDef.pitch
        : preset.grainProfile === '16mm'
          ? 1.52
          : preset.grainProfile === '500t'
            ? 1.35
            : preset.grainProfile === '50d'
              ? 0.85
              : 1.08;
    // Anchor 35mm grain scale to a 540p physical gate height so grain reads identically at 720p, 1080p, and 4K
    // without aliasing away when 4K is downscaled into a browser viewport.
    const refH = Math.min(outH, 540);
    const refW = refH * (outW / Math.max(1, outH));
    const gxScale = refW / (this.grainTexSize * profilePitch);
    const gyScale = refH / (this.grainTexSize * profilePitch);

    // Draw into the top-left sub-rect of the shared framebuffer (y_gl = canvasH - outH -> y_2d = 0)
    gl.viewport(0, this.canvas.height - outH, outW, outH);
    gl.activeTexture(gl.TEXTURE0);
    const texKey = `${srcW}x${srcH}`;
    let tex = this.texPool.get(texKey);
    if (!tex) {
      if (this.texPool.size >= 6) {
        const oldestKey = this.texPool.keys().next().value;
        gl.deleteTexture(this.texPool.get(oldestKey));
        this.texPool.delete(oldestKey);
      }
      tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      this.texPool.set(texKey, tex);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      try {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } catch {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      }
    }

    gl.useProgram(this.program);
    gl.uniform1fv(this.u.p, h);
    gl.uniform1f(this.u.gammaVal, gamma);
    gl.uniform1f(this.u.scaleVal, scaleVal);
    gl.uniform4f(this.u.grainXform, gxScale, gyScale, this.grainOffX, this.grainOffY);
    gl.uniform2f(this.u.grainFlip, this.grainFlipX, this.grainFlipY);
    gl.uniform1f(
      this.u.grainMono,
      !isColorLook || grainStockDef.id !== 'none' || preset.grainProfile === 'mono' || fx.saturation === 0 ? 1.0 : 0.0,
    );
    const pScale = this.paperTexSize || 256;
    const paperRefH = Math.min(outH, 540);
    const paperRefW = paperRefH * (outW / Math.max(1, outH));
    gl.uniform2f(this.u.paperScale, paperRefW / (pScale * 1.15), paperRefH / (pScale * 1.15));
    gl.uniform1f(this.u.paperAmt, clampNum(spec.paper ?? 0, 0, 1));
    gl.uniform1i(this.u.uLensProfile, lensDef.code);
    gl.uniform2f(this.u.uTexelSize, 1.0 / outW, 1.0 / outH);
    this.bindPrintUniforms(printDef, spec.printAmount ?? 1, outW, outH);

    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // GPU-to-GPU sub-rect blit into the tile's 2D canvas (zero readPixels, zero FBO resize!)
    ctx2d.drawImage(this.canvas, 0, 0, outW, outH, 0, 0, outW, outH);

    const dt = performance.now() - t0;
    this.lastMs = dt;
    this.emaMs = this.renderCount === 0 ? dt : this.emaMs * 0.9 + dt * 0.1;
    this.renderCount++;
    return true;
  }

  /**
   * Capture a crisp square snapshot (`size × size`) from a live `<video>` element
   * (center-cropped, optionally mirrored for self-view) or draw a studio tonal test plate
   * if the camera is currently off. Reuses a single offscreen canvas.
   */
  captureSquareSnapshot(videoEl, size = 148, mirror = true) {
    if (!this.thumbSourceCanvas || this.thumbSourceCanvas.width !== size || this.thumbSourceCanvas.height !== size) {
      this.thumbSourceCanvas = document.createElement('canvas');
      this.thumbSourceCanvas.width = size;
      this.thumbSourceCanvas.height = size;
      this.thumbSourceCtx = this.thumbSourceCanvas.getContext('2d', { alpha: false });
    }
    const ctx = this.thumbSourceCtx;
    if (!ctx) return null;

    const vw = videoEl?.videoWidth || videoEl?.width || 0;
    const vh = videoEl?.videoHeight || videoEl?.height || 0;
    const ready = typeof videoEl?.readyState === 'number' ? videoEl.readyState >= 2 : Boolean(videoEl);
    if (videoEl && ready && vw > 0 && vh > 0) {
      const crop = Math.min(vw, vh);
      const sx = (vw - crop) * 0.5;
      const sy = (vh - crop) * 0.5;
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      if (mirror) {
        ctx.translate(size, 0);
        ctx.scale(-1, 1);
      }
      ctx.drawImage(videoEl, sx, sy, crop, crop, 0, 0, size, size);
      ctx.restore();
      return this.thumbSourceCanvas;
    }

    // Studio calibration portrait plate when camera is muted/off so every preset preview still reads vividly
    const bg = ctx.createLinearGradient(0, 0, size, size);
    bg.addColorStop(0, '#1a2030');
    bg.addColorStop(0.5, '#3b2b3d');
    bg.addColorStop(1, '#12131a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, size, size);

    const keyLight = ctx.createRadialGradient(size * 0.36, size * 0.34, size * 0.04, size * 0.42, size * 0.42, size * 0.62);
    keyLight.addColorStop(0, '#f3d2b3');
    keyLight.addColorStop(0.42, '#c87d63');
    keyLight.addColorStop(0.78, 'rgba(130, 56, 86, 0.42)');
    keyLight.addColorStop(1, 'rgba(18, 19, 26, 0)');
    ctx.fillStyle = keyLight;
    ctx.fillRect(0, 0, size, size);

    const rim = ctx.createRadialGradient(size * 0.82, size * 0.72, size * 0.02, size * 0.82, size * 0.72, size * 0.48);
    rim.addColorStop(0, 'rgba(98, 200, 232, 0.75)');
    rim.addColorStop(0.55, 'rgba(255, 37, 130, 0.25)');
    rim.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = rim;
    ctx.fillRect(0, 0, size, size);

    return this.thumbSourceCanvas;
  }

  /**
   * Batch-render Instagram-style Bitneedle Press square thumbnails for all visible presets
   * using 1 texture upload + N ultra-fast GPU draws on the SINGLE shared WebGL2 context.
   */
  renderThumbnails(videoEl, items, { size = 148, mirror = true } = {}) {
    if (!items || !items.length) return 0;
    const source = this.captureSquareSnapshot(videoEl, size, mirror);
    if (!source) return 0;

    const t0 = performance.now();

    // Measure snapshot luminance once on a tiny 16x9 probe (~0.02 ms)
    let measuredLuma = 0.46;
    try {
      if (!this.lumaCanvas) {
        this.lumaCanvas = document.createElement('canvas');
        this.lumaCanvas.width = 16;
        this.lumaCanvas.height = 9;
        this.lumaCtx = this.lumaCanvas.getContext('2d', { willReadFrequently: true, alpha: false });
      }
      this.lumaCtx.drawImage(source, 0, 0, 16, 9);
      const data = this.lumaCtx.getImageData(0, 0, 16, 9).data;
      let sum = 0;
      for (let i = 0; i < data.length; i += 4) {
        sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      }
      const m = sum / (16 * 9 * 255);
      if (Number.isFinite(m) && m > 0.01) measuredLuma = m;
    } catch {}
    const srcLuma = clampNum(measuredLuma, KERNEL.sourceLuminanceMin, KERNEL.sourceLuminanceMax);

    const hasGpuItems = items.some(
      (it) =>
        Boolean(it.presetId && FILM_PRESETS[it.presetId]?.fx) ||
        Boolean(it.lensId && it.lensId !== 'none') ||
        Boolean(it.grainStockId && it.grainStockId !== 'none') ||
        Boolean(it.printId && it.printId !== 'none') ||
        Boolean(it.presetId && FILM_PRESETS[it.presetId]?.engine === 'grain'),
    );
    const gpuOk = hasGpuItems && this.ensureInit();
    let gl = null;

    if (gpuOk) {
      gl = this.gl;
      if (size > this.canvas.width || size > this.canvas.height) {
        this.canvas.width = Math.max(this.canvas.width, size);
        this.canvas.height = Math.max(this.canvas.height, size);
      }
      gl.viewport(0, this.canvas.height - size, size, size);
      gl.activeTexture(gl.TEXTURE0);
      const texKey = `${size}x${size}`;
      let tex = this.texPool.get(texKey);
      if (!tex) {
        if (this.texPool.size >= 6) {
          const oldestKey = this.texPool.keys().next().value;
          gl.deleteTexture(this.texPool.get(oldestKey));
          this.texPool.delete(oldestKey);
        }
        tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        this.texPool.set(texKey, tex);
      } else {
        gl.bindTexture(gl.TEXTURE_2D, tex);
        try {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
        } catch {
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
        }
      }
      gl.useProgram(this.program);
      this.stepGrainGate();
    }

    const h = this.head;
    for (const item of items) {
      const canvas = item.canvas;
      if (!canvas) continue;
      if (canvas.width !== size || canvas.height !== size) {
        canvas.width = size;
        canvas.height = size;
      }
      const ctx2d = canvas._ctx2d || (canvas._ctx2d = canvas.getContext('2d', { alpha: false }));
      if (!ctx2d) continue;

      // Glass thumbnail
      if (item.lensId) {
        const lensDef = LENS_PRESETS[item.lensId] || LENS_PRESETS.none;
        if (lensDef.code === 0 || !gpuOk) {
          ctx2d.filter = 'none';
          ctx2d.globalAlpha = 1;
          ctx2d.globalCompositeOperation = 'source-over';
          ctx2d.drawImage(source, 0, 0, size, size);
          continue;
        }
        h[0] = 0.0;
        h[13] = 0.0;
        gl.uniform1fv(this.u.p, h);
        gl.uniform1f(this.u.gammaVal, 1.0);
        gl.uniform1f(this.u.scaleVal, 1.0);
        gl.uniform4f(this.u.grainXform, 1.0, 1.0, 0.0, 0.0);
        gl.uniform2f(this.u.grainFlip, 1.0, 1.0);
        gl.uniform1f(this.u.grainMono, 1.0);
        gl.uniform2f(this.u.paperScale, 1.2, 1.2);
        gl.uniform1f(this.u.paperAmt, 0.0);
        gl.uniform1i(this.u.uLensProfile, lensDef.code);
        gl.uniform2f(this.u.uTexelSize, 1.0 / size, 1.0 / size);
        this.bindPrintUniforms(null, 0, size, size);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ctx2d.drawImage(this.canvas, 0, 0, size, size, 0, 0, size, size);
        continue;
      }

      // Bitneedle Print FX thumbnail
      if (item.printId) {
        const pDef = PRINT_PRESETS[item.printId] || PRINT_PRESETS.none;
        if (pDef.mode === 0 || !gpuOk) {
          ctx2d.filter = 'none';
          ctx2d.globalAlpha = 1;
          ctx2d.globalCompositeOperation = 'source-over';
          ctx2d.drawImage(source, 0, 0, size, size);
          continue;
        }
        h[0] = 0.0;
        h[13] = 0.0;
        gl.uniform1fv(this.u.p, h);
        gl.uniform1f(this.u.gammaVal, 1.0);
        gl.uniform1f(this.u.scaleVal, 1.0);
        gl.uniform4f(this.u.grainXform, 1.0, 1.0, 0.0, 0.0);
        gl.uniform2f(this.u.grainFlip, 1.0, 1.0);
        gl.uniform1f(this.u.grainMono, 1.0);
        gl.uniform2f(this.u.paperScale, 0.85, 0.85);
        gl.uniform1f(this.u.paperAmt, 0.0);
        gl.uniform1i(this.u.uLensProfile, 0);
        gl.uniform2f(this.u.uTexelSize, 1.0 / size, 1.0 / size);
        this.bindPrintUniforms(pDef, pDef.defaultAmount ?? 1.0, size, size);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ctx2d.drawImage(this.canvas, 0, 0, size, size, 0, 0, size, size);
        continue;
      }

      // Pure Vision3 35mm Grain thumbnail (zero colour shift)
      if (item.grainStockId) {
        const gDef = GRAIN_STOCK_PRESETS[item.grainStockId] || GRAIN_STOCK_PRESETS.none;
        if (gDef.id === 'none' || !gpuOk) {
          ctx2d.filter = 'none';
          ctx2d.globalAlpha = 1;
          ctx2d.globalCompositeOperation = 'source-over';
          ctx2d.drawImage(source, 0, 0, size, size);
          continue;
        }
        h[0] = 0.0;
        h[13] = clampNum(gDef.defaultGrain * 1.25, 0, 0.92);
        const gScale = (size * 1.15) / (this.grainTexSize * gDef.pitch);
        gl.uniform1fv(this.u.p, h);
        gl.uniform1f(this.u.gammaVal, 1.0);
        gl.uniform1f(this.u.scaleVal, 1.0);
        gl.uniform4f(this.u.grainXform, gScale, gScale, this.grainOffX, this.grainOffY);
        gl.uniform2f(this.u.grainFlip, this.grainFlipX, this.grainFlipY);
        gl.uniform1f(this.u.grainMono, 1.0);
        gl.uniform2f(this.u.paperScale, 1.2, 1.2);
        gl.uniform1f(this.u.paperAmt, 0.0);
        gl.uniform1i(this.u.uLensProfile, 0);
        gl.uniform2f(this.u.uTexelSize, 1.0 / size, 1.0 / size);
        this.bindPrintUniforms(null, 0, size, size);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ctx2d.drawImage(this.canvas, 0, 0, size, size, 0, 0, size, size);
        continue;
      }

      const preset = FILM_PRESETS[item.presetId];
      if (!preset || item.presetId === 'off') {
        ctx2d.filter = 'none';
        ctx2d.globalAlpha = 1;
        ctx2d.globalCompositeOperation = 'source-over';
        ctx2d.drawImage(source, 0, 0, size, size);
        continue;
      }

      if (preset.fx && gpuOk) {
        const fx = preset.fx;
        const target = clampNum(fx.targetLuminance, KERNEL.targetLuminanceMin, KERNEL.targetLuminanceMax);
        const gamma = clampNum(Math.log(target) / Math.log(srcLuma), KERNEL.gammaMin, KERNEL.gammaMax);
        const mapped = Math.pow(srcLuma, gamma);
        const scaleVal = (target / Math.max(mapped, KERNEL.mappedLuminanceFloor)) * Math.pow(2, clampNum(fx.exposure, -1, 1));

        h[0] = clampNum(preset.defaultIntensity ?? 1, 0, 1);
        h[1] = target;
        h[2] = fx.shadows;
        h[3] = fx.highlights;
        h[4] = Math.max(0, fx.contrast);
        h[5] = Math.max(0, fx.saturation);
        h[6] = clampNum(fx.warmth, -1, 1);
        h[7] = fx.tint[0];
        h[8] = fx.tint[1];
        h[9] = fx.tint[2];
        h[10] = clampNum(fx.tintAmount, 0, 1);
        h[11] = clampNum(fx.fade, 0, 1);
        h[12] = clampNum(fx.vignette, 0, 1);
        h[13] = clampNum(preset.defaultGrain ?? 0, 0, 1);
        h[14] = fx.blendModeCode || 0;

        const profilePitch = preset.grainProfile === '16mm' ? 1.48 : preset.grainProfile === '500t' ? 1.24 : 1.0;
        const gScale = (size * 1.6) / (this.grainTexSize * profilePitch);

        gl.uniform1fv(this.u.p, h);
        gl.uniform1f(this.u.gammaVal, gamma);
        gl.uniform1f(this.u.scaleVal, scaleVal);
        gl.uniform4f(this.u.grainXform, gScale, gScale, this.grainOffX, this.grainOffY);
        gl.uniform2f(this.u.grainFlip, this.grainFlipX, this.grainFlipY);
        gl.uniform1f(this.u.grainMono, preset.grainProfile === 'mono' || fx.saturation === 0 ? 1.0 : 0.0);
        gl.uniform2f(this.u.paperScale, 1.2, 1.2);
        gl.uniform1f(this.u.paperAmt, clampNum(preset.defaultPaper ?? 0, 0, 1));
        gl.uniform1i(this.u.uLensProfile, 0);
        gl.uniform2f(this.u.uTexelSize, 1.0 / size, 1.0 / size);
        this.bindPrintUniforms(null, 0, size, size);

        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ctx2d.drawImage(this.canvas, 0, 0, size, size, 0, 0, size, size);
      } else if (preset.engine === 'grain' && preset.grainProfile && gpuOk) {
        h[0] = 0.0;
        h[13] = clampNum((preset.defaultGrain ?? 0.44) * 1.25, 0, 0.92);
        const pitch = preset.grainProfile === '50d' ? 0.85 : preset.grainProfile === '500t' ? 1.35 : 1.08;
        const gScale = (size * 1.15) / (this.grainTexSize * pitch);
        gl.uniform1fv(this.u.p, h);
        gl.uniform1f(this.u.gammaVal, 1.0);
        gl.uniform1f(this.u.scaleVal, 1.0);
        gl.uniform4f(this.u.grainXform, gScale, gScale, this.grainOffX, this.grainOffY);
        gl.uniform2f(this.u.grainFlip, this.grainFlipX, this.grainFlipY);
        gl.uniform1f(this.u.grainMono, 1.0);
        gl.uniform2f(this.u.paperScale, 1.2, 1.2);
        gl.uniform1f(this.u.paperAmt, 0.0);
        gl.uniform1i(this.u.uLensProfile, 0);
        gl.uniform2f(this.u.uTexelSize, 1.0 / size, 1.0 / size);
        this.bindPrintUniforms(null, 0, size, size);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        ctx2d.drawImage(this.canvas, 0, 0, size, size, 0, 0, size, size);
      } else {
        ctx2d.drawImage(source, 0, 0, size, size);
      }
    }

    const dt = performance.now() - t0;
    this.lastThumbBatchMs = Math.round(dt * 100) / 100;
    return this.lastThumbBatchMs;
  }

  getStats() {
    return {
      backend: this.ready ? 'webgl2' : this.failed ? 'canvas2d-fallback' : 'idle',
      contexts: this.ready ? 1 : 0,
      pooledTextures: this.texPool.size,
      renderCount: this.renderCount,
      avgMs: Math.round(this.emaMs * 100) / 100,
      lastMs: Math.round(this.lastMs * 100) / 100,
      lastThumbBatchMs: this.lastThumbBatchMs,
    };
  }

  destroy() {
    if (this.gl) {
      try {
        for (const tex of this.texPool.values()) this.gl.deleteTexture(tex);
        this.texPool.clear();
        this.gl.deleteTexture(this.grainTex);
        if (this.paperTex) this.gl.deleteTexture(this.paperTex);
        this.gl.deleteBuffer(this.vbo);
        this.gl.deleteProgram(this.program);
        this.gl.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {}
    }
    this.gl = null;
    this.ready = false;
    this.tileLuma.clear();
  }
}

/**
 * Local Camera Frame-Paced GPU Pump.
 * Uses `video.requestVideoFrameCallback` (exact camera cadence, 0 wasted frames) with rAF fallback
 * to drive the shared `BitneedleGpuGrader` on local camera elements without ever resetting `srcObject`.
 */
export class LocalVideoGpuPump {
  constructor(grader) {
    this.grader = grader;
    this.entries = new Map(); // destCanvas -> { video, filterSpec, tileKey, active, rvfcId, rafId, maxWidth }
  }

  attach(video, destCanvas, filterSpec, tileKey = 'self', maxWidth = 960) {
    if (!video || !destCanvas) return;
    const spec = normalizeFilterSpec(filterSpec);
    if (!isGpuLook(spec.preset)) {
      this.detach(destCanvas);
      return;
    }

    let entry = this.entries.get(destCanvas);
    if (entry) {
      entry.video = video;
      entry.filterSpec = spec;
      entry.tileKey = tileKey;
      entry.maxWidth = maxWidth;
      // Draw immediately so toggling presets feels instantaneous (< 1 ms)
      if (video.readyState >= 2) {
        this.grader.renderToCanvas(video, destCanvas, spec, tileKey, maxWidth);
      }
      return;
    }

    entry = {
      video,
      destCanvas,
      filterSpec: spec,
      tileKey,
      maxWidth,
      active: true,
      rvfcId: null,
      rafId: null,
      lastTime: -1,
    };
    this.entries.set(destCanvas, entry);

    const hasRvfc = typeof video.requestVideoFrameCallback === 'function';
    const tick = () => {
      if (!entry.active) return;
      if (!destCanvas.isConnected) {
        this.detach(destCanvas);
        return;
      }
      if (!document.hidden && entry.video.readyState >= 2 && entry.video.videoWidth > 0) {
        this.grader.renderToCanvas(entry.video, destCanvas, entry.filterSpec, entry.tileKey, entry.maxWidth);
      }
      schedule();
    };

    const schedule = () => {
      if (!entry.active) return;
      if (hasRvfc) {
        entry.rvfcId = entry.video.requestVideoFrameCallback(tick);
      } else {
        entry.rafId = requestAnimationFrame(tick);
      }
    };

    if (video.readyState >= 2 && video.videoWidth > 0) {
      this.grader.renderToCanvas(video, destCanvas, spec, tileKey, maxWidth);
    }
    schedule();
  }

  detach(destCanvas) {
    const entry = this.entries.get(destCanvas);
    if (!entry) return;
    entry.active = false;
    if (entry.rvfcId != null && typeof entry.video?.cancelVideoFrameCallback === 'function') {
      try {
        entry.video.cancelVideoFrameCallback(entry.rvfcId);
      } catch {}
    }
    if (entry.rafId != null) cancelAnimationFrame(entry.rafId);
    this.entries.delete(destCanvas);
  }

  destroy() {
    for (const canvas of [...this.entries.keys()]) {
      this.detach(canvas);
    }
  }
}

/**
 * Shared 24 fps Cinema Grain Compositor (fast path for pure 5 Cinema Film Grain stocks).
 */
export class CinemaGrainEngine {
  constructor() {
    this.targets = new Map();
    this.timer = null;
    this.tick = 0;
  }

  setTarget(canvas, filterSpec) {
    if (!canvas) return;
    const spec = normalizeFilterSpec(filterSpec);
    const preset = FILM_PRESETS[spec.preset];
    // GPU looks fuse organic grain inside the single WebGL2 pass — hide the 2D overlay!
    const useStandaloneGrain =
      (!preset || preset.engine === 'none') && spec.grain > 0.005;
    if (
      !useStandaloneGrain &&
      (!preset || preset.engine !== 'grain' || !preset.grainProfile || spec.preset === 'off')
    ) {
      this.removeTarget(canvas);
      canvas.classList.add('hidden');
      return;
    }

    const grainProfile = useStandaloneGrain ? '35mm' : preset.grainProfile;
    const cfg = PROFILE_PARAMS[grainProfile] || PROFILE_PARAMS['35mm'];
    canvas.classList.remove('hidden');
    const effOpacity = useStandaloneGrain ? spec.grain : spec.grain > 0 ? spec.grain : spec.intensity;
    // CinemaScope-subtle optical amplitude: restrained midtone film feel, never noisy confetti
    canvas.style.opacity = String(Math.min(0.38, Math.max(0.04, effOpacity * 0.38)));
    canvas.style.mixBlendMode = preset?.blendMode || 'soft-light';

    const existing = this.targets.get(canvas);
    const plates = getGrainPlates(grainProfile);
    if (existing) {
      existing.profile = grainProfile;
      existing.plates = plates;
      existing.scale = cfg.scale;
      existing.intensity = effOpacity;
    } else {
      this.targets.set(canvas, {
        profile: grainProfile,
        plates,
        scale: cfg.scale,
        intensity: effOpacity,
        ctx: canvas.getContext('2d', { alpha: false }),
      });
    }

    this.drawOne(canvas, this.targets.get(canvas));
    this.ensureLoop();
  }

  removeTarget(canvas) {
    if (!canvas) return;
    this.targets.delete(canvas);
    if (this.targets.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  ensureLoop() {
    if (this.timer || this.targets.size === 0) return;
    this.timer = setInterval(() => {
      if (document.hidden) return;
      this.tick++;
      for (const [canvas, info] of this.targets.entries()) {
        if (!canvas.isConnected) {
          this.targets.delete(canvas);
          continue;
        }
        this.drawOne(canvas, info);
      }
      if (this.targets.size === 0) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }, 42);
  }

  drawOne(canvas, info) {
    if (!info || !info.ctx) return;
    const rect = canvas.getBoundingClientRect();
    const targetW = Math.max(240, Math.min(640, Math.round((rect.width || 480) * 0.72)));
    const targetH = Math.max(135, Math.min(360, Math.round((rect.height || 270) * 0.72)));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const plates = info.plates;
    const idx = (this.tick * 3 + (Math.random() * plates.length) | 0) % plates.length;
    const plate = plates[idx];
    const tileW = Math.round(plate.width * info.scale);
    const tileH = Math.round(plate.height * info.scale);
    const offX = -((Math.random() * tileW) | 0);
    const offY = -((Math.random() * tileH) | 0);
    const flipX = Math.random() < 0.5 ? -1 : 1;
    const flipY = Math.random() < 0.5 ? -1 : 1;

    const ctx = info.ctx;
    ctx.save();
    if (flipX < 0 || flipY < 0) {
      ctx.translate(flipX < 0 ? targetW : 0, flipY < 0 ? targetH : 0);
      ctx.scale(flipX, flipY);
    }
    for (let y = offY; y < targetH; y += tileH) {
      for (let x = offX; x < targetW; x += tileW) {
        ctx.drawImage(plate, x, y, tileW, tileH);
      }
    }
    ctx.restore();
  }

  destroy() {
    this.targets.clear();
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Lightweight static 2D Archival Paper Fiber Overlay for Cinema Film stocks & standalone Paper
 * (WebGL2 Looks & Paper presets fuse the paper texture directly inside the single fragment pass).
 */
export function applyPaperOverlayCanvas(canvas, filterSpec) {
  if (!canvas) return;
  const spec = normalizeFilterSpec(filterSpec);
  const preset = FILM_PRESETS[spec.preset];
  if (isGpuLook(spec.preset) || spec.paper <= 0.005) {
    canvas.classList.add('hidden');
    return;
  }
  canvas.classList.remove('hidden');
  // Exact Bitneedle Paper subtle tooth + warm matte drift
  const eased = spec.paper * spec.paper * (3 - 2 * spec.paper);
  canvas.style.opacity = String(Math.min(0.42, eased * 0.42));
  canvas.style.mixBlendMode = 'soft-light';

  const rect = canvas.getBoundingClientRect();
  const targetW = Math.max(320, Math.min(960, Math.round(rect.width || 640)));
  const targetH = Math.max(180, Math.min(540, Math.round(rect.height || 360)));
  if (canvas.width !== targetW || canvas.height !== targetH || !canvas.dataset.paperDrawn) {
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (ctx) {
      const tile = getPaperTileCanvas();
      const pattern = ctx.createPattern(tile, 'repeat');
      if (pattern) {
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, targetW, targetH);
      }
      canvas.dataset.paperDrawn = '1';
    }
  }
  void preset;
}
