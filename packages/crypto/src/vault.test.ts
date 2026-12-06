import { fromBase64, sealed, toBase64, utf8, VaultError } from '@internal/zk-vault';
import { describe, expect, it } from 'vitest';
import {
  AES_GCM_OVERHEAD_BYTES,
  addTab,
  createEmptyDocument,
  estimateEncryptedBytes,
  MAX_ENCRYPTED_BYTES,
  updateTab,
} from './document.ts';
import { deriveEntryKeys, generatePrivateTitle, openEntry, sealEntry } from './vault.ts';

// Derived independently from the v1 schedule (PBKDF2-HMAC-SHA256 100_000 iters, salt
// "cryptnote-v1-kdf"; HKDF-SHA256 empty salt, info "cryptnote-v1-id" / "cryptnote-v1-content";
// AES-256-GCM with AAD ["cryptnote-v1", entryId]). Changing any parameter breaks stored entries.
const PINNED_TITLE = 'secret-folio';
const PINNED_ENTRY_ID = 'mCkTx8Vnjw1hkke8-3NLJOiI-Fbfz8obA2S7cM7WOtA';
const PINNED_V1_CIPHERTEXT =
  'AAECAwQFBgcICQoLSEezgrg7+M5Axoc/hFR+wVpQ2bUcrNw5OnJv1LyeGW/p9RuBOIUeWthEz8PZkB5YueWo9iDIFISJE4ztggzGpDW6pXtBdjnPWPCtZg==';

const flipByte = (ciphertext: string, index: number): string => {
  const raw = fromBase64(ciphertext, 'ciphertext');
  raw[index] = (raw[index] ?? 0) ^ 0x01;
  return toBase64(raw);
};

describe('CryptNote zero-knowledge vault', () => {
  it('matches the pinned v1 key schedule and opens a historical v1 ciphertext', async () => {
    const keys = await deriveEntryKeys(PINNED_TITLE);

    expect(keys.entryId).toBe(PINNED_ENTRY_ID);
    expect(keys.entryId).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(keys.contentKey.extractable).toBe(false);
    expect(await openEntry(keys, PINNED_V1_CIPHERTEXT)).toEqual({
      v: 1,
      tabs: [{ kind: 'note', content: 'pinned v1 entry' }],
    });
  });

  it('keeps titles exact without case folding, trimming, or Unicode normalization', async () => {
    const [base, upper, padded, nfc, nfd] = await Promise.all([
      deriveEntryKeys('secret-folio'),
      deriveEntryKeys('Secret-Folio'),
      deriveEntryKeys(' secret-folio '),
      deriveEntryKeys('caf\u00e9'),
      deriveEntryKeys('cafe\u0301'),
    ]);

    expect(base.entryId).not.toBe(upper.entryId);
    expect(base.entryId).not.toBe(padded.entryId);
    expect(nfc.entryId).not.toBe(nfd.entryId);
  });

  it('seals and opens multi-tab documents with a fresh IV and exact size estimation', async () => {
    const keys = await deriveEntryKeys('amber-falcon-quartz-0421');
    const document = updateTab(addTab(createEmptyDocument(), 'code'), {
      kind: 'code',
      language: 'typescript',
      content: 'const answer = 42;\n',
    });

    const firstSealed = await sealEntry(keys, document);
    const secondSealed = await sealEntry(keys, document);

    expect(firstSealed.ciphertext).not.toBe(secondSealed.ciphertext);
    expect(firstSealed.encryptedBytes).toBe(estimateEncryptedBytes(document));
    expect(await openEntry(keys, firstSealed.ciphertext)).toEqual(document);
    expect(await openEntry(keys, secondSealed.ciphertext)).toEqual(document);
  });

  it('rejects wrong title, AAD entry-ID substitution, and tampered IV or tag as unreadable', async () => {
    const [keysAlpha, keysBeta] = await Promise.all([
      deriveEntryKeys('entry-alpha'),
      deriveEntryKeys('entry-beta'),
    ]);
    const document = updateTab(createEmptyDocument(), { kind: 'note', content: 'private' });
    const sealedEntry = await sealEntry(keysAlpha, document);
    const rawLength = fromBase64(sealedEntry.ciphertext, 'ciphertext').length;

    await expect(openEntry(keysBeta, sealedEntry.ciphertext)).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'unreadable',
    );
    // Isolate AAD binding: reuse the genuine contentKey under a different entryId.
    await expect(
      openEntry(
        { entryId: keysBeta.entryId, contentKey: keysAlpha.contentKey },
        sealedEntry.ciphertext,
      ),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'unreadable',
    );
    await expect(openEntry(keysAlpha, flipByte(sealedEntry.ciphertext, 0))).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'unreadable',
    );
    await expect(
      openEntry(keysAlpha, flipByte(sealedEntry.ciphertext, rawLength - 1)),
    ).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'unreadable',
    );
  });

  it('rejects invalid base64, truncated envelopes, and invalid decrypted payloads as malformed', async () => {
    const keys = await deriveEntryKeys('malformed-entry');

    await expect(openEntry(keys, 'not!valid!base64')).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'malformed',
    );
    await expect(openEntry(keys, toBase64(new Uint8Array(12)))).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'malformed',
    );

    const iv = new Uint8Array(12);
    const encryptedInvalidDoc = new Uint8Array(
      await crypto.subtle.encrypt(
        {
          name: 'AES-GCM',
          iv,
          additionalData: utf8(JSON.stringify(['cryptnote-v1', keys.entryId])),
        },
        keys.contentKey,
        utf8(JSON.stringify({ v: 2, tabs: [] })),
      ),
    );
    await expect(openEntry(keys, sealed(iv, encryptedInvalidDoc))).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'malformed',
    );
  });

  it('rejects empty titles and enforces the exact 256 KiB encrypted ceiling', async () => {
    await expect(deriveEntryKeys('')).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'malformed',
    );

    const keys = await deriveEntryKeys('oversized-entry');
    const emptyNoteBytes = utf8('{"v":1,"tabs":[{"kind":"note","content":""}]}').byteLength;
    const maxPlaintextBytes = (MAX_ENCRYPTED_BYTES / 4) * 3 - AES_GCM_OVERHEAD_BYTES;

    const atCeiling = updateTab(createEmptyDocument(), {
      kind: 'note',
      content: 'x'.repeat(maxPlaintextBytes - emptyNoteBytes),
    });
    expect(estimateEncryptedBytes(atCeiling)).toBe(MAX_ENCRYPTED_BYTES);
    expect((await sealEntry(keys, atCeiling)).encryptedBytes).toBe(MAX_ENCRYPTED_BYTES);

    const overCeiling = updateTab(createEmptyDocument(), {
      kind: 'note',
      content: 'x'.repeat(maxPlaintextBytes - emptyNoteBytes + 1),
    });
    expect(estimateEncryptedBytes(overCeiling)).toBe(MAX_ENCRYPTED_BYTES + 4);
    await expect(sealEntry(keys, overCeiling)).rejects.toSatisfy(
      (error: unknown) => error instanceof VaultError && error.code === 'malformed',
    );
  });

  it('generates distinct high-entropy private titles', () => {
    const first = generatePrivateTitle();
    const second = generatePrivateTitle();
    expect(first).toMatch(
      /^[a-z]+-[a-z]+-[a-z]+-[a-z]+-[a-z]+-[0-9a-hjkmnp-tv-z]{5}-[0-9a-hjkmnp-tv-z]{5}$/u,
    );
    expect(first).not.toBe(second);
  });
});
