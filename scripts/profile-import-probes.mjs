// Narrow, value-free labels for the application's import statements. This is
// intentionally not a general SQL parser. DML counts are attempts, not commits.
import { constants } from 'node:fs';

export function importQuery(statement) {
  const s = typeof statement === 'string' ? statement.toLowerCase().trim().replace(/\s+/g,' ') : '';
  const write = /\b(update [\w.]+ (?:(?:as )?\w+ )?set |insert into |delete from |create (?:temp\w* )?table |copy [\w.]+)/.test(s);
  function group() {
    if (/^(?:begin|commit|rollback)\b/.test(s)) return s.split(/[ ;]/)[0];
    if (s.includes('skip locked')) {
      if (s.includes('for update of r skip locked') && s.includes('update research_jobs')) return 'claim';
      if (s.includes('from upload_sessions') && s.includes('for update skip locked')) return 'claim-upload';
      if (s.includes('for share of d,r,i skip locked')) return 'reconcile';
      if (s.includes('from pdf_render_requests') && s.includes('update pdf_render_requests')) return 'pdf-render-claim';
      if (s.includes('delete from pdf_index_pages') && s.includes('for update of j skip locked')) return 'pdf-staging-cleanup';
      if (s.includes('from research_jobs j') && s.includes('for update of j skip locked') &&
          s.includes("j.kind='parse'") && s.includes('from document_indexes')) return 'interrupt-probe';
      return 'other-skip-locked';
    }
    if (/pg_advisory_xact_lock\(7631042,/.test(s)) return 'claim-budget-lock';
    if (s.includes('pg_try_advisory_lock(')) return 'try-advisory-lock';
    if (s.includes('pg_advisory_xact_lock(')) return 'advisory-lock';
    if (s.includes('update research_job_attempts') && s.includes('update research_jobs')) return 'finish-attempt';
    if (/\bupdate research_jobs (?:j )?set lease_until=/.test(s)) return 'lease-write';
    if (/\bupdate research_jobs (?:j )?set progress=/.test(s)) return 'checkpoint';
    if (s.includes('insert into research_jobs')) return 'enqueue';
    // The target decides whether an INSERT publishes, even when the SELECT
    // reads from pg_temp. Never put publication in the staging bucket.
    if (/\binsert into source_blocks\b/.test(s)) return 'publish-blocks';
    if (s.includes('insert into document_indexes')) return 'publish-index';
    if (s.includes('insert into source_lexical_indexes')) return 'lexical';
    if (s.includes('insert into document_enrichments')) return 'publish-enrichment';
    if (s.includes('temporary table') || s.includes('create temp table')) return 'staging-ddl';
    if (/\b(?:insert into|copy) (?:pg_temp\.|processing_source_blocks\b|staged\w*|[\w]+_stage\b)/.test(s)) return 'stage';
    if (s.includes('pg_temp.')) return 'stage-other';
    if (/for (no key update|key share|share|update)\b/.test(s)) return 'locked-read';
    if (/^select\b/.test(s)) return 'read';
    return 'other';
  }
  return { group:group(), write };
}

export function exclusiveCreation(flags) {
  if (typeof flags === 'number') {
    const both = constants.O_EXCL | constants.O_CREAT;
    return (flags & both) === both;
  }
  return typeof flags === 'string' && /^(?:[aw]x|x[aw])\+?$/.test(flags);
}

// Preserve identity, synchronous failures and native async rejection behavior.
// Awaiting a synchronous forwarding method in its own finally would stop early.
export function observeReturn(stop, call) {
  if (!stop) return call();
  try {
    const result = call();
    if (typeof result?.then === 'function') result.then(() => stop(), () => stop());
    else stop();
    return result;
  } catch (error) { stop(); throw error; }
}

export function transportMode(phase, event) {
  if (phase === 'start' && typeof event.reused === 'boolean') return event.reused ? 'reused' : 'initial';
  if (['prepare','ipc'].includes(phase) && typeof event.inline === 'boolean') return event.inline ? 'inline' : 'file';
}

// Deterministic synthetic inputs, intentionally distinct from the thousand-file
// benchmark. The short file takes the literal path. The longer one exercises
// GFM, a cross-block paragraph, multi-batch staging and out-of-line UTF-16.
export function diagnosticDocuments() {
  const header = [
    '# Turbine cooling 涡轮试验 😀',
    '## Methods',
    'We compared **cooled** blades with a [reference](#results).',
    '- Ambient pressure\n- Surface temperature',
    '| Run | Pressure |\n| --- | ---: |\n| A | 0.98 |\n| B | 1.03 |',
    '```python\nratio = measured / reference\n```',
    '## Results',
    'Temperature decreased after each calibration. 压力保持稳定。'.repeat(170),
  ];
  const observation = ' Surface probes recorded blade temperature and static pressure during steady flow. ';
  const paragraphs = Array.from({length:420},(_,i) =>
    ('Run ' + String(i+1).padStart(3,'0') + '.' + observation.repeat(18)).slice(0,1360).trimEnd());
  return [
    {filename:'literal.md',text:'# Cooling\n\nSurface pressure remained stable. 中文😀\n'},
    {filename:'complex.md',text:[...header,...paragraphs].join('\n\n') + '\n'},
  ];
}
