import { ApiError, jsonRequest, type Session, type Transport } from './api.js';
import { evaluatePasskeyPrf } from './crypto/passkey.js';
import { callDirectModel, normalizeProviderUrl } from './crypto/direct-provider.js';
import {
  createEncryptionIdentity, createMemberEnvelope, openEncryptionIdentity, publicKeyFingerprint,
  createPasswordEnvelope, createPrfEnvelope, createRecoveryEnvelope, createVaultCache,
  decryptProviderSecret, encryptProviderSecret, providerContext, randomKey,
  unlockWithMember, unlockWithPassword, unlockWithPrf, unlockWithRecovery,
  type KeyEnvelope,
} from './crypto/vault.js';
import type { components, operations } from './generated-api.js';

type Vault = components['schemas']['Vault'];
type Provider = components['schemas']['Provider'];
type Grant = components['schemas']['ExecutionGrant'];
type GrantFilter = Omit<NonNullable<operations['get_grants']['parameters']['query']>, 'cursor'>;
type GrantPage = operations['get_grants']['responses'][200]['content']['application/json'];
type Primary = { kind: 'password'; password: string } | { kind: 'passkey'; credential_id: string };
export type VaultInput = Pick<Vault, 'name' | 'scope'> & { primary: Primary };
export type UnlockMethod = (Primary | { kind: 'recovery'; recovery: string } |
  { kind: 'member'; privateKey: CryptoKey; publicJwk: JsonWebKey }) & { envelope_id?: string };
export type ProviderInput = Pick<Provider, 'vault_id' | 'name' | 'scope' | 'protocol' | 'base_url' | 'model' | 'purpose'>;
export type ProviderUpdate = Omit<ProviderInput, 'vault_id' | 'scope'>;
export type ProviderRevision = Pick<Provider, 'id' | 'revision_id' | 'vault_id'>;
export type ExecutionPermission =
  | { mode: 'full'; expires_at?: never; job_id?: never }
  | { mode: 'temporary'; expires_at?: string; job_id?: string };

type Identity = operations['get_encryption_identity']['responses'][200]['content']['application/json'];
type PublicIdentity = operations['get_members__id_encryption_identity']['responses'][200]['content']['application/json'];
export type IdentityReference = Pick<Identity, 'user_id' | 'vault_id' | 'version' | 'fingerprint'>;
export type VaultShare = Pick<PublicIdentity, 'user_id' | 'version' | 'fingerprint'> & { role: 'decrypt' | 'manager' };

export function credentials(transport: Transport) {
  const cache = createVaultCache();
  let lifetime = new AbortController();
  function lock(id?: string) {
    const retiring = lifetime;
    lifetime = new AbortController();
    if (id) cache.forgetVault(id);
    else cache.lockAllVaults();
    retiring.abort();
  }
  function begin(signal?: AbortSignal) {
    transport.requireToken();
    return AbortSignal.any([transport.bind(signal), lifetime.signal]);
  }
  function readKey(id: string) {
    const key = cache.unlockedVault(id);
    if (!key) throw new ApiError(409, 'vault_locked');
    return key;
  }

  async function actor(signal: AbortSignal) {
    const session = await transport.json<Session>('/api/v1/auth/me', { signal, cache: 'no-store' });
    signal.throwIfAborted();
    transport.accept(session, false);
    if (!session.user) throw new ApiError(401, 'AUTH_REQUIRED');
    return session.user.id;
  }

  function primaryEnvelope(key: Uint8Array, user: string, primary: Primary, active: AbortSignal) {
    if (primary.kind === 'password') return createPasswordEnvelope(key, user, primary.password);
    if (primary.kind !== 'passkey' || !primary.credential_id) throw new ApiError(400, 'invalid_unlock_method');
    const { credential_id } = primary;
    return createPrfEnvelope(key, user, credential_id, salt => evaluatePasskeyPrf(transport, credential_id, salt, active));
  }

  const vaultPath = (id: string) => '/api/v1/vaults/' + encodeURIComponent(id);
  async function loadVault(id: string, signal: AbortSignal): Promise<Vault> {
    const vault = await transport.json<Vault>(vaultPath(id), { signal, cache: 'no-store' }).catch(error => {
      if (!signal.aborted && error instanceof ApiError && [403, 404].includes(error.status)) cache.forgetVault(id);
      throw error;
    });
    signal.throwIfAborted();
    if (vault.id !== id || !vault.can_decrypt) {
      cache.forgetVault(id);
      throw new ApiError(409, 'vault_access_changed');
    }
    return vault;
  }

  const identityPath = '/api/v1/encryption-identity';
  async function verifyIdentity(identity: PublicIdentity, user: string) {
    if (identity.user_id !== user || !Number.isSafeInteger(identity.version) || identity.version < 1 ||
      await publicKeyFingerprint(identity.public_jwk) !== identity.fingerprint) {
      throw new ApiError(409, 'identity_changed');
    }
  }
  async function ownIdentity(user: string, signal: AbortSignal) {
    const identity = await transport.json<Identity>(identityPath, { signal, cache: 'no-store' });
    await verifyIdentity(identity, user);
    signal.throwIfAborted();
    return identity;
  }

  async function openVault(id: string, method: UnlockMethod, active: AbortSignal, identity?: Identity) {
    const vault = await loadVault(id, active);
    const choices = vault.envelopes?.filter(e => e.kind === method.kind &&
      (!method.envelope_id || method.envelope_id === e.id) &&
      (method.kind !== 'passkey' || method.credential_id === e.credential_id));
    const found = choices?.[0];
    if (!found || choices?.length !== 1 || !found.user_id || found.version !== 1 ||
        (identity && (found.user_id !== identity.user_id || vault.scope !== 'workspace'))) {
      throw new ApiError(409, 'invalid_envelope');
    }
    const envelope: KeyEnvelope = { ...found, version: found.version, user_id: found.user_id };
    let key: Uint8Array;
    switch (method.kind) {
      case 'password': key = await unlockWithPassword(envelope, method.password); break;
      case 'recovery': key = await unlockWithRecovery(envelope, method.recovery); break;
      case 'member': key = await unlockWithMember(envelope, method.privateKey, method.publicJwk); break;
      case 'passkey':
        key = await unlockWithPrf(envelope, salt => evaluatePasskeyPrf(transport, method.credential_id, salt, active));
        break;
    }
    try {
      if (identity) {
        const after = await ownIdentity(identity.user_id, active);
        if (after.version !== identity.version || after.vault_id !== identity.vault_id || after.fingerprint !== identity.fingerprint) {
          throw new ApiError(409, 'identity_changed');
        }
      }
      const current = await loadVault(id, active);
      active.throwIfAborted();
      if (current.version !== vault.version ||
        !current.envelopes?.some(e => e.id === found.id && e.user_id === found.user_id &&
          e.kind === found.kind && e.iv === found.iv && e.ciphertext === found.ciphertext)) {
        throw new ApiError(409, 'vault_access_changed');
      }
      cache.rememberVault(id, key);
    } finally { key.fill(0); }
  }

  async function detail(reference: ProviderRevision, signal: AbortSignal): Promise<Provider> {
    const path = '/api/v1/providers/' + encodeURIComponent(reference.id) + '?revision_id=' + encodeURIComponent(reference.revision_id);
    const profile = await transport.json<Provider>(path, { signal, cache: 'no-store' }).catch(error => {
      if (!signal.aborted && error instanceof ApiError && [403, 404].includes(error.status)) cache.forgetVault(reference.vault_id);
      throw error;
    });
    if (profile.id !== reference.id || profile.revision_id !== reference.revision_id ||
      profile.vault_id !== reference.vault_id) throw new ApiError(409, 'provider_revision_changed');
    if (!profile.can_decrypt || !profile.secret) {
      cache.forgetVault(reference.vault_id);
      throw new ApiError(403, 'vault_access_changed');
    }
    return profile;
  }

  async function decrypt(reference: ProviderRevision, signal: AbortSignal, forGrant: boolean) {
    const key = readKey(reference.vault_id);
    try {
      const profile = await detail(reference, signal);
      if (forGrant && !profile.can_manage) throw new ApiError(403, 'vault_manage_required');
      const value = await decryptProviderSecret(key, profile.secret!, profile);
      // A local decryption can outlive a session, membership or grant change.
      const current = await detail(reference, signal);
      if ((forGrant && !current.can_manage) || current.secret?.ciphertext !== profile.secret?.ciphertext ||
        current.secret?.iv !== profile.secret?.iv || providerContext(current) !== providerContext(profile)) {
        throw new ApiError(409, 'provider_revision_changed');
      }
      return { profile, value };
    } finally { key.fill(0); }
  }

  async function saveProvider(input: ProviderInput, apiKey: string, signal?: AbortSignal, prior?: ProviderRevision) {
    const active = begin(signal);
    if (typeof apiKey !== 'string') throw new ApiError(400, 'provider_secret_required');
    const binding: ProviderInput = {
      name: input.name.trim(), scope: input.scope, vault_id: input.vault_id,
      protocol: input.protocol, purpose: input.purpose,
      base_url: normalizeProviderUrl(input.base_url), model: input.model.trim(),
    };
    const key = readKey(binding.vault_id);
    try {
      const secret = await encryptProviderSecret(key, apiKey, binding);
      active.throwIfAborted();
      const path = prior ? '/api/v1/providers/' + encodeURIComponent(prior.id) : '/api/v1/providers';
      const receipt = await transport.json<Provider>(path, {
        ...jsonRequest(prior ? 'PATCH' : 'POST', {
          ...binding, secret, ...(prior && { revision_id: prior.revision_id }),
        }),
        signal: active,
      });
      active.throwIfAborted();
      if (receipt.vault_id !== binding.vault_id || receipt.scope !== binding.scope ||
          !receipt.id || !receipt.revision_id ||
          (prior && (receipt.id !== prior.id || receipt.revision_id === prior.revision_id))) {
        throw new ApiError(502, 'provider_receipt_mismatch');
      }
      return receipt;
    } finally { key.fill(0); }
  }

  return {
    lock,
    isUnlocked(id: string) { return cache.has(id); },

    /** Show the recovery string to the owner once. It never goes into the vault request. */
    async createVault(input: VaultInput, signal?: AbortSignal): Promise<{ vault: Vault; recovery: string }> {
      const active = begin(signal);
      const { name, scope } = input;
      const primary = { ...input.primary };
      const user = await actor(active);
      const key = randomKey();
      try {
        const envelope = await primaryEnvelope(key, user, primary, active);
        active.throwIfAborted();
        const backup = await createRecoveryEnvelope(key, user);
        const vault = await transport.json<Vault>('/api/v1/vaults', {
          ...jsonRequest('POST', { name, scope, envelopes: [envelope, backup.envelope] }),
          signal: active,
        });
        active.throwIfAborted();
        if (vault.owner_id !== user || vault.scope !== scope || !vault.id) throw new ApiError(409, 'vault_access_changed');
        cache.rememberVault(vault.id, key);
        return { vault, recovery: backup.recovery };
      } finally { key.fill(0); }
    },

    async unlock(id: string, method: UnlockMethod, signal?: AbortSignal): Promise<void> {
      await openVault(id, { ...method }, begin(signal));
    },

    /** Append to my envelopes only. Never merge or retry a version conflict automatically. */
    async addUnlockMethod(id: string, method: Primary, signal?: AbortSignal): Promise<{ envelope_id: string }> {
      const active = begin(signal);
      const primary = { ...method };
      const user = await actor(active);
      const { version, envelopes } = await loadVault(id, active);
      if (!version || !envelopes?.length || envelopes.some(e => e.user_id !== user)) {
        throw new ApiError(409, 'invalid_envelope_owner');
      }
      if (envelopes.length >= 30) throw new ApiError(409, 'envelope_limit');
      if (primary.kind === 'passkey' &&
          envelopes.some(e => e.kind === primary.kind && e.credential_id === primary.credential_id)) {
        throw new ApiError(409, 'unlock_method_exists');
      }
      const key = readKey(id);
      try {
        const next = await primaryEnvelope(key, user, primary, active);
        active.throwIfAborted();
        await transport.json(vaultPath(id) + '/envelopes', {
          ...jsonRequest('PUT', { version, envelopes: [...envelopes, next] }), signal: active,
        });
        return { envelope_id: next.id };
      } finally { key.fill(0); }
    },

    /** First publication only. An existing identity requires a separate, explicit rotation. */
    async createIdentity(id: string, signal?: AbortSignal): Promise<IdentityReference> {
      const active = begin(signal);
      const user = await actor(active);
      const vault = await loadVault(id, active);
      if (vault.scope !== 'personal' || vault.owner_id !== user) throw new ApiError(400, 'personal_vault_required');
      const key = readKey(id);
      try {
        const { public_jwk, encrypted_private, fingerprint } = await createEncryptionIdentity(key);
        const { crv, kty, x, y } = public_jwk;
        active.throwIfAborted();
        const receipt = await transport.json<Identity>(identityPath, {
          ...jsonRequest('PUT', { vault_id: id, public_jwk: { crv, kty, x, y }, encrypted_private }), signal: active,
        });
        await verifyIdentity(receipt, user);
        active.throwIfAborted();
        if (receipt.fingerprint !== fingerprint || receipt.vault_id !== id) throw new ApiError(409, 'identity_changed');
        return { user_id: user, vault_id: id, version: receipt.version, fingerprint };
      } finally { key.fill(0); }
    },

    /** Confirm the exact recipient, role, fingerprint and version before calling. */
    async shareVault(id: string, approval: VaultShare, signal?: AbortSignal): Promise<void> {
      const active = begin(signal);
      const { user_id, role, fingerprint, version } = approval;
      if (role !== 'decrypt' && role !== 'manager') throw new ApiError(400, 'invalid_member_role');
      const sender = await actor(active);
      const vault = await loadVault(id, active);
      if (vault.scope !== 'workspace') throw new ApiError(400, 'personal_vault');
      if (!vault.can_manage) throw new ApiError(403, 'vault_manage_required');
      if (user_id === sender || user_id === vault.owner_id) throw new ApiError(400, 'invalid_member_change');
      const path = '/api/v1/members/' + encodeURIComponent(user_id) + '/encryption-identity';
      const target = await transport.json<PublicIdentity>(path, { signal: active, cache: 'no-store' });
      await verifyIdentity(target, user_id);
      active.throwIfAborted();
      if (target.fingerprint !== fingerprint || target.version !== version) throw new ApiError(409, 'identity_changed');
      const key = readKey(id);
      try {
        const envelope = await createMemberEnvelope(key, user_id, target.public_jwk, sender);
        active.throwIfAborted();
        await transport.json(vaultPath(id) + '/members', {
          ...jsonRequest('POST', { user_id, role, envelope }), signal: active,
        });
      } finally { key.fill(0); }
    },

    /** Unwrap my member envelope using my already unlocked personal identity vault. */
    async unlockShared(id: string, signal?: AbortSignal): Promise<void> {
      const active = begin(signal);
      const user = await actor(active);
      const identity = await ownIdentity(user, active);
      const vault = await loadVault(identity.vault_id, active);
      if (vault.scope !== 'personal' || vault.owner_id !== user) throw new ApiError(400, 'personal_vault_required');
      const key = readKey(identity.vault_id);
      try {
        const privateKey = await openEncryptionIdentity(key, identity.public_jwk, identity.encrypted_private);
        active.throwIfAborted();
        await openVault(id, { kind: 'member', privateKey, publicJwk: identity.public_jwk }, active, identity);
      } finally { key.fill(0); }
    },

    /** Save the locally encrypted credential without granting server execution. */
    createProvider(input: ProviderInput, apiKey: string, signal?: AbortSignal): Promise<Provider> {
      return saveProvider(input, apiKey, signal);
    },

    /** Submit the previously displayed revision. Never reuse a grant or forward
     * an old secret to a changed endpoint. The caller supplies the key again. */
    updateProvider(
      current: ProviderRevision & Pick<ProviderInput, 'scope'>,
      input: ProviderUpdate,
      apiKey: string,
      signal?: AbortSignal,
    ): Promise<Provider> {
      const { id, revision_id, vault_id, scope } = current;
      return saveProvider({ ...input, vault_id, scope }, apiKey, signal, { id, revision_id, vault_id });
    },

    /** Strict mode. A denied CORS request never falls back to a server grant. */
    async directChat(reference: ProviderRevision, question: string, signal?: AbortSignal) {
      const active = begin(signal);
      const { profile, value } = await decrypt({ ...reference }, active, false);
      active.throwIfAborted();
      return callDirectModel(profile, value, question, active);
    },

    /** Caller must obtain explicit user approval for this exact provider revision and scope. */
    async grant(reference: ProviderRevision, permission: ExecutionPermission, signal?: AbortSignal): Promise<Grant> {
      const { mode, expires_at, job_id } = permission;
      if (!['temporary', 'full'].includes(mode) ||
        (mode === 'full' && (expires_at !== undefined || job_id !== undefined))) {
        throw new ApiError(400, 'invalid_execution_permission');
      }
      const active = begin(signal);
      const { profile, value } = await decrypt({ ...reference }, active, true);
      active.throwIfAborted();
      return transport.json('/api/v1/providers/' + encodeURIComponent(profile.id) + '/grants', {
        ...jsonRequest('POST', { mode, expires_at, job_id, revision_id: profile.revision_id, api_key: value }),
        signal: active,
      });
    },
    /** Read metadata only. A legacy first page cannot establish that every grant was reviewed. */
    grants(filter: GrantFilter = {}, signal?: AbortSignal): AsyncGenerator<Grant> {
      const active = begin(signal);
      const { provider_id, revision_id, limit } = filter;
      const query = new URLSearchParams();
      if (provider_id !== undefined) query.set('provider_id', provider_id);
      if (revision_id !== undefined) query.set('revision_id', revision_id);
      if (limit !== undefined) query.set('limit', String(limit));
      return (async function* () {
        const seen = new Set<string>();
        for (;;) {
          active.throwIfAborted();
          const page = await transport.json<GrantPage>('/api/v1/grants' + (query.size ? '?' + query : ''),
            { signal: active, cache: 'no-store' });
          active.throwIfAborted();
          if (page.next_cursor === undefined) throw new ApiError(409, 'grant_pagination_unavailable');
          if (page.next_cursor !== null && (!page.next_cursor || seen.has(page.next_cursor) || !page.items.length))
            throw new ApiError(502, 'grant_cursor_invalid');
          for (const grant of page.items) {
            active.throwIfAborted();
            if ((provider_id !== undefined && grant.provider_id !== provider_id) ||
                (revision_id !== undefined && grant.revision_id !== revision_id))
              throw new ApiError(502, 'grant_filter_mismatch');
            yield grant;
          }
          if (page.next_cursor === null) return;
          seen.add(page.next_cursor);
          query.set('cursor', page.next_cursor);
        }
      })();
    },
    async revoke(id: string, signal?: AbortSignal): Promise<void> {
      await transport.json('/api/v1/grants/' + encodeURIComponent(id), { method: 'DELETE', signal });
    },
  };
}
