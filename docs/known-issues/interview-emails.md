# Interview and offer emails don't always update the application

Found in the December 2026 pre-release audit. **Both sequences below are fixed** and covered by
`server/tests/inbound-interview-status.test.js`. See [Causes and fixes](#causes-and-fixes) and
[Still open](#still-open). The two sections that follow describe the behaviour before the fix.

Every company, person and address below is made up.

## 1. Status stays at Applied after an interview email

Forward these to one test account, in order. Both come from `careers@pinemark.example`.

1. **Thank you for applying to Pinemark**
   "Thank you for applying for the Operations Analyst position at Pinemark. We have received your application."
2. **Interview availability for Operations Analyst at Pinemark**
   "We would like to schedule an interview with you for the Operations Analyst position at Pinemark. Please send your
   availability for next week."

| | Expected | Actual |
| --- | --- | --- |
| Event type of email 2 | `interview_requested` | `interview_requested`, confidence 0.9 |
| Application it attaches to | The one from email 1 | The one from email 1 |
| `current_status` | `INTERVIEW_REQUESTED` | `APPLIED` |
| `suggested_status` | Empty, as the change is automatic | Empty, so the user is not prompted either |

`user_override` was 0, so a manual status did not block the change. A rejection sent as a third email did change the
status to `REJECTED`.

The cause is not confirmed. `inferStatus` in `shared/statusInference.js` returns `INTERVIEW_REQUESTED` as an automatic
change at 0.9, so start with what happens between it and the saved status for an inbound email that matches an existing
application: which events it receives, the confidence stored on them, and whether it runs at all.

## 2. A second application is created when the company name is cut short

1. **Thank you for applying to Northfield Supply**: the company is saved as "Northfield".
2. **Interview invitation: Operations Analyst at Northfield Supply**: the company is read as "Northfield Supply".

Expected: one application that moves to `INTERVIEW_REQUESTED`. Actual: the first stays at `APPLIED`, and a second one,
"Northfield Supply", is created as `INTERVIEW_REQUESTED`. The role and sender domain are the same in both emails.

Two things to look at: why the confirmation loses the second word of the name, and whether matching should accept a name
that begins with the other one when the role and sender domain agree (`server/src/matching.js`).

## Causes and fixes

1. The inbound sync never ran status inference. It only used the per-field update, which keeps the value parsed with
   more confidence: the confirmation scores 90 and the interview 88, so the interview was dropped. The sync now runs
   inference when an interview email matches an existing application. Manual, rejected and offer statuses still win.
2. The generic parser found no company in the confirmation and used the sender domain ("northfield"). Interview emails
   now also match an application saved under the sender domain's name when the sender domain and role are the same and
   the interview's company name starts with that name (`findDomainNamedApplication`).

3. Interview emails that were understood but scored 0.88 only produced a suggestion, because an automatic change needs
   0.90. A direct interview request now scores 0.90. "Your interview is confirmed" emails were dropped as irrelevant and
   are now kept, and a subject such as "Interview request - Operations Analyst at Pinemark" no longer reads "Interview
   request" as the company.

## Offer emails

Offers were almost never recognised. An offer with ordinary wording ("We are pleased to offer you the position of ...") was
saved as Applied, and one that began "After careful consideration" was saved as Rejected. Three causes:

- The parser that reads the status had no notion of an offer and fell back to Applied.
- The inbound guard wanted two offer phrases, so one clear phrase was downgraded, and downgraded emails became
  confirmations.
- "After careful consideration" counted as a rejection on its own.

`shared/jobOffer.js` now decides whether an email offers this person a job, and the parser, the classifier and the guard
all use it. It is strict: conditional or future wording ("if selected, we will send an offer letter"), offers of an
interview, recruiter outreach, withdrawn offers and promotions do not count. A rejection on file is not reopened by a later
offer email, and a status set by the user is never replaced.

Covered by `server/tests/inbound-status-pipeline.test.js`, on SQLite and, with `TEST_POSTGRES_URL`, on Postgres.

Emails processed before this change keep the status they were given.

## Still open

- An offer that never says what it is ("Great news, details attached") is not recognised, and neither is a withdrawn offer.

- The application keeps the shortened name ("Northfield"). Reading the full name in the parser alone is not safe: later
  emails that are still read as "Northfield" then stop matching, and a rejection creates a second application.
- If the interview email arrives first, the application is saved as "Northfield Supply", and a later confirmation or
  rejection read as "Northfield" still creates a second application.

## Reproducing

Use a local server with a throwaway SQLite file, a blank `DATABASE_URL`, and your own `INBOUND_DOMAIN` and
`POSTMARK_INBOUND_SECRET`. Create an account, post the emails to `/api/inbound/postmark` with the
`X-Applictus-Inbound-Secret` header, call `/api/inbound/sync`, then read `/api/applications`. Never use a production
account or real emails.

## Done when

- Both sequences above are covered by tests and give the expected result.
- Two real applications to one company for different roles still stay separate.
- Confirmation, rejection and offer behaviour is unchanged.
