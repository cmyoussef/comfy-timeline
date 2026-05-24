// Shared utilities for the timeline-animation pack.
//
// The cross-node playhead/range registry that used to live here
// (``window.timelineAnim``) is GONE — the global-timeline refactor
// replaced it with the public ComfyTimeline model (timeline_model.js,
// ``window.ComfyTimeline``). Nodes subscribe to that model directly.
// What remains shared between the editor and the viewer is just the
// chainCallback helper and the base DOM-widget host styles.

// Stack a callback on a (possibly already-set) lifecycle method so
// other extensions adding their own onConfigure / onRemoved /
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

// Base styles shared by both nodes' DOM widgets — the host wrapper and
// the single growable canvas each node hosts. (The timeline strip was
// removed; scrubbing now lives on the global bottom-panel bar.)
const BASE_STYLE_TAG_ID = 'timelineanim-base-style';
function ensureBaseStyles() {
  if (document.head.querySelector(`#${BASE_STYLE_TAG_ID}`)) return;
  const style = document.createElement('style');
  style.id = BASE_STYLE_TAG_ID;
  style.textContent = `
    /* Pattern from ssd_frame_compare / DualVideoCompare: host is a
       plain flex column, no position:absolute, no width/height
       constraints. ComfyUI's domWidget sets the outer dimensions
       inline; we distribute that height among children via flex. */
    .timelineanim-host {
      display: flex;
      flex-direction: column;
      overflow: hidden;
      box-sizing: border-box;
      padding: 6px 8px;
      font: 11px monospace;
      color: #ddd;
    }
    .timelineanim-host > canvas {
      width: 100%;
      display: block;
    }
    .timelineanim-host .timelineanim-curve-canvas,
    .timelineanim-host .timelineanim-image-canvas {
      flex: 1;
      min-height: 0;
    }
  `;
  document.head.appendChild(style);
}
ensureBaseStyles();
