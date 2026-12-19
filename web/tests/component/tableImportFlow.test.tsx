// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest';
import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, type ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TableImportDraft, TableImportMappingRequest, TableImportsApi } from '../../src/api/tableImports';
import { TableImportFlow } from '../../src/components/importWorkspace/tableImport';
import { CheckRowsStep, ColumnsStep, ImportTableStep } from '../../src/components/importWorkspace/tableImport/TableImportSteps';
import { draft } from '../fixtures/tableImport';
import { claimImportFollowup, importSessionSnapshot } from '../../src/components/importProgressSession';

const telemetry = vi.hoisted(() => vi.fn());
vi.mock('../../src/telemetry/productTelemetry', async (original) => ({
  ...await original<typeof import('../../src/telemetry/productTelemetry')>(), sendProductTelemetry: telemetry,
}));
afterEach(() => { document.body.innerHTML = ''; telemetry.mockClear(); });


function destination(name: string): NonNullable<TableImportDraft['destination']> {
  return {
    configuration: { kind: 'new', sheet_name: name },
    mappings: [],
    dedup: { enabled: false, key_source_index: null },
    comparison: { state: 'ready', matched_columns: 0, new_columns: 1, type_clashes: 0, duplicate_rows: 0, import_rows: 2, complete: true, error: null },
  };
}

function mockApi(initial = draft()) {
  const updateDestination = vi.fn(async (_project: string, _id: string, _revision: number, destination: { kind: string }, mappings?: TableImportMappingRequest[]) => draft({
    revision: 4,
    destination: {
      configuration: destination as never,
      mappings: [{ source_index: 0, source_name: 'contributor_id', source_type: 'text', target: (mappings?.[0]?.target ?? (destination.kind === 'existing' ? { kind: 'existing', column_id: 77 } : { kind: 'new', name: 'contributor_id' })) as never, match: destination.kind === 'existing' ? 'matched' : 'new', detail: null }],
      dedup: { enabled: false, key_source_index: null },
      comparison: { state: 'ready', matched_columns: 0, new_columns: 1, type_clashes: 0, duplicate_rows: 0, import_rows: 2, complete: true, error: null },
    },
    can_commit: true,
    commit_blocked_reason: null,
  }));
  const api: TableImportsApi = {
    createFromFile: vi.fn(async () => initial),
    createFromPaste: vi.fn(async () => initial),
    get: vi.fn(async () => initial),
    rerun: vi.fn(async () => initial),
    unlock: vi.fn(async () => initial),
    updateSettings: vi.fn(async () => initial),
    updateColumns: vi.fn(async () => initial),
    updateDestination,
    commit: vi.fn<TableImportsApi['commit']>(async () => ({ schema_version: 'frisket.table_import.v1', draft_id: initial.draft_id, status: 'accepted', import_ref: 'table-import-1', sheet_id: 41, sheet_name: 'contributions', selected_total: 2 })),
    discard: vi.fn(async () => undefined),
  };
  return api;
}

function renderFlow(api: TableImportsApi, props: Partial<ComponentProps<typeof TableImportFlow>> = {}, strict = false) {
  const onImported = vi.fn();
  const flow = <TableImportFlow
    api={api}
    projectId="project-1"
    initialFile={new File(['contributor_id\n00418823'], 'contributions.csv', { type: 'text/csv' })}
    destinationSheets={[]}
    onContextChange={vi.fn()}
    registerCloseGuard={vi.fn()}
    onImported={onImported}
    onDiscarded={vi.fn()}
    onError={vi.fn()}
    onUseMultipleFiles={vi.fn()}
    onUsePdfSplit={vi.fn()}
    onUseFollowTheMoney={vi.fn()}
    {...props}
  />;
  render(strict ? <StrictMode>{flow}</StrictMode> : flow);
  return { onImported };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

describe('TableImportFlow', () => {
  it('uses the staged draft across all four steps and defaults to a new sheet', async () => {
    const api = mockApi();
    const progressVersion = importSessionSnapshot();
    const { onImported } = renderFlow(api);

    expect(await screen.findByLabelText('Check rows')).toBeVisible();
    expect(api.createFromFile).toHaveBeenCalledTimes(1);
    expect(screen.getByText('00418823')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Columns →' }));

    expect(await screen.findByLabelText('Columns')).toBeVisible();
    expect(screen.getByText('Needs a look 1')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Continue →' }));

    expect(await screen.findByLabelText('Import')).toBeVisible();
    expect(screen.getByRole('radio', { name: /New sheet/ })).toBeChecked();
    expect(screen.getByRole('textbox', { name: 'Sheet name' })).toHaveValue('contributions');
    expect(api.createFromFile).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(api.updateDestination).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Import 2 rows' }));
    await waitFor(() => expect(onImported).toHaveBeenCalledWith(41));
    expect(importSessionSnapshot()).toBeGreaterThan(progressVersion);
    // Rows land in the background, so the follow-up prompt waits for the
    // import to finish rather than classifying the empty sheet now.
    expect(claimImportFollowup('table-import-1')).toBe(true);
  });

  it.each(['file', 'paste'] as const)('keeps the server-suggested name for a new %s import', async (inputKind) => {
    const name = inputKind === 'paste' ? 'Pasted rows-2' : 'contributions-2';
    const initial = draft({ source: { ...draft().source, input_kind: inputKind }, destination: destination(name) });
    const api = mockApi(initial);
    renderFlow(api, inputKind === 'paste' ? { initialFile: null } : {});
    if (inputKind === 'paste') {
      fireEvent.click(screen.getByTestId('table-import-source-paste'));
      fireEvent.change(screen.getByRole('textbox', { name: 'Paste rows' }), { target: { value: 'name\nAda' } });
      fireEvent.click(screen.getByRole('button', { name: 'Check rows →' }));
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    expect(await screen.findByRole('textbox', { name: 'Sheet name' })).toHaveValue(name);
    expect(api.updateDestination).toHaveBeenCalledWith(
      'project-1', initial.draft_id, initial.revision,
      { kind: 'new', sheet_name: name }, expect.any(Array), expect.any(Object),
    );
  });

  it('does not commit a previously saved destination when the required final save fails', async () => {
    const api = mockApi();
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    expect(await screen.findByLabelText('Import')).toBeVisible();
    await waitFor(() => expect(api.updateDestination).toHaveBeenCalledTimes(1));

    vi.mocked(api.updateDestination).mockRejectedValueOnce(new Error('Could not save destination'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Sheet name' }), { target: { value: 'Unsaved name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 rows' }));

    expect(await screen.findByText('Could not save destination')).toBeVisible();
    expect(api.commit).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Import')).toBeVisible();
  });

  it('commits the saved mapping and dedup choices without rebuilding destination defaults', async () => {
    const base = draft();
    const columns = [
      { ...base.columns[0], source_index: 0, name: 'amount', original_name: 'amount' },
      { ...base.columns[0], source_index: 1, name: 'contributor_id', original_name: 'contributor_id' },
    ];
    const initial = draft({ columns });
    const api = mockApi(initial);
    let revision = initial.revision;
    vi.mocked(api.updateDestination).mockImplementation(async (_project, _draftId, _expectedRevision, nextDestination, mappings, dedup) => {
      revision += 1;
      const responseMappings = mappings.map(({ source_index, target }) => {
        const column = columns.find((candidate) => candidate.source_index === source_index)!;
        const canonicalTarget = target.kind === 'new' && target.name === 'amount'
          ? { kind: 'new' as const, name: 'amount 2' }
          : target;
        return {
          source_index,
          source_name: column.name,
          source_type: column.target_type,
          target: canonicalTarget,
          match: canonicalTarget.kind === 'new' ? 'new' as const : source_index === 0 ? 'type_clash' as const : 'matched' as const,
          detail: canonicalTarget.kind === 'existing' && source_index === 0 ? 'Sheet column is Integer.' : null,
        };
      });
      return draft({
        ...initial,
        revision,
        destination: {
          configuration: nextDestination,
          mappings: responseMappings,
          dedup,
          comparison: {
            state: 'ready', matched_columns: responseMappings.filter((mapping) => mapping.target.kind === 'existing').length,
            new_columns: responseMappings.filter((mapping) => mapping.target.kind === 'new').length,
            type_clashes: responseMappings.filter((mapping) => mapping.match === 'type_clash').length,
            duplicate_rows: dedup.enabled ? 1 : 0, import_rows: dedup.enabled ? 1 : 2, complete: true, error: null,
          },
        },
        can_commit: true,
        commit_blocked_reason: null,
      });
    });
    renderFlow(api, {
      destinationSheets: [{ id: 9, name: 'People', rowCount: 4, columns: [{ id: 77, name: 'amount' }, { id: 78, name: 'contributor_id' }] }],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Add to an existing sheet/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add as new Text column' }));
    await screen.findByText('1 new column added');

    fireEvent.click(screen.getByRole('checkbox', { name: /Skip rows already/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Import 2 rows' }));

    await waitFor(() => expect(api.commit).toHaveBeenCalledWith('project-1', initial.draft_id, revision, expect.any(String)));
    await waitFor(() => expect(telemetry).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'Import.submitted', properties: expect.objectContaining({
        importKind: 'file', format: 'csv', bytes: 'lt_1mb', result: 'queued', columns: '1_5',
      }),
    }), 'project-1'));
    expect(api.updateDestination).toHaveBeenLastCalledWith(
      'project-1', initial.draft_id, expect.any(Number),
      { kind: 'existing', sheet_id: 9 },
      [
        { source_index: 0, target: { kind: 'new', name: 'amount 2' } },
        { source_index: 1, target: { kind: 'existing', column_id: 78 } },
      ],
      { enabled: true, key_source_index: 1 },
    );
  });

  it('keeps several selected files intact when handing off to Multiple files', async () => {
    const api = mockApi();
    const onUseMultipleFiles = vi.fn();
    renderFlow(api, { initialFile: null, onUseMultipleFiles });
    const files = [new File(['a'], 'a.csv'), new File(['b'], 'b.xlsx')];
    fireEvent.change(screen.getByRole('button', { name: 'Choose file' }).closest('.import-drop-area')!.querySelector('input')!, { target: { files } });
    expect(await screen.findByRole('heading', { name: 'One file at a time' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Use Multiple files' }));
    await waitFor(() => expect(onUseMultipleFiles).toHaveBeenCalledWith(files));
    expect(api.createFromFile).not.toHaveBeenCalled();
  });

  it('hands the selected PDF itself to Split a PDF', async () => {
    const api = mockApi();
    const onUsePdfSplit = vi.fn();
    renderFlow(api, { initialFile: null, onUsePdfSplit });
    const file = new File(['%PDF'], 'packet.pdf', { type: 'application/pdf' });
    fireEvent.change(screen.getByRole('button', { name: 'Choose file' }).closest('.import-drop-area')!.querySelector('input')!, { target: { files: [file] } });
    fireEvent.click(await screen.findByRole('button', { name: 'Split a PDF' }));
    await waitFor(() => expect(onUsePdfSplit).toHaveBeenCalledWith(file));
  });

  it('keeps a locked workbook selected and disables both forward actions until a password is entered', async () => {
    const locked = draft({ state: 'password_required', preview: null, columns: [], can_commit: false, commit_blocked_reason: 'password_required' });
    const api = mockApi(locked);
    vi.mocked(api.unlock).mockResolvedValue(draft({ destination: destination('contributions-2') }));
    renderFlow(api);

    expect(await screen.findByRole('heading', { name: 'This workbook is password-protected' })).toBeVisible();
    expect(screen.getByText('Enter the password to open contributions.csv. It isn’t saved.')).toBeVisible();
    expect(screen.getByText('contributions.csv is selected. Enter its password to continue.')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Open' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check rows →' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'secret' } });
    expect(screen.getByRole('button', { name: 'Open' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    expect(await screen.findByRole('textbox', { name: 'Sheet name' })).toHaveValue('contributions-2');
  });

  it('sends an extensionless file to server content inspection as soon as it is chosen', async () => {
    const api = mockApi();
    renderFlow(api, { initialFile: null });
    const file = new File(['name\nAda\n'], 'uploaded-table', { type: 'application/octet-stream' });
    const input = screen.getByRole('button', { name: 'Choose file' }).closest('.import-drop-area')!.querySelector('input')!;

    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(api.createFromFile).toHaveBeenCalledWith('project-1', file, expect.anything()));
    expect(await screen.findByLabelText('Check rows')).toBeVisible();
  });

  it('starts once after Strict Mode replay and ignores a replaced initial file response', async () => {
    const api = mockApi();
    const stale = deferred<TableImportDraft>();
    const current = deferred<TableImportDraft>();
    vi.mocked(api.createFromFile).mockReset()
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => current.promise);

    const props: ComponentProps<typeof TableImportFlow> = {
      api, projectId: 'project-1', destinationSheets: [],
      initialFile: new File(['name\nAda'], 'people.csv', { type: 'text/csv' }),
      onContextChange: vi.fn(), registerCloseGuard: vi.fn(), onImported: vi.fn(),
      onDiscarded: vi.fn(), onError: vi.fn(), onUseMultipleFiles: vi.fn(),
      onUsePdfSplit: vi.fn(), onUseFollowTheMoney: vi.fn(),
    };
    const view = render(<StrictMode><TableImportFlow {...props} /></StrictMode>);
    await waitFor(() => expect(api.createFromFile).toHaveBeenCalledTimes(1));
    const retiredSignal = vi.mocked(api.createFromFile).mock.calls[0][2]?.signal;
    view.rerender(<StrictMode><TableImportFlow {...props} initialFile={new File(['name\nBea'], 'current.csv')} /></StrictMode>);
    await waitFor(() => expect(api.createFromFile).toHaveBeenCalledTimes(2));
    expect(retiredSignal?.aborted).toBe(true);

    await act(async () => { stale.resolve(draft({ draft_id: 'stale-file', id: 'stale-file' })); await stale.promise; });
    expect(screen.queryByLabelText('Check rows')).not.toBeInTheDocument();
    await act(async () => { current.resolve(draft()); await current.promise; });
    expect(await screen.findByLabelText('Check rows')).toBeVisible();
  });

  it('uses the same intake for a replacement initial file and ignores its superseded discard', async () => {
    const api = mockApi();
    const oldDiscard = deferred<void>();
    vi.mocked(api.discard).mockImplementationOnce(() => oldDiscard.promise);
    vi.mocked(api.createFromFile).mockImplementation(async (_projectId, file) => draft({
      draft_id: file.name, id: file.name,
      source: { ...draft().source, filename: file.name },
    }));
    const props: ComponentProps<typeof TableImportFlow> = {
      api, projectId: 'project-1', destinationSheets: [],
      initialFile: new File(['name\nAda'], 'First.csv'),
      onContextChange: vi.fn(), registerCloseGuard: vi.fn(), onImported: vi.fn(),
      onDiscarded: vi.fn(), onError: vi.fn(), onUseMultipleFiles: vi.fn(),
      onUsePdfSplit: vi.fn(), onUseFollowTheMoney: vi.fn(),
    };
    const view = render(<TableImportFlow {...props} />);
    await screen.findByLabelText('Check rows');
    expect(api.createFromFile).toHaveBeenCalledTimes(1);
    view.rerender(<TableImportFlow {...props} initialFile={new File(['name\nBea'], 'Superseded.csv')} />);
    await waitFor(() => expect(api.discard).toHaveBeenCalledTimes(1));
    const discardedRequest = vi.mocked(api.discard).mock.calls[0][2]?.signal;

    view.rerender(<TableImportFlow {...props} initialFile={new File(['name\nCam'], 'Current.csv')} />);
    await waitFor(() => expect(api.createFromFile).toHaveBeenCalledTimes(2));
    expect(discardedRequest?.aborted).toBe(true);
    await act(async () => { oldDiscard.resolve(); await oldDiscard.promise; });
    expect(vi.mocked(api.createFromFile).mock.calls.map((call) => call[1].name)).toEqual(['First.csv', 'Current.csv']);
    expect(screen.getByLabelText('Check rows')).toBeVisible();
    expect(props.onError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    expect(await screen.findByRole('textbox', { name: 'Sheet name' })).toHaveValue('Current');
  });

  it('uses record ordinals when a displayed physical line follows a multiline record', async () => {
    const initial = draft({
      preview: {
        ...draft().preview!,
        head: [{
          role: 'header', record_ordinal: 2, physical_line_start: 3, physical_line_end: 3,
          cells: ['contributor_id'], hidden_cell_count: 0, issues: [],
        }],
      },
    });
    const api = mockApi(initial);
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: '3' }));

    await waitFor(() => expect(api.updateSettings).toHaveBeenCalledWith(
      'project-1', initial.draft_id, initial.revision,
      expect.objectContaining({ skip_rows_start: 1 }),
    ));
  });

  it('reopens a retained workbook by import ref and starts a new draft for its current sheet', async () => {
    const retained = draft({
      draft_id: 'import-ref-7', id: 'import-ref-7', state: 'committed',
      source: {
        ...draft().source, filename: 'workbook.xlsx', format: 'xlsx', can_rerun_workbook: true,
        sheets: [{ index: 0, name: 'January', hidden: false, empty: false }, { index: 1, name: 'February', hidden: false, empty: false }],
      },
      settings: {
        ...draft().settings!,
        requested: { ...draft().settings!.requested, worksheet: 'January' },
        resolved: { ...draft().settings!.resolved, kind: 'xlsx', delimiter: null, encoding: null, worksheet: 'January' },
      },
    });
    const next = draft({
      draft_id: 'rerun-draft-8', id: 'rerun-draft-8', state: 'ready',
      destination: destination('workbook-2'),
      source: retained.source,
      settings: retained.settings,
    });
    const api = mockApi(next);
    vi.mocked(api.get).mockResolvedValue(retained);
    vi.mocked(api.rerun).mockResolvedValue(next);

    renderFlow(api, { initialFile: null, initialRerunDraftId: retained.draft_id });

    expect(await screen.findByLabelText('Check rows')).toBeVisible();
    expect(api.get).toHaveBeenCalledWith('project-1', 'import-ref-7', expect.anything());
    expect(api.rerun).toHaveBeenCalledWith('project-1', 'import-ref-7', 'January', expect.anything());
    expect(screen.getByRole('combobox', { name: /Sheet/ })).toHaveValue('January');
    fireEvent.click(screen.getByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    expect(await screen.findByRole('textbox', { name: 'Sheet name' })).toHaveValue('workbook-2');
  });

  it('restarts a retained workbook rerun after Strict Mode cleanup and ignores the stale read', async () => {
    const retained = draft({
      draft_id: 'import-ref-strict', id: 'import-ref-strict', state: 'committed',
      source: {
        ...draft().source, filename: 'workbook.xlsx', format: 'xlsx', can_rerun_workbook: true,
        sheets: [{ index: 0, name: 'January', hidden: false, empty: false }],
      },
      settings: {
        ...draft().settings!,
        requested: { ...draft().settings!.requested, worksheet: 'January' },
        resolved: { ...draft().settings!.resolved, kind: 'xlsx', delimiter: null, encoding: null, worksheet: 'January' },
      },
    });
    const next = draft({ draft_id: 'rerun-strict', id: 'rerun-strict', source: retained.source, settings: retained.settings });
    const staleGet = deferred<TableImportDraft>();
    const currentGet = deferred<TableImportDraft>();
    const api = mockApi(next);
    vi.mocked(api.get).mockReset()
      .mockImplementationOnce(() => staleGet.promise)
      .mockImplementationOnce(() => currentGet.promise);
    vi.mocked(api.rerun).mockResolvedValue(next);

    renderFlow(api, { initialFile: null, initialRerunDraftId: retained.draft_id }, true);
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    await act(async () => { staleGet.resolve(retained); await staleGet.promise; });
    expect(api.rerun).not.toHaveBeenCalled();
    await act(async () => { currentGet.resolve(retained); await currentGet.promise; });

    expect(await screen.findByLabelText('Check rows')).toBeVisible();
    expect(api.rerun).toHaveBeenCalledTimes(1);
  });

  it('shows the inferred date order until the user chooses another order', async () => {
    const initial = draft({
      columns: [{
        ...draft().columns[0], target_type: 'date', suggested_type: 'date', ambiguous_date_order: true,
        date_order: null, inferred_date_order: 'day_first', needs_review: ['ambiguous_date_order'],
      }],
    });
    const api = mockApi(initial);
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));

    expect(await screen.findByRole('combobox', { name: 'Date order for contributor_id' })).toHaveValue('day_first');
  });

  it('lets an existing-sheet column match be changed to a new column', async () => {
    const api = mockApi();
    renderFlow(api, {
      destinationSheets: [
        { id: 8, name: 'Seed', rowCount: 2, columns: [{ id: 66, name: 'seed' }] },
        { id: 9, name: 'People', rowCount: 4, columns: [{ id: 77, name: 'contributor_id' }] },
      ],
      preferredDestinationSheetId: 9,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue →' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Add to an existing sheet/ }));

    expect(screen.getByRole('combobox', { name: 'Existing sheet' })).toHaveValue('9');
    const mapping = await screen.findByRole('combobox', { name: 'Map contributor_id' });
    expect(mapping).toHaveValue('existing:77');
    expect(within(mapping).getByRole('option', { name: '+ New column' })).toBeVisible();
    fireEvent.change(mapping, { target: { value: 'new' } });
    await waitFor(() => expect(api.updateDestination).toHaveBeenLastCalledWith(
      'project-1', expect.any(String), expect.any(Number),
      expect.objectContaining({ kind: 'existing', sheet_id: 9 }),
      [{ source_index: 0, target: { kind: 'new', name: 'contributor_id' } }],
      expect.anything(),
    ));
  });

  it('selects the shown range between a checked column and a shift-clicked column', async () => {
    const baseColumn = draft().columns[0];
    const columns = ['first', 'second', 'third'].map((name, source_index) => ({ ...baseColumn, source_index, name, original_name: name }));
    const api = mockApi(draft({ columns }));
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));

    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox', { name: 'Select first' }));
    const third = screen.getByRole('checkbox', { name: 'Select third' });
    await user.keyboard('{Shift>}');
    await user.click(third);
    await user.keyboard('{/Shift}');

    expect(screen.getByText('3 columns selected')).toBeVisible();
  });

  it('shows generated column names when the first row is data', async () => {
    const initial = draft({
      settings: { ...draft().settings!, requested: { ...draft().settings!.requested, first_row_is_header: false } },
      preview: {
        ...draft().preview!,
        columns: [
          { index: 0, name: 'column 1', original_name: null, name_status: 'missing' },
          { index: 1, name: 'column 2', original_name: null, name_status: 'missing' },
        ],
        head: [{ role: 'data', record_ordinal: 1, physical_line_start: 1, physical_line_end: 1, cells: ['Ada', '42'], hidden_cell_count: 0, issues: [] }],
      },
    });
    renderFlow(mockApi(initial));

    const names = await screen.findByRole('row', { name: 'Generated column names' });
    expect(names).toHaveTextContent('column 1');
    expect(names).toHaveTextContent('column 2');
    expect(within(names).queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows width mismatches in the row tag, preview cells, and exact status copy', () => {
    const current = draft({
      settings: {
        ...draft().settings!,
        resolved: { ...draft().settings!.resolved, encoding: 'cp1252' },
      },
      preview: {
        ...draft().preview!,
        columns: [
          { index: 0, name: 'name', original_name: 'name', name_status: 'original' },
          { index: 1, name: 'amount', original_name: 'amount', name_status: 'original' },
          { index: 2, name: 'date', original_name: 'date', name_status: 'original' },
        ],
        expected_values: 3,
        head: [
          { role: 'header', record_ordinal: 1, physical_line_start: 1, physical_line_end: 1, cells: ['name', 'amount', 'date'], hidden_cell_count: 0, issues: [] },
          { role: 'data', record_ordinal: 2, physical_line_start: 2, physical_line_end: 2, cells: ['Málaga', '1.234', '19/10/2026', 'unexpected', 'also unexpected'], hidden_cell_count: 0, issues: [{ code: 'extra_values', message: 'extra', original_values: ['unexpected', 'also unexpected'], count: 1 }] },
          { role: 'data', record_ordinal: 3, physical_line_start: 3, physical_line_end: 3, cells: ['Madrid'], hidden_cell_count: 0, issues: [{ code: 'missing_values', message: 'missing', original_values: [], count: 1 }] },
        ],
        notice: { kind: 'some_wrong_width', count: 2, common_values: 3, expected_values: 3, encoding: null },
      },
    });
    render(<CheckRowsStep draft={current} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onSettings={vi.fn()} />);

    expect(screen.getByText('+2 values')).toBeVisible();
    expect(screen.getByText('−2 values')).toBeVisible();
    expect(screen.getByText('unexpected')).toHaveAttribute('data-extra', 'true');
    expect(screen.getByText('also unexpected')).toHaveAttribute('data-extra', 'true');
    expect(screen.getAllByText('extra values')).toHaveLength(1);
    const missingRow = screen.getByRole('button', { name: '3' }).closest('tr')!;
    expect(missingRow.querySelectorAll('td[data-extra="true"]')).toHaveLength(0);
    expect(screen.getByText('2 lines don’t have 3 values. They will be imported and listed in Errors.')).toBeVisible();
    expect(screen.getAllByText('Windows-1252').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Málaga →/)).not.toBeInTheDocument();
  });

  it('includes hidden source cells when labeling a wide missing row', () => {
    const base = draft();
    const columns = Array.from({ length: 8 }, (_, index) => ({ index, name: `column ${index + 1}`, original_name: `column ${index + 1}`, name_status: 'original' as const }));
    const current = draft({
      preview: {
        ...base.preview!,
        columns,
        expected_values: 10,
        head: [{
          role: 'data', record_ordinal: 2, physical_line_start: 2, physical_line_end: 2,
          cells: Array.from({ length: 8 }, (_, index) => `value ${index + 1}`),
          hidden_cell_count: 1,
          issues: [{ code: 'missing_values', message: 'missing', original_values: [], count: 1 }],
        }],
      },
    });
    render(<CheckRowsStep draft={current} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onSettings={vi.fn()} />);

    expect(screen.getByText('−1 values')).toBeVisible();
  });

  it('uses count copy when the only mismatched line is outside the bounded preview', () => {
    const base = draft();
    const current = draft({
      preview: {
        ...base.preview!,
        notice: { kind: 'some_wrong_width', count: 1, common_values: 1, expected_values: 1, encoding: null },
      },
    });
    render(<CheckRowsStep draft={current} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onSettings={vi.fn()} />);

    expect(screen.getByText('1 line doesn’t have 1 values. It will be imported and listed in Errors.')).toBeVisible();
  });

  it('shows lossy and invalid samples with their originals and keeps date order in the note cell', () => {
    const base = draft().columns[0];
    const columns = [
      {
        ...base, source_index: 0, name: 'id', target_type: 'integer' as const,
        needs_review: ['leading_zeros' as const, 'invalid_values' as const],
        samples: [
          { original: '00104', value: 104, display: '104', outcome: 'changed' as const },
          { original: 'N/A', value: null, display: '', outcome: 'invalid' as const },
        ],
        conversion_counts: { ...base.conversion_counts, leading_zero_loss: 1, invalid: 1 },
      },
      {
        ...base, source_index: 1, name: 'code', original_name: 'code', target_type: 'text' as const,
        needs_review: ['leading_zeros' as const], samples: [{ original: '00104', value: '00104', display: '00104', outcome: 'unchanged' as const }],
      },
      {
        ...base, source_index: 2, name: 'date', original_name: 'date', target_type: 'date' as const,
        ambiguous_date_order: true, inferred_date_order: 'month_first' as const, needs_review: ['ambiguous_date_order' as const],
        samples: [{ original: '03/04/2024', value: '2024-03-04', display: '2024-03-04', outcome: 'unchanged' as const }],
      },
    ];
    render(<ColumnsStep draft={draft({ columns })} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onColumns={vi.fn()} />);

    expect(screen.getByText('00104 → 104')).toHaveAttribute('data-outcome', 'changed');
    expect(screen.getByText('N/A → blank')).toHaveAttribute('data-outcome', 'invalid');
    expect(screen.getByText('1 value loses leading zeros')).toBeVisible();
    const codeRow = screen.getByText('code').closest<HTMLElement>('[role="row"]')!;
    expect(within(codeRow).getByText('All fit')).toHaveAttribute('data-tone', 'success');
    const dateRow = screen.getByText('date').closest<HTMLElement>('[role="row"]')!;
    expect(within(dateRow).getByText('Mar 4, 2024')).toBeVisible();
    expect(within(dateRow).getByRole('combobox', { name: 'Date order for date' }).closest('[role="cell"]')).toHaveClass('table-import-column-note');
  });

  it('keeps five samples and conversion outcomes, with an accessible disclosure for long values', () => {
    const base = draft().columns[0];
    const longOriginal = 'An imported description '.repeat(30).trim();
    const samples = ['15153728226', '155661450046', '54.863', 'Line one\nLine two', longOriginal].map((original) => ({ original, value: null, display: '', outcome: 'invalid' as const }));
    render(<ColumnsStep draft={draft({ columns: [{ ...base, name: 'amount', target_type: 'integer', samples }] })} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onColumns={vi.fn()} />);

    expect(screen.getByText('15153728226 → blank')).toBeVisible();
    expect(screen.getByText('155661450046 → blank')).toBeVisible();
    expect(screen.getByText('54.863 → blank')).toBeVisible();
    expect(screen.getByText('Line one ↵ Line two → blank')).toBeVisible();
    const toggle = screen.getByRole('button', { name: 'Show full values for amount' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(`${longOriginal} → blank`)).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(`${longOriginal} → blank`)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Show less for amount' }));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(`${longOriginal} → blank`)).not.toBeInTheDocument();
  });

  it('labels oversized samples as source excerpts and preserves the exact invalid outcome', () => {
    const base = draft().columns[0];
    const excerpt = '1234567890'.repeat(25) + '123456';
    const samples = [{ original: excerpt, value: null, display: excerpt, outcome: 'invalid' as const, truncated: true, original_length: 2_000_000 }];
    render(<ColumnsStep draft={draft({ columns: [{ ...base, name: 'amount', target_type: 'integer', samples }] })} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onColumns={vi.fn()} />);

    expect(screen.queryByRole('button', { name: 'Show full values for amount' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show more for amount' }));
    expect(screen.getByText('Source excerpt · 2,000,000 characters')).toBeVisible();
    expect(screen.getByText('Long samples show source excerpts. Conversion checks and import use the full values.')).toBeVisible();
    expect(screen.getByText(`${excerpt}… → blank`)).toBeVisible();
  });

  it('identifies first-row-only previews for large files', () => {
    const base = draft();
    render(<CheckRowsStep draft={draft({ preview: { ...base.preview!, tail_omitted: true } })} busy={false} onBack={vi.fn()} onContinue={vi.fn()} onSettings={vi.fn()} />);
    expect(screen.getByText('First rows · final rows omitted for large files', { exact: false })).toBeVisible();
    expect(screen.queryByText('Start and end of the file', { exact: false })).not.toBeInTheDocument();
  });

  it('offers dedup keys only for mappings into existing columns', () => {
    const base = draft();
    const columns = [
      { ...base.columns[0], source_index: 0, name: 'matched', original_name: 'matched' },
      { ...base.columns[0], source_index: 1, name: 'new_value', original_name: 'new_value' },
    ];
    const current = draft({
      columns,
      destination: {
        configuration: { kind: 'existing', sheet_id: 9 },
        mappings: [
          { source_index: 0, source_name: 'matched', source_type: 'text', target: { kind: 'existing', column_id: 77 }, match: 'matched', detail: null },
          { source_index: 1, source_name: 'new_value', source_type: 'text', target: { kind: 'new', name: 'new_value' }, match: 'new', detail: null },
        ],
        dedup: { enabled: false, key_source_index: null },
        comparison: { state: 'ready', matched_columns: 1, new_columns: 1, type_clashes: 0, duplicate_rows: null, import_rows: 2, complete: true, error: null },
      },
    });
    const onDestination = vi.fn();
    render(<ImportTableStep draft={current} destination={{ kind: 'existing', sheet_id: 9 }} destinationSheets={[{ id: 9, name: 'People', rowCount: 4, columns: [{ id: 77, name: 'matched' }] }]} busy={false} onBack={vi.fn()} onCommit={vi.fn()} onDestination={onDestination} />);

    const keySelect = screen.getByRole('combobox', { name: 'Duplicate key' });
    expect(within(keySelect).getByRole('option', { name: 'matched' })).toBeVisible();
    expect(within(keySelect).queryByRole('option', { name: 'new_value' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Skip rows already/ }));
    expect(onDestination).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ dedup: { enabled: true, key_source_index: 0 } }));

    fireEvent.change(screen.getByRole('combobox', { name: 'Map matched' }), { target: { value: 'new' } });
    expect(onDestination).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ dedup: { enabled: false, key_source_index: null } }));
  });

  it('offers an explicit new-column action for a type clash and counts new columns in the summary', () => {
    const current = draft({
      destination: {
        configuration: { kind: 'existing', sheet_id: 9 },
        mappings: [{
          source_index: 0, source_name: 'amount', source_type: 'text',
          target: { kind: 'existing', column_id: 77 }, match: 'type_clash', detail: 'Sheet column is Integer.',
        }],
        dedup: { enabled: false, key_source_index: null },
        comparison: { state: 'ready', matched_columns: 0, new_columns: 0, type_clashes: 1, duplicate_rows: null, import_rows: 2, complete: true, error: null },
      },
    });
    const onDestination = vi.fn();
    const view = render(<ImportTableStep draft={current} destination={{ kind: 'existing', sheet_id: 9 }} destinationSheets={[{ id: 9, name: 'People', rowCount: 4, columns: [{ id: 77, name: 'amount' }] }]} busy={false} onBack={vi.fn()} onCommit={vi.fn()} onDestination={onDestination} />);

    expect(screen.getByText('Sheet column is Integer.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Add as new Text column' }));
    expect(onDestination).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      mappings: [expect.objectContaining({ source_index: 0, target: { kind: 'new', name: 'amount' } })],
    }));

    view.rerender(<ImportTableStep draft={{ ...current, destination: { ...current.destination!, mappings: [{ ...current.destination!.mappings[0], target: { kind: 'new', name: 'amount 2' }, match: 'new' }], comparison: { ...current.destination!.comparison, new_columns: 1, type_clashes: 0 } } }} destination={{ kind: 'existing', sheet_id: 9 }} destinationSheets={[{ id: 9, name: 'People', rowCount: 4, columns: [{ id: 77, name: 'amount' }] }]} busy={false} onBack={vi.fn()} onCommit={vi.fn()} onDestination={onDestination} />);
    expect(screen.getByText('1 new column added')).toBeVisible();
  });

  it('names columns whose original values will be listed in Errors', () => {
    const base = draft();
    const current = draft({
      columns: [{ ...base.columns[0], name: 'amount', conversion_counts: { ...base.columns[0].conversion_counts, invalid: 2 } }],
      can_commit: true,
      commit_blocked_reason: null,
    });
    render(<ImportTableStep draft={current} destination={{ kind: 'new', sheet_name: 'Amounts' }} destinationSheets={[]} busy={false} onBack={vi.fn()} onCommit={vi.fn()} onDestination={vi.fn()} />);

    expect(screen.getByText('amount; originals listed in Errors')).toBeVisible();
  });

  it.each([
    { nextType: 'text' as const, included: true },
    { nextType: 'omit' as const, included: false },
  ])('clears date_order when switching a date column to $nextType', async ({ nextType, included }) => {
    const base = draft().columns[0];
    const initial = draft({
      columns: [{
        ...base,
        source_index: 0,
        name: 'filed_on',
        original_name: 'filed_on',
        target_type: 'date',
        suggested_type: 'date',
        date_order: 'day_first',
        inferred_date_order: 'day_first',
      }],
    });
    const api = mockApi(initial);
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));

    fireEvent.change(await screen.findByRole('combobox', { name: 'Type for filed_on' }), { target: { value: nextType } });

    await waitFor(() => expect(api.updateColumns).toHaveBeenCalledWith(
      'project-1',
      initial.draft_id,
      initial.revision,
      [{ source_index: 0, included, target_type: nextType, date_order: null }],
    ));
  });

  it.each([
    { action: 'Apply' as const, targetType: 'text' as const, included: true },
    { action: 'Leave out' as const, targetType: 'omit' as const, included: false },
  ])('clears date_order when bulk-applying $targetType to a selected date column', async ({ action, targetType, included }) => {
    const base = draft().columns[0];
    const initial = draft({
      columns: [{
        ...base,
        source_index: 0,
        name: 'filed_on',
        original_name: 'filed_on',
        target_type: 'date',
        suggested_type: 'date',
        date_order: 'month_first',
        inferred_date_order: 'month_first',
      }],
    });
    const api = mockApi(initial);
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select filed_on' }));
    fireEvent.click(screen.getByRole('button', { name: action }));

    await waitFor(() => expect(api.updateColumns).toHaveBeenCalledWith(
      'project-1',
      initial.draft_id,
      initial.revision,
      [{ source_index: 0, included, target_type: targetType, date_order: null }],
    ));
  });

  it('clears a stale date_order on an untouched non-temporal column when editing another column', async () => {
    const base = draft().columns[0];
    const initial = draft({
      columns: [
        {
          ...base,
          source_index: 0,
          name: 'notes',
          original_name: 'notes',
          target_type: 'text',
          suggested_type: 'text',
          date_order: 'month_first',
          ambiguous_date_order: true,
        },
        {
          ...base,
          source_index: 1,
          name: 'amount',
          original_name: 'amount',
          target_type: 'number',
          suggested_type: 'number',
          date_order: null,
        },
      ],
    });
    const api = mockApi(initial);
    renderFlow(api);
    fireEvent.click(await screen.findByRole('button', { name: 'Columns →' }));

    fireEvent.change(await screen.findByRole('combobox', { name: 'Type for amount' }), { target: { value: 'integer' } });

    await waitFor(() => expect(api.updateColumns).toHaveBeenCalledWith(
      'project-1',
      initial.draft_id,
      initial.revision,
      [
        { source_index: 0, included: true, target_type: 'text', date_order: null },
        { source_index: 1, included: true, target_type: 'integer', date_order: null },
      ],
    ));
  });
});
