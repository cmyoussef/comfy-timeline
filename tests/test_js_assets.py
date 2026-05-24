"""JS-asset existence + binding pins (post global-timeline refactor).

The two nodes (TimelineAnimation editor, TimelineImageViewer) are now
SUBSCRIBERS of the shared ComfyTimeline model (timeline_model.js) and
AUTHORS in its CurveStore — they no longer own a scrub strip or the old
``window.timelineAnim`` registry. These are pure file/text checks (no
JS runner): they pin the node↔model contract so a refactor that drops a
binding surfaces here instead of silently breaking in the browser.

Model + global-bar internals are pinned separately in
``test_timeline_model.py`` and ``test_global_timeline.py``.
"""

from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent
_JS_DIR = _REPO / "src" / "timelineanim_nodes" / "web" / "js"


def _read(name: str) -> str:
    return (_JS_DIR / name).read_text(encoding="utf-8")


# ---- files exist ---------------------------------------------------


def test_core_js_files_exist():
    for name in [
        "timeline_animation.js",
        "timeline_image_viewer.js",
        "canvas_renderer.js",
        "interaction.js",
        "sampler.js",
        "shared.js",
        "timeline_model.js",
        "global_timeline.js",
    ]:
        assert (_JS_DIR / name).is_file(), f"{name} missing at {_JS_DIR}"


# ---- legacy sweep: registry + strip are GONE -----------------------


# Real usage forms of the deleted registry (property access, assignment,
# idempotent-guard init). Doc comments that merely NAME it to record the
# removal are fine — only these operator forms are actual code.
_LEGACY_USES = ["window.timelineAnim.", "window.timelineAnim =", "window.timelineAnim ||"]


def test_no_legacy_timelineanim_registry_anywhere():
    """The cross-node ``window.timelineAnim`` registry was deleted in
    favour of window.ComfyTimeline. No JS file may USE it (comments
    documenting the removal are allowed).
    """
    for name in _JS_DIR.glob("*.js"):
        text = name.read_text(encoding="utf-8")
        for use in _LEGACY_USES:
            assert use not in text, (
                f"{name.name} still uses the deleted registry ({use!r}) — "
                "migrate it to window.ComfyTimeline."
            )


def test_no_per_node_strip_canvas():
    """Per-node scrub strips were removed; the global bar is the only
    scrub surface. Neither node may build a strip canvas, and the
    renderer must not draw one.
    """
    editor = _read("timeline_animation.js")
    viewer = _read("timeline_image_viewer.js")
    renderer = _read("canvas_renderer.js")
    assert "timelineCanvas" not in editor, "Editor still builds a strip canvas."
    assert "stripCanvas" not in viewer, "Viewer still builds a strip canvas."
    assert "_drawTimelineStrip" not in renderer, (
        "Renderer still draws the removed timeline strip."
    )
    assert "_attachTimelineStripHandlers" not in editor
    assert "_stripEventToFrame" not in (editor + viewer)


# ---- shared.js: chainCallback only, no registry --------------------


def test_shared_js_owns_chaincallback_not_registry():
    shared = _read("shared.js")
    assert "export function chainCallback" in shared, (
        "shared.js must still export chainCallback for both nodes."
    )
    for use in _LEGACY_USES:
        assert use not in shared, (
            f"shared.js must no longer use the cross-node registry ({use!r})."
        )
    assert "setStartFrame" not in shared and "setRange" not in shared, (
        "Old registry mutators must be gone from shared.js."
    )


# ---- V3 frontend patterns (unchanged) ------------------------------


def test_editor_registers_extension_for_correct_node():
    js = _read("timeline_animation.js")
    assert "'TimelineAnimation'" in js
    assert "node.comfyClass !== 'TimelineAnimation'" in js
    assert "nodeCreated(node)" in js
    assert "beforeRegisterNodeDef(" not in js


def test_viewer_registers_extension_for_correct_node():
    js = _read("timeline_image_viewer.js")
    assert "app.registerExtension" in js
    assert "'TimelineImageViewer'" in js
    assert "node.comfyClass !== 'TimelineImageViewer'" in js


def test_es_module_imports_no_legacy_global():
    for name in ["timeline_animation.js", "timeline_image_viewer.js", "interaction.js"]:
        js = _read(name)
        assert 'from "/scripts/app.js"' in js, f"{name} must ES-import app."
        assert "window.comfyAPI" not in js, f"{name} uses legacy global."


def test_editor_imports_its_collaborators():
    js = _read("timeline_animation.js")
    assert "{ chainCallback }" in js and "from './shared.js'" in js
    assert "from './canvas_renderer.js'" in js
    assert "from './interaction.js'" in js
    assert "from './sampler.js'" in js
    assert "from './timeline_model.js'" in js


def test_editor_references_all_python_widget_names():
    """Every schema input id the JS binds to. A Python rename should
    surface here, not in the browser console.
    """
    js = _read("timeline_animation.js")
    for name in ["keys_store", "start_frame", "end_frame", "current_frame",
                 "min_value", "max_value"]:
        assert f"'{name}'" in js, f"editor doesn't reference widget {name!r}."


# ---- node ↔ model integration --------------------------------------


def test_editor_binds_to_model_and_curvestore():
    js = _read("timeline_animation.js")
    assert "getTimeline()" in js, "Editor must obtain the ComfyTimeline singleton."
    assert "this.model" in js and "this.curves" in js


def test_editor_registers_its_curve_in_the_store():
    """The editor authors a curve in the CurveStore (keyed by node id)
    so the global bar can render its keys as merged ticks. Pin the
    register / sync / unregister surface.
    """
    js = _read("timeline_animation.js")
    assert "_registerCurve" in js
    assert "this.curves.register(this.node.id" in js, (
        "Editor must register its Curve under its node id."
    )
    assert "_syncCurveToStore" in js and "this.curves.touch(this.node.id" in js, (
        "Editor must re-publish edited keys to the store and touch() so "
        "the bar repaints."
    )
    assert "this.curves.unregister(this.node.id" in js, (
        "Editor must unregister its curve on teardown."
    )
    # _persist must keep the store in sync after every edit.
    persist_idx = js.find("_persist() {")
    assert persist_idx > 0
    assert "_syncCurveToStore" in js[persist_idx:persist_idx + 400], (
        "_persist must call _syncCurveToStore so the bar's ticks track "
        "edits."
    )


def test_editor_exposes_bar_key_edit_api():
    """The global bar drives keyframe retime/delete by calling these on
    the owning editor (found by node id). The editor stays the data
    authority — it updates curve.keys, the 2D view, the CurveStore, and
    keys_store persistence.
    """
    js = _read("timeline_animation.js")
    for m in ["barMoveKey", "barDeleteKey", "barCommit", "hasKeyAtFrame"]:
        assert m in js, f"editor missing bar-edit method: {m}"
    # barMoveKey re-syncs the store live (no persist); barCommit persists.
    mv = js.find("barMoveKey(")
    assert mv > 0 and "_syncCurveToStore" in js[mv:mv + 600], (
        "barMoveKey must re-sync the CurveStore so bar ticks track the drag."
    )
    # barDeleteKey keeps the >=2-key invariant and persists immediately.
    dl = js.find("barDeleteKey(")
    assert dl > 0 and "remaining.length < 2" in js[dl:dl + 400], (
        "barDeleteKey must keep the minimum of 2 keys."
    )


def test_editor_subscribes_to_model_frame_and_range():
    js = _read("timeline_animation.js")
    assert "_subscribeModel" in js
    assert "this.model.addEventListener('frame'" in js, (
        "Editor must follow the global playhead."
    )
    assert "this.model.addEventListener('range'" in js, (
        "Editor must follow the global anim range (for the out-of-range "
        "overlay)."
    )


def test_editor_hides_model_driven_widgets():
    """start/end/current are mirrored from the model and read by Python;
    the user edits them on the global bar, so they're hidden on the node.
    """
    js = _read("timeline_animation.js")
    assert "hideWidget('start_frame')" in js
    assert "hideWidget('end_frame')" in js
    assert "hideWidget('current_frame')" in js


def test_editor_dispose_unsubscribes_and_unregisters():
    js = _read("timeline_animation.js")
    dispose_idx = js.find("_dispose() {")
    assert dispose_idx > 0, "Editor needs a _dispose()."
    body = js[dispose_idx:dispose_idx + 700]
    assert "_unsubscribeModel" in body, (
        "_dispose must remove the model event listeners."
    )
    assert "_unregisterCurve" in body, (
        "_dispose must unregister the curve from the store."
    )
    # onRemoved must call dispose.
    rm_idx = js.find("chainCallback(node, 'onRemoved'")
    assert rm_idx > 0
    assert "_dispose" in js[rm_idx:rm_idx + 200]


def test_viewer_binds_to_model():
    js = _read("timeline_image_viewer.js")
    assert "getTimeline()" in js
    assert "from './timeline_model.js'" in js
    assert "this.model.addEventListener('frame'" in js, (
        "Viewer must follow the global playhead."
    )
    assert "this.model.addEventListener('range'" in js, (
        "Viewer must follow the anim range (image[0] sits at animStart)."
    )
    assert "this.model.animStart" in js, (
        "Viewer's start frame is the model's animStart."
    )


def test_viewer_maps_index_from_anim_start():
    js = _read("timeline_image_viewer.js")
    assert "this.currentFrame - this.startFrame" in js, (
        "Image index must be currentFrame − startFrame (animStart)."
    )


def test_viewer_hides_model_driven_widgets():
    js = _read("timeline_image_viewer.js")
    assert "hideWidget('start_frame')" in js
    assert "hideWidget('current_frame')" in js


# ---- curve editing (interaction + renderer + sampler) --------------


def test_renderer_exports_class_and_imports_sampler():
    js = _read("canvas_renderer.js")
    assert "export class CanvasRenderer" in js
    assert "from './sampler.js'" in js
    assert "sampleSegment" in js
    assert "constructor(curveCanvas)" in js, (
        "Renderer is curve-canvas only now (no strip canvas param)."
    )


def test_renderer_curve_canvas_features():
    js = _read("canvas_renderer.js")
    for marker in [
        "_drawTangentHandles",
        "_drawZeroLine",
        "_drawCurrentFrameLine",
        "_drawOutOfRangeOverlay",
        "_drawMarquee",
        "_drawBoxZoom",
    ]:
        assert marker in js, f"renderer missing curve-canvas feature {marker!r}."
    assert "selection" in js


def test_sampler_exports_curve_math():
    js = _read("sampler.js")
    for marker in [
        "export function segmentType",
        "export function slopeAt",
        "export function hermite",
        "export function sampleSegment",
        "export function handleVector",
        "export function tangentIsDraggable",
        "export function sampleAt",
    ]:
        assert marker in js, f"sampler.js missing export: {marker!r}"


def test_interaction_state_machine_and_handlers():
    js = _read("interaction.js")
    for marker in ["'mousedown'", "'mousemove'", "'mouseup'", "'wheel'", "'keydown'"]:
        assert marker in js, f"interaction.js doesn't attach {marker}."
    for mode in ["'pan'", "'keyDrag'", "'marquee'", "'boxZoom'", "'tangentDrag'"]:
        assert mode in js, f"interaction.js missing dragMode {mode}."


def test_interaction_key_and_tangent_features():
    js = _read("interaction.js")
    assert "_hitTestTangentHandle" in js and "_startTangentDrag" in js
    assert "_showContextMenu" in js and "_hideContextMenu" in js
    for type_ in ['auto', 'spline', 'linear', 'stepped', 'flat', 'fixed']:
        assert f"'{type_}'" in js, f"context menu missing tangent type {type_!r}."
    assert "'delete'" in js and "'backspace'" in js
    assert "_insertKeyAt" in js
    assert "_frameSelected" in js


def test_interaction_keydown_self_evicts():
    js = _read("interaction.js")
    assert "removeEventListener" in js
    assert "_nodes_by_id" in js


def test_editor_selection_and_key_ops():
    js = _read("timeline_animation.js")
    for marker in [
        "this.selection", "_setSelection", "_toggleSelection",
        "_clearSelection", "_insertKeyAt", "_deleteSelected", "_sampleCurveAt",
    ]:
        assert marker in js, f"editor missing {marker!r}."
    assert "remaining.length < 2" in js, "delete must guard <2 keys."
    assert "sampleAt(this.curve.keys" in js, "insert must use Hermite sampler."
    assert "Math.round(k.frame) === intFrame" in js, "insert dedup must round."


def test_editor_default_curve_and_tangent_parse():
    js = _read("timeline_animation.js")
    assert "in_type: 'auto'" in js and "out_type: 'auto'" in js
    for marker in ['k.in_type', 'k.out_type', 'k.in_slope', 'k.out_slope']:
        assert marker in js, f"_parseCurve must read {marker}."


# ---- view persistence (keys_store JSON) ----------------------------


def test_editor_persists_and_restores_view():
    js = _read("timeline_animation.js")
    assert "_persist" in js and "JSON.stringify" in js and "this.curve.view" in js
    assert "_restoreView" in js and "_computeAutoFrameView" in js


# ---- render coalescing + layout-settle (audit pins) ----------------


def test_both_nodes_raf_coalesce_render():
    for name in ["timeline_animation.js", "timeline_image_viewer.js"]:
        js = _read(name)
        assert "_renderScheduled" in js, f"{name} render not rAF-coalesced."
        assert "_renderNow" in js, f"{name} missing _renderNow split."


def test_editor_forces_render_after_layout():
    js = _read("timeline_animation.js")
    assert "requestAnimationFrame(() => this._render())" in js


def test_min_max_value_callbacks_wire_into_editor():
    """Per-curve value range stays node-local (start/end/current are
    model-driven and hidden). Pin the two remaining widget callbacks.
    """
    js = _read("timeline_animation.js")
    assert "minValueWidget.callback" in js
    assert "maxValueWidget.callback" in js


# ---- viewer: lazy load + prefetch + dispose ------------------------


def test_viewer_onexecuted_and_view_urls():
    js = _read("timeline_image_viewer.js")
    assert "chainCallback(node, 'onExecuted'" in js
    assert "/view?" in js
    assert "preview_frames" in js


def test_viewer_lazy_loads_on_demand():
    js = _read("timeline_image_viewer.js")
    assert "_ensureImageLoaded" in js
    assert "new Array(specs.length).fill(null)" in js
    assert "_ensureImageLoaded(idx)" in js


def test_viewer_prefetch_window():
    js = _read("timeline_image_viewer.js")
    assert "_schedulePrefetch" in js and "_cancelPrefetch" in js
    assert "const PREFETCH_RADIUS = 5" in js
    # A model 'frame' event must reset the prefetch debounce.
    on_frame_idx = js.find("_onModelFrame")
    assert on_frame_idx > 0
    assert "_schedulePrefetch" in js[on_frame_idx:on_frame_idx + 400], (
        "_onModelFrame must call _schedulePrefetch so the debounce "
        "resets on every playhead move."
    )


def test_viewer_dispose_cleans_up():
    js = _read("timeline_image_viewer.js")
    dispose_idx = js.find("_dispose() {")
    assert dispose_idx > 0
    body = js[dispose_idx:dispose_idx + 700]
    assert "_cancelPrefetch" in body, "_dispose must cancel the prefetch timer."
    assert "_unsubscribeModel" in body, "_dispose must remove model listeners."
    # onConfigure + onRemoved must both route through _dispose.
    assert "this.timelineViewer?._dispose" in js
