# SPDX-License-Identifier: MIT
"""comfy_timeline — Python side of the ComfyTimeline standard.

The global timeline state (playhead, anim range, fps) lives in the
frontend (``window.ComfyTimeline``) and rides the workflow JSON via
``app.graph.extra.timeline``. ComfyUI only re-runs a node when its
*inputs* change, so the way a Python node "connects to the timeline" is
by declaring standard widget inputs that the frontend auto-binds to the
global Timeline bar. The user sets the frame/range/fps on the bar; the
frontend mirrors those values into every consumer's widgets; the values
bake into the prompt at queue time and arrive in ``execute()`` as plain
kwargs — cache-correct, no shared server state.

Usage in any node (this pack OR a third-party pack)::

    from comfy_api.latest import io
    try:
        from comfy_timeline import timeline_inputs, read_timeline
    except ImportError:                       # timeline pack not installed
        timeline_inputs = lambda **k: []
        read_timeline = None

    class MyNode(io.ComfyNode):
        @classmethod
        def define_schema(cls):
            return io.Schema(
                node_id="MyNode",
                inputs=[io.Image.Input("image"), *timeline_inputs()],
            )

        @classmethod
        def execute(cls, image, **tl):
            f = read_timeline(**tl).current_frame   # the live playhead
            ...

CONTRACT (do not violate, or the binding silently breaks):
  - The timeline inputs MUST stay *widget* inputs. Do NOT convert them
    to sockets (``force_input=True``): an unconnected force-input drops
    out of the prompt entirely and ``read_timeline`` would silently fall
    back to defaults. The JS auto-bind hides the widgets but they still
    serialize their widget value into the prompt.
  - The widget *names* below are the JS<->Python contract. Keep them in
    sync with ``web/js/timeline_autobind.js``.

The soft ``try/except`` import is recommended for third-party packs
because module import order across custom_nodes is not guaranteed (this
pack adds its ``src/`` to ``sys.path`` when it loads).
"""

import math
from typing import NamedTuple

__version__ = "1.0.0"

# A node may opt into any subset; ``timeline_inputs()`` emits these names
# and the JS auto-bind keys off them. Keep in sync with
# web/js/timeline_autobind.js.
FRAME_INPUT = "current_frame"
START_INPUT = "start_frame"
END_INPUT = "end_frame"
FPS_INPUT = "fps"
TIMELINE_INPUT_NAMES = (FRAME_INPUT, START_INPUT, END_INPUT, FPS_INPUT)

# Frame bound = JS Number.MAX_SAFE_INTEGER (2**53 - 1): effectively
# unbounded, yet exactly representable across the JS<->Python boundary
# (0xffffffffffffffff would lose precision once mirrored into JS).
_FRAME_LIMIT = 9_007_199_254_740_991

# Defaults (single source of truth, shared by signature + coercion).
_DEF_FRAME = 0
_DEF_START = 0
_DEF_END = 100
_DEF_FPS = 24.0

_UNSET = object()


class TimelineState(NamedTuple):
    """Unpacked timeline values for one ``execute()`` call.

    ``bound`` is True when at least one timeline input was actually
    supplied to ``read_timeline`` (i.e. the node declared the inputs and
    they reached execute), False when it was called with only unrelated
    kwargs — a cheap guard against "forgot timeline_inputs()". It does
    NOT detect "frontend pack absent": Python only sees the prompt value,
    which is the widget default when nothing drove it.
    """

    current_frame: int
    start_frame: int
    end_frame: int
    fps: float
    bound: bool


def timeline_inputs(*, frame: bool = True, range: bool = True,
                    fps: bool = True, optional: bool = True) -> list:
    """Return the standard ComfyTimeline ``io.*.Input`` definitions.

    Splat the result into a node's ``io.Schema(inputs=[...])``. The
    frontend auto-binds these widgets to the global Timeline bar (hides
    them and drives them from the model), so the node reads the live
    playhead / range / fps the user set on the bar.

    ``control_after_generate=False`` is set explicitly on the integer
    inputs: without it the frontend may attach an increment/randomize
    "control after generate" combo to an INT widget, which would mutate
    the frame out from under the timeline after every queue.

    Args:
        frame:   include ``current_frame`` (the playhead).
        range:   include ``start_frame`` + ``end_frame`` (the anim range).
        fps:     include ``fps`` (FLOAT — supports NTSC rates).
        optional: mark the inputs optional (default True).

    ``io`` is imported lazily so this module stays importable for plain
    reads (TIMELINE_INPUT_NAMES / read_timeline) where comfy_api is not
    on the path.
    """
    from comfy_api.latest import io

    inputs = []
    if frame:
        inputs.append(io.Int.Input(
            FRAME_INPUT, default=_DEF_FRAME, min=-_FRAME_LIMIT, max=_FRAME_LIMIT,
            step=1, control_after_generate=False, optional=optional,
            tooltip="Global timeline playhead. Driven by the Timeline "
                    "bottom-panel bar; hidden on the node.",
        ))
    if range:
        inputs.append(io.Int.Input(
            START_INPUT, default=_DEF_START, min=-_FRAME_LIMIT, max=_FRAME_LIMIT,
            step=1, control_after_generate=False, optional=optional,
            tooltip="Anim-range start. Driven by the Timeline bar; "
                    "hidden on the node.",
        ))
        inputs.append(io.Int.Input(
            END_INPUT, default=_DEF_END, min=-_FRAME_LIMIT, max=_FRAME_LIMIT,
            step=1, control_after_generate=False, optional=optional,
            tooltip="Anim-range end (inclusive). Driven by the Timeline "
                    "bar; hidden on the node.",
        ))
    if fps:
        inputs.append(io.Float.Input(
            FPS_INPUT, default=_DEF_FPS, min=0.001, max=1000.0, step=0.001,
            optional=optional,
            tooltip="Playback frames per second. Driven by the Timeline "
                    "bar; hidden on the node.",
        ))
    return inputs


def _to_int(v, default: int) -> int:
    # Reject bool explicitly (True/False would coerce to 1/0 silently).
    if isinstance(v, bool):
        return default
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):
        return default
    return int(round(f))


def _to_float(v, default: float) -> float:
    if isinstance(v, bool):
        return default
    try:
        f = float(v)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(f):       # NaN/inf fps would poison downstream math
        return default
    return f


def read_timeline(*, current_frame=_UNSET, start_frame=_UNSET,
                   end_frame=_UNSET, fps=_UNSET, **_ignored) -> TimelineState:
    """Unpack the standard timeline kwargs into a ``TimelineState``.

    Tolerates extra kwargs (so ``read_timeline(**all_node_kwargs)``
    works), missing ones (falls back to defaults), and hostile values
    (None/''/'abc'/NaN/inf/bool → default). Frame/range coerce to int;
    fps stays float (NTSC rates like 23.976). Stateless and thread-safe.
    """
    bound = (
        current_frame is not _UNSET
        or (start_frame is not _UNSET and end_frame is not _UNSET)
    )
    return TimelineState(
        current_frame=_DEF_FRAME if current_frame is _UNSET else _to_int(current_frame, _DEF_FRAME),
        start_frame=_DEF_START if start_frame is _UNSET else _to_int(start_frame, _DEF_START),
        end_frame=_DEF_END if end_frame is _UNSET else _to_int(end_frame, _DEF_END),
        fps=_DEF_FPS if fps is _UNSET else _to_float(fps, _DEF_FPS),
        bound=bound,
    )


__all__ = [
    "__version__",
    "timeline_inputs",
    "read_timeline",
    "TimelineState",
    "TIMELINE_INPUT_NAMES",
    "FRAME_INPUT",
    "START_INPUT",
    "END_INPUT",
    "FPS_INPUT",
]
