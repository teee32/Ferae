import { connectReading } from '../domain-sdk/reading.js';
import { setting, trustedSession } from './lib/settings.mjs';

/** Both the original issuer CLI and the study examples can use one project
 * setting. Never guess the intended project when switching terminals. */
export function selectedProject(env: NodeJS.ProcessEnv = process.env) {
  const project = setting('PROJECT', env);
  const alias = setting('PROJECT_ID', env);
  if (project !== undefined && alias !== undefined && project !== alias) {
    throw new Error('PROJECT and PROJECT_ID name different projects. Set only one.');
  }
  const id = project ?? alias;
  if (!id) throw new Error('Set FERAE_PROJECT in the trusted client process. Set VIBE_PROJECT for older clients.');
  return id;
}

/** Trusted Node terminal only. Browser clients use the HttpOnly session. */
export function projectSession() {
  const { origin, publicOrigin, token } = trustedSession();
  return connectReading({
    project_id: selectedProject(),
    api: origin + '/api/v1',
    headers: { cookie: 'ferae_session=' + token, origin: publicOrigin },
  });
}
