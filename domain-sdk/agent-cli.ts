// Commands accept JSON on stdin. Never accept session cookies in argv.
import { cliSetting } from '../scripts/work-client.mjs';
import { readJsonInput, readingCliConnection, writeCliResult } from './reading-cli.js';
import { connectReading } from './reading.js';
import { DomainError } from './client.js';

const help = `Set FERAE_ORIGIN, FERAE_SESSION_FILE and FERAE_PROJECT_ID. Run npm run --silent agent:cli -- COMMAND
  options | list [before]
  preview-skill < selection.json    Read instructions before using the returned selection
  start < group.json                Set FERAE_REQUEST_KEY to safely resume a submission
  show GROUP | action GROUP < action.json
  history GROUP [cursor] | watch GROUP [cursor]
  steps GROUP RUN | execution GROUP RUN
  review GROUP PROPOSAL | accept GROUP PROPOSAL < selection.json
  protection HEAD_VERSION | protect < policy.json`;

async function main() {
  const [cmd, id, extra, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === '--help') return console.log(help);
  const project = cliSetting('PROJECT_ID'), key = cliSetting('REQUEST_KEY');
  if (!project || rest.length) throw new Error(help);
  const { agents } = connectReading({ ...readingCliConnection(), project_id: project });
  if (!id && ['show','action','history','watch','steps','execution','review','accept','protection'].includes(cmd))
    throw new Error(help);
  if (!extra && ['steps','execution','review','accept'].includes(cmd)) throw new Error(help);
  switch (cmd) {
    case 'options': return agents.options();
    case 'preview-skill': return agents.previewSkill(await readJsonInput());
    case 'list': return agents.list(id);
    case 'start': return agents.start(await readJsonInput(), key);
    case 'show': return agents.show(id);
    case 'action': return agents.act(id, await readJsonInput());
    case 'history': return agents.history(id, extra);
    case 'watch':
      for await (const event of agents.watch(id, extra)) writeCliResult(event);
      return;
    case 'steps': return agents.steps(id, extra);
    case 'execution': return agents.execution(id, extra);
    case 'review': return agents.review(id, extra);
    case 'accept': return agents.accept(id, extra, await readJsonInput());
    case 'protection': return agents.protection(id);
    case 'protect': return agents.protect(await readJsonInput());
    default: throw new Error(help);
  }
}

main().then(writeCliResult).catch(error => {
  console.error(error instanceof DomainError
    ? 'Agent request rejected (HTTP ' + error.status + '). Check project access, task and revision.'
    : 'Agent command failed. Check connection and input. Use --help for syntax.');
  process.exitCode = 1;
});
