import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEncryptionIdentity, createMemberEnvelope, createPasswordEnvelope, createPrfEnvelope, createRecoveryEnvelope,
  decryptProviderSecret, encryptProviderSecret, createVaultCache, openEncryptionIdentity,
  publicKeyFingerprint, randomKey, unlockWithMember, unlockWithPassword,
  unlockWithPrf, unlockWithRecovery,
} from '../src/crypto/vault.js';
import { callDirectModel, discoverDirectModels, normalizeProviderUrl, testDirectProvider } from '../src/crypto/direct-provider.js';

test('password wrapping uses independent random salt and authenticated envelope context', async () => {
  const key = randomKey();
  const first = await createPasswordEnvelope(key, 'alice', 'correct horse battery staple');
  const second = await createPasswordEnvelope(key, 'alice', 'correct horse battery staple');
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.deepEqual(await unlockWithPassword(first, 'correct horse battery staple'), key);
  await assert.rejects(unlockWithPassword(first, 'incorrect horse battery staple'), /无法解密/u);
  await assert.rejects(unlockWithPassword({ ...first, id: 'different-envelope' }, 'correct horse battery staple'), /无法解密/u);
  await assert.rejects(unlockWithPassword({ ...first, parameters: { ...first.parameters, memory: 1024 * 1024 } }, 'password'), /参数/u);
});

test('provider ciphertext binds endpoint, protocol, model and purpose', async () => {
  const key = randomKey();
  const binding = { protocol: 'openai', base_url: 'https://provider.example/v1', model: 'chat-model', purpose: 'chat' };
  const encrypted = await encryptProviderSecret(key, 'unit-test-secret-not-a-real-key', binding);
  assert.equal(await decryptProviderSecret(key, encrypted, binding), 'unit-test-secret-not-a-real-key');
  for (const modified of [
    { ...binding, base_url: 'https://untrusted.example/v1' }, { ...binding, model: 'other-model' },
    { ...binding, protocol: 'anthropic' }, { ...binding, purpose: 'embedding' },
  ]) await assert.rejects(decryptProviderSecret(key, encrypted, modified), /无法解密/u);
  await assert.rejects(decryptProviderSecret(randomKey(), encrypted, binding), /无法解密/u);
  assert.equal(JSON.stringify(encrypted).includes('unit-test-secret'), false);
});

test('recovery and PRF are separate wrapping paths for the same random vault key', async () => {
  const key = randomKey();
  const recovery = await createRecoveryEnvelope(key, 'alice');
  assert.deepEqual(await unlockWithRecovery(recovery.envelope, recovery.recovery), key);
  const outputs: Uint8Array[] = [];
  const testPrf = async (salt: Uint8Array) => { const output = new Uint8Array(salt); outputs.push(output); return output; };
  const envelope = await createPrfEnvelope(key, 'alice', 'credential-id', testPrf);
  assert.equal(envelope.credential_id, 'credential-id');
  assert.deepEqual(await unlockWithPrf(envelope, testPrf), key);
  assert.ok(outputs.every((output) => output.every((byte) => byte === 0)), 'PRF copies are cleared after deriving wrapping keys');
  await assert.rejects(unlockWithPrf(envelope, async () => randomKey()), /无法解密/u);
});

test('shared vault envelopes can only be opened by the intended separate encryption identity', async () => {
  const groupKey = randomKey();
  const aliceVault = randomKey();
  const bobVault = randomKey();
  const alice = await createEncryptionIdentity(aliceVault);
  const bob = await createEncryptionIdentity(bobVault);
  const envelope = await createMemberEnvelope(groupKey, 'alice', alice.public_jwk, 'owner');
  const alicePrivate = await openEncryptionIdentity(aliceVault, alice.public_jwk, alice.encrypted_private);
  assert.deepEqual(await unlockWithMember(envelope, alicePrivate, alice.public_jwk), groupKey);
  const bobPrivate = await openEncryptionIdentity(bobVault, bob.public_jwk, bob.encrypted_private);
  await assert.rejects(unlockWithMember(envelope, bobPrivate, bob.public_jwk), /已变化/u);
  await assert.rejects(unlockWithMember(envelope, bobPrivate, alice.public_jwk), /无法解密/u);
  await assert.rejects(openEncryptionIdentity(bobVault, alice.public_jwk, alice.encrypted_private), /无法解密/u);
  assert.equal(await publicKeyFingerprint(alice.public_jwk), alice.fingerprint);
  await assert.rejects(publicKeyFingerprint({ ...alice.public_jwk, d: 'private-material' }), /无效/u);
});

test('unlocked key cache copies its input and clears on explicit lock', () => {
  const { rememberVault, unlockedVault, forgetVault, lockAllVaults } = createVaultCache();
  const key = randomKey(); const original = new Uint8Array(key);
  rememberVault('one', key); key.fill(0);
  assert.deepEqual(unlockedVault('one'), original);
  const returned = unlockedVault('one'); returned?.fill(0);
  assert.deepEqual(unlockedVault('one'), original);
  forgetVault('one'); assert.equal(unlockedVault('one'), undefined);
  rememberVault('two', original); lockAllVaults(); assert.equal(unlockedVault('two'), undefined);
});

test('strict browser connection never falls back to the application proxy', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  const provider = { protocol: 'openai' as const, base_url: 'https://provider.example/v1', model: 'chat', purpose: 'chat' as const };
  try {
    globalThis.fetch = async (input) => { requested.push(String(input)); throw new TypeError('CORS rejected'); };
    await assert.rejects(testDirectProvider(provider, 'test-key'), /未交给服务器代理/u);
    assert.deepEqual(requested, ['https://provider.example/v1/chat/completions']);
  } finally { globalThis.fetch = originalFetch; }
});

test('401 responses are reported as failed authentication, never successful connection tests', async () => {
  const originalFetch = globalThis.fetch;
  const provider = { protocol: 'openai' as const, base_url: 'https://provider.example/v1', model: 'chat', purpose: 'chat' as const };
  try {
    globalThis.fetch = async () => new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } });
    await assert.rejects(testDirectProvider(provider, 'test-key'), /401/u);
    await assert.rejects(discoverDirectModels(provider, 'test-key'), /鉴权未通过/u);
  } finally { globalThis.fetch = originalFetch; }
});

test('browser protocols parse real model response shapes and omit application cookies', async () => {
  const originalFetch = globalThis.fetch;
  const inputs = [
    { protocol: 'openai' as const, output: { choices: [{ message: { content: 'ok-openai' } }] }, expected: 'ok-openai' },
    { protocol: 'openai-responses' as const, output: { output: [{ content: [{ type: 'output_text', text: 'ok-responses' }] }] }, expected: 'ok-responses' },
    { protocol: 'anthropic' as const, output: { content: [{ type: 'text', text: 'ok-anthropic' }] }, expected: 'ok-anthropic' },
    { protocol: 'ollama' as const, output: { message: { content: 'ok-ollama' } }, expected: 'ok-ollama' },
  ];
  try {
    for (const entry of inputs) {
      globalThis.fetch = async (_input, options) => {
        assert.equal(options?.credentials, 'omit'); assert.equal(options?.redirect, 'error');
        return Response.json(entry.output);
      };
      assert.equal(await callDirectModel({ protocol: entry.protocol, base_url: 'https://provider.example/v1', model: 'model', purpose: 'chat' }, 'test-key', 'hello'), entry.expected);
    }
  } finally { globalThis.fetch = originalFetch; }
  assert.equal(normalizeProviderUrl('https://provider.example/v1/'), 'https://provider.example/v1');
  assert.throws(() => normalizeProviderUrl('https://user:password@provider.example/v1'));
  assert.throws(() => normalizeProviderUrl('file:///etc/passwd'));
});
