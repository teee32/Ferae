// OpenAPI 3.0 uses draft-04 boolean bounds. Ajv 8 expects draft-07 numbers.
export function bounds(value) {
  if (!value || typeof value !== 'object') return;
  for (const side of ['Minimum', 'Maximum']) {
    const key = 'exclusive' + side;
    if (value[key] === false) delete value[key];
    if (value[key] === true) value[key] = value[side.toLowerCase()];
  }
  Object.values(value).forEach(bounds);
}
