import { explainWasmFailure } from '../wasm.js';
import { argon2id } from 'hash-wasm';

// The v1 authenticated-data and key-derivation labels are part of the
// persisted envelope format. Renaming them would lock out existing vaults.

export type Ciphertext = {
  version: 1;
  iv: string;
  ciphertext: string;
}

export type KeyEnvelope = Ciphertext & {
  id: string;
  user_id: string;
  kind: 'password' | 'recovery' | 'passkey' | 'member';
  salt?: string;
  credential_id?: string;
  parameters?: Record<string, unknown>;
}

export interface ProviderBinding {
  protocol: string;
  base_url: string;
  model: string;
  purpose: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(value: Uint8Array): ArrayBuffer {
  return new Uint8Array(value).buffer;
}

export function base64url(value: Uint8Array | ArrayBuffer): string {
  const array = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (const byte of array) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function fromBase64url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) throw new Error('加密数据格式无效');
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function randomKey(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(32));
}

function newSalt(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

async function aesKey(key: Uint8Array): Promise<CryptoKey> {
  if (key.byteLength !== 32) throw new Error('保险箱密钥长度无效');
  return crypto.subtle.importKey('raw', bytes(key), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptBytes(key: Uint8Array, plaintext: Uint8Array, context: string): Promise<Ciphertext> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: bytes(iv), additionalData: bytes(encoder.encode(context)), tagLength: 128 },
    await aesKey(key), bytes(plaintext),
  );
  return { version: 1, iv: base64url(iv), ciphertext: base64url(encrypted) };
}

export async function decryptBytes(key: Uint8Array, ciphertext: Ciphertext, context: string): Promise<Uint8Array> {
  if (ciphertext.version !== 1) throw new Error('不支持此保险箱加密版本');
  const iv = fromBase64url(ciphertext.iv);
  if (iv.length !== 12) throw new Error('加密 nonce 无效');
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes(iv), additionalData: bytes(encoder.encode(context)), tagLength: 128 },
      await aesKey(key), bytes(fromBase64url(ciphertext.ciphertext)),
    );
    return new Uint8Array(plaintext);
  } catch {
    throw new Error('无法解密：解锁信息不正确，或密文已改变');
  }
}

function wrapContext(envelope: Pick<KeyEnvelope, 'id' | 'kind'>): string {
  return `vibe-reading:envelope:v1:${envelope.kind}:${envelope.id}`;
}

async function passwordKey(password: string, envelope: Pick<KeyEnvelope, 'salt' | 'parameters'>): Promise<Uint8Array> {
  if (!envelope.salt) throw new Error('密码信封缺少 salt');
  const memory = Number(envelope.parameters?.memory ?? 65536);
  const iterations = Number(envelope.parameters?.iterations ?? 3);
  const parallelism = Number(envelope.parameters?.parallelism ?? 1);
  if (!Number.isSafeInteger(memory) || memory < 65536 || memory > 262144 ||
      !Number.isSafeInteger(iterations) || iterations < 2 || iterations > 8 || parallelism !== 1) {
    throw new Error('密码派生参数不受支持');
  }
  const salt = fromBase64url(envelope.salt);
  if (salt.length !== 16) throw new Error('密码 salt 无效');
  return argon2id({ password, salt, memorySize: memory, iterations, parallelism, hashLength: 32, outputType: 'binary' }).catch(explainWasmFailure);
}

async function hkdf(input: Uint8Array, salt: Uint8Array, context: string): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey('raw', bytes(input), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: bytes(salt), info: bytes(encoder.encode(context)) }, material, 256,
  ));
}

export async function createPasswordEnvelope(key: Uint8Array, userId: string, password: string): Promise<KeyEnvelope> {
  if (password.length < 12) throw new Error('保险箱密码至少需要 12 个字符');
  const envelope = {
    id: crypto.randomUUID(), user_id: userId, kind: 'password' as const, salt: newSalt(),
    parameters: { algorithm: 'argon2id', memory: 65536, iterations: 3, parallelism: 1 },
  };
  const wrappingKey = await passwordKey(password, envelope);
  try { return { ...envelope, ...await encryptBytes(wrappingKey, key, wrapContext(envelope)) }; }
  finally { wrappingKey.fill(0); }
}

export async function unlockWithPassword(envelope: KeyEnvelope, password: string): Promise<Uint8Array> {
  if (envelope.kind !== 'password') throw new Error('请选择密码解锁方式');
  const key = await passwordKey(password, envelope);
  try { return await decryptBytes(key, envelope, wrapContext(envelope)); }
  finally { key.fill(0); }
}

export async function createRecoveryEnvelope(key: Uint8Array, userId: string): Promise<{ envelope: KeyEnvelope; recovery: string }> {
  const recovery = randomKey();
  const envelope = { id: crypto.randomUUID(), user_id: userId, kind: 'recovery' as const };
  try {
    return { envelope: { ...envelope, ...await encryptBytes(recovery, key, wrapContext(envelope)) }, recovery: base64url(recovery) };
  } finally { recovery.fill(0); }
}

export async function unlockWithRecovery(envelope: KeyEnvelope, recovery: string): Promise<Uint8Array> {
  if (envelope.kind !== 'recovery') throw new Error('请选择恢复密钥解锁方式');
  const key = fromBase64url(recovery.trim());
  try { return await decryptBytes(key, envelope, wrapContext(envelope)); }
  finally { key.fill(0); }
}

async function derivePrfKey(prf: Uint8Array, salt: Uint8Array) {
  try {
    if (prf.length !== 32) throw new Error('Passkey PRF 长度无效');
    return await hkdf(prf, salt, 'vibe-reading:passkey-wrap:v1');
  } finally { prf.fill(0); }
}

export async function createPrfEnvelope(key: Uint8Array, userId: string, credentialId: string,
  obtainPrf: (salt: Uint8Array) => Promise<Uint8Array>): Promise<KeyEnvelope> {
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const envelope = { id: crypto.randomUUID(), user_id: userId, kind: 'passkey' as const, credential_id: credentialId, salt: base64url(salt) };
  const prf = await obtainPrf(salt);
  const wrappingKey = await derivePrfKey(prf, salt);
  try { return { ...envelope, ...await encryptBytes(wrappingKey, key, wrapContext(envelope)) }; }
  finally { wrappingKey.fill(0); }
}

export async function unlockWithPrf(envelope: KeyEnvelope, obtainPrf: (salt: Uint8Array) => Promise<Uint8Array>): Promise<Uint8Array> {
  if (envelope.kind !== 'passkey' || !envelope.salt || !envelope.credential_id) throw new Error('Passkey 信封无效');
  const salt = fromBase64url(envelope.salt);
  if (salt.byteLength !== 32) throw new Error('Passkey salt 无效');
  const prf = await obtainPrf(salt);
  const wrappingKey = await derivePrfKey(prf, salt);
  try { return await decryptBytes(wrappingKey, envelope, wrapContext(envelope)); }
  finally { wrappingKey.fill(0); }
}

export function providerContext(binding: ProviderBinding): string {
  return `vibe-reading:provider:v1:${JSON.stringify({ protocol: binding.protocol, base_url: binding.base_url, model: binding.model, purpose: binding.purpose })}`;
}

export async function encryptProviderSecret(key: Uint8Array, value: string, binding: ProviderBinding): Promise<Ciphertext> {
  return encryptBytes(key, encoder.encode(value), providerContext(binding));
}

export async function decryptProviderSecret(key: Uint8Array, value: Ciphertext, binding: ProviderBinding): Promise<string> {
  const decrypted = await decryptBytes(key, value, providerContext(binding));
  try { return decoder.decode(decrypted); }
  finally { decrypted.fill(0); }
}

/** One memory cache per caller, never keyed by a vault ID across unrelated deployments. */
export function createVaultCache() {
  const unlocked = new Map<string, Uint8Array>();
  function forgetVault(id: string) {
    unlocked.get(id)?.fill(0);
    unlocked.delete(id);
  }
  return {
    has(id: string) { return unlocked.has(id); },
    rememberVault(id: string, key: Uint8Array) {
      if (key.byteLength !== 32) throw new Error('保险箱密钥长度无效');
      forgetVault(id);
      unlocked.set(id, new Uint8Array(key));
    },
    unlockedVault(id: string) {
      const key = unlocked.get(id);
      return key && new Uint8Array(key);
    },
    forgetVault,
    lockAllVaults() {
      for (const id of unlocked.keys()) forgetVault(id);
    },
  };
}

export async function publicKeyFingerprint(publicJwk: JsonWebKey): Promise<string> {
  if (publicJwk.kty !== 'EC' || publicJwk.crv !== 'P-256' || !publicJwk.x || !publicJwk.y || publicJwk.d) {
    throw new Error('成员加密公钥无效');
  }
  const canonical = JSON.stringify({ crv: publicJwk.crv, kty: publicJwk.kty, x: publicJwk.x, y: publicJwk.y });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(encoder.encode(canonical))));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function createEncryptionIdentity(vaultKey: Uint8Array): Promise<{ public_jwk: JsonWebKey; encrypted_private: Ciphertext; fingerprint: string }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const public_jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const fingerprint = await publicKeyFingerprint(public_jwk);
  const encrypted_private = await encryptBytes(vaultKey, encoder.encode(JSON.stringify(privateJwk)), `vibe-reading:identity:v1:${fingerprint}`);
  return { public_jwk, encrypted_private, fingerprint };
}

export async function openEncryptionIdentity(vaultKey: Uint8Array, publicJwk: JsonWebKey, encryptedPrivate: Ciphertext): Promise<CryptoKey> {
  const fingerprint = await publicKeyFingerprint(publicJwk);
  const decrypted = await decryptBytes(vaultKey, encryptedPrivate, `vibe-reading:identity:v1:${fingerprint}`);
  try {
    const jwk = JSON.parse(decoder.decode(decrypted)) as JsonWebKey;
    if (jwk.x !== publicJwk.x || jwk.y !== publicJwk.y) throw new Error('成员加密身份不匹配');
    return await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  } finally { decrypted.fill(0); }
}

export async function createMemberEnvelope(vaultKey: Uint8Array, userId: string, publicJwk: JsonWebKey, senderUserId: string): Promise<KeyEnvelope> {
  const fingerprint = await publicKeyFingerprint(publicJwk);
  const recipient = await crypto.subtle.importKey('jwk', publicJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const envelope = {
    id: crypto.randomUUID(), user_id: userId, kind: 'member' as const, salt: base64url(salt),
    parameters: { ephemeral_public_jwk: await crypto.subtle.exportKey('jwk', ephemeral.publicKey), recipient_fingerprint: fingerprint, sender_user_id: senderUserId },
  };
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256));
  const wrappingKey = await hkdf(shared, salt, `vibe-reading:member-wrap:v1:${userId}:${fingerprint}`).finally(() => shared.fill(0));
  try { return { ...envelope, ...await encryptBytes(wrappingKey, vaultKey, wrapContext(envelope)) }; }
  finally { wrappingKey.fill(0); }
}

export async function unlockWithMember(envelope: KeyEnvelope, privateKey: CryptoKey, publicJwk: JsonWebKey): Promise<Uint8Array> {
  if (envelope.kind !== 'member' || !envelope.salt || !envelope.parameters?.ephemeral_public_jwk) throw new Error('成员信封无效');
  const fingerprint = await publicKeyFingerprint(publicJwk);
  if (envelope.parameters.recipient_fingerprint !== fingerprint) throw new Error('成员加密公钥已变化，请重新分享保险箱');
  const ephemeral = await crypto.subtle.importKey('jwk', envelope.parameters.ephemeral_public_jwk as JsonWebKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const salt = fromBase64url(envelope.salt);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ephemeral }, privateKey, 256));
  const key = await hkdf(shared, salt, `vibe-reading:member-wrap:v1:${envelope.user_id}:${fingerprint}`).finally(() => shared.fill(0));
  try { return await decryptBytes(key, envelope, wrapContext(envelope)); }
  finally { key.fill(0); }
}
