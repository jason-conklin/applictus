const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

// Covers docs/known-issues/interview-emails.md. All companies, people and addresses are made up.

const INBOUND_SECRET = 'test-inbound-secret';

async function startAccount(t) {
  const envBackup = { ...process.env };
  Object.assign(process.env, {
    NODE_ENV: 'test',
    JOBTRACK_DB_PATH: ':memory:',
    JOBTRACK_LOG_LEVEL: 'error',
    INBOUND_DOMAIN: 'mail.applictus.com',
    POSTMARK_INBOUND_SECRET: INBOUND_SECRET
  });
  delete require.cache[require.resolve('../src/index')];
  const { startServer, stopServer, db } = require('../src/index');
  const server = await startServer(0, { log: false, host: '127.0.0.1' });
  t.after(async () => {
    await stopServer();
    Object.assign(process.env, envBackup);
  });
  const baseUrl = `http://localhost:${server.address().port}`;

  const cookies = new Map();
  let csrf = '';
  const request = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Cookie: Array.from(cookies.values()).join('; '),
        'X-CSRF-Token': csrf,
        ...headers
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    if (cookie) {
      cookies.set(cookie.split('=')[0], cookie);
    }
    const payload = await res.json().catch(() => ({}));
    assert.equal(res.status, 200, `${method} ${path}: ${JSON.stringify(payload)}`);
    return payload;
  };
  const refreshCsrf = async () => {
    csrf = (await request('/api/auth/csrf')).csrfToken || '';
  };

  await refreshCsrf();
  await request('/api/auth/signup', {
    method: 'POST',
    body: { email: `interview-status-${crypto.randomUUID()}@example.com`, password: 'StrongPassword123!' }
  });
  await refreshCsrf();
  const toEmail = (await request('/api/inbound/address')).address_email;

  const receive = async ({ from, subject, text }) => {
    await request('/api/inbound/postmark', {
      method: 'POST',
      headers: { 'x-applictus-inbound-secret': INBOUND_SECRET },
      body: {
        From: from,
        To: toEmail,
        ToFull: [{ Email: toEmail }],
        Subject: subject,
        MessageID: `<${crypto.randomUUID()}@mail.example>`,
        Date: new Date().toISOString(),
        TextBody: text
      }
    });
    const sync = await request('/api/inbound/sync', { method: 'POST', body: {} });
    assert.equal(sync.errors, 0);
    assert.equal(sync.processed, 1);
  };
  const applications = async () => (await request('/api/applications')).applications;

  return { db, request, receive, applications };
}

function confirmation(from, role, company) {
  return {
    from,
    subject: `Thank you for applying to ${company}`,
    text: `Thank you for applying for the ${role} position at ${company}. We have received your application.`
  };
}

// A confirmation that names the role but not the company, so only the sender domain identifies it.
function unnamedConfirmation(from, role) {
  return {
    from,
    subject: 'We received your application',
    text: `Thank you for applying for the ${role} position. We have received your application.`
  };
}

function interview(from, role, company, subject = `Interview invitation: ${role} at ${company}`) {
  return {
    from,
    subject,
    text: `We would like to schedule an interview with you for the ${role} position at ${company}. Please send your availability for next week.`
  };
}

function rejection(from, role, company) {
  return {
    from,
    subject: `Update regarding your ${role} application at ${company}`,
    text: `Thank you for your interest in the ${role} role at ${company}. After careful consideration, we will not be moving forward with your application.`
  };
}

const PINEMARK = 'careers@pinemark.example';
const NORTHFIELD = 'careers@northfield.example';

const summary = (apps) =>
  apps.map((app) => `${app.company_name} | ${app.job_title} | ${app.current_status}`).sort();

test('an interview email moves the matching application to interview requested', async (t) => {
  const { receive, applications } = await startAccount(t);
  await receive(confirmation(PINEMARK, 'Operations Analyst', 'Pinemark'));
  assert.deepEqual(summary(await applications()), ['Pinemark | Operations Analyst | APPLIED']);

  await receive(
    interview(PINEMARK, 'Operations Analyst', 'Pinemark', 'Interview availability for Operations Analyst at Pinemark')
  );
  const apps = await applications();
  assert.deepEqual(summary(apps), ['Pinemark | Operations Analyst | INTERVIEW_REQUESTED']);
  assert.equal(apps[0].suggested_status, null);

  await receive(confirmation(PINEMARK, 'Operations Analyst', 'Pinemark'));
  assert.deepEqual(
    summary(await applications()),
    ['Pinemark | Operations Analyst | INTERVIEW_REQUESTED'],
    'a repeated confirmation does not move the status back'
  );
});

test('an interview email does not replace a status the user set', async (t) => {
  const { db, receive, applications } = await startAccount(t);
  await receive(confirmation(PINEMARK, 'Operations Analyst', 'Pinemark'));
  db.prepare("UPDATE job_applications SET user_override = 1, status_source = 'user'").run();

  await receive(interview(PINEMARK, 'Operations Analyst', 'Pinemark'));
  const apps = await applications();
  assert.deepEqual(summary(apps), ['Pinemark | Operations Analyst | APPLIED']);
  assert.equal(apps[0].suggested_status, null);
});

test('a rejection after an interview still rejects and clears an open interview suggestion', async (t) => {
  const { db, receive, applications } = await startAccount(t);
  await receive(confirmation(PINEMARK, 'Operations Analyst', 'Pinemark'));
  await receive(interview(PINEMARK, 'Operations Analyst', 'Pinemark'));
  db.prepare(
    "UPDATE job_applications SET current_status = 'APPLIED', status = 'APPLIED', suggested_status = 'INTERVIEW_REQUESTED', suggested_confidence = 0.88"
  ).run();

  await receive(rejection(PINEMARK, 'Operations Analyst', 'Pinemark'));
  const apps = await applications();
  assert.deepEqual(summary(apps), ['Pinemark | Operations Analyst | REJECTED']);
  assert.equal(apps[0].suggested_status, null);
});

for (const [label, first] of [
  ['names the company in full', confirmation(NORTHFIELD, 'Operations Analyst', 'Northfield Supply')],
  ['never names the company', unnamedConfirmation(NORTHFIELD, 'Operations Analyst')]
]) {
  test(`an interview joins an application saved under a shortened name when the confirmation ${label}`, async (t) => {
    const { receive, applications } = await startAccount(t);
    await receive(first);
    assert.deepEqual(summary(await applications()), ['Northfield | Operations Analyst | APPLIED']);

    await receive(interview(NORTHFIELD, 'Operations Analyst', 'Northfield Supply'));
    let apps = await applications();
    assert.equal(apps.length, 1);
    assert.equal(apps[0].job_title, 'Operations Analyst');
    assert.equal(apps[0].current_status, 'INTERVIEW_REQUESTED');

    await receive(rejection(NORTHFIELD, 'Operations Analyst', 'Northfield Supply'));
    apps = await applications();
    assert.equal(apps.length, 1, 'a later rejection joins the same application');
    assert.equal(apps[0].current_status, 'REJECTED');
  });
}

for (const [label, confirm] of [
  ['stated', (role) => confirmation(NORTHFIELD, role, 'Northfield Supply')],
  ['not stated', (role) => unnamedConfirmation(NORTHFIELD, role)]
]) {
  test(`different roles at one company stay separate (company ${label} in the confirmations)`, async (t) => {
    const { receive, applications } = await startAccount(t);
    await receive(confirm('Operations Analyst'));
    await receive(confirm('Warehouse Manager'));
    assert.equal((await applications()).length, 2);

    await receive(interview(NORTHFIELD, 'Warehouse Manager', 'Northfield Supply'));
    const statusByRole = Object.fromEntries((await applications()).map((app) => [app.job_title, app.current_status]));
    assert.deepEqual(statusByRole, {
      'Operations Analyst': 'APPLIED',
      'Warehouse Manager': 'INTERVIEW_REQUESTED'
    });

    await receive(interview(NORTHFIELD, 'Fleet Coordinator', 'Northfield Supply'));
    assert.equal((await applications()).length, 3, 'an interview for a third role is its own application');
  });
}
