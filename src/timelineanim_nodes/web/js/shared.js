// Shared utilities for the timeline-animation pack.
// Both the TimelineAnimation editor and the TimelineImageViewer
// import from here so they agree on the chainCallback shape and
// share a single ``window.timelineAnim`` registry. ComfyUI loads
// every .js file in WEB_DIRECTORY as an ES module; module-level
// side effects (the registry init, the base style injection) run
// exactly once per page even when both extensions import this
// file independently.

// Idempotent global registry — multiple TimelineAnimation and
// TimelineImageViewer nodes share two values through this:
//
//   - currentFrame: the absolute frame number the playhead is at.
//   - startFrame:   a label-only offset that shifts the displayed
//                   frame numbers across all nodes uniformly.
//
// ``startFrame`` does NOT define the strip's right edge — each node
// computes its own extent from its data (image count for the
// viewer, end_frame widget for the editor). When startFrame changes
// every listener applies the same delta to its currentFrame (and
// the editor's end_frame) so visible content stays put while
// labels shift.
//
// The ``||`` guard means a re-import (HMR, future second pack)
// cannot clobber an existing listener set.
window.timelineAnim = window.timelineAnim || {
  startFrame: 0,
  currentFrame: 0,
  listeners: new Set(),
  setCurrentFrame(frame, source) {
    this.currentFrame = frame;
    for (const cb of this.listeners) {
      try { cb({ type: 'current', value: frame, source }); }
      catch (e) { console.error('timelineAnim listener:', e); }
    }
  },
  setStartFrame(start, source) {
    this.startFrame = start;
    for (const cb of this.listeners) {
      try { cb({ type: 'start', value: start, source }); }
      catch (e) { console.error('timelineAnim listener:', e); }
    }
  },
};

// Stack a callback on a (possibly already-set) lifecycle method
// so other extensions adding their own onConfigure / onRemoved /
// onExecuted handlers don't get clobbered.
export function chainCallback(object, property, callback) {
  if (object == undefined) {
    console.error('chainCallback called on undefined object');
    return;
  }
  if (property in object) {
    const original = object[property];
    object[property] = function () {
      const r = original.apply(this, arguments);
      callback.apply(this, arguments);
      return r;
    };
  } else {
    object[property] = callback;
  }
}

// Base styles shared by both nodes' DOM widgets (the host wrapper,
// stacked canvases, strip cursor). Editor and viewer each add their
// own additional rules via their own style tags.
const BASE_STYLE_TAG_ID = 'timelineanim-base-style';
function ensureBaseStyles() {
  if (document.head.querySelector(`#${BASE_STYLE_TAG_ID}`)) return;
  const style = document.createElement('style');
  style.id = BASE_STYLE_TAG_ID;
  style.textContent = `
    .timelineanim-host {
      position: absolute;
      padding: 6px 8px;
      box-sizing: border-box;
      font: 11px monospace;
      color: #ddd;
      overflow: hidden;
    }
    .timelineanim-host canvas {
      display: block;
      width: 100%;
    }
    .timelineanim-host canvas + canvas {
      margin-top: 2px;
    }
    .timelineanim-strip-canvas {
      cursor: col-resize;
    }
  `;
  document.head.appendChild(style);
}
ensureBaseStyles();
