// TimelineAnimation curve editor — node-hosted 2D Graph-Editor view.
//
// Global-timeline refactor: this node no longer owns a scrub strip or
// any cross-node registry. It is now a CurveStore author + a model
// subscriber:
//   - registers its curve in window.ComfyTimeline.curves (keyed by
//     node id) so the global bar shows its keys as merged ticks;
//   - reads the playhead (currentFrame) and the anim range from the
//     shared TimelineModel and mirrors them into its hidden
//     start_frame / end_frame / current_frame widgets so Python
//     execute() reads them exactly as before;
//   - keeps the full 2D curve editing (pan/zoom/select/key drag/
//     tangents) in interaction.js + canvas_renderer.js.
// Scrubbing + range editing happen on the global bar (global_timeline.js).

import { app } from "/scripts/app.js";
import { chainCallback } from './shared.js';
import { getTimeline, Curve } from './timeline_model.js';
import { CanvasRenderer } from './canvas_renderer.js';
import { Interaction } from './interaction.js';
import { sampleAt } from './sampler.js';

const TANGENT_TYPES = new Set(['auto', 'spline', 'linear', 'stepped', 'flat', 'fixed']);

const EDITOR_STYLE_TAG_ID = 'timelineanim-editor-style';
function ensureEditorStyles() {
  if (document.head.querySelector(`#${EDITOR_STYLE_TAG_ID}`)) return;
  const style = document.createElement('style');
  style.id = EDITOR_STYLE_TAG_ID;
  style.textContent = `
    .timelineanim-context-menu {
      position: absolute;
      background: #202020;
      color: #ddd;
      border: 1px solid #444;
      box-shadow: 0 6px 12px rgba(0, 0, 0, 0.5);
      font: 12px monospace;
      padding: 4px 0;
      z-index: 10000;
      min-width: 120px;
    }
    .timelineanim-context-menu .menu-section {
      padding: 2px 10px;
      font-size: 10px;
      color: #888;
      text-transform: uppercase;
    }
    .timelineanim-context-menu a {
      display: block;
      padding: 4px 14px;
      color: #ddd;
      text-decoration: none;
      cursor: pointer;
    }
    .timelineanim-context-menu a:hover {
      background: #444;
      color: #fff;
    }
  `;
  document.head.appendChild(style);
}
ensureEditorStyles();


app.registerExtension({
  name: 'TimelineAnimation',

  nodeCreated(node) {
    if (node.comfyClass !== 'TimelineAnimation') return;

    // keys_store is a JSON blob the JS owns. start/end/current are
    // driven by the global timeline model and read by Python — the
    // user edits them on the global bar, not on the node — so all four
    // are hidden from the node header.
    const hideWidget = (name) => {
      const w = node.widgets?.find((x) => x.name === name);
      if (w) {
        w.type = 'hidden';
        w.hidden = true;
        w.computeSize = () => [0, -4];
      }
    };
    hideWidget('keys_store');
    hideWidget('start_frame');
    hideWidget('end_frame');
    hideWidget('current_frame');

    // ``Build from Input`` — rebuilds keys_store from the values echoed
    // by Python execute (``baked_keys``). No-op until the workflow has
    // run with the baked_keys slot wired.
    node.addWidget('button', 'Build from Input', null, () => {
      node.timelineEditor?._buildFromInput();
    });

    const host = document.createElement('div');
    host.className = 'timelineanim-host';

    // Floor — the curve editor needs a usable interactive area; 50px
    // (the ComfyUI default) is unusable. Still growable above.
    node.timelineWidget = node.addDOMWidget(
      node.comfyClass,
      'TimelineAnimationWidget',
      host,
      {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 320,
      },
    );

    node.setSize([820, 520]);

    try {
      node.timelineEditor = new TimelineAnimationEditor(node);
    } catch (e) {
      console.error('TimelineAnimation init failed:', e);
    }

    // Workflow-load path: ComfyUI deserializes widget values AFTER
    // nodeCreated, so reconstruct on onConfigure to pick up the saved
    // keys_store. _dispose unsubscribes the prior instance's model
    // listeners + unregisters its curve so the replacement is clean.
    chainCallback(node, 'onConfigure', function () {
      this.timelineEditor?._dispose?.();
      try {
        this.timelineEditor = new TimelineAnimationEditor(this);
      } catch (e) {
        console.error('TimelineAnimation reconfigure failed:', e);
      }
    });

    chainCallback(node, 'onResize', function () {
      requestAnimationFrame(() => this.timelineEditor?._syncCanvasSize());
    });

    // Capture the Python execute()'s ``ui={baked_keys:[...]}`` echo so
    // ``Build from Input`` can rebuild keys without re-running.
    chainCallback(node, 'onExecuted', function (message) {
      const keys = message?.baked_keys;
      const startEcho = message?.baked_start_frame?.[0];
      if (Array.isArray(keys) && keys.length > 0) {
        this._bakedKeysCache = {
          values: keys.map((v) => Number(v)),
          startFrame: Number.isFinite(startEcho) ? startEcho : null,
        };
      }
    });

    // Tear down on graph removal — unsubscribe model, unregister curve,
    // drop the document keydown listener interaction.js installed.
    chainCallback(node, 'onRemoved', function () {
      this.timelineEditor?._dispose?.();
    });
  },
});


class TimelineAnimationEditor {
  constructor(node) {
    this.node = node;
    const api = getTimeline();
    this.model = api.model;
    this.curves = api.curves;

    this.keysStoreWidget    = node.widgets.find((w) => w.name === 'keys_store');
    this.startFrameWidget   = node.widgets.find((w) => w.name === 'start_frame');
    this.endFrameWidget     = node.widgets.find((w) => w.name === 'end_frame');
    this.currentFrameWidget = node.widgets.find((w) => w.name === 'current_frame');
    this.minValueWidget     = node.widgets.find((w) => w.name === 'min_value');
    this.maxValueWidget     = node.widgets.find((w) => w.name === 'max_value');

    // Range + playhead now come from the global model. Mirror the
    // current model state into the editor and into the hidden widgets
    // Python execute() reads.
    this.startFrame   = this.model.animStart;
    this.endFrame     = this.model.animEnd;
    this.currentFrame = this.model.currentFrame;
    this._mirrorWidget(this.startFrameWidget, this.startFrame);
    this._mirrorWidget(this.endFrameWidget, this.endFrame);
    this._mirrorWidget(this.currentFrameWidget, this.currentFrame);

    this.minValue = this.minValueWidget?.value ?? 0.0;
    this.maxValue = this.maxValueWidget?.value ?? 1.0;

    this.curve = this._parseCurve(this.keysStoreWidget?.value);
    // Selection holds direct references to key objects in
    // ``this.curve.keys``; sorting preserves references so selection
    // survives drag-induced reorders.
    this.selection = new Set();
    this.marqueeRect = null;
    this.boxZoomRect = null;
    // Acquire resources (DOM, interaction listeners, model listeners,
    // curve registration) under a guard: if any step throws, tear down
    // whatever was set up so a partial build can't orphan its model/
    // document listeners on the singleton (which would leak the dead
    // editor on every failed reconfigure).
    try {
      this._buildDOM();
      if (!this._restoreView(this.curve.view)) {
        this._computeAutoFrameView();
      }
      this._render();
      this.interaction = new Interaction(this);
      this._wireWidgetCallbacks();
      this._registerCurve();
      this._subscribeModel();
      // Force a re-render after layout settles (ComfyUI's DOM widget
      // host can be unsized at construction time).
      requestAnimationFrame(() => this._render());
    } catch (e) {
      this._dispose();
      throw e;
    }
  }

  _mirrorWidget(widget, value) {
    if (widget) widget.value = value;
  }

  _parseCurve(json) {
    if (!json) return this._defaultCurve();
    try {
      const data = JSON.parse(json);
      const rawKeys = Array.isArray(data) ? data : data?.keys;
      if (!Array.isArray(rawKeys) || rawKeys.length === 0) return this._defaultCurve();
      const cleaned = rawKeys
        .filter((k) => k && Number.isFinite(+k.frame) && Number.isFinite(+k.value))
        .map((k) => {
          const entry = {
            frame: +k.frame,
            value: +k.value,
            in_type: TANGENT_TYPES.has(k.in_type) ? k.in_type : 'auto',
            out_type: TANGENT_TYPES.has(k.out_type) ? k.out_type : 'auto',
          };
          if (Number.isFinite(+k.in_slope))  entry.in_slope  = +k.in_slope;
          if (Number.isFinite(+k.out_slope)) entry.out_slope = +k.out_slope;
          return entry;
        })
        .sort((a, b) => a.frame - b.frame);
      if (cleaned.length === 0) return this._defaultCurve();
      return { keys: cleaned, view: data?.view ?? null };
    } catch (e) {
      console.warn('TimelineAnimation: keys_store unparseable, using default', e);
      return this._defaultCurve();
    }
  }

  _defaultCurve() {
    // Ramp from min_value at the anim-range start to max_value at the
    // anim-range end with auto tangents (2-key Catmull-Rom collapses to
    // linear). Mirrors Python's _default_keys.
    return {
      keys: [
        { frame: this.startFrame, value: this.minValue, in_type: 'auto', out_type: 'auto' },
        { frame: this.endFrame,   value: this.maxValue, in_type: 'auto', out_type: 'auto' },
      ],
      view: null,
    };
  }

  _buildDOM() {
    const host = this.node.timelineWidget.element;
    host.innerHTML = '';

    this.curveCanvas = document.createElement('canvas');
    this.curveCanvas.className = 'timelineanim-curve-canvas';
    this.curveCanvas.width = 800;
    this.curveCanvas.height = 400;

    host.appendChild(this.curveCanvas);

    this.renderer = new CanvasRenderer(this.curveCanvas);

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this._syncCanvasSize());
      this._resizeObserver.observe(this.curveCanvas);
    }
    queueMicrotask(() => this._syncCanvasSize());
  }

  _syncCanvasSize() {
    if (this._disposed) return;
    const r = this.curveCanvas.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const w = Math.max(1, Math.round(r.width));
      const h = Math.max(1, Math.round(r.height));
      if (w !== this.curveCanvas.width || h !== this.curveCanvas.height) {
        this.curveCanvas.width = w;
        this.curveCanvas.height = h;
        this._render();
      }
    }
  }

  _dispose() {
    this._disposed = true;
    if (this._rafHandle) {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
    this._renderScheduled = true;
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    this._unsubscribeModel();
    this._unregisterCurve();
    if (this.interaction) {
      this.interaction._hideContextMenu?.();
      this.interaction._detachDragListeners?.();
    }
    // interaction.js installs a document-level keydown listener stored
    // on the node; drop it so it doesn't pump into a detached editor.
    if (this.node?._timelineAnimKeyListener) {
      document.removeEventListener('keydown', this.node._timelineAnimKeyListener);
      this.node._timelineAnimKeyListener = null;
    }
  }

  _restoreView(view) {
    if (!view) return false;
    for (const key of ['frame_min', 'frame_max', 'value_min', 'value_max']) {
      const n = view[key];
      if (typeof n !== 'number' || !Number.isFinite(n)) return false;
    }
    if (view.frame_max <= view.frame_min) return false;
    if (view.value_max <= view.value_min) return false;
    this.view = {
      frame_min: view.frame_min,
      frame_max: view.frame_max,
      value_min: view.value_min,
      value_max: view.value_max,
    };
    return true;
  }

  _computeAutoFrameView() {
    const frames = this.curve.keys.map((k) => k.frame);
    const values = this.curve.keys.map((k) => k.value);
    const fmin = Math.min(...frames, this.startFrame);
    const fmax = Math.max(...frames, this.endFrame);
    const vmin = Math.min(...values, this.minValue);
    const vmax = Math.max(...values, this.maxValue);

    const fspan = Math.max(1, fmax - fmin);
    const vspan = Math.max(1e-4, vmax - vmin);
    const fpad = Math.max(1, fspan * 0.05);
    const vpad = vspan * 0.1;

    this.view = {
      frame_min: fmin - fpad,
      frame_max: fmax + fpad,
      value_min: vmin - vpad,
      value_max: vmax + vpad,
    };
  }

  _frameAll() {
    this._computeAutoFrameView();
    this._render();
    this._persist();
  }

  _persist() {
    if (!this.keysStoreWidget) return;
    const blob = JSON.stringify({
      keys: this.curve.keys,
      view: this.view,
    });
    this.keysStoreWidget.value = blob;
    this.curve.view = { ...this.view };
    // Publish the edited keys to the CurveStore so the global bar's
    // ticks repaint.
    this._syncCurveToStore();
  }

  // ---- CurveStore registration -----------------------------------

  _registerCurve() {
    this._storeCurve = new Curve(this.curve.keys);
    this.curves.register(this.node.id, this._storeCurve);
  }

  _syncCurveToStore() {
    if (!this._storeCurve) return;
    this._storeCurve.setKeys(this.curve.keys);
    this.curves.touch(this.node.id);
  }

  _unregisterCurve() {
    if (this._storeCurve) {
      this.curves.unregister(this.node.id);
      this._storeCurve = null;
    }
  }

  // ---- model subscription ----------------------------------------

  _subscribeModel() {
    this._onModelFrame = (e) => {
      this.currentFrame = e.detail.frame;
      this._mirrorWidget(this.currentFrameWidget, this.currentFrame);
      this._render();
    };
    this._onModelRange = (e) => {
      this.startFrame = e.detail.animStart;
      this.endFrame = e.detail.animEnd;
      this._mirrorWidget(this.startFrameWidget, this.startFrame);
      this._mirrorWidget(this.endFrameWidget, this.endFrame);
      this._render();
    };
    this.model.addEventListener('frame', this._onModelFrame);
    this.model.addEventListener('range', this._onModelRange);
  }

  _unsubscribeModel() {
    if (this._onModelFrame) this.model.removeEventListener('frame', this._onModelFrame);
    if (this._onModelRange) this.model.removeEventListener('range', this._onModelRange);
    this._onModelFrame = null;
    this._onModelRange = null;
  }

  // ---- render ----------------------------------------------------

  _render() {
    if (this._renderScheduled) return;
    this._renderScheduled = true;
    this._rafHandle = requestAnimationFrame(() => {
      this._rafHandle = null;
      if (this._disposed) return;
      this._renderScheduled = false;
      this._renderNow();
    });
  }

  _renderNow() {
    this.renderer.render({
      curve: this.curve,
      view: this.view,
      startFrame: this.startFrame,
      endFrame: this.endFrame,
      currentFrame: this.currentFrame,
      selection: this.selection,
      marqueeRect: this.marqueeRect,
      boxZoomRect: this.boxZoomRect,
    });
  }

  // ---- selection -------------------------------------------------

  _setSelection(keys) {
    this.selection = new Set(keys);
    this._render();
  }

  _toggleSelection(key) {
    if (this.selection.has(key)) this.selection.delete(key);
    else this.selection.add(key);
    this._render();
  }

  _addToSelection(key) {
    this.selection.add(key);
    this._render();
  }

  _clearSelection() {
    if (this.selection.size === 0) return;
    this.selection = new Set();
    this._render();
  }

  // ---- key insert / delete ---------------------------------------

  _sampleCurveAt(frame) {
    return sampleAt(this.curve.keys, frame);
  }

  _insertKeyAt(frame) {
    const intFrame = Math.round(frame);
    if (this.curve.keys.some((k) => Math.round(k.frame) === intFrame)) return null;
    const value = this._sampleCurveAt(intFrame);
    const newKey = { frame: intFrame, value, in_type: 'auto', out_type: 'auto' };
    this.curve.keys.push(newKey);
    this.curve.keys.sort((a, b) => a.frame - b.frame);
    this._setSelection([newKey]);
    this._persist();
    return newKey;
  }

  _buildFromInput() {
    const cache = this.node?._bakedKeysCache;
    if (!cache || !Array.isArray(cache.values) || cache.values.length === 0) {
      console.warn(
        'TimelineAnimation: no baked_keys cached. Wire the baked_keys '
        + 'input and queue the workflow once before clicking Build '
        + 'from Input.',
      );
      return;
    }
    const baseFrame = Number.isFinite(cache.startFrame)
      ? cache.startFrame
      : this.startFrame;
    const newKeys = cache.values.map((v, i) => ({
      frame: baseFrame + i,
      value: Number(v),
      in_type: 'linear',
      out_type: 'linear',
    }));
    this.curve.keys = newKeys;
    this.selection = new Set();
    this._computeAutoFrameView();
    this._render();
    this._persist();
  }

  _deleteSelected() {
    if (this.selection.size === 0) return;
    const remaining = this.curve.keys.filter((k) => !this.selection.has(k));
    if (remaining.length < 2) {
      console.warn(
        'TimelineAnimation: refusing to delete — would leave fewer than 2 keys.',
      );
      return;
    }
    this.curve.keys = remaining;
    this.selection = new Set();
    this._render();
    this._persist();
  }

  // ---- bar-driven key edits (dope-sheet on the global bar) --------
  //
  // The global Timeline bar renders this curve's keys as ticks and lets
  // the user retime (drag L/R) or delete them there. The bar finds this
  // editor by node id (== curveId in the CurveStore) and calls these so
  // the editor stays the single authority for the data, the 2D view, and
  // persistence. Moves are applied live (no persist) and committed once
  // on pointer-up via barCommit(); deletes commit immediately.

  hasKeyAtFrame(frame) {
    const f = Math.round(frame);
    return this.curve.keys.some((k) => Math.round(k.frame) === f);
  }

  // Move the key at fromFrame to toFrame, merging onto (replacing) any
  // key already on the target. Live: re-renders + re-syncs the store so
  // the bar ticks track, but does NOT persist. Returns true if it moved.
  barMoveKey(fromFrame, toFrame) {
    const from = Math.round(fromFrame);
    const to = Math.round(toFrame);
    if (from === to) return false;
    const k = this.curve.keys.find((kk) => Math.round(kk.frame) === from);
    if (!k) return false;
    this.curve.keys = this.curve.keys.filter(
      (kk) => kk === k || Math.round(kk.frame) !== to,
    );
    k.frame = to;
    this.curve.keys.sort((a, b) => a.frame - b.frame);
    this._render();
    this._syncCurveToStore();
    return true;
  }

  // Delete the key at frame, keeping the curve's minimum of 2 keys.
  // Commits immediately (a delete is a discrete action). Returns true
  // if a key was removed.
  barDeleteKey(frame) {
    const f = Math.round(frame);
    const remaining = this.curve.keys.filter((k) => Math.round(k.frame) !== f);
    if (remaining.length === this.curve.keys.length) return false;
    if (remaining.length < 2) return false;
    this.curve.keys = remaining;
    this.selection = new Set();
    this._render();
    this._persist();
    return true;
  }

  // Flush a run of live barMoveKey edits to keys_store + the store.
  barCommit() {
    this._persist();
  }

  // ---- widget callbacks (per-node value range only) ---------------

  _wireWidgetCallbacks() {
    // start/end/current are model-driven (hidden) — no callbacks. Only
    // the per-curve value range stays node-local.
    if (this.minValueWidget) {
      this.minValueWidget.callback = () => {
        this.minValue = this.minValueWidget.value;
        this._render();
      };
    }
    if (this.maxValueWidget) {
      this.maxValueWidget.callback = () => {
        this.maxValue = this.maxValueWidget.value;
        this._render();
      };
    }
  }
}
