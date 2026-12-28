// Copied into a new consumer alongside both npm tarballs. Only the trusted app
// sees this API. The iframe and Worker receive neither client nor session.
export { createFeraeClient } from '@ferae/client';
export { mountExtension } from '@ferae/extension-host';
