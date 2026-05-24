// SPDX-License-Identifier: MIT
// TypeScript / editor typings for the ComfyTimeline public API
// (window.ComfyTimeline). Hand-written to match timeline_model.js at
// apiVersion 1.0.0. See API_REFERENCE.md for the committed contract.

export type TimelineSource = string | undefined;

export interface Keyframe {
  frame: number;
  value: number;
  in_type?: "auto" | "spline" | "linear" | "stepped" | "flat" | "fixed";
  out_type?: "auto" | "spline" | "linear" | "stepped" | "flat" | "fixed";
  in_slope?: number;
  out_slope?: number;
}

export interface TimelineSnapshot {
  currentFrame: number;
  animStart: number;
  animEnd: number;
  playStart: number;
  playEnd: number;
  fps: number;
  playing: boolean;
  loop: boolean;
  playbackSpeed: number;
}

export interface FrameEventDetail { frame: number; source: TimelineSource; }
export interface RangeEventDetail {
  which: "anim" | "play";
  animStart: number; animEnd: number; playStart: number; playEnd: number;
  source: TimelineSource;
}
export interface FpsEventDetail { fps: number; speed?: number; source: TimelineSource; }
export interface PlayEventDetail { playing: boolean; source: TimelineSource; }
export interface LoopEventDetail { loop: boolean; source: TimelineSource; }

export class Curve {
  constructor(keys?: Keyframe[]);
  keys: Keyframe[];
  static normalize(keys: Keyframe[]): Keyframe[];
  setKeys(keys: Keyframe[]): this;
  sample(frame: number): number;
  addKey(key: Keyframe): Keyframe;
  removeKey(frame: number): boolean;
  moveKey(fromFrame: number, toFrame: number, newValue?: number): Keyframe | null;
  readonly frameRange: [number, number] | null;
}

export class CurveStore extends EventTarget {
  register(curveId: string | number, curve: Curve): Curve;
  unregister(curveId: string | number): void;
  get(curveId: string | number): Curve | undefined;
  has(curveId: string | number): boolean;
  ids(): Array<string | number>;
  entries(): Array<[string | number, Curve]>;
  forEach(fn: (curve: Curve, id: string | number) => void): void;
  readonly size: number;
  clear(): void;
  touch(curveId: string | number): void;
  prune(validIds: Set<string | number> | Array<string | number>): number;
  mergedFrames(opts?: { curveIds?: Set<string | number> | Array<string | number> }): number[];
  // event: "change" -> CustomEvent<{ curveId }>
}

export class TimelineModel extends EventTarget {
  constructor(name?: string);
  name: string;
  currentFrame: number;
  animStart: number;
  animEnd: number;
  playStart: number;
  playEnd: number;
  fps: number;
  playing: boolean;
  loop: boolean;
  playbackSpeed: number;

  readonly duration: number;
  readonly animDuration: number;
  readonly progress: number;
  isFrameInPlayRange(f: number): boolean;
  isFrameInAnimRange(f: number): boolean;
  clampToPlayRange(f: number): number;
  clampToAnimRange(f: number): number;
  timeAtFrame(f: number): number;
  frameAtTime(s: number): number;
  snapshot(): TimelineSnapshot;

  setCurrentFrame(frame: number, source?: TimelineSource): void;
  setAnimRange(start: number, end: number, source?: TimelineSource): void;
  setPlayRange(start: number, end: number, source?: TimelineSource): void;
  setFps(fps: number, source?: TimelineSource): void;
  setPlaybackSpeed(speed: number, source?: TimelineSource): void;
  setLoop(loop: boolean, source?: TimelineSource): void;
  play(source?: TimelineSource): void;
  pause(source?: TimelineSource): void;
  togglePlay(source?: TimelineSource): void;
  step(delta: number, source?: TimelineSource): void;
  goToStart(source?: TimelineSource): void;
  goToEnd(source?: TimelineSource): void;
  reset(source?: TimelineSource): void;

  serialize(): Record<string, number | boolean>;
  load(data: unknown): void;

  subscribe(
    events: string | string[],
    cb: (e: CustomEvent) => void,
  ): () => void;
}

export class TimelineRegistry {
  readonly default: TimelineModel;
  getOrCreate(name: string): TimelineModel;
  get(name: string): TimelineModel | undefined;
  has(name: string): boolean;
  names(): string[];
  entries(): Array<[string, TimelineModel]>;
}

export interface ComfyTimelineAPI {
  apiVersion: string;
  schemaVersion: number;
  /** @deprecated alias of schemaVersion */
  version: number;
  ready: Promise<ComfyTimelineAPI>;
  model: TimelineModel;
  curves: CurveStore;
  timelines: TimelineRegistry;
  Curve: typeof Curve;
  CurveStore: typeof CurveStore;
  TimelineModel: typeof TimelineModel;
  TimelineRegistry: typeof TimelineRegistry;
}

export function getTimeline(): ComfyTimelineAPI;

declare global {
  interface Window {
    ComfyTimeline?: ComfyTimelineAPI;
  }
}
