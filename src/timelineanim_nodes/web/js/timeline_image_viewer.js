// Timeline Image Viewer — frontend-only sequence viewer.
//
// Receives image specs from the Python ``execute`` via the standard
// onExecuted UI payload, preloads each frame as an <Image>, and
// displays the one matching ``window.timelineAnim.currentFrame``
// scaled to fit the canvas. Drag the strip on the viewer (or any
// other timeline-animation node) to scrub.

import { app } from "/scripts/app.js";
import { api } from "/scripts/api.js";
import { chainCallback } from './shared.js';


const VIEWER_STYLE_TAG_ID = 'timelineanim-viewer-style';
function ensureViewerStyles() {
  if (document.head.querySelector(`#${VIEWER_STYLE_TAG_ID}`)) return;
  const style = document.createElement('style');
  style.id = VIEWER_STYLE_TAG_ID;
  // No viewer-specific CSS yet beyond the base styles in shared.js.
  // Keep the tag in place so future tweaks (e.g. a frame-info overlay
  // styled in CSS rather than canvas text) have a home.
  style.textContent = `
    .timelineanim-image-canvas {
      background: #000;
    }
  `;
  document.head.appendChild(style);
}
ensureViewerStyles();


app.registerExtension({
  name: 'TimelineImageViewer',

  nodeCreated(node) {
    if (node.comfyClass !== 'TimelineImageViewer') return;

    const host = document.createElement('div');
    host.className = 'timelineanim-host';

    // Widget height is tracked as a closure variable, not derived
    // by the layout engine. We start at a sensible default and
    // ONLY mutate it from the user's resize gesture (node.onResize
    // below). getHeight returns the current value — stable for any
    // number of paint passes the engine does, no circular dependency
    // with node.size. This is the pattern that finally works.
    const VIEWER_RESERVED = 80;   // header + start_frame + current_frame rows
    const VIEWER_MIN_H = 200;
    let widgetHeight = 480;

    node.viewerWidget = node.addDOMWidget(
      node.comfyClass,
      'TimelineImageViewerWidget',
      host,
      {
        serialize: false,
        hideOnZoom: false,
        getMinHeight: () => VIEWER_MIN_H,
        getHeight: () => widgetHeight,
      },
    );

    node.setSize([820, 600]);

    // Drive widgetHeight + canvases from the node's real size. Fires
    // on the user's resize-handle drag (LiteGraph) and any
    // programmatic setSize. The math is one-way: node.size → widget
    // height → canvas — no feedback loop because getHeight reads a
    // plain variable rather than recomputing from node.size.
    const origOnResize = node.onResize;
    node.onResize = function (size) {
      if (origOnResize) origOnResize.call(this, size);
      const next = Math.max(VIEWER_MIN_H, (size?.[1] ?? 480) - VIEWER_RESERVED);
      if (next !== widgetHeight) {
        widgetHeight = next;
        // Mark the widget dirty so ComfyUI re-reads getHeight on the
        // next paint pass.
        if (this.viewerWidget) this.viewerWidget.computedHeight = next;
      }
      requestAnimationFrame(() => {
        this.timelineViewer?._syncCanvasSize();
      });
    };
    // Apply the initial sizing once setSize is in effect.
    if (typeof node.onResize === 'function') {
      node.onResize(node.size);
    }

    // Construct synchronously. Schema-defined widgets (start_frame /
    // current_frame) are already on node.widgets at this point and
    // the DOM widget host above is fully attached. Doing it here
    // rather than in onConfigure means freshly-added nodes (right-
    // click → Add, "Reload Node") get their canvas immediately —
    // onConfigure only fires reliably for nodes loaded from a saved
    // workflow or duplicated from another node. (Same pattern
    // FPT_VisualCrop / FPT_PointTracker use.)
    try {
      node.timelineViewer = new TimelineImageViewer(node);
    } catch (e) {
      console.error('TimelineImageViewer init failed:', e);
    }

    // Workflow-load path: when ComfyUI deserializes saved widget
    // values, the constructor's snapshot is already stale. Tear
    // down the initial instance and reconstruct so the editor
    // reads the freshly-restored start_frame / current_frame.
    chainCallback(node, 'onConfigure', function () {
      if (this.timelineViewer?._dispose) {
        this.timelineViewer._dispose();
      }
      try {
        this.timelineViewer = new TimelineImageViewer(this);
      } catch (e) {
        console.error('TimelineImageViewer reconfigure failed:', e);
      }
    });

    // ComfyUI calls onExecuted on the node when its execute() returns
    // a ui payload. Hand the image specs off to the viewer instance.
    chainCallback(node, 'onExecuted', function (message) {
      if (this.timelineViewer) {
        this.timelineViewer.onExecuted(message);
      } else {
        // Stash for the viewer to pick up after onConfigure
        // constructs it (rare race — workflow loads with cached
        // execution output before the editor instance exists).
        this._pendingExecuted = message;
      }
    });

    // Eagerly evict cross-node listeners + drag listeners on graph
    // removal — same pattern as the editor.
    chainCallback(node, 'onRemoved', function () {
      if (this._timelineAnimListener) {
        window.timelineAnim.listeners.delete(this._timelineAnimListener);
        this._timelineAnimListener = null;
      }
      if (this.timelineViewer?._detachStripDragListeners) {
        this.timelineViewer._detachStripDragListeners();
      }
      // Cancel any in-flight prefetch debounce so a node deletion
      // mid-pause doesn't fire prefetch on a torn-down instance.
      this.timelineViewer?._cancelPrefetch?.();
    });
  },
});


// Default visible span when no images have been loaded yet — the
// strip needs a non-zero width to be scrubbable. Once an execute
// happens, the strip span comes from the actual image count.
const VIEWER_FALLBACK_SPAN = 100;

// Prefetch window: after scrubbing stops for ``PREFETCH_DEBOUNCE_MS``,
// fetch the ±``PREFETCH_RADIUS`` frames around the current one in
// the background so the next scrub is instant. Fast scrubs don't
// trigger prefetch — the timer keeps resetting until the user
// settles.
//
// Radius is intentionally small (5 = 10 fetches per pause). The
// browser caps concurrent connections at ~6 per origin, so a larger
// radius would leave the user's next on-demand fetch queued behind
// the prefetch wave and visibly stall the strip during quick
// resume-scrubs.
const PREFETCH_RADIUS = 5;
const PREFETCH_DEBOUNCE_MS = 80;


class TimelineImageViewer {
  constructor(node) {
    this.node = node;

    this.startFrameWidget   = node.widgets.find((w) => w.name === 'start_frame');
    this.currentFrameWidget = node.widgets.find((w) => w.name === 'current_frame');

    this.startFrame   = this.startFrameWidget?.value   ?? 0;
    this.currentFrame = this.currentFrameWidget?.value ?? 0;

    // Sync to the registry's broadcast state when the widget is
    // still at its schema default (0). Prevents the "node added
    // after a graph-wide setStartFrame" drift where the new node
    // would compute its delta against 0 on the NEXT broadcast and
    // diverge by the registry's non-zero offset. Skip when the
    // user explicitly set the widget — they may want a different
    // start_frame from the rest of the graph.
    if (this.startFrame === 0 && Number.isFinite(window.timelineAnim.startFrame)
        && window.timelineAnim.startFrame !== 0) {
      this.startFrame = window.timelineAnim.startFrame;
      if (this.startFrameWidget) this.startFrameWidget.value = this.startFrame;
    }
    if (this.currentFrame === 0 && Number.isFinite(window.timelineAnim.currentFrame)
        && window.timelineAnim.currentFrame !== 0) {
      this.currentFrame = window.timelineAnim.currentFrame;
      if (this.currentFrameWidget) this.currentFrameWidget.value = this.currentFrame;
    }

    this.imageObjects = [];  // <Image> elements, indexed 0..frameCount-1
    this.frameCount = 0;     // populated on first onExecuted

    this._buildDOM();
    this._render();
    this._wireWidgetCallbacks();
    this._attachStripHandlers();
    this._registerTimelineListener();

    // Pick up any execute payload that arrived before construction.
    if (node._pendingExecuted) {
      this.onExecuted(node._pendingExecuted);
      node._pendingExecuted = null;
    }

    // Same layout-not-ready guard as the editor — force a re-render
    // after the host is sized.
    requestAnimationFrame(() => this._render());
  }

  // The strip's right-edge frame number. Strip extent is always
  // [startFrame, startFrame + spanFrames - 1]. spanFrames comes from
  // the loaded image count when present; otherwise a fallback so
  // the strip has something to scrub through before the first
  // execute. start_frame is purely a label offset — both edges
  // shift uniformly when it changes.
  get _spanFrames() {
    return this.frameCount > 0 ? this.frameCount : VIEWER_FALLBACK_SPAN;
  }
  get _stripEndFrame() {
    return this.startFrame + this._spanFrames - 1;
  }

  _buildDOM() {
    const host = this.node.viewerWidget.element;
    host.innerHTML = '';

    // Initial sizes — ``_syncCanvasSize`` overwrites them once the
    // host is laid out, so the canvas pixel buffer always matches
    // its rendered CSS size. Without that sync, the host's
    // ``width: 100%`` would stretch the canvas element to the node
    // width while the buffer stayed at these attribute values,
    // making content visibly stretch/shrink whenever the node is
    // selected or resized.
    this.imageCanvas = document.createElement('canvas');
    this.imageCanvas.className = 'timelineanim-image-canvas';
    this.imageCanvas.width = 800;
    this.imageCanvas.height = 440;

    this.stripCanvas = document.createElement('canvas');
    this.stripCanvas.className = 'timelineanim-strip-canvas';
    this.stripCanvas.width = 800;
    this.stripCanvas.height = 28;

    host.appendChild(this.imageCanvas);
    host.appendChild(this.stripCanvas);

    this.imageCtx = this.imageCanvas.getContext('2d');
    this.stripCtx = this.stripCanvas.getContext('2d');

    // Observe the HOST (the widget container). When the node is
    // resized, ComfyUI updates host's inline width/height; the
    // ResizeObserver fires and we recompute canvas dimensions to
    // fit. Watching the canvases directly didn't work because their
    // CSS height is unset — they'd always read at their attribute
    // height regardless of how much room is available in the host.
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
    // Host CSS: padding 6px 8px → usable area is rect minus padding.
    const padX = 16;
    const padY = 12;
    const stripH = 28;
    const stripMargin = 2;
    const innerW = Math.max(1, Math.round(rect.width - padX));
    const innerH = Math.max(1, Math.round(rect.height - padY));
    const maxImageH = Math.max(40, innerH - stripH - stripMargin);

    // Size the image canvas at the loaded image's aspect ratio,
    // fitted to (innerW × maxImageH) so it never exceeds either
    // dimension. If no image is loaded yet we fall back to filling
    // the area — the placeholder ``Queue the workflow...`` text
    // needs a real canvas size to render into.
    const aspect = this._currentImageAspect();
    let imageW = innerW;
    let imageH = maxImageH;
    if (aspect > 0) {
      // Try fit-by-width first; if it overflows the available
      // height, fit-by-height instead. Whichever dimension binds.
      const byWidthH = Math.round(innerW / aspect);
      if (byWidthH <= maxImageH) {
        imageW = innerW;
        imageH = byWidthH;
      } else {
        imageW = Math.round(maxImageH * aspect);
        imageH = maxImageH;
      }
    }

    let changed = false;
    if (
      this.imageCanvas.width !== imageW ||
      this.imageCanvas.height !== imageH
    ) {
      this.imageCanvas.width = imageW;
      this.imageCanvas.height = imageH;
      // Explicit CSS sizing: width is no longer 100% (the canvas is
      // narrower than the host when image aspect demands it), so
      // pin both width and height to the computed pixel buffer.
      this.imageCanvas.style.width = imageW + 'px';
      this.imageCanvas.style.height = imageH + 'px';
      // Centre horizontally inside the host so empty space (when
      // image is narrower than host) is split evenly left/right.
      this.imageCanvas.style.margin = '0 auto';
      this.imageCanvas.style.display = 'block';
      changed = true;
    }
    if (
      this.stripCanvas.width !== innerW ||
      this.stripCanvas.height !== stripH
    ) {
      // Strip stays full width even when the image canvas is
      // narrower — the playhead's horizontal position must map to
      // the frame domain, not the image's pixel dimensions.
      this.stripCanvas.width = innerW;
      this.stripCanvas.height = stripH;
      this.stripCanvas.style.height = stripH + 'px';
      changed = true;
    }
    if (changed) this._render();
  }

  _currentImageAspect() {
    // Use the currently-displayed frame's aspect if loaded; fall back
    // to scanning for any loaded frame. Returns 0 when no image has
    // arrived yet, signalling the caller to fill the host.
    if (this.frameCount === 0) return 0;
    const idx = Math.max(
      0,
      Math.min(this.frameCount - 1, this.currentFrame - this.startFrame),
    );
    const img = this.imageObjects?.[idx];
    if (img && img.complete && img.naturalWidth > 0) {
      return img.naturalWidth / img.naturalHeight;
    }
    for (const im of this.imageObjects || []) {
      if (im && im.complete && im.naturalWidth > 0) {
        return im.naturalWidth / im.naturalHeight;
      }
    }
    return 0;
  }

  // ---- onExecuted: receive image specs, preload --------------------

  onExecuted(message) {
    // ``preview_frames`` (not ``images``) — picking a non-standard
    // key suppresses ComfyUI's built-in thumbnail-row preview that
    // auto-renders below the node when ``ui.images`` is present.
    // We paint the preview ourselves inside the DOM widget; the
    // built-in row would just duplicate it and waste vertical space.
    const specs = message?.preview_frames;
    if (!Array.isArray(specs)) return;

    // The Python execute() also sends start_frame in the ui payload
    // for backward compatibility, but the JS treats this.startFrame
    // (the widget value) as authoritative. Reading the ui payload
    // here would break the "start_frame is just a label, doesn't
    // change which image is shown" contract — if the user edited
    // start_frame after the last execute, the cached ui value
    // would override the widget and the displayed image would jump.
    this.frameCount = specs.length;
    this.imageSpecs = specs;

    // Lazy load: don't request all N images up front (a 1000-frame
    // batch otherwise queues 1000 HTTP requests, throttled to ~6
    // concurrent by the browser, and the unused frames waste
    // bandwidth). Each ``imageObjects[idx]`` is null until the
    // user scrubs to that frame; ``_ensureImageLoaded`` triggers
    // the fetch on demand and caches the <Image> object so
    // subsequent visits are instant.
    this.imageObjects = new Array(specs.length).fill(null);

    // One cache-bust nonce per execute — ComfyUI's temp filenames
    // are unique per execute (random prefix) so the URL would
    // already differ across re-runs, but the explicit ``rand=``
    // is belt-and-suspenders against any HTTP cache that ignores
    // filename uniqueness.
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
    // ``api.apiURL`` prefixes the server's configured base path —
    // necessary when ComfyUI is served behind a reverse proxy at a
    // sub-URL (e.g. ``/comfy``). A raw ``/view?...`` would hit the
    // proxy host root and 404.
    img.src = api.apiURL(`/view?${params.toString()}`);
    img.onload = () => {
      // First image's aspect lets the canvas resize to fit; later
      // images use the same aspect (typical) but if it differs the
      // sync will catch it. _syncCanvasSize is idempotent when the
      // computed dimensions match the canvas's current size.
      this._syncCanvasSize();
    };
    img.onerror = () => {
      console.warn('TimelineImageViewer: failed to load', img.src);
    };
    this.imageObjects[idx] = img;
    return img;
  }

  // ---- prefetch window --------------------------------------------

  _schedulePrefetch() {
    // Debounce — every setCurrentFrame call resets the timer. Fast
    // scrubs (every move resets) never trigger prefetch; slow or
    // settled scrubs do, after PREFETCH_DEBOUNCE_MS of quiet.
    if (this._prefetchTimer) clearTimeout(this._prefetchTimer);
    if (this.frameCount === 0) return;
    this._prefetchTimer = setTimeout(() => {
      this._prefetchTimer = null;
      const baseIdx = this.currentFrame - this.startFrame;
      // _ensureImageLoaded is a no-op for already-loaded or
      // out-of-range indices, so no per-call guard needed.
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

  // Tear down per-instance state. Called from onConfigure (workflow
  // reload re-fires it) before constructing the replacement viewer,
  // so the old instance's prefetch timer + drag listeners + image
  // memory don't leak via closures pinning the orphan past
  // `node.timelineViewer = newInstance`.
  _dispose() {
    this._disposed = true;
    if (this._rafHandle) {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }
    this._renderScheduled = true;
    this._cancelPrefetch();
    this._detachStripDragListeners();
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
      this._resizeObserver = null;
    }
    // Null Image handlers before dropping the array — in-flight
    // loads would otherwise keep the orphan viewer alive via their
    // onload/onerror closures until the network resolves (which can
    // be many seconds for a queued tail of a 1000-frame sequence).
    if (Array.isArray(this.imageObjects)) {
      for (const img of this.imageObjects) {
        if (img) {
          img.onload = null;
          img.onerror = null;
        }
      }
    }
    // Drop <Image> references so the browser can reclaim decoded
    // image buffers (hundreds of MB for a long sequence).
    this.imageObjects = [];
    this.imageSpecs = null;
  }

  // ---- render ------------------------------------------------------

  // Coalesce multiple synchronous state changes (setCurrentFrame +
  // setStartFrame in the same call stack, several broadcasts in
  // one mousemove tick, several img.onload callbacks firing at
  // once) into a single paint per browser frame. Without this, a
  // 60 Hz scrub with 4 timeline nodes in the graph would do 4 × 60
  // = 240 paints/sec; rAF caps that at 60.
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
    this._drawStrip();
  }

  _drawImage() {
    const ctx = this.imageCtx;
    const w = this.imageCanvas.width;
    const h = this.imageCanvas.height;

    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);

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

    // Image index = currentFrame − startFrame, clamped. Both
    // values shift in lockstep when start_frame changes (see
    // setStartFrame), so the displayed image stays put while
    // labels move — exactly the "just for visualization, not for
    // the iteration" contract the user asked for.
    const idx = Math.max(
      0,
      Math.min(
        this.frameCount - 1,
        this.currentFrame - this.startFrame,
      ),
    );
    // Lazy fetch — first time idx is requested, the Image object
    // is created and the HTTP request fires. Subsequent renders
    // at the same idx return the cached <Image>.
    const img = this._ensureImageLoaded(idx);

    if (img && img.complete && img.naturalWidth > 0) {
      // Aspect-fit with letterboxing — image preserved, never squished.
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

    // Frame info overlay — bottom-left, semi-transparent.
    // Resolution is read from the loaded <Image>; before the frame
    // arrives we omit it rather than print a placeholder.
    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = '11px monospace';
    let label = `Frame ${this.currentFrame}  ·  ${idx + 1} / ${this.frameCount}`;
    if (img && img.complete && img.naturalWidth > 0) {
      label += `  ·  ${img.naturalWidth} × ${img.naturalHeight}`;
    }
    ctx.fillText(label, 8, h - 8);
  }

  _drawStrip() {
    const ctx = this.stripCtx;
    const w = this.stripCanvas.width;
    const h = this.stripCanvas.height;

    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#444';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);

    // Strip extent comes from the input image batch length —
    // [start_frame, start_frame + image_count - 1]. With no
    // images loaded yet a fallback span keeps the strip
    // scrubbable; once the workflow runs, the actual image count
    // takes over.
    const stripStart = this.startFrame;
    const stripEnd = this._stripEndFrame;
    const span = stripEnd - stripStart;
    if (span <= 0) return;

    // Frame labels with smart spacing — same shape as the editor's
    // strip so the two nodes look unified when stacked in a graph.
    const labels = computeStripLabels(stripStart, stripEnd, w);
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.font = '9px monospace';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    for (const { x, frame } of labels) {
      const px = Math.round(x) + 0.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
      ctx.fillText(String(frame), px + 2, 2);
    }

    // Subtle bottom-edge tint when no images are loaded yet —
    // signals to the user that the strip span is a placeholder.
    if (this.frameCount === 0) {
      ctx.fillStyle = 'rgba(255,255,255,0.04)';
      ctx.fillRect(0, h - 4, w, 4);
    }

    // Playhead.
    const t = Math.max(0, Math.min(1, (this.currentFrame - stripStart) / span));
    const px = t * w;
    ctx.strokeStyle = 'rgba(255,200,0,1)';
    ctx.fillStyle = 'rgba(255,200,0,0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(Math.round(px) + 0.5, 0);
    ctx.lineTo(Math.round(px) + 0.5, h);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(px - 5, 0);
    ctx.lineTo(px + 5, 0);
    ctx.lineTo(px, 6);
    ctx.closePath();
    ctx.fill();
  }

  // ---- public mutators that broadcast ------------------------------

  setCurrentFrame(frame, broadcast) {
    this.currentFrame = frame;
    if (this.currentFrameWidget) this.currentFrameWidget.value = frame;
    this._render();
    this._schedulePrefetch();
    if (broadcast) {
      window.timelineAnim.setCurrentFrame(frame, this);
    }
  }

  setStartFrame(start, broadcast) {
    // start_frame is a LABEL OFFSET — changing it must not change
    // which image is shown. Apply the same delta to currentFrame
    // so image_index = currentFrame − startFrame stays constant.
    // The strip's span (= frameCount) is unaffected; both edges
    // shift uniformly when startFrame moves.
    const delta = start - this.startFrame;
    if (delta === 0) return;
    this.startFrame = start;
    this.currentFrame += delta;
    // Clamp currentFrame back into the strip range. The delta-shift
    // alone preserves it iff it was already in-range; if the editor
    // node had pushed currentFrame past this viewer's frameCount
    // (e.g. shorter image batch than the curve domain), it would
    // otherwise sit outside the strip silently.
    if (this.frameCount > 0) {
      const minF = this.startFrame;
      const maxF = this._stripEndFrame;
      if (this.currentFrame < minF) this.currentFrame = minF;
      else if (this.currentFrame > maxF) this.currentFrame = maxF;
    }
    if (this.startFrameWidget)   this.startFrameWidget.value   = this.startFrame;
    if (this.currentFrameWidget) this.currentFrameWidget.value = this.currentFrame;
    this._render();
    if (broadcast) {
      window.timelineAnim.setStartFrame(start, this);
    }
  }

  // ---- widget callbacks --------------------------------------------

  _wireWidgetCallbacks() {
    if (this.startFrameWidget) {
      this.startFrameWidget.callback = () => this.setStartFrame(
        this.startFrameWidget.value, true,
      );
    }
    if (this.currentFrameWidget) {
      this.currentFrameWidget.callback = () => this.setCurrentFrame(
        this.currentFrameWidget.value, true,
      );
    }
  }

  // ---- timeline strip drag (document-level for off-canvas mouseup) -

  _stripEventToFrame(e) {
    const rect = this.stripCanvas.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const canvasX = cssX * (this.stripCanvas.width / rect.width);
    const span = this._spanFrames - 1;  // inclusive
    if (span <= 0) return this.startFrame;
    // Strip extent is fixed at the data length — clamp t so the
    // playhead stays within [start_frame, start_frame + image_count - 1]
    // while dragging. To scrub past the loaded sequence the user
    // would edit start_frame (relabels) or queue more frames.
    const t = Math.max(0, Math.min(1, canvasX / this.stripCanvas.width));
    return Math.round(this.startFrame + t * span);
  }

  _attachStripHandlers() {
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
    this.stripCanvas.addEventListener('mousedown', onDown);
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

  // ---- timeline registry listener (cross-node sync) ----------------

  _registerTimelineListener() {
    if (this.node._timelineAnimListener) {
      window.timelineAnim.listeners.delete(this.node._timelineAnimListener);
    }
    const listener = (evt) => {
      if (evt.source === this) return;
      if (!this.node || !app.graph?._nodes_by_id?.[this.node.id]) {
        window.timelineAnim.listeners.delete(listener);
        return;
      }
      if (evt.type === 'current') {
        this.setCurrentFrame(evt.value, false);
      } else if (evt.type === 'start') {
        // Apply the broadcast start as a delta locally — keeps
        // image_index constant while labels shift across all
        // timeline-aware nodes.
        this.setStartFrame(evt.value, false);
      }
    };
    this.node._timelineAnimListener = listener;
    window.timelineAnim.listeners.add(listener);
  }
}


// Same shape as the editor's strip-label spacing — keep ~6-12 labels
// regardless of the absolute frame range. Duplicated rather than
// imported from canvas_renderer.js to keep the viewer self-contained
// (the viewer doesn't need any of the editor's curve-rendering math).
function computeStripLabels(startFrame, endFrame, width) {
  const span = endFrame - startFrame;
  if (span <= 0) return [];
  const target = 8;
  const rawStep = Math.max(1, Math.round(span / target));
  const niceSteps = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000];
  let step = niceSteps[niceSteps.length - 1];
  for (const s of niceSteps) {
    if (s >= rawStep) { step = s; break; }
  }
  // Align the first label to the step grid so negative or non-step-
  // aligned startFrames produce evenly-spaced ticks (e.g. start=-3
  // step=10 → first label at 0, not -3). The startFrame edge is
  // still shown via the boundary appendix below.
  const firstLabel = Math.ceil(startFrame / step) * step;
  const labels = [];
  for (let f = firstLabel; f <= endFrame; f += step) {
    const t = (f - startFrame) / span;
    labels.push({ x: t * width, frame: f });
  }
  if (labels.length === 0 || labels[labels.length - 1].frame !== endFrame) {
    labels.push({ x: width, frame: endFrame });
  }
  return labels;
}
