"""Timeline Animation node — Maya Graph Editor-style per-frame curve.

V3 / API2 implementation. Sampling math (segment type, slope-at-key,
Hermite, default keys, parsing) is unchanged — only the class shell
uses ``io.ComfyNode`` / ``io.Schema`` / ``io.NodeOutput`` per the
``comfy_api.latest`` authoring stance.
"""

import json
import logging

from comfy_api.latest import io

logger = logging.getLogger(__name__)

_TANGENT_TYPES = {"auto", "spline", "linear", "stepped", "flat", "fixed"}


def _default_keys(start_frame, end_frame, min_value, max_value):
    """Two-key ramp from (start, min_value) to (end, max_value).

    Spans min/max rather than hardcoded 0->1 so first-paint stays
    inside the visible value range when the user has set min/max to
    something other than [0, 1]. JS ``_defaultCurve`` mirrors this.
    Default tangent type is ``auto`` (Catmull-Rom slopes).
    """
    return [
        {
            "frame": float(start_frame),
            "value": float(min_value),
            "in_type": "auto",
            "out_type": "auto",
        },
        {
            "frame": float(end_frame),
            "value": float(max_value),
            "in_type": "auto",
            "out_type": "auto",
        },
    ]


def _parse_keys(keys_store, start_frame, end_frame, min_value, max_value):
    """Parse ``keys_store`` JSON; fall back to the default ramp.

    Tolerates an empty string, malformed JSON, or per-key fields the
    JS layer hasn't introduced yet — the JS widget is the source of
    truth, but the Python contract still has to produce a sensible
    output for first-paint and headless workflows.
    """
    if not keys_store:
        return _default_keys(start_frame, end_frame, min_value, max_value)
    try:
        data = json.loads(keys_store)
    except (TypeError, json.JSONDecodeError):
        logger.warning(
            "TimelineAnimation: keys_store is not valid JSON; "
            "falling back to default min->max ramp.",
        )
        return _default_keys(start_frame, end_frame, min_value, max_value)

    keys = data.get("keys") if isinstance(data, dict) else data
    if not isinstance(keys, list) or len(keys) == 0:
        return _default_keys(start_frame, end_frame, min_value, max_value)

    parsed = []
    for k in keys:
        if not isinstance(k, dict):
            continue
        if "frame" not in k or "value" not in k:
            continue
        try:
            entry = {
                "frame": float(k["frame"]),
                "value": float(k["value"]),
            }
        except (TypeError, ValueError):
            continue
        in_type = k.get("in_type", "auto")
        out_type = k.get("out_type", "auto")
        entry["in_type"] = in_type if in_type in _TANGENT_TYPES else "auto"
        entry["out_type"] = out_type if out_type in _TANGENT_TYPES else "auto"
        if "in_slope" in k:
            try:
                entry["in_slope"] = float(k["in_slope"])
            except (TypeError, ValueError):
                pass
        if "out_slope" in k:
            try:
                entry["out_slope"] = float(k["out_slope"])
            except (TypeError, ValueError):
                pass
        parsed.append(entry)

    if not parsed:
        return _default_keys(start_frame, end_frame, min_value, max_value)

    parsed.sort(key=lambda k: k["frame"])
    return parsed


def _segment_type(a, b):
    """Maya's segment-type rule: stepped wins, then linear-both,
    else hermite. ``a.out_type`` and ``b.in_type`` together govern
    the segment between them.
    """
    a_out = a.get("out_type", "auto")
    b_in = b.get("in_type", "auto")
    if a_out == "stepped" or b_in == "stepped":
        return "stepped"
    if a_out == "linear" and b_in == "linear":
        return "linear"
    return "hermite"


def _chord(a, b):
    span = b["frame"] - a["frame"]
    if span == 0:
        return 0.0
    return (b["value"] - a["value"]) / span


def _slope_at(keys, idx, side):
    """Slope at ``keys[idx]`` on the given side ('out' or 'in').

    - flat: 0
    - spline / fixed: stored ``out_slope`` / ``in_slope``
    - linear: chord toward the relevant neighbour
    - auto (and stepped fallback): Catmull-Rom rule, with end-point
      fall-through to the one available neighbour's chord.
    """
    k = keys[idx]
    type_field = "out_type" if side == "out" else "in_type"
    slope_field = "out_slope" if side == "out" else "in_slope"
    type_ = k.get(type_field, "auto")

    if type_ == "flat":
        return 0.0
    if type_ in ("spline", "fixed"):
        try:
            return float(k.get(slope_field, 0.0))
        except (TypeError, ValueError):
            return 0.0
    if type_ == "linear":
        if side == "out" and idx + 1 < len(keys):
            return _chord(k, keys[idx + 1])
        if side == "in" and idx - 1 >= 0:
            return _chord(keys[idx - 1], k)
        return 0.0

    prev_k = keys[idx - 1] if idx - 1 >= 0 else None
    next_k = keys[idx + 1] if idx + 1 < len(keys) else None
    if prev_k is not None and next_k is not None:
        span = next_k["frame"] - prev_k["frame"]
        if span == 0:
            return 0.0
        return (next_k["value"] - prev_k["value"]) / span
    if next_k is not None:
        return _chord(k, next_k)
    if prev_k is not None:
        return _chord(prev_k, k)
    return 0.0


def _hermite(a_value, b_value, ma, mb, t):
    """Cubic Hermite. ``ma`` / ``mb`` are tangent vectors scaled by
    the segment width (slope * (b.frame - a.frame))."""
    t2 = t * t
    t3 = t2 * t
    h00 = 2.0 * t3 - 3.0 * t2 + 1.0
    h10 = t3 - 2.0 * t2 + t
    h01 = -2.0 * t3 + 3.0 * t2
    h11 = t3 - t2
    return h00 * a_value + h10 * ma + h01 * b_value + h11 * mb


def _sample_curve(keys, frame):
    """Sample the curve at ``frame`` with per-key tangent rules.

    Outside-range clamps to the nearest endpoint (constant
    pre/post-infinity — full cycle/linear modes deferred).
    """
    if frame <= keys[0]["frame"]:
        return keys[0]["value"]
    if frame >= keys[-1]["frame"]:
        return keys[-1]["value"]

    for i in range(len(keys) - 1):
        a, b = keys[i], keys[i + 1]
        if a["frame"] <= frame <= b["frame"]:
            span = b["frame"] - a["frame"]
            if span <= 0:
                return a["value"]
            seg = _segment_type(a, b)
            if seg == "stepped":
                return a["value"]
            t = (frame - a["frame"]) / span
            if seg == "linear":
                return a["value"] + t * (b["value"] - a["value"])
            ma = _slope_at(keys, i, "out") * span
            mb = _slope_at(keys, i + 1, "in") * span
            return _hermite(a["value"], b["value"], ma, mb, t)
    return keys[-1]["value"]


_DESCRIPTION = (
    "Maya Graph Editor-style timeline animation curve.\n\n"
    "Stores anchored keys in absolute (frame, value) coordinates so "
    "they survive zoom, pan, and range edits. Output is a per-frame "
    "list of floats across [start_frame, end_frame].\n\n"
    "Wire `float` to per-frame strength slots; wire `float_list` to "
    "nodes that take a list as a single input."
)


class TimelineAnimation(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="TimelineAnimation",
            display_name="Timeline Animation",
            category="Animation/Timeline",
            description=_DESCRIPTION,
            inputs=[
                io.String.Input(
                    "keys_store",
                    default="",
                    multiline=False,
                    tooltip="JSON-serialized {keys, view} blob owned by "
                            "the JS editor — hidden in the UI.",
                ),
                io.Int.Input(
                    "start_frame",
                    default=0, min=-9_007_199_254_740_991, max=9_007_199_254_740_991, step=1,
                    control_after_generate=False,
                    tooltip="First frame of the playable range. Driven by "
                            "the global Timeline bar (anim-range start); "
                            "hidden on the node.",
                ),
                io.Int.Input(
                    "end_frame",
                    default=100, min=-9_007_199_254_740_991, max=9_007_199_254_740_991, step=1,
                    control_after_generate=False,
                    tooltip="Last frame of the playable range (inclusive). "
                            "Driven by the global Timeline bar (anim-range "
                            "end); hidden on the node.",
                ),
                io.Int.Input(
                    "current_frame",
                    default=0, min=-9_007_199_254_740_991, max=9_007_199_254_740_991, step=1,
                    control_after_generate=False,
                    tooltip="Display-only playhead position. Driven by the "
                            "global Timeline bar; does NOT alter output.",
                ),
                io.Float.Input(
                    "min_value",
                    default=0.0, min=-10000.0, max=10000.0, step=0.001,
                    tooltip="Lower clamp on the per-frame output values.",
                ),
                io.Float.Input(
                    "max_value",
                    default=1.0, min=-10000.0, max=10000.0, step=0.001,
                    tooltip="Upper clamp on the per-frame output values.",
                ),
                io.Image.Input(
                    "bg_image",
                    optional=True,
                    tooltip="Reference image displayed behind the curve "
                            "(reserved for a future viewport overlay; "
                            "currently passes through unused).",
                ),
                # Baked per-frame values to seed the curve from. The
                # JS ``Build from Input`` button reads the echoed
                # payload (see ``ui`` in execute) and rebuilds
                # ``keys_store`` with one linear-tangent key per
                # index, placed at ``start_frame + index``. Optional
                # — workflows that author the curve in the JS editor
                # leave this disconnected.
                io.Float.Input(
                    "baked_keys",
                    optional=True,
                    force_input=True,
                    tooltip="Optional per-frame value list to seed the "
                            "curve from. Index 0 maps to start_frame; "
                            "values are echoed to the JS layer so the "
                            "'Build from Input' button can rebuild keys.",
                ),
            ],
            outputs=[
                # Slot 0 ``float`` is list-expanded — one downstream
                # execution per frame, required for any node whose
                # strength slot runs once per frame. Slot 1 is the same
                # data passed as a single Python list (FizzNodes
                # schedules, IPAdapter weights, anything that takes a
                # list as one input). Pinned by test_node_contract.
                io.Float.Output("float", is_output_list=True),
                io.Float.Output("float_list"),
                io.Int.Output("count"),
            ],
        )

    @classmethod
    def execute(
        cls,
        keys_store: str = "",
        start_frame: int = 0,
        end_frame: int = 100,
        current_frame: int = 0,
        min_value: float = 0.0,
        max_value: float = 1.0,
        bg_image=None,
        baked_keys=None,
    ) -> io.NodeOutput:
        # current_frame is the JS playhead — display-only, persisted
        # across save/load via the widget. Must NOT alter output,
        # otherwise queueing the workflow would silently bake the
        # playhead into the result.
        del current_frame, bg_image

        if end_frame < start_frame:
            start_frame, end_frame = end_frame, start_frame

        keys = _parse_keys(
            keys_store, start_frame, end_frame, min_value, max_value,
        )
        lo, hi = (
            (min_value, max_value)
            if min_value <= max_value
            else (max_value, min_value)
        )

        samples = []
        for f in range(start_frame, end_frame + 1):
            v = _sample_curve(keys, f)
            if v < lo:
                v = lo
            elif v > hi:
                v = hi
            samples.append(float(v))

        # Echo baked_keys to the JS layer (consumed by the editor's
        # ``Build from Input`` button via ``onExecuted``). Normalises
        # both the "list output" upstream (single Python list value)
        # and a scalar-wired upstream to a flat list; ``None`` means
        # the input is unwired and the JS button stays disabled.
        ui: dict = {}
        if baked_keys is not None:
            if isinstance(baked_keys, (list, tuple)):
                flat = [float(v) for v in baked_keys]
            else:
                flat = [float(baked_keys)]
            # ``ui`` values are flat-concatenated across batched runs
            # by ComfyUI's collation. One execute = one list, so the
            # JS receives ``message.baked_keys`` as our ``flat``.
            ui["baked_keys"] = flat
            ui["baked_start_frame"] = [start_frame]

        return io.NodeOutput(samples, samples, len(keys), ui=ui)
