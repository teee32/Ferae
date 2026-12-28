// Independent of the application checkout. Dynamic imports point at exactly one real tree.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sha, epubExpectation } from './benchmark-processing-matrix.corpus.mjs';

const revision = 'aaaaaaaa-aaaa-5aaa-aaaa-aaaaaaaaaaaa';
const document = 'bbbbbbbb-bbbb-5bbb-abbb-bbbbbbbbbbbb';
const json = value => JSON.parse(JSON.stringify(value));
const hashJson = value => sha(JSON.stringify(value));
// Mirror the public identity rule independently, including the UUID version and variant.
function id(rev, ordinal, text) {
  const h = sha(rev + ':' + ordinal + ':' + text);
  return [h.slice(0, 8), h.slice(8, 12), '5' + h.slice(13, 16), 'a' + h.slice(17, 20), h.slice(20, 32)].join('-');
}

function digestArray(rows, map = row => row) {
  const hash = createHash('sha256').update('[');
  for (const [index, row] of rows.entries()) {
    if (index) hash.update(',');
    hash.update(JSON.stringify(map(row, index)));
  }
  return hash.update(']').digest('hex');
}

// Verify every lexical row, immutable source ID, locator and the exact JSON publication
// fingerprint. Compare bounded batches even for a multi-chunk input.
async function checkPublication(db, item, blocks, ranges, nodes) {
  const rev = item.revision_id;
  const fingerprint = digestArray(blocks, block => ({ ...block, locator: { ...block.locator, revision_id: rev } }));
  const result = await db.query('SELECT i.fingerprint,i.block_count,i.parser_version FROM document_indexes i ' +
    'JOIN document_revisions r ON r.id=i.revision_id JOIN documents d ON d.id=r.document_id ' +
    "WHERE d.id=$2 AND d.current_revision_id=$1 AND r.id=$1 AND r.parse_status='ready'", [rev, item.document_id]);
  assert.deepEqual(result.rows, [{ fingerprint, block_count: blocks.length, parser_version: item.plan.legacy }]);
  const rows = (await db.query('SELECT target,nodes,source_fingerprint,block_count FROM document_enrichments WHERE revision_id=$1 ORDER BY target', [rev])).rows;
  assert.deepEqual(rows.map(row => row.target), nodes ? ['lexical', 'structure'] : ['lexical']);
  for (const row of rows) {
    assert.equal(row.source_fingerprint, fingerprint);
    assert.equal(row.block_count, blocks.length);
  }
  const count = await db.query('SELECT count(*)::int n FROM source_blocks WHERE revision_id=$1', [rev]);
  assert.equal(count.rows[0].n, blocks.length);
  const terms = createHash('sha256');
  const ids = new Map();
  for (let first = 0; first < blocks.length; first += 128) {
    const page = (await db.query(
      'SELECT b.id,b.ordinal,b.text,b.heading,b.locator,b.content_hash,b.parser_version,b.normalized_text,b.search_vector::text,l.terms::text FROM source_blocks b ' +
      'JOIN source_lexical_indexes l ON l.block_id=b.id AND l.content_hash=b.content_hash ' +
      'WHERE b.revision_id=$1 AND b.document_id=$2 AND b.ordinal>=$3 AND b.ordinal<$4 ORDER BY b.ordinal',
      [rev, item.document_id, first, first + 128])).rows;
    assert.equal(page.length, Math.min(128, blocks.length - first));
    for (const [index, row] of page.entries()) {
      const ordinal = first + index;
      const block = blocks[ordinal];
      assert.equal(row.ordinal, ordinal);
      assert.equal(row.id, id(rev, ordinal, block.text));
      assert.equal(row.parser_version, item.plan.legacy);
      assert.equal(row.content_hash, sha(block.text));
      assert.equal(row.text, block.text);
      assert.equal(row.heading, block.heading);
      assert.deepEqual(row.locator, json({ ...block.locator, revision_id: rev }));
      terms.update(JSON.stringify([row.normalized_text, row.search_vector, row.terms])).update('\n');
      ids.set(id(revision, ordinal, block.text), row.id);
    }
  }
  if (nodes) {
    const keys = new Map(ranges.map(range => [id(revision, 0, range.key), id(rev, 0, range.key)]));
    const actual = rows[1].nodes;
    assert.equal(actual.length, nodes.length);
    for (const [index, node] of nodes.entries()) {
      assert.equal(node.id, id(revision, 0, ranges[index].key));
      const expected = {
        ...node, id: keys.get(node.id), parent_id: node.parent_id === null ? null : keys.get(node.parent_id),
        locator: { ...node.locator, revision_id: rev },
        block_spans: node.block_spans.map(span => ({ ...span, source_block_id: ids.get(span.source_block_id) })),
      };
      assert.deepEqual(actual[index], json(expected));
    }
  }
  return terms.digest('hex');
}

export async function verifier(load, db) {
  const { withProcessingContext } = await load('processing/context');
  const { splitSource } = await load('processing/text');
  const { decodeSource, parseSource } = await load('research/sources');
  const { blockId, tokenize } = await load('research/text');
  const { markdownStructure } = await load('research/structure');
  const { bindSourceStructure } = await load('processing/structure');
  const { parseEpubFile } = await load('processing/epub');
  const { parsePdfFile } = await load('research/pdf-parser');
  const { parsePdfPage, pdfPageBlocks } = await load('processing/pdf');

  return async (item, time, verify) => withProcessingContext(1, item.sha256, async () => {
    const bytes = await time('read_original', () => readFile(item.path));
    assert.equal(sha(bytes), item.sha256, 'Published original changed');
    const ranges = [];
    let blocks, text;
    const poppler = [];
    if (item.format === 'pdf') {
      // Native import uses PDF.js. Only the independent bbox conversion uses pdf_text.
      blocks = await time('pdfjs', () => parsePdfFile(item.path));
      for (const [i, xml] of item.pages.entries()) {
        const page = await time('pdf_bbox', () => parsePdfPage(xml, i + 1));
        const result = await time('pdf_blocks', () => pdfPageBlocks(page, revision));
        assert.ok(page.words.length && result.length);
        poppler.push({ words: page.words.length, page: hashJson(page), blocks: digestArray(result) });
      }
    } else if (item.format === 'epub') {
      blocks = await time('epub_and_ranges', () => parseEpubFile(item.path, undefined, ranges, item.sha256));
      const expected = epubExpectation(item.sha256);
      assert.equal(blocks.length, expected.block_count);
      assert.equal(ranges.length, expected.range_count);
    } else {
      text = await time('decode_utf8', () => decodeSource(bytes));
      const parts = await time('split', () => splitSource(text));
      blocks = await time('source_locator', () => parseSource(text, item.file, item.format === 'latex' ? 'tex' : 'markdown', parts));
      if (item.format === 'markdown') {
        for (const range of await time('markdown_ast', () => markdownStructure(text, item.file))) ranges.push(range);
      }
    }
    assert.ok(blocks.length > 0);
    const sources = blocks.map((block, ordinal) => {
      const { start, end, quote } = block.locator;
      assert.equal(block.text, quote);
      if (text !== undefined) assert.equal(quote, text.slice(start, end), 'UTF-16 offset mismatch');
      if (item.format !== 'pdf') assert.equal(end - start, quote.length);
      const key = blockId(revision, ordinal, block.text);
      assert.equal(key, id(revision, ordinal, block.text));
      return { ...block, id: key, document_id: document, revision_id: revision, ordinal, content_hash: sha(block.text) };
    });
    const structured = ['markdown', 'epub'].includes(item.format);
    const nodes = structured ? await time('bind', () => bindSourceStructure(revision, ranges, sources)) : null;
    if (structured) assert.ok(nodes.length === ranges.length && nodes.length > 0);
    // Fixed-size batches avoid retaining an entire large document's segmented tokens.
    const tokens = createHash('sha256');
    for (let i = 0; i < blocks.length; i += 32) {
      const batch = blocks.slice(i, i + 32);
      const prepared = await time('tokenize_batch', () => batch.map(block => tokenize(block.text)));
      tokens.update(JSON.stringify(prepared)).update('\n');
    }
    const identity = {
      n: blocks.length, ranges: ranges.length, blocks: digestArray(blocks), sources: digestArray(sources),
      range_hash: digestArray(ranges), structure: nodes && digestArray(nodes), tokens: tokens.digest('hex'), poppler,
    };
    // The published EPUB corpus is pinned independently of either implementation.
    if (item.format === 'epub') {
      const expected = epubExpectation(item.sha256);
      assert.equal(identity.blocks, expected.blocks);
      assert.equal(identity.structure, expected.structure);
    }
    return { identity, lexical: verify ? await checkPublication(db, item, blocks, ranges, nodes) : undefined };
  }, item.plan);
}
