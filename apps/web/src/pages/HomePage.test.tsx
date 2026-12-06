import 'temporal-polyfill/global';
import {
  createEmptyDocument,
  deriveEntryKeys,
  openEntry,
  sealEntry,
  updateTab,
} from '@cryptnote/crypto';
import { RegistryProvider } from '@effect/atom-react';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '../components/ui/Primitives.tsx';
import { useWorkspaceStore } from '../lib/workspace-store.ts';
import { HomePage } from './HomePage.tsx';

/** Pinned starting instant: 2026-06-15T12:00:00.000Z. */
const TEST_NOW = 1_781_524_800_000;
const TITLE_LOAD_DEBOUNCE_MS = 320;
const AUTOSAVE_DEBOUNCE_MS = 1000;
const POLL_INTERVAL_MS = 10_000;

const renderHome = () =>
  render(
    <RegistryProvider>
      <TooltipProvider>
        <HomePage />
      </TooltipProvider>
    </RegistryProvider>,
  );

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const requestUrl = (input: RequestInfo | URL): string => {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
};

const requestBodyText = async (input: RequestInfo | URL, init?: RequestInit): Promise<string> => {
  if (init?.body !== undefined && init.body !== null) {
    return new Response(init.body).text();
  }
  if (input instanceof Request) return input.text();
  return '';
};

const waitForStore = (
  predicate: (state: ReturnType<typeof useWorkspaceStore.getState>) => boolean,
): Promise<void> => {
  if (predicate(useWorkspaceStore.getState())) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const unsubscribe = useWorkspaceStore.subscribe(state => {
    if (!predicate(state)) return;
    unsubscribe();
    resolve();
  });
  return promise;
};

const defaultFetch: typeof fetch = async input => {
  const url = requestUrl(input);
  if (url.includes('/status')) {
    return jsonResponse({ exists: false, version: null, updatedAt: null });
  }
  return jsonResponse({ entry: null });
};

const setupUser = () => userEvent.setup({ advanceTimers: ms => vi.advanceTimersByTime(ms) });

describe('CryptNote workspace UI', () => {
  let activeFetch: typeof fetch = defaultFetch;

  beforeAll(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn((...args: Parameters<typeof fetch>) => activeFetch(...args)),
    );
    // Testing Library's asyncWrapper checks global `jest` to flush its internal macrotask under fake timers.
    vi.stubGlobal('jest', {
      advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms),
    });
  });

  beforeEach(() => {
    vi.useFakeTimers({ now: TEST_NOW });
    useWorkspaceStore.getState().clearEntry();
    if (useWorkspaceStore.getState().isTitleMasked) {
      useWorkspaceStore.getState().toggleTitleMasked();
    }
    activeFetch = defaultFetch;
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('masks and unmasks the title input via the eye toggle without putting it in the URL', async () => {
    const user = setupUser();
    renderHome();

    const titleInput = screen.getByLabelText('Entry title (case-sensitive)') as HTMLInputElement;
    await user.type(titleInput, 'MySecretTitle');
    expect(titleInput.type).toBe('text');
    expect(window.location.href).not.toContain('MySecretTitle');

    await user.click(screen.getByRole('button', { name: 'Mask title' }));
    expect(titleInput.type).toBe('password');

    await user.click(screen.getByRole('button', { name: 'Show title' }));
    expect(titleInput.type).toBe('text');
  });

  it('defaults to Note tab, adds each tab kind at most once, and edits checklist and bookmarks', async () => {
    const user = setupUser();
    renderHome();

    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'project-alpha');
    expect(screen.getByRole('tab', { name: 'Note' }).getAttribute('aria-selected')).toBe('true');

    await user.click(screen.getByRole('button', { name: 'Add tab' }));
    await user.click(await screen.findByRole('menuitem', { name: /Checklist/i }));
    expect(screen.getByRole('tab', { name: /Checklist/i }).getAttribute('aria-selected')).toBe(
      'true',
    );

    const itemInput = screen.getByLabelText('New checklist item');
    await user.type(itemInput, 'Verify zero-knowledge crypto{Enter}');
    expect((screen.getByLabelText('Checklist item 1') as HTMLInputElement).value).toBe(
      'Verify zero-knowledge crypto',
    );

    // Checklist must not appear in the Add tab menu once added.
    await user.click(screen.getByRole('button', { name: 'Add tab' }));
    const bookmarksItem = await screen.findByRole('menuitem', { name: /Bookmarks/i });
    expect(screen.queryByRole('menuitem', { name: /Checklist/i })).toBeNull();

    await user.click(bookmarksItem);
    await user.type(screen.getByLabelText('Bookmark URL'), 'cryptnote.fsh.ba');
    await user.click(screen.getByRole('button', { name: 'Add link' }));
    const bookmarkLink = screen.getByRole('link', { name: /cryptnote\.fsh\.ba/i });
    expect(bookmarkLink.getAttribute('href')).toBe('https://cryptnote.fsh.ba/');
    expect(bookmarkLink.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('warns and pauses autosave when encrypted content exceeds 256 KB', async () => {
    const user = setupUser();
    const writeUrls: string[] = [];
    activeFetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'PUT' || url.includes('/challenge')) {
        writeUrls.push(url);
      }
      return defaultFetch(input, init);
    };

    renderHome();
    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'size-check');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TITLE_LOAD_DEBOUNCE_MS);
      await waitForStore(state => state.keys !== null);
    });

    act(() => {
      useWorkspaceStore.getState().editTab({ kind: 'note', content: 'a'.repeat(210_000) });
    });

    const alertText = screen.getByRole('alert').textContent ?? '';
    expect(alertText).toMatch(/trim/i);
    expect(alertText).toContain('256 KB');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS * 2);
    });
    expect(writeUrls).toEqual([]);
  });

  it('shows a refresh banner when background polling detects a newer remote version', async () => {
    const user = setupUser();
    const keys = await deriveEntryKeys('sync-test');
    const sealedV1 = await sealEntry(
      keys,
      updateTab(createEmptyDocument(), { kind: 'note', content: 'version one' }),
    );
    let remoteVersion = 1;

    activeFetch = async input => {
      const url = requestUrl(input);
      if (url.includes('/status')) {
        return jsonResponse({
          exists: true,
          version: remoteVersion,
          updatedAt: TEST_NOW + POLL_INTERVAL_MS,
        });
      }
      if (url.includes(keys.entryId)) {
        return jsonResponse({
          entry: {
            id: keys.entryId,
            ciphertext: sealedV1.ciphertext,
            version: 1,
            updatedAt: TEST_NOW,
          },
        });
      }
      return defaultFetch(input);
    };

    renderHome();
    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'sync-test');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TITLE_LOAD_DEBOUNCE_MS);
      await waitForStore(state => state.savedVersion === 1);
    });

    remoteVersion = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
      await waitForStore(state => state.isServerAhead);
    });

    expect(useWorkspaceStore.getState().remoteVersion).toBe(2);
    expect(screen.getByRole('alert').textContent).toMatch(/newer encrypted version/i);
    expect(screen.getByRole('button', { name: 'Load newer version' })).not.toBeNull();
  });

  it('asks for confirmation before discarding unsaved edits when clicking header Refresh', async () => {
    const user = setupUser();
    renderHome();

    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'dirty-refresh');
    act(() => {
      useWorkspaceStore.getState().editTab({ kind: 'note', content: 'Local unsaved draft' });
      useWorkspaceStore.getState().markServerAhead(2);
    });

    await user.click(screen.getByRole('button', { name: 'Refresh entry' }));
    expect(screen.getByRole('heading', { name: 'Replace unsaved edits?' })).not.toBeNull();
    expect(useWorkspaceStore.getState().document.tabs[0]).toEqual({
      kind: 'note',
      content: 'Local unsaved draft',
    });
  });

  it('retries an initial entry load when clicking Retry on a load error', async () => {
    const user = setupUser();
    let shouldFail = true;
    activeFetch = async input => {
      const url = requestUrl(input);
      if (shouldFail && !url.includes('/status')) {
        throw new Error('Offline');
      }
      return defaultFetch(input);
    };

    renderHome();
    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'retry-load-test');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TITLE_LOAD_DEBOUNCE_MS);
      await waitForStore(state => state.syncStatus === 'error');
    });

    expect(screen.getByRole('alert').textContent).toMatch(/could not load/i);
    expect(useWorkspaceStore.getState().keys).toBeNull();

    shouldFail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => {
      await waitForStore(state => state.keys !== null);
    });

    expect(useWorkspaceStore.getState().errorMessage).toBeNull();
    expect(useWorkspaceStore.getState().errorKind).toBeNull();
  });

  it('drops a stale load from an earlier title without leaking keys or content into the new title', async () => {
    const user = setupUser();
    const [keysA, keysB] = await Promise.all([
      deriveEntryKeys('title-a'),
      deriveEntryKeys('title-b'),
    ]);
    const sealedA = await sealEntry(
      keysA,
      updateTab(createEmptyDocument(), { kind: 'note', content: 'From title A' }),
    );
    const titleAStarted = Promise.withResolvers<void>();
    const titleARelease = Promise.withResolvers<void>();
    const titleBStarted = Promise.withResolvers<void>();
    const titleBRelease = Promise.withResolvers<void>();

    activeFetch = async input => {
      const url = requestUrl(input);
      if (url.includes(keysA.entryId) && !url.includes('/status')) {
        titleAStarted.resolve();
        await titleARelease.promise;
        return jsonResponse({
          entry: {
            id: keysA.entryId,
            ciphertext: sealedA.ciphertext,
            version: 1,
            updatedAt: TEST_NOW,
          },
        });
      }
      if (url.includes(keysB.entryId) && !url.includes('/status')) {
        titleBStarted.resolve();
        await titleBRelease.promise;
        return jsonResponse({ entry: null });
      }
      return defaultFetch(input);
    };

    const titleADecrypted = Promise.withResolvers<void>();
    const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    const decryptSpy = vi.spyOn(crypto.subtle, 'decrypt').mockImplementation((...args) => {
      const result = realDecrypt(...args);
      void result.finally(() => titleADecrypted.resolve());
      return result;
    });

    const seenEntryIds: string[] = [];
    const seenContents: string[] = [];
    let unsubscribe: (() => void) | undefined;

    try {
      renderHome();
      const input = screen.getByLabelText('Entry title (case-sensitive)');
      await user.type(input, 'title-a');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TITLE_LOAD_DEBOUNCE_MS);
        await titleAStarted.promise;
      });

      await user.clear(input);
      await user.type(input, 'title-b');

      unsubscribe = useWorkspaceStore.subscribe(state => {
        if (state.keys !== null) seenEntryIds.push(state.keys.entryId);
        const firstTab = state.document.tabs[0];
        if (firstTab?.kind === 'note') seenContents.push(firstTab.content);
      });

      // Release stale title-a while title-b is still debouncing, then wait until title-b's fetch starts.
      titleARelease.resolve();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TITLE_LOAD_DEBOUNCE_MS);
        await titleBStarted.promise;
      });

      // While title-b is still pending, stale title-a must not have attached keys or content.
      expect(useWorkspaceStore.getState().keys).toBeNull();
      expect(useWorkspaceStore.getState().document.tabs[0]).toEqual({ kind: 'note', content: '' });

      titleBRelease.resolve();
      await act(async () => {
        await waitForStore(state => state.keys?.entryId === keysB.entryId);
        // Wait for title-a's async decrypt and continuation to settle before unsubscribing.
        await titleADecrypted.promise;
        await Promise.resolve();
        await Promise.resolve();
      });
    } finally {
      titleARelease.resolve();
      titleBRelease.resolve();
      decryptSpy.mockRestore();
      unsubscribe?.();
    }

    expect(seenEntryIds).not.toContain(keysA.entryId);
    expect(seenContents).not.toContain('From title A');
  });

  it('preserves local edits made during initial load and lets Keep mine override remote version', async () => {
    const user = setupUser();
    const keys = await deriveEntryKeys('existing-entry');
    const serverDoc = updateTab(createEmptyDocument(), { kind: 'note', content: 'Server version' });
    const sealedServer = await sealEntry(keys, serverDoc);
    const loadStarted = Promise.withResolvers<void>();
    const loadRelease = Promise.withResolvers<void>();
    let capturedSaveBody: { expectedVersion: number | null; ciphertext: string } | null = null;

    activeFetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (url.includes('/challenge') && method === 'POST') {
        return jsonResponse({
          nonce: '0123456789abcdef0123456789abcdef',
          difficulty: 1,
          expiresAt: TEST_NOW + 30_000,
        });
      }
      if (url.includes(keys.entryId) && method === 'PUT') {
        const parsed = JSON.parse(await requestBodyText(input, init)) as {
          expectedVersion: number | null;
          ciphertext: string;
        };
        capturedSaveBody = parsed;
        return jsonResponse({
          id: keys.entryId,
          version: 4,
          updatedAt: TEST_NOW + 1_000,
          encryptedBytes: new TextEncoder().encode(parsed.ciphertext).byteLength,
        });
      }
      if (url.includes(keys.entryId) && !url.includes('/status')) {
        loadStarted.resolve();
        await loadRelease.promise;
        return jsonResponse({
          entry: {
            id: keys.entryId,
            ciphertext: sealedServer.ciphertext,
            version: 3,
            updatedAt: TEST_NOW,
          },
        });
      }
      return defaultFetch(input, init);
    };

    renderHome();
    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'existing-entry');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TITLE_LOAD_DEBOUNCE_MS);
      await loadStarted.promise;
    });

    // User edits deterministically while the initial fetch is held open.
    act(() => {
      useWorkspaceStore.getState().editTab({ kind: 'note', content: 'My typed draft' });
    });
    loadRelease.resolve();
    await act(async () => {
      await waitForStore(state => state.isServerAhead);
    });

    expect(useWorkspaceStore.getState().savedVersion).toBeNull();
    expect(useWorkspaceStore.getState().remoteVersion).toBe(3);
    expect(useWorkspaceStore.getState().document.tabs[0]).toEqual({
      kind: 'note',
      content: 'My typed draft',
    });
    expect(screen.getByRole('button', { name: 'Load newer version' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    await act(async () => {
      await waitForStore(state => state.savedVersion === 4 || state.syncStatus === 'error');
    });

    expect(useWorkspaceStore.getState().errorMessage).toBeNull();
    expect(useWorkspaceStore.getState().savedVersion).toBe(4);

    expect(capturedSaveBody).not.toBeNull();
    expect(capturedSaveBody!.expectedVersion).toBe(3);
    expect(await openEntry(keys, capturedSaveBody!.ciphertext)).toEqual({
      v: 1,
      tabs: [{ kind: 'note', content: 'My typed draft' }],
    });
  });

  it('prompts before closing an entry with unflushable dirty edits', async () => {
    const user = setupUser();
    renderHome();

    await user.type(screen.getByLabelText('Entry title (case-sensitive)'), 'unsaved-close');
    act(() => {
      useWorkspaceStore.getState().editTab({ kind: 'note', content: 'a'.repeat(210_000) });
    });

    await user.click(screen.getByRole('button', { name: 'Close entry' }));
    expect(screen.getByRole('heading', { name: 'Discard unsaved edits?' })).not.toBeNull();
    expect(useWorkspaceStore.getState().title).toBe('unsaved-close');

    await user.click(screen.getByRole('button', { name: 'Discard and close' }));
    expect(useWorkspaceStore.getState().title).toBe('');
  });
});
