import { context } from './extensions/context.js';
import { circuit } from './extensions/circuit.js';
import { writing } from './extensions/writing.js';
import { environment } from './extensions/manifest.js';
import { syntax } from './examples/syntax.js';

export const extensions = [circuit, writing, environment, syntax, context];
