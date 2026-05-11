// Entry point — wires the TimelineAnimation Python node to a DOM
// widget hosting a 2D canvas curve view + a thin timeline strip.
// Pan/zoom/frame-all live in interaction.js; rendering in
// canvas_renderer.js; shared curve math in sampler.js. The cross-
// node registry, ``chainCallback``, and base host styles live in
// shared.js so the TimelineImageViewer can share them.

import { app } from "/scripts/app.js";
import { chainCallback } from './shared.js';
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

  // V3 lifecycle hook — fires once per node instance with the node
  // already constructed and its widgets populated. Replaces the
  // older ``beforeRegisterNodeDef`` + prototype.onNodeCreated
  // chainCallback dance, which is now reserved for prototype-level
  // patching.
  nodeCreated(node) {
    if (node.comfyClass !== 'TimelineAnimation') return;

    // keys_store is a JSON blob the JS owns; no value in showing
    // it as a raw string widget cluttering the node header.
    const keysStoreWidget = node.widgets.find((w) => w.name === 'keys_store');
    if (keysStoreWidget) keysStoreWidget.hidden = true;

    // ``Build from Input`` button — rebuilds keys_store from the
    // values echoed by the Python execute (see ``baked_keys`` input
    // + ``ui={...}`` payload). Stays a no-op until the workflow has
    // run with the baked_keys slot wired. LiteGraph routes button
    // widgets through the node header alongside the schema-defined
    // widgets, no DOM layout work required.
    node.addWidget(
      'button',
      'Build from Input',
      null,
      () => {
        const editor = node.timelineEditor;
        if (!editor) return;
        editor._buildFromInput();
      },
    );

    const host = document.createElement('div');
    host.className = 'timelineanim-host';

    // Widget height tracked as a closure variable, mutated only by
    // the user's resize gesture (node.onResize). getHeight returns
    // it as-is — stable across paint passes, no feedback loop with
    // the layout engine. Editor has more widgets (5 number + 1
    // button) than the viewer so we reserve more vertical space.
    const EDITOR_RESERVED = 180;  // header + 5 widget rows + button row
    const EDITOR_MIN_H = 220;
    let widgetHeight = 460;

    node.timelineWidget = node.addDOMWidget(
      node.comfyClass,
      'TimelineAnimationWidget',
      host,
      {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => EDITOR_MIN_H,
        getHeight: () => widgetHeight,
      },
    );

    node.setSize([820, 600]);

    // Drive widgetHeight + canvases from the node's real size. One-
    // way flow: node.size → widget → canvas. getHeight reads a plain
    // variable, never node.size, so there's no circular dependency.
    const origOnResize = node.onResize;
    node.onResize = function (size) {
      if (origOnResize) origOnResize.call(this, size);
      const next = Math.max(EDITOR_MIN_H, (size?.[1] ?? 460) - EDITOR_RESERVED);
      if (next !== widgetHeight) {
        widgetHeight = next;
        if (this.timelineWidget) this.timelineWidget.computedHeight = next;
      }
      requestAnimationFrame(() => {
        this.timelineEditor?._syncCanvasSize();
      });
    };
    if (typeof node.onResize === 'function') {
      node.onResize(node.size);
    }

    // Construct synchronously (matches FPT_VisualCrop /
    // FPT_PointTracker pattern). Schema widgets are populated on
    // node.widgets before nodeCreated fires; the DOM widget host
    // is already attached. Constructing here means freshly-added
    // nodes get their canvas immediately — onConfigure only fires
    // for workflow-loaded or duplicated nodes.
    try {
      node.timelineEditor = new TimelineAnimationEditor(node);
    } catch (e) {
      console.error('TimelineAnimation init failed:', e);
    }

    // Workflow-load path: ComfyUI deserializes widget values AFTER
    // nodeCreated, so the initial constructor used defaults.
    // Reconstruct on onConfigure to pick up the saved keys_store /
    // start_frame / end_frame. Listeners stored on the node
    // (_timelineAnimListener, _timelineAnimKeyListener) are
    // replaced by the new instance's setup methods; the prior
    // instance's ResizeObserver + drag listeners are cleared via
    // _dispose so they don't keep observing the orphan.
    chainCallback(node, 'onConfigure', function () {
      if (this.timelineEditor?._dispose) {
        this.timelineEditor._dispose();
      }
      try {
        this.timelineEditor = new TimelineAnimationEditor(this);
      } catch (e) {
        console.error('TimelineAnimation reconfigure failed:', e);
      }
    });

    // Capture the Python execute()'s ``ui={baked_keys: [...]}`` echo
    // so the ``Build from Input`` button can rebuild keys without
    // re-running the workflow. Each top-level ui value arrives as a
    // flat list (ComfyUI's collation), so message.baked_keys is the
    // exact array Python sent. Stash it on the node — the editor
    // instance may be reconstructed by onConfigure later.
    chainCallback(node, 'onExecuted', function (message) {
      const keys = message?.baked_keys;
      const startEcho = message?.baked_start_frame?.[0];
      if (Array.isArray(keys) && keys.length > 0) {
        this._bakedKeysCache = {
          values: keys.map((v) => Number(v)),
          // Snapshot the start_frame used at execute time so the
          // build maps index 0 to the right absolute frame even
          // if the user has changed start_frame since execution.
          startFrame: Number.isFinite(startEcho) ? startEcho : null,
        };
      }
    });

    // Eagerly evict cross-node and document-level listeners when
    // the node is removed from the graph. The lazy self-evict
    // guards in interaction.js and _registerTimelineListener
    // still cover bulk-clear cases (e.g. workflow load) where
    // onRemoved may not fire reliably (audit critical #7).
    chainCallback(node, 'onRemoved', function () {
      if (this._timelineAnimListener) {
        window.timelineAnim.listeners.delete(
          this._timelineAnimListener,
        );
        this._timelineAnimListener = null;
      }
      if (this._timelineAnimKeyListener) {
        document.removeEventListener(
          'keydown', this._timelineAnimKeyListener,
        );
        this._timelineAnimKeyListener = null;
      }
      if (this.timelineEditor?.interaction) {
        this.timelineEditor.interaction._hideContextMenu();
        this.timelineEditor.interaction._detachDragListeners();
      }
      if (this.timelineEditor?._detachStripDragListeners) {
        this.timelineEditor._detachStripDragListeners();
      }
    });
  },
});


class TimelineAnimationEditor {
  constructor(node) {
    this.node = node;

    this.keysStoreWidget    = node.widgets.find((w) => w.name === 'keys_store');
    this.startFrameWidget   = node.widgets.find((w) => w.name === 'start_frame');
    this.endFrameWidget     = node.widgets.find((w) => w.name === 'end_frame');
    this.currentFrameWidget = node.widgets.find((w) => w.name === 'current_frame');
    this.minValueWidget     = node.widgets.find((w) => w.name === 'min_value');
    this.maxValueWidget     = node.widgets.find((w) => w.name === 'max_value');

    this.startFrame   = this.startFrameWidget?.value   ?? 0;
    this.endFrame     = this.endFrameWidget?.value     ?? 100;
    this.currentFrame = this.currentFrameWidget?.value ?? 0;
    this.minValue     = this.minValueWidget?.value     ?? 0.0;
    this.maxValue     = this.maxValueWidget?.value     ?? 1.0;

    this.curve = this._parseCurve(this.keysStoreWidget?.value);
    // Selection holds direct references to key objects in
    // ``this.curve.keys``; sorting the array preserves references
    // so selection survives drag-induced reorders. Marquee /
    // box-zoom rects are ephemeral overlay state owned by the
    // Interaction class but read by the renderer via ``_render``.
    this.selection = new Set();
    this.marqueeRect = null;
    this.boxZoomRect = null;
    this._buildDOM();
    // Restore the persisted view if the JSON had one and it's well-
    // formed; otherwise frame-all to fit the curve. Don't persist
    // on initial first-paint — it's not a user action and would
    // dirty the workflow on every reload.
    if (!this._restoreView(this.curve.view)) {
      this._computeAutoFrameView();
    }
    this._render();
    this.interaction = new Interaction(this);
    this._wireWidgetCallbacks();
    this._attachTimelineStripHandlers();
    this._registerTimelineListener();
    // Force a re-render after layout settles. ComfyUI's DOM widget
    // host can be unsized at construction time (zero CSS height),
    // and some browsers don't preserve canvas pixel-buffer content
    // through CSS-size transitions cleanly. Painting on the next
    // frame guarantees the canvas is laid out before we draw.
    requestAnimationFrame(() => this._render());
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
    // Mirrors Python's _default_keys: ramp from min_value at
    // start_frame to max_value at end_frame with auto tangents,
    // so first paint stays inside the visible value range and the
    // 2-key Catmull-Rom fall-through gives a linear-equivalent curve.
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

    // Initial sizes — ``_syncCanvasSize`` overwrites them once the
    // host is laid out so the pixel buffer matches the rendered
    // CSS size. Without that sync the host's ``width: 100%`` CSS
    // would stretch the canvas element to the node width while the
    // buffer stayed at these attribute values, making content
    // visibly distort on node selection / resize.
    this.curveCanvas = document.createElement('canvas');
    this.curveCanvas.className = 'timelineanim-curve-canvas';
    this.curveCanvas.width = 800;
    this.curveCanvas.height = 400;

    this.timelineCanvas = document.createElement('canvas');
    this.timelineCanvas.className = 'timelineanim-strip-canvas';
    this.timelineCanvas.width = 800;
    this.timelineCanvas.height = 28;

    host.appendChild(this.curveCanvas);
    host.appendChild(this.timelineCanvas);

    this.renderer = new CanvasRenderer(this.curveCanvas, this.timelineCanvas);

    // Observe the host. When ComfyUI resizes the widget container,
    // recompute the canvases' size to fill it (strip stays fixed,
    // curve canvas absorbs the rest). Watching canvases directly
    // wouldn't fire on host resizes because their CSS height is
    // unset.
    this._host = host;
    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this._syncCanvasSize());
      this._resizeObserver.observe(host);
    }
    queueMicrotask(() => this._syncCanvasSize());
  }

  _syncCanvasSize() {
    if (!this._host) return;
    const rect = this._host.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const padX = 16;   // host padding 8px each side
    const padY = 12;   // host padding 6px top + 6px bottom
    const stripH = 28;
    const stripMargin = 2;
    const innerW = Math.max(1, Math.round(rect.width - padX));
    const innerH = Math.max(1, Math.round(rect.height - padY));
    const curveH = Math.max(40, innerH - stripH - stripMargin);

    let changed = false;
    if (
      this.curveCanvas.width !== innerW ||
      this.curveCanvas.height !== curveH
    ) {
      this.curveCanvas.width = innerW;
      this.curveCanvas.height = curveH;
      this.curveCanvas.style.height = curveH + 'px';
      changed = true;
    }
    if (
      this.timelineCanvas.width !== innerW ||
      this.timelineCanvas.height !== stripH
    ) {
      this.timelineCanvas.width = innerW;
      this.timelineCanvas.height = stripH;
      this.timelineCanvas.style.height = stripH + 'px';
      changed = true;
    }
    if (changed) this._render();
  }

  _dispose() {
    this._disposed = true;
    // Cancel any pending rAF and re-arm the scheduled flag so a
    // later _render call on this orphan would no-op. Without the
    // cancel + gate, queued callbacks fire on the detached instance
    // and paint the (now stale) renderer one extra frame.
    if (this._rafHandle) {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
    this._renderScheduled = true;
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    if (this.interaction) {
      this.interaction._hideContextMenu?.();
      this.interaction._detachDragListeners?.();
    }
    if (this._detachStripDragListeners) {
      this._detachStripDragListeners();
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
    // 5% padding on X (>=1 frame), 10% on Y. Visible range expands
    // to at least cover [start_frame, end_frame] x [min_value,
    // max_value] so a freshly-loaded node always shows the playable
    // range, not just the keys.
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
    // Mirror onto curve.view so re-parsing the widget value (e.g.
    // after a workflow save) reconstructs the same view we just
    // wrote out.
    this.curve.view = { ...this.view };
  }

  // Coalesce multiple synchronous state changes (pan + wheel zoom +
  // tangent drag in the same frame, several broadcasts on one
  // mousemove, etc.) into a single paint per browser frame. Without
  // this, a fast pan during a key drag with a few cross-node
  // listeners chains 5+ paints per mousemove, all rendering the
  // exact same final state. rAF caps it to one.
  _render() {
    if (this._renderScheduled) return;
    this._renderScheduled = true;
    this._rafHandle = requestAnimationFrame(() => {
      this._rafHandle = null;
      // _disposed gate: if the instance was torn down between schedule
      // and rAF firing, skip the paint. Hitting renderer.render() on a
      // detached canvas isn't crashing, but it's wasted work and would
      // pin the orphan via the closure for one extra frame.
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

  // ---- selection --------------------------------------------------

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

  // ---- key insert / delete ----------------------------------------

  _sampleCurveAt(frame) {
    // Tangent-aware sampling so the inserted key lies ON the
    // rendered Hermite curve, not on a phantom linear projection
    // (audit critical #5).
    return sampleAt(this.curve.keys, frame);
  }

  _insertKeyAt(frame) {
    const intFrame = Math.round(frame);
    // Round existing frames before comparison so a key at e.g.
    // frame 2.0000001 (possible if hand-edited or written by
    // another tool) doesn't sneak past as a non-duplicate (audit
    // important #9).
    if (this.curve.keys.some((k) => Math.round(k.frame) === intFrame)) return null;
    const value = this._sampleCurveAt(intFrame);
    // Inserted keys default to ``auto`` so they blend into the
    // existing curve via Catmull-Rom; user can change via the
    // right-click tangent menu.
    const newKey = { frame: intFrame, value, in_type: 'auto', out_type: 'auto' };
    this.curve.keys.push(newKey);
    this.curve.keys.sort((a, b) => a.frame - b.frame);
    this._setSelection([newKey]);
    this._persist();
    return newKey;
  }

  // ---- build curve from baked input list ---------------------------

  _buildFromInput() {
    // Read the latest baked_keys echoed by Python execute (cached
    // on the LiteGraph node by the onExecuted chainCallback). Each
    // index becomes a key at ``baseFrame + index`` with linear
    // tangents — linear preserves the input shape exactly (auto
    // would overshoot between samples). The user can switch
    // individual keys' tangents afterwards via the right-click menu.
    const cache = this.node?._bakedKeysCache;
    if (!cache || !Array.isArray(cache.values) || cache.values.length === 0) {
      console.warn(
        'TimelineAnimation: no baked_keys cached. Wire the baked_keys '
        + 'input and queue the workflow once before clicking Build '
        + 'from Input.',
      );
      return;
    }

    // Anchor index 0 at the start_frame used at execute time. Falls
    // back to the current widget value if Python didn't echo it
    // (older execute path or unwired baked_keys — neither should
    // happen given the cache check above, but the fallback is cheap).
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
    // Reframe the view onto the new data — the input range may be
    // very different from whatever the user had previously authored.
    this._computeAutoFrameView();
    this._render();
    this._persist();
  }

  _deleteSelected() {
    if (this.selection.size === 0) return;
    const remaining = this.curve.keys.filter((k) => !this.selection.has(k));
    // Brief: forbid deleting the last 2 keys. A curve with fewer
    // than 2 keys is degenerate (no segment to interpolate).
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

  // ---- Phase 6: timeline strip + cross-node sync ------------------

  setCurrentFrame(frame, broadcast) {
    this.currentFrame = frame;
    if (this.currentFrameWidget) this.currentFrameWidget.value = frame;
    this._render();
    if (broadcast) {
      window.timelineAnim.setCurrentFrame(frame, this);
    }
  }

  setStartFrame(start, broadcast) {
    // start_frame is a LABEL OFFSET — changing it shifts the strip's
    // labels but must NOT change which curve values get emitted.
    // Apply the same delta to end_frame and current_frame so the
    // strip's span and the playhead's relative position both stay
    // constant. The user's intent: "just for visualization, not for
    // the iteration". (Keys are stored in absolute frame coords
    // and stay put — the curve shape WOULD change relative to the
    // new range; the user manages that explicitly via key edits if
    // they care.)
    const delta = start - this.startFrame;
    if (delta === 0) return;
    this.startFrame   = start;
    this.endFrame    += delta;
    this.currentFrame += delta;
    if (this.startFrameWidget)   this.startFrameWidget.value   = this.startFrame;
    if (this.endFrameWidget)     this.endFrameWidget.value     = this.endFrame;
    if (this.currentFrameWidget) this.currentFrameWidget.value = this.currentFrame;
    this._render();
    if (broadcast) {
      window.timelineAnim.setStartFrame(start, this);
    }
  }

  setEndFrame(end) {
    // Local-only — end_frame is per-node (the curve's output domain
    // length). Editing it doesn't broadcast; users manage the
    // viewer's end implicitly through image_count.
    this.endFrame = end;
    if (this.endFrameWidget) this.endFrameWidget.value = end;
    this._render();
  }

  _wireWidgetCallbacks() {
    // LiteGraph fires the widget's ``callback`` when the user edits
    // its value via the node header (separate from the JS-canvas
    // input path). We mirror those edits into editor state and
    // broadcast start_frame / current_frame so other timeline-aware
    // nodes stay in sync. end_frame is per-node and doesn't sync.
    if (this.startFrameWidget) {
      this.startFrameWidget.callback = () => this.setStartFrame(
        this.startFrameWidget.value, true,
      );
    }
    if (this.endFrameWidget) {
      this.endFrameWidget.callback = () => this.setEndFrame(
        this.endFrameWidget.value,
      );
    }
    if (this.currentFrameWidget) {
      this.currentFrameWidget.callback = () => this.setCurrentFrame(
        this.currentFrameWidget.value, true,
      );
    }
    // min/max value edits don't go through the cross-node registry
    // (they're per-node concerns) but still need a re-render so the
    // axis labels and clamp behaviour update.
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

  _stripEventToFrame(e) {
    const rect = this.timelineCanvas.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const canvasX = cssX * (this.timelineCanvas.width / rect.width);
    const span = this.endFrame - this.startFrame;
    if (span <= 0) return this.startFrame;
    // Strip extent is [start_frame, end_frame] — fixed by the
    // user's curve domain widgets. Clamp t so dragging the strip
    // can't push currentFrame outside that range. To scrub past
    // end_frame the user widens end_frame.
    const t = Math.max(0, Math.min(1, canvasX / this.timelineCanvas.width));
    return Math.round(this.startFrame + t * span);
  }

  _attachTimelineStripHandlers() {
    // Strip drag uses document-level mousemove/mouseup once the
    // drag starts so it survives the cursor leaving the strip
    // canvas — same fix as the curve canvas (audit critical #1).
    const onDown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      this._stripDragging = true;
      this.setCurrentFrame(this._stripEventToFrame(e), true);
      this._stripDocMove = (ev) => {
        if (!this._stripDragging) return;
        this.setCurrentFrame(this._stripEventToFrame(ev), true);
      };
      this._stripDocUp = () => this._detachStripDragListeners();
      document.addEventListener('mousemove', this._stripDocMove);
      document.addEventListener('mouseup',   this._stripDocUp);
    };
    this.timelineCanvas.addEventListener('mousedown', onDown);
  }

  _detachStripDragListeners() {
    this._stripDragging = false;
    if (this._stripDocMove) {
      document.removeEventListener('mousemove', this._stripDocMove);
      document.removeEventListener('mouseup',   this._stripDocUp);
      this._stripDocMove = null;
      this._stripDocUp = null;
    }
  }

  _registerTimelineListener() {
    // Replace any prior listener owned by this LiteGraph node —
    // when onConfigure fires twice (workflow reload, future reset
    // button) we'd otherwise leak the previous instance's listener
    // and pump updates into a detached editor (gotcha #3 + #4 from
    // the brief). Same pattern as v2's _registerTimelineListener.
    if (this.node._timelineAnimListener) {
      window.timelineAnim.listeners.delete(
        this.node._timelineAnimListener,
      );
    }
    const listener = (evt) => {
      if (evt.source === this) return;
      // Stale-node self-evict: ComfyUI doesn't fire teardown when
      // nodes are deleted from the graph.
      if (!this.node || !app.graph?._nodes_by_id?.[this.node.id]) {
        window.timelineAnim.listeners.delete(listener);
        return;
      }
      if (evt.type === 'current') {
        this.setCurrentFrame(evt.value, false);
      } else if (evt.type === 'start') {
        // Apply the same delta locally — keeps strip span and
        // playhead position constant while labels shift.
        this.setStartFrame(evt.value, false);
      }
    };
    this.node._timelineAnimListener = listener;
    window.timelineAnim.listeners.add(listener);
  }
}
