// SPDX-License-Identifier: MIT
// ComfyTimeline — universal auto-bind for consumer nodes.
//
// The JS half of the Python `comfy_timeline` helper. Any node (this
// pack OR a third party) that declares the standard timeline widgets —
// via `comfy_timeline.timeline_inputs()` or by hand — gets wired to the
// global TimelineModel automatically, with no custom JS:
//
//   - the standard widgets are hidden (the global Timeline bar is the
//     control surface);
//   - the model drives the widget values, so Python execute() reads the
//     live frame / range / fps the user set on the bar, baked into the
//     prompt at queue time.
//
// This binding is READ-ONLY (model → widget). A node that wants to
// *drive* the timeline (e.g. a "shot info" node that sets the range)
// should call `window.ComfyTimeline.model.setAnimRange(...)` etc.
// directly from its own JS — auto-bind deliberately does NOT push hidden
// widget edits back to the model (hidden widgets can't be user-edited,
// and chaining widget callbacks risks echo loops with third-party
// widget packs that fire `callback` on assignment).
//
// A node counts as a timeline consumer when it has a `current_frame`
// widget OR both `start_frame` and `end_frame` (distinctive enough to
// avoid hijacking an unrelated node that merely has an `fps` widget).
//
// Nodes that render their own timeline-aware UI self-subscribe for
// repaint and are skipped here.

import { app } from "/scripts/app.js";
import { chainCallback } from './shared.js';
import { getTimeline } from './timeline_model.js';

const SELF_MANAGED = new Set([
  'TimelineAnimation',
  'TimelineImageViewer',
  'FPT_VisualCrop',
  'FPT_PointTracker',
]);


function hideWidget(node, name) {
  const w = node.widgets?.find((x) => x.name === name);
  if (w) {
    w.type = 'hidden';
    w.hidden = true;
    w.computeSize = () => [0, -4];
  }
  return w;
}

function isConsumer(node) {
  const has = (n) => !!node.widgets?.find((x) => x.name === n);
  return has('current_frame') || (has('start_frame') && has('end_frame'));
}

// Idempotent bind: hides the present standard widgets, seeds them from
// the model, and mirrors model → widget on change. Stores a teardown on
// `node._ctlUnbind`. Re-callable after unbind (delete + undo).
function bind(node) {
  if (node._ctlUnbind) return;                 // already bound
  if (!isConsumer(node)) return;

  const { model } = getTimeline();
  const wFrame = hideWidget(node, 'current_frame');
  const wStart = hideWidget(node, 'start_frame');
  const wEnd = hideWidget(node, 'end_frame');
  const wFps = hideWidget(node, 'fps');

  // Seed from current model state (frames are ints — setCurrentFrame
  // rounds — so these widgets carry the int contract Python expects).
  const set = (w, v) => { if (w && w.value !== v) w.value = v; };
  set(wFrame, model.currentFrame);
  set(wStart, model.animStart);
  set(wEnd, model.animEnd);
  set(wFps, model.fps);

  // model -> widget (compare-before-write avoids redundant churn).
  const onFrame = (e) => set(wFrame, e.detail.frame);
  const onRange = (e) => { set(wStart, e.detail.animStart); set(wEnd, e.detail.animEnd); };
  const onFps = (e) => set(wFps, e.detail.fps);
  model.addEventListener('frame', onFrame);
  model.addEventListener('range', onRange);
  model.addEventListener('fps', onFps);

  node._ctlUnbind = () => {
    model.removeEventListener('frame', onFrame);
    model.removeEventListener('range', onRange);
    model.removeEventListener('fps', onFps);
    node._ctlUnbind = null;
  };
}

function unbind(node) {
  if (node._ctlUnbind) node._ctlUnbind();
}


app.registerExtension({
  name: 'ComfyTimeline.AutoBind',

  nodeCreated(node) {
    if (SELF_MANAGED.has(node.comfyClass)) return;
    if (!isConsumer(node)) return;

    // Bind now (the node may already be in the graph), and re-bind on
    // re-add (delete + undo re-inserts the same node object without
    // re-firing nodeCreated). The `_ctlUnbind` guard makes bind()
    // idempotent so the initial add isn't double-bound.
    bind(node);
    chainCallback(node, 'onAdded', function () { bind(this); });
    chainCallback(node, 'onRemoved', function () { unbind(this); });
  },
});
