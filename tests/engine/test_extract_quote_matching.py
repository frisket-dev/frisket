"""Model quotes that differ typographically from the input still become citations."""

from __future__ import annotations

import json

import pytest

from frisket.engine.runner.review import review_bundles
from frisket.engine.store.citations import list_cell_citations, resolve_citation_viewer
from frisket.engine.store.receipts import ReceiptStore
from test_typed_extract_publication import run_extract

TEXT = (
    "Council minutes. The mayor's office said: \"We won't comment.\" "
    "The mayor resigned on Tuesday -- effective immediately."
)


@pytest.fixture
def source(make_project):
    project = make_project("extract-quotes")
    sheet = project.add_sheet("Documents")
    column = project.add_column(sheet, "body", type="text")
    row = project.add_rows(sheet, [{"body": TEXT}], {"body": column})[0]
    yield project, sheet, column, row


def _extract(source, evidence, **kwargs):
    project, sheet, _, row = source
    result, _ = run_extract(
        source,
        [{"name": "event", "type": "text"}],
        {"event": {"value": "resignation", "evidence": evidence}},
        grounding=True,
        **kwargs,
    )
    assert result.status == "completed", result.errors
    output = next(c for c in project.columns(sheet) if c["name"] == "published_event")
    links = list_cell_citations(
        project, sheet_id=sheet, row_id=row, column_id=output["id"]
    )["links"]
    return result, [link for link in links if link["status"] == "active"]


def _cited_text(project, link):
    """The original characters each saved span highlights in the Review viewer."""
    viewer = resolve_citation_viewer(project, link["stable_id"])
    (artifact,) = viewer["artifacts"]
    context = artifact["text_context"]
    assert context["offset_unit"] == "utf16_code_unit"
    # TEXT is ASCII, so UTF-16 offsets equal codepoint offsets.
    return [context["text"][item["start"] : item["end"]] for item in context["ranges"]]


def _unsupported(project, result):
    receipt = ReceiptStore(project).parsed_by_id(result.receipt_id)
    return [
        value
        for record in receipt.records
        if record.ref.get("kind") == "map_extract_grounding_links"
        for value in record.ref["unsupported_values"]
    ]


def _review_bundle(project):
    (bundle,) = review_bundles(project, include_reviewed=True)
    return bundle


def test_curly_apostrophe_quote_cites_the_original_passage(source):
    project = source[0]
    result, links = _extract(
        source, [{"source": "body", "quote": "The mayor’s office said"}]
    )

    assert len(links) == 1
    assert _cited_text(project, links[0]) == ["The mayor's office said"]
    assert _unsupported(project, result) == []
    assert _review_bundle(project)["fields"]


def test_dash_and_case_variants_cite_the_original_passage(source):
    project = source[0]
    _, links = _extract(
        source, [{"source": "body", "quote": "tuesday — Effective immediately"}]
    )

    assert len(links) == 1
    assert _cited_text(project, links[0]) == ["Tuesday -- effective immediately"]


def test_elided_quote_cites_each_fragment_and_never_the_omitted_text(source):
    project = source[0]
    _, links = _extract(
        source,
        [{"source": "body", "quote": "The mayor resigned … effective immediately"}],
    )

    assert len(links) == 1
    assert _cited_text(project, links[0]) == [
        "The mayor resigned",
        "effective immediately",
    ]


def test_unknown_source_label_recovers_when_the_quote_is_in_one_input(source):
    project = source[0]
    result, links = _extract(
        source,
        [{"source": "Council minutes", "quote": "The mayor resigned on Tuesday"}],
    )

    assert len(links) == 1
    assert _cited_text(project, links[0]) == ["The mayor resigned on Tuesday"]
    assert _unsupported(project, result) == []


def test_unknown_source_label_stays_unresolved_when_two_inputs_hold_the_quote(
    source,
):
    project, sheet, _, row = source
    notes = project.add_column(sheet, "notes", type="text")
    project.apply_edits(
        [{"row_id": row, "column_id": notes, "value": "Recap: the mayor resigned."}]
    )
    result, links = _extract(
        source,
        [{"source": "Council minutes", "quote": "The mayor resigned"}],
        source_name=["body", "notes"],
    )

    assert links == []
    assert [value["reason"] for value in _unsupported(project, result)] == [
        "evidence_source_unresolved"
    ]


def test_unknown_source_label_stays_unresolved_when_another_input_holds_it_twice(
    source,
):
    project, sheet, _, row = source
    notes = project.add_column(sheet, "notes", type="text")
    project.apply_edits(
        [
            {
                "row_id": row,
                "column_id": notes,
                "value": "THE MAYOR RESIGNED ON TUESDAY. The Mayor Resigned On Tuesday.",
            }
        ]
    )
    # Matches "body" once and "notes" twice, both ignoring case: either input
    # could support it, so neither is chosen.
    result, links = _extract(
        source,
        [{"source": "Council minutes", "quote": "the mayor resigned on tuesday"}],
        source_name=["body", "notes"],
    )

    assert links == []
    assert [value["reason"] for value in _unsupported(project, result)] == [
        "evidence_source_unresolved"
    ]


def test_unknown_label_elided_quote_picks_the_input_holding_it_in_order(source):
    project, sheet, column, row = source
    notes = project.add_column(sheet, "notes", type="text")
    project.apply_edits(
        [
            {
                "row_id": row,
                "column_id": column,
                "value": "Opened Monday and closed Friday.",
            },
            {
                "row_id": row,
                "column_id": notes,
                "value": "Closed Friday and opened Monday.",
            },
        ]
    )
    result, links = _extract(
        source,
        [{"source": "Council minutes", "quote": "Opened Monday ... closed Friday"}],
        source_name=["body", "notes"],
    )

    (link,) = links
    assert _cited_text(project, link) == ["Opened Monday", "closed Friday"]
    assert _unsupported(project, result) == []


def test_unknown_source_label_needs_the_quote_even_with_one_input(source):
    project = source[0]
    result, links = _extract(
        source, [{"source": "Council minutes", "quote": "The governor resigned"}]
    )

    assert links == []
    assert [value["reason"] for value in _unsupported(project, result)] == [
        "evidence_source_unresolved"
    ]


def test_quote_missing_from_the_input_records_a_rejected_quote(source):
    project = source[0]
    result, links = _extract(
        source, [{"source": "body", "quote": "The governor resigned"}]
    )

    assert links == []
    (unsupported,) = _unsupported(project, result)
    assert unsupported["reason"] == "evidence_span_unsupported"
    assert unsupported["quote_supplied"] is True
    assert _review_bundle(project)["fields"]


def test_claim_without_a_quote_is_not_recorded_as_a_rejected_quote(source):
    project = source[0]
    result, links = _extract(source, [{"source": "body"}])

    assert links == []
    assert [value["quote_supplied"] for value in _unsupported(project, result)] == [
        False
    ]


def _unlocated_flags(project):
    return [field["citation_unlocated"] for field in _review_bundle(project)["fields"]]


def test_review_flags_a_result_whose_model_quote_was_not_located(source):
    project = source[0]
    _extract(source, [{"source": "body", "quote": "The governor resigned"}])

    assert _unlocated_flags(project) == [True]


@pytest.mark.parametrize(
    "evidence",
    [
        [{"source": "body"}],
        [{"source": "body", "quote": "The mayor’s office said"}],
        [
            {"source": "body", "quote": "The governor resigned"},
            {"source": "body", "quote": "The mayor resigned"},
        ],
    ],
    ids=["no-quote", "linked", "linked-beside-unlocated"],
)
def test_review_does_not_flag_results_without_an_unlocated_quote(source, evidence):
    project = source[0]
    _extract(source, evidence)

    assert _unlocated_flags(project) == [False]


def test_review_treats_receipts_without_quote_supplied_as_unknown(source):
    project = source[0]
    result, _ = _extract(source, [{"source": "body", "quote": "The governor resigned"}])
    body = json.loads(
        project.db.execute(
            "SELECT body FROM receipts WHERE id=?", (result.receipt_id,)
        ).fetchone()[0]
    )
    stripped = 0
    for record in body["records"]:
        for value in record["ref"].get("unsupported_values", ()):
            stripped += value.pop("quote_supplied", None) is not None
    assert stripped == 1
    with project.db:
        project.db.execute(
            "UPDATE receipts SET body=? WHERE id=?",
            (json.dumps(body), result.receipt_id),
        )

    assert _unlocated_flags(project) == [False]
