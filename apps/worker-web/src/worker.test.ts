import { MAX_SAVE_REQUEST_BYTES } from '@cryptnote/api';
import {
  addTab,
  createEmptyDocument,
  deriveEntryKeys,
  MAX_ENCRYPTED_BYTES,
  openEntry,
  POW_CONFIG,
  sealEntry,
  solvePow,
  updateTab,
} from '@cryptnote/crypto';
import { json } from '@internal/effect-worker/testing';
import * as Effect from 'effect/Effect';
import { describe, expect, it } from 'vitest';
import { clientKey } from './platform/rate-limits.ts';
import {
  MAX_DAILY_CREATE_BYTES_PER_IP,
  MAX_WRITES_PER_ENTRY_WINDOW,
  Notes,
} from './services/notes.ts';
import { jsonBody, TEST_NOW, testWorld } from './test-support.ts';

const DAY_MS = 86_400_000;

const solveFreshChallenge = async (
  api: (path: string, init?: RequestInit) => Promise<Response>,
) => {
  const challengeResponse = await json(await api('/api/v1/challenge', { method: 'POST' }));
  expect(challengeResponse.status).toBe(200);
  const { nonce, difficulty, expiresAt } = challengeResponse.body as {
    nonce: string;
    difficulty: number;
    expiresAt: number;
  };
  const solved = solvePow({ nonce, difficulty });
  if (solved === null) throw new Error('Expected PoW challenge to be solvable');
  return { nonce, difficulty, expiresAt, proof: solved.proof };
};

const putWithFreshPow = async (
  api: (path: string, init?: RequestInit) => Promise<Response>,
  entryId: string,
  ciphertext: string,
  expectedVersion: number | null,
) => {
  const pow = await solveFreshChallenge(api);
  return {
    pow,
    response: await json(
      await api(
        `/api/v1/notes/${entryId}`,
        jsonBody({
          ciphertext,
          expectedVersion,
          challengeNonce: pow.nonce,
          challengeProof: pow.proof,
        }),
      ),
    ),
  };
};

describe('CryptNote Worker API', () => {
  it('serves health check and returns null entry for an unknown ID', async () => {
    const { api } = testWorld();
    expect(await json(await api('/api/health'))).toEqual({
      status: 200,
      body: { name: 'cryptnote', status: 'ok' },
    });

    const keys = await deriveEntryKeys('brand-new-note');
    expect(await json(await api(`/api/v1/notes/${keys.entryId}`))).toEqual({
      status: 200,
      body: { entry: null },
    });
    expect(await json(await api(`/api/v1/notes/${keys.entryId}/status`))).toEqual({
      status: 200,
      body: { exists: false, version: null, updatedAt: null },
    });
  });

  it('round-trips a multi-tab encrypted entry, increments version, and rejects stale writes', async () => {
    const { api, advance } = testWorld();
    const keys = await deriveEntryKeys('CaseSensitive-Title-1');

    const docV1 = updateTab(addTab(createEmptyDocument(), 'checklist'), {
      kind: 'checklist',
      items: [{ id: 't1', text: 'Buy tea', isChecked: false }],
    });
    const sealedV1 = await sealEntry(keys, docV1);
    const firstSave = await putWithFreshPow(api, keys.entryId, sealedV1.ciphertext, null);
    expect(firstSave.pow.difficulty).toBe(POW_CONFIG.minDifficulty);
    expect(firstSave.response).toEqual({
      status: 200,
      body: {
        id: keys.entryId,
        version: 1,
        updatedAt: TEST_NOW,
        encryptedBytes: sealedV1.encryptedBytes,
      },
    });

    const fetched = await json(await api(`/api/v1/notes/${keys.entryId}`));
    expect(fetched.status).toBe(200);
    const { entry } = fetched.body as {
      entry: { id: string; ciphertext: string; version: number; updatedAt: number };
    };
    expect(entry).toMatchObject({ id: keys.entryId, version: 1, updatedAt: TEST_NOW });
    expect(await openEntry(keys, entry.ciphertext)).toEqual(docV1);

    expect(await json(await api(`/api/v1/notes/${keys.entryId}/status`))).toEqual({
      status: 200,
      body: { exists: true, version: 1, updatedAt: TEST_NOW },
    });

    advance(5_000);
    const updatedTimestamp = TEST_NOW + 5_000;
    const docV2 = updateTab(docV1, { kind: 'note', content: 'Updated note text' });
    const sealedV2 = await sealEntry(keys, docV2);
    const secondSave = await putWithFreshPow(api, keys.entryId, sealedV2.ciphertext, 1);
    expect(secondSave.response).toEqual({
      status: 200,
      body: {
        id: keys.entryId,
        version: 2,
        updatedAt: updatedTimestamp,
        encryptedBytes: sealedV2.encryptedBytes,
      },
    });

    const staleUpdate = await putWithFreshPow(api, keys.entryId, sealedV1.ciphertext, 1);
    expect(staleUpdate.response.status).toBe(409);
    expect(staleUpdate.response.body).toMatchObject({
      code: 'ConflictError',
      currentVersion: 2,
      updatedAt: updatedTimestamp,
    });

    const duplicateCreate = await putWithFreshPow(api, keys.entryId, sealedV1.ciphertext, null);
    expect(duplicateCreate.response.status).toBe(409);
    expect(duplicateCreate.response.body).toMatchObject({
      code: 'ConflictError',
      currentVersion: 2,
      updatedAt: updatedTimestamp,
    });

    // Neither rejected write may clobber version 2.
    const afterConflicts = await json(await api(`/api/v1/notes/${keys.entryId}`));
    const surviving = (afterConflicts.body as { entry: { ciphertext: string; version: number } })
      .entry;
    expect(surviving.version).toBe(2);
    expect(await openEntry(keys, surviving.ciphertext)).toEqual(docV2);

    // Updating an entry that does not exist yet reports currentVersion: 0.
    const missingKeys = await deriveEntryKeys('missing-entry-update');
    const missingSealed = await sealEntry(missingKeys, createEmptyDocument());
    const updateMissing = await putWithFreshPow(
      api,
      missingKeys.entryId,
      missingSealed.ciphertext,
      1,
    );
    expect(updateMissing.response.status).toBe(409);
    expect(updateMissing.response.body).toMatchObject({
      code: 'ConflictError',
      currentVersion: 0,
      updatedAt: updatedTimestamp,
    });
  });

  it('rejects concurrent create and update races without clobbering the winner', async () => {
    const { api, sqlite, beforeStatement } = testWorld();
    const keys = await deriveEntryKeys('cas-race-entry');
    const winnerV1 = await sealEntry(
      keys,
      updateTab(createEmptyDocument(), { kind: 'note', content: 'winner v1' }),
    );
    const loserV1 = await sealEntry(
      keys,
      updateTab(createEmptyDocument(), { kind: 'note', content: 'loser v1' }),
    );
    const winnerV1Time = TEST_NOW + 10;

    beforeStatement(/INSERT INTO entry/, () => {
      sqlite
        .prepare(
          'INSERT INTO entry (id, ciphertext, encrypted_bytes, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
        )
        .run(
          keys.entryId,
          winnerV1.ciphertext,
          winnerV1.encryptedBytes,
          winnerV1Time,
          winnerV1Time,
        );
    });

    const createRace = await putWithFreshPow(api, keys.entryId, loserV1.ciphertext, null);
    expect(createRace.response.status).toBe(409);
    expect(createRace.response.body).toMatchObject({
      code: 'ConflictError',
      currentVersion: 1,
      updatedAt: winnerV1Time,
    });
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS count FROM write_event WHERE entry_id = ?')
        .get(keys.entryId),
    ).toEqual({ count: 0 });

    const winnerV2 = await sealEntry(
      keys,
      updateTab(createEmptyDocument(), { kind: 'note', content: 'winner v2' }),
    );
    const loserV2 = await sealEntry(
      keys,
      updateTab(createEmptyDocument(), { kind: 'note', content: 'loser v2' }),
    );
    const winnerV2Time = TEST_NOW + 20;

    beforeStatement(/UPDATE entry/, () => {
      sqlite
        .prepare(
          'UPDATE entry SET ciphertext = ?, encrypted_bytes = ?, version = 2, updated_at = ? WHERE id = ?',
        )
        .run(winnerV2.ciphertext, winnerV2.encryptedBytes, winnerV2Time, keys.entryId);
    });

    const updateRace = await putWithFreshPow(api, keys.entryId, loserV2.ciphertext, 1);
    expect(updateRace.response.status).toBe(409);
    expect(updateRace.response.body).toMatchObject({
      code: 'ConflictError',
      currentVersion: 2,
      updatedAt: winnerV2Time,
    });

    const stored = sqlite
      .prepare('SELECT ciphertext, version FROM entry WHERE id = ?')
      .get(keys.entryId) as { ciphertext: string; version: number };
    expect(stored).toEqual({ ciphertext: winnerV2.ciphertext, version: 2 });
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS count FROM write_event WHERE entry_id = ?')
        .get(keys.entryId),
    ).toEqual({ count: 0 });
  });

  it('rejects replayed, invalid, expired, and concurrently consumed PoW challenges while burning nonces', async () => {
    const { api, sqlite, beforeStatement, advance } = testWorld();
    const keys = await deriveEntryKeys('pow-security-test');
    const sealed = await sealEntry(keys, createEmptyDocument());

    // 1. Valid save consumes the one-time nonce.
    const pow = await solveFreshChallenge(api);
    const first = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: null,
          challengeNonce: pow.nonce,
          challengeProof: pow.proof,
        }),
      ),
    );
    expect(first.status).toBe(200);

    // 2. Replaying the same nonce fails with 401 unknown.
    const replay = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: 1,
          challengeNonce: pow.nonce,
          challengeProof: pow.proof,
        }),
      ),
    );
    expect(replay.status).toBe(401);
    expect(replay.body).toMatchObject({ code: 'ChallengeError', reason: 'unknown' });

    // 3. Invalid proof fails with 401 invalid and burns the nonce so the valid proof cannot retry it.
    const powBad = await solveFreshChallenge(api);
    const invalid = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: 1,
          challengeNonce: powBad.nonce,
          challengeProof: 'definitely-wrong-proof-zzz',
        }),
      ),
    );
    expect(invalid.status).toBe(401);
    expect(invalid.body).toMatchObject({ code: 'ChallengeError', reason: 'invalid' });

    const burnedRetry = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: 1,
          challengeNonce: powBad.nonce,
          challengeProof: powBad.proof,
        }),
      ),
    );
    expect(burnedRetry.status).toBe(401);
    expect(burnedRetry.body).toMatchObject({ code: 'ChallengeError', reason: 'unknown' });

    // 4. Exact expiry boundary succeeds; 1 ms past TTL fails with 401 expired and burns the nonce.
    const powAtEdge = await solveFreshChallenge(api);
    advance(POW_CONFIG.challengeTtlMs);
    const atEdge = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: 1,
          challengeNonce: powAtEdge.nonce,
          challengeProof: powAtEdge.proof,
        }),
      ),
    );
    expect(atEdge.status).toBe(200);

    const powExpired = await solveFreshChallenge(api);
    advance(POW_CONFIG.challengeTtlMs + 1);
    const expired = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: 2,
          challengeNonce: powExpired.nonce,
          challengeProof: powExpired.proof,
        }),
      ),
    );
    expect(expired.status).toBe(401);
    expect(expired.body).toMatchObject({ code: 'ChallengeError', reason: 'expired' });
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS count FROM pow_challenge WHERE nonce = ?')
        .get(powExpired.nonce),
    ).toEqual({ count: 0 });

    // 5. Concurrent consumption between rate-limit read and DELETE ... RETURNING leaves entry untouched.
    const powRaced = await solveFreshChallenge(api);
    beforeStatement(/DELETE FROM pow_challenge/, () => {
      sqlite.prepare('DELETE FROM pow_challenge WHERE nonce = ?').run(powRaced.nonce);
    });
    const raced = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: sealed.ciphertext,
          expectedVersion: 2,
          challengeNonce: powRaced.nonce,
          challengeProof: powRaced.proof,
        }),
      ),
    );
    expect(raced.status).toBe(401);
    expect(raced.body).toMatchObject({ code: 'ChallengeError', reason: 'unknown' });
    expect(sqlite.prepare('SELECT version FROM entry WHERE id = ?').get(keys.entryId)).toEqual({
      version: 2,
    });
  });

  it('adapts PoW difficulty to writes inside the sliding window and ignores older events', async () => {
    const { api, sqlite, now } = testWorld();
    const insertEvent = sqlite.prepare(
      'INSERT INTO write_event (entry_id, created_at) VALUES (?, ?)',
    );
    const justOutsideWindow = now() - POW_CONFIG.windowMs - 1;
    for (let index = 0; index < POW_CONFIG.busyThreshold; index += 1) {
      insertEvent.run(`expired-${index}`, justOutsideWindow);
    }

    const quietChallenge = await json(await api('/api/v1/challenge', { method: 'POST' }));
    expect(quietChallenge.status).toBe(200);
    expect(quietChallenge.body).toMatchObject({ difficulty: POW_CONFIG.minDifficulty });

    const windowStart = now() - POW_CONFIG.windowMs;
    for (let index = 0; index < POW_CONFIG.busyThreshold; index += 1) {
      insertEvent.run(`active-${index}`, windowStart);
    }

    const busyChallenge = await json(await api('/api/v1/challenge', { method: 'POST' }));
    expect(busyChallenge.status).toBe(200);
    expect(busyChallenge.body).toMatchObject({ difficulty: POW_CONFIG.busyDifficulty });
  });

  it('enforces the exact 256 KiB encrypted payload cap at both guard and service layers', async () => {
    const { api, sqlite } = testWorld();
    const keys = await deriveEntryKeys('size-cap-test');

    // Exact ceiling succeeds.
    const atLimit = await putWithFreshPow(api, keys.entryId, 'A'.repeat(MAX_ENCRYPTED_BYTES), null);
    expect(atLimit.response.status).toBe(200);
    expect(atLimit.response.body).toMatchObject({ encryptedBytes: MAX_ENCRYPTED_BYTES });

    // 4 bytes over ceiling passes WriteAbuseGuard but is rejected by Notes.save without consuming nonce.
    const powService = await solveFreshChallenge(api);
    const slightlyOver = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody({
          ciphertext: 'A'.repeat(MAX_ENCRYPTED_BYTES + 4),
          expectedVersion: 1,
          challengeNonce: powService.nonce,
          challengeProof: powService.proof,
        }),
      ),
    );
    expect(slightlyOver.status).toBe(413);
    expect(slightlyOver.body).toMatchObject({
      code: 'PayloadTooLargeError',
      maxBytes: MAX_ENCRYPTED_BYTES,
    });
    expect(
      sqlite
        .prepare('SELECT COUNT(*) AS count FROM pow_challenge WHERE nonce = ?')
        .get(powService.nonce),
    ).toEqual({ count: 1 });

    // Content-Length above envelope cap is rejected directly by WriteAbuseGuard before body decode.
    const guardRejected = await json(
      await api(`/api/v1/notes/${keys.entryId}`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          'content-length': String(MAX_SAVE_REQUEST_BYTES + 1),
        },
        body: '{}',
      }),
    );
    expect(guardRejected.status).toBe(413);
    expect(guardRejected.body).toMatchObject({
      code: 'PayloadTooLargeError',
      maxBytes: MAX_ENCRYPTED_BYTES,
    });
  });

  it('normalizes IPv6 addresses to /64 prefixes for rate-limit keys', () => {
    expect(clientKey('2001:db8:85a3::8a2e:370:7334')).toBe('2001:0db8:85a3:0000::/64');
    expect(clientKey('2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd')).toBe('2001:0db8:0001:0002::/64');
    expect(clientKey('::1')).toBe('0000:0000:0000:0000::/64');
    expect(clientKey('2001:db8::')).toBe('2001:0db8:0000:0000::/64');
    expect(clientKey('203.0.113.5')).toBe('203.0.113.5');
    expect(clientKey('')).toBe('no-client-ip');
    expect(clientKey(undefined)).toBe('no-client-ip');
  });

  it('enforces edge read, challenge, write, and create limits without blocking updates', async () => {
    const keysFirst = await deriveEntryKeys('rate-limit-first');
    const keysSecond = await deriveEntryKeys('rate-limit-second');
    const sealedFirst = await sealEntry(keysFirst, createEmptyDocument());
    const sealedSecond = await sealEntry(keysSecond, createEmptyDocument());

    const { api: readLimitedApi } = testWorld({ readLimit: 1 });
    expect((await readLimitedApi(`/api/v1/notes/${keysFirst.entryId}`)).status).toBe(200);
    const readBlocked = await json(await readLimitedApi(`/api/v1/notes/${keysFirst.entryId}`));
    expect(readBlocked.status).toBe(429);
    expect(readBlocked.body).toMatchObject({ code: 'RateLimitedError' });

    const { api: challengeLimitedApi } = testWorld({ challengeLimit: 1 });
    expect((await challengeLimitedApi('/api/v1/challenge', { method: 'POST' })).status).toBe(200);
    const challengeBlocked = await json(
      await challengeLimitedApi('/api/v1/challenge', { method: 'POST' }),
    );
    expect(challengeBlocked.status).toBe(429);
    expect(challengeBlocked.body).toMatchObject({ code: 'RateLimitedError' });

    const { api: writeLimitedApi } = testWorld({ writeLimit: 1 });
    expect(
      (await putWithFreshPow(writeLimitedApi, keysFirst.entryId, sealedFirst.ciphertext, null))
        .response.status,
    ).toBe(200);
    const writeBlocked = await putWithFreshPow(
      writeLimitedApi,
      keysFirst.entryId,
      sealedFirst.ciphertext,
      1,
    );
    expect(writeBlocked.response.status).toBe(429);
    expect(writeBlocked.response.body).toMatchObject({ code: 'RateLimitedError' });

    const { api: createLimitedApi } = testWorld({ createLimit: 1 });
    expect(
      (await putWithFreshPow(createLimitedApi, keysFirst.entryId, sealedFirst.ciphertext, null))
        .response.status,
    ).toBe(200);
    const createBlocked = await putWithFreshPow(
      createLimitedApi,
      keysSecond.entryId,
      sealedSecond.ciphertext,
      null,
    );
    expect(createBlocked.response.status).toBe(429);
    expect(createBlocked.response.body).toMatchObject({ code: 'RateLimitedError' });
    // Updating an existing entry bypasses the new-entry creation limit.
    expect(
      (await putWithFreshPow(createLimitedApi, keysFirst.entryId, sealedFirst.ciphertext, 1))
        .response.status,
    ).toBe(200);
  });

  it('enforces hashed daily create byte quota and per-entry sliding-window write limit', async () => {
    const { api, sqlite, now, advance } = testWorld();
    const keysFirst = await deriveEntryKeys('quota-first');
    const keysSecond = await deriveEntryKeys('quota-second');
    const sealedFirst = await sealEntry(keysFirst, createEmptyDocument());
    const sealedSecond = await sealEntry(keysSecond, createEmptyDocument());

    expect(
      (await putWithFreshPow(api, keysFirst.entryId, sealedFirst.ciphertext, null)).response.status,
    ).toBe(200);

    const quotaRow = sqlite
      .prepare('SELECT day_bucket, client_hash, bytes_used FROM daily_create_quota')
      .get() as { day_bucket: number; client_hash: string; bytes_used: number };
    expect(quotaRow.day_bucket).toBe(Math.floor(now() / DAY_MS));
    expect(quotaRow.client_hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(quotaRow.client_hash).not.toContain('203.0.113.10');
    expect(quotaRow.bytes_used).toBe(sealedFirst.encryptedBytes);

    sqlite
      .prepare(
        'UPDATE daily_create_quota SET bytes_used = ? WHERE day_bucket = ? AND client_hash = ?',
      )
      .run(MAX_DAILY_CREATE_BYTES_PER_IP, quotaRow.day_bucket, quotaRow.client_hash);

    const quotaBlocked = await putWithFreshPow(
      api,
      keysSecond.entryId,
      sealedSecond.ciphertext,
      null,
    );
    expect(quotaBlocked.response.status).toBe(429);
    expect(quotaBlocked.response.body).toMatchObject({ code: 'RateLimitedError' });

    // Updates remain allowed after the daily new-entry quota is reached.
    expect(
      (await putWithFreshPow(api, keysFirst.entryId, sealedFirst.ciphertext, 1)).response.status,
    ).toBe(200);

    // Next UTC day bucket starts a fresh allowance.
    advance(DAY_MS);
    expect(
      (await putWithFreshPow(api, keysSecond.entryId, sealedSecond.ciphertext, null)).response
        .status,
    ).toBe(200);

    // Per-entry sliding-window write limit in D1.
    const insertEvent = sqlite.prepare(
      'INSERT INTO write_event (entry_id, created_at) VALUES (?, ?)',
    );
    for (let index = 0; index < MAX_WRITES_PER_ENTRY_WINDOW; index += 1) {
      insertEvent.run(keysFirst.entryId, now());
    }
    const entryLimited = await putWithFreshPow(api, keysFirst.entryId, sealedFirst.ciphertext, 2);
    expect(entryLimited.response.status).toBe(429);
    expect(entryLimited.response.body).toMatchObject({ code: 'RateLimitedError' });
  });

  it('rejects non-JSON writes, invalid Content-Length, query strings, bad IDs, and schema errors', async () => {
    const { api } = testWorld();
    const keys = await deriveEntryKeys('validation-test');

    const badId = await json(await api('/api/v1/notes/not-a-valid-id'));
    expect(badId.status).toBe(400);
    expect(badId.body).toMatchObject({ code: 'InvalidRequestError' });

    const withQuery = await json(
      await api(`/api/v1/notes/${keys.entryId}?title=leak`, jsonBody({})),
    );
    expect(withQuery.status).toBe(400);
    expect(withQuery.body).toMatchObject({ code: 'InvalidRequestError' });

    const missingLength = await json(
      await api(`/api/v1/notes/${keys.entryId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(missingLength.status).toBe(400);
    expect(missingLength.body).toMatchObject({ code: 'InvalidRequestError' });

    const nonNumericLength = await json(
      await api(`/api/v1/notes/${keys.entryId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'content-length': 'abc' },
        body: '{}',
      }),
    );
    expect(nonNumericLength.status).toBe(400);
    expect(nonNumericLength.body).toMatchObject({ code: 'InvalidRequestError' });

    const wrongType = await json(
      await api(`/api/v1/notes/${keys.entryId}`, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain', 'content-length': '2' },
        body: '{}',
      }),
    );
    expect(wrongType.status).toBe(400);
    expect(wrongType.body).toMatchObject({ code: 'InvalidRequestError' });

    // Charset parameter passes media-type guard; malformed payload fails schema validation as 400.
    const badPayload = await json(
      await api(
        `/api/v1/notes/${keys.entryId}`,
        jsonBody(
          {
            ciphertext: 'short',
            expectedVersion: null,
            challengeNonce: 'not-hex',
            challengeProof: '',
          },
          { 'content-type': 'application/json; charset=utf-8' },
        ),
      ),
    );
    expect(badPayload.status).toBe(400);
    expect(badPayload.body).toMatchObject({ code: 'InvalidRequestError' });
  });

  it('sweeps expired challenges, stale write events, and old quotas while keeping boundary rows', async () => {
    const { sqlite, services, now } = testWorld();
    const current = now();
    const eventCutoff = current - POW_CONFIG.windowMs * 5;
    const quotaDayCutoff = Math.floor(current / DAY_MS) - 1;

    const insertChallenge = sqlite.prepare(
      'INSERT INTO pow_challenge (nonce, difficulty, expires_at, created_at) VALUES (?, ?, ?, ?)',
    );
    insertChallenge.run('0123456789abcdef0123456789abcdef', 10, current - 1, current - 30_001);
    insertChallenge.run('fedcba9876543210fedcba9876543210', 10, current, current - 30_000);

    const insertEvent = sqlite.prepare(
      'INSERT INTO write_event (entry_id, created_at) VALUES (?, ?)',
    );
    insertEvent.run('stale-entry', eventCutoff - 1);
    insertEvent.run('fresh-entry', eventCutoff);

    const insertQuota = sqlite.prepare(
      'INSERT INTO daily_create_quota (day_bucket, client_hash, bytes_used) VALUES (?, ?, ?)',
    );
    insertQuota.run(quotaDayCutoff - 1, 'stale-hash', 1024);
    insertQuota.run(quotaDayCutoff, 'fresh-hash', 2048);

    const summary = await Effect.runPromise(
      Effect.gen(function* () {
        const notes = yield* Notes;
        return yield* notes.sweep;
      }).pipe(Effect.provide(services)),
    );
    expect(summary).toEqual({
      expiredChallenges: 1,
      staleWriteEvents: 1,
      staleCreateQuotas: 1,
    });

    expect(sqlite.prepare('SELECT nonce FROM pow_challenge').all()).toEqual([
      { nonce: 'fedcba9876543210fedcba9876543210' },
    ]);
    expect(sqlite.prepare('SELECT entry_id FROM write_event').all()).toEqual([
      { entry_id: 'fresh-entry' },
    ]);
    expect(sqlite.prepare('SELECT client_hash FROM daily_create_quota').all()).toEqual([
      { client_hash: 'fresh-hash' },
    ]);
  });
});
