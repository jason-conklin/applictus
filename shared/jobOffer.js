/**
 * Recognises an email in which an employer offers this person a job.
 *
 * It is strict on purpose: an offer settles an application, so anything unclear (recruiter outreach, a
 * description of the hiring process, an offered interview, promotions) is left to the other rules.
 */

const EAGER = '(?:pleased|delighted|excited|thrilled|happy|glad|proud|honou?red|would like|want|wish)';
const KIND =
  '(?:(?:formal|official|conditional|contingent|unconditional|verbal|written|firm|full[- ]time|part[- ]time|permanent|temporary|summer|signed|updated|revised) )*';
const JOB = '(?:position|role|job|employment|internship|apprenticeship|traineeship|fellowship)';

const OFFER_PATTERNS = [
  // "we are pleased to offer you the Operations Analyst position", "we are offering you the role"
  {
    label: 'offer_you_the_job',
    pattern: new RegExp(`\\b(?:${EAGER} to (?:be )?|(?:we are|we're|i am|i'm) (?:\\w+ly )?)(?:\\w+ly )?offer(?:ing)? you ([^.!?]{0,100}?)\\b${JOB}\\b`)
  },
  // "extend you an offer", "make you a conditional offer of employment", "extend an offer to you"
  {
    label: 'extend_offer',
    pattern: new RegExp(
      `\\b(?:extend|extending|make|making|present|presenting|send|sending|confirm|confirming) (?:you )?(?:with )?(?:an|a|our|this|the|your) ${KIND}(?:(?:job|employment|internship) offer\\b|offer (?:of (?:employment|an? internship)|letter|to (?:you|join))\\b)`
    )
  },
  { label: 'extend_you_offer', pattern: new RegExp(`\\b(?:extend|extending) you (?:an|a|our|this|the) ${KIND}offer\\b`) },
  // "your offer letter is ready", "please find attached the offer letter"
  { label: 'your_offer_letter', pattern: new RegExp(`\\byour ${KIND}(?:(?:job|employment) )?offer (?:letter|of employment)\\b`) },
  {
    label: 'attached_offer_letter',
    pattern: new RegExp(`\\b(?:attached|enclosed)\\b[^.!?]{0,60}\\b${KIND}(?:(?:job|employment) )?offer (?:letter|of employment)\\b`)
  },
  {
    label: 'offer_letter_attached',
    pattern: new RegExp(`\\b(?:the|our) ${KIND}(?:(?:job|employment) )?offer (?:letter|of employment) (?:is|has been) (?:attached|enclosed|ready)\\b`)
  }
];

// "offer you an interview for the position", "offer you 50% off ... your next job"
// The noun has to be followed by "for", "to" and so on, so that a title such as "Call Center Representative" is fine.
const NOT_A_JOB_BEING_OFFERED =
  /\b(?:interview|chance|call|chat|meeting|assessment|discount|trial|membership|subscription|access|course|coaching|consultation|review|advice|tips|help|information|feedback|opportunity(?! to join))s? (?:for|to|on|with|about|regarding|at|in|before)\b|%/;

// In the same sentence, before the offer: "if you are successful, we will send your offer letter",
// "we are unable to extend an offer of employment".
const NOT_YET_OR_NOT_AT_ALL =
  /\b(?:if|should|once(?! again)|when|whether|unless|until|before|will(?! find| see)|(?:you|we|they|candidates?|applicants?) (?:may|might|could|can)|expect|hope|hoping|plan|planning|aim|intend|about to|deciding|usually|typically|unable|not|cannot|never|no longer)\b|n't\b|'ll\b/;

// Anywhere in the email.
const NOT_AN_OFFER_EMAIL = [
  // Rejections, and offers made to someone else or taken back.
  /\b(?:regret|unfortunately|not selected|not (?:be )?moving forward|decided not to|unsuccessful)\b/,
  /\b(?:other|another|different) (?:candidates?|applicants?)\b/,
  /\boffer (?:has been|was|is|is being) (?:withdrawn|rescinded|cancelled|canceled)\b/,
  /\b(?:have to|had to|must|decided to|are|we have) (?:withdraw|withdrawing|withdrawn|rescind|rescinding|rescinded)\b/,
  // Recruiters looking for applicants, and job boards.
  /\b(?:send|share|forward|submit) (?:me |us |over )?(?:your |an? (?:updated |current )?)(?:cv|resume|résumé)\b/,
  /\bsend (?:me|us) (?:a copy of )?your (?:latest |updated |current )?(?:cv|resume|résumé)\b/,
  /\b(?:apply (?:now|today|here)|to apply|our client|came across your|open to (?:a )?new|jobs? for you|recommended jobs?|job alerts?)\b/,
  // Advice about offers.
  /\b(?:negotiat(?:e|ing) (?:a|an|your|the) (?:job )?offer|offer letter (?:templates?|examples?|samples?|tips))\b/
];

function toSentences(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\u00a0/g, ' ')
    // A blank line ends a sentence; a single line break is usually just wrapping.
    .replace(/\r/g, '')
    .replace(/\n[ \t]*\n/g, '. ')
    .replace(/\s+/g, ' ')
    .replace(/\b(sr|jr|mr|mrs|ms|dr|inc|ltd|co|corp|st)\./g, '$1')
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);
}

/** Returns the label of the wording that makes this a job offer, or null. */
function detectJobOffer({ subject, text } = {}) {
  const sentences = [...toSentences(subject), ...toSentences(text)];
  if (NOT_AN_OFFER_EMAIL.some((pattern) => sentences.some((sentence) => pattern.test(sentence)))) {
    return null;
  }
  for (const sentence of sentences) {
    for (const { label, pattern } of OFFER_PATTERNS) {
      const match = sentence.match(pattern);
      if (
        match &&
        !NOT_YET_OR_NOT_AT_ALL.test(sentence.slice(0, match.index)) &&
        !NOT_A_JOB_BEING_OFFERED.test(match[1] || '')
      ) {
        return label;
      }
    }
  }
  return null;
}

module.exports = { detectJobOffer };
