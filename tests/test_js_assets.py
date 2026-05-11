"""Phase 2 JS-asset existence + widget-binding pins.

The JS extension binds DOM widget state into Python widget names. If
those names drift in either direction (Python rename without a JS
update, or a JS file accidentally deleted) the editor silently breaks
in the browser with no Python error.

These tests are pure file/text checks — they don't run the JS. A
browser-driven test would need Playwright/jsdom; out of scope.
"""

from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
_JS_DIR = _REPO / "src" / "timelineanim_nodes" / "web" / "js"


def test_phase2_js_files_exist():
    main_js = _JS_DIR / "timeline_animation.js"
    renderer_js = _JS_DIR / "canvas_renderer.js"
    assert main_js.is_file(), f"timeline_animation.js missing at {main_js}"
    assert renderer_js.is_file(), f"canvas_renderer.js missing at {renderer_js}"


def test_main_js_references_all_python_widget_names():
    """Every schema input id must appear in the JS, quoted. The JS
    reads ``node.widgets.find(w => w.name === '<name>')`` and gets
    undefined on a typo or rename. Pin every name so a Python rename
    surfaces here instead of in the browser console.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    expected = [
        "keys_store",
        "start_frame",
        "end_frame",
        "current_frame",
        "min_value",
        "max_value",
    ]
    missing = [name for name in expected if f"'{name}'" not in main_js]
    assert not missing, (
        f"timeline_animation.js does not reference these widget names: "
        f"{missing}. The JS DOM widget would have nowhere to read state."
    )


def test_shared_js_initialises_timeline_registry_idempotently():
    """The ``window.timelineAnim`` registry holds shared playhead /
    range state across all TimelineAnimation and TimelineImageViewer
    nodes in the graph. Lives in shared.js so both extensions agree
    on the shape and listener set.
    """
    shared_js = (_JS_DIR / "shared.js").read_text(encoding="utf-8")
    assert "window.timelineAnim = window.timelineAnim ||" in shared_js, (
        "Idempotent timeline-registry guard missing in shared.js — "
        "without it the listener set is replaced on every module import."
    )


def test_main_js_registers_extension_for_correct_node():
    """``app.registerExtension`` must gate on the actual node name
    (``TimelineAnimation`` — the V3 schema.node_id). Drift means the
    JS binds nothing on the real node, and the editor appears blank.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "'TimelineAnimation'" in main_js, (
        "JS doesn't reference 'TimelineAnimation' — registerExtension "
        "needs to gate on node.comfyClass === 'TimelineAnimation'."
    )


def test_main_js_uses_v3_es_module_import():
    """V3 / current-best frontend pattern: ES module imports, not the
    legacy ``window.comfyAPI.app`` global. Pin so a refactor doesn't
    silently revert.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    interaction_js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert 'from "/scripts/app.js"' in main_js, (
        "timeline_animation.js must use the ES-module import: "
        "``import { app } from \"/scripts/app.js\";`` — the legacy "
        "``window.comfyAPI.app`` global is flagged in CHEATCODE_2."
    )
    assert 'from "/scripts/app.js"' in interaction_js, (
        "interaction.js must use the same ES-module import."
    )
    # And the legacy global should NOT appear anywhere.
    assert "window.comfyAPI" not in main_js, (
        "Legacy window.comfyAPI reference still in timeline_animation.js."
    )
    assert "window.comfyAPI" not in interaction_js, (
        "Legacy window.comfyAPI reference still in interaction.js."
    )


def test_shared_js_exists_and_owns_registry_and_chaincallback():
    """The TimelineAnimation editor and the TimelineImageViewer
    share a single module for the cross-node registry init and the
    chainCallback utility. Pin ``shared.js`` so a refactor that
    duplicates the registry into both files (allowing them to
    drift) is caught here.
    """
    shared = _JS_DIR / "shared.js"
    assert shared.is_file(), f"shared.js missing at {shared}"
    text = shared.read_text(encoding="utf-8")
    assert "window.timelineAnim = window.timelineAnim ||" in text, (
        "shared.js must declare the idempotent window.timelineAnim "
        "registry — both nodes rely on it for cross-node sync."
    )
    assert "export function chainCallback" in text, (
        "shared.js must export ``chainCallback`` for both nodes."
    )


def test_main_js_imports_chaincallback_from_shared():
    """Editor JS must use the shared chainCallback, not its own
    duplicate. Pin the import so re-introducing a local copy is
    caught here.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "from './shared.js'" in main_js
    assert "{ chainCallback }" in main_js or "{chainCallback}" in main_js
    # And the inline registry init must NOT be present.
    assert "window.timelineAnim = window.timelineAnim ||" not in main_js, (
        "Inline registry init still in timeline_animation.js — "
        "should be sourced from shared.js to avoid drift between "
        "editor and viewer."
    )


def test_main_js_uses_nodecreated_hook():
    """V3 pattern: ``nodeCreated(node)`` for instance setup, gated
    on ``node.comfyClass``. The older ``beforeRegisterNodeDef`` +
    ``chainCallback(prototype.onNodeCreated)`` dance is reserved for
    prototype-level patching per CHEATCODE_2.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "nodeCreated(node)" in main_js, (
        "Extension must use the V3 ``nodeCreated(node)`` hook for "
        "per-instance setup."
    )
    assert "node.comfyClass !== 'TimelineAnimation'" in main_js, (
        "Type check must be against ``node.comfyClass`` (V3 way), "
        "not ``nodeData.name`` (V1 leftover)."
    )
    # The old V1-style monkey-patch should NOT be present (check
    # for the function-call form so historical references in
    # comments don't trigger).
    assert "beforeRegisterNodeDef(" not in main_js, (
        "Legacy ``beforeRegisterNodeDef(...)`` still in main JS — "
        "should have migrated to the ``nodeCreated`` hook."
    )


def test_main_js_imports_the_canvas_renderer():
    """The split between entry + renderer is intentional (keeping the
    main file small). Pin the import so a future refactor that
    inlines the renderer into the entry doesn't silently drop the
    test_phase2_js_files_exist invariant about both files existing.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "from './canvas_renderer.js'" in main_js, (
        "Expected ``import { CanvasRenderer } from './canvas_renderer.js'`` "
        "in timeline_animation.js."
    )


def test_renderer_exports_canvas_renderer_class():
    renderer_js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "export class CanvasRenderer" in renderer_js, (
        "canvas_renderer.js must export ``CanvasRenderer`` as a named "
        "export — timeline_animation.js imports it by that name."
    )


# ---- Phase 3 — pan / zoom / frame-all ------------------------------


def test_phase3_interaction_js_exists():
    interaction_js = _JS_DIR / "interaction.js"
    assert interaction_js.is_file(), (
        f"interaction.js missing at {interaction_js}. Phase 3 split "
        "the pan/zoom/keydown handlers into their own module."
    )


def test_main_js_imports_interaction():
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "from './interaction.js'" in main_js, (
        "timeline_animation.js must import Interaction so the editor "
        "instantiates it after building the canvas."
    )


def test_interaction_attaches_pan_zoom_handlers():
    """Pin the load-bearing event listeners so a refactor that drops
    one is caught here rather than via "pan stopped working" in the
    browser.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    for marker in ["'mousedown'", "'mousemove'", "'mouseup'", "'wheel'", "'keydown'"]:
        assert marker in js, (
            f"interaction.js doesn't attach {marker} — Phase 3 needs "
            "all five for pan, zoom, and frame-all hotkeys."
        )


def test_interaction_keydown_listener_self_evicts():
    """Document-level keydown listeners outlive the LiteGraph node.
    Same gotcha v2 hit with timeline registry listeners — without a
    stale-node guard, the listener pumps updates into a detached
    node forever after the node is deleted from the graph.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "removeEventListener" in js, (
        "interaction.js doesn't remove its keydown listener — leaks "
        "when the node is deleted from the graph (gotcha #3 from "
        "the brief)."
    )
    assert "_nodes_by_id" in js, (
        "Expected a stale-node guard checking app.graph._nodes_by_id "
        "(same pattern v2 uses for timeline-registry listeners)."
    )


def test_interaction_zoom_modifier_mapping():
    """Zoom modifiers per the brief: shift = X only, ctrl = Y only,
    no modifier = both axes. If the gating logic flips, zoom feels
    backwards to anyone with Maya muscle memory.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "shiftKey" in js, "shift+wheel must gate one zoom axis"
    assert "ctrlKey" in js, "ctrl+wheel must gate the other zoom axis"


def test_main_js_persists_view_into_keys_store():
    """View state (pan/zoom) must round-trip via keys_store JSON so
    saved workflows reload at the same view. Pin that the persist
    path writes ``view`` alongside ``keys`` and that the JSON shape
    stays parseable by Python's _parse_keys.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "_persist" in main_js, "Editor needs a _persist() method"
    assert "JSON.stringify" in main_js, (
        "_persist must serialize the curve+view to JSON for the "
        "keys_store widget."
    )
    assert "this.curve.view" in main_js, (
        "Editor must mirror the persisted view onto curve.view so a "
        "subsequent _parseCurve round-trip restores the same view."
    )


def test_main_js_restores_view_from_keys_store_on_load():
    """The saved view must be honored on reload. If _restoreView is
    missing or always returns false, the editor will frame-all on
    every workflow load and zoom/pan state effectively doesn't
    survive a restart.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "_restoreView" in main_js, (
        "Editor needs a _restoreView() method to deserialize view "
        "from curve.view on load."
    )
    assert "_computeAutoFrameView" in main_js, (
        "Editor needs _computeAutoFrameView() — pure setter used "
        "both for first-paint-after-empty-load and for the A/F "
        "hotkeys (via _frameAll)."
    )


# ---- Phase 4 — key editing + box zoom ------------------------------


def test_editor_has_selection_management():
    """Phase 4 introduces a Set of key references on the editor.
    Pin the API surface so a refactor that drops these methods is
    caught here rather than via "Delete stopped working".
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    for marker in [
        "this.selection",
        "_setSelection",
        "_toggleSelection",
        "_clearSelection",
        "_insertKeyAt",
        "_deleteSelected",
        "_sampleCurveAt",
    ]:
        assert marker in main_js, (
            f"timeline_animation.js missing Phase 4 surface: {marker!r}"
        )


def test_delete_refuses_below_two_keys():
    """Brief: ``forbid deleting the last 2``. A degenerate curve
    with <2 keys has no segment to interpolate; the JS guard
    matches the Python sampler's invariant.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "remaining.length < 2" in main_js, (
        "_deleteSelected must guard against leaving <2 keys."
    )


def test_interaction_state_machine_exists():
    """Phase 4 promotes the simple ``panning`` flag to a string
    dragMode. Pin the four expected modes so a refactor that drops
    one (e.g. removes box-zoom) doesn't pass tests silently.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    for marker in ["'pan'", "'keyDrag'", "'marquee'", "'boxZoom'"]:
        assert marker in js, (
            f"interaction.js missing dragMode value: {marker}"
        )


def test_interaction_handles_marquee_and_box_zoom():
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "_startMarquee" in js, "marquee start missing"
    assert "_endMarquee" in js, "marquee end missing"
    assert "_startBoxZoom" in js, "box-zoom start missing"
    assert "_endBoxZoom" in js, "box-zoom end missing"


def test_interaction_handles_delete_backspace():
    """Brief: ``Delete or Backspace`` removes selected keys. Both
    keys are common (Mac users hit Backspace; Windows users hit
    Delete). Pin both rather than one.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "'delete'" in js, "Delete key handler missing"
    assert "'backspace'" in js, "Backspace key handler missing"


def test_interaction_does_ctrl_click_insert():
    """Ctrl+click on empty canvas inserts a key at that frame
    sampled from the current curve (brief: ``Insert key on curve``).
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "ctrlKey" in js, "ctrl-key gating missing"
    assert "_insertKeyAt" in js, (
        "interaction.js must call editor._insertKeyAt on ctrl+click "
        "in empty space."
    )


def test_renderer_renders_selection_marquee_and_boxzoom():
    js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "_drawMarquee" in js, "renderer missing _drawMarquee"
    assert "_drawBoxZoom" in js, "renderer missing _drawBoxZoom"
    # Selected keys are drawn distinctly. Keep the test loose
    # (color choices may evolve), just pin that ``selection``
    # influences _drawKeys.
    assert "selection" in js, (
        "renderer's _drawKeys must accept selection so selected "
        "keys can render with a distinct outline."
    )


def test_frame_selected_uses_selection_when_present():
    """Brief: F frames selected if any, else falls through to frame
    all. Phase 3 always fell through; Phase 4 should branch.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "_frameSelected" in js, (
        "Phase 4 should add _frameSelected; F should call it when "
        "selection is non-empty."
    )


# ---- Phase 5 — tangents + Hermite ----------------------------------


def test_phase5_sampler_module_exists():
    """Phase 5 splits curve math (segmentType / slopeAt / hermite /
    sampleSegment / handleVector) into a shared ``sampler.js`` so
    the renderer and the Interaction class agree on slope and
    handle-position math.
    """
    sampler = _JS_DIR / "sampler.js"
    assert sampler.is_file(), f"sampler.js missing at {sampler}"


def test_sampler_exports_curve_math():
    js = (_JS_DIR / "sampler.js").read_text(encoding="utf-8")
    for marker in [
        "export function segmentType",
        "export function slopeAt",
        "export function hermite",
        "export function sampleSegment",
        "export function handleVector",
        "export function tangentIsDraggable",
    ]:
        assert marker in js, f"sampler.js missing export: {marker!r}"


def test_renderer_imports_sampler_for_hermite_path():
    """Phase 2's straight-line _drawCurve was replaced in Phase 5
    with sampleSegment-driven Hermite path drawing. Pin the import
    so a refactor doesn't accidentally revert to linear-only.
    """
    js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "from './sampler.js'" in js, (
        "canvas_renderer.js must import from sampler.js for the "
        "Hermite curve path."
    )
    assert "sampleSegment" in js, (
        "_drawCurve should iterate over sampleSegment(keys, i) "
        "rather than connecting raw key positions with straight lines."
    )


def test_renderer_draws_tangent_handles():
    js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "_drawTangentHandles" in js, (
        "renderer must draw tangent handles for selected spline/"
        "fixed keys (Phase 5 brief)."
    )


def test_interaction_supports_tangent_drag():
    """Tangent handle drag introduces a new dragMode and a hit
    test against handle endpoints. Pin both so the feature can't
    regress silently.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "'tangentDrag'" in js, (
        "interaction.js missing tangentDrag dragMode value."
    )
    assert "_hitTestTangentHandle" in js, (
        "interaction.js missing tangent-handle hit-test."
    )
    assert "_startTangentDrag" in js


def test_interaction_shows_tangent_context_menu():
    """Right-click on a key opens a context menu with the 6 tangent
    types. Pin the type list so a future "let's just have spline
    and linear" simplification surfaces here.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "_showContextMenu" in js
    assert "_hideContextMenu" in js
    for type_ in ['auto', 'spline', 'linear', 'stepped', 'flat', 'fixed']:
        assert f"'{type_}'" in js, (
            f"context menu must list tangent type {type_!r}"
        )


def test_main_js_default_curve_has_auto_tangents():
    """Phase 5: default curve keys carry ``in_type: 'auto'`` /
    ``out_type: 'auto'`` so the JS-side curve renders identically
    to the Python sampler (which defaults missing tangent fields
    to auto).
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "in_type: 'auto'" in main_js, (
        "Default curve must carry in_type='auto' on each key."
    )
    assert "out_type: 'auto'" in main_js, (
        "Default curve must carry out_type='auto' on each key."
    )


def test_main_js_parses_tangent_fields():
    """Pin that ``_parseCurve`` reads in_type/out_type/in_slope/
    out_slope from the persisted JSON. Without this, saved tangent
    state silently doesn't survive a workflow reload.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    for marker in ['k.in_type', 'k.out_type', 'k.in_slope', 'k.out_slope']:
        assert marker in main_js, (
            f"_parseCurve doesn't read {marker} — saved tangent "
            "state will be lost on reload."
        )


# ---- Phase 6 — cross-node sync + polish ----------------------------


def test_editor_has_setCurrentFrame_and_setStartFrame():
    """The two cross-node mutators broadcast into ``window.timelineAnim``.
    Pin their existence so a refactor that drops the broadcast (and
    silently breaks cross-node sync between timeline-animation
    nodes) is caught here.

    ``setStartFrame`` replaces the older ``setRange`` because
    end_frame is a per-node concern (curve domain length on the
    editor, image count on the viewer) — only start_frame syncs.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "setCurrentFrame(frame, broadcast)" in main_js, (
        "Editor needs setCurrentFrame(frame, broadcast)."
    )
    assert "setStartFrame(start, broadcast)" in main_js, (
        "Editor needs setStartFrame(start, broadcast). end_frame "
        "is local — no setRange replacement broadcasts both."
    )
    assert "window.timelineAnim.setCurrentFrame(frame, this)" in main_js, (
        "setCurrentFrame must broadcast into the cross-node registry."
    )
    assert "window.timelineAnim.setStartFrame(start, this)" in main_js, (
        "setStartFrame must broadcast into the cross-node registry."
    )
    # And setRange must NOT be present anywhere — the registry no
    # longer exposes it; both ends shifting together is wrong.
    assert "setRange(" not in main_js, (
        "Legacy setRange call still in editor JS — start_frame "
        "should broadcast on its own; end_frame is a per-node "
        "concern (curve domain length) and should not sync."
    )


def test_start_frame_change_shifts_other_widgets_by_delta():
    """When start_frame changes, the editor must shift end_frame
    AND current_frame by the same delta so the curve's relative
    position stays put — only labels move. Same contract for the
    viewer (current_frame shifts; no end_frame to worry about).

    Per the user's requirement: "if the user changes the timeline
    start frame it's just for the visualization, not for the
    iteration over the images". Pin the delta-shift logic so a
    refactor that re-couples start_frame to "where the curve
    starts" is caught here.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")

    # Editor: setStartFrame must compute a delta and apply it to
    # endFrame + currentFrame.
    assert "const delta = start - this.startFrame" in main_js, (
        "Editor's setStartFrame must compute delta from old vs new "
        "start_frame and shift end_frame + current_frame uniformly."
    )
    assert "this.endFrame    += delta" in main_js or "this.endFrame += delta" in main_js, (
        "Editor's setStartFrame must shift end_frame by delta."
    )

    # Viewer: setStartFrame shifts currentFrame by delta (no
    # end_frame on the viewer).
    assert "const delta = start - this.startFrame" in viewer_js, (
        "Viewer's setStartFrame must compute delta and shift "
        "current_frame by it so image_index stays constant."
    )
    assert "this.currentFrame += delta" in viewer_js, (
        "Viewer must shift current_frame by delta on setStartFrame "
        "so the displayed image stays the same when the user just "
        "relabels with a new start."
    )


def test_editor_registers_timeline_listener_with_self_evict():
    """Same self-evict + listener-replacement pattern as v2's
    _registerTimelineListener. Without the stale-node guard a
    deleted node's listener leaks forever; without the prior-
    listener delete a workflow reload doubles up handlers
    (gotchas #3 and #4 from the brief).
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "_registerTimelineListener" in main_js, (
        "Editor must register a listener on window.timelineAnim."
    )
    assert "_timelineAnimListener" in main_js, (
        "Editor must store its listener on the LiteGraph node so it "
        "can be replaced on reload (gotcha #4)."
    )
    assert "listeners.delete(listener)" in main_js, (
        "Listener must self-evict when the node is gone (gotcha #3)."
    )
    assert "_nodes_by_id" in main_js, (
        "Self-evict guard checks app.graph._nodes_by_id."
    )


def test_timeline_strip_is_interactive():
    """The strip's mousedown/mousemove handlers update currentFrame
    and broadcast — the load-bearing UX promise of cross-node sync
    is that dragging on either pack's timeline mirrors live in the
    other.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "_attachTimelineStripHandlers" in main_js, (
        "Editor must attach mouse handlers to the timeline strip "
        "canvas for the playhead drag."
    )
    assert "_stripEventToFrame" in main_js, (
        "Editor must convert strip-canvas mouse events to integer "
        "frames (snap to whole-frame playhead position)."
    )


# ---- Audit fixes — critical regressions pinned --------------------


def test_drag_uses_document_level_mouseup_fallback():
    """Audit critical #1: drags must continue tracking when the
    cursor leaves the canvas. Interaction attaches mousemove/mouseup
    at the document level for the duration of each drag — without
    this, releasing the button outside the canvas leaves the drag
    permanently stuck.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "_attachDragListeners" in js, (
        "Interaction must attach document-level drag listeners on "
        "_start*; otherwise mouseup outside the canvas leaves the "
        "drag stuck."
    )
    assert "_detachDragListeners" in js, (
        "Interaction must detach the document-level listeners in "
        "_endActiveDrag — without this the listeners leak across drags."
    )
    # The attach helper must add to ``document``, not ``this.canvas``.
    # Quick string-grep check.
    assert "document.addEventListener('mousemove'" in js, (
        "Drag mousemove must be attached on document so it survives "
        "the cursor leaving the canvas."
    )
    assert "document.addEventListener('mouseup'" in js, (
        "Drag mouseup must be attached on document so a release "
        "outside the canvas still ends the drag."
    )


def test_mouse_leave_does_not_end_drag():
    """Audit critical #1 corollary. _onMouseLeave used to call
    _endActiveDrag, which would silently drop a drag the moment the
    cursor crossed the canvas edge. With document-level listeners,
    leave should only clear the hover flag.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    # The mouseleave handler should NOT contain _endActiveDrag.
    # Find the handler block and check.
    leave_idx = js.find("_onMouseLeave")
    assert leave_idx > 0, "_onMouseLeave handler not found"
    # Look in the next ~400 chars (the handler body).
    body = js[leave_idx:leave_idx + 400]
    assert "_endActiveDrag" not in body, (
        "_onMouseLeave should NOT call _endActiveDrag — drags must "
        "continue via document listeners until the user actually "
        "releases the button."
    )


def test_wheel_early_returns_during_drag():
    """Audit critical #2: wheel during pan/keyDrag/marquee/boxZoom/
    tangentDrag corrupts state (cursor↔frame mapping shifts under
    the user's hand). Pin the early-return.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    wheel_idx = js.find("_onWheel = (e) =>")
    assert wheel_idx > 0, "_onWheel handler not found"
    # Look in the next ~300 chars for the dragMode guard.
    body = js[wheel_idx:wheel_idx + 300]
    assert "if (this.dragMode) return" in body, (
        "_onWheel must early-return when a drag is in progress."
    )


def test_mousedown_early_returns_during_drag():
    """Audit critical #3: multi-button drag combos (middle-down +
    left-down, left-drag + right-click, etc.) overwrite dragMode
    and leak ephemeral fields. Pin the guard.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    down_idx = js.find("_onMouseDown = (e) =>")
    assert down_idx > 0, "_onMouseDown handler not found"
    # The guard sits near the top — look in the next ~500 chars.
    body = js[down_idx:down_idx + 500]
    assert "if (this.dragMode) return" in body, (
        "_onMouseDown must early-return when a drag is in progress, "
        "otherwise pressing button 2 mid-pan corrupts dragMode."
    )


def test_delete_refuses_during_keydrag():
    """Audit critical #4: Delete/Backspace mid-keyDrag mutates
    detached key objects via dragOriginal Map and persists garbage.
    The keydown handler must refuse during an active drag.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    # Find the delete branch — gated in _onKeyDown.
    delete_idx = js.find("'delete'")
    assert delete_idx > 0
    # Look in the surrounding ~400 chars for the dragMode guard.
    body = js[max(0, delete_idx - 100):delete_idx + 400]
    assert "if (this.dragMode) return" in body, (
        "Delete/Backspace key handler must early-return when a "
        "drag is in progress."
    )


def test_insert_key_uses_hermite_aware_sampler():
    """Audit critical #5: _insertKeyAt must compute the new key's
    value using the Hermite-aware sampler, not straight linear
    interp — otherwise the inserted key visibly sits off the
    rendered curve for any 3+ key auto curve or any spline/fixed
    segment.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    sampler_js = (_JS_DIR / "sampler.js").read_text(encoding="utf-8")
    assert "export function sampleAt" in sampler_js, (
        "sampler.js must export ``sampleAt`` for single-frame "
        "Hermite-aware sampling."
    )
    assert "from './sampler.js'" in main_js, (
        "timeline_animation.js must import from sampler.js."
    )
    assert "sampleAt(this.curve.keys" in main_js, (
        "_sampleCurveAt must call sampleAt(this.curve.keys, frame) "
        "instead of duplicating linear-interp math."
    )


def test_insert_key_dedup_normalizes_existing_frames():
    """Audit important #9: ``keys.some(k => k.frame === intFrame)``
    misses an existing key at frame 2.0000001. Round before comparing.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "Math.round(k.frame) === intFrame" in main_js, (
        "_insertKeyAt's duplicate check should normalize existing "
        "key frames via Math.round before strict-equality comparison."
    )


def test_context_menu_dismiss_listener_tracked_for_cleanup():
    """Audit critical #6: each rapid open/close cycle leaves an
    orphan setTimeout-installed dismiss listener. Hide must cancel
    both the pending timeout and the installed listener.
    """
    js = (_JS_DIR / "interaction.js").read_text(encoding="utf-8")
    assert "this._dismissTimeout" in js, (
        "_showContextMenu must store the setTimeout id so "
        "_hideContextMenu can clear it."
    )
    assert "this._dismissListener" in js, (
        "_showContextMenu must store the dismiss listener so "
        "_hideContextMenu can remove it."
    )
    hide_def_idx = js.find("_hideContextMenu() {")
    assert hide_def_idx > 0, "_hideContextMenu method definition not found"
    body = js[hide_def_idx:hide_def_idx + 600]
    assert "clearTimeout" in body, (
        "_hideContextMenu must clearTimeout(this._dismissTimeout) "
        "to drop pending setTimeout-installed listeners."
    )
    assert "removeEventListener('mousedown'" in body, (
        "_hideContextMenu must removeEventListener for the dismiss "
        "listener it previously installed."
    )


def test_canvas_height_fits_within_host():
    """Audit follow-up: the host gets ``getHeight: 460`` minus 12px
    vertical padding = 448px inner. Curve canvas (400) + gap (2) +
    strip (28) = 430px content. The previous 420 + 2 + 28 = 450
    overflowed by 2px and clipped the strip silently. Pin the new
    sizing so a future "let's give the curve more pixels" change
    surfaces here.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "this.curveCanvas.height = 400" in main_js, (
        "Curve canvas height drifted; sizing budget no longer fits "
        "within the 448px host inner area."
    )
    assert "this.timelineCanvas.height = 28" in main_js


def test_constructor_forces_render_after_layout():
    """Audit follow-up: ComfyUI's DOM widget host can be unsized
    at construction time. A second render scheduled via
    requestAnimationFrame guarantees the canvases are laid out
    before the visible paint, fixing the "strip not visible until
    something forces a redraw" symptom.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "requestAnimationFrame(() => this._render())" in main_js, (
        "Constructor must schedule a follow-up render via "
        "requestAnimationFrame so layout-not-ready cases still "
        "paint correctly."
    )


def test_renderer_draws_zero_line_when_visible():
    """User-requested feature: horizontal reference line at value=0
    when zero is in the Y range."""
    js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "_drawZeroLine" in js, (
        "Renderer must draw a zero reference line on the curve "
        "canvas when value=0 is within the visible Y range."
    )


def test_renderer_draws_current_frame_line_in_curve_canvas():
    """User-requested feature: project the playhead onto the curve
    canvas (not just the strip) so the user can see exactly which
    point on the curve corresponds to the current frame."""
    js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "_drawCurrentFrameLine" in js, (
        "Renderer must draw a vertical playhead line at "
        "currentFrame on the curve canvas."
    )


def test_renderer_dims_out_of_range_frames():
    """User-requested feature: darken the parts of the curve
    canvas outside [start_frame, end_frame] so the user can see
    which frames are part of the playable shot range."""
    js = (_JS_DIR / "canvas_renderer.js").read_text(encoding="utf-8")
    assert "_drawOutOfRangeOverlay" in js, (
        "Renderer must dim the regions of the curve canvas outside "
        "[start_frame, end_frame]."
    )


def test_viewer_js_exists_and_registers_extension():
    """The viewer ships its own JS module that registers the
    ``TimelineImageViewer`` extension. Pin so a refactor that
    accidentally drops the file or merges it into the editor's
    JS surfaces here.
    """
    viewer = _JS_DIR / "timeline_image_viewer.js"
    assert viewer.is_file(), f"timeline_image_viewer.js missing at {viewer}"
    text = viewer.read_text(encoding="utf-8")
    assert "app.registerExtension" in text
    assert "'TimelineImageViewer'" in text, (
        "Viewer must reference its own node-id 'TimelineImageViewer'."
    )
    assert "node.comfyClass !== 'TimelineImageViewer'" in text


def test_viewer_js_uses_v3_es_module_imports():
    """Same V3 frontend stance as the editor — ES module imports,
    no legacy ``window.comfyAPI``.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert 'from "/scripts/app.js"' in viewer_js
    assert 'from \'./shared.js\'' in viewer_js or 'from "./shared.js"' in viewer_js
    assert "window.comfyAPI" not in viewer_js


def test_viewer_js_listens_and_broadcasts_via_timelineanim():
    """The viewer must round-trip ``current_frame`` AND ``start_frame``
    through the cross-node registry. Per the user's "synced as the
    others" requirement, both broadcast on widget edit and the
    viewer listens for both event types.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "window.timelineAnim.setCurrentFrame(frame, this)" in viewer_js, (
        "Viewer must broadcast playhead changes."
    )
    assert "window.timelineAnim.setStartFrame(start, this)" in viewer_js, (
        "Viewer must broadcast start_frame changes (label sync). "
        "setRange is gone — end_frame is per-node, not synced."
    )
    assert "window.timelineAnim.listeners.add" in viewer_js, (
        "Viewer must subscribe to the registry to mirror playhead "
        "and start_frame changes from other nodes."
    )
    # Legacy setRange must NOT be referenced.
    assert "setRange(" not in viewer_js, (
        "Legacy setRange call still in viewer JS."
    )


def test_viewer_strip_extent_uses_image_count_not_synced_end():
    """User intent: "the rest of the timeline just extends after
    the images length is loaded". The viewer's strip span comes
    from frameCount (image batch size), NOT from a registry
    endFrame value broadcast by the editor.

    Pin both: the strip's right edge is computed from
    ``startFrame + frameCount - 1`` (or a fallback span when no
    images are loaded yet), and the viewer no longer reads
    ``window.timelineAnim.endFrame``.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    # Strip end frame must be computed from frameCount + startFrame.
    assert "_stripEndFrame" in viewer_js, (
        "Viewer needs a computed _stripEndFrame property derived "
        "from startFrame + image span — not a registry endFrame."
    )
    assert "this.frameCount > 0" in viewer_js, (
        "Strip-span computation must depend on frameCount (loaded "
        "image count), with a fallback for the unloaded state."
    )
    # The viewer must NOT read the registry's endFrame anymore.
    assert "window.timelineAnim.endFrame" not in viewer_js, (
        "Viewer still references window.timelineAnim.endFrame — "
        "it should compute its strip end from frameCount instead."
    )


def test_shared_registry_no_longer_exposes_endframe():
    """The cross-node registry tracks startFrame and currentFrame
    only. endFrame was removed because each node has its own
    concept of "end" (image count for viewer, end_frame widget for
    editor) — sharing it caused the viewer's strip to follow the
    editor's curve domain instead of the actual image span.
    """
    shared = (_JS_DIR / "shared.js").read_text(encoding="utf-8")
    assert "setStartFrame" in shared, (
        "shared.js registry must expose setStartFrame as the "
        "label-sync mechanism."
    )
    # setRange / endFrame must be gone from the registry.
    assert "setRange" not in shared, (
        "Legacy setRange still in shared.js registry — drop it; "
        "end_frame is per-node now."
    )
    # Loose check: ``endFrame`` shouldn't appear as a registry
    # field initialiser. (We allow the literal in comments etc.,
    # but not as ``endFrame:`` which is the dict-key syntax.)
    assert "endFrame:" not in shared, (
        "Registry shouldn't carry endFrame anymore — it was "
        "promoted to a per-node concern."
    )


def test_viewer_js_handles_onexecuted_image_payload():
    """The viewer receives image specs via ``onExecuted(message)``
    and constructs ``/view`` URLs — the same path PreviewImage
    uses. Pin the lifecycle hook and the URL shape.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "chainCallback(node, 'onExecuted'" in viewer_js, (
        "Viewer must hook onExecuted to receive image specs from "
        "the Python execute() ui payload."
    )
    assert "/view?" in viewer_js, (
        "Viewer must construct /view?... URLs to load the saved "
        "frames (same endpoint PreviewImage uses)."
    )


def test_viewer_prefetches_window_around_current_frame():
    """After scrubbing stops for ~80ms, the viewer fetches the
    surrounding ±N frames in the background so resuming the scrub
    is instant. Pin the helper so a refactor that drops the
    prefetch (and reverts to "Loading…" placeholders on every new
    frame visited) is caught here.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "_schedulePrefetch" in viewer_js, (
        "Viewer must define _schedulePrefetch — debounced prefetch "
        "kicks in when the user pauses scrubbing."
    )
    assert "_cancelPrefetch" in viewer_js, (
        "Viewer must define _cancelPrefetch so the timer can be "
        "torn down on node removal (avoids firing on a stale instance)."
    )
    assert "PREFETCH_RADIUS" in viewer_js, (
        "PREFETCH_RADIUS constant defines how many frames either "
        "side of the playhead to warm up — pin its existence."
    )
    # setCurrentFrame must trigger the prefetch scheduler so each
    # scrub move resets the debounce timer.
    sf_idx = viewer_js.find("setCurrentFrame(frame, broadcast)")
    body = viewer_js[sf_idx:sf_idx + 600]
    assert "_schedulePrefetch" in body, (
        "setCurrentFrame must call _schedulePrefetch so the "
        "debounce timer resets on every scrub move."
    )


def test_viewer_render_is_raf_coalesced():
    """Multiple synchronous state changes within one browser frame
    should produce ONE paint, not one per change. Pin the
    requestAnimationFrame guard.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "_renderScheduled" in viewer_js, (
        "Viewer's _render must set/check a _renderScheduled flag "
        "and defer the actual draw to requestAnimationFrame."
    )
    assert "_renderNow" in viewer_js, (
        "rAF callback should call a separate _renderNow that does "
        "the actual draw. Without the split, _render becomes "
        "re-entrant and the flag check loses its purpose."
    )


def test_editor_render_is_raf_coalesced():
    """Same coalescing for the editor — pan + wheel + key drag in
    the same browser frame produce one paint. Particularly
    important when several cross-node listeners chain renders on
    each strip drag move.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "_renderScheduled" in main_js, (
        "Editor's _render must set/check a _renderScheduled flag "
        "for rAF coalescing."
    )
    assert "_renderNow" in main_js, (
        "Editor must split rAF callback into _renderNow."
    )


def test_viewer_dispose_runs_before_reconstructing():
    """onConfigure fires twice on workflow reload — without a teardown
    of the prior viewer, its prefetch timer and document-level drag
    listeners survive via closure references and pin the orphan
    instance + decoded image memory until they fire on a torn-down
    canvas. Pin the dispose call.
    """
    main_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "_dispose()" in main_js, (
        "TimelineImageViewer needs a _dispose() method that cancels "
        "the prefetch timer, detaches strip drag listeners, and "
        "drops imageObjects references."
    )
    on_configure_idx = main_js.find("chainCallback(node, 'onConfigure'")
    assert on_configure_idx > 0
    body = main_js[on_configure_idx:on_configure_idx + 600]
    assert "this.timelineViewer?._dispose" in body, (
        "onConfigure must dispose the prior viewer before "
        "constructing the replacement (workflow reload otherwise "
        "leaks the old instance's prefetch + drag state)."
    )


def test_viewer_syncs_to_registry_on_construction():
    """A new node added to a graph that's already received cross-node
    broadcasts inits its widget at the schema default (0). Without a
    sync-to-registry step, the next setStartFrame broadcast computes
    a delta against 0 on the new node vs the actual offset on the
    existing nodes — producing currentFrame divergence on the new
    node.
    """
    main_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    # Look for the sync logic inside the constructor.
    assert "window.timelineAnim.startFrame !== 0" in main_js, (
        "Constructor must check the registry's startFrame and sync "
        "if the widget is at the schema default."
    )
    assert "window.timelineAnim.currentFrame !== 0" in main_js, (
        "Same sync for currentFrame so a freshly-added node lands "
        "at the graph's existing playhead position."
    )


def test_prefetch_radius_caps_concurrent_fetches():
    """Browsers cap concurrent connections to one origin at ~6. A
    prefetch radius of 10 fires 20 fetches per pause, queuing the
    user's NEXT on-demand fetch behind 14 prefetches. Smaller radius
    keeps the on-demand path responsive.
    """
    main_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "const PREFETCH_RADIUS = 5" in main_js, (
        "PREFETCH_RADIUS should stay at 5 to keep total prefetch "
        "below the 6-concurrent-fetch browser limit."
    )


def test_node_onremoved_cancels_prefetch_timer():
    """Node deletion mid-pause shouldn't fire prefetch on a stale
    instance. Pin the _cancelPrefetch call in onRemoved.
    """
    main_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    on_removed_idx = main_js.find("chainCallback(node, 'onRemoved'")
    assert on_removed_idx > 0
    body = main_js[on_removed_idx:on_removed_idx + 1200]
    assert "_cancelPrefetch" in body, (
        "onRemoved must cancel any pending prefetch timer so a "
        "deletion-during-pause doesn't fire prefetch on a torn-down "
        "viewer."
    )


def test_viewer_js_lazy_loads_images_on_demand():
    """Lazy load: only the currently-displayed frame fetches on
    execute; other frames load as the user scrubs to them. A
    1000-frame batch with eager preload would queue 1000 HTTP
    requests (throttled to ~6 concurrent by the browser) and
    waste bandwidth on frames the user never scrubs to.

    Pin the contract: ``imageObjects`` starts as a sparse array
    of nulls, and ``_ensureImageLoaded(idx)`` is the on-demand
    fetch helper. Once an idx is loaded the <Image> stays cached
    so re-visits are instant.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "_ensureImageLoaded" in viewer_js, (
        "Viewer must define _ensureImageLoaded(idx) for on-demand "
        "lazy fetch."
    )
    # The lazy contract: onExecuted creates a sparse imageObjects
    # array (no eager src setting). Pin the sparse-array shape.
    assert "new Array(specs.length).fill(null)" in viewer_js, (
        "onExecuted must initialize imageObjects as a sparse "
        "array of nulls — eager src-setting in a map() loop "
        "would re-introduce the preload-everything behavior."
    )
    # _drawImage must call _ensureImageLoaded (not index directly).
    assert "_ensureImageLoaded(idx)" in viewer_js, (
        "_drawImage must trigger lazy fetch via _ensureImageLoaded "
        "rather than reading imageObjects[idx] directly (which "
        "would never fetch unloaded frames)."
    )


def test_viewer_strip_drag_uses_document_level_listeners():
    """Same off-canvas-mouseup fix as the editor's curve canvas —
    the viewer's strip drag must continue tracking when the cursor
    leaves the strip canvas.
    """
    viewer_js = (_JS_DIR / "timeline_image_viewer.js").read_text(encoding="utf-8")
    assert "document.addEventListener('mousemove'" in viewer_js
    assert "document.addEventListener('mouseup'" in viewer_js


def test_node_onremoved_evicts_listeners_eagerly():
    """Audit critical #7: lazy self-evict via _nodes_by_id leaks
    until the next event. onRemoved hook closes the leak in the
    common single-node-deletion case.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    # The chainCallback for onRemoved must be present and must
    # delete from window.timelineAnim.listeners and remove
    # the document keydown.
    assert "chainCallback(node, 'onRemoved'" in main_js, (
        "registerExtension must hook onRemoved to evict listeners "
        "when the node is deleted from the graph."
    )
    on_removed_idx = main_js.find("chainCallback(node, 'onRemoved'")
    assert on_removed_idx > 0
    body = main_js[on_removed_idx:on_removed_idx + 1200]
    assert "window.timelineAnim.listeners.delete" in body, (
        "onRemoved must remove the cross-node timeline listener."
    )
    assert "removeEventListener" in body and "keydown" in body, (
        "onRemoved must remove the document-level keydown listener."
    )


def test_widget_callbacks_wire_into_editor():
    """When the user edits start_frame / end_frame / current_frame /
    min_value / max_value via the node header, the editor state and
    the cross-node registry must update. Pin the wiring so a future
    refactor that drops widget.callback assignments doesn't silently
    break the LiteGraph-widget edit path.
    """
    main_js = (_JS_DIR / "timeline_animation.js").read_text(encoding="utf-8")
    assert "_wireWidgetCallbacks" in main_js
    for widget in [
        "startFrameWidget.callback",
        "endFrameWidget.callback",
        "currentFrameWidget.callback",
        "minValueWidget.callback",
        "maxValueWidget.callback",
    ]:
        assert widget in main_js, (
            f"_wireWidgetCallbacks must assign {widget} so direct "
            "widget edits flow into the editor."
        )
