// Check declarations before archiving, and repeat the URL check at dispatch.
// Ordinary metadata (e.g. ?client=agent-plugin) must not act as a secret store.
export const credentialField = /authorization|cookie|secret|token|api[-_]?key|password|signature|(?:^|[-_])(?:auth|key|sig|credentials?|jwt|bearer)(?:$|[-_])/iu;
export function hasUrlCredentials(url:URL) {
  return !!(url.username || url.password || [...url.searchParams.keys()].some(key =>
    credentialField.test(key) || /key|auth/iu.test(key)));
}
