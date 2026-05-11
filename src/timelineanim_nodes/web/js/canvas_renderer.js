// Pure-render layer for the TimelineAnimation node. Option A from
// the brief: HTML5 Canvas 2D, no vendor JS. Phase 2 was read-only;
// Phase 3 added pan/zoom; Phase 4 added selection/marquee/box-zoom;
// Phase 5 swaps the linear curve for Hermite-aware sampling and
// draws tangent handles for selected spline/fixed keys.

import {
  segmentType,
  slopeAt,
  sampleSegment,
  handleVector,
  tangentIsDraggable,
} from './sampler.js';

const TANGENT_HANDLE_LEN_PX = 40;

export class CanvasRenderer {
  constructor(curveCanvas, timelineCanvas) {
    this.curveCanvas = curveCanvas;
    this.curveCtx = curveCanvas.getContext('2d');
    this.timelineCanvas = timelineCanvas;
    this.timelineCtx = timelineCanvas.getContext('2d');
  }

  render({ curve, view, startFrame, endFrame, currentFrame,
           selection, marqueeRect, boxZoomRect }) {
    this._drawCurveCanvas(
      curve, view, selection, marqueeRect, boxZoomRect,
      startFrame, endFrame, currentFrame,
    );
    this._drawTimelineStrip(startFrame, endFrame, currentFrame);
  }

  _drawCurveCanvas(curve, view, selection, marqueeRect, boxZoomRect,
                   startFrame, endFrame, currentFrame) {
    const ctx = this.curveCtx;
    const w = this.curveCanvas.width;
    const h = this.curveCanvas.height;

    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, 0, w, h);

    const xOf = (frame) =>
      ((frame - view.frame_min) / (view.frame_max - view.frame_min)) * w;
    const yOf = (value) =>
      h - ((value - view.value_min) / (view.value_max - view.value_min)) * h;

    // Order matters: out-of-range overlay paints onto the bg first
    // so subsequent grid/curve/keys draw on top — the playable
    // range stays at full brightness, the rest is dimmed. Zero
    // line sits between grid and curve; current-frame line sits
    // between curve and tangent-handles so it doesn't visually
    // hide handle dots.
    this._drawOutOfRangeOverlay(ctx, w, h, startFrame, endFrame, xOf);
    this._drawGrid(ctx, w, h, view, xOf, yOf);
    this._drawZeroLine(ctx, w, h, view, yOf);
    this._drawAxes(ctx, w, h, view, xOf, yOf);
    this._drawCurve(ctx, curve, xOf, yOf);
    this._drawCurrentFrameLine(ctx, w, h, view, currentFrame, xOf);
    this._drawTangentHandles(ctx, curve, selection, view, w, h, xOf, yOf);
    this._drawKeys(ctx, curve, selection, xOf, yOf);
    if (marqueeRect) this._drawMarquee(ctx, marqueeRect);
    if (boxZoomRect) this._drawBoxZoom(ctx, boxZoomRect);
  }

  _drawOutOfRangeOverlay(ctx, w, h, startFrame, endFrame, xOf) {
    // Dim the parts of the curve canvas outside [start_frame,
    // end_frame] so the user can see at a glance what part of
    // their curve is inside the playable range. Drawn on the bg
    // before the grid so grid lines in the dimmed area are also
    // muted.
    if (!Number.isFinite(startFrame) || !Number.isFinite(endFrame)) return;
    const lo = Math.min(startFrame, endFrame);
    const hi = Math.max(startFrame, endFrame);
    ctx.save();
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    const xLo = xOf(lo);
    if (xLo > 0) {
      ctx.fillRect(0, 0, Math.min(xLo, w), h);
    }
    const xHi = xOf(hi);
    if (xHi < w) {
      ctx.fillRect(Math.max(0, xHi), 0, w - Math.max(0, xHi), h);
    }
    ctx.restore();
  }

  _drawZeroLine(ctx, w, h, view, yOf) {
    // Horizontal reference line at value=0 — only drawn if zero
    // is currently visible in the Y range. Brighter than grid
    // lines but quieter than the curve so it reads as a reference,
    // not a feature.
    if (view.value_min > 0 || view.value_max < 0) return;
    const y = Math.round(yOf(0)) + 0.5;
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.restore();
  }

  _drawCurrentFrameLine(ctx, w, h, view, currentFrame, xOf) {
    // Project the playhead onto the curve canvas so the user can
    // see the exact frame they're scrubbing to relative to the
    // curve shape. Dashed yellow to match the strip's playhead
    // colour but visually distinct from the curve.
    if (!Number.isFinite(currentFrame)) return;
    if (currentFrame < view.frame_min || currentFrame > view.frame_max) return;
    const x = Math.round(xOf(currentFrame)) + 0.5;
    ctx.save();
    ctx.strokeStyle = 'rgba(255,200,0,0.7)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.restore();
  }

  _drawGrid(ctx, w, h, view, xOf, yOf) {
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;

    const fStep = niceStep(view.frame_max - view.frame_min, 10);
    let f = Math.ceil(view.frame_min / fStep) * fStep;
    while (f <= view.frame_max) {
      // 0.5 offset so 1-pixel strokes land on a single device pixel
      // rather than straddling two and rendering blurry.
      const x = Math.round(xOf(f)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      f += fStep;
    }

    const vStep = niceStep(view.value_max - view.value_min, 6);
    let v = Math.ceil(view.value_min / vStep) * vStep;
    while (v <= view.value_max) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      v += vStep;
    }
  }

  _drawAxes(ctx, w, h, view, xOf, yOf) {
    ctx.fillStyle = 'rgba(255,255,255,0.55)';
    ctx.font = '10px monospace';
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';

    const fStep = niceStep(view.frame_max - view.frame_min, 10);
    let f = Math.ceil(view.frame_min / fStep) * fStep;
    while (f <= view.frame_max) {
      ctx.fillText(formatFrame(f), xOf(f) + 2, h - 4);
      f += fStep;
    }

    const vStep = niceStep(view.value_max - view.value_min, 6);
    let v = Math.ceil(view.value_min / vStep) * vStep;
    while (v <= view.value_max) {
      ctx.fillText(formatValue(v, vStep), 4, yOf(v) - 2);
      v += vStep;
    }
  }

  _drawCurve(ctx, curve, xOf, yOf) {
    const keys = curve.keys;
    if (!keys.length) return;
    ctx.strokeStyle = 'rgba(120,180,255,0.95)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    let firstPoint = true;
    for (let i = 0; i < keys.length - 1; i++) {
      const samples = sampleSegment(keys, i);
      for (const s of samples) {
        const x = xOf(s.frame);
        const y = yOf(s.value);
        if (firstPoint) {
          ctx.moveTo(x, y);
          firstPoint = false;
        } else {
          ctx.lineTo(x, y);
        }
      }
    }
    ctx.stroke();
  }

  _drawTangentHandles(ctx, curve, selection, view, w, h, xOf, yOf) {
    const sel = selection || new Set();
    if (sel.size === 0) return;
    const keys = curve.keys;
    ctx.save();
    ctx.strokeStyle = 'rgba(120,180,255,0.6)';
    ctx.fillStyle = 'rgba(120,180,255,0.95)';
    ctx.lineWidth = 1;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!sel.has(k)) continue;
      const cx = xOf(k.frame);
      const cy = yOf(k.value);
      // ``out`` handle on the right of the key; ``in`` on the left.
      // Only drawn for spline/fixed (the only tangent types whose
      // slope is user-settable — auto/flat/linear/stepped derive
      // implicitly so there's nothing for the user to grab).
      if (tangentIsDraggable(k, 'out')) {
        const slope = slopeAt(keys, i, 'out');
        const hv = handleVector(slope, view, w, h, TANGENT_HANDLE_LEN_PX);
        const hx = cx + hv.dx;
        const hy = cy + hv.dy;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(hx, hy);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      if (tangentIsDraggable(k, 'in')) {
        const slope = slopeAt(keys, i, 'in');
        const hv = handleVector(slope, view, w, h, TANGENT_HANDLE_LEN_PX);
        const hx = cx - hv.dx;
        const hy = cy - hv.dy;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(hx, hy);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawKeys(ctx, curve, selection, xOf, yOf) {
    const sel = selection || new Set();
    for (const k of curve.keys) {
      const x = xOf(k.frame);
      const y = yOf(k.value);
      const selected = sel.has(k);
      ctx.fillStyle = '#ffd54a';
      ctx.strokeStyle = selected ? '#ffffff' : '#000000';
      ctx.lineWidth = selected ? 2 : 1;
      ctx.beginPath();
      ctx.arc(x, y, selected ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }

  _drawMarquee(ctx, rect) {
    const x0 = Math.min(rect.x0, rect.x1);
    const x1 = Math.max(rect.x0, rect.x1);
    const y0 = Math.min(rect.y0, rect.y1);
    const y1 = Math.max(rect.y0, rect.y1);
    ctx.save();
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }

  _drawBoxZoom(ctx, rect) {
    const x0 = Math.min(rect.x0, rect.x1);
    const x1 = Math.max(rect.x0, rect.x1);
    const y0 = Math.min(rect.y0, rect.y1);
    const y1 = Math.max(rect.y0, rect.y1);
    ctx.save();
    ctx.fillStyle = 'rgba(120,180,255,0.12)';
    ctx.strokeStyle = 'rgba(120,180,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }

  _drawTimelineStrip(startFrame, endFrame, currentFrame) {
    const ctx = this.timelineCtx;
    const w = this.timelineCanvas.width;
    const h = this.timelineCanvas.height;

    ctx.fillStyle = '#1a1a1a';
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = '#444';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);

    // Strip extent is the curve's output domain — fixed by the
    // user's [start_frame, end_frame] widgets. Doesn't auto-grow.
    const span = endFrame - startFrame;
    if (span <= 0) return;

    const labels = computeStripLabels(startFrame, endFrame, w);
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

    // Playhead — drag + cross-node sync via window.timelineAnim.
    // Visually clamp to strip edges if currentFrame is outside
    // [start, end] (e.g. a peer node broadcast a frame outside our
    // local domain). The text frame number remains accurate via
    // the widget; only the on-strip glyph clamps.
    const t = Math.max(0, Math.min(1, (currentFrame - startFrame) / span));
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
}


// Standard "nice number" axis tick spacing — 1, 2, or 5 times a power
// of 10. Handles fractional value spans (the 0->1 default) which
// v2's integer-only [1, 2, 5, 10, 25, ...] ladder couldn't.
function niceStep(span, target) {
  if (span <= 0 || !Number.isFinite(span)) return 1;
  const raw = span / Math.max(1, target);
  const exp = Math.floor(Math.log10(raw));
  const mag = Math.pow(10, exp);
  const norm = raw / mag;
  let nice;
  if (norm < 1.5) nice = 1;
  else if (norm < 3.5) nice = 2;
  else if (norm < 7.5) nice = 5;
  else nice = 10;
  return nice * mag;
}

function formatFrame(f) {
  return String(Math.round(f));
}

function formatValue(v, step) {
  if (step >= 1)    return v.toFixed(0);
  if (step >= 0.1)  return v.toFixed(1);
  if (step >= 0.01) return v.toFixed(2);
  return v.toFixed(3);
}

// Same shape as v2's smart-spacing — keep ~6-12 labels regardless
// of the absolute frame range. Integer-only here is appropriate
// because the strip's domain is whole-shot frames, not fractional.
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
  // aligned startFrames produce evenly-spaced ticks.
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
