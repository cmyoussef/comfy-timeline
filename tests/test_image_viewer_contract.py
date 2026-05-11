"""Contract tests for the V3 TimelineImageViewer node.

The viewer is a frontend-only sink: it takes an IMAGE batch, writes
each frame to ComfyUI's temp dir, and returns no output slots. Pin
the schema and the ``is_output_node=True`` flag so the workflow
runs upstream nodes when this is connected.
"""

import importlib.util
from pathlib import Path

import pytest


def _load_node_module():
    pytest.importorskip("comfy_api")
    pytest.importorskip("PIL")
    pytest.importorskip("folder_paths")
    repo_src = Path(__file__).resolve().parent.parent / "src"
    target = repo_src / "timelineanim_nodes" / "node_timeline_image_viewer.py"
    assert target.is_file(), f"node_timeline_image_viewer.py missing at {target}"

    spec = importlib.util.spec_from_file_location(
        "timelineanim_image_viewer_under_test", target,
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _schema():
    mod = _load_node_module()
    return mod.TimelineImageViewer, mod.TimelineImageViewer.define_schema()


def test_viewer_node_id_display_name_category():
    """node_id is the workflow compatibility contract — must stay
    stable. Sharing the ``Animation/Timeline`` category with the
    editor groups them under the same Add-Node menu entry.
    """
    _, schema = _schema()
    assert schema.node_id == "TimelineImageViewer"
    assert schema.display_name == "Timeline Image Viewer"
    assert schema.category == "Animation/Timeline"


def test_viewer_is_output_node():
    """The viewer is a frontend sink — no downstream outputs but
    must anchor execution so upstream IMAGE-producing nodes run.
    Without is_output_node=True, a workflow with only a viewer
    connected to a source would silently not execute.
    """
    _, schema = _schema()
    assert schema.is_output_node is True, (
        "TimelineImageViewer must declare is_output_node=True so "
        "the upstream IMAGE source actually runs."
    )


def test_viewer_has_no_output_slots():
    """The viewer doesn't pass anything downstream — its purpose is
    purely visual. Pin the empty outputs list so a refactor that
    adds passthroughs doesn't accidentally break the "this is a
    sink" expectation.
    """
    _, schema = _schema()
    assert schema.outputs == [], (
        f"TimelineImageViewer should have no outputs; got {schema.outputs}"
    )


def test_viewer_inputs_pin():
    """Three inputs: images (IMAGE, required), start_frame (INT),
    current_frame (INT). The two INTs are bound by the JS strip
    and synced via window.timelineAnim.
    """
    _, schema = _schema()
    input_ids = [i.id for i in schema.inputs]
    assert input_ids == ["images", "start_frame", "current_frame"], (
        f"Viewer input drift — got {input_ids}"
    )

    images = next(i for i in schema.inputs if i.id == "images")
    assert images.io_type == "IMAGE"
    # ``optional`` defaults to False — ``images`` is required (no
    # point in a viewer with no images to view).
    assert images.optional is False, (
        "``images`` should be required — the viewer has nothing to "
        "show without an image source."
    )


def test_viewer_extension_lists_both_nodes():
    """The single ComfyExtension returns BOTH TimelineAnimation
    and TimelineImageViewer. Pin so a refactor that drops the
    viewer from get_node_list doesn't ship a missing-node bug.
    """
    pytest.importorskip("comfy_api")
    pytest.importorskip("PIL")
    pytest.importorskip("folder_paths")
    import asyncio
    import importlib
    mod = importlib.import_module("timelineanim_nodes")

    async def get_nodes():
        ext = await mod.comfy_entrypoint()
        return await ext.get_node_list()

    nodes = asyncio.run(get_nodes())
    node_ids = {n.define_schema().node_id for n in nodes}
    assert "TimelineAnimation" in node_ids
    assert "TimelineImageViewer" in node_ids, (
        f"TimelineImageViewer not in extension's get_node_list; "
        f"got {sorted(node_ids)}"
    )


def test_viewer_execute_is_classmethod():
    cls, _ = _schema()
    assert hasattr(cls, "execute")
    assert getattr(cls.execute, "__self__", None) is cls


def test_viewer_ui_payload_does_not_use_images_key():
    """ComfyUI's frontend auto-renders ``ui.images`` as a thumbnail
    row beneath the node. The viewer paints its own preview inside
    the DOM widget, so we use a non-standard key
    (``preview_frames``) to suppress the built-in renderer — same
    convention FPT_VisualCrop / FPT_PointTracker use. Pin so a
    refactor that "normalizes" the key back to ``images`` re-
    introduces the duplicate-preview UI bug.
    """
    pytest.importorskip("comfy_api")
    pytest.importorskip("PIL")
    pytest.importorskip("folder_paths")
    torch = pytest.importorskip("torch")

    import os
    import tempfile
    import folder_paths

    cls, _ = _schema()

    original_get_temp = folder_paths.get_temp_directory
    with tempfile.TemporaryDirectory() as tmpdir:
        folder_paths.get_temp_directory = lambda: tmpdir
        try:
            images = torch.rand(1, 8, 8, 3)
            out = cls.execute(images=images, start_frame=0, current_frame=0)
            assert "images" not in out.ui, (
                "ui['images'] is reserved by ComfyUI's frontend for "
                "the auto-rendered thumbnail row beneath the node. "
                "Use 'preview_frames' (or any non-standard key) to "
                "ferry image specs to the JS without triggering "
                "the duplicate built-in preview."
            )
            assert "preview_frames" in out.ui, (
                "ui['preview_frames'] missing — JS reads "
                "message.preview_frames in onExecuted."
            )
        finally:
            folder_paths.get_temp_directory = original_get_temp


def test_viewer_handles_rgba_input_and_returns_list_wrapped_ui():
    """Reproduces the two bugs caught in browser testing 2026-05-05:

    1. PIL's JPEG encoder rejects mode RGBA — multilayer loaders
       (CREMOTE_MultiLayerLoader, EXR-aware paths) pass through
       4-channel tensors. The viewer must strip alpha before
       saving, or fall over with ``OSError: cannot write mode
       RGBA as JPEG``.

    2. ComfyUI's ``execution.py:403`` ui-payload collation does
       ``[y for x in uis for y in x[k]]`` across every key in the
       ui dict. Bare-int values crash with ``'int' object is not
       iterable``. Every top-level value in the ui dict must be a
       list.
    """
    pytest.importorskip("comfy_api")
    pytest.importorskip("PIL")
    pytest.importorskip("folder_paths")
    torch = pytest.importorskip("torch")

    import os
    import tempfile
    import folder_paths

    cls, _ = _schema()

    original_get_temp = folder_paths.get_temp_directory
    with tempfile.TemporaryDirectory() as tmpdir:
        folder_paths.get_temp_directory = lambda: tmpdir
        try:
            # 4-channel (RGBA) tensor — same shape multilayer loaders
            # produce. Bug #1 means ``pil.save`` would raise OSError
            # without the mode-conversion fix.
            images = torch.rand(2, 8, 8, 4)
            out = cls.execute(images=images, start_frame=1001, current_frame=1005)

            assert out.ui is not None, "execute must return a ui payload"

            # Bug #2: every value must be list-wrapped.
            for key, value in out.ui.items():
                assert isinstance(value, list), (
                    f"ui[{key!r}] is {type(value).__name__} — must be a "
                    "list. ComfyUI's execution.py iterates each value "
                    "as a list during ui collation; bare scalars "
                    "crash with TypeError."
                )

            # Specific values pinned:
            assert len(out.ui["preview_frames"]) == 2
            assert out.ui["start_frame"] == [1001], (
                f"start_frame should be [1001]; got {out.ui['start_frame']!r}"
            )
            assert out.ui["frame_count"] == [2]

            # Each spec must point at a real file in the temp dir.
            for spec in out.ui["preview_frames"]:
                assert os.path.isfile(os.path.join(tmpdir, spec["filename"])), (
                    f"Spec file not written: {spec['filename']}"
                )
                assert spec["type"] == "temp"
        finally:
            folder_paths.get_temp_directory = original_get_temp


def test_viewer_handles_rgb_3channel_input():
    """The standard ComfyUI IMAGE shape is 3-channel RGB. Pin the
    happy path so the RGBA fix doesn't accidentally break it.
    """
    pytest.importorskip("comfy_api")
    pytest.importorskip("PIL")
    pytest.importorskip("folder_paths")
    torch = pytest.importorskip("torch")

    import os
    import tempfile
    import folder_paths

    cls, _ = _schema()

    original_get_temp = folder_paths.get_temp_directory
    with tempfile.TemporaryDirectory() as tmpdir:
        folder_paths.get_temp_directory = lambda: tmpdir
        try:
            images = torch.rand(3, 8, 8, 3)  # standard RGB batch
            out = cls.execute(images=images, start_frame=0, current_frame=0)
            assert len(out.ui["preview_frames"]) == 3
            for spec in out.ui["preview_frames"]:
                assert os.path.isfile(os.path.join(tmpdir, spec["filename"]))
        finally:
            folder_paths.get_temp_directory = original_get_temp
