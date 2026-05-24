"""Timeline Image Viewer node — frontend-only image-sequence viewer.

Takes an IMAGE batch tensor, writes each frame as a JPEG into
ComfyUI's temp directory, and returns the file specs in the ``ui``
payload. The JS layer reads those specs in ``onExecuted``,
preloads them via ``<Image>`` for instant scrubbing, and displays
the frame matching the current ``window.timelineAnim`` playhead.

The Python side is intentionally minimal — no transformations, no
output slots. It exists to ferry the IMAGE batch into the frontend
through ComfyUI's standard ``/view`` endpoint (the same path
``PreviewImage`` uses), avoiding huge base64 payloads in the
workflow JSON.
"""

import logging
import os
import random

import numpy as np
import folder_paths
from PIL import Image

from comfy_api.latest import io

logger = logging.getLogger(__name__)


_DESCRIPTION = (
    "Frontend-only image-sequence viewer.\n\n"
    "Wire an IMAGE batch into `images`. The viewer displays one "
    "frame at a time, driven by the global ComfyTimeline playhead "
    "(the bottom-panel Timeline bar). Image at index 0 maps to the "
    "anim-range start frame; subsequent images map to start+N. "
    "Out-of-range frames clamp to the nearest edge image.\n\n"
    "Open the Timeline bottom-panel tab to scrub, set the range, "
    "and play back the sequence — every timeline-aware node follows "
    "the same global playhead."
)


class TimelineImageViewer(io.ComfyNode):
    @classmethod
    def define_schema(cls) -> io.Schema:
        return io.Schema(
            node_id="TimelineImageViewer",
            display_name="Timeline Image Viewer",
            category="Animation/Timeline",
            description=_DESCRIPTION,
            is_output_node=True,
            inputs=[
                io.Image.Input(
                    "images",
                    tooltip="Image batch to display as a sequence.",
                ),
                io.Int.Input(
                    "start_frame",
                    default=0, min=-9_007_199_254_740_991, max=9_007_199_254_740_991, step=1,
                    control_after_generate=False,
                    tooltip="Frame number that maps to the first image in "
                            "the batch. Driven by the global Timeline bar "
                            "(anim-range start); hidden on the node.",
                ),
                io.Int.Input(
                    "current_frame",
                    default=0, min=-9_007_199_254_740_991, max=9_007_199_254_740_991, step=1,
                    control_after_generate=False,
                    tooltip="Display-only playhead. Driven by the global "
                            "Timeline bar; does NOT alter output.",
                ),
            ],
            outputs=[],
        )

    @classmethod
    def execute(
        cls,
        images,
        start_frame: int = 0,
        current_frame: int = 0,
    ) -> io.NodeOutput:
        # current_frame is the JS playhead — display-only. Has no
        # effect on what gets written to disk; the user scrubs
        # through the saved frames in the browser.
        del current_frame

        output_dir = folder_paths.get_temp_directory()
        os.makedirs(output_dir, exist_ok=True)

        # Per-execution prefix so concurrent runs (or repeated runs
        # of the same workflow) don't clobber each other's frames.
        # ComfyUI's temp dir cleanup happens at process restart.
        prefix = "tlv_" + "".join(
            random.choice("abcdefghijklmnopqrstuvwxyz0123456789")
            for _ in range(10)
        )

        results = []
        for i, image in enumerate(images):
            arr = (255.0 * image.cpu().numpy()).clip(0, 255).astype(np.uint8)
            pil = Image.fromarray(arr)
            # JPEG can't encode an alpha channel — multilayer loaders
            # (CREMOTE_MultiLayerLoader, EXR-aware paths) hand us
            # 4-channel RGBA tensors. Drop alpha for the preview.
            # ``L`` (grayscale) saves to JPEG fine; only RGBA / LA /
            # P / 1 etc. need converting.
            if pil.mode not in ("RGB", "L"):
                pil = pil.convert("RGB")
            filename = f"{prefix}_{i:06d}.jpg"
            pil.save(
                os.path.join(output_dir, filename),
                format="JPEG",
                quality=85,
                optimize=False,
            )
            results.append({
                "filename": filename,
                "subfolder": "",
                "type": "temp",
            })

        # ``ui`` payload surfaces on the JS side via
        # ``onExecuted(message)``. Every top-level value MUST be a
        # list — ComfyUI's ``execution.py`` collation does
        # ``[y for x in uis for y in x[k]]`` across all batch items
        # and crashes with ``'int' object is not iterable`` on bare
        # scalars. The JS unwraps via ``[0]`` on receipt.
        #
        # NB: key is "preview_frames", not "images". ComfyUI's
        # frontend auto-renders any "images" key as a thumbnail
        # row beneath the node — we already paint the preview
        # ourselves inside the custom widget, so a non-standard
        # key suppresses the built-in renderer. (Same convention
        # the FPT_VisualCrop / FPT_PointTracker nodes use.)
        return io.NodeOutput(ui={
            "preview_frames": results,
            "start_frame": [start_frame],
            "frame_count": [len(results)],
        })
