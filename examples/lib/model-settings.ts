import { credential, setting } from './settings.mjs';

export function modelSettings() {
  return {
    url: setting('WORKBENCH_MODEL_URL') ?? process.env.WORKBENCH_MODEL_URL,
    model: setting('WORKBENCH_MODEL') ?? process.env.WORKBENCH_MODEL,
    key: credential('WORKBENCH_MODEL_KEY') ?? process.env.WORKBENCH_MODEL_KEY,
  };
}
