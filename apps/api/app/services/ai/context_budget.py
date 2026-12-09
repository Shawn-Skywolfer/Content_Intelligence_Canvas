from __future__ import annotations

import json
import re
from typing import Any

DEFAULT_CONTEXT_WINDOW = 262144
MIN_CONTEXT_WINDOW = 8192
MAX_CONTEXT_WINDOW = 2097152
MIN_OUTPUT_TOKENS = 256
ASCII_SEGMENT = re.compile(r"[A-Za-z0-9_ \t]+|[\x00-\x7f]")
PARAGRAPH_BREAK = re.compile(r"\n\s*\n")


def context_window(provider: dict[str, Any] | None) -> int:
    provider = provider or {}
    value = provider.get("context_window") or (provider.get("extra") or {}).get("context_window")
    if type(value) is int and MIN_CONTEXT_WINDOW <= value <= MAX_CONTEXT_WINDOW:
        return value
    return DEFAULT_CONTEXT_WINDOW


def estimate_tokens(text: str) -> int:
    # Budget one token per common multibyte character, two for four-byte symbols,
    # one per three ASCII word/space characters, and one per punctuation mark.
    ascii_chars = 0
    ascii_tokens = 0
    for match in ASCII_SEGMENT.finditer(text):
        length = len(match.group())
        ascii_chars += length
        ascii_tokens += (length + 2) // 3
    astral = len(re.findall(r"[\U00010000-\U0010ffff]", text))
    return ascii_tokens + len(text) - ascii_chars + astral


def json_tokens(value: Any) -> int:
    return estimate_tokens(json.dumps(value, ensure_ascii=False))


def safety_margin(window: int) -> int:
    return max(256, window // 50)


def partition_prefix(text: str, max_tokens: int, *, max_chars: int | None = None) -> tuple[str, str]:
    """Split at a paragraph/line boundary near the budget, including on unbroken text."""
    high = min(len(text), max_chars if max_chars is not None else len(text))
    low = 0
    while low < high:
        mid = (low + high + 1) // 2
        if estimate_tokens(text[:mid]) <= max_tokens:
            low = mid
        else:
            high = mid - 1
    if low == len(text) or not low:
        return text[:low], text[low:]
    cutoff = low
    for match in PARAGRAPH_BREAK.finditer(text, low * 3 // 4, low):
        cutoff = match.end()
    if cutoff == low:
        line_break = text.rfind("\n", low * 3 // 4, low)
        if line_break >= 0:
            cutoff = line_break + 1
    return text[:cutoff], text[cutoff:]


def active_context_window(ai: Any) -> int:
    # Test doubles and local workflows can use the same default without a provider.
    resolve = getattr(ai, "context_window", None)
    value = resolve() if callable(resolve) else None
    return value if type(value) is int else DEFAULT_CONTEXT_WINDOW
