import test from 'node:test';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm, readFile, readdir, writeFile, mkdir, stat, link, rename, symlink } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import { readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import pg, { type PoolClient } from 'pg';
import type { InjectOptions } from 'fastify';
import { requireDisposableDatabase } from '../database/disposable-database.mjs';

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('uploads: durable chunks, integrity, ACL, transactional publication and cleanup', { skip: process.env.FERAE_INTEGRATION_TESTS !== '1' }, async t => {
  requireDisposableDatabase();
  const [{ createApp }, { db, migrate, closeDb }, { config }, { hashToken }, store, { registerUploadRoutes }, { uploadConfig }] = await Promise.all([
    import('../../server/app.js'), import('../../server/db.js'), import('../../server/config.js'), import('../../server/auth.js'),
    import('../../server/uploads/store.js'), import('../../server/uploads/routes.js'), import('../../server/uploads/config.js'),
  ]);
  await migrate();
  let app = await createApp({ logger: false });
  if (!app.hasRoute({ method: 'GET', url: '/api/v1/uploads/capabilities' })) await registerUploadRoutes(app);
  await app.ready();
  const workspace = randomUUID();
  const users = [{ id: randomUUID(), role: 'member' }, { id: randomUUID(), role: 'admin' }, { id: randomUUID(), role: 'viewer' }];
  const tokens = users.map(() => randomBytes(32).toString('base64url'));
  const paths: string[] = [];
  let firstDocument = ''; let firstRevision = '';
  const request = (user: number, method: InjectOptions['method'], url: string, payload?: InjectOptions['payload'], headers: Record<string, string> = {}) => app.inject({ method, url: `/api/v1${url}`, ...(payload !== undefined ? { payload } : {}), headers: { cookie: `ferae_session=${tokens[user]}`, origin: config.publicOrigin, ...headers } });
  const create = async (data: Buffer, extra: Record<string, unknown> = {}, user = 0) => {
    const result = await request(user, 'POST', '/uploads', { filename: 'chunked.md', byte_size: data.length, sha256: digest(data), ...extra });
    assert.equal(result.statusCode, 201, result.body); return result.json();
  };
  const put = (id: string, index: number, data: Buffer, user = 0, sha = digest(data)) => request(user, 'PUT', `/uploads/${id}/chunks/${index}`, data, { 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha });
  const finish = async (id: string) => {
    const submitted = await request(0, 'POST', `/uploads/${id}/complete`);
    assert.ok([200, 202].includes(submitted.statusCode), submitted.body);
    await store.processNextUpload();
    for (let attempt = 0; attempt < 100; attempt++) {
      const result = (await request(0, 'GET', `/uploads/${id}`)).json();
      if (result.status !== 'assembling') return result;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('Upload did not leave assembling state');
  };
  const cancel = async (id: string) => { assert.equal((await request(0, 'DELETE', `/uploads/${id}`)).statusCode, 200); await store.cleanupUploads(); };
  try {
    await db.query('INSERT INTO workspaces(id,name) VALUES($1,$2)', [workspace, 'Resumable upload fixture']);
    for (let index = 0; index < users.length; index++) {
      await db.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [users[index]!.id, workspace, `Upload ${index}`, users[index]!.role]);
      await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [randomUUID(), users[index]!.id, hashToken(tokens[index]!)]);
    }

    await t.test('separate file/request limits and reject read-only or malformed creation', async () => {
      const limits = (await request(0, 'GET', '/uploads/capabilities')).json();
      assert.equal(limits.max_file_bytes, 2 * 1024 ** 3); assert.equal(limits.chunk_bytes, 8 * 1024 ** 2);
      assert.equal(limits.legacy_max_file_bytes, 256 * 1024 ** 2);
      const body = { filename: 'a.md', byte_size: 1, sha256: digest(Buffer.from('x')) };
      assert.equal((await request(2, 'POST', '/uploads', body)).statusCode, 403);
      assert.equal((await request(0, 'POST', '/uploads', { ...body, byte_size: 2 * 1024 ** 3 + 1 })).statusCode, 413);
      assert.equal((await request(0, 'POST', '/uploads', { ...body, byte_size: 0 })).statusCode, 400);
      assert.equal((await request(0, 'POST', '/uploads', { ...body, sha256: 'invalid' })).statusCode, 400);
      assert.equal((await request(0, 'POST', '/uploads', { ...body, filename: '../../bad.exe' })).statusCode, 415);
    });

    await t.test('owner-bound create idempotency, active quota, and CSRF', async () => {
      const bytes = Buffer.from('# Idempotent'); const body = { filename: 'same.md', byte_size: bytes.length, sha256: digest(bytes) }; const key = randomUUID();
      const first = await request(0, 'POST', '/uploads', body, { 'idempotency-key': key });
      const again = await request(0, 'POST', '/uploads', body, { 'idempotency-key': key });
      assert.equal(first.statusCode, 201, first.body); assert.equal(first.json().id, again.json().id);
      assert.equal((await request(0, 'POST', '/uploads', { ...body, filename: 'changed.md' }, { 'idempotency-key': key })).statusCode, 409);
      assert.equal((await request(1, 'GET', `/uploads/${first.json().id}`)).statusCode, 404);
      assert.equal((await put(first.json().id, 0, bytes, 1)).statusCode, 404);
      assert.equal((await request(0, 'POST', '/uploads', body, { origin: 'https://attacker.invalid' })).statusCode, 403);
      const second = await create(bytes);
      assert.equal((await request(0, 'POST', '/uploads', body)).statusCode, 429);
      await cancel(first.json().id); await cancel(second.id);
    });

    await t.test('8 MiB chunks accept out-of-order writes and survive app restart', async () => {
      const data = Buffer.alloc(uploadConfig.chunkBytes + 27, 65); data.write('# Multi chunk\n');
      const upload = await create(data); const first = data.subarray(0, uploadConfig.chunkBytes); const last = data.subarray(uploadConfig.chunkBytes);
      assert.equal((await put(upload.id, 1, last)).statusCode, 200);
      assert.equal((await request(0, 'POST', `/uploads/${upload.id}/complete`)).statusCode, 409);
      assert.equal((await put(upload.id, 0, first, 0, digest(Buffer.from('wrong')))).statusCode, 422);
      assert.equal((await put(upload.id, 0, first)).statusCode, 200);
      assert.equal((await put(upload.id, 0, first)).statusCode, 200, 'Identical duplicate is safe');
      const different = Buffer.alloc(first.length, 66);
      assert.equal((await put(upload.id, 0, different)).statusCode, 409, 'Different duplicate cannot overwrite');
      await app.close();
      app = await createApp({ logger: false });
      if (!app.hasRoute({ method: 'GET', url: '/api/v1/uploads/capabilities' })) await registerUploadRoutes(app);
      await app.ready();
      const restored = (await request(0, 'GET', `/uploads/${upload.id}`)).json();
      assert.deepEqual(restored.received_chunks, [0, 1]); assert.equal(restored.received_bytes, data.length);
      const complete = await finish(upload.id);
      assert.equal(complete.status, 'completed', JSON.stringify(complete)); firstDocument = complete.result.id; firstRevision = complete.result.revision_id;
      const file = (await db.query('SELECT storage_path,hash FROM document_revisions WHERE id=$1', [firstRevision])).rows[0]; paths.push(file.storage_path);
      assert.equal(file.hash, digest(data)); assert.deepEqual(await readFile(file.storage_path), data);
      const replay = await request(0, 'POST', `/uploads/${upload.id}/complete`);
      assert.equal(replay.statusCode, 200); assert.deepEqual(replay.json().result, complete.result);
      assert.equal(Number((await db.query('SELECT count(*) FROM research_jobs WHERE revision_id=$1', [firstRevision])).rows[0].count), 1);
      assert.equal(Number((await db.query('SELECT count(*) FROM document_revisions WHERE document_id=$1', [firstDocument])).rows[0].count), 1);
      await store.cleanupUploads();
      assert.equal((await request(0, 'GET', `/uploads/${upload.id}`)).json().status, 'completed');
      assert.deepEqual(await readFile(file.storage_path), data, 'Cleanup retains published original');
    });

    for (const committed of [true, false]) {
      await t.test(`ready chunk survives ${committed ? 'lost COMMIT acknowledgement' : 'rollback and re-upload'}`, async sub => {
        const data = Buffer.from('# 分块提交\n');
        const { id } = await create(data);
        sub.after(async () => {
          if ((await db.query("SELECT 1 FROM upload_sessions WHERE id=$1 AND status='uploading'", [id])).rowCount) await cancel(id);
        });
        const saved = new Map<PoolClient, PoolClient['query']>();
        let interrupted = '', outcome = '';
        const acquire = (client: PoolClient) => {
          saved.set(client, client.query);
          const query = client.query.bind(client);
          let ready = '';
          client.query = new Proxy(client.query, {
            apply(target, receiver, args) {
              const [sql, values]: unknown[] = args;
              if (typeof sql === 'string' && /UPDATE\s+upload_chunks\s+SET\s+state\s*=\s*'ready'/i.test(sql)
                && Array.isArray(values) && values[0] === id && values[1] === 0 && typeof values[2] === 'string') {
                return query(sql, values).then(result => {
                  if (result.rowCount === 1) ready = values[2];
                  return result;
                });
              }
              // Only interrupt the transaction that changed this attempt to ready.
              // A pre-COMMIT failure lets transactionOn issue its real ROLLBACK.
              if (ready && sql === 'COMMIT' && !interrupted) {
                interrupted = ready;
                const failure = new Error('Lost chunk acknowledgement');
                if (!committed) return Promise.reject(failure);
                return query(sql).then(result => { outcome = result.command; throw failure; });
              }
              if (ready && ready === interrupted && !committed && sql === 'ROLLBACK') {
                return query(sql).then(result => { outcome = result.command; return result; });
              }
              return Reflect.apply(target, receiver, args);
            },
          });
        };
        const restore = (_error: unknown, client: PoolClient) => {
          const original = saved.get(client);
          if (original) client.query = original;
          saved.delete(client);
        };
        db.on('acquire', acquire);
        db.on('release', restore);
        try {
          const response = await put(id, 0, data);
          assert.equal(response.statusCode, 500, response.body);
          assert.equal(response.json().error.code, 'INTERNAL_ERROR');
        } finally {
          db.off('acquire', acquire);
          db.off('release', restore);
          for (const client of saved.keys()) restore(undefined, client);
        }
        assert.ok(interrupted);
        assert.equal(outcome, committed ? 'COMMIT' : 'ROLLBACK');

        // Observe externally committed state and disk bytes before attempting a PUT again.
        const observer = new pg.Client({ connectionString: config.databaseUrl });
        await observer.connect();
        sub.after(async () => { await observer.end(); });
        const chunks = async () => (await observer.query(`SELECT attempt, state, sha256, byte_size
          FROM upload_chunks WHERE upload_id=$1`, [id])).rows;
        const expected = { attempt: interrupted, state: 'ready', sha256: digest(data), byte_size: data.length };
        assert.deepEqual(await chunks(), committed ? [expected] : []);
        const receipt = await request(0, 'GET', `/uploads/${id}`);
        assert.equal(receipt.statusCode, 200);
        assert.deepEqual(receipt.json().received_chunks, committed ? [0] : []);
        assert.equal(receipt.json().received_bytes, committed ? data.length : 0);
        const dir = store.uploadDirectory(id);
        const name = `0-${interrupted}.chunk`;
        const original = join(dir, name);
        assert.deepEqual(await readdir(dir), committed ? [name] : []);
        const before = committed ? await stat(original, { bigint: true }) : undefined;
        if (before) assert.deepEqual(await readFile(original), data);

        assert.equal((await put(id, 0, data)).statusCode, 200);
        const after = await chunks();
        assert.equal(after.length, 1);
        if (before) {
          assert.deepEqual(after, [expected]);
          assert.equal((await stat(original, { bigint: true })).ino, before.ino);
        } else assert.notEqual(after[0].attempt, interrupted);
        const done = await finish(id);
        assert.equal(done.status, 'completed', JSON.stringify(done.error));
        const replay = await request(0, 'POST', `/uploads/${id}/complete`);
        assert.equal(replay.statusCode, 200);
        assert.deepEqual(replay.json().result, done.result);
        const published = await observer.query(`SELECT r.id AS revision_id, r.hash, r.storage_path, j.id AS job_id
          FROM document_revisions r LEFT JOIN research_jobs j ON j.revision_id=r.id WHERE r.document_id=$1`, [done.result.id]);
        assert.equal(published.rowCount, 1);
        const file = published.rows[0];
        assert.equal(file.revision_id, done.result.revision_id);
        assert.equal(file.job_id, done.result.job_id);
        assert.equal(file.hash, digest(data));
        await store.cleanupUploads();
        assert.deepEqual(await readFile(file.storage_path), data);
      });
    }

    await t.test('a writer returning after lease expiry must retry before its bytes become ready', async sub => {
      const data = Buffer.from('# Paused writer');
      const { id } = await create(data);
      sub.after(() => cancel(id));
      const user = { id: users[0]!.id, workspace_id: workspace, name: 'Upload 0', role: 'member' as const };
      async function* delayed() {
        yield data.subarray(0, 1);
        const expired = await db.query(`UPDATE upload_chunks SET lease_until=clock_timestamp()-interval '1 minute'
          WHERE upload_id=$1 AND index=0 AND state='writing' AND lease_until>clock_timestamp()`, [id]);
        assert.equal(expired.rowCount, 1);
        yield data.subarray(1);
      }
      await assert.rejects(store.receiveChunk(user, id, 0, digest(data), Readable.from(delayed())), { code: 'CHUNK_LEASE_LOST' });
      assert.deepEqual(await readdir(store.uploadDirectory(id)), []);
      assert.deepEqual((await store.uploadDto(user, id)).received_chunks, []);
      assert.equal((await db.query('SELECT 1 FROM upload_chunks WHERE upload_id=$1', [id])).rowCount, 0);
      assert.equal((await put(id, 0, data)).statusCode, 200);
      assert.deepEqual((await store.uploadDto(user, id)).received_chunks, [0]);
    });

    await t.test('wrong full-file digest and invalid file header never publish', async () => {
      const data = Buffer.from('# Full hash check');
      const upload = await create(data, { sha256: digest(Buffer.from('different')) });
      assert.equal((await put(upload.id, 0, data)).statusCode, 200);
      const result = await finish(upload.id); assert.equal(result.status, 'failed'); assert.equal(result.error.code, 'UPLOAD_HASH_MISMATCH');
      await store.cleanupUploads();
      const invalid = await create(data, { filename: 'fake.pdf' });
      assert.equal((await put(invalid.id, 0, data)).statusCode, 200);
      assert.equal((await finish(invalid.id)).error.code, 'INVALID_PDF'); await store.cleanupUploads();
    });

    await t.test('one verified chunk is promoted once, without changing the queued processor plan', async () => {
      const data = Buffer.alloc(384 * 1024, 65);
      const savedFile = process.env.FERAE_FILE_PROCESSOR, savedText = process.env.FERAE_TEXT_PROCESSOR;
      try {
        process.env.FERAE_FILE_PROCESSOR = 'legacy';
        process.env.FERAE_TEXT_PROCESSOR = 'legacy';
        const upload = await create(data);
        assert.equal((await put(upload.id, 0, data)).statusCode, 200);
        const dir = store.uploadDirectory(upload.id);
        const path = join(dir, (await readdir(dir)).find(name => name.endsWith('.chunk'))!);
        const chunk = await stat(path);
        process.env.FERAE_TEXT_PROCESSOR = 'rust';
        process.env.FERAE_FILE_PROCESSOR = 'rust';
        const result = await finish(upload.id);
        assert.equal(result.status, 'completed', JSON.stringify(result.error));
        const published = (await db.query(`SELECT r.storage_path,j.processing_plan
          FROM document_revisions r JOIN research_jobs j ON j.revision_id=r.id WHERE j.id=$1`, [result.result.job_id])).rows[0];
        assert.equal(published.processing_plan.processors.file, 'legacy');
        assert.equal(published.processing_plan.processors.text, 'legacy');
        const file = await stat(published.storage_path);
        assert.equal(file.ino, chunk.ino);
        assert.equal(file.nlink, 1);
        await assert.rejects(stat(path), { code: 'ENOENT' });
        await store.cleanupUploads();
        assert.deepEqual(await readFile(published.storage_path), data);
      } finally {
        if (savedFile === undefined) delete process.env.FERAE_FILE_PROCESSOR; else process.env.FERAE_FILE_PROCESSOR = savedFile;
        if (savedText === undefined) delete process.env.FERAE_TEXT_PROCESSOR; else process.env.FERAE_TEXT_PROCESSOR = savedText;
      }
    });

    const previousWorker = process.env.FERAE_PROCESSING_OLD_WORKER;
    const releasedWorker = process.env.FERAE_RELEASED_WORKER;
    for (const mode of ['verified', 'replaced', 'previous', 'released', 'unavailable'] as const) {
      const skip = process.platform !== 'linux' || process.env.FERAE_RUST_TESTS !== '1' || (mode === 'previous' && !previousWorker) || (mode === 'released' && !releasedWorker);
      await t.test(`explicit Rust single-chunk publication: ${mode}`, { skip }, async sub => {
        const { closeProcessingWorker } = await import('../../server/processing/client.js');
        const worker = mode === 'released' ? releasedWorker! : mode === 'previous' ? previousWorker! : mode === 'unavailable' ? join(config.dataDir, randomUUID())
          : process.env.FERAE_PROCESSING_WORKER ?? 'target/debug/ferae-processing-worker';
        const settings = { FERAE_PROCESSING_POLICY: 'auto', FERAE_FILE_PROCESSOR: 'rust',
          FERAE_PROCESSING_WORKER: worker, FERAE_PROCESSING_ROOT: config.dataDir };
        const saved = Object.keys(settings).map(key => [key, process.env[key]] as const);
        closeProcessingWorker();
        sub.after(() => {
          closeProcessingWorker();
          for (const [key, value] of saved) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
          }
        });
        Object.assign(process.env, settings);
        const data = Buffer.from('# 原文 🍃\n'.repeat(16_384));
        const upload = await create(data);
        assert.equal((await put(upload.id, 0, data)).statusCode, 200);
        const session = (await db.query(`SELECT s.processing_plan, s.revision_id, s.result_document_id, c.attempt FROM upload_sessions s
          JOIN upload_chunks c ON c.upload_id=s.id WHERE s.id=$1 AND c.index=0 AND c.state='ready'`, [upload.id])).rows[0];
        assert.equal(session.processing_plan.processors.file, 'rust');
        assert.equal(session.processing_plan.assembly, 'native');
        process.env.FERAE_FILE_PROCESSOR = 'legacy';
        const dir = store.uploadDirectory(upload.id);
        const ready = join(dir, `0-${session.attempt}.chunk`);
        const original = await stat(ready, { bigint: true });
        const asset = join(config.dataDir, 'assets', `${session.revision_id}.md`);
        paths.push(asset);
        const replacement = join(dir, 'replacement');
        if (mode === 'replaced') await writeFile(replacement, data, { flag: 'wx', mode: 0o600 });

        // The completion frame is verified. Replace the name synchronously before
        // Node resumes the awaiting publisher, preserving both length and digest.
        const diagnostics = channel('ferae.processing.transport');
        const parts: number[] = [];
        let probeError: unknown;
        const observe = (event: unknown) => {
          const { operation, phase } = event as { operation: string; phase: string };
          // Both generations finish IPC here. Older binaries do not emit phase timings.
          if (operation !== 'assemble' || phase !== 'ipc') return;
          try {
            parts.push(readdirSync(dir).filter(name => name.endsWith('.part')).length);
            if (mode === 'replaced') renameSync(replacement, ready);
          } catch (error) { probeError = error; }
        };
        diagnostics.subscribe(observe);
        sub.after(() => { diagnostics.unsubscribe(observe); });
        const result = await finish(upload.id);
        assert.ifError(probeError);
        const failed = mode === 'replaced' || mode === 'unavailable';
        if (failed) {
          assert.equal(result.status, 'failed');
          assert.equal(result.error.code, mode === 'replaced' ? 'CHUNK_HASH_MISMATCH' : 'processing_worker_unavailable');
          assert.equal((await db.query(`SELECT 1 FROM document_revisions WHERE id=$1
            UNION ALL SELECT 1 FROM research_jobs WHERE revision_id=$1
            UNION ALL SELECT 1 FROM documents WHERE id=$2`, [session.revision_id, session.result_document_id])).rowCount, 0);
        } else {
          assert.equal(result.status, 'completed', JSON.stringify(result.error));
          const replay = await request(0, 'POST', `/uploads/${upload.id}/complete`);
          assert.equal(replay.statusCode, 200);
          assert.deepEqual(replay.json().result, result.result);
          assert.equal(result.result.id, session.result_document_id);
          assert.equal(result.result.revision_id, session.revision_id);
          const published = await db.query(`SELECT r.storage_path, r.hash, r.byte_size::int AS bytes, j.id, j.processing_plan
            FROM document_revisions r JOIN research_jobs j ON j.revision_id=r.id WHERE r.id=$1`, [session.revision_id]);
          assert.deepEqual(published.rows, [{ storage_path: asset, hash: digest(data), bytes: data.length,
            id: result.result.job_id, processing_plan: session.processing_plan }]);
          const file = await stat(asset, { bigint: true });
          assert.equal(file.dev, original.dev);
          assert.equal(file.ino === original.ino, mode === 'verified' || mode === 'released');
          assert.equal(file.nlink, 1n);
        }
        assert.deepEqual(parts, mode === 'unavailable' ? [] : [mode === 'previous' ? 1 : 0]);
        await store.cleanupUploads();
        await assert.rejects(stat(dir), { code: 'ENOENT' });
        assert.equal((await db.query(`SELECT 1 FROM upload_sessions WHERE id=$1 AND reserved_bytes=0
          AND cleaned_at IS NOT NULL AND processing_attempts=1`, [upload.id])).rowCount, 1);
        if (failed) await assert.rejects(stat(asset), { code: 'ENOENT' });
        else assert.deepEqual(await readFile(asset), data);
      });
    }

    await t.test('publication preserves the pinned assembly plan and verified original', async sub => {
      // Only explicit claims may run while these fixtures simulate a process restart.
      await app.close();
      const selection = process.env.FERAE_FILE_PROCESSOR;
      process.env.FERAE_FILE_PROCESSOR = 'legacy';
      sub.after(async () => {
        if (selection === undefined) delete process.env.FERAE_FILE_PROCESSOR; else process.env.FERAE_FILE_PROCESSOR = selection;
        app = await createApp({ logger: false }); await app.ready();
      });
      const user = { id: users[0]!.id, workspace_id: workspace, name: 'Upload 0', role: 'member' as const };
      async function stage(data: Buffer, moved: boolean) {
        const id = String((await store.createUpload(user, { filename: 'held.md', byte_size: data.length, sha256: digest(data) })).id);
        for (let index = 0; index * uploadConfig.chunkBytes < data.length; index++) {
          const part = data.subarray(index * uploadConfig.chunkBytes, (index + 1) * uploadConfig.chunkBytes);
          await store.receiveChunk(user, id, index, digest(part), Readable.from([part]));
        }
        await store.completeUpload(user, id);
        const { revision_id, result_document_id } = (await db.query(
          'SELECT revision_id,result_document_id FROM upload_sessions WHERE id=$1', [id])).rows[0];
        const asset = join(config.dataDir, 'assets', revision_id + '.md');
        paths.push(asset);
        if (moved) {
          const dir = store.uploadDirectory(id);
          await mkdir(join(config.dataDir, 'assets'), { recursive: true });
          await rename(join(dir, (await readdir(dir)).find(name => name.endsWith('.chunk'))!), asset);
        }
        const failed = async (code: string) => {
          const receipt = await store.uploadDto(user, id);
          assert.equal(receipt.status, 'failed');
          assert.equal((receipt.error as { code: string }).code, code);
          assert.equal((await db.query(`SELECT 1 FROM documents WHERE id=$1 UNION ALL
            SELECT 1 FROM document_revisions WHERE id=$2 UNION ALL SELECT 1 FROM research_jobs WHERE revision_id=$2`,
          [result_document_id, revision_id])).rowCount, 0);
        };
        return { id, revision_id, asset, failed };
      }

      await sub.test('an unavailable plan cannot publish a parse job for a moved file', async () => {
        const data = Buffer.from('# a retained, already assembled original');
        for (const update of [{ engine: 'retired-engine' }, { assembly: 'stream' }]) {
          const { id, asset, failed } = await stage(data, true);
          await db.query(`UPDATE upload_sessions SET processing_plan=processing_plan || $2::jsonb,
            processing_attempts=1 WHERE id=$1`, [id, update]);
          assert.equal(await store.processNextUpload(), true);
          await failed('processing_version_unavailable');
          assert.deepEqual(await readFile(asset), data);
          await store.cleanupUploads();
        }
      });

      await sub.test('a protocol-1 plan before assembly and PDF selection reuses the original unchanged', async () => {
        const data = Buffer.from('# recover without running the native assembler again');
        const { id, asset, revision_id } = await stage(data, true);
        const original = await stat(asset, { bigint: true });
        const { processing_plan } = (await db.query(`UPDATE upload_sessions SET processing_plan=
          jsonb_set(processing_plan - 'assembly' #- '{processors,pdf_text}', '{processors,file}', '"rust"'),
          processing_attempts=1 WHERE id=$1 RETURNING processing_plan`, [id])).rows[0];
        assert.equal(await store.processNextUpload(), true);
        assert.equal((await store.uploadDto(user, id)).status, 'completed');
        assert.deepEqual((await db.query('SELECT processing_plan FROM research_jobs WHERE revision_id=$1',
          [revision_id])).rows, [{ processing_plan }]);
        await store.cleanupUploads();
        assert.equal((await stat(asset, { bigint: true })).ino, original.ino);
        assert.deepEqual(await readFile(asset), data);
      });

      await sub.test('a verified upload cannot change identity while publication waits on another transaction', async check => {
        const observer = new pg.Client({ connectionString: config.databaseUrl });
        await observer.connect();
        check.after(async () => { await observer.end(); });
        for (const pathKind of ['promoted', 'recovered', 'streamed']) {
          const data = Buffer.alloc(pathKind === 'streamed' ? uploadConfig.chunkBytes + 2 : 60, 65);
          const { id, asset, failed } = await stage(data, pathKind === 'recovered');
          await observer.query('BEGIN');
          await observer.query('SELECT pg_advisory_xact_lock(7631012)');
          const publishing = store.processNextUpload();
          try {
            // The publisher takes this lock after installing the verified asset.
            let waiting = false;
            for (let turn = 0; turn < 100 && !waiting; turn++) {
              const blocked = await observer.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory'
                AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`);
              waiting = blocked.rowCount === 1;
              if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
            }
            assert.equal(waiting, true, 'publisher did not reach the commit fence');
            assert.deepEqual(await readFile(asset), data);
            const replacement = join(store.uploadDirectory(id), 'replacement');
            await writeFile(replacement, Buffer.alloc(data.length, 66), { flag: 'wx', mode: 0o600 });
            await rename(replacement, asset);
          } finally {
            await observer.query('ROLLBACK');
            await publishing;
          }
          await failed('UPLOAD_HASH_MISMATCH');
          await store.cleanupUploads();
        }
      });
    });

    await t.test('multipart assembly validates every stored part before native or streaming reads', async () => {
      const previous = process.env.FERAE_FILE_PROCESSOR;
      const first = Buffer.alloc(uploadConfig.chunkBytes, 65);
      const tail = Buffer.from('\n# second\n');
      const bytes = Buffer.concat([first,tail]);
      try {
        for (const [engine, alias] of [['legacy', 'hard'], ['legacy', 'symbolic'], ['rust', 'symbolic']] as const) {
          process.env.FERAE_FILE_PROCESSOR = engine;
          const upload = await create(bytes);
          assert.equal((await put(upload.id, 0, first)).statusCode, 200);
          assert.equal((await put(upload.id, 1, tail)).statusCode, 200);
          const dir = store.uploadDirectory(upload.id);
          const ready = join(dir, (await readdir(dir)).find(name => name.startsWith('1-') && name.endsWith('.chunk'))!);
          const copy = join(config.dataDir, 'extra-' + randomUUID());
          paths.push(copy);
          if (alias === 'hard') await link(ready, copy);
          else {
            await rename(ready, copy);
            await symlink(copy, ready);
          }
          const result = await finish(upload.id);
          assert.equal(result.status, 'failed');
          assert.equal(result.error.code, 'CHUNK_HASH_MISMATCH');
          assert.equal((await db.query('SELECT 1 FROM document_revisions r JOIN upload_sessions s ON s.revision_id=r.id WHERE s.id=$1', [upload.id])).rowCount, 0);
          await store.cleanupUploads();
          assert.deepEqual(await readFile(copy), tail);
        }
      } finally {
        if (previous === undefined) delete process.env.FERAE_FILE_PROCESSOR; else process.env.FERAE_FILE_PROCESSOR = previous;
      }
    });

    await t.test('a modified or linked ready chunk cannot become an original', async () => {
      const saved = process.env.FERAE_FILE_PROCESSOR;
      process.env.FERAE_FILE_PROCESSOR = 'legacy';
      try {
        for (const alteration of ['bytes','link']) {
          const data = Buffer.from('original');
          const upload = await create(data);
          assert.equal((await put(upload.id, 0, data)).statusCode, 200);
          const dir = store.uploadDirectory(upload.id);
          const path = join(dir, (await readdir(dir)).find(name => name.endsWith('.chunk'))!);
          if (alteration === 'bytes') await writeFile(path, Buffer.from('modified'));
          else await link(path, join(dir, 'another-name'));
          const result = await finish(upload.id);
          assert.equal(result.status, 'failed');
          assert.equal(result.error.code, 'CHUNK_HASH_MISMATCH');
          assert.equal((await db.query('SELECT 1 FROM document_revisions r JOIN upload_sessions s ON s.revision_id=r.id WHERE s.id=$1', [upload.id])).rowCount, 0);
          await store.cleanupUploads();
        }
      } finally {
        if (saved === undefined) delete process.env.FERAE_FILE_PROCESSOR; else process.env.FERAE_FILE_PROCESSOR = saved;
      }
    });

    await t.test('post-rename restart recovers the only copy, and cancellation still cleans it', async () => {
      const data = Buffer.from('moved ready chunk');
      for (const cancelled of [false, true]) {
        const upload = await create(data);
        assert.equal((await put(upload.id, 0, data)).statusCode, 200);
        const dir = store.uploadDirectory(upload.id);
        const revision = (await db.query('SELECT revision_id FROM upload_sessions WHERE id=$1',[upload.id])).rows[0].revision_id;
        const path = join(config.dataDir, 'assets', revision + '.md');
        await mkdir(join(config.dataDir, 'assets'), {recursive:true});
        await rename(join(dir, (await readdir(dir)).find(name => name.endsWith('.chunk'))!), path);
        await db.query("UPDATE upload_sessions SET status='assembling',lease_owner=$2,lease_until=now()-interval '1 second' WHERE id=$1", [upload.id,randomUUID()]);
        if (cancelled) {
          await cancel(upload.id);
          await assert.rejects(stat(path), {code:'ENOENT'});
          assert.equal((await db.query('SELECT 1 FROM document_revisions WHERE id=$1',[revision])).rowCount,0);
        } else {
          assert.equal((await finish(upload.id)).status,'completed');
          await store.cleanupUploads();
          assert.deepEqual(await readFile(path),data);
          assert.equal((await db.query('SELECT 1 FROM research_jobs WHERE revision_id=$1',[revision])).rowCount,1);
        }
      }
    });

    await t.test('a stale publisher cannot turn a recoverable original into a failure after an ordinary error', async sub => {
      const data = Buffer.from('# Lost lease after rename');
      const { id } = await create(data);
      assert.equal((await put(id, 0, data)).statusCode, 200);
      const observer = new pg.Client({ connectionString: config.databaseUrl });
      await observer.connect();
      sub.after(async () => { await observer.end(); });
      // Stop the timer so that only the two explicit claims below can run.
      await app.close();
      sub.after(async () => { app = await createApp({ logger: false }); await app.ready(); });
      const user = { id: users[0]!.id, workspace_id: workspace, name: 'Upload 0', role: 'member' as const };
      await store.completeUpload(user, id);
      const { revision_id: revision } = (await observer.query('SELECT revision_id FROM upload_sessions WHERE id=$1', [id])).rows[0];
      const asset = join(config.dataDir, 'assets', `${revision}.md`);
      paths.push(asset);
      let moved: bigint | undefined;
      const interrupt = async () => {
        const { ino } = await stat(asset, { bigint: true });
        const expired = await observer.query(`UPDATE upload_sessions SET lease_until=clock_timestamp()-interval '1 minute'
          WHERE id=$1 AND status='assembling' AND lease_owner IS NOT NULL AND lease_until>clock_timestamp()`, [id]);
        if (expired.rowCount === 1) moved = ino;
        throw new Error('Publication interrupted after lease expiry');
      };
      db.once('acquire', (client: PoolClient) => {
        const query = client.query;
        db.once('release', () => { client.query = query; });
        client.query = new Proxy(query, {
          apply(target, receiver, args) {
            // The publication transaction has begun but has not locked the session yet.
            if (args[0] !== 'SELECT pg_advisory_xact_lock($1)') return Reflect.apply(target, receiver, args);
            client.query = query;
            return interrupt();
          },
        });
      });
      assert.equal(await store.processNextUpload(), true);
      assert.notEqual(moved, undefined);
      await store.cleanupUploads();
      const state = async () => (await observer.query(`SELECT status, error_code, processing_attempts, cleaned_at IS NOT NULL AS cleaned,
        (SELECT count(*)::int FROM document_revisions WHERE id=$2) AS revisions,
        (SELECT count(*)::int FROM research_jobs WHERE revision_id=$2) AS jobs FROM upload_sessions WHERE id=$1`, [id, revision])).rows[0];
      assert.deepEqual(await state(), { status: 'assembling', error_code: null, processing_attempts: 1, cleaned: false, revisions: 0, jobs: 0 });
      assert.deepEqual(await readFile(asset), data);
      assert.equal(await store.processNextUpload(), true);
      await store.cleanupUploads();
      assert.deepEqual(await state(), { status: 'completed', error_code: null, processing_attempts: 2, cleaned: true, revisions: 1, jobs: 1 });
      assert.equal((await stat(asset, { bigint: true })).ino, moved);
      assert.deepEqual(await readFile(asset), data);
    });

    await t.test('expired assembly lease recovers a file moved before database commit', async () => {
      const data = Buffer.from('# Recovered after process interruption'); const upload = await create(data);
      assert.equal((await put(upload.id, 0, data)).statusCode, 200);
      const saved = (await db.query('SELECT revision_id FROM upload_sessions WHERE id=$1', [upload.id])).rows[0];
      const path = join(config.dataDir, 'assets', `${saved.revision_id}.md`); paths.push(path);
      await mkdir(join(config.dataDir, 'assets'), { recursive: true }); await writeFile(path, data, { mode: 0o600 });
      const original = await stat(path);
      const stale = join(store.uploadDirectory(upload.id), `assembled-${randomUUID()}.part`);
      await writeFile(stale, Buffer.alloc(data.length * 2));
      await db.query("UPDATE upload_sessions SET status='assembling',lease_owner=$2,lease_until=now()-interval '1 second' WHERE id=$1", [upload.id, randomUUID()]);
      const result = await finish(upload.id);
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.equal(result.result.revision_id, saved.revision_id); assert.deepEqual(await readFile(path), data);
      assert.equal((await stat(path)).ino, original.ino, 'A verified uncommitted original is reused, not assembled a second time');
      await assert.rejects(stat(stale), { code: 'ENOENT' });
      const leftover = await readdir(store.uploadDirectory(upload.id)).catch(() => []);
      const temporaryBytes = (await Promise.all(leftover.map(name => stat(join(store.uploadDirectory(upload.id), name)).then(info => info.size).catch(() => 0)))).reduce((sum, bytes) => sum + bytes, 0);
      assert.ok(temporaryBytes + (await stat(path)).size <= 2 * data.length, 'Recovered upload stays within its two-copy reservation');
      assert.equal(Number((await db.query('SELECT count(*) FROM research_jobs WHERE revision_id=$1', [saved.revision_id])).rows[0].count), 1);
      await store.cleanupUploads();
    });

    await t.test('a live filesystem owner fences recovery and cleanup even after a delayed heartbeat', async () => {
      const data = Buffer.from('# Still owned by a process'); const upload = await create(data);
      assert.equal((await put(upload.id, 0, data)).statusCode, 200);
      const client = await db.connect();
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1,7631012))', [upload.id]);
        await db.query("UPDATE upload_sessions SET status='assembling',lease_owner=$2,lease_until=now()-interval '1 second' WHERE id=$1", [upload.id, randomUUID()]);
        await store.processNextUpload();
        assert.equal((await request(0, 'GET', `/uploads/${upload.id}`)).json().status, 'assembling');
        await request(0, 'DELETE', `/uploads/${upload.id}`); await store.cleanupUploads();
        assert.ok((await readdir(store.uploadDirectory(upload.id))).length > 0, 'Cleanup cannot delete a live process\'s input');
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1,7631012))', [upload.id]); client.release();
      }
      await store.cleanupUploads(); await assert.rejects(stat(store.uploadDirectory(upload.id)), { code: 'ENOENT' });
    });

    await t.test('cancelled offline assembly keeps both files until lease expiry, then releases ownership once', async () => {
      const data = Buffer.from('# Cancelled after rename');
      const { id } = await create(data);
      assert.equal((await put(id, 0, data)).statusCode, 200);
      const owner = randomUUID();
      const session = (await db.query(`UPDATE upload_sessions SET status='assembling', lease_owner=$2,
        lease_until=now()+interval '90 seconds' WHERE id=$1 RETURNING revision_id, lease_until::text AS lease_until`, [id, owner])).rows[0];
      const dir = store.uploadDirectory(id);
      const chunk = join(dir, (await readdir(dir)).find(name => name.endsWith('.chunk'))!);
      const part = join(dir, `assembled-${owner}.part`);
      const asset = join(config.dataDir, 'assets', `${session.revision_id}.md`);
      paths.push(asset);
      await mkdir(join(config.dataDir, 'assets'), { recursive: true });
      await writeFile(part, data, { flag: 'wx', mode: 0o600 });
      await rename(part, asset); // The worker exited before committing a revision.
      const state = async () => (await db.query(`SELECT status, reserved_bytes::int AS reserved_bytes, lease_owner,
        lease_until::text AS lease_until, cleaned_at::text AS cleaned_at FROM upload_sessions WHERE id=$1`, [id])).rows[0];
      await cancel(id);
      assert.deepEqual(await state(), { status: 'cancelled', reserved_bytes: data.length * 2,
        lease_owner: owner, lease_until: session.lease_until, cleaned_at: null });
      assert.deepEqual(await readFile(chunk), data);
      assert.deepEqual(await readFile(asset), data);

      const expired = await db.query(`UPDATE upload_sessions SET lease_until=now()-interval '1 minute'
        WHERE id=$1 AND lease_owner=$2 AND lease_until>now()`, [id, owner]);
      assert.equal(expired.rowCount, 1);
      await store.cleanupUploads();
      await assert.rejects(stat(dir), { code: 'ENOENT' });
      await assert.rejects(stat(asset), { code: 'ENOENT' });
      const cleaned = await state();
      assert.ok(cleaned.cleaned_at);
      assert.deepEqual(cleaned, { status: 'cancelled', reserved_bytes: 0, lease_owner: null, lease_until: null, cleaned_at: cleaned.cleaned_at });
      await store.cleanupUploads();
      assert.deepEqual(await state(), cleaned);
      assert.equal((await db.query(`SELECT 1 FROM document_revisions WHERE id=$1
        UNION ALL SELECT 1 FROM research_jobs WHERE revision_id=$1`, [session.revision_id])).rowCount, 0);
    });

    await t.test('chunk length/index validation and expiry preserve stored originals', async () => {
      const data = Buffer.from('# Short'); const upload = await create(data);
      assert.equal((await request(0, 'PUT', `/uploads/${upload.id}/chunks/0`, data.toString(), { 'content-type': 'text/plain', 'x-chunk-sha256': digest(data) })).statusCode, 415);
      assert.equal((await put(upload.id, 1, data)).statusCode, 400);
      assert.equal((await put(upload.id, 0, data.subarray(0, 2))).statusCode, 400);
      assert.equal((await put(upload.id, 0, Buffer.concat([data, data]))).statusCode, 413);
      assert.deepEqual((await request(0, 'GET', `/uploads/${upload.id}`)).json().received_chunks, []);
      await db.query("UPDATE upload_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [upload.id]);
      assert.equal((await put(upload.id, 0, data)).statusCode, 410);
      await store.cleanupUploads(); assert.equal((await request(0, 'GET', `/uploads/${upload.id}`)).json().status, 'expired');
    });

    await t.test('long-running new revision detects intervening revision', async () => {
      const a = Buffer.from('# First revised'); const b = Buffer.from('# Concurrent revised');
      const first = await create(a, { document_id: firstDocument }); const second = await create(b, { document_id: firstDocument });
      assert.equal((await put(first.id, 0, a)).statusCode, 200); assert.equal((await put(second.id, 0, b)).statusCode, 200);
      const applied = await finish(second.id); assert.equal(applied.status, 'completed');
      paths.push((await db.query('SELECT storage_path FROM document_revisions WHERE id=$1', [applied.result.revision_id])).rows[0].storage_path);
      const stale = await finish(first.id); assert.equal(stale.status, 'failed'); assert.equal(stale.error.code, 'REVISION_CONFLICT');
      assert.equal((await request(0, 'GET', `/documents/${firstDocument}`)).json().current_revision_id, applied.result.revision_id);
      await store.cleanupUploads();
    });

    await t.test('project permission revoked before publication prevents sharing', async () => {
      const project = randomUUID();
      await db.query("INSERT INTO projects(id,workspace_id,owner_id,title,visibility) VALUES($1,$2,$3,'Upload shared project','private')", [project, workspace, users[1]!.id]);
      await db.query("INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,'editor')", [project, users[0]!.id]);
      const data = Buffer.from('# Access revoked'); const upload = await create(data, { project_id: project });
      assert.equal((await put(upload.id, 0, data)).statusCode, 200);
      await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [project, users[0]!.id]);
      assert.equal((await request(0, 'POST', `/uploads/${upload.id}/complete`)).statusCode, 404);
      await cancel(upload.id);
    });
  } finally {
    await app.close();
    const sessions = (await db.query<{ id: string }>('SELECT id FROM upload_sessions WHERE workspace_id=$1', [workspace])).rows;
    for (const row of sessions) await rm(store.uploadDirectory(row.id), { recursive: true, force: true });
    const originals = (await db.query<{ storage_path: string }>('SELECT r.storage_path FROM document_revisions r JOIN documents d ON d.id=r.document_id WHERE d.workspace_id=$1', [workspace])).rows;
    await db.query('DELETE FROM documents WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM projects WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM users WHERE workspace_id=$1', [workspace]);
    await db.query('DELETE FROM workspaces WHERE id=$1', [workspace]);
    await Promise.all([...new Set([...paths, ...originals.map(row => row.storage_path)])].map(path => rm(path, { force: true })));
    await closeDb();
  }
});
