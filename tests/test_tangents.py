"""Hermite + tangent-type behavior of the V3 TimelineAnimation node.

Maya's segment-type rule: stepped wins, then linear-both, else
hermite. Auto-tangent slopes use Catmull-Rom with end-point fall-
through. Two-key auto curves are linear-equivalent (chord-slope
tangents collapse Hermite into linear).
"""

import importlib.util
from pathlib import Path

import pytest


def _load():
    pytest.importorskip("comfy_api")
    repo_src = Path(__file__).resolve().parent.parent / "src"
    target = repo_src / "timelineanim_nodes" / "node_timeline_animation.py"
    spec = importlib.util.spec_from_file_location(
        "timelineanim_node_tangents", target,
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _execute(cls, **kwargs):
    out = cls.execute(**kwargs)
    return out.args


# ---- segment type ---------------------------------------------------


def test_stepped_segment_holds_left_value():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0,"out_type":"stepped","in_type":"auto"},'
        '{"frame":10,"value":1.0,"out_type":"auto","in_type":"auto"}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    assert all(v == 0.0 for v in floats[:10])
    assert floats[10] == 1.0


def test_stepped_either_endpoint_triggers():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0,"out_type":"auto","in_type":"auto"},'
        '{"frame":10,"value":1.0,"in_type":"stepped","out_type":"auto"}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    assert all(v == 0.0 for v in floats[:10])


# ---- linear-tagged --------------------------------------------------


def test_linear_both_endpoints_gives_exact_linear():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0,"out_type":"linear","in_type":"linear"},'
        '{"frame":10,"value":1.0,"out_type":"linear","in_type":"linear"}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    for i, v in enumerate(floats):
        assert abs(v - i / 10.0) < 1e-9


# ---- flat tangents --------------------------------------------------


def test_flat_tangents_produce_smooth_plateau():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0,"out_type":"flat","in_type":"flat"},'
        '{"frame":10,"value":1.0,"out_type":"flat","in_type":"flat"}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    assert floats[0] == 0.0
    assert floats[10] == 1.0
    assert abs(floats[5] - 0.5) < 1e-9
    assert floats[1] < 0.1


# ---- fixed (user-set) tangents -------------------------------------


def test_fixed_slopes_round_trip_into_hermite():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0,"out_type":"fixed","in_type":"auto","out_slope":0.0},'
        '{"frame":10,"value":1.0,"in_type":"fixed","out_type":"auto","in_slope":0.0}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    assert abs(floats[5] - 0.5) < 1e-9


# ---- Hermite passes through keys exactly ----------------------------


def test_hermite_passes_through_keys_exactly():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0},'
        '{"frame":3,"value":0.7},'
        '{"frame":7,"value":-0.5},'
        '{"frame":10,"value":1.0}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=-1.0, max_value=1.0,
    )
    assert abs(floats[0] - 0.0)  < 1e-9
    assert abs(floats[3] - 0.7)  < 1e-9
    assert abs(floats[7] - -0.5) < 1e-9
    assert abs(floats[10] - 1.0) < 1e-9


# ---- backward compat with pre-tangent saved keys -------------------


def test_old_keys_without_tangent_fields_still_work():
    """Older saves used ``{frame, value}`` only. Loading them under
    the V3 sampler must default in_type/out_type to ``auto`` so the
    curve renders identically (2-key auto = linear-equivalent).
    """
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0},'
        '{"frame":10,"value":1.0}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    for i, v in enumerate(floats):
        assert abs(v - i / 10.0) < 1e-9


# ---- unknown tangent strings fall back to auto ----------------------


def test_unknown_tangent_type_defaults_to_auto():
    cls = _load().TimelineAnimation
    keys_store = (
        '{"keys":['
        '{"frame":0,"value":0.0,"out_type":"weighted","in_type":"auto"},'
        '{"frame":10,"value":1.0,"in_type":"auto","out_type":"auto"}'
        ']}'
    )
    floats, _, _ = _execute(
        cls,
        keys_store=keys_store,
        start_frame=0, end_frame=10,
        current_frame=0, min_value=0.0, max_value=1.0,
    )
    for i, v in enumerate(floats):
        assert abs(v - i / 10.0) < 1e-9
