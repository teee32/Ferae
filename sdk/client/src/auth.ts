import {
  startAuthentication, startRegistration, WebAuthnAbortService,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import type { operations } from './generated-api.js';
import { ApiError, jsonRequest, type Session, type SignedInSession, type Transport } from './api.js';
import { evaluatePasskeyPrf } from './crypto/passkey.js';

export type Registration = { name: string } & (
  | { bootstrap_token: string; invitation_token?: never }
  | { invitation_token: string; bootstrap_token?: never }
);
type Passkey = operations['post_auth_passkeys_verify']['responses'][200]['content']['application/json'];

// SimpleWebAuthn exposes one cancellation service per browser. An outdated
// AbortSignal must never cancel the *next* ceremony on another client.
let active: symbol | undefined;
async function ceremony<T>(signal: AbortSignal, invoke: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const id = active = Symbol();
  const cancel = () => { if (active === id) WebAuthnAbortService.cancelCeremony(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await invoke();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    if (active === id) active = undefined;
  }
}

export function authentication(transport: Transport) {
  async function exchange<T extends SignedInSession>(
    action: 'register' | 'login' | 'recovery' | 'passkeys', payload: object, signal: AbortSignal,
  ): Promise<T> {
    const prefix = '/api/v1/auth/' + action;
    const { challenge_id, options } = await transport.json<{
      challenge_id: string;
      options: PublicKeyCredentialCreationOptionsJSON | PublicKeyCredentialRequestOptionsJSON;
    }>(prefix + '/options', { ...jsonRequest('POST', payload), signal });
    const response = action === 'login'
      ? await ceremony(signal, () => startAuthentication({ optionsJSON: options }))
      : await ceremony(signal, () => startRegistration({ optionsJSON: options as PublicKeyCredentialCreationOptionsJSON }));
    signal.throwIfAborted();
    // No PRF values, browser-only extension data or decrypted secrets in a verify request.
    const session = await transport.json<T>(prefix + '/verify', {
      ...jsonRequest('POST', { challenge_id, response: { ...response, clientExtensionResults: {} } }),
      signal,
    });
    signal.throwIfAborted();
    if (!session.user || !session.csrf_token) throw new ApiError(502, 'invalid_session');
    transport.accept(session, action !== 'passkeys');
    return session;
  }

  return {
    async me(signal?: AbortSignal): Promise<Session> {
      const current = transport.bind(signal);
      const session = await transport.json<Session>('/api/v1/auth/me', { signal: current });
      current.throwIfAborted();
      transport.accept(session, false);
      return session;
    },
    register(input: Registration, signal?: AbortSignal) {
      const payload = 'bootstrap_token' in input ? { name: input.name, bootstrap_token: input.bootstrap_token }
        : { name: input.name, invitation_token: input.invitation_token };
      return exchange<SignedInSession>('register', payload, transport.bind(signal));
    },
    login(signal?: AbortSignal) {
      return exchange<SignedInSession>('login', {}, transport.bind(signal));
    },
    recover(recoveryToken: string, signal?: AbortSignal) {
      return exchange<SignedInSession>('recovery', { recovery_token: recoveryToken }, transport.bind(signal));
    },
    addPasskey(name: string, signal?: AbortSignal) {
      return exchange<Passkey>('passkeys', { name }, transport.bind(signal));
    },
    evaluatePrf(credentialId: string, salt: Uint8Array, signal?: AbortSignal) {
      return evaluatePasskeyPrf(transport, credentialId, salt, transport.bind(signal));
    },
    async logout(options: { all?: boolean; signal?: AbortSignal } = {}): Promise<void> {
      const current = transport.signal;
      try {
        await transport.json(options.all ? '/api/v1/auth/logout-all' : '/api/v1/auth/logout',
          { ...jsonRequest('POST', {}), signal: options.signal });
      } finally {
        if (!current.aborted) transport.forget();
      }
    },
  };
}
