import { requireCheck } from '../stdio-bundle/offline.js';

// Restrict markers and versions to a small deterministic subset. Never ask pip
// to resolve dependencies or import a wheel to inspect its metadata.
export const canonical = (name: string) => name.toLowerCase().replace(/[._-]+/g, '-');
export const stable = /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){0,3}$/;

function matches(version: string, spec: string, python = false) {
  const actual = version.split('.').map(Number);
  return spec.split(',').every(part => {
    const rule = /^(==|!=|>=|<=|>|<)\s*([\d.]+)$/.exec(part.trim());
    requireCheck(rule && stable.test(rule[2]), 'Unsupported version requirement');
    const expected = rule[2].split('.').map(Number);
    requireCheck(!python || expected.length <= 2, 'Only Python major.minor requirements are supported');
    let diff = 0;
    for (let n = 0; n < 4 && !diff; n++) diff = (actual[n] ?? 0) - (expected[n] ?? 0);
    switch (rule[1]) {
      case '==': return diff === 0;
      case '!=': return diff !== 0;
      case '>': return diff > 0;
      case '>=': return diff >= 0;
      case '<': return diff < 0;
      case '<=': return diff <= 0;
    }
  });
}

export interface Distribution {
  version: string;
  requiresPython?: string;
  requires: string[];
}

export function checkRequirements(root: string, python: string, packages: Map<string, Distribution>) {
  const seen = new Set([root]);
  for (const key of seen) {
    const pkg = packages.get(key)!;
    requireCheck(!pkg.requiresPython || matches(python, pkg.requiresPython, true), 'Incompatible Python version');
    for (const requirement of pkg.requires) {
      const [spec, marker, ...more] = requirement.split(';').map(v => v.trim());
      requireCheck(!more.length && marker !== '', 'Unsupported environment marker');
      if (marker) {
        if (/^extra\s*==\s*(['"])[\w.-]+\1$/.test(marker)) continue;
        const condition = /^python_version\s*(==|!=|>=|<=|>|<)\s*(['"])(\d+\.\d+)\2$/.exec(marker);
        requireCheck(condition, 'Unsupported environment marker');
        if (!matches(python, condition[1] + condition[3], true)) continue;
      }
      const parsed = /^([a-z0-9][a-z0-9._-]*)\s*(.*)$/i.exec(spec);
      requireCheck(parsed, 'Unsupported wheel requirement');
      const name = canonical(parsed[1]);
      const dep = packages.get(name);
      requireCheck(dep && (!parsed[2] || matches(dep.version, parsed[2])), 'Missing or incompatible locked wheel');
      seen.add(name);
    }
  }
  requireCheck(seen.size === packages.size, 'Unexpected wheel outside the dependency closure');
}
