"""Source-text quote matching that returns ranges in the original text.

Matching runs in two tiers. The first tier is exact, except that whitespace
runs compare equal. Only when that finds nothing does a second tier ignore
case and typographic punctuation (curly versus straight quotes, dash
variants, the ellipsis character versus ``...``); that tier accepts a single
unambiguous match only.
"""

from __future__ import annotations

import re

_APOSTROPHES = frozenset("'\u2018\u2019\u201a\u201b\u2032")
_QUOTATION_MARKS = frozenset('"\u201c\u201d\u201e\u201f\u2033')
_DASHES = frozenset("-\u2010\u2011\u2012\u2013\u2014\u2015\u2212")
_ELLIPSIS = re.compile(r"\.\.\.|\u2026")


def _normalized_with_ranges(
    text: str, *, fold: bool = False
) -> tuple[str, list[tuple[int, int]]]:
    """Return comparison text plus, per comparison character, its source range."""

    normalized: list[str] = []
    ranges: list[tuple[int, int]] = []
    index = 0
    while index < len(text):
        char = text[index]
        if char.isspace() or (fold and char in _DASHES):
            # A run of whitespace (or, when folding, of dashes such as "--")
            # compares as one character covering the whole original run.
            run = str.isspace if char.isspace() else _DASHES.__contains__
            end = index + 1
            while end < len(text) and run(text[end]):
                end += 1
            normalized.append(" " if char.isspace() else "-")
            ranges.append((index, end))
            index = end
            continue
        if not fold:
            replacement = char
        elif char in _APOSTROPHES:
            replacement = "'"
        elif char in _QUOTATION_MARKS:
            replacement = '"'
        elif char == "\u2026":
            replacement = "..."
        else:
            replacement = char.casefold()
        for folded in replacement:
            normalized.append(folded)
            ranges.append((index, index + 1))
        index += 1
    return "".join(normalized), ranges


def _find_ranges(source: str, passage: str, *, fold: bool) -> list[tuple[int, int]]:
    normalized_source, source_ranges = _normalized_with_ranges(source, fold=fold)
    normalized_passage, _ = _normalized_with_ranges(passage, fold=fold)
    if not normalized_passage.strip():
        return []
    matches: list[tuple[int, int]] = []
    start = 0
    while True:
        found = normalized_source.find(normalized_passage, start)
        if found < 0:
            return matches
        last = found + len(normalized_passage) - 1
        start = found + 1
        # A source character can fold to several comparison characters
        # ("ß" to "ss", "…" to "..."); a match must cover each one whole.
        if found > 0 and source_ranges[found - 1] == source_ranges[found]:
            continue
        if (
            last + 1 < len(source_ranges)
            and source_ranges[last + 1] == source_ranges[last]
        ):
            continue
        matches.append((source_ranges[found][0], source_ranges[last][1]))


def passage_ranges(source: str, passage: str) -> list[tuple[int, int]]:
    """Return half-open ``source`` ranges for the quoted ``passage``.

    Offsets index Python Unicode codepoints in the original ``source``, so a
    range always covers the original characters. Exact matches (whitespace
    runs compare as one space) are returned first, every occurrence. If there
    is none, the quote is compared ignoring case and typographic punctuation;
    that comparison returns its match only when it is unique.
    """

    if not source or not passage:
        return []
    exact = _find_ranges(source, passage, fold=False)
    if exact:
        return exact
    folded = _find_ranges(source, passage, fold=True)
    return folded if len(folded) == 1 else []


def passage_occurs(source: str, passage: str) -> bool:
    """Whether ``source`` contains the passage at least once, in any tier.

    Unlike :func:`located_ranges`, several relaxed matches still count as
    present, so callers can tell "not in this input" from "ambiguous here".
    An elided quote counts when every fragment occurs.
    """

    if not source or not passage:
        return False
    if _find_ranges(source, passage, fold=False) or _find_ranges(
        source, passage, fold=True
    ):
        return True
    if not _ELLIPSIS.search(passage):
        return False
    fragments = [part.strip() for part in _ELLIPSIS.split(passage) if part.strip()]
    if not fragments:
        return False
    # Some ordered, non-overlapping placement of the fragments must exist;
    # taking each fragment's earliest occurrence after the previous one decides it.
    position = 0
    for fragment in fragments:
        found = sorted(
            set(_find_ranges(source, fragment, fold=False))
            | set(_find_ranges(source, fragment, fold=True))
        )
        following = [start_end for start_end in found if start_end[0] >= position]
        if not following:
            return False
        position = following[0][1]
    return True


def elided_passage_ranges(source: str, passage: str) -> list[tuple[int, int]]:
    """Return one range per fragment of a quote shortened with an ellipsis.

    ``"A ... B"`` yields the range of ``A`` and the range of ``B``; the omitted
    text between them is never covered. Each fragment must occur exactly once
    in ``source`` and the fragments must appear in quoted order; otherwise the
    result is ``[]``.
    """

    if not source or not passage or not _ELLIPSIS.search(passage):
        return []
    fragments = [part.strip() for part in _ELLIPSIS.split(passage)]
    fragments = [part for part in fragments if part]
    if not fragments:
        return []
    ranges: list[tuple[int, int]] = []
    for fragment in fragments:
        found = passage_ranges(source, fragment)
        if len(found) != 1:
            return []
        if ranges and found[0][0] < ranges[-1][1]:
            return []
        ranges.append(found[0])
    return ranges


def located_ranges(source: str, passage: str) -> list[tuple[int, int]]:
    """Ranges for a whole passage, else for the fragments of an elided quote.

    Several ranges are either repeated occurrences of the whole quote or the
    ordered fragments of an elided quote; each becomes its own cited span.
    """

    return passage_ranges(source, passage) or elided_passage_ranges(source, passage)
