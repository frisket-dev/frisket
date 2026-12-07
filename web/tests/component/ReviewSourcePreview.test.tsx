/** @vitest-environment jsdom */
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CellCitationsPayload, CitationViewerPayload, ReviewBundle, ReviewBundleField } from '../../src/api/types';
import { evidenceArtifact, evidenceSpan } from '../support/evidenceFixtures';

const seeks = vi.hoisted(() => vi.fn());
const projectApi = vi.hoisted(() => ({
  getCellCitations: vi.fn(),
  getCitationViewer: vi.fn(),
}));

vi.mock('../../src/bind/useWorkspaceStores', () => ({
  useWorkspaceStores: () => ({ projectApi, chromePreferences: { projectId: 'p' } }),
}));
vi.mock('../../src/components/rowInspection/FieldValue', () => ({
  FieldValue: ({ value }: { value: unknown }) => <span>{value == null ? '(empty)' : String(value)}</span>,
}));
vi.mock('../../src/media/PdfViewer', () => ({
  PdfViewer: ({ url }: { url: string }) => <div data-testid="pdf-viewer" data-url={url} />,
}));
vi.mock('../../src/components/citations/ArtifactSource', () => ({
  ArtifactSource: ({ artifact, emphasizedSpanIds }: { artifact: { stable_id: string }; emphasizedSpanIds?: string[] }) => (
    <div data-testid="artifact-source" data-source-id={artifact.stable_id} data-emphasized={emphasizedSpanIds?.join(',') ?? ''}>
      <button className={emphasizedSpanIds?.length ? 'evidence-temporal-segment-emphasized' : ''}
        onClick={() => seeks(artifact.stable_id)}>Play</button>
    </div>
  ),
}));

import { ReviewSourcePreview } from '../../src/components/review/ReviewSourcePreview';

const fieldOne = reviewField('field-one', 'column-one');
const fieldTwo = reviewField('field-two', 'column-two');
const bundle: ReviewBundle = {
  id: 'bundle-1', runId: 'run-9', sourceId: 'run-9', copiedChangeId: null, sheetId: 'sheet-1', sheetName: 'Sheet', rowId: 'row-3', rowIndex: 2,
  actionKind: 'enrich', actionName: 'Extract', model: 'model', confidence: null, source: {}, context: '',
  fields: [fieldOne, fieldTwo], supportingColumns: [],
};

function reviewField(id: string, columnId: string): ReviewBundleField {
  return {
    id, runId: 'run-9', sourceId: 'run-9', copiedChangeId: null, sheetId: 'sheet-1', rowId: 'row-3', columnId, columnName: id,
    columnType: 'text', value: `${id} value`, confidence: null, justification: '', reviewState: 'unreviewed', role: 'field', chore: false,
  };
}

function cellEvidence(linkIds: string[]): CellCitationsPayload {
  return {
    schema_version: 'frisket.cell_citations.v1',
    sheet_id: 1,
    row_id: 3,
    column_id: 1,
    stale_count: 0,
    current_value_ref: { kind: 'run_result', run_id: 'run-9' },
    links: linkIds.map((stable_id, index) => ({
      id: index + 1, stable_id, export_ref: stable_id, status: 'active', role: 'citation', citation_kind: 'source',
      span_count: 1, artifact_count: 1, snippet: null, viewer_href: `/evidence/${stable_id}`,
    })),
  };
}

function viewer(linkId: string, sourceId: string, spanId: string, title: string): CitationViewerPayload {
  return {
    schema_version: 'frisket.citation_viewer.v1', warnings: [],
    link: {
      id: 1, stable_id: linkId, export_ref: linkId, subject_kind: 'cell', subject_ref: null,
      sheet_id: 1, row_id: 3, column_id: 1, run_id: 9, change_id: null, receipt_id: null, role: 'citation', status: 'active',
      confidence: null, pinned: false, producer: {}, stale_reason: null, stale_at: null,
      created_at: '2026-09-01T00:00:00Z', text_layer_hash_mismatch: false,
    },
    artifacts: [evidenceArtifact({
      stable_id: sourceId, title, media_type: 'text/markdown',
      spans: [evidenceSpan({ stable_id: spanId })],
      text_context: { text: 'A shared cited passage.', offset_unit: 'utf16_code_unit', ranges: [{ span_id: spanId, start: 2, end: 8 }] },
    })],
  };
}

afterEach(cleanup);

describe('ReviewSourcePreview', () => {
  beforeEach(() => {
    projectApi.getCellCitations.mockReset();
    projectApi.getCitationViewer.mockReset();
    class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', ResizeObserver);
  });

  it('focuses an initially selected item after the source renderer loads', async () => {
    const field = { ...fieldOne, columnType: 'json', value: '["first","second"]' } as ReviewBundleField;
    projectApi.getCellCitations.mockResolvedValue(cellEvidence(['link:b']));
    const payload = viewer('link:b', 'source:b', 'span:b', 'Recording');
    payload.link.item_index = 1;
    projectApi.getCitationViewer.mockResolvedValue(payload);

    render(<ReviewSourcePreview bundle={{ ...bundle, fields: [field] }} activeField={field} sourceEntries={[]}
      selectedItem={{ fieldId: field.id, index: 1 }} />);

    expect(await screen.findByTestId('artifact-source')).toHaveAttribute('data-source-id', 'source:b');
    await waitFor(() => expect(seeks).toHaveBeenCalledWith('source:b'));
  });

  it('keeps declared null inputs visible alongside saved citations', async () => {
    projectApi.getCellCitations.mockResolvedValue(cellEvidence(['link:a']));
    projectApi.getCitationViewer.mockResolvedValue(viewer('link:a', 'source:a', 'span:a', 'Notes'));
    const row: ReviewBundle = { ...bundle, sources: [{ columnId: 'input-1', columnName: 'Empty input',
      columnType: 'text', semanticType: null, format: null, value: null }] };
    render(<ReviewSourcePreview bundle={row} activeField={fieldOne} sourceEntries={[]} />);
    await screen.findByTestId('artifact-source');
    fireEvent.click(screen.getByRole('button', { name: 'Inputs · 1' }));
    expect(screen.getByTestId('review-row-fields-drawer')).toHaveTextContent('Empty input');
    expect(screen.getByTestId('review-row-fields-drawer')).toHaveTextContent('(empty)');
  });

  it('opens a PDF input as the document and keeps the other inputs one tab away', async () => {
    projectApi.getCellCitations.mockResolvedValue(cellEvidence([]));
    const row: ReviewBundle = { ...bundle, sources: [
      { columnId: 'input-1', columnName: 'notes', columnType: 'text', semanticType: null, format: null, value: 'A note' },
      { columnId: 'input-2', columnName: 'media', columnType: 'file', semanticType: null, format: null,
        value: JSON.stringify({ blob: 'sha256:abc', mime: 'application/pdf', filename: 'report.pdf' }) },
    ] };
    render(<ReviewSourcePreview bundle={row} activeField={fieldOne} sourceEntries={[]} />);
    const pane = await screen.findByTestId('review-input-preview');
    expect(screen.getByRole('tab', { name: 'media' })).toHaveAttribute('aria-selected', 'true');
    expect(pane).toHaveTextContent('Current input · no saved citation for this result');
    expect((await screen.findByTestId('pdf-viewer')).dataset.url).toContain('/blobs/sha256%3Aabc');
    fireEvent.click(screen.getByRole('tab', { name: 'notes' }));
    expect(screen.queryByTestId('pdf-viewer')).toBeNull();
    expect(pane).toHaveTextContent('A note');
  });

  it('shows a file input that is not a PDF as its value', async () => {
    projectApi.getCellCitations.mockResolvedValue(cellEvidence([]));
    const row: ReviewBundle = { ...bundle, sources: [{ columnId: 'input-1', columnName: 'media', columnType: 'file',
      semanticType: null, format: null, value: JSON.stringify({ blob: 'sha256:abc', mime: 'application/zip', filename: 'a.zip' }) }] };
    render(<ReviewSourcePreview bundle={row} activeField={fieldOne} sourceEntries={[]} />);
    await screen.findByTestId('review-input-preview');
    expect(screen.queryByTestId('review-input-pdf')).toBeNull();
  });

  it('says the model quote could not be located only when the result records one', async () => {
    projectApi.getCellCitations.mockResolvedValue(cellEvidence([]));
    const sources = [{ columnId: 'input-1', columnName: 'notes', columnType: 'text' as const,
      semanticType: null, format: null, value: 'A note' }];
    const unlocated = { ...fieldOne, citationUnlocated: true };
    const { unmount } = render(<ReviewSourcePreview bundle={{ ...bundle, fields: [unlocated, fieldTwo], sources }}
      activeField={unlocated} sourceEntries={[]} />);
    const pane = await screen.findByTestId('review-input-preview');
    expect(pane).toHaveTextContent("The model returned a quote, but Frisket couldn't locate it in the input.");
    expect(pane).not.toHaveTextContent('no saved citation for this result');
    expect(pane).toHaveTextContent('A note');
    unmount();

    render(<ReviewSourcePreview bundle={{ ...bundle, sources }} activeField={fieldOne} sourceEntries={[]} />);
    const generic = await screen.findByTestId('review-input-preview');
    expect(generic).toHaveTextContent('Current input · no saved citation for this result');
    expect(generic).not.toHaveTextContent("couldn't locate");
  });

  it('shows bounded current-input excerpts and revision downloads without parsing them', async () => {
    projectApi.getCellCitations.mockResolvedValue(cellEvidence([]));
    const row: ReviewBundle = { ...bundle, sources: [{ columnId: 'input-1', columnName: 'Long input',
      columnType: 'text', semanticType: null, format: 'markdown', value: null,
      boundedValue: { preview: '# Partial input', totalCharacters: 90_000, totalBytes: 90_000,
        downloadHref: '/api/projects/p/cells/3/1/download?revision=19' },
    }] };
    render(<ReviewSourcePreview bundle={row} activeField={fieldOne} sourceEntries={[]} />);
    const pane = await screen.findByTestId('review-input-preview');
    expect(pane).toHaveTextContent('Current input · no saved citation for this result');
    expect(pane).toHaveTextContent('Excerpt');
    expect(pane.querySelector('pre')).toHaveTextContent('# Partial input');
    expect(pane.querySelector('h1')).toBeNull();
    expect(screen.getByRole('link', { name: 'Download full value' })).toHaveAttribute('href',
      '/api/projects/p/cells/3/1/download?revision=19');
  });

  it('keeps saved citations reachable beside bounded output and bounded Inputs drawer values', async () => {
    projectApi.getCellCitations.mockResolvedValue(cellEvidence(['link:a']));
    projectApi.getCitationViewer.mockResolvedValue(viewer('link:a', 'source:a', 'span:a', 'Saved notes'));
    const boundedValue = { preview: '[{"partial":', totalCharacters: 90_000, totalBytes: 90_000, downloadHref: null };
    const field: ReviewBundleField = { ...fieldOne, columnType: 'json', value: null, boundedValue };
    const row: ReviewBundle = { ...bundle, fields: [field], sources: [{ columnId: 'input-1', columnName: 'Long input',
      columnType: 'json', semanticType: null, format: null, value: null, boundedValue }] };
    render(<ReviewSourcePreview bundle={row} activeField={field} sourceEntries={[]} />);
    expect(await screen.findByTestId('artifact-source')).toHaveAttribute('data-source-id', 'source:a');
    fireEvent.click(screen.getByRole('button', { name: 'Inputs · 1' }));
    const drawer = screen.getByTestId('review-row-fields-drawer');
    expect(drawer).toHaveTextContent('Long input');
    expect(drawer).toHaveTextContent('Excerpt');
    expect(drawer.querySelector('pre')).toHaveTextContent('[{"partial":');
    expect(screen.getByRole('tab', { name: /Saved notes/ })).toBeEnabled();
    expect(screen.getByTestId('artifact-source')).toHaveAttribute('data-source-id', 'source:a');
  });

  it('does not seek the old source when an item selects another recording', async () => {
    const field = { ...fieldOne, columnType: 'json', value: '["first","second"]' } as ReviewBundleField;
    const row = { ...bundle, fields: [field] };
    projectApi.getCellCitations.mockResolvedValue(cellEvidence(['link:a', 'link:b']));
    projectApi.getCitationViewer.mockImplementation((id: string) => {
      const payload = viewer(id, id === 'link:a' ? 'source:a' : 'source:b', id, id);
      payload.link.item_index = id === 'link:a' ? 0 : 1;
      return Promise.resolve(payload);
    });
    const { rerender } = render(<ReviewSourcePreview bundle={row} activeField={field} sourceEntries={[]} />);
    await screen.findByTestId('artifact-source');
    seeks.mockClear();
    rerender(<ReviewSourcePreview bundle={row} activeField={field} sourceEntries={[]}
      selectedItem={{ fieldId: field.id, index: 1 }} />);
    await waitFor(() => expect(seeks).toHaveBeenCalledWith('source:b'));
    expect(seeks).not.toHaveBeenCalledWith('source:a');
  });

  it('keeps cited sources mounted across cloned decision, edit and note updates, then reloads for another row', async () => {
    projectApi.getCellCitations.mockImplementation((_rowId: string, columnId: string) => Promise.resolve(
      columnId === 'column-one' ? cellEvidence(['link:shared-one', 'link:one-only']) : cellEvidence(['link:shared-two', 'link:two-only']),
    ));
    projectApi.getCitationViewer.mockImplementation((linkId: string) => Promise.resolve({
      'link:shared-one': viewer(linkId, 'source:shared', 'span:one', 'Shared notes.md'),
      'link:shared-two': viewer(linkId, 'source:shared', 'span:two', 'Shared notes.md'),
      'link:one-only': viewer(linkId, 'source:one-only', 'span:one-only', 'One only.md'),
      'link:two-only': viewer(linkId, 'source:two-only', 'span:two-only', 'Two only.md'),
    }[linkId]));

    const { rerender } = render(<ReviewSourcePreview bundle={bundle} activeField={fieldOne} sourceEntries={[]} />);

    const sharedTab = await screen.findByRole('tab', { name: /shared notes\.md/i });
    fireEvent.click(sharedTab);
    expect(sharedTab).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(screen.getByTestId('artifact-source')).toHaveAttribute('data-emphasized', 'span:one'));
    const sourceRenderer = screen.getByTestId('artifact-source');

    const acceptedBundle = clonedBundle({ reviewDecision: 'accept', reviewState: 'verified' });
    rerender(<ReviewSourcePreview bundle={acceptedBundle} activeField={acceptedBundle.fields[0]} sourceEntries={[]} />);
    expect(screen.getByTestId('artifact-source')).toBe(sourceRenderer);

    const rejectedBundle = clonedBundle({ reviewDecision: 'reject', reviewState: 'rejected' });
    rerender(<ReviewSourcePreview bundle={rejectedBundle} activeField={rejectedBundle.fields[0]} sourceEntries={[]} />);
    expect(screen.getByTestId('artifact-source')).toBe(sourceRenderer);

    const editedBundle = clonedBundle({ value: 'Edited field one value' });
    rerender(<ReviewSourcePreview bundle={editedBundle} activeField={editedBundle.fields[0]} sourceEntries={[]} />);
    expect(screen.getByTestId('artifact-source')).toBe(sourceRenderer);

    const bundleWithSavedRowNote = clonedBundle({}, 'Saved note');
    rerender(<ReviewSourcePreview bundle={bundleWithSavedRowNote} activeField={bundleWithSavedRowNote.fields[0]} sourceEntries={[]} />);
    expect(screen.getByTestId('artifact-source')).toBe(sourceRenderer);
    expect(screen.getByTestId('artifact-source')).toHaveAttribute('data-source-id', 'source:shared');
    expect(projectApi.getCellCitations).toHaveBeenCalledTimes(2);
    expect(projectApi.getCitationViewer).toHaveBeenCalledTimes(4);

    rerender(<ReviewSourcePreview bundle={bundleWithSavedRowNote} activeField={bundleWithSavedRowNote.fields[1]} sourceEntries={[]} />);

    await waitFor(() => expect(screen.getByRole('tab', { name: /shared notes\.md/i })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByTestId('artifact-source')).toHaveAttribute('data-source-id', 'source:shared');
    expect(screen.getByTestId('artifact-source')).toHaveAttribute('data-emphasized', 'span:two');
    expect(screen.getByTestId('artifact-source')).toBe(sourceRenderer);
    expect(projectApi.getCellCitations).toHaveBeenCalledTimes(2);
    expect(projectApi.getCitationViewer).toHaveBeenCalledTimes(4);

    rerender(<ReviewSourcePreview bundle={bundleWithSavedRowNote} activeField={bundleWithSavedRowNote.fields[0]} sourceEntries={[]} />);
    fireEvent.click(screen.getByRole('tab', { name: /one only/i }));
    rerender(<ReviewSourcePreview bundle={bundleWithSavedRowNote} activeField={bundleWithSavedRowNote.fields[1]} sourceEntries={[]} />);
    expect(screen.getByRole('tab', { name: /shared notes/i })).toHaveAttribute('aria-selected', 'true');
    rerender(<ReviewSourcePreview bundle={bundleWithSavedRowNote} activeField={bundleWithSavedRowNote.fields[0]} sourceEntries={[]} />);
    expect(screen.getByRole('tab', { name: /shared notes/i })).toHaveAttribute('aria-selected', 'true');

    const otherRowBundle = clonedBundle({ rowId: 'row-4' }, undefined, { id: 'bundle-2', rowId: 'row-4', rowIndex: 3 });
    rerender(<ReviewSourcePreview bundle={otherRowBundle} activeField={otherRowBundle.fields[0]} sourceEntries={[]} />);

    await waitFor(() => expect(projectApi.getCellCitations).toHaveBeenCalledTimes(4));
    expect(projectApi.getCellCitations).toHaveBeenCalledWith('row-4', 'column-one');
    expect(projectApi.getCellCitations).toHaveBeenCalledWith('row-4', 'column-two');
    await waitFor(() => expect(projectApi.getCitationViewer).toHaveBeenCalledTimes(8));
  });
});

function clonedBundle(
  fieldUpdate: Partial<ReviewBundleField>,
  reviewNote?: string,
  bundleUpdate: Partial<ReviewBundle> = {},
): ReviewBundle {
  return {
    ...bundle,
    ...bundleUpdate,
    reviewNote,
    fields: bundle.fields.map((field) => ({ ...field, ...fieldUpdate })),
  };
}
