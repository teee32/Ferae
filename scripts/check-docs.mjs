#!/usr/bin/env node
// Check repository paths and GitHub-style section links in maintained guides.
// Parse Markdown so examples inside code fences never become false positives.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { unified } from 'unified';
import markdown from 'remark-parse';
import gfm from 'remark-gfm';

const root = process.cwd();
const paths = new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
}).split('\0').filter(Boolean));
const directories = new Set();
for (const file of paths) {
  for (let dir = posix.dirname(file); !directories.has(dir); dir = posix.dirname(dir)) directories.add(dir);
}
const parser = unified().use(markdown).use(gfm);
const docs = new Map();
const targets = [];
const errors = [];
const scripts = new Set(Object.keys(JSON.parse(await readFile('package.json', 'utf8')).scripts));
const body = node => node.value ?? node.children?.map(body).join('') ?? '';
const slug = text => text.toLowerCase().trim().replace(/[^\p{L}\p{M}\p{N}_\- ]/gu, '').replaceAll(' ', '-');
// Only the integration map uses these abbreviations. Validate its branch
// identities and representative routes against the machine-readable contracts,
// so an old URL cannot survive just because its guide still exists.
const integration = 'docs/main-integration.md';
const sources = new Map(JSON.parse(await readFile('docs/api/baselines.json', 'utf8'))
  .filter(row => row.branch !== 'v1-release').map(row => [row.branch, row.commit]));
const main = JSON.parse(await readFile('docs/openapi.json', 'utf8')).paths;
const workbench = JSON.parse(await readFile('workbench/openapi.json', 'utf8')).paths;
const aliases = new Set();
let features = 0;
function checkMap(row) {
  const cells = row.children.map(body);
  const problem = reason => errors.push(integration + ':' + row.position.start.line + ' ' + reason);
  if (cells.length === 4 && /^[A-Z]$/.test(cells[0]) && !/^\d+$/.test(cells[1])) {
    const [code, branch, sha] = cells;
    if (aliases.has(code) || sources.get(branch) !== sha) problem('unknown or stale source ' + branch);
    aliases.add(code);
    sources.delete(branch);
  } else if (cells.length === 7 && cells[1] !== '来源') {
    features++;
    const [, origin, , route] = cells;
    if (!cells.every(Boolean) || !origin.split(' ').every(code => aliases.has(code))) problem('incomplete capability ' + cells[0]);
    if (!row.children[2].children.some(n => n.type === 'link') || row.children[6].children.filter(n => n.type === 'link').length < 2)
      problem('missing implementation, test or guide');
    const url = route.startsWith('D/') ? '/documents/{id}' + route.slice(1) :
      route.startsWith('P/') ? '/projects/{projectId}' + route.slice(1) : route;
    if (!route || row.children[3].children[0]?.type !== 'inlineCode') problem('missing route or command');
    else if (url.startsWith('Workbench /')) {
      if (!workbench['/api/v1' + url.slice(10)]) problem('unknown Workbench path ' + route);
    } else if (url.startsWith('/') && !main['/api/v1' + url]) problem('unknown API path ' + route);
    else if (url.startsWith('npm run ') && !scripts.has(url.slice(8))) problem('unknown npm script ' + route);
  }
}
const guides = ['docs', 'sdk', 'domain-sdk', 'server', 'workbench', 'examples', 'deploy', 'execution', 'scripts'];
for (const file of paths) {
  if (!file.endsWith('.md') || (file.includes('/') && !guides.includes(file.split('/')[0]))) continue;
  const anchors = new Set();
  docs.set(file, anchors);
  const text = await readFile(file, 'utf8');
  const tree = parser.parse(text);
  visit(tree);
  function visit(node) {
    if (file === integration && node.type === 'tableRow') checkMap(node);
    if (node.type === 'heading') {
      const id = slug(body(node));
      let candidate = id;
      for (let suffix = 1; anchors.has(candidate); suffix++) candidate = id + '-' + suffix;
      anchors.add(candidate);
    }
    if (['link', 'definition', 'image'].includes(node.type)) {
      targets.push({ file, line: node.position.start.line, url: node.url });
    }
    // Root maintenance commands. Package-specific commands in other guides
    // are exercised from the corresponding standalone project instead.
    if (node.type === 'code' && ['sh', 'bash'].includes(node.lang) &&
        ['AGENTS.md', 'README.md', 'CONTRIBUTING.md'].includes(file)) {
      for (const [, script] of node.value.matchAll(/^npm run ([a-z0-9:_-]+)/gmi)) {
        if (!scripts.has(script)) errors.push(file + ': unknown npm script ' + script);
      }
    }
    node.children?.forEach(visit);
  }
}
for (const branch of sources.keys()) errors.push(integration + ': missing source ' + branch);
if (!features) errors.push(integration + ': missing capabilities');
for (const { file, line, url } of targets) {
  if (/^(?:https?:|mailto:)/iu.test(url)) continue;
  const [link, fragment] = url.split('#');
  const path = link.split('?')[0];
  const dest = path
    ? relative(root, resolve(dirname(file), decodeURIComponent(path))).split(sep).join('/') || '.'
    : file;
  const problem = reason => errors.push(file + ':' + line + ' ' + reason + ' ' + url);
  if (!paths.has(dest) && !directories.has(dest)) problem('missing');
  else if (fragment && docs.has(dest) && !docs.get(dest).has(decodeURIComponent(fragment))) problem('missing heading');
}
if (errors.length) {
  process.exitCode = 1;
  console.error(errors.sort().join('\n'));
}
console.log('Markdown files:', docs.size, 'Links:', targets.length, 'Capabilities:', features, 'Issues:', errors.length);
