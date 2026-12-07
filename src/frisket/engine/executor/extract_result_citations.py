"""Ground typed extraction outcomes inside the existing result-publication savepoint."""

from __future__ import annotations

import json
from collections import defaultdict
from copy import deepcopy
from typing import Any

from frisket.actions.grounding_types import EvidenceClaim
from frisket.contracts.action import ActionError
from frisket.engine.executor.extract_citations import (
    _CONFIDENT_ALIGNMENTS,
    _first_grounding_method,
    _is_missing_value,
    _prepared_ref_id,
    _resolve_citation_entry_spans,
    _source_artifact,
    _span_is_usable,
    _text_hash,
)
from frisket.engine.store.citations import record_citation
from frisket.engine.store.generated_column_claims import GeneratedColumnClaimStore
from frisket.engine.store.receipts import ReceiptStore
from frisket.engine.store.runs import RunResultStore
from frisket.engine.store.writer_fence import WriterFence


def _captured_transcript(project, sources, *, sheet_id, row_id):
    """Use only temporal spans belonging to a captured source result, never latest."""
    from frisket.engine.store.grounding_contract import AnchorStream, SegmentStream
    from frisket.engine.store.transcript_segment_stream import (
        ResolvedSegmentStream,
        _segments_for_artifact,
    )

    for source in sources.values():
        ref = source.get("value_ref") or {}
        if ref.get("kind") == "copied_result":
            from frisket.engine.executor.temporal_transcripts import (
                resolve_timestamped_transcript,
            )
            from frisket.engine.store.cell_reference import citation_subject_ref

            anchor = source.get("transcript_anchor")
            if anchor is None:
                copied = resolve_timestamped_transcript(
                    project,
                    sheet_id=sheet_id,
                    row_id=row_id,
                    column_id=ref["column_id"],
                )
                # The existing resolver checks copied ownership and retained
                # coordinates. Only evidence for the captured value can enrich
                # this request; freeze those immutable refs before dispatch.
                if copied is None or citation_subject_ref(
                    copied.transcript_value_ref
                ) != citation_subject_ref(ref):
                    continue
                anchor = {
                    "subject_ref": citation_subject_ref(ref),
                    "artifact_id": copied.artifact_id,
                    "span_ids": [span["id"] for span in copied.spans],
                }
                source["transcript_anchor"] = anchor
            if anchor["subject_ref"] != citation_subject_ref(ref):
                continue
            artifact_id, span_ids = anchor["artifact_id"], anchor["span_ids"]
        elif ref.get("kind") == "run_result" and ref.get("run_id") is not None:
            spans = project.db.execute(
                "SELECT s.id, s.artifact_id FROM citations l "
                "JOIN citation_spans ls ON ls.citation_id=l.id "
                "JOIN source_spans s ON s.id=ls.span_id "
                # A transcription's segment-list output shares the text output's
                # evidence. Resolve through the captured producing run, not through
                # the selected sibling column (and never through the latest row).
                "WHERE l.run_id=? AND l.row_id=? AND l.sheet_id=? "
                "AND l.link_role='media_transcribe_temporal' AND s.span_kind='temporal' "
                "ORDER BY l.id DESC,ls.rank",
                (ref["run_id"], row_id, sheet_id),
            ).fetchall()
            if not spans:
                continue
            artifact_id = spans[0]["artifact_id"]
            span_ids = [
                span["id"] for span in spans if span["artifact_id"] == artifact_id
            ]
        else:
            continue
        units, tokens, indices = _segments_for_artifact(
            project,
            artifact_id,
            span_ids=span_ids,
        )
        if units:
            return ResolvedSegmentStream(
                anchors=AnchorStream(units=units),
                segments=SegmentStream(tokens=tokens),
                artifact_id=artifact_id,
                span_ids_by_segment_index=indices,
            )
    return None


def extract_prompt_values(project, values, spec, *, prompt_source_columns):
    """Add numbered transcript anchors from the selected, captured input version."""
    from frisket.engine.runner.grounding import looks_like_segment_list

    # All admitted sources remain captured for evidence publication, but only
    # selected prompt sources may contribute model-visible transcript anchors.
    sources = {
        name: source
        for name, source in (getattr(values, "source_cells", None) or {}).items()
        if name in prompt_source_columns
    }
    row_id = next(
        (
            source["value_ref"]["row_id"]
            for source in sources.values()
            if isinstance(source.get("value_ref"), dict)
            and source["value_ref"].get("kind") in {"run_result", "copied_result"}
            and source["value_ref"].get("row_id") is not None
        ),
        None,
    )
    if row_id is None:
        return values
    transcript = _captured_transcript(
        project, sources, sheet_id=spec["sheet_id"], row_id=row_id
    )
    if any(looks_like_segment_list(value) for value in values.values()):
        return values
    if transcript is None:
        return values
    segments = []
    for unit in transcript.anchors.units:
        span = unit.spans[0]
        segments.append(
            {
                "segment_index": unit.unit_id,
                "text": unit.text,
                "start": span.start_ms / 1000 if span.start_ms is not None else None,
                "end": span.end_ms / 1000 if span.end_ms is not None else None,
                **({"speaker": unit.speaker} if unit.speaker else {}),
            }
        )
    key = "transcript_segments"
    while key in values:
        key = f"_{key}"
    return {**values, key: segments}


def _resolve_claim_source(
    sources: dict[str, dict[str, Any]], entry: dict[str, Any]
) -> str | None:
    """Resolve a model label only within the inputs visible for this request.

    A missing or unknown label is recovered from the quote only when the quote
    occurs in exactly one input (aliases of one input count once). An input
    where the quote occurs more than once still counts, so the choice is left
    unresolved rather than given to another input.
    """

    from frisket.engine.store.text_passage_match import passage_occurs
    from frisket.engine.store.value_codec import repair_unicode_text

    eligible = {
        name: source for name, source in sources.items() if source.get("model_visible")
    }
    requested = entry.get("source")
    if requested is not None:
        label = str(requested).strip()
        if label in eligible:
            return label
    else:
        canonical = {
            str(source.get("alias_of") or name) for name, source in eligible.items()
        }
        if len(canonical) == 1:
            label = next(iter(canonical))
            return label if label in eligible else next(iter(eligible))
    requested_passage = entry.get("quote")
    if not isinstance(requested_passage, str) or not requested_passage.strip():
        return None
    passage = repair_unicode_text(requested_passage.strip())
    matched = [
        name
        for name, source in eligible.items()
        if isinstance(source.get("captured_text"), str)
        and passage_occurs(repair_unicode_text(source["captured_text"]), passage)
    ]
    matched_canonical = {
        str(eligible[name].get("alias_of") or name) for name in matched
    }
    if len(matched_canonical) != 1:
        return None
    label = next(iter(matched_canonical))
    return label if label in eligible else matched[0]


def _grounding_artifact_source(
    sources: dict[str, dict[str, Any]],
    source_label: str,
    entry: dict[str, Any],
    auxiliary_names: tuple[str, ...],
) -> str | None:
    """Keep established PDF/OCR grounding without making the file model-visible."""

    source = sources[source_label]
    if _prepared_ref_id(source) is not None:
        return source_label
    is_ocr_source = source.get("producer_action_kind") == "media.ocr"
    has_document_locator = any(
        entry.get(key) is not None for key in ("bbox", "page", "page_start", "page_end")
    )
    if not is_ocr_source and not has_document_locator:
        return source_label
    source_value = source.get("value")
    if isinstance(source_value, dict) and source_value.get("blob"):
        return source_label
    candidates = []
    for name in auxiliary_names:
        candidate = sources.get(name) or {}
        value = candidate.get("value")
        if (
            not candidate.get("model_visible")
            and isinstance(value, dict)
            and value.get("blob")
        ):
            candidates.append(name)
    if len(candidates) == 1:
        return candidates[0]
    if is_ocr_source and not has_document_locator and not candidates:
        return source_label
    return None


def _has_passage(entry: dict[str, Any]) -> bool:
    passage = entry.get("quote")
    return isinstance(passage, str) and bool(passage.strip())


def _supports_citation(spans: list[dict[str, Any]], *, required: bool) -> bool:
    return bool(spans) and (
        not required or any(_span_is_usable(span) for span in spans)
    )


def _span_warnings(spans: list[dict[str, Any]]) -> list[str]:
    warnings = [
        str(warning)
        for span in spans
        for warning in (span.get("metadata") or {}).get("warnings", [])
    ]
    warnings.extend(
        str(span["metadata"]["alignment"])
        for span in spans
        if (span.get("metadata") or {}).get("alignment")
        and span["metadata"]["alignment"] not in _CONFIDENT_ALIGNMENTS
    )
    return warnings


def _mark_source_producers(project, sources):
    for source in sources.values():
        ref = source.get("value_ref") or {}
        run_id = ref.get("run_id")
        if run_id is None:
            continue
        run = project.db.execute(
            "SELECT action_kind FROM runs WHERE id=?", (int(run_id),)
        ).fetchone()
        if run is not None:
            source["producer_action_kind"] = run["action_kind"]


class ExtractResultCitations:
    """Frozen output policy plus captured input facts, shared by all extract rows."""

    def __init__(
        self,
        project,
        *,
        fields,
        output_names,
        required_fields=frozenset(),
        grounding_enabled=False,
        citation_required=False,
        source_columns=(),
        prompt_source_columns=(),
    ):
        self.project = project
        self.fields = dict(fields)
        self.output_names = dict(output_names)
        self.required_fields = frozenset(required_fields)
        self.grounding_enabled = grounding_enabled
        self.citation_required = citation_required
        self.source_columns = tuple(
            getattr(column, "name", column) for column in source_columns
        )
        self.prompt_source_columns = tuple(prompt_source_columns)

    def capture(self, values, capture, results, spec, *, row_id, **kwargs):
        del kwargs
        from frisket.engine.runner.grounding import looks_like_segment_list
        from frisket.ops.extraction import _numbered_segments_text

        sources = {
            name: {**deepcopy(source), "model_visible": False}
            for name, source in capture.items()
        }
        _mark_source_producers(self.project, sources)
        prompt_values = extract_prompt_values(
            self.project,
            values,
            spec,
            prompt_source_columns=self.prompt_source_columns,
        )
        for name, value in prompt_values.items():
            inherited_name = None
            if name not in sources and looks_like_segment_list(value):
                inherited_name = next(
                    (
                        candidate
                        for candidate in self.prompt_source_columns
                        if candidate in sources
                        and _captured_transcript(
                            self.project,
                            {candidate: sources[candidate]},
                            sheet_id=spec["sheet_id"],
                            row_id=row_id,
                        )
                        is not None
                    ),
                    None,
                )
            inherited = sources.get(inherited_name) if inherited_name else None
            source = sources.setdefault(
                name,
                (
                    {**deepcopy(inherited), "composite": True}
                    if inherited is not None
                    else {
                        "column_id": None,
                        "column_type": "text",
                        "value_ref": None,
                        "composite": True,
                    }
                ),
            )
            source["model_visible"] = True
            if inherited_name is not None:
                source["alias_of"] = inherited_name
            if name not in capture:
                source["value"] = deepcopy(value)
            if isinstance(value, str):
                source["captured_text"] = value
            elif looks_like_segment_list(value):
                source["captured_text"] = _numbered_segments_text(value)
        for cell in results.values():
            # Returned checkpoints retain the source captured before their call.
            cell.setdefault("extraction_sources", sources)

    def write(
        self,
        project,
        spec,
        *,
        batch,
        sheet_id,
        run_id,
        change_id,
        output_columns,
        claim_token,
        writer_attempt_id,
        **kwargs,
    ):
        del kwargs
        fence = WriterFence(
            run_id=run_id,
            writer_attempt_id=writer_attempt_id,
            claim_token=claim_token,
        )
        GeneratedColumnClaimStore.require_current_writer(project.db, fence=fence)
        receipt_id = project.db.execute(
            "SELECT DISTINCT receipt_id FROM generated_column_claims "
            "WHERE run_id=? AND claim_token=? AND status='active'",
            (run_id, claim_token),
        ).fetchone()[0]
        fields = {
            int(output_columns[physical]): logical
            for logical, physical in self.output_names.items()
            if logical in self.fields
        }
        store = ReceiptStore(project)
        run_store = RunResultStore(project)
        artifact_cache = {}
        for cell in batch:
            column_id, row_id = int(cell["column_id"]), int(cell["row_id"])
            logical = fields.get(column_id)
            if logical is None or cell.get("error") is not None:
                continue
            field = self.fields[logical]
            value = cell.get("value")
            warnings: list[str] = list(cell.get("warnings") or ())
            failures, links, unsupported = [], [], []
            if logical in self.required_fields and _is_missing_value(value):
                failures.append("required_field_missing")
            if self.grounding_enabled and value is not None and not failures:
                sources = cell.get("extraction_sources") or {}
                groups = defaultdict(list)
                for raw in cell.get("evidence") or ():
                    claim = EvidenceClaim.model_validate(raw)
                    groups[claim.item_index].append(
                        claim.model_dump(
                            mode="json", exclude_none=True, exclude={"item_index"}
                        )
                    )
                is_list = field.schema.get("type") == "array" and isinstance(
                    value, list
                )
                members = enumerate(value) if is_list else [(None, value)]
                missing_required_item = False
                for item_index, member in members:
                    entries = groups[item_index]
                    item_links = []
                    for rank, entry in enumerate(entries):
                        source_label = _resolve_claim_source(sources, entry)
                        if source_label is None:
                            warnings.append("evidence_source_unresolved")
                            unsupported.append(
                                {
                                    "row_id": row_id,
                                    "column_id": column_id,
                                    "field": logical,
                                    "item_index": item_index,
                                    "reason": "evidence_source_unresolved",
                                    "citation_required": self.citation_required,
                                    "quote_supplied": _has_passage(entry),
                                }
                            )
                            continue
                        source = sources[source_label]
                        artifact_source_label = _grounding_artifact_source(
                            sources, source_label, entry, self.source_columns
                        )
                        if artifact_source_label is None:
                            warnings.append("evidence_source_unresolved")
                            unsupported.append(
                                {
                                    "row_id": row_id,
                                    "column_id": column_id,
                                    "field": logical,
                                    "item_index": item_index,
                                    "reason": "evidence_source_unresolved",
                                    "citation_required": self.citation_required,
                                    "quote_supplied": _has_passage(entry),
                                }
                            )
                            continue
                        artifact_source = sources[artifact_source_label]
                        artifact = _source_artifact(
                            project,
                            sheet_id=sheet_id,
                            row_id=row_id,
                            source_columns=[artifact_source_label],
                            input_column_ids={
                                artifact_source_label: artifact_source.get("column_id")
                            },
                            artifact_cache=artifact_cache,
                            captured_sources=sources,
                            source_label=source_label,
                        )
                        transcript = _captured_transcript(
                            project,
                            {source_label: source},
                            sheet_id=sheet_id,
                            row_id=row_id,
                        )
                        resolved = (
                            _resolve_citation_entry_spans(
                                project,
                                artifact=artifact,
                                sheet_id=sheet_id,
                                row_id=row_id,
                                entry=entry,
                                rank=rank,
                                captured_source=source,
                                source_label=source_label,
                                transcript_stream=transcript,
                            )
                            or []
                        )
                        if not _supports_citation(
                            resolved, required=self.citation_required
                        ):
                            warnings.append("evidence_span_unsupported")
                            unsupported.append(
                                {
                                    "row_id": row_id,
                                    "column_id": column_id,
                                    "field": logical,
                                    "item_index": item_index,
                                    "reason": "evidence_span_unsupported",
                                    "citation_required": self.citation_required,
                                    "quote_supplied": _has_passage(entry),
                                }
                            )
                            continue
                        warnings.extend(_span_warnings(resolved))
                        metadata = {
                            "schema_version": "frisket.map_extract_item_evidence_link.v1"
                            if is_list
                            else "frisket.map_extract_evidence_link.v1",
                            "field": logical,
                            "output_role": logical,
                            "source_action_kind": spec["action_kind"],
                            "source": source_label,
                            "grounding_method": _first_grounding_method([entry]),
                            "warnings": list(dict.fromkeys(warnings)),
                            "value_hash": _text_hash(
                                json.dumps(member, sort_keys=True)
                            ),
                            **({"item_index": item_index} if is_list else {}),
                        }
                        link = record_citation(
                            project,
                            subject_kind="cell_value",
                            subject_ref={
                                "kind": "run_result",
                                "run_id": run_id,
                                "change_id": change_id,
                                "row_id": row_id,
                                "column_id": column_id,
                            },
                            spans=[
                                {
                                    "span_id": span["id"],
                                    "rank": index,
                                    "span_role": "support",
                                    "required": True,
                                }
                                for index, span in enumerate(resolved)
                            ],
                            sheet_id=sheet_id,
                            row_id=row_id,
                            column_id=column_id,
                            run_id=run_id,
                            change_id=change_id,
                            receipt_id=receipt_id,
                            link_role="primary_support",
                            producer=metadata,
                            metadata=metadata,
                        )
                        link_ref = {
                            "id": link["id"],
                            "stable_id": link["stable_id"],
                            "row_id": row_id,
                            "column_id": column_id,
                            "field": logical,
                            **({"item_index": item_index} if is_list else {}),
                        }
                        links.append(link_ref)
                        item_links.append(link_ref)
                    if not entries:
                        unsupported.append(
                            {
                                "row_id": row_id,
                                "column_id": column_id,
                                "field": logical,
                                "item_index": item_index,
                                "reason": "evidence_missing",
                                "citation_required": self.citation_required,
                            }
                        )
                    if self.citation_required and not item_links:
                        missing_required_item = True
                # Empty lists need no evidence; every member of a nonempty list does.
                if self.citation_required and missing_required_item:
                    failures.append("evidence_required")
            if failures:
                run_store.withhold_result_value(
                    run_id,
                    row_id,
                    column_id,
                    f"{spec['action_kind']}: {failures[0]}",
                )
            if links or unsupported or failures or warnings:
                store._record_writer_supporting_record(
                    {
                        "kind": "map_extract_grounding_links",
                        "link_refs": links,
                        "unsupported_values": unsupported,
                        "warnings": list(dict.fromkeys(warnings)),
                        "errors": [
                            {
                                "code": code,
                                "row_id": row_id,
                                "column_id": column_id,
                                "field": logical,
                            }
                            for code in failures
                        ],
                    },
                    fence=fence,
                )


def finalize_extract_receipt(receipt):
    """Surface persisted publication decisions without rerunning any grounding."""
    for supporting_record in receipt.records:
        fact = supporting_record.ref
        if fact.get("kind") != "map_extract_grounding_links":
            continue
        for warning in fact.get("warnings", []):
            if warning not in receipt.warnings:
                receipt.warnings.append(warning)
        for failure in fact.get("errors", []):
            code = failure["code"]
            message = (
                "Required field was null or missing"
                if code == "required_field_missing"
                else "Value has no required supporting evidence"
            )
            error = ActionError(
                code=code,
                message=message,
                action_kind=receipt.action_kind,
                field=f"params.fields.{failure['field']}",
                details=failure,
            )
            if error not in receipt.errors:
                receipt.errors.append(error)
    return receipt
