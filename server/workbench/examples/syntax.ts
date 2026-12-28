import { z } from 'zod';
import { Fault } from '../environment.js';
import { sequence, single, tool, type Extension } from '../sdk.js';

// A third-party extension. Node parses this module without evaluating it.
const check = tool({
  name: 'check_javascript',
  description: '用 Node --check 检查模块语法，不执行源码',
  schema: z.strictObject({}),
  reads: ['main.mjs'],
  writes: ['syntax.json'],
  requires: ['node'],
  async run(ctx) {
    const source = ctx.read('main.mjs');
    let valid = true;
    try {
      await ctx.execute({
        program: 'node',
        args: ['--check', 'main.mjs'],
        inputs: { 'main.mjs': source },
        outputs: [],
      });
    } catch (error) {
      if (!(error instanceof Fault) || error.code !== 'execution_failed') throw error;
      valid = false;
    }
    return {
      summary: valid ? 'Node 语法检查通过' : 'Node 检查失败',
      validation: valid ? 'passed' : 'failed',
      files: [
        {
          name: 'syntax.json',
          media: 'application/json',
          data: JSON.stringify({ checker: 'node --check', valid }) + '\n',
        },
      ],
    };
  },
});
export const syntax: Extension = {
  id: 'syntax',
  formats: { 'syntax.json': 'application/json' },
  tools: [check],
  templates: [sequence('syntax', '检查 main.mjs 的语法', check.name), single(check)],
};
