// PostgreSQL jsonb rejects NUL, malformed Unicode and excessive nesting. Check
// untrusted JSON before the reservation or settlement statement can fail.
export function validTaskJson(value:unknown,depth=0):boolean {
  if (depth>40) return false;
  if (typeof value==='string') return !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
  if (typeof value==='number') return Number.isFinite(value);
  if (value && typeof value==='object') {
    return Object.entries(value).every(([key,v])=>validTaskJson(key,depth+1) && validTaskJson(v,depth+1));
  }
  return true;
}
