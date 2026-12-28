// Some installations already contain workflow jobs when the external queue
// arrives. Replace only the first check in the verified migration, preserving
// the installed kinds. The remainder and the ledger key stay identical.
export function migrationSql(file: { name: string, sql: string }, applied: ReadonlySet<string>, workflowPatch: string) {
  if (file.name !== '022-work-runs.sql' || !applied.has('036-workflow-templates.sql')) return file.sql;
  const start = file.sql.indexOf('ALTER TABLE research_jobs DROP CONSTRAINT research_jobs_queue_check;');
  if (start < 0) throw new Error('Unexpected migration layout for ' + file.name);
  return workflowPatch + '\n' + file.sql.slice(start);
}
