// Timeline Image Viewer — frontend-only sequence viewer.
//
// Global-timeline refactor: the viewer no longer owns a scrub strip or
// a cross-node registry. It subscribes to the shared TimelineModel and
// displays the image whose index matches the global playhead:
//
//     imageIndex = currentFrame - animStart      (clamped)
//
// i.e. image[0] sits at the anim-range start frame. Live playback comes
// for free — the model emits 'frame' on every rAF step, the viewer
// repaints and swaps the image (the existing lazy-load + prefetch keep
// playback smooth). Scrubbing + range editing happen on the global bar.
//
// The hidden start_frame / current_frame widgets are mirrored from the
// model so Python execute() reads them exactly as before.

import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { chainCallback } from './shared.js';
import { getTimeline } from './timeline_model.js';


const VIEWER_STYLE_TAG_ID = 'timelineanim-viewer-style';
function ensureViewerStyles() {
  if (document.head.querySelector(`#${VIEWER_STYLE_TAG_ID}`)) return;
  const style = document.createElement('style');
  style.id = VIEWER_STYLE_TAG_ID;
  style.textContent = `
    .timelineanim-image-canvas {
      /* Transparent letterbox space — image floats inside the canvas
         without "black bar" framing when the canvas aspect differs
         from the image aspect. */
      background: transparent;
    }
  `;
  document.head.appendChild(style);
}
ensureViewerStyles();


app.registerExtension({
  name: 'TimelineImageViewer',

  nodeCreated(node) {
    if (node.comfyClass !== 'TimelineImageViewer') return;

    // start/current are model-driven (read by Python) — hide them.
    const hideWidget = (name) => {
      const w = node.widgets?.find((x) => x.name === name);
      if (w) {
        w.type = 'hidden';
        w.hidden = true;
        w.computeSize = () => [0, -4];
      }
    };
    hideWidget('start_frame');
    hideWidget('current_frame');

    const host = document.createElement('div');
    host.className = 'timelineanim-host';

    node.viewerWidget = node.addDOMWidget(
      node.comfyClass,
      'TimelineImageViewerWidget',
      host,
      {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => 320,
      },
    );

    node.setSize([820, 520]);

    try {
      node.timelineViewer = new TimelineImageViewer(node);
    } catch (e) {
      console.error('TimelineImageViewer init failed:', e);
    }

    chainCallback(node, 'onConfigure', function () {
      this.timelineViewer?._dispose?.();
      try {
        this.timelineViewer = new TimelineImageViewer(this);
      } catch (e) {
        console.error('TimelineImageViewer reconfigure failed:', e);
      }
    });

    chainCallback(node, 'onResize', function () {
      requestAnimationFrame(() => this.timelineViewer?._syncCanvasSize());
    });

    chainCallback(node, 'onExecuted', function (message) {
      if (this.timelineViewer) {
        this.timelineViewer.onExecuted(message);
      } else {
        this._pendingExecuted = message;
      }
    });

    chainCallback(node, 'onRemoved', function () {
      this.timelineViewer?._dispose?.();
    });
  },
});


// Prefetch window: after scrubbing/playback stops for
// PREFETCH_DEBOUNCE_MS, fetch the ±PREFETCH_RADIUS frames around the
// current one so the next move is instant. Radius is kept under the
// browser's ~6 concurrent-connection cap.
const PREFETCH_RADIUS = 5;
const PREFETCH_DEBOUNCE_MS = 80;


class TimelineImageViewer {
  constructor(node) {
    this.node = node;
    const api2 = getTimeline();
    this.model = api2.model;

    this.startFrameWidget   = node.widgets.find((w) => w.name === 'start_frame');
    this.currentFrameWidget = node.widgets.find((w) => w.name === 'current_frame');

    // image[0] sits at the anim-range start; playhead from the model.
    this.startFrame   = this.model.animStart;
    this.currentFrame = this.model.currentFrame;
    this._mirror(this.startFrameWidget, this.startFrame);
    this._mirror(this.currentFrameWidget, this.currentFrame);

    this.imageObjects = [];  // <Image> elements, indexed 0..frameCount-1
    this.frameCount = 0;     // populated on first onExecuted

    // Guard resource acquisition so a partial build tears its own model
    // listeners + prefetch timer down rather than orphaning them.
    try {
      this._buildDOM();
      this._render();
      this._subscribeModel();

      if (node._pendingExecuted) {
        this.onExecuted(node._pendingExecuted);
        node._pendingExecuted = null;
      }

      requestAnimationFrame(() => this._render());
    } catch (e) {
      this._dispose();
      throw e;
    }
  }

  _mirror(widget, value) {
    if (widget) widget.value = value;
  }

  _buildDOM() {
    const host = this.node.viewerWidget.element;
    host.innerHTML = '';

    this.imageCanvas = document.createElement('canvas');
    this.imageCanvas.className = 'timelineanim-image-canvas';
    this.imageCanvas.width = 800;
    this.imageCanvas.height = 440;

    host.appendChild(this.imageCanvas);

    this.imageCtx = this.imageCanvas.getContext('2d');

    if (typeof ResizeObserver !== 'undefined') {
      this._resizeObserver = new ResizeObserver(() => this._syncCanvasSize());
      this._resizeObserver.observe(this.imageCanvas);
    }
    queueMicrotask(() => this._syncCanvasSize());
  }

  _syncCanvasSize() {
    if (this._disposed) return;
    // DPR-correct buffer (sharp frames on hi-DPI / 4K), draw in CSS
    // units via setTransform. `_cssW`/`_cssH` carry the logical size.
    const dpr = window.devicePixelRatio || 1;
    const r = this.imageCanvas.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const cssW = Math.max(1, Math.round(r.width));
    const cssH = Math.max(1, Math.round(r.height));
    const bw = Math.round(cssW * dpr);
    const bh = Math.round(cssH * dpr);
    const changed = bw !== this.imageCanvas.width || bh !== this.imageCanvas.height;
    if (changed) { this.imageCanvas.width = bw; this.imageCanvas.height = bh; }
    this._cssW = cssW;
    this._cssH = cssH;
    this.imageCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (changed) this._render();
  }

  // ---- model subscription ----------------------------------------

  _subscribeModel() {
    this._onModelFrame = (e) => {
      this.currentFrame = e.detail.frame;
      this._mirror(this.currentFrameWidget, this.currentFrame);
      this._render();
      this._schedulePrefetch();
    };
    this._onModelRange = (e) => {
      this.startFrame = e.detail.animStart;
      this._mirror(this.startFrameWidget, this.startFrame);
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

  // ---- onExecuted: receive image specs, preload --------------------

  onExecuted(message) {
    // ``preview_frames`` (not ``images``) suppresses ComfyUI's built-in
    // thumbnail row — we paint the preview ourselves.
    const specs = message?.preview_frames;
    if (!Array.isArray(specs)) return;

    this.frameCount = specs.length;
    this.imageSpecs = specs;
    // Lazy load — sparse array, fetch on demand as the user scrubs.
    this.imageObjects = new Array(specs.length).fill(null);
    // One cache-bust nonce per execute.
    this._urlRand = Math.random().toString(36).slice(2);

    this._render();
  }

  _ensureImageLoaded(idx) {
    if (idx < 0 || idx >= this.frameCount) return null;
    const cached = this.imageObjects[idx];
    if (cached) return cached;
    const spec = this.imageSpecs?.[idx];
    if (!spec) return null;
    const img = new Image();
    const params = new URLSearchParams({
      filename: spec.filename ?? '',
      subfolder: spec.subfolder ?? '',
      type: spec.type ?? 'temp',
      rand: this._urlRand ?? '',
    });
    // api.apiURL prefixes the server base path (reverse-proxy safe).
    img.src = api.apiURL(`/view?${params.toString()}`);
    img.onload = () => this._render();
    img.onerror = () => {
      console.warn('TimelineImageViewer: failed to load', img.src);
    };
    this.imageObjects[idx] = img;
    return img;
  }

  // ---- prefetch window --------------------------------------------

  _schedulePrefetch() {
    if (this._prefetchTimer) clearTimeout(this._prefetchTimer);
    if (this.frameCount === 0) return;
    this._prefetchTimer = setTimeout(() => {
      this._prefetchTimer = null;
      const baseIdx = this.currentFrame - this.startFrame;
      for (let d = 1; d <= PREFETCH_RADIUS; d++) {
        this._ensureImageLoaded(baseIdx + d);
        this._ensureImageLoaded(baseIdx - d);
      }
    }, PREFETCH_DEBOUNCE_MS);
  }

  _cancelPrefetch() {
    if (this._prefetchTimer) {
      clearTimeout(this._prefetchTimer);
      this._prefetchTimer = null;
    }
  }

  _dispose() {
    this._disposed = true;
    if (this._rafHandle) {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
    this._renderScheduled = true;
    this._cancelPrefetch();
    this._unsubscribeModel();
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    // Null in-flight Image handlers so a queued load can't keep the
    // orphan viewer alive via its onload closure.
    if (Array.isArray(this.imageObjects)) {
      for (const img of this.imageObjects) {
        if (img) {
          img.onload = null;
          img.onerror = null;
        }
      }
    }
    this.imageObjects = [];
    this.imageSpecs = null;
  }

  // ---- render ------------------------------------------------------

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
    this._drawImage();
  }

  _drawImage() {
    const ctx = this.imageCtx;
    // Logical (CSS) dimensions — the context is DPR-scaled via
    // setTransform in _syncCanvasSize. Fall back to the raw buffer size
    // before the first sync runs.
    const w = this._cssW || this.imageCanvas.width;
    const h = this._cssH || this.imageCanvas.height;

    ctx.clearRect(0, 0, w, h);

    if (this.frameCount === 0) {
      ctx.fillStyle = 'rgba(255,255,255,0.45)';
      ctx.font = '12px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Queue the workflow to load image sequence', w / 2, h / 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      return;
    }

    // image index = currentFrame − animStart, clamped. image[0] sits at
    // the anim-range start frame.
    const idx = Math.max(
      0,
      Math.min(this.frameCount - 1, this.currentFrame - this.startFrame),
    );
    const img = this._ensureImageLoaded(idx);

    if (img && img.complete && img.naturalWidth > 0) {
      const iw = img.naturalWidth;
      const ih = img.naturalHeight;
      const scale = Math.min(w / iw, h / ih);
      const dw = iw * scale;
      const dh = ih * scale;
      const dx = (w - dw) / 2;
      const dy = (h - dh) / 2;
      ctx.drawImage(img, dx, dy, dw, dh);
    } else {
      ctx.fillStyle = 'rgba(255,255,255,0.35)';
      ctx.font = '11px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Loading…', w / 2, h / 2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }

    // Frame info overlay — bottom-left.
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = '11px monospace';
    let label = `Frame ${this.currentFrame}  ·  ${idx + 1} / ${this.frameCount}`;
    if (img && img.complete && img.naturalWidth > 0) {
      label += `  ·  ${img.naturalWidth} × ${img.naturalHeight}`;
    }
    ctx.fillText(label, 8, h - 8);
  }
}
