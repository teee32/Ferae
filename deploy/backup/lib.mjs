// Pure helpers of the automatic backup service; unit-tested without Docker.

export const AUTO_PREFIX = 'auto-';
export const PARTIAL_PREFIX = '.partial-auto-';
const AUTO_NAME = /^auto-\d{8}T\d{6}Z$/u;

/** auto-20261115T033000Z: sorts chronologically and is safe as a directory name. */
export function backupName(date) {
  return AUTO_PREFIX + date.toISOString().replace(/\.\d{3}Z$/u, 'Z').replace(/[-:]/gu, '');
}

export function isAutomaticBackup(name) { return AUTO_NAME.test(name); }

export function parseSchedule(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(String(value ?? '').trim());
  if (!match) throw new Error('BACKUP_SCHEDULE must be a daily time written as HH:MM (24-hour clock)');
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function parseKeep(value) {
  const text = String(value ?? '').trim();
  const keep = /^\d+$/u.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(keep) || keep > 3650) throw new Error('BACKUP_KEEP must be a whole number of backups to keep; 0 keeps all of them');
  return keep;
}

/** Next occurrence of the daily wall-clock time in the process time zone (TZ), strictly after `now`. */
export function nextRun(schedule, now) {
  const candidate = new Date(now.getTime());
  candidate.setHours(schedule.hour, schedule.minute, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(schedule.hour, schedule.minute, 0, 0);
  }
  return candidate;
}

/**
 * Whether a backup is owed right now: none has ever succeeded, or the scheduled
 * time passed since the last success (the service was down or the run failed).
 */
export function isDue(schedule, now, lastSuccess) {
  if (!lastSuccess) return true;
  const previous = nextRun(schedule, new Date(now.getTime() - 24 * 60 * 60 * 1000));
  return previous.getTime() <= now.getTime() && lastSuccess.getTime() < previous.getTime();
}

/** Automatic backups beyond the newest `keep`; other directories are never candidates. */
export function expiredBackups(names, keep) {
  if (keep === 0) return [];
  const automatic = names.filter(isAutomaticBackup).sort();
  return automatic.slice(0, Math.max(0, automatic.length - keep));
}

function unescapeCopy(value) {
  return value.replace(/\\(.)/gu, (_match, character) => ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' })[character] ?? character);
}

/**
 * Values of one column from `pg_restore --data-only --table=<table> -f -` output.
 * Reading them from the dump itself keeps the check on the dump's own snapshot.
 */
export function copyColumn(sql, table, column) {
  const lines = sql.split('\n');
  const values = [];
  let found = false;
  for (let index = 0; index < lines.length; index++) {
    const header = /^COPY (?:"?[\w$]+"?\.)?"?([\w$]+)"? \((.*)\) FROM stdin;$/u.exec(lines[index]);
    if (!header || header[1] !== table) continue;
    const position = header[2].split(', ').map(name => name.replace(/^"|"$/gu, '')).indexOf(column);
    if (position < 0) throw new Error(`The dump has no ${table}.${column} column`);
    found = true;
    for (index += 1; index < lines.length && lines[index] !== '\\.'; index++) {
      const field = lines[index].split('\t')[position];
      if (field !== undefined && field !== '\\N') values.push(unescapeCopy(field));
    }
  }
  if (!found) throw new Error(`The dump has no data section for ${table}`);
  return values;
}

/** Stored revision files that the file archive does not contain. */
export function missingFiles(storagePaths, archiveEntries, dataDir = '/app/data') {
  const present = new Set(archiveEntries.map(entry => entry.replace(/^\.\//u, '').replace(/\/$/u, '')));
  const root = dataDir.replace(/\/+$/u, '') + '/';
  return storagePaths.filter(path => !path.startsWith(root) || !present.has(path.slice(root.length)));
}

/** Informational only. Restore keeps the destination's browser trust settings. */
export function clientSettings(environment) {
  const clients = [environment.PUBLIC_ORIGIN, ...(environment.FERAE_CLIENT_ORIGINS ?? '').split(',')];
  const origins = [...new Set(clients.map(value => value?.trim()).filter(Boolean))];
  return { client_origins: origins, default_client_origin: environment.FERAE_DEFAULT_CLIENT_ORIGIN || origins[0] || null };
}

/** The host .env is not visible to the service; these are the deployment values it was given. */
export function deploymentEnv(environment, names) {
  return [
    '# Written by the automatic backup service from the values passed to its container.',
    '# The host .env is not mounted there, so settings outside this list are not recorded.',
    ...names.filter(name => typeof environment[name] === 'string' && environment[name] !== '').map(name => `${name}=${environment[name]}`),
    '',
  ].join('\n');
}

export function isHealthy(status, now, maximumAgeMs) {
  if (!status || typeof status !== 'object') return false;
  if (status.last_error) return false;
  if (!status.last_success_at) return status.state === 'running' || status.state === 'starting';
  return now.getTime() - new Date(status.last_success_at).getTime() <= maximumAgeMs;
}
