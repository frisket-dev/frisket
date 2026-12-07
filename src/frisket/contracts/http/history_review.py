"""Strict HTTP response contracts for history and review read endpoints.

The routes keep their established payloads intact.  These models make the
existing public shapes explicit at the response boundary; they do not invent a
second summary or normalize the separate review-queue endpoint.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import Field, JsonValue, model_validator

from frisket.contracts.http.models import RunRowErrorSummary, WireModel
from frisket.contracts.http.action_compare import ActionDraft, ActionDraftScope


class HistoryGeneratedColumn(WireModel):
    id: int
    name: str


class HistoryRun(WireModel):
    run_id: int
    status: str
    action_kind: str
    model: str | None
    params: dict[str, JsonValue]
    total_rows: int = Field(ge=0)
    completed_rows: int = Field(ge=0)
    failed_rows: int = Field(ge=0)
    cost_estimate: float | None
    cost_actual: float | None
    started_at: str
    finished_at: str | None
    worker_version: str | None
    generated_columns: list[HistoryGeneratedColumn]
    row_errors: RunRowErrorSummary | None


class HistoryChange(WireModel):
    id: int
    index: int = Field(ge=0)
    kind: str
    label: str | None
    status: Literal["applied", "undone", "discarded"]
    executable: bool
    barrier: bool
    at_cursor: bool
    created_at: str
    run: HistoryRun | None


class HistoryTarget(WireModel):
    id: int
    index: int = Field(ge=0)
    barrier: bool


class HistoryRevision(WireModel):
    total: int = Field(ge=0)
    max_change_id: int = Field(ge=0)
    change_cursor: int = Field(ge=0)


class HistoryPage(WireModel):
    schema_version: Literal["frisket.history_page.v1"]
    order: Literal["asc"]
    offset: int = Field(ge=0)
    limit: int = Field(ge=1, le=100)
    total: int = Field(ge=0)
    has_more_before: bool
    has_more_after: bool
    prev_offset: int | None
    next_offset: int | None
    cursor_index: int
    cursor_change: HistoryChange | None
    cursor_change_loaded: bool
    undo_target: HistoryTarget | None
    redo_target: HistoryTarget | None
    revision: HistoryRevision
    changes: list[HistoryChange]


class ColumnRunColumn(WireModel):
    id: int
    name: str
    type: str
    generated: bool
    current_run_id: int | None
    latest_run_id: int | None
    mixed_origins: bool


class ReviewScore(WireModel):
    passed: int = Field(ge=0)
    graded: int = Field(ge=0)


class JudgeReviewScore(ReviewScore):
    run_id: int
    model: str | None
    started_at: str
    verdict_column_id: int
    compared: int = Field(ge=0)
    disagreement_count: int | None = Field(default=None, ge=0)


class ColumnRun(WireModel):
    run_id: int
    action_kind: str
    action_name: str
    model: str | None
    status: str
    # The run spec is intentionally an open JSON object owned by each action.
    spec: dict[str, JsonValue]
    total_rows: int = Field(ge=0)
    completed_rows: int = Field(ge=0)
    failed_rows: int = Field(ge=0)
    cost_actual: float | None
    started_at: str
    finished_at: str | None
    duration_ms: int | None
    tokens_in: int | None
    tokens_out: int | None
    current: bool
    human_score: ReviewScore
    judge_scores: list[JudgeReviewScore]


class ColumnRunsPage(WireModel):
    column: ColumnRunColumn
    offset: int = Field(ge=0)
    limit: int = Field(ge=1, le=100)
    total: int = Field(ge=0)
    has_more: bool
    next_offset: int | None
    current_run: ColumnRun | None
    current_run_loaded: bool
    # Presentation/action-family context, never a managed value pointer.
    latest_run: ColumnRun | None
    latest_run_loaded: bool
    # Server order is newest first (run id descending).
    runs: list[ColumnRun]


class ReviewedRunScope(ActionDraftScope):
    row_ids: list[int] = Field(min_length=1)


class ReviewedRunDraft(ActionDraft):
    scope: ReviewedRunScope


class ReviewedRunRevision(WireModel):
    schema_version: Literal["frisket.reviewed_run_revision.v1"]
    source_run_id: int
    reviewed_rows: int = Field(gt=0)
    draft: ReviewedRunDraft


class ReviewBoundedText(WireModel):
    preview: str = Field(max_length=2_048)
    total_characters: int = Field(ge=0)
    total_bytes: int = Field(ge=0)
    truncated: Literal[True]
    download_href: str | None = Field(default=None, max_length=2_048)


class ReviewBundleItem(WireModel):
    run_id: int | None
    copied_change_id: int | None = None
    row_id: int
    column_id: int
    column_name: str
    column_type: str
    output_key: str | None = None
    semantic_type: str | None = None
    format: str | None = None
    sheet_id: int
    value: JsonValue
    bounded_value: ReviewBoundedText | None = None
    confidence: float | None
    justification: str | None
    bounded_justification: ReviewBoundedText | None = None
    error: str | None
    review_state: str | None
    review_decision: Literal["accept", "reject", "reject_clear", "edit"] | None
    review_note: str | None
    role: Literal["field", "supporting"]
    chore: bool
    changed: bool = False
    applied: bool = False
    can_edit: bool
    # True only when extract recorded a model quote it could not locate.
    citation_unlocated: bool = False


class ReviewBundleSource(WireModel):
    column_id: int
    column_name: str
    column_type: str
    semantic_type: str | None = None
    format: str | None = None
    value: JsonValue
    bounded_value: ReviewBoundedText | None = None


class ReviewBundle(WireModel):
    execution_run_id: int | None = None
    id: str
    run_id: int | None
    copied_change_id: int | None = None
    row_id: int
    sheet_id: int
    sheet_name: str
    action_kind: str
    action_name: str
    model: str | None
    confidence: float | None
    source: dict[str, JsonValue]
    sources: list[ReviewBundleSource] = Field(default_factory=list)
    review_note: str | None = None
    fields: list[ReviewBundleItem]
    supporting_columns: list[ReviewBundleItem]
    items: list[ReviewBundleItem]


class ReviewBatchScope(WireModel):
    run_id: int | None = Field(default=None, gt=0)
    copied_change_id: int | None = Field(default=None, gt=0)
    field_id: int | None = Field(default=None, gt=0)
    include_reviewed: bool = False

    @model_validator(mode="after")
    def _one_owner(self):
        if (self.run_id is None) == (self.copied_change_id is None):
            raise ValueError("select exactly one run_id or copied_change_id")
        return self


class ReviewSampleRequest(ReviewBatchScope):
    kind: Literal["sample"]
    limit: int = Field(default=25, ge=1, le=100)
    exclude_row_ids: list[Annotated[int, Field(gt=0)]] = Field(default_factory=list)


class ReviewRowsRequest(ReviewBatchScope):
    kind: Literal["rows"]
    row_ids: list[Annotated[int, Field(gt=0)]] = Field(min_length=1, max_length=100)


ReviewBatchRequest = Annotated[
    ReviewSampleRequest | ReviewRowsRequest, Field(discriminator="kind")
]


class ReviewBundlesPage(WireModel):
    schema_version: Literal["frisket.review_bundles_page.v1"]
    offset: int = Field(ge=0)
    limit: int = Field(ge=1, le=100)
    total: int = Field(ge=0)
    has_more: bool
    next_offset: int | None
    next_cursor: int | None = Field(ge=1)
    bundles: list[ReviewBundle]


class ReviewDecisionCounts(WireModel):
    eligible_count: int = Field(ge=0)
    reviewed_count: int = Field(ge=0)
    accepted_count: int = Field(ge=0)
    incorrect_count: int = Field(ge=0)
    unreviewed_count: int = Field(ge=0)
    confidence_count: int = Field(ge=0)


class ReviewRunField(ReviewDecisionCounts):
    column_id: int = Field(gt=0)
    column_name: str
    column_type: str


class ReviewSavedOutput(WireModel):
    key: str
    column_id: int = Field(gt=0)
    column_name: str
    column_type: str


class ReviewRun(WireModel):
    run_id: int | None = Field(default=None, gt=0)
    copied_change_id: int | None = Field(default=None, gt=0)
    sheet_id: int = Field(gt=0)
    sheet_name: str
    retry_supported: bool = True
    action_kind: str
    action_name: str
    model: str | None
    running: bool = False
    started_at: str
    review_status: Literal["open", "complete"]
    review_completed_at: str | None
    total: ReviewDecisionCounts
    fields: list[ReviewRunField]
    outputs: list[ReviewSavedOutput] = Field(default_factory=list)


class ReviewRunsPage(WireModel):
    schema_version: Literal["frisket.review_runs_page.v1"]
    offset: int = Field(ge=0)
    limit: int = Field(ge=1, le=50)
    total: int = Field(ge=0)
    has_more: bool
    next_offset: int | None
    runs: list[ReviewRun]


class ReviewRunStatusRequest(WireModel):
    status: Literal["open", "complete"]


class ReviewRunStatus(WireModel):
    schema_version: Literal["frisket.review_run_status.v1"]
    run_id: int = Field(gt=0)
    status: Literal["open", "complete"]
    review_completed_at: str | None


class ReviewCount(WireModel):
    count: int = Field(ge=0)


__all__ = [
    "ColumnRun",
    "ColumnRunColumn",
    "ColumnRunsPage",
    "HistoryChange",
    "HistoryGeneratedColumn",
    "HistoryPage",
    "HistoryRevision",
    "HistoryRun",
    "HistoryTarget",
    "JudgeReviewScore",
    "ReviewBatchRequest",
    "ReviewSampleRequest",
    "ReviewRowsRequest",
    "ReviewBundle",
    "ReviewBundleItem",
    "ReviewBundleSource",
    "ReviewBundlesPage",
    "ReviewCount",
    "ReviewDecisionCounts",
    "ReviewRun",
    "ReviewRunField",
    "ReviewRunsPage",
    "ReviewRunStatus",
    "ReviewRunStatusRequest",
    "ReviewedRunDraft",
    "ReviewedRunRevision",
    "ReviewedRunScope",
    "ReviewScore",
]
