// A directional check of the JSON, multipart, binary and stream contracts used
// by Ferae. Run separately for each host. Documentation and examples may change.
import { historicalContract } from './contract-corrections.mjs';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const method = /^(get|post|patch|put|delete|head|options|trace)$/;
const set = items => new Set(items ?? []);
const quote = value => JSON.stringify(value);
const difference = (a, b) => [...set(a)].filter(x => !set(b).has(x));
const optional = value => (value && typeof value === 'object' ? value : {});
const pointer = ref => ref.slice(2).split('/').map(k => k.replaceAll('~1', '/').replaceAll('~0', '~'));
function resolver(doc) {
  return function resolve(value) {
    const seen = new Set();
    while (value?.$ref) {
      const ref = value.$ref;
      if (!ref.startsWith('#/') || seen.has(ref)) throw new Error('Unsupported reference ' + ref);
      seen.add(ref);
      value = pointer(ref).reduce((parent, key) => parent?.[key], doc);
      if (!value) throw new Error('Missing reference ' + ref);
    }
    return value ?? {};
  };
}

export function operations(doc) {
  if (!doc.paths || !doc.openapi?.startsWith('3.')) throw new Error('Expected OpenAPI 3');
  const resolve = resolver(doc);
  const index = new Map(), ids = new Set();
  for (const [route, item] of Object.entries(doc.paths)) {
    for (const [verb, op] of Object.entries(item)) {
      if (!method.test(verb)) continue;
      const key = verb.toUpperCase() + ' ' + route;
      if (!op.operationId || ids.has(op.operationId)) throw new Error(key + ' has a missing or duplicate operationId');
      ids.add(op.operationId);
      const params = new Map();
      for (const parameter of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
        const field = resolve(parameter);
        const parameterKey = field.in + '.' + (field.in === 'header' ? field.name.toLowerCase() : field.name);
        if (params.has(parameterKey)) throw new Error(key + ' has duplicate parameter ' + parameterKey);
        params.set(parameterKey, field);
      }
      index.set(key, { ...op, params, security: op.security ?? doc.security ?? [] });
    }
  }
  return index;
}

/** Return stable, reviewable diagnostics. A request is written by an old
 * client and read by the new server. For a response the direction reverses. */
export function compatibilityIssues(before, after) {
  before = historicalContract(before);
  after = historicalContract(after);
  const legacy = resolver(before), current = resolver(after);
  const oldOps = operations(before), newOps = operations(after);
  const issues = new Set();
  let operation = '';
  const report = (field, issue) => issues.add(operation + ' ' + field + ' ' + issue);
  function schema(oldValue, newValue, field, input, seen = []) {
    const a = legacy(oldValue), b = current(newValue);
    if (seen.some(([x,y]) => x === a && y === b)) return;
    const stack = [...seen, [a,b]];
    const [producer, consumer] = input ? [a,b] : [b,a];
    const type = s => s.type ?? (s.properties ? 'object' : s.items ? 'array' : undefined);
    if (type(a) && type(b) && !isDeepStrictEqual(type(a), type(b)) &&
        !(type(producer) === 'integer' && type(consumer) === 'number')) {
      report(field, 'changed type ' + type(a) + ' -> ' + type(b));
    }
    if (a.format && b.format && a.format !== b.format) report(field, 'changed format ' + a.format + ' -> ' + b.format);
    if (producer.nullable && !consumer.nullable) report(field, input ? 'rejects null' : 'may return null');
    if (consumer.enum) {
      if (producer.enum) {
        const unsupported = difference(producer.enum, consumer.enum).filter(x => x !== null || !consumer.nullable);
        if (unsupported.length) report(field, 'unsupported enum ' + quote(unsupported));
      } else report(field, input ? 'new enum restriction' : 'lost enum restriction');
    }
    for (const key of ['minLength','minItems','minimum','minProperties','maxLength','maxItems','maximum','maxProperties']) {
      if (consumer[key] === undefined) continue;
      if (producer[key] === undefined || (key.startsWith('min') ? consumer[key] > producer[key] : consumer[key] < producer[key])) {
        report(field, key + ' ' + (a[key] ?? '*') + ' -> ' + (b[key] ?? '*'));
      }
    }
    if (consumer.pattern && consumer.pattern !== producer.pattern) report(field, 'changed pattern ' + quote(consumer.pattern));
    if (consumer.uniqueItems && !producer.uniqueItems) report(field, 'changed uniqueness');
    for (const key of difference(consumer.required, producer.required)) {
      report(field + '.' + key, input ? 'new required field' : 'no longer guaranteed');
    }
    for (const [name, oldProp] of Object.entries(optional(a.properties))) {
      const newProp = b.properties?.[name];
      if (!newProp) report(field + '.' + name, 'removed field');
      else schema(oldProp, newProp, field + '.' + name, input, stack);
    }
    if (a.items) {
      if (!b.items) report(field, 'lost item schema');
      else schema(a.items, b.items, field + '[]', input, stack);
    }
    if (a.additionalProperties && typeof a.additionalProperties === 'object' && b.additionalProperties && typeof b.additionalProperties === 'object') {
      schema(a.additionalProperties, b.additionalProperties, field + '.*', input, stack);
    }
    if (input && b.additionalProperties === false && a.additionalProperties !== false && a.properties) {
      report(field, 'closed request object');
    }
    for (const group of ['oneOf','anyOf','allOf']) {
      const source = a[group], target = b[group];
      if (!source && !target) continue;
      if (!source || !target) { report(field, 'changed ' + group); continue; }
      // Match tagged unions by the actual discriminator where available.
      const tags = s => Object.entries(s.properties ?? {}).filter(([,v]) => v.enum?.length === 1);
      const candidates = new Set(target.map((_,i) => i));
      for (const [i,old] of source.entries()) {
        const tag = tags(legacy(old));
        const match = pred => [...candidates].find(j => pred(current(target[j])));
        let j = match(s => isDeepStrictEqual(legacy(old), s));
        if (j === undefined && tag.length) j = match(s => tag.every(([k,v]) => s.properties?.[k]?.enum?.includes(v.enum[0])));
        if (j === undefined && candidates.has(i)) j = i;
        if (j === undefined) { report(field, 'removed ' + group + '[' + i + ']'); continue; }
        candidates.delete(j);
        schema(old, target[j], field + '.' + group + '[' + i + ']', input, stack);
      }
      if (candidates.size && ((!input && group !== 'allOf') || (input && group === 'allOf'))) report(field, 'new ' + group + ' variants');
    }
  }
  const content = (oldBody, newBody, field, input) => {
    const a = legacy(oldBody), b = current(newBody);
    if (input && b.required && !a.required) report(field, 'now required');
    for (const [mime, oldPart] of Object.entries(a.content ?? {})) {
      const part = b.content?.[mime];
      if (!part) report(field, 'removed ' + mime);
      else schema(oldPart.schema, part.schema, field + '[' + mime + ']', input);
    }
    if (!input) {
      const names = new Map(Object.entries(b.headers ?? {}).map(([name,h])=>[name.toLowerCase(),h]));
      for (const [name,header] of Object.entries(a.headers ?? {})) {
        const next = names.get(name.toLowerCase());
        if (!next) report(field, 'removed header ' + name);
        else schema(legacy(header).schema, current(next).schema, field + '.' + name, false);
      }
    }
  };
  for (const [key, op] of oldOps) {
    operation = key;
    const next = newOps.get(key);
    if (!next) { report('route', 'removed'); continue; }
    if (op.operationId !== next.operationId) report('operationId', op.operationId + ' -> ' + next.operationId);
    for (const choice of op.security.length ? op.security : [{}]) {
      const allowed = next.security.length ? next.security : [{}];
      if (!allowed.some(rule => Object.entries(rule).every(([scheme, scopes]) =>
        Object.hasOwn(choice,scheme) && !difference(scopes,choice[scheme]).length))) report('security', 'removed authentication choice ' + quote(choice));
    }
    for (const [name,param] of op.params) {
      const field = next.params.get(name);
      if (!field) report(name, 'removed parameter');
      else schema(param.schema, field.schema, name, true);
    }
    for (const [name,param] of next.params) {
      if (param.required && !op.params.get(name)?.required) report(name, 'now required');
    }
    content(op.requestBody, next.requestBody, 'request', true);
    for (const [code,response] of Object.entries(op.responses ?? {})) {
      if (!next.responses?.[code]) report(code, 'removed response');
      else content(response, next.responses[code], code, false);
    }
  }
  return [...issues].sort();
}

export function assertCompatible(before, after) {
  const issues = compatibilityIssues(before, after);
  if (issues.length) throw new Error('Incompatible OpenAPI changes\n' + issues.join('\n'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [prior, latest = 'docs/openapi.json'] = process.argv.slice(2);
  if (!prior) throw new Error('Usage: node scripts/api-compatibility.mjs baseline.json [current.json]');
  const [a,b] = await Promise.all([prior, latest].map(async path => JSON.parse(await readFile(path, 'utf8'))));
  assertCompatible(a,b);
  console.log('Preserved ' + operations(a).size + ' of ' + operations(b).size + ' operations');
}
