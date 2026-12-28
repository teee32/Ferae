#!/usr/bin/env node
// Check repository paths and GitHub-style section links in maintained guides.
// Parse Markdown so examples inside code fences never become false positives.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, posix, relative, resolve, sep } from 'node:path';
import { unified } from 'unified';
import markdown from 'remark-parse';
import gfm from 'remark-gfm';

const root = process.cwd();
const paths = new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
  encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
}).split('\0').filter(file => file && existsSync(file)));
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
// The capability map links every representative operation to its current
// owner, a test and a developer guide. Validate it against both contracts.
const integration = 'docs/features.md';
const main = JSON.parse(await readFile('docs/openapi.json', 'utf8')).paths;
const workbench = JSON.parse(await readFile('workbench/openapi.json', 'utf8')).paths;
const capabilities = new Set();
let features = 0;
function checkMap(row) {
  const cells = row.children.map(body);
  const problem = reason => errors.push(integration + ':' + row.position.start.line + ' ' + reason);
  if (cells[0] === '能力') return;
  if (cells.length !== 6 || !cells.every(Boolean)) return problem('incomplete capability ' + cells[0]);
  if (capabilities.has(cells[0])) problem('duplicate capability ' + cells[0]);
  capabilities.add(cells[0]);
  features++;
  const route = cells[2];
  if (!row.children[1].children.some(n => n.type === 'link') || row.children[5].children.filter(n => n.type === 'link').length < 2)
    problem('missing implementation, test or guide');
  if (row.children[2].children[0]?.type !== 'inlineCode') problem('missing route or command');
  else if (route.startsWith('Workbench /')) {
    if (!workbench['/api/v1' + route.slice(10)]) problem('unknown Workbench path ' + route);
  } else if (route.startsWith('/')) {
    if (!main['/api/v1' + route]) problem('unknown API path ' + route);
  } else if (route.startsWith('npm run ')) {
    if (!scripts.has(route.slice(8))) problem('unknown npm script ' + route);
  } else if (!['migrate()', 'docker compose'].includes(route)) problem('unknown command ' + route);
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
if (!features) errors.push(integration + ': missing capabilities');
for (const { file, line, url } of targets) {
  const project = /^https:\/\/github\.com\/1GggG1\/Ferae\/(?:blob|tree)\/main\//iu;
  const sameRepo = project.test(url);
  if (!sameRepo && /^(?:https?:|mailto:)/iu.test(url)) continue;
  const [link, fragment] = url.replace(project, '').split('#');
  const path = link.split('?')[0];
  const dest = path
    ? relative(root, resolve(sameRepo ? root : dirname(file), decodeURIComponent(path))).split(sep).join('/') || '.'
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
