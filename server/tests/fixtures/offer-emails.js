// Every company, person and address here is made up. All are about the same application:
// Operations Analyst at Pinemark.

const FROM = 'careers@pinemark.example';
const email = (subject, text, from = FROM) => ({ from, subject, text });

// Real offers, in the wordings employers and applicant tracking systems use.
const offers = {
  'pleased to offer you the position of': email(
    'Your application to Pinemark',
    'Dear Jordan,\n\nWe are pleased to offer you the position of Operations Analyst at Pinemark. Your start date will be 2 March.\n\nKind regards,\nPinemark'
  ),
  'delighted, with the title before the noun': email(
    'Operations Analyst at Pinemark',
    'Hi Jordan,\n\nWe are delighted to offer you the Operations Analyst position at Pinemark. Please reply by Friday to accept.'
  ),
  'offer letter attached': email(
    'Offer letter: Operations Analyst at Pinemark',
    'Hi Jordan,\n\nCongratulations! Please find attached your offer letter for the Operations Analyst position at Pinemark. Sign and return it by Friday.'
  ),
  'extend an offer of employment': email(
    'Operations Analyst position at Pinemark',
    'Hi Jordan,\n\nOn behalf of Pinemark, I would like to extend an offer of employment for the Operations Analyst position. The base salary is 62,000.'
  ),
  'quotes the application receipt': email(
    'Your Operations Analyst application at Pinemark',
    'Hi Jordan,\n\nThank you for applying for the Operations Analyst position at Pinemark. We are happy to offer you the role, starting in March.'
  ),
  'after careful consideration': email(
    'Update on the Operations Analyst position at Pinemark',
    'Hi Jordan,\n\nThank you for interviewing with our team. After careful consideration, we are thrilled to offer you the Operations Analyst role at Pinemark.'
  ),
  'also asks to schedule a call': email(
    'Job offer: Operations Analyst at Pinemark',
    'Hi Jordan,\n\nWe enjoyed the interview and would like to offer you the Operations Analyst position at Pinemark. Please send your availability so we can schedule a call to go through the details.'
  ),
  'conditional on checks': email(
    'Conditional offer for Operations Analyst at Pinemark',
    'Dear Jordan,\n\nWe are pleased to make you a conditional offer of employment for the Operations Analyst position at Pinemark, subject to references and a background check.'
  ),
  'sent through a signing tool': email(
    'Your offer letter from Pinemark is ready to sign',
    'Hello Jordan,\n\nYour offer letter for the Operations Analyst position at Pinemark is ready. Review and sign it online to accept.\n\nIf you did not expect this message, contact Pinemark.'
  ),
  'wrapped lines and curly quotes': email(
    'Operations Analyst position at Pinemark',
    'Hi Jordan,\n\nCongratulations! We’re excited to\noffer you the\nOperations Analyst position at Pinemark. We’d love for you to start on 2 March.'
  ),
  'mentions a benefit discount': email(
    'Operations Analyst position at Pinemark',
    'Hi Jordan,\n\nWe are pleased to offer you the position of Operations Analyst at Pinemark. Benefits include a staff discount and a transit pass.'
  )
};

// Not offers. `is` is the type each must end up with, or null when it must not count as an offer but the
// existing rules decide the rest.
const notOffers = {
  'application confirmation': {
    is: 'confirmation',
    ...email(
      'Thank you for applying to Pinemark',
      'Thank you for applying for the Operations Analyst position at Pinemark. We have received your application.'
    )
  },
  'confirmation that explains the process': {
    is: 'confirmation',
    ...email(
      'Thank you for applying to Pinemark',
      'Thank you for applying for the Operations Analyst position at Pinemark. We have received your application. If you are successful, we will send you an offer letter after the final stage.'
    )
  },
  'confirmation that lists benefits': {
    is: 'confirmation',
    ...email(
      'Thank you for applying to Pinemark',
      'Thank you for applying for the Operations Analyst position at Pinemark. We have received your application. We offer competitive pay and are proud to offer our employees a great place to work.'
    )
  },
  'interview invitation': {
    is: 'interview_requested',
    ...email(
      'Interview invitation: Operations Analyst at Pinemark',
      'We would like to schedule an interview with you for the Operations Analyst position at Pinemark. Please send your availability for next week.'
    )
  },
  'interview worded as an offer': {
    is: 'interview_requested',
    ...email(
      'Interview for Operations Analyst at Pinemark',
      'We are pleased to offer you an interview for the Operations Analyst position at Pinemark. Please share your availability for next week.'
    )
  },
  'rejection that mentions an offer': {
    is: 'rejection',
    ...email(
      'Your Operations Analyst application at Pinemark',
      'Thank you for interviewing for the Operations Analyst position at Pinemark. After careful consideration, we are unable to offer you the position at this time.'
    )
  },
  'rejection because someone else accepted': {
    is: 'rejection',
    ...email(
      'Your Operations Analyst application at Pinemark',
      'Thank you for your interest in the Operations Analyst role at Pinemark. Unfortunately, we have extended an offer to another candidate, who has accepted.'
    )
  },
  'recruiter outreach': {
    is: null,
    ...email(
      'Operations Analyst opportunity at Pinemark',
      'Hi Jordan,\n\nI came across your profile. Our client Pinemark is hiring for an Operations Analyst position and can offer a great package. Are you open to a new role? Send me your resume.',
      'sam@brightpath-recruiting.example'
    )
  },
  'recruiter promising a job': {
    is: null,
    ...email(
      'Job offer: Operations Analyst at Pinemark',
      'Hi Jordan,\n\nWe would like to offer you a role with our client as Operations Analyst at Pinemark. If you are interested, send us your CV to apply.',
      'sam@brightpath-recruiting.example'
    )
  },
  'job board promotion': {
    is: null,
    ...email(
      'Special offer for job seekers',
      'Congratulations, Jordan! We are pleased to offer you 50% off a premium membership. Apply to any position faster and get your next job offer sooner.',
      'deals@jobboost.example'
    )
  },
  'career advice': {
    is: null,
    ...email(
      'How to negotiate a job offer',
      'You worked hard for this position. Before you sign the offer letter, read our five tips for negotiating a job offer. Upgrade today for a free resume review.',
      'tips@careercoach.example'
    )
  },
  'withdrawn offer': {
    is: null,
    ...email(
      'Your Operations Analyst offer at Pinemark',
      'Hi Jordan,\n\nWe wrote last week that we were pleased to offer you the Operations Analyst position at Pinemark. The offer has been withdrawn because the position was closed.'
    )
  }
};

module.exports = { offers, notOffers, email };
