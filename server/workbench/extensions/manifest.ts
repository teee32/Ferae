import { z } from 'zod';
import { Fault } from '../environment.js';
import { sequence, tool, type Extension } from '../sdk.js';

const name = 'environment.json';
const checks = {
  node: { program: 'node', args: ['--version'], match: /v(\d+\.\d+\.\d+)/, hint: /node/i },
  ngspice: { program: 'ngspice', args: ['--version'], match: /ngspice-([\d.]+)/i, hint: /ngspice|电路/i },
  jupyterlab: {
    program: 'jupyterlab',
    args: ['--version'],
    match: /(\d+\.\d+\.\d+)/,
    hint: /jupyter|笔记本/i,
  },
  matplotlib: {
    program: 'python',
    args: [
      '-c',
      "import matplotlib; matplotlib.use('Agg'); import matplotlib.pyplot as p; p.plot([0,1]); p.savefig('test.png'); print(matplotlib.__version__)",
    ],
    match: /(\d+\.\d+\.\d+)/,
    hint: /绘图|matplotlib|plot/i,
  },
};
type Package = keyof typeof checks;
const entry = z.strictObject({
  tool: z.enum(Object.keys(checks) as Package[]),
  version: z
    .string()
    .regex(/^\d{1,4}(\.\d{1,4}){0,3}$/)
    .optional(),
  verify: z.enum(['version', 'render']),
});
const manifest = z.strictObject({ format: z.literal(1), tools: z.array(entry).min(1).max(4) });
function parse(data: Buffer) {
  try {
    const { tools } = manifest.parse(JSON.parse(data.toString()));
    if (
      new Set(tools.map((item) => item.tool)).size !== tools.length ||
      tools.some((item) => (item.tool === 'matplotlib') !== (item.verify === 'render'))
    )
      throw new Error();
    return tools;
  } catch {
    throw new Fault('invalid_manifest');
  }
}
const plan = tool({
  name: 'plan_environment',
  description: '生成或追加工具与检查建议，由用户审阅',
  reads: [name],
  writes: [name],
  schema: z.strictObject({}),
  async run(ctx) {
    const tools = ctx.inputs.length ? parse(ctx.read(name)) : [];
    for (const tool of Object.keys(checks) as Package[]) {
      if (checks[tool].hint.test(ctx.goal) && !tools.some((x) => x.tool === tool))
        tools.push({ tool, verify: tool === 'matplotlib' ? 'render' : 'version' });
    }
    if (!tools.length) throw new Fault('unknown_package');
    return {
      summary: tools.map((t) => t.tool).join(' · '),
      validation: 'human',
      files: [
        {
          name,
          media: 'application/json',
          proposal: true,
          data: JSON.stringify({ format: 1, tools }, null, 2) + '\n',
        },
      ],
    };
  },
});
const verify = tool({
  name: 'verify_environment',
  description: '逐项执行固定探针，核对版本或试绘图',
  reads: [name],
  writes: ['checks.json', 'environment.lock.json'],
  schema: z.strictObject({}),
  optionalPrograms: Object.values(checks).map((c) => c.program),
  async run(ctx) {
    const tools = parse(ctx.read(name));
    const capabilities = await ctx.capabilities();
    const results = [];
    for (const item of tools) {
      const { program, args, match } = checks[item.tool];
      let version: string | null = null;
      if (capabilities.programs.includes(program)) {
        try {
          const result = await ctx.execute({
            program,
            args,
            inputs: {},
            outputs: item.verify === 'render' ? ['test.png'] : [],
          });
          version = Buffer.from(result.stdout).toString().match(match)?.[1] ?? null;
        } catch {
          ctx.signal.throwIfAborted();
        }
      }
      results.push({
        ...item,
        actual: version,
        pass: !!version && (!item.version || item.version === version),
      });
    }
    const pass = results.every((r) => r.pass);
    const lock = {
      format: 1,
      tools: results.map(({ tool, verify, actual }) => ({ tool, verify, version: actual })),
    };
    return {
      summary: results.map((r) => r.tool + ' ' + (r.actual ?? '未通过') + (r.pass ? ' ✓' : ' ×')).join(' · '),
      validation: pass ? 'passed' : 'failed',
      files: [
        ...(pass
          ? [
              {
                name: 'environment.lock.json',
                media: 'application/json',
                data: JSON.stringify(lock, null, 2) + '\n',
              },
            ]
          : []),
        { name: 'checks.json', media: 'application/json', data: JSON.stringify(results, null, 2) + '\n' },
      ],
    };
  },
});
export const environment: Extension = {
  id: 'environment',
  formats: {
    'environment.json': 'application/json',
    'checks.json': 'application/json',
    'environment.lock.json': 'application/json',
  },
  tools: [plan, verify],
  validators: {
    'environment.lock.json': (data) => {
      parse(data);
    },
    [name]: (data, media) => {
      if (media !== 'application/json') throw new Fault('invalid_media');
      parse(data);
    },
  },
  templates: [
    sequence('configure', '加上 JupyterLab、ngspice 和绘图工具', plan.name),
    sequence('verify', '验证当前环境', verify.name),
  ],
};
