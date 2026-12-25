const { Pool } = require('pg');
const { createDb } = require('../../src/pgDb');
const { pgMigrate } = require('../../src/pgMigrate');

let ready = null;

/**
 * A migrated Postgres database for tests, or null (and a skipped test) without TEST_POSTGRES_URL.
 * Only a database on this machine is accepted, because the project's .env points at production.
 */
async function openTestPostgres(t) {
  const url = process.env.TEST_POSTGRES_URL;
  if (!url) {
    t.skip('set TEST_POSTGRES_URL to a local, throwaway Postgres database to run this');
    return null;
  }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) {
    throw new Error('TEST_POSTGRES_URL must point at this machine');
  }
  ready ||= (async () => {
    const db = createDb(url, new Pool({ connectionString: url, max: 1, allowExitOnIdle: true }));
    await pgMigrate(db, { log: false });
    return db;
  })();
  return ready;
}

module.exports = { openTestPostgres };
