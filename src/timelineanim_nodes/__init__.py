"""V3 / API2 extension for the timeline-animation pack."""

import logging
from pathlib import Path

from typing_extensions import override

from comfy_api.latest import ComfyExtension, io

from .node_timeline_animation import TimelineAnimation
from .node_timeline_image_viewer import TimelineImageViewer

logger = logging.getLogger(__name__)


class TimelineAnimationExtension(ComfyExtension):
    @override
    async def get_node_list(self) -> list[type[io.ComfyNode]]:
        return [TimelineAnimation, TimelineImageViewer]


async def comfy_entrypoint() -> TimelineAnimationExtension:
    return TimelineAnimationExtension()


__all__ = ["comfy_entrypoint"]


# Mount /timelineanim_async at the server root.
#
# Future ``loadScript('timelineanim_async/<lib>.min.js')`` calls in JS
# resolve as relative URLs against the document base, NOT against the
# extension mount at /extensions/<pack>/... . Without a static route
# they 404 silently and the editor canvas dies with no Python error.
# (KJNodes uses the same workaround with /kjweb_async.) Mounted
# unconditionally so future devs can drop vendor libs into the dir
# without re-touching this file.
try:
    from server import PromptServer
    from aiohttp import web

    _async_dir = Path(__file__).parent.absolute() / "web" / "timelineanim_async"
    if _async_dir.is_dir():
        try:
            PromptServer.instance.app.add_routes(
                [web.static("/timelineanim_async", _async_dir.as_posix())]
            )
        except Exception:
            logger.exception(
                "timelineanim_async static route registration failed; "
                "future vendor JS dropped into web/timelineanim_async/ "
                "would 404."
            )
except Exception as exc:
    logger.warning(
        "comfyui-timeline-animation: /timelineanim_async route not "
        "registered: %s. Restart ComfyUI with this pack on the "
        "custom_nodes path to re-attempt.",
        exc,
    )
