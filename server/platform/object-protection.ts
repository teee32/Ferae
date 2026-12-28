import type { PoolClient } from '../db.js';
import { artifactRules } from '../edits/artifacts.js';
import { catalog } from '../edits/objects.js';
import type { Version } from '../runs/versions.js';
import type { ProtectedRange } from './changes.js';

/** Line highlights are hints only. Re-check the full merged candidate at seal,
 * including structural changes that do not intersect the original text span. */
export async function objectRanges(client: PoolClient, head: Version, run: string, text: string): Promise<ProtectedRange[] | null> {
  const applicable = await artifactRules(client, head.artifact_id, run);
  if (!applicable.length) return [];
  if (applicable.some(rule => rule.kind === 'file')) return null;
  const current = catalog('artifact.' + head.kind, text);
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  function line(offset: number) {
    let left = 0, right = starts.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      if (starts[mid] <= offset) left = mid + 1;
      else right = mid;
    }
    return left;
  }
  const result = [];
  for (const rule of applicable) {
    const found = current.lookup(rule);
    if (found.length !== 1) return null;
    const { start, end } = found[0];
    result.push({ start: line(start), end: line(Math.max(start, end - 1)) });
  }
  return result;
}
