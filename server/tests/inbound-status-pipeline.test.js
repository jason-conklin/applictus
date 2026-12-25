const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.JOBTRACK_DB_PATH = ':memory:';
process.env.JOBTRACK_LOG_LEVEL = 'error';

const { detectJobOffer } = require('../../shared/jobOffer');
const { openTestSqlite, createInboundUser } = require('./helpers/inboundPipeline');
const { openTestPostgres } = require('./helpers/postgres');
const { offers, notOffers, email } = require('./fixtures/offer-emails');

// Emails go through the real forwarding sync. All companies, people and addresses are made up.
// The Postgres half runs when TEST_POSTGRES_URL points at a local, throwaway database.

const ROLE = 'Operations Analyst';
const PINEMARK = 'careers@pinemark.example';

const confirmation = (from, role, company) =>
  email(
    `Thank you for applying to ${company}`,
    `Thank you for applying for the ${role} position at ${company}. We have received your application.`,
    from
  );
const interview = (from, role, company) =>
  email(
    `Next steps for your ${role} application at ${company}`,
    `We would like to invite you to interview for the ${role} position at ${company}. Please select a time using the link below.`,
    from
  );
const offer = (from, role, company) =>
  email(`Your application to ${company}`, `We are pleased to offer you the position of ${role} at ${company}.`, from);
const rejection = (from, role, company) =>
  email(
    `Update regarding your ${role} application at ${company}`,
    `Thank you for your interest in the ${role} role at ${company}. After careful consideration, we will not be moving forward with your application.`,
    from
  );

const summary = (apps) =>
  apps.map((app) => `${app.company_name} | ${app.job_title} | ${app.current_status}`).sort();

function describePipeline(name, getDb) {
  const scenario = (title, run) =>
    test(`${name}: ${title}`, async (t) => {
      const db = await getDb(t);
      if (db) await run({ db, newUser: () => createInboundUser(db) });
    });

  scenario('real offers are recognised in many wordings', async ({ newUser }) => {
    for (const [label, mail] of Object.entries(offers)) {
      const known = await newUser();
      await known.receive(confirmation(PINEMARK, ROLE, 'Pinemark'));
      await known.receive(mail);
      assert.deepEqual(summary(await known.applications()), [`Pinemark | ${ROLE} | OFFER_RECEIVED`], label);

      const first = await newUser();
      await first.receive(mail);
      assert.deepEqual((await first.applications()).map((app) => app.current_status), ['OFFER_RECEIVED'], label);
    }
  });

  scenario('interviews, confirmations, rejections, outreach and promotions are not offers', async ({ newUser }) => {
    for (const [label, { is, ...mail }] of Object.entries(notOffers)) {
      const user = await newUser();
      await user.receive(mail);
      const event = await user.lastEvent();
      assert.notEqual(event?.detected_type, 'offer', label);
      if (is) assert.equal(event?.detected_type, is, label);
      assert.ok(!(await user.applications()).some((app) => app.current_status === 'OFFER_RECEIVED'), label);
    }
  });

  scenario('an application moves from applied to interview to offer', async ({ newUser }) => {
    const user = await newUser();
    for (const [build, status] of [
      [confirmation, 'APPLIED'],
      [interview, 'INTERVIEW_REQUESTED'],
      [offer, 'OFFER_RECEIVED']
    ]) {
      await user.receive(build(PINEMARK, ROLE, 'Pinemark'));
      assert.deepEqual(summary(await user.applications()), [`Pinemark | ${ROLE} | ${status}`]);
    }
  });

  scenario('repeated and late emails do not move a status back or add applications', async ({ newUser }) => {
    const user = await newUser();
    await user.receive(interview(PINEMARK, ROLE, 'Pinemark'));
    for (const build of [interview, confirmation, confirmation]) {
      await user.receive(build(PINEMARK, ROLE, 'Pinemark'));
      assert.deepEqual(summary(await user.applications()), [`Pinemark | ${ROLE} | INTERVIEW_REQUESTED`]);
    }
    for (const build of [offer, offer, interview, confirmation]) {
      await user.receive(build(PINEMARK, ROLE, 'Pinemark'));
      assert.deepEqual(summary(await user.applications()), [`Pinemark | ${ROLE} | OFFER_RECEIVED`]);
    }
  });

  scenario('a rejection stands, and still settles an application that had an offer', async ({ newUser }) => {
    const rejected = await newUser();
    for (const build of [confirmation, rejection, interview, offer]) {
      await rejected.receive(build(PINEMARK, ROLE, 'Pinemark'));
    }
    assert.deepEqual(summary(await rejected.applications()), [`Pinemark | ${ROLE} | REJECTED`]);

    const offered = await newUser();
    for (const build of [confirmation, offer, rejection]) {
      await offered.receive(build(PINEMARK, ROLE, 'Pinemark'));
    }
    assert.deepEqual(summary(await offered.applications()), [`Pinemark | ${ROLE} | REJECTED`]);
  });

  scenario('a status the user set is not replaced', async ({ db, newUser }) => {
    const user = await newUser();
    await user.receive(confirmation(PINEMARK, ROLE, 'Pinemark'));
    await db
      .prepare("UPDATE job_applications SET user_override = ?, status_source = 'user' WHERE user_id = ?")
      .run(db.isAsync ? true : 1, user.userId);
    await user.receive(interview(PINEMARK, ROLE, 'Pinemark'));
    await user.receive(offer(PINEMARK, ROLE, 'Pinemark'));
    assert.deepEqual(summary(await user.applications()), [`Pinemark | ${ROLE} | APPLIED`]);
  });

  scenario('a shortened company name is matched when the sender and role agree', async ({ newUser }) => {
    const from = 'careers@northfield.example';
    for (const [build, status] of [[interview, 'INTERVIEW_REQUESTED'], [offer, 'OFFER_RECEIVED']]) {
      const user = await newUser();
      await user.receive(confirmation(from, ROLE, 'Northfield Supply'));
      assert.deepEqual(summary(await user.applications()), [`Northfield | ${ROLE} | APPLIED`]);
      await user.receive(build(from, ROLE, 'Northfield Supply'));
      assert.deepEqual((await user.applications()).map((app) => app.current_status), [status]);
    }
  });

  scenario('other roles, similar company names and other accounts are left alone', async ({ newUser }) => {
    const user = await newUser();
    const other = await newUser();
    await other.receive(confirmation(PINEMARK, ROLE, 'Pinemark'));
    await user.receive(confirmation(PINEMARK, ROLE, 'Pinemark'));
    await user.receive(confirmation(PINEMARK, 'Warehouse Manager', 'Pinemark'));
    await user.receive(confirmation('jobs@pinemarkhealth.example', ROLE, 'Pinemark Health'));
    await user.receive(interview(PINEMARK, 'Warehouse Manager', 'Pinemark'));
    await user.receive(offer('jobs@pinemarkhealth.example', ROLE, 'Pinemark Health'));

    const byCompany = (await user.applications()).map(
      (app) => `${app.company_name.replace(/\s/g, '').toLowerCase()} | ${app.job_title} | ${app.current_status}`
    );
    assert.deepEqual(byCompany.sort(), [
      `pinemark | ${ROLE} | APPLIED`,
      'pinemark | Warehouse Manager | INTERVIEW_REQUESTED',
      `pinemarkhealth | ${ROLE} | OFFER_RECEIVED`
    ]);
    assert.deepEqual(summary(await other.applications()), [`Pinemark | ${ROLE} | APPLIED`]);
  });

  scenario('the stage in a subject is not taken for the company', async ({ newUser }) => {
    for (const [label, status, text] of [
      ['Interview request', 'INTERVIEW_REQUESTED', `We would like to schedule a phone interview for the ${ROLE} position at Pinemark. Are you available Tuesday at 2:00 PM?`],
      ['Interview confirmation', 'INTERVIEW_REQUESTED', `Your interview for the ${ROLE} position at Pinemark is scheduled for Monday, March 2 at 10:00 AM. A calendar invite is attached.`],
      ['Job offer', 'OFFER_RECEIVED', `We are pleased to offer you the ${ROLE} position at Pinemark.`]
    ]) {
      const user = await newUser();
      await user.receive(confirmation(PINEMARK, ROLE, 'Pinemark'));
      await user.receive(email(`${label} - ${ROLE} at Pinemark`, text));
      assert.deepEqual(summary(await user.applications()), [`Pinemark | ${ROLE} | ${status}`], label);
    }
  });

  scenario('confirmations that describe a later interview stay applied', async ({ newUser }) => {
    for (const text of [
      'If your qualifications are a match, we will contact you to schedule an interview.',
      'Our team will review it and may reach out to schedule an interview in the next 2 weeks.',
      'We are planning to schedule interviews over the coming weeks.'
    ]) {
      const user = await newUser();
      const mail = confirmation(PINEMARK, ROLE, 'Pinemark');
      await user.receive({ ...mail, text: `${mail.text} ${text}` });
      assert.deepEqual(summary(await user.applications()), [`Pinemark | ${ROLE} | APPLIED`], text);
    }
  });
}

let sqlite;
describePipeline('SQLite', async () => (sqlite ||= openTestSqlite()));
describePipeline('Postgres', openTestPostgres);

test('offer wording', () => {
  for (const text of [
    'After your final interview, we are pleased to offer you the position of Clerk.',
    "We're thrilled to offer you the Call Center Representative position at Acme.",
    'We are pleased to offer you the Information Security Analyst role.',
    'We would like to formally offer you the position of Sr. Engineer at Acme, Inc.',
    'I am delighted to extend you an offer to join Acme as a Nurse.',
    'As discussed on May 2, we are pleased to offer you the role of Clerk.',
    'Attached you will find the offer letter for the Clerk role.',
    'We are pleased to offer you the opportunity to join Acme in the role of Clerk.'
  ]) {
    assert.ok(detectJobOffer({ text }), text);
  }
  for (const text of [
    'If you are selected, we will extend an offer of employment.',
    'You may receive an offer letter within two weeks.',
    'Before we can extend an offer of employment, please complete the background check.',
    "We're excited to offer you an opportunity to interview for the Clerk position.",
    "We can't offer you the job at this time.",
    'The position was filled after we made an offer to another candidate.',
    'We regret that we must rescind your offer letter.',
    'We are pleased to offer you a free resume review for any position.',
    'We are pleased to offer you 20% off any job posting.',
    'Our recruiters are pleased to offer you access to thousands of jobs.',
    'We offer equal employment opportunity to everyone.',
    'Download an offer letter template for your new job.'
  ]) {
    assert.equal(detectJobOffer({ text }), null, text);
  }
});
