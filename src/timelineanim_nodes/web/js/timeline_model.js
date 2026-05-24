// SPDX-License-Identifier: MIT
// ComfyTimeline — the standard global timeline model for ComfyUI.
//
// This is the PUBLIC API any node or extension binds to. It is the
// single source of truth for frame state across the whole graph: the
// playhead (current frame), the animation range, the playback range,
// fps, transport (play/pause/loop/speed), and the registry of animation
// Curves. See API_REFERENCE.md for the committed stable surface.
//
// Design constraints:
//   - Pure JS, NO DOM. Views subscribe; the model never touches the DOM.
//   - Event-driven. TimelineModel and CurveStore extend EventTarget.
//     Every mutator carries an optional `source` token in the event
//     detail so a view can ignore the echo of its own edit.
//   - Persistence rides the workflow JSON via app.graph.extra.timeline
//     (debounced write on change; rehydrate on afterConfigureGraph).
//   - Studio-grade: bulletproof against background-tab dt spikes,
//     throwing third-party listeners, hostile serialized payloads, and
//     direct field tampering (the playback loop self-guards).
//
// Public singleton at `window.ComfyTimeline`:
//   {
//     apiVersion,            // semver string of THIS public surface
//     schemaVersion,         // integer; app.graph.extra serialization only
//     ready,                 // Promise<self>, resolves once bootstrapped
//     model,                 // default TimelineModel  (== timelines.default)
//     curves,                // global CurveStore
//     timelines,             // TimelineRegistry (named timelines)
//     Curve, CurveStore, TimelineModel, TimelineRegistry,
//   }
// ES consumers: `import { getTimeline } from './timeline_model.js'`.

import { app } from "/scripts/app.js";
import { sampleAt } from './sampler.js';

// Semver of the PUBLIC API surface (this object's shape, methods,
// events). Bump minor for additive changes, major for breaking ones.
const API_VERSION = "1.0.0";

// Integer version of the serialized app.graph.extra.timeline shape.
// Independent of API_VERSION — only load()/serialize() care.
const SCHEMA_VERSION = 1;

// Debounce window for writing model state into app.graph.extra.
const PERSIST_DEBOUNCE_MS = 250;

// Largest playback step we trust from one rAF tick. requestAnimationFrame
// pauses in background tabs, so on resume `dt` can be many seconds —
// without a cap the playhead teleports. 0.25s ≈ a brief hitch; anything
// longer is treated as a stall, not elapsed playback time.
const MAX_TICK_DT = 0.25;


// ---- Curve ---------------------------------------------------------
//
// One animation curve: ordered keyframes plus the sampling math. Keys
// are `{ frame, value, in_type, out_type, in_slope?, out_slope? }` in
// ABSOLUTE coordinates — the same shape the editor persists and the
// Python sampler reads. Sampling delegates to sampler.js so the model,
// the renderer, and Python's _sample_curve all agree.
export class Curve {
  constructor(keys = []) {
    this.keys = Curve.normalize(keys);
  }

  // Coerce numeric, drop malformed, DEDUPE by rounded frame (last wins
  // — matching addKey), sort by frame. Returns a fresh array.
  static normalize(keys) {
    if (!Array.isArray(keys)) return [];
    const byFrame = new Map();
    for (const k of keys) {
      if (!k || !Number.isFinite(+k.frame) || !Number.isFinite(+k.value)) continue;
      const out = { ...k, frame: +k.frame, value: +k.value };
      if (k.in_slope !== undefined) out.in_slope = +k.in_slope;
      if (k.out_slope !== undefined) out.out_slope = +k.out_slope;
      byFrame.set(Math.round(out.frame), out);
    }
    return [...byFrame.values()].sort((a, b) => a.frame - b.frame);
  }

  setKeys(keys) {
    this.keys = Curve.normalize(keys);
    return this;
  }

  sample(frame) {
    return sampleAt(this.keys, frame);
  }

  addKey(key) {
    const f = Math.round(+key.frame);
    const entry = { in_type: 'auto', out_type: 'auto', ...key, frame: f, value: +key.value };
    const idx = this.keys.findIndex((k) => Math.round(k.frame) === f);
    if (idx >= 0) this.keys[idx] = entry;
    else {
      this.keys.push(entry);
      this.keys.sort((a, b) => a.frame - b.frame);
    }
    return entry;
  }

  removeKey(frame) {
    const f = Math.round(frame);
    const before = this.keys.length;
    this.keys = this.keys.filter((k) => Math.round(k.frame) !== f);
    return this.keys.length !== before;
  }

  // Move the key at `fromFrame` to `toFrame`. Drops any OTHER key
  // already sitting on the target frame (collision = replace), then
  // re-sorts. Returns the moved key or null.
  moveKey(fromFrame, toFrame, newValue) {
    const f = Math.round(fromFrame);
    const k = this.keys.find((kk) => Math.round(kk.frame) === f);
    if (!k) return null;
    const target = Math.round(toFrame);
    this.keys = this.keys.filter((kk) => kk === k || Math.round(kk.frame) !== target);
    k.frame = target;
    if (Number.isFinite(+newValue)) k.value = +newValue;
    this.keys.sort((a, b) => a.frame - b.frame);
    return k;
  }

  get frameRange() {
    if (this.keys.length === 0) return null;
    return [this.keys[0].frame, this.keys[this.keys.length - 1].frame];
  }
}


// ---- CurveStore ----------------------------------------------------
//
// Registry mapping a stable curveId (the authoring node's LiteGraph id)
// to a Curve. Emits 'change' { curveId } on register/unregister/touch.
export class CurveStore extends EventTarget {
  constructor() {
    super();
    this._curves = new Map();
  }

  register(curveId, curve) {
    this._curves.set(curveId, curve);
    this._emit(curveId);
    return curve;
  }

  unregister(curveId) {
    if (this._curves.delete(curveId)) this._emit(curveId);
  }

  get(curveId) { return this._curves.get(curveId); }
  has(curveId) { return this._curves.has(curveId); }
  ids() { return [...this._curves.keys()]; }
  entries() { return [...this._curves.entries()]; }
  forEach(fn) { this._curves.forEach(fn); }
  get size() { return this._curves.size; }

  clear() {
    const ids = this.ids();
    this._curves.clear();
    for (const id of ids) this._emit(id);
  }

  // Re-publish after the author mutated a registered Curve's keys in
  // place (the store holds the same reference).
  touch(curveId) {
    if (this._curves.has(curveId)) this._emit(curveId);
  }

  // Drop curves whose id isn't in `validIds` (a Set/array). Safety net
  // for nodes that were removed without unregistering (e.g. bulk graph
  // clear). Returns the number pruned.
  prune(validIds) {
    const valid = validIds instanceof Set ? validIds : new Set(validIds);
    let n = 0;
    for (const id of this.ids()) {
      if (!valid.has(id)) { this._curves.delete(id); this._emit(id); n++; }
    }
    return n;
  }

  // Sorted, de-duplicated union of key frames across all curves, or a
  // subset when `curveIds` is given. The merged keyframe ticks the bar
  // draws — promoted public so third parties don't reimplement it.
  mergedFrames({ curveIds } = {}) {
    const want = curveIds ? (curveIds instanceof Set ? curveIds : new Set(curveIds)) : null;
    const frames = new Set();
    for (const [id, curve] of this._curves) {
      if (want && !want.has(id)) continue;
      for (const k of curve.keys) frames.add(Math.round(k.frame));
    }
    return [...frames].sort((a, b) => a - b);
  }

  _emit(curveId) {
    this.dispatchEvent(new CustomEvent('change', { detail: { curveId } }));
  }
}


// ---- TimelineModel -------------------------------------------------
//
// Maya-style global time state. anim range [animStart, animEnd] = full
// authored extent; play range [playStart, playEnd] = visible/scrubbable
// window transport loops over. Plus playhead, fps, transport.
//
// Events (CustomEvent; detail includes the originating `source` token):
//   'frame' { frame, source }
//   'range' { which:'anim'|'play', animStart, animEnd, playStart, playEnd, source }
//   'fps'   { fps, source }
//   'play'  { playing, source }
//   'loop'  { loop, source }
export class TimelineModel extends EventTarget {
  constructor(name = 'default') {
    super();
    this.name = name;
    this.currentFrame = 0;
    this.animStart = 0;
    this.animEnd = 100;
    this.playStart = 0;
    this.playEnd = 100;
    this.fps = 24;
    this.playing = false;
    this.loop = true;
    this.playbackSpeed = 1.0;

    this._playFrame = 0;
    this._lastTs = null;
    this._rafHandle = null;
    this._tick = this._tick.bind(this);
  }

  // ---- derived (read-only helpers) -------------------------------

  get duration() { return this.playEnd - this.playStart + 1; }       // inclusive
  get animDuration() { return this.animEnd - this.animStart + 1; }
  // 0..1 position of the playhead within the play range.
  get progress() {
    const span = this.playEnd - this.playStart;
    return span > 0 ? (this.currentFrame - this.playStart) / span : 0;
  }
  isFrameInPlayRange(f) { return f >= this.playStart && f <= this.playEnd; }
  isFrameInAnimRange(f) { return f >= this.animStart && f <= this.animEnd; }
  clampToPlayRange(f) { return Math.max(this.playStart, Math.min(this.playEnd, f)); }
  clampToAnimRange(f) { return Math.max(this.animStart, Math.min(this.animEnd, f)); }
  // fps conversions (seconds since playStart <-> frame).
  timeAtFrame(f) { return this.fps > 0 ? (f - this.playStart) / this.fps : 0; }
  frameAtTime(s) { return Math.round(this.playStart + s * this.fps); }

  // Plain read-side state snapshot (includes `playing`, which serialize
  // deliberately omits). The documented way to read current state.
  snapshot() {
    return {
      currentFrame: this.currentFrame,
      animStart: this.animStart, animEnd: this.animEnd,
      playStart: this.playStart, playEnd: this.playEnd,
      fps: this.fps, playing: this.playing, loop: this.loop,
      playbackSpeed: this.playbackSpeed,
    };
  }

  // ---- playhead --------------------------------------------------

  setCurrentFrame(frame, source) {
    const f = Math.round(Number(frame));
    if (!Number.isFinite(f)) return;
    // Rebase the fractional playhead so an external scrub takes effect
    // even mid-playback — except the loop's own 'playback' updates,
    // which must preserve sub-frame accumulation. Done BEFORE the
    // unchanged-frame early-return so a scrub onto the current integer
    // frame still re-pins the sub-frame position.
    if (source !== 'playback') this._playFrame = f;
    if (f === this.currentFrame) return;
    this.currentFrame = f;
    this._emit('frame', { frame: f, source });
  }

  // ---- ranges ----------------------------------------------------

  setAnimRange(start, end, source) {
    let s = Math.round(Number(start));
    let e = Math.round(Number(end));
    if (!Number.isFinite(s) || !Number.isFinite(e)) return;
    if (e < s) [s, e] = [e, s];
    this.animStart = s;
    this.animEnd = e;
    this.playStart = Math.min(Math.max(this.playStart, s), e);
    this.playEnd = Math.max(Math.min(this.playEnd, e), this.playStart);
    this._emitRange('anim', source);
  }

  setPlayRange(start, end, source) {
    let s = Math.round(Number(start));
    let e = Math.round(Number(end));
    if (!Number.isFinite(s) || !Number.isFinite(e)) return;
    if (e < s) [s, e] = [e, s];
    this.playStart = Math.min(Math.max(s, this.animStart), this.animEnd);
    this.playEnd = Math.max(Math.min(e, this.animEnd), this.playStart);
    this._emitRange('play', source);
  }

  setFps(fps, source) {
    const n = Number(fps);
    if (!Number.isFinite(n) || n <= 0 || n === this.fps) return;
    this.fps = n;
    this._emit('fps', { fps: n, source });
  }

  setLoop(loop, source) {
    const b = !!loop;
    if (b === this.loop) return;
    this.loop = b;
    this._emit('loop', { loop: b, source });
  }

  setPlaybackSpeed(speed, source) {
    const n = Number(speed);
    if (!Number.isFinite(n) || n <= 0 || n === this.playbackSpeed) return;
    this.playbackSpeed = n;
    this._emit('fps', { fps: this.fps, speed: n, source });
  }

  // ---- transport -------------------------------------------------

  play(source) {
    if (this.playing) return;
    this.playing = true;
    this._playFrame = this.currentFrame;
    // One-shot replay: if paused exactly at/after the end with loop off,
    // restart from the beginning so play() isn't a no-op.
    if (!this.loop && this._playFrame >= this.playEnd) this._playFrame = this.playStart;
    this._lastTs = null;
    this._emit('play', { playing: true, source });
    if (typeof requestAnimationFrame === 'function') {
      this._rafHandle = requestAnimationFrame(this._tick);
    }
  }

  pause(source) {
    if (!this.playing) return;
    this.playing = false;
    if (this._rafHandle != null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this._rafHandle);
    }
    this._rafHandle = null;
    this._lastTs = null;
    this._emit('play', { playing: false, source });
  }

  togglePlay(source) {
    if (this.playing) this.pause(source);
    else this.play(source);
  }

  step(delta, source) {
    const span = this.playEnd - this.playStart + 1;
    if (span <= 0) { this.setCurrentFrame(this.currentFrame + delta, source); return; }
    let f = this.currentFrame + delta;
    const off = ((f - this.playStart) % span + span) % span;
    f = this.playStart + off;
    this.setCurrentFrame(f, source);
  }

  goToStart(source) { this.setCurrentFrame(this.playStart, source); }
  goToEnd(source) { this.setCurrentFrame(this.playEnd, source); }

  // Reset to defaults (new-workflow lifecycle). Pauses first.
  reset(source) {
    this.pause(source);
    this.setAnimRange(0, 100, source);
    this.setPlayRange(0, 100, source);
    this.setFps(24, source);
    this.setLoop(true, source);
    this.setCurrentFrame(0, source);
  }

  _tick(ts) {
    if (!this.playing) return;
    // Reschedule FIRST so a throwing subscriber in the 'frame' emit
    // below can't unwind past this line and silently kill playback.
    if (typeof requestAnimationFrame === 'function') {
      this._rafHandle = requestAnimationFrame(this._tick);
    }
    if (this._lastTs == null) this._lastTs = ts;
    // Clamp dt: background-tab resume produces a huge gap we must not
    // treat as elapsed playback time (see MAX_TICK_DT).
    const dt = Math.min(Math.max(0, (ts - this._lastTs) / 1000), MAX_TICK_DT);
    this._lastTs = ts;

    const lo = this.playStart;
    const hi = this.playEnd;
    const span = hi - lo + 1;
    // Defensive: if the range got inverted (direct field tamper) or fps
    // went non-positive, stop rather than spin/teleport.
    if (span <= 0 || !(this.fps > 0)) { this.pause('playback'); return; }

    this._playFrame += dt * this.fps * this.playbackSpeed;

    if (this._playFrame > hi) {
      if (this.loop) {
        this._playFrame = lo + ((this._playFrame - lo) % span);
      } else {
        this._playFrame = hi;
        this.setCurrentFrame(Math.floor(this._playFrame), 'playback');
        this.pause('playback');
        return;
      }
    }
    this.setCurrentFrame(Math.floor(this._playFrame), 'playback');
  }

  // ---- persistence ----------------------------------------------

  serialize() {
    return {
      schemaVersion: SCHEMA_VERSION,
      version: SCHEMA_VERSION,            // back-compat alias
      currentFrame: this.currentFrame,
      animStart: this.animStart, animEnd: this.animEnd,
      playStart: this.playStart, playEnd: this.playEnd,
      fps: this.fps, loop: this.loop, playbackSpeed: this.playbackSpeed,
    };
  }

  // Apply a serialized snapshot. Tagged source 'load' so persistence
  // skips the rehydrate (no write-back). Version-guarded and tolerant
  // of partial/hostile payloads; only emits 'range' for an axis that
  // actually changed.
  load(data) {
    if (!data || typeof data !== 'object') return;
    const sv = Number(data.schemaVersion ?? data.version);
    if (Number.isFinite(sv) && sv > SCHEMA_VERSION) {
      console.warn(
        `[ComfyTimeline] saved timeline schemaVersion ${sv} is newer than `
        + `this build (${SCHEMA_VERSION}); loading best-effort.`,
      );
    }
    const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback);

    const animStart = num(data.animStart, this.animStart);
    const animEnd = num(data.animEnd, this.animEnd);
    const playStart = num(data.playStart, this.playStart);
    const playEnd = num(data.playEnd, this.playEnd);
    const nAnimStart = Math.min(animStart, animEnd);
    const nAnimEnd = Math.max(animStart, animEnd);
    const animChanged = nAnimStart !== this.animStart || nAnimEnd !== this.animEnd;
    this.animStart = nAnimStart;
    this.animEnd = nAnimEnd;
    const nPlayStart = Math.min(Math.max(Math.min(playStart, playEnd), this.animStart), this.animEnd);
    const nPlayEnd = Math.max(Math.min(Math.max(playStart, playEnd), this.animEnd), nPlayStart);
    const playChanged = nPlayStart !== this.playStart || nPlayEnd !== this.playEnd;
    this.playStart = nPlayStart;
    this.playEnd = nPlayEnd;
    if (animChanged) this._emitRange('anim', 'load');
    if (playChanged) this._emitRange('play', 'load');

    const speed = num(data.playbackSpeed, this.playbackSpeed);
    if (speed > 0) this.playbackSpeed = speed;

    const fps = num(data.fps, this.fps);
    if (fps > 0 && fps !== this.fps) {
      this.fps = fps;
      this._emit('fps', { fps, source: 'load' });
    }

    if (data.loop !== undefined) {
      const b = !!data.loop;
      if (b !== this.loop) { this.loop = b; this._emit('loop', { loop: b, source: 'load' }); }
    }

    // Clamp the loaded playhead into the anim range — a stale or hostile
    // saved currentFrame must not place the playhead outside the
    // authored extent (ranges above are already sanitized; the frame
    // wasn't).
    const frame = this.clampToAnimRange(Math.round(num(data.currentFrame, this.currentFrame)));
    if (frame !== this.currentFrame) {
      this.currentFrame = frame;
      this._playFrame = frame;
      this._emit('frame', { frame, source: 'load' });
    }
  }

  // ---- subscription convenience ----------------------------------

  // subscribe('frame', cb) or subscribe(['frame','range'], cb) → an
  // unsubscribe function. Less leak-prone than raw addEventListener for
  // consumers (one call to tear down all of them).
  subscribe(events, cb) {
    const list = Array.isArray(events) ? events : [events];
    for (const ev of list) this.addEventListener(ev, cb);
    return () => { for (const ev of list) this.removeEventListener(ev, cb); };
  }

  // ---- internals -------------------------------------------------

  _emit(type, detail) {
    // EventTarget isolates per-listener exceptions to window.onerror and
    // still dispatches to the rest, so one bad subscriber can't break
    // the others. (The playback loop additionally reschedules before
    // emitting, so a throw can't stall transport.)
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  _emitRange(which, source) {
    this._emit('range', {
      which,
      animStart: this.animStart, animEnd: this.animEnd,
      playStart: this.playStart, playEnd: this.playEnd,
      source,
    });
  }
}


// ---- TimelineRegistry ----------------------------------------------
//
// Named timelines. Most workflows use the single `default`; advanced
// studio graphs can spin up per-shot/per-subgraph timelines without
// forking the standard. `window.ComfyTimeline.model` aliases
// `timelines.default`.
export class TimelineRegistry {
  constructor() {
    this._timelines = new Map();
    this._default = this.getOrCreate('default');
  }

  get default() { return this._default; }
  has(name) { return this._timelines.has(name); }
  get(name) { return this._timelines.get(name); }
  names() { return [...this._timelines.keys()]; }
  entries() { return [...this._timelines.entries()]; }

  getOrCreate(name) {
    let t = this._timelines.get(name);
    if (!t) { t = new TimelineModel(name); this._timelines.set(name, t); }
    return t;
  }
}


// ---- singleton bootstrap + persistence wiring ----------------------

function _bootstrap() {
  if (window.ComfyTimeline) return window.ComfyTimeline;

  const timelines = new TimelineRegistry();
  const model = timelines.default;
  const curves = new CurveStore();
  const api = {
    apiVersion: API_VERSION,
    schemaVersion: SCHEMA_VERSION,
    version: SCHEMA_VERSION,        // back-compat alias of schemaVersion
    model,
    curves,
    timelines,
    Curve,
    CurveStore,
    TimelineModel,
    TimelineRegistry,
  };
  // Resolves immediately — consumers that load before this module exists
  // should feature-detect `window.ComfyTimeline` in their own setup()
  // (which runs after all extensions register).
  api.ready = Promise.resolve(api);
  window.ComfyTimeline = api;

  _wirePersistence(api);
  return api;
}

// Debounced write of the default timeline into app.graph.extra.timeline,
// plus rehydrate + curve-prune on the afterConfigureGraph hook.
function _wirePersistence(api) {
  const { model, curves } = api;
  let timer = null;

  const write = () => {
    try {
      const g = app.graph;
      if (!g) return;
      if (!g.extra) g.extra = {};
      g.extra.timeline = model.serialize();
    } catch (e) {
      console.error('[ComfyTimeline] persist write failed', e);
    }
  };

  const schedule = (e) => {
    if (e?.detail?.source === 'load') return;   // don't echo a rehydrate
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; write(); }, PERSIST_DEBOUNCE_MS);
  };

  for (const ev of ['frame', 'range', 'fps', 'loop']) {
    model.addEventListener(ev, schedule);
  }

  try {
    app.registerExtension({
      name: 'ComfyTimeline.Persistence',
      afterConfigureGraph() {
        try {
          // Pause across a graph load so a playing transport doesn't
          // advance against freshly-loaded ranges.
          if (model.playing) model.pause('load');
          const data = app.graph?.extra?.timeline;
          if (data) model.load(data);
          // Prune curves for nodes that no longer exist (bulk clear /
          // load left stale registrations).
          const nodes = app.graph?._nodes;
          if (Array.isArray(nodes)) {
            curves.prune(new Set(nodes.map((n) => n.id)));
          }
        } catch (e) {
          console.error('[ComfyTimeline] rehydrate failed', e);
        }
      },
    });
  } catch (e) {
    console.error('[ComfyTimeline] could not register persistence extension', e);
  }
}

const ComfyTimeline = _bootstrap();

export function getTimeline() {
  return window.ComfyTimeline || _bootstrap();
}

export default ComfyTimeline;
