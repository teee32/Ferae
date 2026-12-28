import { feraeSetting } from '../environment.js';
/** Runtime switches affect new work only. Saved versions never consult the registry. */
export function packageEnabled(name: string) {
  return !feraeSetting('DISABLED_DOMAIN_PACKAGES')?.split(',').map(s => s.trim()).includes(name);
}
