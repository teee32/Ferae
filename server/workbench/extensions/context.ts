import { z } from 'zod';
import { filename, tool, type Extension } from '../sdk.js';
import { Fault } from '../environment.js';

// The model can request only text from the versions pinned by its caller.
// The observation is fed back to the model but not copied to the event log.
const read = tool({
  name: 'read_text',
  description:
    'Read up to 8192 characters of an explicitly attached text or JSON file. Offset counts UTF-16 code units.',
  reads: ['*'],
  writes: [],
  schema: z.strictObject({ name: filename, offset: z.int().nonnegative().default(0) }),
  async run(ctx, { name, offset }) {
    const input = ctx.inputs.find((file) => file.name === name);
    if (!input || !/^(text\/|application\/(json|.*\+json|javascript))/.test(input.media))
      throw new Fault('text_input_required');
    const text = ctx.read(name).toString();
    return {
      summary: name + ' @ ' + offset + ' / ' + text.length,
      observation: text.slice(offset, offset + 8192),
      validation: 'pending',
      files: [],
    };
  },
});
export const context: Extension = { id: 'context', tools: [read], templates: [] };
