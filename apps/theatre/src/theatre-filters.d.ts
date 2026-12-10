export interface FilterSpec {
  preset: string;
  lens: string;
  grainStock: string;
  print?: string;
  intensity: number;
  grain: number;
  paper: number;
  printAmount?: number;
}

export interface FilmPresetDef {
  id: string;
  label: string;
  shortDesc: string;
  desc: string;
  category: 'studio' | 'cinema' | 'paper';
  engine: 'none' | 'grain' | 'webgl2';
  grainProfile: string | null;
  defaultIntensity: number;
  defaultGrain: number;
  defaultPaper?: number;
  blendMode?: string;
  videoFilter?: string;
  swatch: string | null;
  fx: Record<string, unknown> | null;
}

export interface LensPresetDef {
  id: string;
  code: number;
  label: string;
  shortDesc: string;
  desc: string;
}

export interface GrainStockDef {
  id: string;
  label: string;
  shortDesc: string;
  desc: string;
  grainProfile: string | null;
  defaultGrain: number;
  pitch: number;
}

export interface PrintPresetDef {
  id: string;
  mode: number;
  label: string;
  shortDesc: string;
  desc: string;
  defaultAmount: number;
  contrast: number;
  shift: number;
  levels: number;
  threshold: number;
  dot: number;
  inks: number[][];
  stops: number[];
}

export const FILM_PRESETS: Record<string, FilmPresetDef>;
export const LENS_PRESETS: Record<string, LensPresetDef>;
export const LENS_PRESET_IDS: string[];
export const GRAIN_STOCK_PRESETS: Record<string, GrainStockDef>;
export const GRAIN_STOCK_IDS: string[];
export const PRINT_PRESETS: Record<string, PrintPresetDef>;
export const PRINT_PRESET_IDS: string[];
export const CINEMA_PRESET_IDS: string[];
export const STUDIO_PRESET_IDS: string[];
export const PAPER_PRESET_IDS: string[];

export function isGpuLook(presetId: string): boolean;
export function normalizeFilterSpec(raw: unknown): FilterSpec;

export class BitneedleGpuGrader {
  constructor();
  renderToCanvas(
    source: HTMLVideoElement | HTMLCanvasElement | VideoFrame,
    destCanvas: HTMLCanvasElement,
    filterSpec: FilterSpec,
    tileKey?: string,
    maxWidth?: number,
    forcedGrainTick?: number | null,
  ): boolean;
  renderThumbnails(
    videoEl: HTMLVideoElement | HTMLCanvasElement | null,
    items: Array<{
      presetId?: string;
      lensId?: string;
      grainStockId?: string;
      printId?: string;
      canvas: HTMLCanvasElement;
    }>,
    opts?: { size?: number; mirror?: boolean },
  ): number;
  destroy(): void;
}

export class CinemaGrainEngine {
  constructor();
  setTarget(canvas: HTMLCanvasElement | null, filterSpec: FilterSpec): void;
  removeTarget(canvas: HTMLCanvasElement | null): void;
  destroy(): void;
}

export function applyPaperOverlayCanvas(
  canvas: HTMLCanvasElement | null,
  filterSpec: FilterSpec,
): void;
