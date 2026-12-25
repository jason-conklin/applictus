const crypto = require('crypto');
const { openDb, migrate } = require('../../src/db');
const { syncInboundForwardedMessages } = require('../../src/ingest');

function openTestSqlite() {
  const db = openDb();
  migrate(db);
  return db;
}

/** A user with a forwarding address whose emails go through the real inbound sync, on either database. */
async function createInboundUser(db) {
  const now = new Date().toISOString();
  const userId = crypto.randomUUID();
  const addressId = crypto.randomUUID();
  const local = `in-${crypto.randomBytes(8).toString('hex')}`;
  const address = `${local}@mail.applictus.com`;
  await db
    .prepare('INSERT INTO users (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(userId, `${userId}@example.com`, now, now);
  await db
    .prepare(
      'INSERT INTO inbound_addresses (id, user_id, address_local, address_email, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(addressId, userId, local, address, db.isAsync ? true : 1, now);

  const receive = async ({ from, subject, text }) => {
    const receivedAt = new Date().toISOString();
    await db
      .prepare(
        `INSERT INTO inbound_messages
         (id, user_id, inbound_address_id, provider, message_id_header, subject, from_email, to_email,
          received_at, body_text, raw_payload, sha256, created_at)
         VALUES (?, ?, ?, 'postmark', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        crypto.randomUUID(),
        userId,
        addressId,
        `<${crypto.randomUUID()}@mail.example>`,
        subject,
        from,
        address,
        receivedAt,
        text,
        '{}',
        crypto.randomUUID(),
        receivedAt
      );
    return syncInboundForwardedMessages({ db, userId });
  };
  const applications = () =>
    db.prepare('SELECT * FROM job_applications WHERE user_id = ? ORDER BY created_at').all(userId);
  const lastEvent = () =>
    db.prepare('SELECT * FROM email_events WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(userId);

  return { userId, receive, applications, lastEvent };
}

module.exports = { openTestSqlite, createInboundUser };
