// Pan / zoom / frame-all / key-edit / box-zoom for the curve canvas.
//
// Phase 3 introduced this module with pan/zoom/hotkeys; Phase 4
// expanded it into a full state machine for selection, marquee, key
// drag, ctrl+click insert, and Delete/Backspace. Phase 5 reuses this
// same dispatch for tangent-handle drag and right-click context menu.

import { app } from "/scripts/app.js";
import { slopeAt, handleVector, tangentIsDraggable } from './sampler.js';

const ZOOM_FACTOR = 1.15;       // multiplier per wheel notch
const MIN_FRAME_SPAN = 1;       // can't zoom in past 1 frame visible
const MIN_VALUE_SPAN = 1e-3;    // can't zoom in past 0.001 value units
const KEY_HIT_RADIUS = 8;       // canvas-pixel radius for click hit-test
const TANGENT_HIT_RADIUS = 7;   // canvas-pixel radius for tangent-handle hit-test
const TANGENT_HANDLE_LEN_PX = 40;  // must match canvas_renderer.js
const BOX_ZOOM_MIN_PX = 5;      // ignore tiny accidental box-zoom drags

const TANGENT_TYPES_LIST = ['auto', 'spline', 'linear', 'stepped', 'flat', 'fixed'];


export class Interaction {
  constructor(editor) {
    this.editor = editor;
    this.canvas = editor.curveCanvas;
    // Single drag-mode field instead of separate booleans — keeps
    // mutual exclusion explicit (no concurrent pan + marquee).
    this.dragMode = null;
    this._canvasHovered = false;
    this._attach();
  }

  _attach() {
    // Mouseenter/leave/down/wheel/contextmenu live on the canvas;
    // mousemove/mouseup are attached to the document once a drag
    // starts (in _attachDragListeners) so the gesture continues
    // even when the cursor leaves the canvas — mouseup outside
    // the canvas would otherwise leave the drag stuck (audit
    // critical #1).
    this.canvas.addEventListener('mouseenter', this._onMouseEnter);
    this.canvas.addEventListener('mouseleave', this._onMouseLeave);
    this.canvas.addEventListener('mousedown', this._onMouseDown);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this._onContextMenu);

    // Document-level keydown so hotkeys work without focusing the
    // canvas. Must self-evict when the node is deleted (gotcha #3
    // from the brief — ComfyUI doesn't fire a teardown event for
    // bulk-clear cases). The onRemoved hook in timeline_animation.js
    // handles single-node deletion eagerly. Replaces any prior
    // listener owned by this LiteGraph node so re-running
    // onConfigure (workflow reload) doesn't double up handlers.
    if (this.editor.node._timelineAnimKeyListener) {
      document.removeEventListener(
        'keydown', this.editor.node._timelineAnimKeyListener,
      );
    }
    const listener = (e) => this._onKeyDown(e, listener);
    this.editor.node._timelineAnimKeyListener = listener;
    document.addEventListener('keydown', listener);
  }

  _attachDragListeners() {
    // Idempotent — _start* methods may all call this; only the
    // first attaches.
    if (this._docMouseMove) return;
    this._docMouseMove = (e) => this._onMouseMove(e);
    this._docMouseUp   = (e) => this._onMouseUp(e);
    document.addEventListener('mousemove', this._docMouseMove);
    document.addEventListener('mouseup',   this._docMouseUp);
  }

  _detachDragListeners() {
    if (!this._docMouseMove) return;
    document.removeEventListener('mousemove', this._docMouseMove);
    document.removeEventListener('mouseup',   this._docMouseUp);
    this._docMouseMove = null;
    this._docMouseUp = null;
  }

  // ---- coordinate transforms --------------------------------------

  _eventToCanvasPx(e) {
    // Canvas is rendered at CSS width: 100% but its pixel buffer is
    // a fixed 800-wide. Scale CSS-pixel events into buffer pixels so
    // drag math matches what's drawn.
    const rect = this.canvas.getBoundingClientRect();
    const cssX = e.clientX - rect.left;
    const cssY = e.clientY - rect.top;
    return {
      x: cssX * (this.canvas.width / rect.width),
      y: cssY * (this.canvas.height / rect.height),
    };
  }

  _canvasXToFrame(x) {
    const v = this.editor.view;
    return v.frame_min + (x / this.canvas.width) * (v.frame_max - v.frame_min);
  }

  _canvasYToValue(y) {
    const v = this.editor.view;
    const h = this.canvas.height;
    // Canvas Y increases downward; value Y increases upward.
    return v.value_min + ((h - y) / h) * (v.value_max - v.value_min);
  }

  _frameToCanvasX(frame) {
    const v = this.editor.view;
    return ((frame - v.frame_min) / (v.frame_max - v.frame_min)) * this.canvas.width;
  }

  _valueToCanvasY(value) {
    const v = this.editor.view;
    const h = this.canvas.height;
    return h - ((value - v.value_min) / (v.value_max - v.value_min)) * h;
  }

  _hitTestKey(px) {
    // Linear scan — N is small (typical curves have <100 keys).
    // Iterate in reverse so most-recently-added keys win on overlap.
    const keys = this.editor.curve.keys;
    let best = null;
    let bestDist = KEY_HIT_RADIUS;
    for (let i = keys.length - 1; i >= 0; i--) {
      const k = keys[i];
      const kx = this._frameToCanvasX(k.frame);
      const ky = this._valueToCanvasY(k.value);
      const dx = kx - px.x;
      const dy = ky - px.y;
      const d = Math.hypot(dx, dy);
      if (d <= bestDist) {
        best = k;
        bestDist = d;
      }
    }
    return best;
  }

  _hitTestTangentHandle(px) {
    // Only selected keys with spline/fixed tangent type have
    // draggable handles. Tested before _hitTestKey so a handle
    // sitting near another key wins the click.
    const sel = this.editor.selection;
    if (!sel || sel.size === 0) return null;
    const keys = this.editor.curve.keys;
    const view = this.editor.view;
    const w = this.canvas.width;
    const h = this.canvas.height;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!sel.has(k)) continue;
      const cx = this._frameToCanvasX(k.frame);
      const cy = this._valueToCanvasY(k.value);
      if (tangentIsDraggable(k, 'out')) {
        const slope = slopeAt(keys, i, 'out');
        const hv = handleVector(slope, view, w, h, TANGENT_HANDLE_LEN_PX);
        if (Math.hypot(cx + hv.dx - px.x, cy + hv.dy - px.y) <= TANGENT_HIT_RADIUS) {
          return { key: k, side: 'out' };
        }
      }
      if (tangentIsDraggable(k, 'in')) {
        const slope = slopeAt(keys, i, 'in');
        const hv = handleVector(slope, view, w, h, TANGENT_HANDLE_LEN_PX);
        if (Math.hypot(cx - hv.dx - px.x, cy - hv.dy - px.y) <= TANGENT_HIT_RADIUS) {
          return { key: k, side: 'in' };
        }
      }
    }
    return null;
  }

  // ---- mouse enter/leave/contextmenu ------------------------------

  _onMouseEnter = () => {
    this._canvasHovered = true;
  };

  _onMouseLeave = () => {
    this._canvasHovered = false;
    // Don't end drag on leave — the document-level mousemove/up
    // listeners attached in _attachDragListeners continue to
    // track the gesture until the user actually releases the
    // button anywhere on the page (audit critical #1).
  };

  _onContextMenu = (e) => {
    // Right-click is reserved for box-zoom (alt+right) and Phase 5
    // (right-click on key for tangent-type menu). Suppress the
    // default browser menu so neither gesture surfaces it.
    e.preventDefault();
  };

  // ---- mousedown — state machine entry ----------------------------

  _onMouseDown = (e) => {
    // Any click anywhere starts by tearing down a stale context
    // menu — the menu's own dismiss listener handles outside-click,
    // but mousedown on the canvas itself doesn't trip that path.
    this._hideContextMenu();

    // Ignore button presses during an active drag — e.g. don't
    // overwrite an in-flight pan with a left-button keyDrag if the
    // user clicks while still holding the middle button (audit
    // critical #3).
    if (this.dragMode) return;

    const px = this._eventToCanvasPx(e);

    // Middle drag = pan (Phase 3 contract).
    if (e.button === 1) {
      e.preventDefault();
      this._startPan(px);
      return;
    }

    // Right-button + alt = box zoom. Right-button on a key without
    // alt = tangent-type context menu (Phase 5).
    if (e.button === 2) {
      e.preventDefault();
      if (e.altKey) {
        this._startBoxZoom(px);
      } else {
        const hit = this._hitTestKey(px);
        if (hit) {
          if (!this.editor.selection.has(hit)) {
            this.editor._setSelection([hit]);
          }
          this._showContextMenu(e.clientX, e.clientY, hit);
        }
      }
      return;
    }

    if (e.button !== 0) return;

    // Tangent handles are tested before keys — a handle sitting
    // near another key would otherwise lose the click.
    const tangentHit = this._hitTestTangentHandle(px);
    if (tangentHit) {
      e.preventDefault();
      this._startTangentDrag(tangentHit);
      return;
    }

    const hit = this._hitTestKey(px);

    // Ctrl+click — insert key on empty space; toggle on hit.
    if (e.ctrlKey) {
      e.preventDefault();
      if (hit) {
        this.editor._toggleSelection(hit);
      } else {
        const frame = this._canvasXToFrame(px.x);
        this.editor._insertKeyAt(frame);
      }
      return;
    }

    if (hit) {
      e.preventDefault();
      if (e.shiftKey) {
        // Shift+click on key — toggle in selection. No drag (user
        // is composing selection).
        this.editor._toggleSelection(hit);
        return;
      }
      // Click on a key without modifiers: if it's not already
      // selected, replace selection with just it. Either way,
      // start drag of all selected keys.
      if (!this.editor.selection.has(hit)) {
        this.editor._setSelection([hit]);
      }
      this._startKeyDrag(px);
      return;
    }

    // Click on empty space.
    e.preventDefault();
    if (!e.shiftKey) this.editor._clearSelection();
    this._startMarquee(px, e.shiftKey);
  };

  // ---- mousemove dispatch -----------------------------------------

  _onMouseMove = (e) => {
    if (!this.dragMode) return;
    const px = this._eventToCanvasPx(e);
    switch (this.dragMode) {
      case 'pan':         this._onPanMove(px); break;
      case 'keyDrag':     this._onKeyDragMove(px); break;
      case 'marquee':     this._onMarqueeMove(px); break;
      case 'boxZoom':     this._onBoxZoomMove(px); break;
      case 'tangentDrag': this._onTangentDragMove(px); break;
    }
  };

  _onMouseUp = (e) => {
    if (this.dragMode) this._endActiveDrag(e);
  };

  _endActiveDrag(e) {
    switch (this.dragMode) {
      case 'pan':         this._endPan(); break;
      case 'keyDrag':     this._endKeyDrag(); break;
      case 'marquee':     this._endMarquee(e); break;
      case 'boxZoom':     this._endBoxZoom(); break;
      case 'tangentDrag': this._endTangentDrag(); break;
    }
    // Always tear down document-level handlers regardless of which
    // _end* path ran. _detachDragListeners is idempotent.
    this._detachDragListeners();
  }

  // ---- pan --------------------------------------------------------

  _startPan(px) {
    this.dragMode = 'pan';
    this.panStartCanvas = px;
    this.panStartView = { ...this.editor.view };
    this.canvas.style.cursor = 'grabbing';
    this._attachDragListeners();
  }

  _onPanMove(px) {
    const dx = px.x - this.panStartCanvas.x;
    const dy = px.y - this.panStartCanvas.y;
    const fSpan = this.panStartView.frame_max - this.panStartView.frame_min;
    const vSpan = this.panStartView.value_max - this.panStartView.value_min;
    const dF = -dx / this.canvas.width * fSpan;
    const dV =  dy / this.canvas.height * vSpan;
    this.editor.view = {
      frame_min: this.panStartView.frame_min + dF,
      frame_max: this.panStartView.frame_max + dF,
      value_min: this.panStartView.value_min + dV,
      value_max: this.panStartView.value_max + dV,
    };
    this.editor._render();
  }

  _endPan() {
    this.dragMode = null;
    this.canvas.style.cursor = '';
    this.editor._persist();
  }

  // ---- key drag ---------------------------------------------------

  _startKeyDrag(px) {
    this.dragMode = 'keyDrag';
    this.dragStartFrame = this._canvasXToFrame(px.x);
    this.dragStartValue = this._canvasYToValue(px.y);
    // Snapshot original positions for delta math. Using a Map keyed
    // on key references rather than indices because sorting during
    // drag (to keep render order correct) reorders the array.
    this.dragOriginal = new Map();
    for (const k of this.editor.selection) {
      this.dragOriginal.set(k, { frame: k.frame, value: k.value });
    }
    this.canvas.style.cursor = 'move';
    this._attachDragListeners();
  }

  _onKeyDragMove(px) {
    const curFrame = this._canvasXToFrame(px.x);
    const curValue = this._canvasYToValue(px.y);
    const dF = curFrame - this.dragStartFrame;
    const dV = curValue - this.dragStartValue;
    const lo = Math.min(this.editor.minValue, this.editor.maxValue);
    const hi = Math.max(this.editor.minValue, this.editor.maxValue);
    for (const [k, orig] of this.dragOriginal) {
      // Snap each key's frame to integer independently rather than
      // snapping the delta. That way two keys with non-integer
      // starting positions (shouldn't happen post-snap, but
      // defensive) end up on integers regardless.
      k.frame = Math.round(orig.frame + dF);
      k.value = Math.max(lo, Math.min(hi, orig.value + dV));
    }
    // Sort during drag so the rendered curve reflects the new order
    // immediately when a key crosses a neighbour. Refs in the
    // selection set stay valid since sort() reorders in place.
    this.editor.curve.keys.sort((a, b) => a.frame - b.frame);
    this.editor._render();
  }

  _endKeyDrag() {
    this.dragMode = null;
    this.dragOriginal = null;
    this.canvas.style.cursor = '';
    this.editor._persist();
  }

  // ---- marquee select ---------------------------------------------

  _startMarquee(px, additive) {
    this.dragMode = 'marquee';
    this.marqueeStart = px;
    this.marqueeAdditive = additive;
    this.editor.marqueeRect = { x0: px.x, y0: px.y, x1: px.x, y1: px.y };
    this.editor._render();
    this._attachDragListeners();
  }

  _onMarqueeMove(px) {
    this.editor.marqueeRect = {
      x0: this.marqueeStart.x,
      y0: this.marqueeStart.y,
      x1: px.x,
      y1: px.y,
    };
    this.editor._render();
  }

  _endMarquee() {
    const rect = this.editor.marqueeRect;
    this.editor.marqueeRect = null;
    this.dragMode = null;
    if (!rect) {
      this.editor._render();
      return;
    }
    const x0 = Math.min(rect.x0, rect.x1);
    const x1 = Math.max(rect.x0, rect.x1);
    const y0 = Math.min(rect.y0, rect.y1);
    const y1 = Math.max(rect.y0, rect.y1);

    const newSelection = this.marqueeAdditive
      ? new Set(this.editor.selection)
      : new Set();
    for (const k of this.editor.curve.keys) {
      const kx = this._frameToCanvasX(k.frame);
      const ky = this._valueToCanvasY(k.value);
      if (kx >= x0 && kx <= x1 && ky >= y0 && ky <= y1) {
        newSelection.add(k);
      }
    }
    this.editor.selection = newSelection;
    this.editor._render();
    // Selection isn't persisted (ephemeral) — no _persist call.
  }

  // ---- box zoom ---------------------------------------------------

  _startBoxZoom(px) {
    this.dragMode = 'boxZoom';
    this.boxZoomStart = px;
    this.editor.boxZoomRect = { x0: px.x, y0: px.y, x1: px.x, y1: px.y };
    this.editor._render();
    this._attachDragListeners();
  }

  _onBoxZoomMove(px) {
    this.editor.boxZoomRect = {
      x0: this.boxZoomStart.x,
      y0: this.boxZoomStart.y,
      x1: px.x,
      y1: px.y,
    };
    this.editor._render();
  }

  _endBoxZoom() {
    const rect = this.editor.boxZoomRect;
    this.editor.boxZoomRect = null;
    this.dragMode = null;
    if (!rect) {
      this.editor._render();
      return;
    }
    const x0 = Math.min(rect.x0, rect.x1);
    const x1 = Math.max(rect.x0, rect.x1);
    const y0 = Math.min(rect.y0, rect.y1);
    const y1 = Math.max(rect.y0, rect.y1);
    if (x1 - x0 < BOX_ZOOM_MIN_PX || y1 - y0 < BOX_ZOOM_MIN_PX) {
      this.editor._render();
      return;
    }
    // Canvas Y inverted relative to value Y — y0 (top of rect)
    // maps to value_max; y1 (bottom) to value_min.
    this.editor.view = {
      frame_min: this._canvasXToFrame(x0),
      frame_max: this._canvasXToFrame(x1),
      value_min: this._canvasYToValue(y1),
      value_max: this._canvasYToValue(y0),
    };
    this.editor._render();
    this.editor._persist();
  }

  // ---- wheel zoom -------------------------------------------------

  _onWheel = (e) => {
    e.preventDefault();
    // Wheel during an active drag would mutate the view under the
    // user's hand — pan would rebuild from a stale snapshot, key
    // drag's cursor↔frame mapping would jump (audit critical #2).
    if (this.dragMode) return;
    const px = this._eventToCanvasPx(e);
    const cursorFrame = this._canvasXToFrame(px.x);
    const cursorValue = this._canvasYToValue(px.y);
    // Brief mapping: shift = X only, ctrl = Y only, no modifier =
    // both axes. Disable the *other* axis under each modifier.
    const zoomY = !e.shiftKey;
    const zoomX = !e.ctrlKey;
    if (!zoomX && !zoomY) return;
    const factor = e.deltaY < 0 ? 1 / ZOOM_FACTOR : ZOOM_FACTOR;
    const v = { ...this.editor.view };
    if (zoomX) {
      const newSpan = (v.frame_max - v.frame_min) * factor;
      if (newSpan >= MIN_FRAME_SPAN) {
        v.frame_min = cursorFrame + (v.frame_min - cursorFrame) * factor;
        v.frame_max = cursorFrame + (v.frame_max - cursorFrame) * factor;
      }
    }
    if (zoomY) {
      const newSpan = (v.value_max - v.value_min) * factor;
      if (newSpan >= MIN_VALUE_SPAN) {
        v.value_min = cursorValue + (v.value_min - cursorValue) * factor;
        v.value_max = cursorValue + (v.value_max - cursorValue) * factor;
      }
    }
    this.editor.view = v;
    this.editor._render();
    this.editor._persist();
  };

  // ---- keyboard ---------------------------------------------------

  _onKeyDown = (e, ownListener) => {
    // Stale-node self-evict (gotcha #3 from the brief). ComfyUI
    // doesn't fire teardown when nodes are deleted — without this
    // the listener leaks and pumps updates into a detached node
    // forever after the node is removed from the graph.
    if (!this.editor.node || !app.graph?._nodes_by_id?.[this.editor.node.id]) {
      document.removeEventListener('keydown', ownListener);
      return;
    }

    if (!this._canvasHovered) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable) return;

    const key = e.key.toLowerCase();
    if (key === 'a') {
      this.editor._frameAll();
      e.preventDefault();
    } else if (key === 'f') {
      // Phase 4: F frames selected if any, else falls through to
      // frame all. Phase 3 was always frame-all; this completes the
      // brief's intended behavior now that selection exists.
      if (this.editor.selection.size > 0) {
        this._frameSelected();
      } else {
        this.editor._frameAll();
      }
      e.preventDefault();
    } else if (key === 'delete' || key === 'backspace') {
      // Refuse Delete during an active drag — dragOriginal Map
      // holds direct refs to keys; deleting them mid-drag mutates
      // detached objects and persists garbage on mouseup (audit
      // critical #4).
      if (this.dragMode) return;
      if (this.editor.selection.size > 0) {
        this.editor._deleteSelected();
        e.preventDefault();
      }
    }
  };

  // ---- tangent drag -----------------------------------------------

  _startTangentDrag(hit) {
    this.dragMode = 'tangentDrag';
    this.dragTangentKey = hit.key;
    this.dragTangentSide = hit.side;
    // No "original" snapshot — slope is derived from cursor
    // position each move, not a delta.
    this.canvas.style.cursor = 'crosshair';
    this._attachDragListeners();
  }

  _onTangentDragMove(px) {
    const k = this.dragTangentKey;
    const side = this.dragTangentSide;
    const cx = this._frameToCanvasX(k.frame);
    const cy = this._valueToCanvasY(k.value);
    let dx = px.x - cx;
    let dy = px.y - cy;
    // The ``in`` handle extends to the left of the key; flip the
    // direction vector so the slope math treats it as the same
    // forward-direction tangent.
    if (side === 'in') { dx = -dx; dy = -dy; }
    // Avoid divide-by-zero: a vertical drag has no frame component.
    if (Math.abs(dx) < 0.5) return;
    const fspan = this.editor.view.frame_max - this.editor.view.frame_min;
    const vspan = this.editor.view.value_max - this.editor.view.value_min;
    const dframe = dx * fspan / this.canvas.width;
    const dvalue = -dy * vspan / this.canvas.height;
    const slope = dvalue / dframe;
    if (side === 'out') k.out_slope = slope;
    else                k.in_slope  = slope;
    this.editor._render();
  }

  _endTangentDrag() {
    this.dragMode = null;
    this.dragTangentKey = null;
    this.dragTangentSide = null;
    this.canvas.style.cursor = '';
    this.editor._persist();
  }

  // ---- right-click tangent-type context menu ----------------------

  _showContextMenu(clientX, clientY, key) {
    this._hideContextMenu();
    const menu = document.createElement('div');
    menu.className = 'timelineanim-context-menu';

    const header = document.createElement('div');
    header.className = 'menu-section';
    header.textContent = 'Tangent type';
    menu.appendChild(header);

    for (const type of TANGENT_TYPES_LIST) {
      const item = document.createElement('a');
      item.href = '#';
      item.textContent = type;
      item.addEventListener('click', (e) => {
        e.preventDefault();
        // Maya behavior: setting tangent type from the menu sets
        // both in and out simultaneously. Per-side menus would be
        // a Phase 7+ refinement.
        for (const k of this.editor.selection.size > 0
                          ? this.editor.selection : [key]) {
          k.in_type = type;
          k.out_type = type;
          // Drop stored slopes when leaving spline/fixed, so a
          // future re-toggle to spline starts from the auto-derived
          // slope rather than a stale stored value.
          if (type !== 'spline' && type !== 'fixed') {
            delete k.in_slope;
            delete k.out_slope;
          }
        }
        this._hideContextMenu();
        this.editor._render();
        this.editor._persist();
      });
      menu.appendChild(item);
    }

    menu.style.left = `${clientX}px`;
    menu.style.top = `${clientY}px`;
    document.body.appendChild(menu);
    this._contextMenu = menu;

    // Schedule the outside-click dismiss listener for the next
    // tick (so the mousedown that opened the menu doesn't
    // immediately close it). Track BOTH the timeout id and the
    // installed listener so _hideContextMenu can cancel either —
    // without this, rapid open/close cycles leave orphan listeners
    // until the next outside click runs them all (audit critical
    // #6).
    this._dismissTimeout = setTimeout(() => {
      this._dismissTimeout = null;
      if (!this._contextMenu) return;
      this._dismissListener = (e) => {
        if (this._contextMenu && !this._contextMenu.contains(e.target)) {
          this._hideContextMenu();
        }
      };
      document.addEventListener('mousedown', this._dismissListener, true);
    }, 0);
  }

  _hideContextMenu() {
    if (this._contextMenu) {
      this._contextMenu.remove();
      this._contextMenu = null;
    }
    if (this._dismissTimeout) {
      clearTimeout(this._dismissTimeout);
      this._dismissTimeout = null;
    }
    if (this._dismissListener) {
      document.removeEventListener('mousedown', this._dismissListener, true);
      this._dismissListener = null;
    }
  }

  _frameSelected() {
    const sel = [...this.editor.selection];
    if (sel.length === 0) {
      this.editor._frameAll();
      return;
    }
    const frames = sel.map((k) => k.frame);
    const values = sel.map((k) => k.value);
    let fmin = Math.min(...frames);
    let fmax = Math.max(...frames);
    let vmin = Math.min(...values);
    let vmax = Math.max(...values);
    // Single key — give it a sensible breathing-room window.
    if (fmax === fmin) { fmin -= 5; fmax += 5; }
    if (vmax === vmin) {
      const pad = Math.max(0.1, Math.abs(vmin) * 0.1);
      vmin -= pad; vmax += pad;
    }
    const fpad = Math.max(1, (fmax - fmin) * 0.1);
    const vpad = (vmax - vmin) * 0.15;
    this.editor.view = {
      frame_min: fmin - fpad,
      frame_max: fmax + fpad,
      value_min: vmin - vpad,
      value_max: vmax + vpad,
    };
    this.editor._render();
    this.editor._persist();
  }
}
