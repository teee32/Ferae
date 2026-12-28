import { jsonRequest, type Transport } from '../api.js';
import { base64url, fromBase64url } from './vault.js';

interface RequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: Array<{ id: string; type: 'public-key'; transports?: AuthenticatorTransport[] }>;
}

type PrfExtensions = AuthenticationExtensionsClientInputs & { prf: { eval: { first: ArrayBuffer } } };
type PrfResults = AuthenticationExtensionsClientOutputs & { prf?: { results?: { first?: ArrayBuffer } } };

/** PRF output remains in this function's caller. Only the assertion goes to the server. */
export async function evaluatePasskeyPrf(transport: Transport, credentialId: string, salt: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
  if (salt.byteLength !== 32) throw new Error('Passkey salt 无效');
  if (!globalThis.isSecureContext || !navigator.credentials) throw new Error('Passkey 解锁需要 HTTPS 或 localhost');
  signal.throwIfAborted();
  const { options, challenge_id } = await transport.json<{ options: RequestOptionsJSON; challenge_id: string }>(
    '/api/v1/auth/unlock/options', { ...jsonRequest('POST', { credential_id: credentialId }), signal },
  );
  const extensions: PrfExtensions = { prf: { eval: { first: new Uint8Array(salt).buffer } } };
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: new Uint8Array(fromBase64url(options.challenge)).buffer,
    userVerification: 'required',
    extensions,
    allowCredentials: [{ type: 'public-key', id: new Uint8Array(fromBase64url(credentialId)).buffer }],
    ...(options.rpId ? { rpId: options.rpId } : {}),
    ...(options.timeout ? { timeout: options.timeout } : {}),
  };
  let credential: PublicKeyCredential | null;
  try { credential = await navigator.credentials.get({ publicKey, signal }) as PublicKeyCredential | null; }
  catch { signal.throwIfAborted(); throw new Error('Passkey 操作已取消或此设备无法使用该凭证；可改用保险箱密码或恢复密钥'); }
  signal.throwIfAborted();
  if (!credential || credential.id !== credentialId) throw new Error('未取得指定 Passkey 的解锁断言');
  const assertion = credential.response as AuthenticatorAssertionResponse;
  const result = credential.getClientExtensionResults() as PrfResults;
  const verification = jsonRequest('POST', {
    challenge_id,
    response: {
      id: credential.id, rawId: base64url(credential.rawId), type: credential.type,
      response: {
        authenticatorData: base64url(assertion.authenticatorData), clientDataJSON: base64url(assertion.clientDataJSON),
        signature: base64url(assertion.signature), userHandle: assertion.userHandle ? base64url(assertion.userHandle) : null,
      },
      clientExtensionResults: {},
      ...(credential.authenticatorAttachment ? { authenticatorAttachment: credential.authenticatorAttachment } : {}),
    },
  });
  const output = result.prf?.results?.first;
  const prf = output && new Uint8Array(output);
  try {
    const verified = await transport.json<{ verified: boolean; credential_id: string }>('/api/v1/auth/unlock/verify', { ...verification, signal });
    signal.throwIfAborted();
    if (!verified.verified || verified.credential_id !== credentialId) throw new Error('Passkey 用户验证未通过');
    if (!prf || prf.byteLength !== 32) {
      throw new Error('此浏览器或 Passkey 未返回 PRF 解密能力。保险箱仍保持加密，请使用密码或恢复密钥。');
    }
    return new Uint8Array(prf);
  } finally {
    prf?.fill(0);
  }
}
