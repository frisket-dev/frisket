import pytest

from frisket.engine.store.text_passage_match import (
    elided_passage_ranges,
    passage_occurs,
    passage_ranges,
    located_ranges,
)


def _cited(source, ranges):
    return [source[start:end] for start, end in ranges]


def test_located_ranges_returns_literal_and_whitespace_equivalent_repeats():
    source = "Ada launched\t a rocket. Ada launched\r\n a rocket."
    quote = "Ada launched a rocket."

    ranges = passage_ranges(source, quote)

    assert _cited(source, ranges) == [
        "Ada launched\t a rocket.",
        "Ada launched\r\n a rocket.",
    ]


def test_located_ranges_preserves_original_unicode_codepoint_offsets():
    source = "🚀 Préface — Ada Ada"

    assert passage_ranges(source, "Ada") == [(12, 15), (16, 19)]


def test_exact_match_wins_over_normalized_match():
    source = "The Mayor said. the mayor said."

    # The exact occurrence alone is cited, not the case-insensitive pair.
    assert _cited(source, passage_ranges(source, "the mayor said.")) == [
        "the mayor said."
    ]


@pytest.mark.parametrize(
    ("source", "quote", "original"),
    [
        ("Council: The mayor resigned.", "the MAYOR resigned", "The mayor resigned"),
        ("🚀 The mayor’s office said", "the mayor's office", "The mayor’s office"),
        ("He said “no comment” today", 'said "no comment"', "said “no comment”"),
        ("Tuesday -- effective now", "Tuesday — effective", "Tuesday -- effective"),
        ("Tuesday — effective now", "Tuesday -- effective", "Tuesday — effective"),
        ("pages 4–9 of the report", "pages 4-9", "pages 4–9"),
        ("He paused… then spoke", "paused... then", "paused… then"),
        ("He paused... then spoke", "paused… then", "paused... then"),
        ("The  Mayor’s\n office", "the mayor's office", "The  Mayor’s\n office"),
    ],
)
def test_normalized_match_maps_offsets_to_original_text(source, quote, original):
    ranges = passage_ranges(source, quote)

    assert len(ranges) == 1
    start, end = ranges[0]
    assert source[start:end] == original


def test_ambiguous_normalized_match_is_not_located():
    assert passage_ranges("Ada’s rocket. ADA's rocket.", "ada's rocket") == []


def test_no_match_returns_nothing():
    assert passage_ranges("Ada-Lovelace ADA", "Ada Lovelace") == []
    assert passage_ranges("Ada launched a rocket.", "Grace") == []
    assert located_ranges("Ada launched a rocket.", "Grace ... rocket") == []


def test_elided_quote_cites_only_the_quoted_fragments():
    source = "The mayor resigned on Tuesday after the vote, effective immediately."

    ranges = located_ranges(source, "The mayor resigned … effective immediately")

    assert _cited(source, ranges) == ["The mayor resigned", "effective immediately"]
    # The omitted passage is never inside any cited range.
    omitted = source.index("on Tuesday after the vote")
    assert all(not start <= omitted < end for start, end in ranges)


def test_elided_quote_fragments_use_normalized_matching():
    source = "The Mayor’s office said no. Later, it reversed course."

    assert _cited(
        source, located_ranges(source, "the mayor's office ... reversed")
    ) == [
        "The Mayor’s office",
        "reversed",
    ]


@pytest.mark.parametrize(
    "quote",
    [
        "the vote ... resigned",  # fragments out of order
        "e ... immediately",  # "e" occurs more than once
        "resigned ... nowhere in the text",
    ],
)
def test_elided_quote_is_unresolved_unless_every_fragment_is_unambiguous(quote):
    source = "The mayor resigned on Tuesday after the vote, effective immediately."

    assert elided_passage_ranges(source, quote) == []


def test_whole_quote_with_literal_ellipsis_is_cited_as_one_passage():
    source = "Wait... what happened?"

    assert _cited(source, located_ranges(source, "Wait… what")) == ["Wait... what"]


@pytest.mark.parametrize(
    ("source", "passage"),
    [("Straße", "STRAS"), ("Straße", "trasse x"), ("x…y", "..Y"), ("x…y", "X.")],
)
def test_relaxed_match_never_splits_one_original_character(source, passage):
    assert passage_ranges(source, passage) == []


def test_relaxed_match_keeps_a_whole_expansion():
    source = "Die Straße ist lang."
    ((start, end),) = passage_ranges(source, "STRASSE")
    assert source[start:end] == "Straße"


def test_passage_occurs_counts_inputs_with_several_relaxed_matches():
    assert passage_occurs("APPROVED or APPROVED", "approved")
    assert passage_ranges("APPROVED or APPROVED", "approved") == []
    assert not passage_occurs("rejected", "approved")


def test_passage_occurs_needs_elided_fragments_in_order():
    passage = "opened Monday ... closed Friday"
    assert passage_occurs("opened Monday and closed Friday", passage)
    assert not passage_occurs("closed Friday and opened Monday", passage)
    assert passage_occurs("Closed Friday, opened Monday, closed Friday", passage)
