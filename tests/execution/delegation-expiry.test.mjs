import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { binding, setup } from './external-fixture.mjs';

test(
  'a locked grant may still expire before the final write',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
  },
  async (t) => {
    const { db, alice, grant, api, project, base, terminal } = await setup(t);
    const csv = await alice.save({ kind: 'csv', project_id: project }, Buffer.from('x,y\n0,1\n1,2\n'));
    const input_version_ids = [csv.id];

    await t.test('file publication waits for project rules, then rolls back the advanced head', async () => {
      const { token, client } = await grant(alice, {
        scopes: ['file.publish'],
        version_ids: input_version_ids,
        output_kinds: ['markdown'],
      });
      const blocker = await db.connect();
      let result;
      try {
        await blocker.query('BEGIN');
        const {
          rows: [locked],
        } = await blocker.query(
          'SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(7631043,hashtext($1::uuid::text))',
          [project],
        );
        await db.query(
          "UPDATE external_clients SET expires_at=clock_timestamp()+interval '3 seconds' WHERE id=$1",
          [client.id],
        );
        result = assert.rejects(
          api(token)('publish_file', {
            idempotency_key: randomUUID(),
            kind: 'markdown',
            input_version_ids,
            data_base64: Buffer.from('late report').toString('base64'),
          }),
          { code: 'external_denied' },
        );
        const signal = AbortSignal.timeout(5000);
        for (;;) {
          const { rowCount } = await db.query(
            'SELECT 1 FROM pg_locks WHERE NOT granted AND $1=ANY(pg_blocking_pids(pid))',
            [locked.pid],
          );
          if (rowCount) break;
          await wait(15, undefined, { signal });
        }
        // Prove the operation reached the publication fence before expiry.
        const {
          rows: [clientState],
        } = await db.query(
          'SELECT extract(epoch FROM expires_at-clock_timestamp())::float8 AS remaining FROM external_clients WHERE id=$1',
          [client.id],
        );
        assert.ok(clientState.remaining > 0);
        await blocker.query('SELECT pg_sleep($1)', [clientState.remaining + 0.01]);
      } finally {
        try {
          await blocker.query('ROLLBACK');
        } finally {
          blocker.release();
        }
      }
      await result;
      assert.equal(
        (await db.query('SELECT id FROM work_versions WHERE external_client_id=$1', [client.id])).rowCount,
        0,
      );
      assert.equal(
        (
          await db.query(
            "SELECT id FROM work_artifacts WHERE project_id=$1 AND kind='markdown' AND head_id IS NOT NULL",
            [project],
          )
        ).rowCount,
        0,
      );
    });

    await t.test(
      'a run grant expiring between validation and terminal status rolls back the sealed output',
      async () => {
        const operation = { ...binding, input_version_ids, kind: 'svg' };
        const approvals = base + '/run-approvals';
        const approval = await alice.post(approvals, operation);
        await alice.post(approvals + '/' + approval.id + '/review', {
          action: 'approve',
          reason: 'one chart',
          expires_at: new Date(Date.now() + 60000).toISOString(),
        });
        // Inject elapsed time at a precise point inside this isolated schema.
        // The simulated expiry must roll back with the entire failed publication.
        await db.query(`CREATE FUNCTION expire_during_finish() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE run_approvals SET expires_at=clock_timestamp() WHERE id=NEW.approval_id;
        RETURN NEW;
      END $$;
      CREATE TRIGGER expire_during_finish BEFORE UPDATE OF publication_ms ON executor_runs
      FOR EACH ROW WHEN (NEW.approval_id IS NOT NULL) EXECUTE FUNCTION expire_during_finish()`);
        const run = await alice.post(
          '/runs',
          { ...operation, project_id: project, approval_id: approval.id },
          randomUUID(),
        );
        assert.equal((await terminal(run.id)).status, 'failed');
        const received = await alice.get('/runs/' + run.id);
        assert.equal(received.dispatch_checks, 1);
        assert.equal(received.status, 'failed');
        assert.equal(received.error_code, 'approval_required');
        assert.equal(received.result, null);
        assert.equal((await db.query('SELECT 1 FROM work_versions WHERE run_id=$1', [run.id])).rowCount, 0);
        assert.equal(
          (await db.query('SELECT used_runs FROM run_approvals WHERE id=$1', [approval.id])).rows[0].used_runs,
          1,
        );
      },
    );
  },
);
