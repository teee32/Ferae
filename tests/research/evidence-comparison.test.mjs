import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { prepareComparison } from '../../examples/evidence-comparison/run.ts';
import { client } from '../../scripts/work-client.mjs';
import { comparisons, comparisonClaim, excerpt, proposalFor } from '../../sdk/client/src/protocol/science/compare-evidence.ts';
import { capabilityProject } from '../contracts/capability-project.mjs';

test('side-by-side excerpts use exact cited text, preserve units and treat searches literally', () => {
  const quote = '# Title 8 mm\n\n> Peak deflection 0.08 mm';
  assert.deepEqual(excerpt(quote, ''), { before: '', term: '', after: 'Peak deflection 0.08 mm' });
  assert.deepEqual(excerpt(quote, 'mm'), { before: 'Peak deflection 0.08 ', term: 'mm', after: '' });
  assert.equal(excerpt(quote, '.*'), null);
  assert.equal(excerpt(quote, 'Title').before, '# ');
  const long = excerpt('📚'.repeat(50) + 'x0.07' + '📚'.repeat(151), '0.07');
  assert.ok(long.before.startsWith('…') && long.after.endsWith('…'));
  assert.equal(long.before.isWellFormed() && long.after.isWellFormed(), true);
});

test('PDF decimal search highlights exactly the source characters across typesetting gaps', () => {
  const raw = 'H 0 = (67 . 4 ± 0 . 5) km s − 1 Mpc − 1';
  const part = excerpt(raw, '67.4', 'pdf');
  assert.deepEqual(part, { before: 'H 0 = (', term: '67 . 4', after: ' ± 0 . 5) km s − 1 Mpc − 1' });
  assert.equal(part.before + part.term + part.after, raw);
  assert.equal(excerpt('H 0 = 73\u2009.\u00a004 ± 1 . 04', '73.04', 'pdf').term, '73\u2009.\u00a004');
  assert.equal(excerpt('67 . 4 or 67.4', '67.4', 'pdf').before, '67 . 4 or ');
  for (const other of ['167 . 4', '67 . 41', '6 7 . 4', '67 .\n4', '67 x 4']) {
    assert.equal(excerpt(other, '67.4', 'pdf'), null);
  }
  assert.equal(excerpt(raw, '67.4', 'markdown'), null);
  assert.equal(excerpt(raw, '67.*', 'pdf'), null);
});

test('compare by hypothesis and document, omit pending references and personal notes from proposals', () => {
  const row = (id, doc, stance) => ({ id, stance, hypothesis_id: 'h', note: 'private observation',
    source: { document_id: doc, source_block_id: id, quote: 'private text' } });
  const draft = { hypotheses: [{ id: 'h' }], evidence: [row('one', 'paperA', 'support'), row('two', 'paperA', 'refute')] };
  assert.deepEqual(comparisons(draft), []);
  draft.evidence.push(row('three', 'paperB', 'pending'));
  assert.equal(comparisons(draft)[0].conflict, false);
  draft.evidence.push(row('four', 'paperB', 'refute'));
  assert.equal(comparisons(draft)[0].conflict, true);
  const claim = { ...comparisonClaim(draft.evidence), text: 'Check the sampling period' };
  assert.deepEqual(claim.evidence_ids, ['one', 'two', 'four']);
  const proposal = proposalFor(draft, claim, 'Review', false);
  assert.match(proposal.conflict, /相反立场/);
  assert.doesNotMatch(JSON.stringify(proposal), /private|three/);
  assert.equal(proposalFor(draft, claim, 'Review', true).conflict, '');
  assert.throws(() => proposalFor(draft, { ...claim, evidence_ids: ['three'] }, 'Review', true));
  draft.evidence[3].source = null;
  assert.equal(comparisons(draft)[0].conflict, false);
  assert.throws(() => proposalFor(draft, claim, 'Review', false));
});

test('two published Hubble estimates: real upload, parser, evidence, correction, knowledge review and new session', {
  skip: process.env.FERAE_INTEGRATION_TESTS !== '1',
}, async t => {
  const data = await mkdtemp(join(process.cwd(), 'work', 'comparison-'));
  process.env.DATA_DIR = data;
  t.after(() => rm(data, { recursive: true, force: true }));
  const { db, app, editor, owner, project, api } = await capabilityProject(t);
  const { config } = await import('../../server/config.ts');
  const { hashToken } = await import('../../server/auth.ts');
  const { startResearchWorker } = await import('../../server/research/worker.ts');
  const stop = await startResearchWorker();
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  async function login() {
    const token = randomUUID(), id = randomUUID();
    await db.query("INSERT INTO sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
      [id, editor.id, hashToken(token)]);
    return { id, api: client(address, token, config.publicOrigin) };
  }
  try {
    const initial = await login();
    const saved = await prepareComparison(initial.api, project);
    const path = '/projects/' + project + '/science/' + saved.id;
    const knowledge = '/projects/' + project + '/knowledge';
    const { draft } = saved;
    assert.equal(comparisons(draft)[0].conflict, true);
    assert.equal(draft.plan.confirmed, false);
    assert.equal(draft.claims[0].text, '');
    assert.match(draft.evidence[0].source.quote, /1807\.06209v4[\s\S]*67\.4/);
    assert.match(draft.evidence[1].source.quote, /2112\.04510v3[\s\S]*73\.04/);
    await api(owner, path, undefined, 404);
    await api(editor, path + '/export?version=' + saved.version, undefined, 409);
    assert.equal((await api(owner, knowledge + '/search', { status: 'proposed' })).items.length, 0);

    const correction = 'Planck 在基础 ΛCDM 下推断 67.4，SH0ES 距离阶梯给出 73.04。仅前者低于 70 km/s/Mpc。';
    draft.claims[0].text = correction;
    draft.plan.confirmed = true;
    const revision = await api(editor, path, { version: saved.version, draft }, 200, {}, 'PUT');
    await api(editor, path, { version: saved.version, draft }, 409, {}, 'PUT');
    const proposal = proposalFor(draft, draft.claims[0], '哈勃常数比较', true);
    const pending = await api(editor, knowledge, proposal);
    assert.equal(pending.status, 'proposed');
    assert.equal((await api(owner, knowledge + '/search', { scope: 'research' })).items.length, 0);
    const reviewed = await api(owner, knowledge + '/' + pending.entry_id + '/review', {
      action: 'approve', expected_version: pending.version, note: '核对两篇摘要中的不同方法',
    });
    assert.equal(reviewed.status, 'confirmed');
    const { items } = await api(editor, knowledge + '/search', { scope: 'research' });
    assert.equal(items[0].entry_id, pending.entry_id);
    assert.ok(items[0].content.includes(correction));
    assert.equal(items[0].sources.length, 2);

    await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [initial.id]);
    await assert.rejects(initial.api.get(path), { status: 401 });
    const fresh = await login();
    const restored = await fresh.api.get(path);
    assert.deepEqual(restored, revision);
    const { markdown } = await fresh.api.get(path + '/export?version=' + restored.version);
    assert.ok(markdown.includes(correction));
    for (const { source } of restored.draft.evidence) {
      assert.equal(source.locator.type, 'markdown');
      assert.equal(source.locator.start_line, 1);
      assert.ok(markdown.includes(source.revision_id));
      assert.ok(markdown.includes(source.source_block_id));
      assert.ok(markdown.includes(source.content_hash));
      assert.ok(markdown.includes(source.source_fingerprint));
      const pin = items[0].sources.find(pin => pin.source_block_id === source.source_block_id);
      assert.equal(pin.revision_id, source.revision_id);
      assert.equal(pin.source_fingerprint, source.source_fingerprint);
      assert.equal(pin.content_hash, source.content_hash);
      const restoredSource = (await fresh.api.get(knowledge + '/' + pending.entry_id)).items[0].sources
        .find(pin => pin.source_block_id === source.source_block_id);
      assert.deepEqual(restoredSource.locator, source.locator);
      assert.equal(restoredSource.quote, source.quote);
    }
    const first = restored.draft.evidence[0].source.document_id;
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2', [project, first]);
    assert.equal((await fresh.api.get(path)).draft.evidence[0].source, null);
    await assert.rejects(fresh.api.get(path + '/export?version=' + restored.version), { status: 409 });
    assert.equal((await api(owner, knowledge + '/search', { scope: 'research' })).items.length, 0);
    await api(editor, knowledge, proposal, 409);
  } finally { await stop(); }
});
