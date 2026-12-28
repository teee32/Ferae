import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export async function measurements(synthesis) {
  // Import an actual source and derive the CSV from its four recorded
  // latencies. No direct inserts of documents, index rows or task outcomes.
  // Verbatim excerpt of docs/agent-platform-local-model.md at 079661574794a3fff9b2910374d75deadf1de40f.
  // Include the blank line separating the recorded section from the next heading.
  const section = await readFile(new URL('./platform-study-source.txt', import.meta.url), 'utf8') + '\n';
  assert.equal(createHash('sha256').update(section).digest('hex'), 'f3afabf81af49ec214315f0609c3ec0ed1e810646b6cc8366317193a69cd4ad0');
  // For the report experiment the selected source is the original title and
  // measured table. Do not crop the report or rewrite it en route to the model.
  const excerpt = synthesis ? section.split('\n')[0] + '\n\n' +
    section.split('\n').filter(line => line.startsWith('|')).join('\n') + '\n' : section;
  const values = [...excerpt.matchAll(/\| ([0-9,]+) ms \|/g)].map(([, n]) => Number(n.replaceAll(',', '')));
  assert.deepEqual(values, [16150, 16509, 10149, 10954]);
  return { excerpt, values };
}

export async function verifyTurn(db, sdk, group, lead, provider, grant, owner, metrics, response, expectLength = false) {
  assert.equal(lead.attempts, 1);
  assert.equal(lead.provider_revision_id, provider.revision_id);
  assert.equal(response.model, provider.model);
  assert.equal(response.choices[0].finish_reason, expectLength ? 'length' : 'stop');
  assert.equal(response.timings.cache_n, 0);
  const { items } = await sdk.agents.steps(group.id, lead.run_id);
  assert.equal(items.length, 1);
  const { rows } = await db.query(`SELECT input_tokens,output_tokens,latency_ms,status FROM model_usage WHERE
    job_id=$1 AND provider_id=$2 AND grant_id=$3 AND revision_id=$4 AND project_id=$5 AND user_id=$6 AND model=$7`,
  [lead.run_id, provider.id, grant.id, grant.revision_id, group.project_id, owner, provider.model]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, expectLength ? 'failed' : 'success');
  if (expectLength) {
    assert.equal(items[0].status, 'failed');
    assert.equal(items[0].reason_code, 'model_incomplete');
    assert.equal(items[0].output, null);
  }
  assert.equal(response.timings.prompt_n, metrics.prompt);
  assert.equal(response.timings.predicted_n, metrics.generated);
  assert.equal(response.usage.prompt_tokens, metrics.prompt);
  assert.equal(response.usage.completion_tokens, metrics.generated);
  for (const field of ['input_tokens', 'output_tokens']) {
    const tokens = field === 'input_tokens' ? metrics.prompt : metrics.generated;
    assert.ok(tokens > 0);
    assert.equal(lead.usage[field], tokens);
    assert.equal(items[0].usage[field], tokens);
    assert.equal(rows[0][field], tokens);
  }
  return rows[0].latency_ms;
}
