// Curve math shared between the renderer (drawing the curve and
// tangent handles) and the Interaction class (hit-testing handles
// and computing slope from cursor position during drag). Mirrors
// the Python helpers in node_timeline_animation.py — segment-type
// rule, slope-at-key rule, cubic Hermite — so client and server
// agree on what the curve looks like.

export function segmentType(a, b) {
  if (a.out_type === 'stepped' || b.in_type === 'stepped') return 'stepped';
  if (a.out_type === 'linear' && b.in_type === 'linear') return 'linear';
  return 'hermite';
}

export function chord(a, b) {
  const span = b.frame - a.frame;
  if (span === 0) return 0;
  return (b.value - a.value) / span;
}

export function slopeAt(keys, idx, side) {
  const k = keys[idx];
  const type = side === 'out' ? k.out_type : k.in_type;
  if (type === 'flat') return 0;
  if (type === 'spline' || type === 'fixed') {
    const slope = side === 'out' ? k.out_slope : k.in_slope;
    return Number.isFinite(slope) ? slope : 0;
  }
  if (type === 'linear') {
    if (side === 'out') {
      return idx + 1 < keys.length ? chord(k, keys[idx + 1]) : 0;
    }
    return idx - 1 >= 0 ? chord(keys[idx - 1], k) : 0;
  }
  // 'auto' (and 'stepped' fallback) — Catmull-Rom rule with end-
  // point fall-through. Matches Python's _slope_at exactly.
  const prev = idx - 1 >= 0 ? keys[idx - 1] : null;
  const next = idx + 1 < keys.length ? keys[idx + 1] : null;
  if (prev && next) {
    const span = next.frame - prev.frame;
    if (span === 0) return 0;
    return (next.value - prev.value) / span;
  }
  if (next) return chord(k, next);
  if (prev) return chord(prev, k);
  return 0;
}

export function hermite(aValue, bValue, ma, mb, t) {
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * aValue + h10 * ma + h01 * bValue + h11 * mb;
}

const SAMPLES_PER_HERMITE_SEGMENT = 30;

// Returns an array of { frame, value } points to draw a polyline
// for one curve segment. The renderer concatenates per-segment
// samples into one stroked path.
export function sampleSegment(keys, i) {
  const a = keys[i];
  const b = keys[i + 1];
  const span = b.frame - a.frame;
  if (span <= 0) {
    return [{ frame: a.frame, value: a.value }];
  }
  const seg = segmentType(a, b);
  if (seg === 'stepped') {
    // Step shape: hold a's value across the segment, jump at b.frame.
    return [
      { frame: a.frame,        value: a.value },
      { frame: b.frame,        value: a.value },
      { frame: b.frame,        value: b.value },
    ];
  }
  if (seg === 'linear') {
    return [
      { frame: a.frame, value: a.value },
      { frame: b.frame, value: b.value },
    ];
  }
  const ma = slopeAt(keys, i, 'out') * span;
  const mb = slopeAt(keys, i + 1, 'in') * span;
  const out = [];
  for (let s = 0; s <= SAMPLES_PER_HERMITE_SEGMENT; s++) {
    const t = s / SAMPLES_PER_HERMITE_SEGMENT;
    out.push({
      frame: a.frame + t * span,
      value: hermite(a.value, b.value, ma, mb, t),
    });
  }
  return out;
}

// Returns the canvas-pixel offset vector (from a key's centre) for
// drawing a tangent handle of length ``lengthPx`` along the given
// slope. Slope is in (value-units / frame-units); the function
// accounts for canvas-Y-inversion and the asymmetric pixel-per-unit
// ratios on the two axes.
export function handleVector(slope, view, canvasW, canvasH, lengthPx) {
  const fspan = view.frame_max - view.frame_min;
  const vspan = view.value_max - view.value_min;
  const dxFrame = canvasW / fspan;          // canvas px per +1 frame
  const dyValue = -canvasH / vspan;          // canvas px per +1 value (inverted)
  // Direction vector in canvas pixels for a unit step in frame space:
  //   df=1 -> dx=dxFrame, dv=slope -> dy=slope * dyValue
  const dirX = dxFrame;
  const dirY = slope * dyValue;
  const mag = Math.hypot(dirX, dirY);
  if (mag === 0) return { dx: lengthPx, dy: 0 };
  return {
    dx: lengthPx * dirX / mag,
    dy: lengthPx * dirY / mag,
  };
}

// Returns true when a key's tangent on the given side is user-
// settable — i.e. has a draggable handle. ``auto``/``flat``/
// ``linear``/``stepped`` derive their slopes implicitly and don't
// need a handle.
export function tangentIsDraggable(key, side) {
  const type = side === 'out' ? key.out_type : key.in_type;
  return type === 'spline' || type === 'fixed';
}

// Single-frame curve sampling — mirrors Python's _sample_curve.
// Used by the editor when inserting a key (Ctrl+click) so the new
// key's value lies ON the rendered curve regardless of segment
// type, instead of straight-line linear interp that would put it
// off the curve for any 3+ key auto curve or any spline/fixed
// segment.
export function sampleAt(keys, frame) {
  if (keys.length === 0) return 0;
  if (frame <= keys[0].frame) return keys[0].value;
  const last = keys[keys.length - 1];
  if (frame >= last.frame) return last.value;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (a.frame <= frame && frame <= b.frame) {
      const span = b.frame - a.frame;
      if (span <= 0) return a.value;
      const seg = segmentType(a, b);
      if (seg === 'stepped') return a.value;
      const t = (frame - a.frame) / span;
      if (seg === 'linear') return a.value + t * (b.value - a.value);
      const ma = slopeAt(keys, i, 'out') * span;
      const mb = slopeAt(keys, i + 1, 'in') * span;
      return hermite(a.value, b.value, ma, mb, t);
    }
  }
  return last.value;
}
