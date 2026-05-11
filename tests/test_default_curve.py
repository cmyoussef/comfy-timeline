"""Sampler smoke tests — linear interp + default min->max ramp.

Pins the behaviors the V3 ``execute`` contract has to produce:
empty/invalid input falls back to the default ramp, the two FLOAT
slots carry identical data, ``current_frame`` doesn't bake into
output, and clamping works.
"""

import importlib.util
from pathlib import Path

import pytest


def _load():
    pytest.importorskip("comfy_api")
    repo_src = Path(__file__).resolve().parent.parent / "src"
    target = repo_src / "timelineanim_nodes" / "node_timeline_animation.py"
    spec = importlib.util.spec_from_file_location(
        "timelineanim_node_default_curve", target,
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _execute(cls, **kwargs):
    """Call execute() and return ``(floats, float_list, count)``.
    V3 returns an ``io.NodeOutput`` whose ``.args`` is the tuple.
    """
    out = cls.execute(**kwargs)
    return out.args


def test_empty_keys_store_falls_back_to_0_to_1_ramp():
    cls = _load().TimelineAnimation
    floats, _, count = _execute(
        cls,
        keys_store="",
        start_frame=0,
        end_frame=10,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert len(floats) == 11
    assert floats[0] == 0.0
    assert floats[-1] == 1.0
    assert all(floats[i] <= floats[i + 1] for i in range(len(floats) - 1))
    assert count == 2


def test_default_ramp_uses_min_max_values():
    """Default ramp runs (start, min_value) -> (end, max_value), not
    hardcoded 0->1. JS ``_defaultCurve`` mirrors this rule.
    """
    cls = _load().TimelineAnimation
    floats, _, count = _execute(
        cls,
        keys_store="",
        start_frame=0,
        end_frame=10,
        current_frame=0,
        min_value=0.5,
        max_value=2.0,
    )
    assert len(floats) == 11
    assert abs(floats[0] - 0.5) < 1e-9
    assert abs(floats[-1] - 2.0) < 1e-9
    assert count == 2


def test_two_float_slots_carry_same_data():
    """Slot 0 (list-expanded) and slot 1 (single list) must hold
    identical values — different shapes, same numbers. Divergence
    would silently desync animations driven through the two paths.
    """
    cls = _load().TimelineAnimation
    floats, float_list, _ = _execute(
        cls,
        keys_store="",
        start_frame=0,
        end_frame=4,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert floats == float_list


def test_current_frame_does_not_alter_output():
    """``current_frame`` is the playhead — display-only. Pin
    invariance.
    """
    cls = _load().TimelineAnimation
    common = dict(
        keys_store="",
        start_frame=0,
        end_frame=10,
        min_value=0.0,
        max_value=1.0,
    )
    a = _execute(cls, current_frame=0, **common)
    b = _execute(cls, current_frame=5, **common)
    assert a == b


def test_explicit_keys_linear_interp():
    cls = _load().TimelineAnimation
    keys_store = '{"keys":[{"frame":0,"value":0.0},{"frame":10,"value":1.0}]}'
    floats, _, count = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0,
        end_frame=10,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert len(floats) == 11
    for i, v in enumerate(floats):
        assert abs(v - i / 10.0) < 1e-9, (
            f"linear interp mismatch at frame {i}: expected {i / 10.0}, got {v}"
        )
    assert count == 2


def test_explicit_keys_three_anchors_linear():
    """Three keys: Hermite-with-auto-tangents passes through each
    keyframe value exactly. (The interior shape between keys is
    Catmull-Rom, but the keyframes themselves are exact.)
    """
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0},'
        '{"frame":4,"value":1.0},'
        '{"frame":8,"value":0.0}'
        ']}'
    )
    floats, _, count = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0,
        end_frame=8,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert len(floats) == 9
    assert floats[0] == 0.0
    assert abs(floats[4] - 1.0) < 1e-9
    assert abs(floats[8] - 0.0) < 1e-9
    assert count == 3


def test_clamp_to_min_max():
    """Output clamps to [min_value, max_value] regardless of stored
    key values.
    """
    cls = _load().TimelineAnimation
    keys_store = '{"keys":[{"frame":0,"value":-5.0},{"frame":10,"value":7.0}]}'
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0,
        end_frame=10,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert all(0.0 <= v <= 1.0 for v in floats)
    assert floats[0] == 0.0
    assert floats[-1] == 1.0


def test_invalid_json_falls_back_to_default():
    cls = _load().TimelineAnimation
    floats, _, count = _execute(
        cls,
        keys_store="this is not json",
        start_frame=0,
        end_frame=4,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert len(floats) == 5
    assert floats[0] == 0.0
    assert floats[-1] == 1.0
    assert count == 2


def test_keys_outside_range_clamp_to_endpoints():
    """Frames before keys[0] return keys[0].value; frames after
    keys[-1] return keys[-1].value (constant infinity).
    """
    cls = _load().TimelineAnimation
    keys_store = '{"keys":[{"frame":5,"value":0.3},{"frame":7,"value":0.7}]}'
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0,
        end_frame=10,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert all(abs(v - 0.3) < 1e-9 for v in floats[:5])
    assert all(abs(v - 0.7) < 1e-9 for v in floats[7:])


def test_swapped_start_end_frames_normalized():
    cls = _load().TimelineAnimation
    floats, _, _ = _execute(
        cls,
        keys_store="",
        start_frame=10,
        end_frame=0,
        current_frame=0,
        min_value=0.0,
        max_value=1.0,
    )
    assert len(floats) == 11
