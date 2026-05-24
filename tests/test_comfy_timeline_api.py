"""ComfyTimeline public API — Python helper (comfy_timeline) + the JS
auto-bind that wires standard widgets to the global model.

Python parts run for real (comfy_api gated via importorskip where the
io factory is needed). The JS auto-bind is pinned by text checks.
"""

from pathlib import Path

import pytest

_REPO = Path(__file__).resolve().parent.parent
_JS_DIR = _REPO / "src" / "timelineanim_nodes" / "web" / "js"
_AUTOBIND = _JS_DIR / "timeline_autobind.js"


# ---- Python helper: names + read_timeline (no comfy needed) --------


def test_input_name_constants():
    import comfy_timeline as ct
    assert ct.TIMELINE_INPUT_NAMES == (
        "current_frame", "start_frame", "end_frame", "fps",
    ), "Standard widget names are the JS<->Python contract; don't drift."
    assert ct.FRAME_INPUT == "current_frame"
    assert ct.START_INPUT == "start_frame"
    assert ct.END_INPUT == "end_frame"
    assert ct.FPS_INPUT == "fps"


def test_js_python_widget_name_parity():
    """Every Python TIMELINE_INPUT_NAMES entry must appear in the JS
    auto-bind. The JS<->Python widget-name contract was previously
    enforced only from the Python side (a comment said "keep in sync");
    pin it from both halves so a rename on either side fails here.
    """
    import comfy_timeline as ct
    autobind = _autobind()
    for name in ct.TIMELINE_INPUT_NAMES:
        assert f"'{name}'" in autobind, (
            f"timeline_autobind.js doesn't reference '{name}' — JS<->Python "
            "widget-name contract drift."
        )


def test_read_timeline_unpacks_and_coerces():
    from comfy_timeline import read_timeline, TimelineState
    tl = read_timeline(current_frame=12.0, start_frame=1, end_frame=100, fps=23.976)
    assert isinstance(tl, TimelineState)
    assert tl.current_frame == 12 and isinstance(tl.current_frame, int)
    assert tl.start_frame == 1
    assert tl.end_frame == 100
    assert tl.fps == pytest.approx(23.976)


def test_read_timeline_tolerates_extra_and_missing_kwargs():
    """``read_timeline(**all_node_kwargs)`` must work — it ignores
    unrelated kwargs and falls back to defaults for absent ones.
    """
    from comfy_timeline import read_timeline
    tl = read_timeline(image="x", current_frame=5, foo=1)
    assert tl.current_frame == 5
    assert tl.start_frame == 0 and tl.end_frame == 100 and tl.fps == 24.0


def test_read_timeline_rejects_hostile_values():
    """bool / NaN / inf / non-numeric must coerce to the default, not a
    plausible-but-wrong value (True->1, NaN->divide hazard downstream)."""
    from comfy_timeline import read_timeline
    assert read_timeline(current_frame=True).current_frame == 0
    assert read_timeline(current_frame=False).current_frame == 0
    assert read_timeline(current_frame="abc").current_frame == 0
    assert read_timeline(current_frame=None).current_frame == 0
    assert read_timeline(start_frame=float("nan")).start_frame == 0
    assert read_timeline(fps=float("nan")).fps == 24.0
    assert read_timeline(fps=float("inf")).fps == 24.0
    assert read_timeline(fps=True).fps == 24.0
    # Valid values still pass through (int coercion rounds floats).
    assert read_timeline(current_frame=12.6).current_frame == 13
    assert read_timeline(fps=23.976).fps == pytest.approx(23.976)


def test_read_timeline_bound_flag():
    """``bound`` = were timeline inputs actually supplied. current_frame
    alone, or start+end together, count; start alone does NOT; no
    timeline kwargs -> False.
    """
    from comfy_timeline import read_timeline
    assert read_timeline(current_frame=3).bound is True
    assert read_timeline(start_frame=5, end_frame=9).bound is True
    assert read_timeline(start_frame=5).bound is False
    assert read_timeline(end_frame=9).bound is False
    assert read_timeline(fps=30).bound is False
    assert read_timeline(foo=1).bound is False
    assert read_timeline().bound is False


# ---- Python helper: timeline_inputs() (needs comfy_api) ------------


def test_timeline_inputs_emits_standard_inputs():
    pytest.importorskip("comfy_api")
    from comfy_timeline import timeline_inputs
    inputs = timeline_inputs()
    ids = [i.id for i in inputs]
    assert ids == ["current_frame", "start_frame", "end_frame", "fps"]
    by_id = {i.id: i for i in inputs}
    assert by_id["current_frame"].io_type == "INT"
    assert by_id["start_frame"].io_type == "INT"
    assert by_id["end_frame"].io_type == "INT"
    # fps is FLOAT so NTSC rates (23.976/29.97) survive.
    assert by_id["fps"].io_type == "FLOAT"


def test_timeline_inputs_subsets():
    pytest.importorskip("comfy_api")
    from comfy_timeline import timeline_inputs
    assert [i.id for i in timeline_inputs(range=False, fps=False)] == ["current_frame"]
    assert [i.id for i in timeline_inputs(frame=False, fps=False)] == ["start_frame", "end_frame"]
    assert [i.id for i in timeline_inputs(frame=False, range=False)] == ["fps"]


def test_timeline_inputs_are_optional_by_default():
    pytest.importorskip("comfy_api")
    from comfy_timeline import timeline_inputs
    for i in timeline_inputs():
        assert i.optional is True, (
            f"{i.id} should be optional so a node validates even if the "
            "widget is absent."
        )


def test_timeline_inputs_stay_widgets_not_sockets():
    """CONTRACT: timeline inputs must stay WIDGET inputs (no force_input).
    A force-input socket left unconnected drops out of the prompt, and
    read_timeline would silently fall back to defaults — wrong-length
    sequences with no error.
    """
    pytest.importorskip("comfy_api")
    from comfy_timeline import timeline_inputs
    for i in timeline_inputs():
        assert not getattr(i, "force_input", False), (
            f"{i.id} must not be force_input — keep it a widget so its "
            "value serializes into the prompt."
        )


def test_timeline_int_inputs_disable_control_after_generate():
    """An INT widget can otherwise get an increment/randomize 'control
    after generate' combo that fights the timeline."""
    pytest.importorskip("comfy_api")
    from comfy_timeline import timeline_inputs
    for i in timeline_inputs():
        if i.io_type == "INT":
            assert getattr(i, "control_after_generate", False) is False, (
                f"{i.id} must set control_after_generate=False."
            )


# ---- JS auto-bind --------------------------------------------------


def _autobind() -> str:
    return _AUTOBIND.read_text(encoding="utf-8")


def test_autobind_file_exists_and_registers():
    assert _AUTOBIND.is_file(), f"timeline_autobind.js missing at {_AUTOBIND}"
    js = _autobind()
    assert "ComfyTimeline.AutoBind" in js
    assert "nodeCreated(node)" in js
    assert "getTimeline()" in js


def test_autobind_gates_on_timeline_consumer():
    """Bind only nodes with current_frame OR (start_frame AND end_frame)
    — so an unrelated node that merely has an `fps` widget isn't hijacked.
    """
    js = _autobind()
    assert "isConsumer" in js
    assert "has('current_frame')" in js
    assert "has('start_frame') && has('end_frame')" in js, (
        "Consumer gate must be current_frame OR (start_frame && end_frame)."
    )


def test_autobind_skips_self_managed_nodes():
    js = _autobind()
    assert "SELF_MANAGED" in js
    for cls in ["'TimelineAnimation'", "'TimelineImageViewer'",
                "'FPT_VisualCrop'", "'FPT_PointTracker'"]:
        assert cls in js, f"{cls} must be in SELF_MANAGED (it self-subscribes)."


def test_autobind_mirrors_model_to_widgets():
    js = _autobind()
    assert "model.addEventListener('frame'" in js
    assert "model.addEventListener('range'" in js
    assert "model.addEventListener('fps'" in js
    assert "hideWidget" in js, "Auto-bound widgets are hidden (bar is the UI)."


def test_autobind_seeds_anim_range_not_play_range():
    """start_frame/end_frame mirror the ANIM range. Using the PLAY range
    here would be a silent-correctness bug (visually plausible, wrong
    value into the prompt). Pin the anim-range source + the negative.
    """
    js = _autobind()
    assert "model.animStart" in js and "model.animEnd" in js, (
        "Auto-bind must mirror the anim range into start/end widgets."
    )
    assert "model.playStart" not in js and "model.playEnd" not in js, (
        "Auto-bind must NOT use the play range for start/end widgets."
    )


def test_autobind_is_read_only_no_widget_callback_chaining():
    """Auto-bind is model→widget ONLY. It must NOT chain widget callbacks
    to push hidden widget edits back to the model: hidden widgets can't
    be user-edited, and chaining risks an echo loop with third-party
    widget packs that fire `callback` on assignment. Driving the timeline
    is done via `model.*` directly (documented), not via auto-bind.
    """
    js = _autobind()
    assert "wFrame.callback" not in js and "chainCallback(wFrame" not in js, (
        "Auto-bind must not chain widget callbacks (read-only mirror)."
    )
    assert "model.setCurrentFrame(wFrame" not in js, (
        "Auto-bind must not push hidden widget edits back to the model."
    )


def test_autobind_rebinds_on_re_add_idempotently():
    """nodeCreated doesn't re-fire after delete+undo, so auto-bind must
    re-bind on onAdded — guarded so the initial create isn't double-bound.
    """
    js = _autobind()
    assert "chainCallback(node, 'onAdded'" in js, (
        "Auto-bind must re-bind on re-add (delete+undo)."
    )
    assert "if (node._ctlUnbind) return" in js, (
        "bind() must be idempotent (guarded by _ctlUnbind)."
    )


def test_autobind_cleans_up_on_removed():
    js = _autobind()
    assert "_ctlUnbind" in js, "Auto-bind must store a teardown on the node."
    for ev in ["removeEventListener('frame'", "removeEventListener('range'",
               "removeEventListener('fps'"]:
        assert ev in js, f"Auto-bind teardown must {ev}…)."
    rm = js.find("chainCallback(node, 'onRemoved'")
    assert rm > 0, "Auto-bind must tear down on node removal."
    assert "unbind(this)" in js[rm:rm + 200], (
        "onRemoved must call unbind() to remove the model listeners."
    )
