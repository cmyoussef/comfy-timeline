"""Global Timeline Refactor — Phase 2 (global bar view) JS-asset pins.

``global_timeline.js`` is a VIEW over the TimelineModel rendered as a
ComfyUI bottom-panel tab. Pure file/text checks (no JS runner). They
pin the bar's contract: it docks via the bottom-panel tab API, owns no
frame state (it drives the model and reads it back), and exposes the
full Maya-parity surface (ruler scrub + playhead + keyframe ticks,
range slider, transport, fps + frame + range fields).
"""

from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
_WEB = _REPO / "src" / "timelineanim_nodes" / "web"
_JS_DIR = _WEB / "js"
_BAR = _JS_DIR / "global_timeline.js"
_CSS = _WEB / "global_timeline.css"


def _bar_js() -> str:
    return _BAR.read_text(encoding="utf-8")


# ---- files exist ---------------------------------------------------


def test_global_timeline_files_exist():
    assert _BAR.is_file(), f"global_timeline.js missing at {_BAR}"
    assert _CSS.is_file(), f"global_timeline.css missing at {_CSS}"


# ---- docks as a bottom-panel tab -----------------------------------


def test_bar_registers_bottom_panel_tab():
    """Locked decision: dock via the bottom-panel tab API, not a fixed
    strip. The custom-tab contract is type:'custom' + render(el) +
    destroy() (verified against the 1.43.18 frontend bundle).
    """
    js = _bar_js()
    assert "bottomPanelTabs" in js, (
        "Bar must register a bottom-panel tab via "
        "registerExtension({ bottomPanelTabs: [...] })."
    )
    assert "type: 'custom'" in js, (
        "Tab must be type:'custom' so render(el) receives a DOM element."
    )
    assert "render: (el)" in js or "render:(el)" in js, (
        "Custom tab must provide render(el) to populate the panel."
    )
    assert "destroy:" in js, (
        "Custom tab must provide destroy() to tear down on unmount."
    )


def test_bar_css_loaded_via_link_in_setup():
    """Convention: CSS via <link> in setup(), not inline <style> at
    module top, and pathed off import.meta.url so the served URL prefix
    doesn't matter.
    """
    js = _bar_js()
    assert "import.meta.url" in js, (
        "CSS href must be built from import.meta.url."
    )
    assert "rel = 'stylesheet'" in js or 'rel = "stylesheet"' in js, (
        "Bar must inject a <link rel=stylesheet> for global_timeline.css."
    )
    assert "global_timeline.css" in js


# ---- model-driven (owns no frame state) ----------------------------


def test_bar_binds_to_the_model_singleton():
    js = _bar_js()
    assert "from './timeline_model.js'" in js, (
        "Bar must import the model module."
    )
    assert "getTimeline()" in js, (
        "Bar must obtain the shared singleton via getTimeline()."
    )
    assert "this.model" in js and "this.curves" in js, (
        "Bar must hold references to model + curves, not its own state."
    )


def test_bar_subscribes_to_model_events():
    """The bar repaints / re-syncs when the model changes. Pin the
    event subscription so a refactor that drops it (and freezes the bar)
    surfaces here.
    """
    js = _bar_js()
    assert "addEventListener" in js
    for ev in ["'frame'", "'range'", "'fps'", "'play'", "'loop'"]:
        assert ev in js, f"Bar must subscribe to the {ev} model event."
    assert "'change'" in js, (
        "Bar must subscribe to the CurveStore 'change' event to repaint "
        "keyframe ticks."
    )


def test_bar_calls_model_mutators_not_local_state():
    """Every interaction routes through a model mutator. Pin the calls
    so the bar can't quietly grow shadow state that diverges from the
    model.
    """
    js = _bar_js()
    for call in [
        "setCurrentFrame(",
        "setPlayRange(",
        "setAnimRange(",
        "setFps(",
        "setLoop(",
        "togglePlay(",
        ".step(",
    ]:
        assert call in js, f"Bar must call model.{call}…)."


# ---- Maya-parity surface -------------------------------------------


def test_bar_has_two_canvas_rows():
    """Ruler (time slider over play range) + range slider (play window
    over anim range)."""
    js = _bar_js()
    assert "comfy-timeline-ruler" in js, "Bar needs the ruler canvas."
    assert "comfy-timeline-range" in js, "Bar needs the range-slider canvas."


def test_bar_ruler_scrubs_and_draws_playhead():
    js = _bar_js()
    assert "_rulerFrameAt" in js, (
        "Ruler must convert pointer-x to a frame for scrubbing."
    )
    assert "pointerdown" in js, "Ruler must handle pointerdown to scrub."
    assert "_drawPlayhead" in js, "Ruler must draw the playhead."


def test_bar_range_slider_edits_play_range():
    js = _bar_js()
    assert "_rangeFrameAt" in js
    # The three range drag modes: move the window, drag either handle.
    for mode in ["'rangeStart'", "'rangeEnd'", "'rangeMove'"]:
        assert mode in js, f"Range slider missing drag mode {mode}."


def test_bar_renders_merged_keyframe_ticks():
    """Keyframe ticks come from the CurveStore; when curve-authoring
    nodes are selected, only those merge (Maya behaviour), else all.
    """
    js = _bar_js()
    assert "_keyframeTicks" in js, (
        "Bar must compute merged keyframe ticks from the CurveStore."
    )
    assert "selected_nodes" in js, (
        "Tick merge must consider canvas selection (merge selected "
        "curves, else show all)."
    )


def test_bar_has_transport_and_fields():
    js = _bar_js()
    # Transport buttons.
    for marker in ["btnPlay", "btnLoop", "btnStepBack", "btnStepFwd", "btnStart", "btnEnd"]:
        assert marker in js, f"Transport missing button: {marker}"
    # Numeric fields.
    for marker in ["fldFrame", "fldFps", "fldAnimStart", "fldAnimEnd", "fldPlayStart", "fldPlayEnd"]:
        assert marker in js, f"Bar missing field: {marker}"


def test_bar_supports_keyframe_dope_sheet_editing():
    """Locked decision #6: keyframe ticks on the bar are EDITABLE —
    select + drag-L/R (retime) + delete — not just rendered. Edits route
    to the owning editor (data authority), found by node id.
    """
    js = _bar_js()
    assert "_tickFrameAtPointer" in js, "Bar must hit-test keyframe ticks."
    assert "_tickDrag" in js, "Bar must drag keyframe ticks (retime)."
    assert "_selectedTickFrame" in js, "Bar must track a selected tick."
    assert "_editorFor" in js, "Edits must route to the owning editor."
    assert "barMoveKey" in js, "Tick drag calls editor.barMoveKey."
    assert "barCommit" in js, "Drag commits via editor.barCommit on pointer-up."
    assert "barDeleteKey" in js, "Delete calls editor.barDeleteKey."
    for k in ["'Delete'", "'Backspace'", "'Escape'"]:
        assert k in js, f"Bar dope-sheet keyboard handler missing {k}."


def test_bar_render_is_raf_coalesced():
    js = _bar_js()
    assert "_drawScheduled" in js and "requestAnimationFrame" in js, (
        "Bar draw must be rAF-coalesced (state can change several times "
        "per frame during a scrub/playback)."
    )


def test_bar_tears_down_listeners_on_destroy():
    """Mount/unmount with the panel tab — destroy() must remove every
    listener and the ResizeObserver so a closed-then-reopened panel
    doesn't leak handlers onto the persistent model singleton.
    """
    js = _bar_js()
    assert "destroy()" in js
    assert "removeEventListener" in js, (
        "destroy() must removeEventListener for every subscription."
    )
    assert "disconnect()" in js, (
        "destroy() must disconnect the ResizeObserver."
    )
