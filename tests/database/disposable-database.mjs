/**
 * Integration suites migrate, write and delete rows. They only run against a
 * database that is named as disposable, so a misdirected DATABASE_URL (for
 * example a production .env) fails before the first statement.
 */
export function requireDisposableDatabase(value = process.env.DATABASE_URL) {
  if (process.env.DATABASE_URL_FILE || process.env.DATA_DIR_FILE || process.env.MASTER_KEY_FILE || process.env.BOOTSTRAP_TOKEN_FILE) {
    throw new Error('Unset inherited database, data and key file overrides before running integration tests');
  }
  if (!value) throw new Error('Integration tests require an explicit disposable DATABASE_URL');
  let target, name;
  try {
    target = new URL(value);
    name = decodeURIComponent(target.pathname.slice(1));
  } catch { throw new Error('DATABASE_URL is not a valid PostgreSQL URL'); }
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || !target.hostname ||
      !/^[A-Za-z0-9_.-]+_(test|e2e)$/u.test(name) ||
      [...target.searchParams.keys()].some(key => ['database', 'dbname', 'host', 'hostaddr', 'port', 'service'].includes(key.toLowerCase()))) {
    throw new Error('Integration tests require a PostgreSQL URL with a database whose name ends in _test or _e2e, refusing ambiguous or non-test target');
  }
}
