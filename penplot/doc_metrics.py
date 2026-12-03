# -*- coding: utf-8 -*-
"""Shared deterministic PRNG, block seed hashing, and glyph layout metrics.

Designed for 1:1 bit-exact parity with TypeScript (`webui/src/features/studio/doc/shared-metrics.ts`)
so live browser WYSIWYG editing and backend G-code plotting produce identical
line wraps, glyph positions, and handwriting jitter.
"""
from __future__ import annotations

from typing import Callable, Optional, Sequence, TypeVar

from .font_resolver import (
    SCRIPT_SCALE,
    SUBSCRIPT_DIGITS,
    SUBSCRIPT_OFFSET,
    char_category,
    symbol_base,
)
from .layout import _NO_LINE_START as NO_LINE_START
from .text_spacing import SPACE_WIDTH_EM

__all__ = [
    'FNV1A_OFFSET',
    'FNV1A_PRIME',
    'HEADING_SCALE_STEP',
    'NO_LINE_START',
    'SCRIPT_SCALE',
    'SPACE_WIDTH_EM',
    'SUBSCRIPT_DIGITS',
    'SUBSCRIPT_OFFSET',
    'Mulberry32Rng',
    'char_category',
    'compute_glyph_advance',
    'hash_block_seed',
    'heading_level_factor',
    'imul32',
    'mulberry32',
    'symbol_base',
]

FNV1A_OFFSET = 2166136261
FNV1A_PRIME = 16777619
HEADING_SCALE_STEP = 0.12

_T = TypeVar('_T')

_HEADING_LEVELS: dict[str, int] = {
    'h1': 1,
    'h2': 2,
    'h3': 3,
    'h4': 4,
    'h5': 5,
    'h6': 6,
}


def imul32(a: int, b: int) -> int:
    """32-bit wrapping multiplication matching JS Math.imul (returned as uint32)."""
    return ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF


def hash_block_seed(doc_seed: int, block_id: str) -> int:
    """FNV-1a 32-bit UTF-8 hash over f'{doc_seed}:{block_id}' -> unsigned uint32."""
    h = FNV1A_OFFSET
    payload = f'{int(doc_seed)}:{block_id}'.encode('utf-8')
    for byte in payload:
        h ^= byte
        h = (h * FNV1A_PRIME) & 0xFFFFFFFF
    return h


def mulberry32(seed: int) -> Callable[[], float]:
    """Deterministic Mulberry32 PRNG producing floats in [0, 1), bit-exact with TS."""
    state = seed & 0xFFFFFFFF

    def _next() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & 0xFFFFFFFF
        t = imul32(state ^ (state >> 15), (1 | state) & 0xFFFFFFFF)
        t = ((t + imul32(t ^ (t >> 7), (61 | t) & 0xFFFFFFFF)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    return _next


class Mulberry32Rng:
    """`random.Random`-compatible adapter around Mulberry32 for FontResolver & layout."""

    __slots__ = ('_state',)

    def __init__(self, seed: int) -> None:
        self._state: int = int(seed) & 0xFFFFFFFF

    def random(self) -> float:
        a = (self._state + 0x6D2B79F5) & 0xFFFFFFFF
        self._state = a
        t = imul32(a ^ (a >> 15), (1 | a) & 0xFFFFFFFF)
        t = ((t + imul32(t ^ (t >> 7), (61 | t) & 0xFFFFFFFF)) & 0xFFFFFFFF) ^ t
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0

    def uniform(self, a: float, b: float) -> float:
        return a + (b - a) * self.random()

    def choices(self, population: Sequence[_T], weights: Optional[Sequence[float]] = None, k: int = 1) -> list[_T]:
        if not population:
            raise IndexError('Cannot choose from an empty sequence')
        if weights is None:
            out: list[_T] = []
            n = len(population)
            for _ in range(k):
                idx = min(n - 1, int(self.random() * n))
                out.append(population[idx])
            return out
        total = float(sum(weights))
        if total <= 0.0:
            return [population[0]] * k
        out = []
        for _ in range(k):
            r = self.random() * total
            acc = 0.0
            picked = population[-1]
            for item, w in zip(population, weights):
                acc += float(w)
                if r < acc:
                    picked = item
                    break
            out.append(picked)
        return out

    def getstate(self) -> int:
        return self._state

    def setstate(self, state: int) -> None:
        self._state = int(state) & 0xFFFFFFFF


def heading_level_factor(style: str, heading_scale: float = 1.35) -> float:
    """Return glyph scale multiplier for paragraph style ('normal' | 'h1'..'h6')."""
    level = _HEADING_LEVELS.get(style)
    if level is None:
        return 1.0
    return max(1.0, float(heading_scale) - (level - 1) * HEADING_SCALE_STEP)


def compute_glyph_advance(
    ch: str,
    min_x: float,
    max_x: float,
    raw_advance: Optional[float],
    font_size: float,
    line_h_mm: float,
    eff_size: float,
    *,
    is_special: bool = False,
    width_add: float = 0.0,
    apply_jitter: bool = True,
    synthetic_subscript: bool = False,
    italic_max_x: Optional[float] = None,
) -> tuple[float, float]:
    """Compute `(shift_mm, advance_mm)` for a transformed glyph bbox `(min_x, max_x)`.

    Matches `RichTextDocument._glyph_paths` (`penplot/rich_layout.py:184-200`) exactly:
    - `min_x`, `max_x` are in mm after scaling/rotation (before x-shift).
    - `raw_advance` is the glyph's font-unit advance (or None/0 if absent).
    - `italic_max_x` is the post-shear max X (in mm) when italic is active.
    """
    shift = -min_x if min_x < 0.0 else 0.0
    adv = (max_x - min_x) + max(0.0, min_x)
    if raw_advance:
        adv = float(raw_advance) * (line_h_mm / font_size) * eff_size
    if is_special and apply_jitter:
        shift += width_add
        adv += shift
    if synthetic_subscript or (ch.isascii() and ch.isalnum()):
        bound_right = italic_max_x if italic_max_x is not None else (max_x + shift)
        adv = max(adv, bound_right)
    return shift, adv
