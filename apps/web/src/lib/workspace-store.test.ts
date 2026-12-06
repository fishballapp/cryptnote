import { createEmptyDocument, type EntryKeys } from '@cryptnote/crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { useWorkspaceStore } from './workspace-store.ts';

/** Pinned timestamp: 2026-06-15T12:00:00.000Z. */
const TEST_NOW = 1_781_524_800_000;

const makeTestKeys = async (entryId: string): Promise<EntryKeys> => ({
  entryId,
  contentKey: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]),
});

describe('useWorkspaceStore', () => {
  beforeEach(() => {
    useWorkspaceStore.getState().clearEntry();
    if (useWorkspaceStore.getState().isTitleMasked) {
      useWorkspaceStore.getState().toggleTitleMasked();
    }
  });

  it('keeps local edits and attaches keys without conflict when a brand-new title loads', async () => {
    const keys = await makeTestKeys('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    const store = useWorkspaceStore.getState();
    store.setTitle('brand-new');
    store.editTab({ kind: 'note', content: 'typed before load' });
    store.applyLoaded({
      keys,
      document: createEmptyDocument(),
      version: null,
      updatedAt: null,
    });

    const next = useWorkspaceStore.getState();
    expect(next.keys).toBe(keys);
    expect(next.document.tabs[0]).toEqual({ kind: 'note', content: 'typed before load' });
    expect(next.isDirty).toBe(true);
    expect(next.isServerAhead).toBe(false);
    expect(next.savedVersion).toBeNull();
  });

  it('keeps isDirty set when newer edits landed while a save was in flight', () => {
    const store = useWorkspaceStore.getState();
    store.setTitle('active-draft');
    store.editTab({ kind: 'note', content: 'mid-save edit' });

    store.applySaved({ version: 2, updatedAt: TEST_NOW, shouldClearDirty: false });
    expect(useWorkspaceStore.getState()).toMatchObject({
      syncStatus: 'saved',
      savedVersion: 2,
      remoteVersion: 2,
      isDirty: true,
      isServerAhead: false,
    });

    store.applySaved({ version: 3, updatedAt: TEST_NOW + 1_000, shouldClearDirty: true });
    expect(useWorkspaceStore.getState()).toMatchObject({
      savedVersion: 3,
      isDirty: false,
    });
  });

  it('keeps split-pane tabs distinct and exits split mode below two tabs', async () => {
    const keys = await makeTestKeys('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    const store = useWorkspaceStore.getState();
    store.setTitle('split-entry');

    store.toggleSplitMode();
    expect(useWorkspaceStore.getState()).toMatchObject({ isSplitMode: false, splitTab: null });

    store.addEntryTab('code');
    store.toggleSplitMode();
    expect(useWorkspaceStore.getState()).toMatchObject({
      isSplitMode: true,
      activeTab: 'code',
      splitTab: 'note',
    });

    // Setting splitTab equal to activeTab is ignored; focusing splitTab flips it to the alternate.
    store.setSplitTab('code');
    expect(useWorkspaceStore.getState().splitTab).toBe('note');
    store.setActiveTab('note');
    expect(useWorkspaceStore.getState()).toMatchObject({ activeTab: 'note', splitTab: 'code' });

    // Force-replacing with a 1-tab remote document clears dirty/conflict and exits split mode.
    store.markServerAhead(5);
    store.applyLoaded({
      keys,
      document: { v: 1, tabs: [{ kind: 'checklist', items: [] }] },
      version: 5,
      updatedAt: TEST_NOW,
      forceReplace: true,
    });
    expect(useWorkspaceStore.getState()).toMatchObject({
      activeTab: 'checklist',
      splitTab: null,
      isSplitMode: false,
      isDirty: false,
      isServerAhead: false,
      savedVersion: 5,
    });
  });

  it('preserves title masking preference across clearEntry', () => {
    const store = useWorkspaceStore.getState();
    store.toggleTitleMasked();
    store.setTitle('sensitive-title');
    store.clearEntry();

    expect(useWorkspaceStore.getState()).toMatchObject({
      title: '',
      isTitleMasked: true,
    });
  });
});
