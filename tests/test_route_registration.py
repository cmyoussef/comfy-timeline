"""Pin the timelineanim_async/ vendor mount target's existence.

``src/timelineanim_nodes/__init__.py`` registers ``/timelineanim_async``
as an aiohttp static route pointing at ``web/timelineanim_async/``.
The route is mounted unconditionally (even when the dir is empty) so
future vendor JS can be dropped in without re-touching the
registration block.

If the dir disappears (e.g. accidental ``git clean -fd``), the route
won't mount, and any future ``loadScript('timelineanim_async/<lib>.min.js')``
will 404 silently — the editor canvas would die with no Python error.
Pin the dir's existence here so the regression is caught at test time,
not in a dead browser canvas.
"""

from pathlib import Path

_REPO = Path(__file__).resolve().parent.parent


def test_timelineanim_async_directory_exists():
    async_dir = _REPO / "src" / "timelineanim_nodes" / "web" / "timelineanim_async"
    assert async_dir.is_dir(), (
        f"timelineanim_async/ vendor mount target missing at {async_dir}. "
        "Future vendor JS dropped here is served at "
        "/timelineanim_async/<lib>.min.js by the static route registered "
        "in src/timelineanim_nodes/__init__.py."
    )


def test_web_directory_target_exists():
    """WEB_DIRECTORY at the repo root must point at a real dir.

    ComfyUI resolves WEB_DIRECTORY relative to the __init__.py defining
    it. If the target doesn't exist, the extension mount silently does
    nothing and JS files served from there are unreachable.
    """
    web_dir = _REPO / "src" / "timelineanim_nodes" / "web"
    assert web_dir.is_dir(), f"web/ dir missing at {web_dir}"


def test_web_directory_string_in_root_init():
    """The repo-root ``__init__.py`` declares ``WEB_DIRECTORY`` and
    ComfyUI reads it as a string. Pin the path so a future refactor
    doesn't silently re-point it at a missing dir.
    """
    init_path = _REPO / "__init__.py"
    text = init_path.read_text(encoding="utf-8")
    assert 'WEB_DIRECTORY = "./src/timelineanim_nodes/web"' in text, (
        "Root __init__.py must declare WEB_DIRECTORY as a string literal "
        "matching the actual web dir path. ComfyUI resolves this "
        "relative to the __init__.py that defines it."
    )
