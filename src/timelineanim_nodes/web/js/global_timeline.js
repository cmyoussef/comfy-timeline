// ComfyTimeline — global timeline bar (bottom-panel tab).
//
// This is a VIEW over the shared TimelineModel (timeline_model.js).
// It owns no frame state of its own: every interaction calls a model
// mutator, and every repaint reads model fields. The model singleton
// outlives this view — the bar mounts when the user opens the panel
// tab (`render(el)`) and tears down when the tab unmounts (`destroy`),
// so all DOM/listener lifecycle is scoped to that pair.
//
// Maya parity, two canvas rows:
//   - Ruler (time slider): spans the PLAY range [playStart, playEnd].
//     Shows frame ticks/labels, the playhead, and merged keyframe
//     ticks of the curves registered in the CurveStore. Click/drag
//     scrubs.
//   - Range slider: spans the ANIM range [animStart, animEnd] with a
//     draggable [playStart, playEnd] window. Drag the handles to
//     resize the visible range, drag the middle to slide it.
// Plus a transport row: go-to-start / step / play-pause / step /
// go-to-end / loop, fps, current-frame, anim-range and play-range
// numeric fields.

import { app } from "/scripts/app.js";
import { getTimeline } from './timeline_model.js';

const STYLE_HREF = new URL('../global_timeline.css', import.meta.url).href;
const STYLE_ID = 'comfy-timeline-bar-style';

// Token stamped on model mutations that originate from this bar, so
// the bar can skip clobbering an input the user is mid-edit on while
// still repainting the canvases.
const SRC = 'bar';

const TAB_ID = 'comfy-timeline';

// Colours (kept in JS because they're painted on canvas, not CSS).
const COL = {
  bg: '#1b1b1b',
  tick: 'rgba(255,255,255,0.14)',
  tickMajor: 'rgba(255,255,255,0.28)',
  label: 'rgba(255,255,255,0.6)',
  playhead: '#ffd54a',
  key: '#4a9eff',
  keySel: '#ffffff',
  rangeTrack: '#202020',
  rangeWindow: 'rgba(74,158,255,0.22)',
  rangeHandle: '#4a9eff',
};


function ensureStyles() {
  if (document.head.querySelector(`#${STYLE_ID}`)) return;
  const link = document.createElement('link');
  link.id = STYLE_ID;
  link.rel = 'stylesheet';
  link.href = STYLE_HREF;
  document.head.appendChild(link);
}


class GlobalTimelineBar {
  constructor(el) {
    const api = getTimeline();
    this.model = api.model;
    this.curves = api.curves;
    this.el = el;
    this._listeners = [];   // [target, type, fn] for teardown
    this._drag = null;      // active drag descriptor or null
    this._tickDrag = null;  // active keyframe-tick drag, or null
    this._selectedTickFrame = null;  // selected keyframe tick frame, or null

    this._build();
    this._subscribe();
    this._attachKeyHandlers();
    this._syncFields();
    this._scheduleDraw();
  }

  // ---- DOM construction ------------------------------------------

  _build() {
    this.el.classList.add('comfy-timeline-bar');
    this.el.innerHTML = '';

    // Transport row.
    const transport = document.createElement('div');
    transport.className = 'comfy-timeline-transport';

    const tGroup = document.createElement('div');
    tGroup.className = 'ctl-group';
    this.btnStart = this._btn('⏮', 'Go to play start', () => this._goto(this.model.playStart));
    this.btnStepBack = this._btn('‹', 'Step back', () => this.model.step(-1, SRC));
    this.btnPlay = this._btn('▶', 'Play / pause', () => this.model.togglePlay(SRC));
    this.btnPlay.classList.add('play-btn');
    this.btnStepFwd = this._btn('›', 'Step forward', () => this.model.step(1, SRC));
    this.btnEnd = this._btn('⏭', 'Go to play end', () => this._goto(this.model.playEnd));
    this.btnLoop = this._btn('⟳', 'Loop', () => this.model.setLoop(!this.model.loop, SRC));
    tGroup.append(this.btnStart, this.btnStepBack, this.btnPlay, this.btnStepFwd, this.btnEnd, this.btnLoop);

    const sep1 = document.createElement('div');
    sep1.className = 'comfy-timeline-sep';

    const fields = document.createElement('div');
    fields.className = 'ctl-group ctl-fields';
    this.fldFrame = this._field('Frame', (v) => this.model.setCurrentFrame(v, SRC));
    this.fldFps = this._field('FPS', (v) => this.model.setFps(v, SRC));
    // fps is a float in the model (NTSC rates like 23.976) — let the
    // field author fractional values, not just integer nudges.
    this.fldFps.input.step = '0.001';
    this.fldAnimStart = this._field('Anim', (v) => this.model.setAnimRange(v, this.model.animEnd, SRC), 'range-input');
    this.fldAnimEnd = this._field('–', (v) => this.model.setAnimRange(this.model.animStart, v, SRC), 'range-input');
    this.fldPlayStart = this._field('Play', (v) => this.model.setPlayRange(v, this.model.playEnd, SRC), 'range-input');
    this.fldPlayEnd = this._field('–', (v) => this.model.setPlayRange(this.model.playStart, v, SRC), 'range-input');
    fields.append(
      this.fldFrame.wrap, this.fldFps.wrap,
      this.fldAnimStart.wrap, this.fldAnimEnd.wrap,
      this.fldPlayStart.wrap, this.fldPlayEnd.wrap,
    );

    transport.append(tGroup, sep1, fields);

    // Ruler canvas (time slider over the play range).
    this.ruler = document.createElement('canvas');
    this.ruler.className = 'comfy-timeline-ruler';

    // Range slider canvas (play window over the anim range).
    this.range = document.createElement('canvas');
    this.range.className = 'comfy-timeline-range';

    this.el.append(transport, this.ruler, this.range);

    this.rulerCtx = this.ruler.getContext('2d');
    this.rangeCtx = this.range.getContext('2d');

    this._attachRulerHandlers();
    this._attachRangeHandlers();

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this._scheduleDraw());
      this._ro.observe(this.ruler);
      this._ro.observe(this.range);
    }
  }

  _btn(glyph, title, onClick) {
    const b = document.createElement('button');
    b.className = 'comfy-timeline-btn';
    b.type = 'button';
    b.textContent = glyph;
    b.title = title;
    this._on(b, 'click', onClick);
    return b;
  }

  // Returns { wrap, input }. `commit` receives the parsed integer on
  // change / Enter.
  _field(label, commit, extraClass) {
    const wrap = document.createElement('span');
    wrap.className = 'comfy-timeline-field';
    const lab = document.createElement('label');
    lab.textContent = label;
    const input = document.createElement('input');
    input.type = 'number';
    input.step = '1';
    if (extraClass) input.classList.add(extraClass);
    const fire = () => {
      const v = parseFloat(input.value);
      if (Number.isFinite(v)) commit(v);
    };
    this._on(input, 'change', fire);
    this._on(input, 'keydown', (e) => { if (e.key === 'Enter') { fire(); input.blur(); } });
    wrap.append(lab, input);
    return { wrap, input };
  }

  // ---- model subscription ----------------------------------------

  _subscribe() {
    this._onModel = (e) => {
      // Always repaint; only refresh fields the user isn't editing.
      // Guarded so a malformed event can't break the subscription.
      try {
        this._syncTransportButtons();
        this._syncFields();
        this._scheduleDraw();
      } catch (err) {
        console.error('[ComfyTimeline] bar model handler failed', err);
      }
    };
    for (const ev of ['frame', 'range', 'fps', 'play', 'loop']) {
      this.model.addEventListener(ev, this._onModel);
      this._listeners.push([this.model, ev, this._onModel]);
    }
    // Repaint keyframe ticks when a curve is registered / edited.
    this._onCurves = () => this._scheduleDraw();
    this.curves.addEventListener('change', this._onCurves);
    this._listeners.push([this.curves, 'change', this._onCurves]);
  }

  _on(target, type, fn, opts) {
    target.addEventListener(type, fn, opts);
    this._listeners.push([target, type, fn, opts]);
  }

  // ---- field / button sync ---------------------------------------

  _syncFields() {
    const m = this.model;
    this._set(this.fldFrame.input, m.currentFrame);
    this._set(this.fldFps.input, m.fps);
    this._set(this.fldAnimStart.input, m.animStart);
    this._set(this.fldAnimEnd.input, m.animEnd);
    this._set(this.fldPlayStart.input, m.playStart);
    this._set(this.fldPlayEnd.input, m.playEnd);
  }

  // Don't fight the user's cursor: skip inputs that are focused.
  _set(input, value) {
    if (document.activeElement === input) return;
    const s = String(value);
    if (input.value !== s) input.value = s;
  }

  _syncTransportButtons() {
    this.btnPlay.textContent = this.model.playing ? '⏸' : '▶';
    this.btnPlay.classList.toggle('active', this.model.playing);
    this.btnLoop.classList.toggle('active', this.model.loop);
  }

  _goto(frame) {
    this.model.setCurrentFrame(frame, SRC);
  }

  // ---- drawing ----------------------------------------------------

  _scheduleDraw() {
    if (this._drawScheduled) return;
    this._drawScheduled = true;
    this._rafHandle = requestAnimationFrame(() => {
      this._rafHandle = null;
      this._drawScheduled = false;
      if (this._destroyed) return;
      this._fitCanvas(this.ruler);
      this._fitCanvas(this.range);
      this._drawRuler();
      this._drawRange();
    });
  }

  // Match the canvas pixel buffer to its CSS box scaled by
  // devicePixelRatio (sharp on hi-DPI / 4K), then map the 2D context
  // back to CSS units via setTransform so all draw code works in
  // logical pixels. `_cssW`/`_cssH` carry the logical size the draw
  // methods use. (Setting canvas.width resets the transform, so apply
  // setTransform unconditionally after.)
  _fitCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1;
    const r = canvas.getBoundingClientRect();
    const cssW = Math.max(1, Math.round(r.width));
    const cssH = Math.max(1, Math.round(r.height));
    const bw = Math.round(cssW * dpr);
    const bh = Math.round(cssH * dpr);
    if (canvas.width !== bw) canvas.width = bw;
    if (canvas.height !== bh) canvas.height = bh;
    canvas._cssW = cssW;
    canvas._cssH = cssH;
    canvas.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  _drawRuler() {
    const ctx = this.rulerCtx;
    const w = this.ruler._cssW;
    const h = this.ruler._cssH;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COL.bg;
    ctx.fillRect(0, 0, w, h);

    const m = this.model;
    const lo = m.playStart;
    const hi = m.playEnd;
    const span = hi - lo;
    if (span <= 0) { this._drawPlayhead(ctx, w, h, 0.5); return; }

    const xOf = (f) => ((f - lo) / span) * w;

    // Ticks + labels.
    const step = niceFrameStep(span, Math.max(4, Math.floor(w / 70)));
    ctx.font = '9px monospace';
    ctx.textBaseline = 'top';
    for (let f = Math.ceil(lo / step) * step; f <= hi; f += step) {
      const x = Math.round(xOf(f)) + 0.5;
      ctx.strokeStyle = COL.tickMajor;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 8);
      ctx.stroke();
      ctx.fillStyle = COL.label;
      ctx.fillText(String(f), x + 2, 1);
    }

    // Merged keyframe ticks from the registered curves (those whose
    // authoring node is selected, else all). Drawn in the lower band.
    const tickFrames = this._keyframeTicks();
    if (tickFrames.length > 0) {
      for (const f of tickFrames) {
        if (f < lo || f > hi) continue;
        const x = Math.round(xOf(f)) + 0.5;
        const sel = (f === this._selectedTickFrame);
        ctx.strokeStyle = sel ? COL.keySel : COL.key;
        ctx.lineWidth = sel ? 2.5 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x, sel ? h - 14 : h - 10);
        ctx.lineTo(x, h - 1);
        ctx.stroke();
        if (sel) {
          ctx.fillStyle = COL.keySel;
          ctx.fillRect(x - 2.5, h - 16, 5, 4);
        }
      }
      ctx.lineWidth = 1;
    }

    this._drawPlayhead(ctx, w, h, (m.currentFrame - lo) / span);
  }

  _drawPlayhead(ctx, w, h, t) {
    const x = Math.max(0, Math.min(1, t)) * w;
    ctx.strokeStyle = COL.playhead;
    ctx.fillStyle = COL.playhead;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, h);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 5, 0);
    ctx.lineTo(x + 5, 0);
    ctx.lineTo(x, 7);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 1;
  }

  _drawRange() {
    const ctx = this.rangeCtx;
    const w = this.range._cssW;
    const h = this.range._cssH;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COL.rangeTrack;
    ctx.fillRect(0, 0, w, h);

    const m = this.model;
    const lo = m.animStart;
    const hi = m.animEnd;
    const span = hi - lo;
    if (span <= 0) return;
    const xOf = (f) => ((f - lo) / span) * w;

    const x0 = xOf(m.playStart);
    const x1 = xOf(m.playEnd);
    // Window.
    ctx.fillStyle = COL.rangeWindow;
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    // Handles.
    ctx.fillStyle = COL.rangeHandle;
    ctx.fillRect(Math.round(x0) - 1, 0, 3, h);
    ctx.fillRect(Math.round(x1) - 1, 0, 3, h);
    // Playhead marker on the range bar too (small).
    const px = xOf(m.currentFrame);
    ctx.strokeStyle = COL.playhead;
    ctx.beginPath();
    ctx.moveTo(Math.round(px) + 0.5, 0);
    ctx.lineTo(Math.round(px) + 0.5, h);
    ctx.stroke();
  }

  // Sorted union of key frames across the relevant curves. If any of
  // the curves' authoring nodes are selected on the canvas, merge only
  // those (Maya "merge ticks of selected"); otherwise all registered
  // curves. Delegates to the public CurveStore.mergedFrames().
  _keyframeTicks() {
    const selectedIds = this._selectedNodeIds();
    const selCurveIds = this.curves.ids().filter((id) => selectedIds.has(String(id)));
    const curveIds = selCurveIds.length > 0 ? selCurveIds : undefined;
    return this.curves.mergedFrames({ curveIds });
  }

  _selectedNodeIds() {
    const ids = new Set();
    try {
      const sel = app.canvas?.selected_nodes;
      if (sel) for (const id of Object.keys(sel)) ids.add(String(id));
    } catch { /* canvas not ready */ }
    return ids;
  }

  // ---- ruler scrub interaction -----------------------------------

  _rulerFrameAt(clientX) {
    const r = this.ruler.getBoundingClientRect();
    const t = (clientX - r.left) / Math.max(1, r.width);
    const m = this.model;
    const span = m.playEnd - m.playStart;
    return Math.round(m.playStart + Math.max(0, Math.min(1, t)) * span);
  }

  _attachRulerHandlers() {
    this._on(this.ruler, 'pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.ruler.setPointerCapture?.(e.pointerId);

      // A keyframe tick under the pointer (lower band) starts a dope-
      // sheet edit (select + drag-to-retime); anywhere else scrubs.
      const tickFrame = this._tickFrameAtPointer(e.clientX, e.clientY);
      if (tickFrame != null) {
        this._selectedTickFrame = tickFrame;
        this._tickDrag = {
          pointerId: e.pointerId,
          curFrame: tickFrame,
          curveIds: this._curvesWithKeyAt(tickFrame),
          moved: false,
        };
        this._scheduleDraw();
        return;
      }

      // Empty ruler: scrub, and clear any tick selection.
      this._selectedTickFrame = null;
      this._drag = { kind: 'scrub', pointerId: e.pointerId };
      this.model.setCurrentFrame(this._rulerFrameAt(e.clientX), SRC);
      this._scheduleDraw();
    });

    this._on(this.ruler, 'pointermove', (e) => {
      if (this._tickDrag) {
        const f = this._rulerFrameAt(e.clientX);   // snapped int, clamped to play range
        if (f !== this._tickDrag.curFrame) {
          this._tickDrag.moved = true;
          for (const id of this._tickDrag.curveIds) {
            this._editorFor(id)?.barMoveKey(this._tickDrag.curFrame, f);
          }
          this._tickDrag.curFrame = f;
          this._selectedTickFrame = f;
          this._scheduleDraw();
        }
        return;
      }
      if (this._drag?.kind === 'scrub') {
        this.model.setCurrentFrame(this._rulerFrameAt(e.clientX), SRC);
        return;
      }
      // Hover affordance: grab cursor over a draggable tick.
      this.ruler.style.cursor =
        this._tickFrameAtPointer(e.clientX, e.clientY) != null ? 'grab' : 'col-resize';
    });

    const end = (e) => {
      if (this._tickDrag) {
        if (this._tickDrag.moved) {
          for (const id of this._tickDrag.curveIds) this._editorFor(id)?.barCommit();
        }
        this.ruler.releasePointerCapture?.(e.pointerId);
        this._tickDrag = null;
        return;
      }
      if (this._drag?.kind === 'scrub') {
        this.ruler.releasePointerCapture?.(e.pointerId);
        this._drag = null;
      }
    };
    this._on(this.ruler, 'pointerup', end);
    this._on(this.ruler, 'pointercancel', end);
  }

  // Keyboard: Delete/Backspace removes the selected tick's keys (across
  // the relevant curves); Escape deselects. Document-level so it works
  // without focusing a specific element; gated on a live selection +
  // not typing in a field, and removed on destroy().
  _attachKeyHandlers() {
    this._onKeyDown = (e) => {
      if (this._selectedTickFrame == null) return;
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const f = this._selectedTickFrame;
        let any = false;
        for (const id of this._curvesWithKeyAt(f)) {
          if (this._editorFor(id)?.barDeleteKey(f)) any = true;
        }
        if (any) {
          this._selectedTickFrame = null;
          this._scheduleDraw();
          e.preventDefault();
        }
      } else if (e.key === 'Escape') {
        this._selectedTickFrame = null;
        this._scheduleDraw();
      }
    };
    this._on(document, 'keydown', this._onKeyDown);
  }

  // ---- dope-sheet helpers ----------------------------------------

  // The curve ids whose ticks the bar edits: the authoring nodes that
  // are selected on the canvas, else all registered curves.
  _relevantCurveIds() {
    const selectedIds = this._selectedNodeIds();
    const ids = this.curves.ids();
    const sel = ids.filter((id) => selectedIds.has(String(id)));
    return sel.length > 0 ? sel : ids;
  }

  // Relevant curve ids that actually have a key at (rounded) `frame`.
  _curvesWithKeyAt(frame) {
    const f = Math.round(frame);
    const out = [];
    for (const id of this._relevantCurveIds()) {
      const c = this.curves.get(id);
      if (c && c.keys.some((k) => Math.round(k.frame) === f)) out.push(id);
    }
    return out;
  }

  // The TimelineAnimation editor instance authoring `curveId` (== node
  // id), or null. The editor is the data authority for bar edits.
  _editorFor(curveId) {
    const node = app.graph?._nodes_by_id?.[curveId];
    return node?.timelineEditor || null;
  }

  // The keyframe tick frame under the pointer, or null. Ticks are only
  // grabbable in the lower band of the ruler and within ~4px of the
  // tick x; the upper band is reserved for scrubbing.
  _tickFrameAtPointer(clientX, clientY) {
    const r = this.ruler.getBoundingClientRect();
    const px = clientX - r.left;
    const py = clientY - r.top;
    if (py < r.height * 0.45) return null;
    const m = this.model;
    const span = m.playEnd - m.playStart;
    if (span <= 0) return null;
    const xOf = (f) => ((f - m.playStart) / span) * r.width;
    let best = null;
    let bestDist = 4;
    for (const f of this.curves.mergedFrames({ curveIds: this._relevantCurveIds() })) {
      if (f < m.playStart || f > m.playEnd) continue;
      const d = Math.abs(px - xOf(f));
      if (d <= bestDist) { best = f; bestDist = d; }
    }
    return best;
  }

  // ---- range slider interaction ----------------------------------

  _rangeFrameAt(clientX) {
    const r = this.range.getBoundingClientRect();
    const t = (clientX - r.left) / Math.max(1, r.width);
    const m = this.model;
    const span = m.animEnd - m.animStart;
    return Math.round(m.animStart + Math.max(0, Math.min(1, t)) * span);
  }

  _attachRangeHandlers() {
    const HANDLE_PX = 6;
    this._on(this.range, 'pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this.range.setPointerCapture?.(e.pointerId);
      const r = this.range.getBoundingClientRect();
      const m = this.model;
      const span = m.animEnd - m.animStart || 1;
      const xOf = (f) => ((f - m.animStart) / span) * r.width;
      const px = e.clientX - r.left;
      const x0 = xOf(m.playStart);
      const x1 = xOf(m.playEnd);
      let kind;
      if (Math.abs(x1 - x0) < 2 * HANDLE_PX) {
        // Collapsed/near-collapsed window: handles overlap. Pick by the
        // side of the click so BOTH edges stay grabbable (otherwise the
        // start handle always wins and the window can't be re-opened).
        kind = px < x0 ? 'rangeStart' : 'rangeEnd';
      } else if (Math.abs(px - x0) <= HANDLE_PX) kind = 'rangeStart';
      else if (Math.abs(px - x1) <= HANDLE_PX) kind = 'rangeEnd';
      else if (px > x0 && px < x1) kind = 'rangeMove';
      else kind = px < x0 ? 'rangeStart' : 'rangeEnd';   // outside: nearest edge
      this._drag = {
        kind,
        pointerId: e.pointerId,
        grabFrame: this._rangeFrameAt(e.clientX),
        startPlay: m.playStart,
        endPlay: m.playEnd,
      };
      if (kind === 'rangeStart') this.model.setPlayRange(this._rangeFrameAt(e.clientX), m.playEnd, SRC);
      else if (kind === 'rangeEnd') this.model.setPlayRange(m.playStart, this._rangeFrameAt(e.clientX), SRC);
    });
    this._on(this.range, 'pointermove', (e) => {
      const d = this._drag;
      if (!d || !d.kind.startsWith('range')) return;
      const m = this.model;
      if (d.kind === 'rangeStart') {
        this.model.setPlayRange(this._rangeFrameAt(e.clientX), m.playEnd, SRC);
      } else if (d.kind === 'rangeEnd') {
        this.model.setPlayRange(m.playStart, this._rangeFrameAt(e.clientX), SRC);
      } else if (d.kind === 'rangeMove') {
        const delta = this._rangeFrameAt(e.clientX) - d.grabFrame;
        const width = d.endPlay - d.startPlay;
        let s = d.startPlay + delta;
        let en = d.endPlay + delta;
        // Clamp the whole window inside the anim range, preserving width.
        if (s < m.animStart) { s = m.animStart; en = s + width; }
        if (en > m.animEnd) { en = m.animEnd; s = en - width; }
        this.model.setPlayRange(s, en, SRC);
      }
    });
    const end = (e) => {
      if (this._drag?.kind?.startsWith('range')) {
        this.range.releasePointerCapture?.(e.pointerId);
        this._drag = null;
      }
    };
    this._on(this.range, 'pointerup', end);
    this._on(this.range, 'pointercancel', end);
  }

  // ---- teardown ---------------------------------------------------

  destroy() {
    this._destroyed = true;
    if (this._rafHandle) cancelAnimationFrame(this._rafHandle);
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    for (const [t, ty, fn, opts] of this._listeners) {
      t.removeEventListener(ty, fn, opts);
    }
    this._listeners = [];
  }
}


// "Nice" integer step for ~`target` ruler labels across `span` frames.
function niceFrameStep(span, target) {
  const raw = Math.max(1, span / Math.max(1, target));
  const steps = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000];
  for (const s of steps) if (s >= raw) return s;
  return steps[steps.length - 1];
}


// Build the singleton model (idempotent) before the tab can render.
getTimeline();

// The panel mounts our tab when it becomes active (`render(el)`) and
// unmounts it via the tab's own `destroy()` (no element argument — it's
// an onUnmounted hook in the ExtensionSlot). Only one instance is live
// at a time (single active bottom-panel tab), so a module-level handle
// is enough to bridge render→destroy.
let activeBar = null;

app.registerExtension({
  name: 'ComfyTimeline.Bar',

  async setup() {
    ensureStyles();
  },

  // The bottom-panel tab. `type: 'custom'` → the panel calls render(el)
  // with a DOM element to populate and destroy() on unmount (verified
  // against the 1.43.18 frontend bundle's ExtensionSlot
  // mountCustomExtension path).
  bottomPanelTabs: [
    {
      id: TAB_ID,
      title: 'Timeline',
      type: 'custom',
      render: (el) => {
        ensureStyles();
        // Tear down any prior instance before re-mounting (the panel
        // recreates the element on each show).
        if (activeBar) activeBar.destroy();
        activeBar = new GlobalTimelineBar(el);
      },
      destroy: () => {
        if (activeBar) {
          activeBar.destroy();
          activeBar = null;
        }
      },
    },
  ],
});

export { GlobalTimelineBar };
