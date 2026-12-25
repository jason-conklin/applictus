require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const { google } = require('googleapis');

const { openDb, migrate } = require('./db');
const { ApplicationStatus } = require('../../shared/types');
const { createRateLimiter } = require('./rateLimiter');
const {
  getGoogleAuthConfig,
  getGoogleOAuthClient,
  getGoogleAuthUrl,
  getGoogleProfileFromCode,
  GOOGLE_SIGNIN_SCOPES
} = require('./googleAuth');
const {
  syncInboundForwardedMessages,
  syncGmailMessages,
  getSyncProgress
} = require('./ingest');
const { logInfo, logWarn, logError } = require('./logger');
const {
  getStoredTokens,
  upsertTokens,
  fetchConnectedEmail,
  isEncryptionReady
} = require('./email');
const {
  extractInboundRecipient,
  extractSenderEmail: extractInboundSenderEmail,
  extractMessageIdHeader,
  buildInboundMessageSha256,
  normalizeText: normalizeInboundText,
  stripHtml: stripInboundHtml,
  toIsoDate,
  normalizeInboundAddressStatus,
  getActiveInboundAddress,
  getInboundAddressByLocal,
  getOrCreateInboundAddress,
  rotateInboundAddress
} = require('./inbound');
const {
  extractThreadIdentity,
  inferInitialStatus,
  toIsoFromInternalDate,
  applyRoleCandidate,
  selectRoleCandidate,
  applyCompanyCandidate,
  selectCompanyCandidate,
  applyExternalReqId
} = require('./matching');
const { runStatusInferenceForApplication } = require('./statusInferenceRunner');
const { createUserAction } = require('./userActions');
const { applyStatusOverride } = require('./overrides');
const { mergeApplications } = require('./merge');
const resumeCuratorRouter = require('./routes/resumeCurator');
const { coalesceTimestamps } = require('./sqlHelpers');
const { pgMigrate, assertPgSchema } = require('./pgMigrate');
const { getRuntimeDatabaseUrl } = require('./dbConfig');
const { buildApplicationKey } = require('./normalizeJobFields');
const { buildHintFingerprintFromEmail, upsertUserHint } = require('./hints');
const { validateInboxUsername, normalizeInboxUsername } = require('./inboxUsername');
const { updateUserPlan } = require('./billing');
const {
  ensurePlanState,
  resolvePlanLimit,
  resolveInboundLimit,
  resolveForwardingFairUseStatus,
  resolveForwardingFairUseThresholds,
  applyInboundEmailReceiptUsage,
  applyInboundOutcomeUsage,
  currentMonthBucket
} = require('./planUsage');
const {
  BILLING_OPTIONS,
  BILLING_TYPES,
  normalizeBillingOption,
  getCheckoutPlanConfig,
  createCheckoutSession,
  fetchStripeSubscription,
  updateStripeSubscription,
  constructWebhookEvent,
  computeJobSearchPlanExpiration,
  isJobSearchPlanActive
} = require('./stripeBilling');
const {
  ANALYTICS_EVENT_NAMES,
  TRAFFIC_SOURCE_ORDER,
  extractTrafficSourceHostname,
  normalizeTrafficSourceLabel,
  recordAnalyticsEvent,
  recordFirstApplicationDetected
} = require('./analyticsEvents');

function isProd() {
  return process.env.NODE_ENV === 'production';
}

const PORT = process.env.PORT || 3000;
const WEB_BASE_URL = process.env.APP_WEB_BASE_URL || (isProd() ? 'https://applictus.com' : 'http://localhost:3000');
const API_BASE_URL = process.env.APP_API_BASE_URL || WEB_BASE_URL;
const COOKIE_DOMAIN = process.env.APP_COOKIE_DOMAIN || '';
const IS_VERCEL_PREVIEW = process.env.VERCEL_ENV === 'preview';
const ALLOWED_ORIGINS = new Set(
  [
    process.env.APP_WEB_BASE_URL,
    'https://www.applictus.com',
    'https://applictus.com',
    'http://localhost:3000',
    'http://localhost:5173'
  ].filter(Boolean)
);

// Lightweight in-memory cache to dampen short-burst analytics reads.
const ADMIN_CACHE_TTL_MS = Math.max(
  60_000,
  Math.min(300_000, Number(process.env.ADMIN_ANALYTICS_CACHE_TTL_MS || 300_000) || 300_000)
);
const ADMIN_TRAFFIC_OTHER_BREAKDOWN_LIMIT = 8;
const ANALYTICS_EVENT_PAYLOAD_MAX_BYTES = 4096;
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const BLOG_SLUGS = new Set([
  'best-free-job-application-trackers-2026',
  'job-application-tracker',
  'track-job-applications-from-email',
  'job-application-spreadsheet-alternative',
  'interview-tracker',
  'how-to-track-job-applications',
  'best-job-application-trackers',
  'how-to-use-gmail-filters-for-job-applications'
]);
const adminAnalyticsCache = {
  summary: { data: null, ts: 0 },
  trends: new Map(), // key: `${metric}:${range}` -> { data, ts }
  users: new Map() // key: `limit:${limit}` -> { data, ts }
};

function resetAdminCache() {
  adminAnalyticsCache.summary = { data: null, ts: 0 };
  adminAnalyticsCache.trends = new Map();
  adminAnalyticsCache.users = new Map();
}

function estimateJsonBytes(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch (_) {
    return 0;
  }
}

function setPrivateCacheHeaders(res) {
  res.set('Cache-Control', `private, max-age=${Math.floor(ADMIN_CACHE_TTL_MS / 1000)}`);
}

// Stack choice: Express + SQLite keeps the backend lightweight and easy to ship locally.
const app = express();
const db = openDb();
app.locals.db = db;

migrate(db);

if (process.env.NODE_ENV === 'production' || process.env.TRUST_PROXY === '1') {
  app.set('trust proxy', 1);
}

app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      if (req.path === '/api/billing/webhook') {
        req.rawBody = Buffer.from(buf || Buffer.alloc(0));
      }
    }
  })
);
app.use(cookieParser());
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Access-Control-Allow-Credentials', 'true');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, X-Applictus-Inbound-Secret');
    res.set('Access-Control-Allow-Methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
    res.set('Access-Control-Expose-Headers', 'Location');
    res.set('Vary', 'Origin');
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.debug('[cors] allowed origin', { origin, path: req.path });
    }
  } else if (process.env.JOBTRACK_LOG_LEVEL === 'debug' && origin) {
    // eslint-disable-next-line no-console
    console.debug('[cors] blocked origin', { origin, path: req.path });
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.googletagmanager.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https://www.google-analytics.com https://www.googleadservices.com https://googleads.g.doubleclick.net; connect-src 'self' https://www.googletagmanager.com https://www.google-analytics.com https://www.googleadservices.com https://googleads.g.doubleclick.net; frame-src 'self' https://www.youtube-nocookie.com; base-uri 'self'; object-src 'none'; frame-ancestors 'self'"
  );
  return next();
});
app.get('/sitemap.xml', (_req, res) => {
  res.type('application/xml');
  return res.sendFile(path.join(PUBLIC_DIR, 'sitemap.xml'));
});
app.get('/robots.txt', (_req, res) => {
  res.type('text/plain');
  return res.sendFile(path.join(PUBLIC_DIR, 'robots.txt'));
});
app.get(['/free-job-application-tracker', '/free-job-application-tracker/'], (_req, res) => {
  return res.redirect(301, '/blog/best-free-job-application-trackers-2026');
});
// The About page is gone; the homepage covers it. vercel.json holds the same redirects for production.
app.get(['/about', '/about.html', '/about/index.html'], (_req, res) => res.redirect(301, '/'));
app.get(/^\/blog(?:\/[^/]+)?\/$/, (req, res) => res.redirect(301, req.path.slice(0, -1)));
app.get('/blog', (_req, res) => {
  return res.sendFile(path.join(PUBLIC_DIR, 'blog', 'index.html'));
});
app.get('/blog/:slug', (req, res, next) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!BLOG_SLUGS.has(slug)) {
    return next();
  }
  return res.sendFile(path.join(PUBLIC_DIR, 'blog', slug, 'index.html'));
});
app.get(/^\/(privacy|terms|contact)\/$/, (req, res) => res.redirect(301, req.path.slice(0, -1)));
app.get(['/privacy', '/terms', '/contact'], (req, res) => {
  return res.sendFile(path.join(PUBLIC_DIR, req.path, 'index.html'));
});
app.get(['/testing', '/testing/'], (_req, res) => {
  return res.sendFile(path.join(PUBLIC_DIR, 'testing.html'));
});
app.get(['/testing-light', '/testing-light/'], (_req, res) => {
  return res.sendFile(path.join(PUBLIC_DIR, 'testing-light.html'));
});
if (!isProd()) {
  app.use('/public', express.static(PUBLIC_DIR));
  app.use(express.static(PUBLIC_DIR));
  app.use('/web', express.static(path.join(__dirname, '..', '..', 'web')));
}

const SESSION_COOKIE = 'jt_session';
const CSRF_COOKIE = 'jt_csrf';
const SESSION_TTL_DAYS = 30;
const SESSION_TTL_MS = SESSION_TTL_DAYS * 24 * 60 * 60 * 1000;
const PASSWORD_MIN_LENGTH = 12;
const CONTACT_NAME_MAX = 120;
const CONTACT_EMAIL_MAX = 254;
const CONTACT_MESSAGE_MAX = 4000;
const GOOGLE_STATE_COOKIE = 'jt_google_state';
const GOOGLE_INTERNAL_STATE_COOKIE = 'jt_google_internal_state';
const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;
const INBOUND_SYNC_ACTION_TYPE = 'INBOUND_SYNC';
const INBOUND_CONNECTED_WINDOW_DAYS = 30;
const INBOUND_MESSAGE_COUNT_WINDOW_DAYS = 7;
const INBOUND_INACTIVE_WARNING_WINDOW_DAYS = 7;
const INBOUND_SUBJECT_MAX = 80;
const INBOUND_SYNC_LOCK_TTL_MS = 2 * 60 * 1000;
const POSTMARK_OUTBOUND_API_URL = 'https://api.postmarkapp.com/email';
const VALID_STATUSES = new Set(Object.values(ApplicationStatus));
function normalizeApplicationStatusValue(value) {
  const normalized = String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '_');
  return VALID_STATUSES.has(normalized) ? normalized : null;
}
const CSRF_HEADER = 'x-csrf-token';
const INBOUND_SECRET_HEADER = 'x-applictus-inbound-secret';
const CSRF_TTL_MS = 2 * 60 * 60 * 1000;
const PLAN_ADMIN_SECRET = process.env.PLAN_ADMIN_SECRET || null;
const PLAN_NEAR_LIMIT_THRESHOLD = (() => {
  const raw = Number(process.env.PLAN_NEAR_LIMIT_THRESHOLD || 0.8);
  if (!Number.isFinite(raw)) {
    return 0.8;
  }
  return Math.min(0.95, Math.max(0.5, raw));
})();
const AUTH_DB_TIMEOUT_MS = 2_000;
const DB_HEALTH_TIMEOUT_MS = 2_000;
const preauthCsrfStore = new Map();
const CSRF_BYPASS_PATHS = new Set(['/api/inbound/postmark', '/api/billing/webhook']);
const DB_UNAVAILABLE_CODES = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  '57P01',
  '57P03',
  '53300'
]);
const inboundSyncLocks = new Map();
const INTERNAL_GMAIL_DEFAULT_USERS = Object.freeze([
  'jasonconklin.dev@gmail.com',
  'shaneconklin14@gmail.com',
  'mconklin246@gmail.com',
  'wesleywright.lew@gmail.com'
]);
const INTERNAL_GMAIL_SCOPES = Object.freeze([
  'openid',
  'email',
  'profile',
  'https://www.googleapis.com/auth/gmail.readonly'
]);

function nowIso() {
  return new Date().toISOString();
}

function sanitizeDbMessage(message) {
  return String(message || '')
    .replace(/postgres(?:ql)?:\/\/[^@\s]+@/gi, 'postgres://[REDACTED]@')
    .slice(0, 240);
}

function walkErrors(err, out = []) {
  if (!err || out.length >= 12) {
    return out;
  }
  out.push({
    code: err.code ? String(err.code).toUpperCase() : null,
    name: err.name ? String(err.name) : null,
    message: err.message ? String(err.message) : null
  });
  if (Array.isArray(err.errors)) {
    err.errors.forEach((child) => walkErrors(child, out));
  }
  if (err.cause && err.cause !== err) {
    walkErrors(err.cause, out);
  }
  return out;
}

function isDbUnavailableError(err) {
  const entries = walkErrors(err);
  if (!entries.length) {
    return false;
  }
  return entries.some((entry) => {
    if (entry.code && DB_UNAVAILABLE_CODES.has(entry.code)) {
      return true;
    }
    const text = `${entry.name || ''} ${entry.message || ''}`;
    return /(etimedout|timed out|aggregateerror|connection.*(terminated|closed|timeout)|getaddrinfo enotfound|econnrefused)/i.test(
      text
    );
  });
}

function buildDbUnavailableMeta(err, context) {
  const entries = walkErrors(err);
  const first = entries[0] || {};
  return {
    context,
    code: first.code || null,
    name: first.name || null,
    detail: sanitizeDbMessage(first.message || '')
  };
}

function respondDbUnavailable(res, err, context) {
  logError('db.unavailable', buildDbUnavailableMeta(err, context));
  return res.status(503).json({ error: 'DB_UNAVAILABLE' });
}

async function withTimeout(promise, timeoutMs, timeoutCode = 'ETIMEDOUT') {
  let timeout = null;
  const timer = new Promise((_, reject) => {
    timeout = setTimeout(() => {
      const err = new Error(timeoutCode);
      err.code = timeoutCode;
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timer]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

async function dbTimed(fn, timeoutMs = AUTH_DB_TIMEOUT_MS, timeoutCode = 'ETIMEDOUT') {
  return withTimeout(Promise.resolve().then(fn), timeoutMs, timeoutCode);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function getAdminEmailSet() {
  return new Set(
    String(process.env.ADMIN_EMAILS || '')
      .split(',')
      .map((value) => normalizeEmail(value))
      .filter(Boolean)
  );
}

function isAdminUser(user) {
  const email = normalizeEmail(user?.email || '');
  if (!email) {
    return false;
  }
  return getAdminEmailSet().has(email);
}

function parseJsonSafe(value) {
  if (!value) {
    return null;
  }
  if (typeof value === 'object') {
    return value;
  }
  try {
    return JSON.parse(String(value));
  } catch (_) {
    return null;
  }
}

function isGmailForwardingConfirmationEnvelope({ subject, textBody, htmlBody }) {
  const subjectText = String(subject || '').toLowerCase();
  const text = String(textBody || '').toLowerCase();
  const html = String(htmlBody || '').toLowerCase();
  return (
    subjectText.includes('gmail forwarding confirmation') ||
    text.includes('gmail forwarding confirmation') ||
    text.includes('gmail forwarding confirmation code') ||
    html.includes('gmail forwarding confirmation')
  );
}

function extractUrlsFromText(value) {
  const text = String(value || '');
  if (!text) {
    return [];
  }
  const matches = text.match(/https?:\/\/[^\s<>"')]+/gi) || [];
  return Array.from(
    new Set(
      matches
        .map((url) => String(url || '').replace(/[),.;]+$/, '').trim())
        .filter(Boolean)
    )
  );
}

function extractForwardingConfirmationCode(value) {
  const text = String(value || '');
  if (!text) {
    return null;
  }
  const patterns = [
    /\bgmail forwarding confirmation code[:\s]+([a-z0-9-]{4,})\b/i,
    /\bconfirmation code[:\s]+([a-z0-9-]{4,})\b/i,
    /\bverification code[:\s]+([a-z0-9-]{4,})\b/i
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) {
      return String(match[1]).trim();
    }
  }
  return null;
}

function extractGmailForwardingVerificationInfo({ subject, bodyText, bodyHtml, rawPayload }) {
  const payload = parseJsonSafe(rawPayload) || {};
  const payloadText = String(payload.TextBody || '');
  const payloadHtml = String(payload.HtmlBody || '');
  const combinedText = [bodyText, payloadText, stripInboundHtml(bodyHtml), stripInboundHtml(payloadHtml)]
    .filter(Boolean)
    .join('\n');
  const combinedHtml = [bodyHtml, payloadHtml].filter(Boolean).join('\n');

  const detected = isGmailForwardingConfirmationEnvelope({
    subject,
    textBody: combinedText,
    htmlBody: combinedHtml
  });

  if (!detected) {
    return { detected: false, confirmation_url: null, confirmation_code: null };
  }

  const candidateUrls = Array.from(
    new Set([...extractUrlsFromText(combinedHtml), ...extractUrlsFromText(combinedText)])
  );
  const preferredUrl =
    candidateUrls.find((url) => /mail-settings\.google\.com|mail\.google\.com|accounts\.google\.com/i.test(url)) ||
    candidateUrls.find((url) => /verify|forward|confirm|fwd/i.test(url)) ||
    candidateUrls[0] ||
    null;
  const confirmationCode = extractForwardingConfirmationCode(combinedText) || null;

  return {
    detected: true,
    confirmation_url: preferredUrl,
    confirmation_code: confirmationCode
  };
}

function inferForwardingReadiness({
  hasAddress,
  setupState,
  lastReceivedAt,
  forwardingActiveAt,
  hasNonVerificationInbound,
  hasGmailVerification
}) {
  if (!hasAddress) {
    return 'not_started';
  }
  if (forwardingActiveAt || hasNonVerificationInbound) {
    return 'forwarding_active';
  }
  if (hasGmailVerification) {
    return 'gmail_verification_pending';
  }
  if (lastReceivedAt) {
    return 'address_reachable';
  }
  if (String(setupState || '') === 'awaiting_first_email') {
    return 'awaiting_first_email';
  }
  if (String(setupState || '') === 'awaiting_confirmation') {
    return 'awaiting_confirmation';
  }
  return 'not_started';
}

function getPostmarkOutboundConfig() {
  const token = String(process.env.POSTMARK_SERVER_TOKEN || process.env.POSTMARK_OUTBOUND_TOKEN || '').trim();
  const from = String(process.env.POSTMARK_FROM_EMAIL || process.env.OUTBOUND_FROM_EMAIL || '').trim();
  const messageStream = String(process.env.POSTMARK_OUTBOUND_MESSAGE_STREAM || '').trim();
  const apiUrl = String(process.env.POSTMARK_API_URL || POSTMARK_OUTBOUND_API_URL).trim() || POSTMARK_OUTBOUND_API_URL;
  const missing = [];
  if (!token) missing.push('POSTMARK_SERVER_TOKEN');
  if (!from) missing.push('POSTMARK_FROM_EMAIL');
  if (!messageStream) missing.push('POSTMARK_OUTBOUND_MESSAGE_STREAM');
  return {
    configured: missing.length === 0,
    token,
    from,
    messageStream,
    apiUrl,
    missing
  };
}

async function sendPostmarkOutboundEmail({ to, subject, textBody, htmlBody, tag, metadata = {}, replyTo = null }) {
  const config = getPostmarkOutboundConfig();
  if (!config.configured) {
    const err = new Error('Outbound email is not configured');
    err.code = 'OUTBOUND_EMAIL_NOT_CONFIGURED';
    err.missing = config.missing;
    throw err;
  }

  const payload = {
    From: config.from,
    To: String(to || '').trim(),
    Subject: String(subject || '').trim(),
    TextBody: String(textBody || ''),
    HtmlBody: String(htmlBody || ''),
    Tag: tag || undefined,
    Metadata: metadata || {}
  };
  if (replyTo && isLikelyEmail(replyTo)) {
    payload.ReplyTo = String(replyTo).trim();
  }
  if (config.messageStream) {
    payload.MessageStream = config.messageStream;
  }

  let response;
  let rawBody = '';
  try {
    response = await fetch(config.apiUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': config.token
      },
      body: JSON.stringify(payload)
    });
    rawBody = await response.text().catch(() => '');
  } catch (fetchErr) {
    const err = new Error('Unable to send outbound email');
    err.code = 'OUTBOUND_EMAIL_SEND_FAILED';
    err.detail = fetchErr?.message ? String(fetchErr.message).slice(0, 220) : String(fetchErr);
    throw err;
  }

  let body = {};
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch (_) {
    body = {};
  }

  if (!response.ok) {
    const err = new Error(body.Message || body.message || 'Unable to send outbound email');
    err.code = 'OUTBOUND_EMAIL_SEND_FAILED';
    err.status = response.status;
    err.detail = rawBody ? rawBody.slice(0, 500) : null;
    throw err;
  }

  return body;
}

async function sendContactNotificationEmail({ id, createdAt, userId, name, email, subject = null, message }) {
  const destination = normalizeEmail(
    process.env.CONTACT_NOTIFICATION_EMAIL || process.env.SUPPORT_NOTIFICATION_EMAIL || 'jasonconklin.dev@gmail.com'
  );
  if (!destination || !isLikelyEmail(destination)) {
    const err = new Error('Contact notification recipient is not configured');
    err.code = 'CONTACT_NOTIFICATION_RECIPIENT_INVALID';
    throw err;
  }

  const normalizedSubject = normalizeContactField(subject) || 'New Applictus contact message';
  const displaySubject = normalizedSubject.slice(0, 140);
  const submittedAt = createdAt || nowIso();
  const safeUserId = userId || 'Not signed in';
  const textBody = [
    'New Applictus contact form submission',
    '',
    `Message ID: ${id}`,
    `Submitted: ${submittedAt}`,
    `User ID: ${safeUserId}`,
    `Name: ${name}`,
    `Email: ${email}`,
    `Subject: ${displaySubject}`,
    '',
    'Message:',
    message
  ].join('\n');
  const htmlBody = [
    '<h2>New Applictus contact form submission</h2>',
    '<dl>',
    `<dt>Message ID</dt><dd>${escapeHtmlText(id)}</dd>`,
    `<dt>Submitted</dt><dd>${escapeHtmlText(submittedAt)}</dd>`,
    `<dt>User ID</dt><dd>${escapeHtmlText(safeUserId)}</dd>`,
    `<dt>Name</dt><dd>${escapeHtmlText(name)}</dd>`,
    `<dt>Email</dt><dd>${escapeHtmlText(email)}</dd>`,
    `<dt>Subject</dt><dd>${escapeHtmlText(displaySubject)}</dd>`,
    '</dl>',
    '<h3>Message</h3>',
    `<p>${escapeHtmlText(message).replace(/\n/g, '<br>')}</p>`
  ].join('');

  return sendPostmarkOutboundEmail({
    to: destination,
    subject: `Applictus contact: ${displaySubject}`,
    textBody,
    htmlBody,
    tag: 'contact-form',
    replyTo: email,
    metadata: {
      purpose: 'contact_form',
      contact_message_id: id,
      user_id: userId || '',
      submitter_email: normalizeEmail(email) || ''
    }
  });
}

function generateInboundSetupToken() {
  return crypto.randomBytes(18).toString('hex');
}

function hashInboundSetupToken(token) {
  const normalized = String(token || '').trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  return crypto.createHash('sha256').update(`inbound-setup-test:${normalized}`).digest('hex');
}

function extractInboundSetupTokens({ subject, bodyText, bodyHtml } = {}) {
  const combined = [subject, bodyText, stripInboundHtml(bodyHtml)]
    .filter(Boolean)
    .join('\n');
  const tokens = [];
  const patterns = [
    /applictus setup test token[:\s]+([a-f0-9]{24,96})/gi,
    /\bsetup test token[:\s]+([a-f0-9]{24,96})/gi
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(combined))) {
      if (match[1]) {
        tokens.push(String(match[1]).trim().toLowerCase());
      }
    }
  }
  return Array.from(new Set(tokens));
}

function hasMatchingInboundSetupToken(address, tokens = []) {
  const expectedHash = String(address?.setup_test_token_hash || '').trim().toLowerCase();
  if (!expectedHash || !tokens.length) {
    return false;
  }
  return tokens.some((token) => {
    const actualHash = hashInboundSetupToken(token);
    return actualHash ? safeCompareSecret(actualHash, expectedHash) : false;
  });
}

async function sendInboundSetupTestEmail({ toEmail, userEmail, token }) {
  const config = getPostmarkOutboundConfig();
  if (!config.configured) {
    const err = new Error('Automatic setup test email is not configured');
    err.code = 'OUTBOUND_EMAIL_NOT_CONFIGURED';
    err.missing = config.missing;
    throw err;
  }

  const payload = {
    From: config.from,
    To: toEmail,
    Subject: 'Application submitted — Applictus setup test',
    TextBody: [
      'This is an Applictus setup test email.',
      `Applictus setup test token: ${token}`,
      '',
      'If Gmail forwarding is active, this message should be forwarded to your Applictus inbox.',
      'You can return to Applictus and wait for verification to finish.'
    ].join('\n'),
    HtmlBody:
      `<p>This is an Applictus setup test email.</p><p>Applictus setup test token: <code>${token}</code></p><p>If Gmail forwarding is active, this message should be forwarded to your Applictus inbox.</p><p>You can return to Applictus and wait for verification to finish.</p>`,
    Tag: 'setup-test',
    Metadata: {
      purpose: 'inbound_setup_test',
      user_email: normalizeEmail(userEmail) || ''
    }
  };
  if (config.messageStream) {
    payload.MessageStream = config.messageStream;
  }

  let response;
  let rawBody = '';
  try {
    response = await fetch(config.apiUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Postmark-Server-Token': config.token
      },
      body: JSON.stringify(payload)
    });
    rawBody = await response.text().catch(() => '');
  } catch (fetchErr) {
    const err = new Error('Unable to send setup test email');
    err.code = 'OUTBOUND_EMAIL_SEND_FAILED';
    err.detail = fetchErr?.message ? String(fetchErr.message).slice(0, 220) : String(fetchErr);
    throw err;
  }

  let body = {};
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch (_) {
    body = {};
  }

  if (!response.ok) {
    const err = new Error(body.Message || body.message || 'Unable to send setup test email');
    err.code = 'OUTBOUND_EMAIL_SEND_FAILED';
    err.status = response.status;
    err.detail = rawBody ? rawBody.slice(0, 500) : null;
    throw err;
  }

  return body;
}

function extractDomainFromAddress(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) {
    return null;
  }
  const angleMatch = text.match(/<([^>]+)>/);
  const candidate = angleMatch && angleMatch[1] ? angleMatch[1] : text;
  const emailMatch = candidate.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  const email = emailMatch ? emailMatch[0] : candidate;
  const atIdx = email.lastIndexOf('@');
  if (atIdx === -1) {
    return null;
  }
  return email.slice(atIdx + 1);
}

function normalizeHintStatus(value) {
  return normalizeApplicationStatusValue(value);
}

function extractProviderIdFromInboundDebug(debugJson) {
  if (!debugJson || typeof debugJson !== 'object') {
    return null;
  }
  if (debugJson.provider_id) {
    return String(debugJson.provider_id).toLowerCase();
  }
  if (debugJson.provider_hint) {
    const hint = String(debugJson.provider_hint).toLowerCase();
    if (hint === 'linkedin') return 'linkedin_jobs';
    if (hint === 'workable') return 'workable_candidates';
    if (hint === 'indeed') return 'indeed_apply';
    if (hint === 'workday') return 'workday';
  }
  return null;
}

async function resolveHintSourceContext({ userId, applicationId, lastInboundMessageId, lastEventId }) {
  const inboundColumns = `
    id,
    from_email,
    subject,
    body_text,
    body_html,
    derived_debug_json
  `;

  let inboundRow = null;
  const inboundId = String(lastInboundMessageId || '').trim();
  if (inboundId) {
    inboundRow = await db.prepare(
      `SELECT ${inboundColumns}
       FROM inbound_messages
       WHERE id = ? AND user_id = ?
       LIMIT 1`
    ).get(inboundId, userId);
  }

  const eventId = String(lastEventId || '').trim();
  if (!inboundRow && eventId) {
    inboundRow = await db.prepare(
      `SELECT ${inboundColumns}
       FROM inbound_messages
       WHERE user_id = ?
         AND derived_event_id = ?
       ORDER BY received_at DESC, created_at DESC
       LIMIT 1`
    ).get(userId, eventId);
  }

  if (!inboundRow && applicationId) {
    inboundRow = await db.prepare(
      `SELECT ${inboundColumns}
       FROM inbound_messages
       WHERE user_id = ?
         AND derived_application_id = ?
       ORDER BY received_at DESC, created_at DESC
       LIMIT 1`
    ).get(userId, applicationId);
  }

  if (inboundRow) {
    const debugJson = parseJsonSafe(inboundRow.derived_debug_json);
    const providerId = extractProviderIdFromInboundDebug(debugJson) || 'generic';
    const textBody =
      normalizeInboundText(inboundRow.body_text || '') ||
      normalizeInboundText(stripHtml(inboundRow.body_html || '')) ||
      '';
    return {
      sourceType: 'inbound_message',
      sourceId: inboundRow.id,
      providerId,
      fromDomain: extractDomainFromAddress(inboundRow.from_email),
      subject: String(inboundRow.subject || '').trim(),
      text: textBody
    };
  }

  let eventRow = null;
  if (eventId) {
    eventRow = await db.prepare(
      `SELECT id, provider, sender, subject, snippet
       FROM email_events
       WHERE id = ?
         AND user_id = ?
         AND application_id = ?
       LIMIT 1`
    ).get(eventId, userId, applicationId);
  }

  if (!eventRow && applicationId) {
    eventRow = await db.prepare(
      `SELECT id, provider, sender, subject, snippet
       FROM email_events
       WHERE user_id = ?
         AND application_id = ?
       ORDER BY internal_date DESC, created_at DESC
       LIMIT 1`
    ).get(userId, applicationId);
  }

  if (!eventRow) {
    return null;
  }

  const senderDomain = extractDomainFromAddress(eventRow.sender || '');
  let providerId = 'generic';
  if (eventRow.provider === 'inbound_forward') {
    if (senderDomain && senderDomain.includes('linkedin.com')) providerId = 'linkedin_jobs';
    else if (senderDomain && senderDomain.includes('workablemail.com')) providerId = 'workable_candidates';
    else if (senderDomain && senderDomain.includes('indeed.com')) providerId = 'indeed_apply';
    else if (senderDomain && senderDomain.includes('myworkday.com')) providerId = 'workday';
  }

  return {
    sourceType: 'email_event',
    sourceId: eventRow.id,
    providerId,
    fromDomain: senderDomain,
    subject: String(eventRow.subject || '').trim(),
    text: normalizeInboundText(eventRow.snippet || '')
  };
}

function acquireInboundSyncLock(userId, ttlMs = INBOUND_SYNC_LOCK_TTL_MS) {
  if (!userId) {
    return null;
  }
  const now = Date.now();
  const existing = inboundSyncLocks.get(userId);
  if (existing && existing.expiresAt > now) {
    return null;
  }
  const token = crypto.randomUUID();
  inboundSyncLocks.set(userId, {
    token,
    expiresAt: now + Math.max(5_000, ttlMs)
  });
  return token;
}

function releaseInboundSyncLock(userId, token) {
  const existing = inboundSyncLocks.get(userId);
  if (!existing) {
    return;
  }
  if (!token || existing.token !== token) {
    return;
  }
  inboundSyncLocks.delete(userId);
}

function safeCompareSecret(actual, expected) {
  const left = Buffer.from(String(actual || ''), 'utf8');
  const right = Buffer.from(String(expected || ''), 'utf8');
  if (!left.length || !right.length || left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function isUniqueConstraintError(err) {
  const code = String(err?.code || '').toUpperCase();
  if (code === '23505' || code.startsWith('SQLITE_CONSTRAINT')) {
    return true;
  }
  return /duplicate|unique/i.test(String(err?.message || ''));
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  const raw =
    (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) ||
    req.ip ||
    req.socket?.remoteAddress ||
    '';
  if (!raw) {
    return null;
  }
  if (raw === '::1') {
    return '127.0.0.1';
  }
  if (raw.startsWith('::ffff:')) {
    return raw.slice(7);
  }
  return raw;
}

function stripHtml(text) {
  return String(text || '').replace(/<[^>]*>/g, '');
}

function normalizeContactField(text) {
  return stripHtml(text).replace(/\s+/g, ' ').trim();
}

function normalizeContactMessage(text) {
  return stripHtml(text).replace(/\r\n/g, '\n').trim();
}

function isLikelyEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function maskEmailForLog(email) {
  const normalized = normalizeEmail(email);
  if (!normalized || !normalized.includes('@')) {
    return null;
  }
  const [local, domain] = normalized.split('@');
  const safeLocal =
    local.length <= 2 ? `${local.slice(0, 1)}***` : `${local.slice(0, 2)}***${local.slice(-1)}`;
  return `${safeLocal}@${domain}`;
}

function escapeHtmlText(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function getUserByEmail(email) {
  return dbTimed(async () => {
    const res = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    return res && typeof res.then === 'function' ? await res : res;
  });
}

async function getUserByInboxUsername(username) {
  const normalized = normalizeInboxUsername(username);
  if (!normalized) {
    return null;
  }
  return dbTimed(async () => {
    const res = db
      .prepare('SELECT * FROM users WHERE lower(inbox_username) = ? LIMIT 1')
      .get(normalized);
    return res && typeof res.then === 'function' ? await res : res;
  });
}

function buildInboxAddressEmailFromUsername(username, inboundDomain = process.env.INBOUND_DOMAIN) {
  const normalizedUsername = normalizeInboxUsername(username);
  const normalizedDomain = String(inboundDomain || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '');
  if (!normalizedUsername || !normalizedDomain) {
    return null;
  }
  return `${normalizedUsername}@${normalizedDomain}`;
}

function buildInboxUsernameSuggestionCandidates(base) {
  const normalizedBase = normalizeInboxUsername(base) || 'applicant';
  const out = [];
  for (let i = 1; i <= 12 && out.length < 5; i += 1) {
    const suffix = String(i);
    const raw =
      normalizedBase.length + suffix.length + 1 <= 30
        ? `${normalizedBase}-${suffix}`
        : `${normalizedBase.slice(0, Math.max(3, 30 - suffix.length))}${suffix}`;
    const validation = validateInboxUsername(raw, { allowEmpty: false });
    if (!validation.ok) {
      continue;
    }
    if (out.includes(validation.value)) {
      continue;
    }
    out.push(validation.value);
  }
  return out;
}

async function getInboundAddressRowByEmail(addressEmail) {
  const normalized = normalizeEmail(addressEmail);
  if (!normalized) {
    return null;
  }
  return dbTimed(async () => {
    const res = db
      .prepare(
        `SELECT id, user_id, address_email
         FROM inbound_addresses
         WHERE lower(address_email) = ?
         LIMIT 1`
      )
      .get(normalized);
    return res && typeof res.then === 'function' ? await res : res;
  });
}

async function checkInboxUsernameAvailability(username, { excludeUserId = null } = {}) {
  const validation = validateInboxUsername(username, { allowEmpty: false });
  if (!validation.ok) {
    return {
      available: false,
      valid: false,
      error: validation.code || 'INBOX_USERNAME_INVALID',
      inbox_username: validation.value || null,
      address_email: null,
      suggestions: []
    };
  }

  const normalizedUsername = validation.value;
  const addressEmail = buildInboxAddressEmailFromUsername(normalizedUsername);
  const userConflict = await getUserByInboxUsername(normalizedUsername);
  const inboundAddressConflict = addressEmail ? await getInboundAddressRowByEmail(addressEmail) : null;
  const normalizedExclude = excludeUserId ? String(excludeUserId) : null;
  const hasUserConflict = Boolean(userConflict && (!normalizedExclude || userConflict.id !== normalizedExclude));
  const hasAddressConflict = Boolean(
    inboundAddressConflict && (!normalizedExclude || inboundAddressConflict.user_id !== normalizedExclude)
  );
  if (!hasUserConflict && !hasAddressConflict) {
    return {
      available: true,
      valid: true,
      error: null,
      inbox_username: normalizedUsername,
      address_email: addressEmail,
      suggestions: []
    };
  }

  const suggestions = [];
  for (const candidate of buildInboxUsernameSuggestionCandidates(normalizedUsername)) {
    const candidateAddress = buildInboxAddressEmailFromUsername(candidate);
    const [candidateUser, candidateAddressRow] = await Promise.all([
      getUserByInboxUsername(candidate),
      candidateAddress ? getInboundAddressRowByEmail(candidateAddress) : Promise.resolve(null)
    ]);
    const userTaken = Boolean(candidateUser && (!normalizedExclude || candidateUser.id !== normalizedExclude));
    const addrTaken = Boolean(
      candidateAddressRow && (!normalizedExclude || candidateAddressRow.user_id !== normalizedExclude)
    );
    if (!userTaken && !addrTaken) {
      suggestions.push(candidate);
    }
    if (suggestions.length >= 3) {
      break;
    }
  }

  return {
    available: false,
    valid: true,
    error: 'INBOX_USERNAME_TAKEN',
    inbox_username: normalizedUsername,
    address_email: addressEmail,
    suggestions
  };
}

async function getUserById(id) {
  return dbTimed(async () => {
    const res = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    return res && typeof res.then === 'function' ? await res : res;
  });
}

async function createUser({ email, name, passwordHash, authProvider, inboxUsername = null }) {
  const id = crypto.randomUUID();
  const createdAt = nowIso();
  const bucket = currentMonthBucket();
  const provider = authProvider || 'password';
  const normalizedInboxUsername = normalizeInboxUsername(inboxUsername);
  const freeTrackedLimit = resolvePlanLimit('free', null, BILLING_OPTIONS.FREE);
  const freeInboundLimit = resolveInboundLimit('free', null, BILLING_OPTIONS.FREE);
  await dbTimed(async () => {
    const runRes = db.prepare(
      `INSERT INTO users (
         id, email, name, password_hash, auth_provider, inbox_username,
         plan_tier, plan_status, billing_plan, billing_type,
         monthly_tracked_email_limit, monthly_inbound_email_limit,
         tracked_email_month_bucket, inbound_email_month_bucket,
         created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      email,
      name || null,
      passwordHash || null,
      provider,
      normalizedInboxUsername,
      'free',
      'active',
      BILLING_OPTIONS.FREE,
      BILLING_TYPES.NONE,
      freeTrackedLimit,
      freeInboundLimit,
      bucket,
      bucket,
      createdAt,
      createdAt
    );
    if (runRes && typeof runRes.then === 'function') {
      await runRes;
    }
  });
  return getUserById(id);
}

function getInternalGmailUsersAllowlist() {
  const configured = String(process.env.INTERNAL_GMAIL_USERS || '')
    .split(',')
    .map((value) => normalizeEmail(value))
    .filter(Boolean);
  const merged = new Set([...INTERNAL_GMAIL_DEFAULT_USERS.map((value) => normalizeEmail(value)), ...configured]);
  return merged;
}

function resolveInboxModeForUser(user) {
  if (!user) {
    return 'forwarding';
  }
  const explicitMode = String(user.inbox_mode || '')
    .trim()
    .toLowerCase();
  if (explicitMode === 'gmail' || explicitMode === 'forwarding') {
    return explicitMode;
  }
  const email = normalizeEmail(user.email);
  if (!email) {
    return 'forwarding';
  }
  return getInternalGmailUsersAllowlist().has(email) ? 'gmail' : 'forwarding';
}

function isInternalGmailUser(userOrEmail) {
  if (!userOrEmail) {
    return false;
  }
  const email =
    typeof userOrEmail === 'string' ? normalizeEmail(userOrEmail) : normalizeEmail(userOrEmail.email);
  if (!email) {
    return false;
  }
  return getInternalGmailUsersAllowlist().has(email);
}

function isInternalAdminUser(userOrEmail) {
  return isInternalGmailUser(userOrEmail);
}

async function runPrepared(dbInstance, sql, params = [], mode = 'get') {
  const stmt = dbInstance.prepare(sql);
  if (dbInstance.isAsync) {
    return stmt[mode](...params);
  }
  return stmt[mode](...params);
}

async function readCount(dbInstance, sql, params = []) {
  const row = await runPrepared(dbInstance, sql, params, 'get');
  return Number(row?.count || 0);
}

async function pgHasColumns(dbInstance, table, columns = []) {
  if (!dbInstance.isAsync) return true;
  const rows = await runPrepared(
    dbInstance,
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    [table],
    'all'
  );
  const present = new Set((rows || []).map((r) => String(r.column_name)));
  return columns.every((c) => present.has(c));
}

async function getAdminSchemaCapabilities(dbInstance) {
  if (!dbInstance.isAsync) {
    return {
      hasPlanTier: true,
      hasPlanUsage: true,
      hasInboundUsage: true,
      hasInboundWebhookEvents: true,
      hasInboundAddresses: true,
      hasInboundForwardingCompletionFields: true,
      hasInboundMessages: true,
      hasAnalyticsEvents: true,
      hasBillingFields: true
    };
  }
  const hasPlanTier = await pgHasColumns(dbInstance, 'users', ['plan_tier']);
  const hasPlanUsage = await pgHasColumns(dbInstance, 'users', ['tracked_email_count_current_month', 'tracked_email_month_bucket']);
  const hasInboundUsage = await pgHasColumns(dbInstance, 'users', [
    'inbound_email_count_current_month',
    'inbound_email_month_bucket',
    'inbound_email_relevant_count_current_month',
    'inbound_email_dropped_irrelevant_count_current_month',
    'inbound_email_dropped_over_cap_count_current_month'
  ]);
  const hasInboundWebhookEvents = await pgHasTable(dbInstance, 'inbound_webhook_events');
  const hasInboundAddresses = await pgHasTable(dbInstance, 'inbound_addresses');
  const hasInboundForwardingCompletionFields =
    hasInboundAddresses &&
    (await pgHasColumns(dbInstance, 'inbound_addresses', [
      'forwarding_active_at',
      'setup_test_received_at',
      'last_received_at'
    ]));
  const hasInboundMessages = await pgHasTable(dbInstance, 'inbound_messages');
  const hasAnalyticsEvents = await pgHasTable(dbInstance, 'analytics_events');
  const hasBillingFields = await pgHasColumns(dbInstance, 'users', ['billing_plan', 'billing_last_event_at']);
  return {
    hasPlanTier,
    hasPlanUsage,
    hasInboundUsage,
    hasInboundWebhookEvents,
    hasInboundAddresses,
    hasInboundForwardingCompletionFields,
    hasInboundMessages,
    hasAnalyticsEvents,
    hasBillingFields
  };
}

async function pgHasTable(dbInstance, table) {
  if (!dbInstance.isAsync) return true;
  const row = await runPrepared(
    dbInstance,
    `SELECT to_regclass($1) AS exists`,
    [table],
    'get'
  );
  return Boolean(row && row.exists);
}

function authDebug(meta = {}) {
  if (process.env.JOBTRACK_LOG_LEVEL !== 'debug') return;
  // eslint-disable-next-line no-console
  console.debug('[auth] session check', meta);
}

function getDateFilters(isPg) {
  const pgCreatedAt = "COALESCE(created_at, (now() at time zone 'utc'))";
  return {
    today: isPg
      ? `${pgCreatedAt}::date = (now() at time zone 'utc')::date`
      : "date(created_at) = date('now')",
    week: isPg ? `${pgCreatedAt} >= (now() at time zone 'utc') - interval '6 days'` : "date(created_at) >= date('now','-6 days')",
    monthBucket: isPg ? `to_char(${pgCreatedAt},'YYYY-MM') = $1` : "strftime('%Y-%m', created_at) = ?",
    monthCutoff: isPg
      ? `${pgCreatedAt} >= (date_trunc('month', (now() at time zone 'utc')) - interval '11 months')`
      : "strftime('%Y-%m', created_at) >= strftime('%Y-%m', date('now','-11 months'))",
    daysCutoff: (days) =>
      isPg
        ? `${pgCreatedAt} >= (now() at time zone 'utc') - interval '${Math.max(0, days - 1)} days'`
        : `date(created_at) >= date('now','-${Math.max(0, days - 1)} days')`
  };
}

function resolveInternalGoogleRedirectUri(req = null) {
  if (req) {
    try {
      return new URL('/api/auth/google/internal/callback', getRequestBaseUrl(req)).toString();
    } catch (_) {
      // Fall through to environment/default fallback below.
    }
  }
  const explicitRedirect = String(process.env.GOOGLE_REDIRECT_URI_INTERNAL || '').trim();
  if (explicitRedirect) {
    return explicitRedirect;
  }
  return `${process.env.APP_API_BASE_URL || 'http://localhost:3000'}/api/auth/google/internal/callback`;
}

function getInternalGoogleAuthConfig(options = {}) {
  const clientId = process.env.GOOGLE_CLIENT_ID_INTERNAL;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET_INTERNAL;
  if (!clientId || !clientSecret) {
    return null;
  }
  const requestedRedirectUri = String(options.redirectUri || '').trim();
  const redirectUri = requestedRedirectUri || resolveInternalGoogleRedirectUri(options.req || null);
  return { clientId, clientSecret, redirectUri };
}

function getInternalGoogleOAuthClient(options = {}) {
  const config = getInternalGoogleAuthConfig(options);
  if (!config) {
    return null;
  }
  return new google.auth.OAuth2(config.clientId, config.clientSecret, config.redirectUri);
}

function getInternalGoogleAuthUrl(oAuthClient, state, options = {}) {
  const prompt = options.prompt || 'select_account consent';
  const accessType = options.accessType || 'offline';
  const loginHint = options.loginHint ? String(options.loginHint).trim() : '';
  const redirectUri = options.redirectUri ? String(options.redirectUri).trim() : '';
  return oAuthClient.generateAuthUrl({
    access_type: accessType,
    include_granted_scopes: false,
    scope: [...INTERNAL_GMAIL_SCOPES],
    state,
    prompt,
    ...(loginHint ? { login_hint: loginHint } : {}),
    ...(redirectUri ? { redirect_uri: redirectUri } : {})
  });
}

function sleepMs(ms) {
  const delay = Number(ms);
  if (!Number.isFinite(delay) || delay <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, delay));
}

function decodeJwtPayload(token) {
  const value = String(token || '').trim();
  if (!value) {
    return null;
  }
  const parts = value.split('.');
  if (parts.length < 2 || !parts[1]) {
    return null;
  }
  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = `${normalized}${'='.repeat((4 - (normalized.length % 4)) % 4)}`;
    const decoded = Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(decoded);
    return payload && typeof payload === 'object' ? payload : null;
  } catch (_) {
    return null;
  }
}

function extractEmailFromGoogleIdToken(idToken) {
  const payload = decodeJwtPayload(idToken);
  return normalizeEmail(payload?.email || '');
}

function sanitizeGrantedGoogleScopes(scopeValue) {
  return String(scopeValue || '')
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean)
    .map((scope) =>
      scope === 'https://www.googleapis.com/auth/gmail.readonly' || scope === 'openid' || scope === 'email' || scope === 'profile'
        ? scope
        : '[other]'
    );
}

function hasRequiredInternalGmailScope(scopeValue) {
  return String(scopeValue || '')
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter(Boolean)
    .includes('https://www.googleapis.com/auth/gmail.readonly');
}

async function fetchConnectedEmailWithRetry(authClient, { attempts = 2, retryDelayMs = 150 } = {}) {
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const email = normalizeEmail(await fetchConnectedEmail(authClient));
      if (email) {
        return email;
      }
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      await sleepMs(retryDelayMs);
    }
  }
  if (lastErr) {
    throw lastErr;
  }
  return null;
}

async function waitForStoredGmailTokens(userId, { attempts = 3, retryDelayMs = 80 } = {}) {
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  let latest = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    latest = await getStoredTokens(db, userId);
    if (latest?.refresh_token || latest?.access_token) {
      return latest;
    }
    if (attempt < maxAttempts) {
      await sleepMs(retryDelayMs);
    }
  }
  return latest;
}

function buildUnsignedTestGoogleIdToken(email) {
  const normalizedEmail = normalizeEmail(email || '');
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      email: normalizedEmail || null,
      email_verified: true,
      iat: nowSeconds,
      exp: nowSeconds + 3600
    })
  ).toString('base64url');
  return `${header}.${payload}.`;
}

function clearOAuthStateCookie(res, cookieName) {
  res.clearCookie(cookieName, {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || isProd(),
    ...cookieDomainOptions()
  });
}

function toSessionUserPayload(user) {
  if (!user) {
    return null;
  }
  const inboxMode = resolveInboxModeForUser(user);
  const forwardingFairUse = resolveForwardingFairUseStatus({
    planTier: user.plan_tier || 'free',
    billingPlan: user.billing_plan || null,
    inboundUsage: user.inbound_email_count_current_month || 0,
    inboundRelevant: user.inbound_email_relevant_count_current_month || 0,
    inboundDroppedIrrelevant: user.inbound_email_dropped_irrelevant_count_current_month || 0,
    inboundDroppedOverCap: user.inbound_email_dropped_over_cap_count_current_month || 0
  });
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    auth_provider: user.auth_provider || 'password',
    has_password: Boolean(user.password_hash),
    inbox_username: user.inbox_username || null,
    inbox_mode: inboxMode,
    gmail_internal_enabled: inboxMode === 'gmail',
    plan_tier: user.plan_tier || 'free',
    plan_status: user.plan_status || 'active',
    billing_plan: user.billing_plan || null,
    billing_type: user.billing_type || null,
    plan_expires_at: user.plan_expires_at || null,
    billing_failure_state: user.billing_failure_state || null,
    subscription_status: user.subscription_status || null,
    current_period_end: user.current_period_end || null,
    cancel_at_period_end: normalizeDbBool(user.cancel_at_period_end),
    plan_limit: resolvePlanLimit(user.plan_tier, user.monthly_tracked_email_limit, user.billing_plan),
    plan_usage: user.tracked_email_count_current_month || 0,
    plan_bucket: user.tracked_email_month_bucket || null,
    inbound_monthly_limit: resolveInboundLimit(user.plan_tier, user.monthly_inbound_email_limit, user.billing_plan),
    inbound_usage: Number(user.inbound_email_count_current_month || 0),
    inbound_bucket: user.inbound_email_month_bucket || null,
    inbound_relevant_count: Number(user.inbound_email_relevant_count_current_month || 0),
    inbound_dropped_count: Number(user.inbound_email_dropped_count_current_month || 0),
    inbound_dropped_irrelevant_count: Number(user.inbound_email_dropped_irrelevant_count_current_month || 0),
    inbound_dropped_over_cap_count: Number(user.inbound_email_dropped_over_cap_count_current_month || 0),
    forwarding_filter_status: forwardingFairUse.status,
    forwarding_filter_status_level: forwardingFairUse.level,
    forwarding_filter_status_label: forwardingFairUse.label,
    forwarding_filter_status_detail: forwardingFairUse.detail,
    forwarding_relevance_rate: forwardingFairUse.relevanceRate
  };
}

async function updateUser(userId, fields) {
  const keys = Object.keys(fields || {});
  if (!keys.length) {
    return;
  }
  const updatedAt = nowIso();
  const setClause = [...keys.map((key) => `${key} = ?`), 'updated_at = ?'].join(', ');
  const values = keys.map((key) => fields[key]);
  values.push(updatedAt, userId);
  await dbTimed(async () => {
    const res = db.prepare(`UPDATE users SET ${setClause} WHERE id = ?`).run(...values);
    if (res && typeof res.then === 'function') {
      await res;
    }
  });
}

function mergeAuthProvider(existing, incoming) {
  if (!existing) {
    return incoming;
  }
  if (!incoming || existing === incoming) {
    return existing;
  }
  if (existing === 'password+google') {
    return existing;
  }
  return 'password+google';
}

function hashPassword(password) {
  return bcrypt.hashSync(password, 12);
}

function verifyPassword(password, hash) {
  return bcrypt.compareSync(password, hash);
}

function isPasswordValid(password) {
  return typeof password === 'string' && password.length >= PASSWORD_MIN_LENGTH;
}

async function createSession(userId) {
  if (!userId) {
    const err = new Error('Missing user_id for session creation');
    err.code = 'AUTH_USER_ID_MISSING';
    throw err;
  }
  await cleanupExpiredSessions();
  const token = crypto.randomUUID();
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const csrfToken = crypto.randomBytes(32).toString('hex');
  await dbTimed(async () => {
    const res = db.prepare(
      'INSERT INTO sessions (id, user_id, created_at, expires_at, csrf_token) VALUES (?, ?, ?, ?, ?)'
    ).run(token, userId, createdAt, expiresAt, csrfToken);
    if (res && typeof res.then === 'function') {
      await res;
    }
  });
  if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
    // eslint-disable-next-line no-console
    console.debug('[auth] created session for user', userId);
  }
  return { token, expiresAt, csrfToken };
}

function cookieDomainOptions() {
  if (IS_VERCEL_PREVIEW) {
    return {};
  }
  return COOKIE_DOMAIN ? { domain: COOKIE_DOMAIN } : {};
}

function isCrossSiteAuth() {
  try {
    const webOrigin = new URL(process.env.APP_WEB_BASE_URL || WEB_BASE_URL).origin;
    const apiOrigin = new URL(process.env.APP_API_BASE_URL || API_BASE_URL).origin;
    // Treat apex and www as same-site for cookie purposes.
    const normalize = (origin) => origin.replace('https://www.', 'https://').replace('http://www.', 'http://');
    return normalize(webOrigin) !== normalize(apiOrigin);
  } catch (err) {
    return false;
  }
}

function sessionCookieOptions({ isProd: isProdOverride } = {}) {
  // In Vercel preview, prefer host-only, lax cookies to avoid cross-site/scope issues.
  if (IS_VERCEL_PREVIEW) {
    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      maxAge: SESSION_TTL_MS,
      ...cookieDomainOptions()
    };
  }
  return {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || (isProdOverride ?? isProd()),
    maxAge: SESSION_TTL_MS,
    ...cookieDomainOptions()
  };
}

function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions());
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || isProd(),
    ...cookieDomainOptions()
  });
}

async function getSession(token) {
  return dbTimed(async () => {
    const res = db.prepare('SELECT * FROM sessions WHERE id = ?').get(token);
    return res && typeof res.then === 'function' ? await res : res;
  });
}

async function deleteSession(token) {
  await dbTimed(async () => {
    const res = db.prepare('DELETE FROM sessions WHERE id = ?').run(token);
    if (res && typeof res.then === 'function') {
      await res;
    }
  });
}

async function cleanupExpiredSessions() {
  const now = nowIso();
  await dbTimed(async () => {
    const res = db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    if (res && typeof res.then === 'function') {
      await res;
    }
  });
}

function setCsrfCookie(res, csrfId) {
  res.cookie(CSRF_COOKIE, csrfId, {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || isProd(),
    maxAge: CSRF_TTL_MS,
    ...cookieDomainOptions()
  });
}

function clearCsrfCookie(res) {
  res.clearCookie(CSRF_COOKIE, {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || isProd(),
    ...cookieDomainOptions()
  });
}

function getWebAuthErrorRedirect(errorCode) {
  const target = new URL(WEB_BASE_URL);
  target.pathname = '/app';
  target.searchParams.set('auth_error', errorCode);
  return target.toString();
}

function getWebRedirectWithParams(params = {}) {
  const target = new URL(WEB_BASE_URL);
  target.pathname = '/app';
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') {
      return;
    }
    target.searchParams.set(key, String(value));
  });
  return target.toString();
}

function getRequestBaseUrl(req) {
  const forwardedProto = String(req.get('x-forwarded-proto') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const protocol = forwardedProto || req.protocol || 'http';
  const forwardedHost = String(req.get('x-forwarded-host') || '')
    .split(',')[0]
    .trim();
  const host = forwardedHost || req.get('host');
  if (!host) {
    return API_BASE_URL;
  }
  return `${protocol}://${host}`;
}

function getStripeBillingConfig() {
  return {
    secretKey: String(process.env.STRIPE_SECRET_KEY || '').trim(),
    publishableKey: String(process.env.STRIPE_PUBLISHABLE_KEY || '').trim(),
    webhookSecret: String(process.env.STRIPE_WEBHOOK_SECRET || '').trim(),
    priceIdProMonthly: String(process.env.STRIPE_PRICE_ID_PRO_MONTHLY || '').trim(),
    priceIdJobSearch: String(process.env.STRIPE_PRICE_ID_JOB_SEARCH || '').trim()
  };
}

function isStripeCheckoutConfigured(config = getStripeBillingConfig()) {
  return Boolean(
    config.secretKey && config.priceIdProMonthly && config.priceIdJobSearch
  );
}

function isStripeWebhookConfigured(config = getStripeBillingConfig()) {
  return Boolean(config.webhookSecret);
}

function buildBillingRedirectUrl(params = {}) {
  return getWebRedirectWithParams(params);
}

function parseIsoDateOrNull(value) {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function toIsoFromUnixSeconds(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  return new Date(value * 1000).toISOString();
}

function normalizeSubscriptionStatus(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase();
  return normalized || null;
}

function boolFromAny(value) {
  if (value === true || value === false) {
    return value;
  }
  if (typeof value === 'number') {
    return value > 0;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
      return true;
    }
    if (normalized === 'false' || normalized === '0' || normalized === 'no') {
      return false;
    }
  }
  return false;
}

function toSubscriptionSnapshot(subscriptionLike = null) {
  const subscription = subscriptionLike && typeof subscriptionLike === 'object' ? subscriptionLike : {};
  return {
    status: normalizeSubscriptionStatus(subscription.status),
    currentPeriodEnd: toIsoFromUnixSeconds(subscription.current_period_end) || null,
    cancelAtPeriodEnd: boolFromAny(subscription.cancel_at_period_end)
  };
}

async function getUserByStripeCustomerId(customerId) {
  if (!customerId) {
    return null;
  }
  return runPrepared(
    db,
    'SELECT * FROM users WHERE stripe_customer_id = ? LIMIT 1',
    [String(customerId)],
    'get'
  );
}

async function getUserByStripeSubscriptionId(subscriptionId) {
  if (!subscriptionId) {
    return null;
  }
  return runPrepared(
    db,
    'SELECT * FROM users WHERE stripe_subscription_id = ? LIMIT 1',
    [String(subscriptionId)],
    'get'
  );
}

function getCheckoutSessionCustomerEmail(session = {}) {
  return normalizeEmail(
    session?.customer_details?.email ||
      session?.customer_email ||
      session?.metadata?.user_email ||
      session?.metadata?.email ||
      ''
  );
}

function getPaymentIntentCustomerEmail(paymentIntent = {}) {
  return normalizeEmail(
    paymentIntent?.receipt_email ||
      paymentIntent?.customer_details?.email ||
      paymentIntent?.metadata?.user_email ||
      paymentIntent?.metadata?.email ||
      ''
  );
}

function resolveBillingPlanLabel(planLike) {
  const normalized = String(planLike || '').trim().toLowerCase();
  if (normalized === BILLING_OPTIONS.PRO_MONTHLY) {
    return BILLING_OPTIONS.PRO_MONTHLY;
  }
  if (normalized === BILLING_OPTIONS.JOB_SEARCH_PLAN) {
    return BILLING_OPTIONS.JOB_SEARCH_PLAN;
  }
  return null;
}

function isStaleStripeEventForUser(user, event) {
  if (!user || !event) {
    return false;
  }
  if (String(user.billing_last_event_id || '') === String(event.id || '')) {
    return true;
  }
  const eventIso = toIsoFromUnixSeconds(event.created);
  const eventDate = parseIsoDateOrNull(eventIso);
  const lastDate = parseIsoDateOrNull(user.billing_last_event_at);
  if (!eventDate || !lastDate) {
    return false;
  }
  return eventDate.getTime() < lastDate.getTime();
}

async function markMonthlyPlanActive(userId, {
  stripeCustomerId = null,
  stripeSubscriptionId = null,
  subscriptionStatus = 'active',
  currentPeriodEnd = null,
  cancelAtPeriodEnd = false,
  eventId = null,
  eventIso = null
} = {}) {
  const now = nowIso();
  await runPrepared(
    db,
       `UPDATE users
          SET plan_tier = 'pro',
              plan_status = 'active',
              monthly_tracked_email_limit = ?,
              monthly_inbound_email_limit = ?,
              billing_plan = ?,
              billing_type = ?,
           plan_expires_at = NULL,
           stripe_customer_id = COALESCE(?, stripe_customer_id),
           stripe_subscription_id = COALESCE(?, stripe_subscription_id),
           subscription_status = COALESCE(?, subscription_status),
           current_period_end = COALESCE(?, current_period_end),
           cancel_at_period_end = ?,
           billing_failure_state = NULL,
           billing_last_event_id = COALESCE(?, billing_last_event_id),
           billing_last_event_at = COALESCE(?, billing_last_event_at),
           updated_at = ?
     WHERE id = ?`,
    [
      resolvePlanLimit('pro', null, BILLING_OPTIONS.PRO_MONTHLY),
      resolveInboundLimit('pro', null, BILLING_OPTIONS.PRO_MONTHLY),
      BILLING_OPTIONS.PRO_MONTHLY,
      BILLING_TYPES.SUBSCRIPTION,
      stripeCustomerId ? String(stripeCustomerId) : null,
      stripeSubscriptionId ? String(stripeSubscriptionId) : null,
      normalizeSubscriptionStatus(subscriptionStatus || 'active'),
      currentPeriodEnd || null,
      boolBind(db, cancelAtPeriodEnd),
      eventId ? String(eventId) : null,
      eventIso || null,
      now,
      userId
    ],
    'run'
  );
}

async function markJobSearchPlanActive(userId, {
  stripeCustomerId = null,
  eventId = null,
  eventIso = null,
  expiresAt = null
} = {}) {
  const now = nowIso();
  const expiration = expiresAt || computeJobSearchPlanExpiration({ now });
  await runPrepared(
    db,
       `UPDATE users
          SET plan_tier = 'pro',
              plan_status = 'active',
              monthly_tracked_email_limit = ?,
              monthly_inbound_email_limit = ?,
              billing_plan = ?,
              billing_type = ?,
           plan_expires_at = ?,
           stripe_customer_id = COALESCE(?, stripe_customer_id),
           stripe_subscription_id = NULL,
           subscription_status = NULL,
           current_period_end = NULL,
           cancel_at_period_end = ?,
           billing_failure_state = NULL,
           billing_last_event_id = COALESCE(?, billing_last_event_id),
           billing_last_event_at = COALESCE(?, billing_last_event_at),
           updated_at = ?
     WHERE id = ?`,
    [
      resolvePlanLimit('pro', null, BILLING_OPTIONS.JOB_SEARCH_PLAN),
      resolveInboundLimit('pro', null, BILLING_OPTIONS.JOB_SEARCH_PLAN),
      BILLING_OPTIONS.JOB_SEARCH_PLAN,
      BILLING_TYPES.ONE_TIME,
      expiration,
      stripeCustomerId ? String(stripeCustomerId) : null,
      boolBind(db, false),
      eventId ? String(eventId) : null,
      eventIso || null,
      now,
      userId
    ],
    'run'
  );
}

async function markFreePlanActive(userId, {
  stripeCustomerId = null,
  eventId = null,
  eventIso = null
} = {}) {
  const now = nowIso();
  await runPrepared(
    db,
       `UPDATE users
          SET plan_tier = 'free',
              plan_status = 'active',
              monthly_tracked_email_limit = ?,
              monthly_inbound_email_limit = ?,
              billing_plan = 'free',
              billing_type = 'none',
           plan_expires_at = NULL,
           stripe_customer_id = COALESCE(?, stripe_customer_id),
           stripe_subscription_id = NULL,
           subscription_status = NULL,
           current_period_end = NULL,
           cancel_at_period_end = ?,
           billing_failure_state = NULL,
           billing_last_event_id = COALESCE(?, billing_last_event_id),
           billing_last_event_at = COALESCE(?, billing_last_event_at),
           updated_at = ?
     WHERE id = ?`,
    [
      resolvePlanLimit('free', null, BILLING_OPTIONS.FREE),
      resolveInboundLimit('free', null, BILLING_OPTIONS.FREE),
      stripeCustomerId ? String(stripeCustomerId) : null,
      boolBind(db, false),
      eventId ? String(eventId) : null,
      eventIso || null,
      now,
      userId
    ],
    'run'
  );
}

async function markMonthlyPaymentFailed(userId, {
  eventId = null,
  eventIso = null
} = {}) {
  const now = nowIso();
  await runPrepared(
    db,
    `UPDATE users
       SET billing_failure_state = 'payment_failed',
           subscription_status = 'past_due',
           billing_last_event_id = COALESCE(?, billing_last_event_id),
           billing_last_event_at = COALESCE(?, billing_last_event_at),
           updated_at = ?
     WHERE id = ?`,
    [eventId ? String(eventId) : null, eventIso || null, now, userId],
    'run'
  );
}

function parseIsoDate(value) {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

function normalizeInboundSyncMeta(raw, fallbackCreatedAt = null) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const syncedAt = raw.last_inbound_sync_at || raw.last_processed_at || fallbackCreatedAt || null;
  const parsedSyncedAt = parseIsoDate(syncedAt);
  if (!parsedSyncedAt) {
    return null;
  }
  const processed = Number(raw.last_inbound_processed_count ?? raw.processed);
  const ignored = Number(raw.last_inbound_ignored_count ?? raw.ignored);
  const created = Number(raw.last_inbound_created_count ?? raw.created);
  const updated = Number(raw.last_inbound_updated_count ?? raw.updated);
  const errors = Number(raw.last_inbound_error_count ?? raw.errors);
  return {
    last_inbound_sync_at: parsedSyncedAt.toISOString(),
    last_inbound_processed_count: Number.isFinite(processed) ? processed : 0,
    last_inbound_ignored_count: Number.isFinite(ignored) ? ignored : 0,
    last_inbound_created_count: Number.isFinite(created) ? created : 0,
    last_inbound_updated_count: Number.isFinite(updated) ? updated : 0,
    last_inbound_error_count: Number.isFinite(errors) ? errors : 0
  };
}

async function getLatestInboundSyncMeta(userId) {
  const rowOrPromise = db
    .prepare(
      `SELECT action_payload, created_at
       FROM user_actions
       WHERE user_id = ? AND action_type = ?
       ORDER BY created_at DESC
       LIMIT 1`
    )
    .get(userId, INBOUND_SYNC_ACTION_TYPE);
  const row = rowOrPromise && typeof rowOrPromise.then === 'function' ? await rowOrPromise : rowOrPromise;
  if (!row?.action_payload) {
    return null;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(row.action_payload);
  } catch (_) {
    parsed = null;
  }
  return normalizeInboundSyncMeta(parsed, row.created_at);
}

async function storeInboundSyncMeta(userId, payload) {
  if (!userId || !payload) {
    return;
  }
  const normalized = normalizeInboundSyncMeta(payload);
  if (!normalized) {
    return;
  }
  const resultOrPromise = db
    .prepare(
      `INSERT INTO user_actions (id, user_id, application_id, action_type, action_payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(
      crypto.randomUUID(),
      userId,
      null,
      INBOUND_SYNC_ACTION_TYPE,
      JSON.stringify(normalized),
      nowIso()
    );
  if (resultOrPromise && typeof resultOrPromise.then === 'function') {
    await resultOrPromise;
  }
}

function normalizeDbBool(value) {
  return value === true || value === 1 || value === '1';
}

function boolBind(db, value) {
  if (db && db.isAsync) {
    return Boolean(value);
  }
  return value ? 1 : 0;
}

async function dbGet(sql, ...params) {
  return dbTimed(async () => {
    const rowOrPromise = db.prepare(sql).get(...params);
    return rowOrPromise && typeof rowOrPromise.then === 'function' ? await rowOrPromise : rowOrPromise;
  });
}

async function dbRun(sql, ...params) {
  return dbTimed(async () => {
    const resultOrPromise = db.prepare(sql).run(...params);
    if (resultOrPromise && typeof resultOrPromise.then === 'function') {
      return await resultOrPromise;
    }
    return resultOrPromise;
  });
}

async function getUserInboxSignal(userId) {
  if (!userId) {
    return null;
  }
  return dbGet(
    `SELECT user_id, pending_count, last_inbound_at, last_subject_preview, updated_at
     FROM user_inbox_signals
     WHERE user_id = ?
     LIMIT 1`,
    userId
  );
}

async function countPendingInboundQueue(userId) {
  if (!userId) {
    return 0;
  }
  const row = await dbGet(
    `SELECT COUNT(*) AS count
     FROM inbound_messages
     WHERE user_id = ?
       AND (processing_status IS NULL OR processing_status IN ('pending', 'processing', 'error'))`,
    userId
  );
  const count = Number(row?.count || 0);
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

async function upsertUserInboxSignalIncrement(userId, { lastInboundAt, lastSubjectPreview } = {}) {
  if (!userId) {
    return;
  }
  const now = nowIso();
  const subjectPreview = truncateInboundSubject(lastSubjectPreview || null);
  await dbRun(
    `INSERT INTO user_inbox_signals
      (user_id, pending_count, last_inbound_at, last_subject_preview, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       pending_count = COALESCE(user_inbox_signals.pending_count, 0) + 1,
       last_inbound_at = excluded.last_inbound_at,
       last_subject_preview = excluded.last_subject_preview,
       updated_at = excluded.updated_at`,
    userId,
    1,
    lastInboundAt || now,
    subjectPreview,
    now
  );
}

async function touchUserInboxSignal(userId, { lastInboundAt, lastSubjectPreview } = {}) {
  if (!userId) {
    return;
  }
  const now = nowIso();
  const subjectPreview = truncateInboundSubject(lastSubjectPreview || null);
  await dbRun(
    `INSERT INTO user_inbox_signals
      (user_id, pending_count, last_inbound_at, last_subject_preview, updated_at)
     VALUES (?, 0, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       last_inbound_at = COALESCE(excluded.last_inbound_at, user_inbox_signals.last_inbound_at),
       last_subject_preview = COALESCE(excluded.last_subject_preview, user_inbox_signals.last_subject_preview),
       updated_at = excluded.updated_at`,
    userId,
    lastInboundAt || now,
    subjectPreview,
    now
  );
}

async function setUserInboxSignalPendingCount(userId, pendingCount, { lastInboundAt, lastSubjectPreview } = {}) {
  if (!userId) {
    return;
  }
  const normalizedPending = Math.max(0, Math.floor(Number(pendingCount) || 0));
  const now = nowIso();
  const subjectPreview = truncateInboundSubject(lastSubjectPreview || null);
  await dbRun(
    `INSERT INTO user_inbox_signals
      (user_id, pending_count, last_inbound_at, last_subject_preview, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       pending_count = excluded.pending_count,
       last_inbound_at = COALESCE(excluded.last_inbound_at, user_inbox_signals.last_inbound_at),
       last_subject_preview = COALESCE(excluded.last_subject_preview, user_inbox_signals.last_subject_preview),
       updated_at = excluded.updated_at`,
    userId,
    normalizedPending,
    lastInboundAt || null,
    subjectPreview,
    now
  );
}

function truncateInboundSubject(subject) {
  if (!subject) {
    return null;
  }
  const normalized = String(subject).replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return null;
  }
  if (normalized.length <= INBOUND_SUBJECT_MAX) {
    return normalized;
  }
  return `${normalized.slice(0, INBOUND_SUBJECT_MAX - 1)}…`;
}

function inferInboundSetupState({ hasAddress, confirmedAt, forwardingActiveAt }) {
  if (!hasAddress) {
    return 'not_started';
  }
  if (forwardingActiveAt) {
    return 'active';
  }
  if (confirmedAt) {
    return 'awaiting_first_email';
  }
  return 'awaiting_confirmation';
}

function buildForwardingVerificationStatus({
  latestGmailVerification = null,
  storedVerificationUrl = null,
  storedVerificationCode = null,
  gmailConfirmationReceivedAt = null,
  forwardingActiveAt = null
} = {}) {
  const isForwardingVerified = Boolean(forwardingActiveAt);
  const verificationLink = String(
    latestGmailVerification?.confirmation_url || storedVerificationUrl || ''
  ).trim();
  const confirmationCode = String(
    latestGmailVerification?.confirmation_code || storedVerificationCode || ''
  ).trim();
  const detectedAt =
    latestGmailVerification?.received_at || gmailConfirmationReceivedAt || null;
  return {
    has_verification_email: Boolean(detectedAt),
    has_verification_link: Boolean(verificationLink && !isForwardingVerified),
    verification_link: verificationLink && !isForwardingVerified ? verificationLink : null,
    verification_link_detected_at: detectedAt,
    confirmation_code: confirmationCode && !isForwardingVerified ? confirmationCode : null,
    is_forwarding_verified: isForwardingVerified,
    forwarding_verified_at: forwardingActiveAt || null
  };
}

async function buildInboundAddressStatus(userId, { ensureAddress = true } = {}) {
  const inboundDomain = String(process.env.INBOUND_DOMAIN || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '');
  const userRow = await dbGet('SELECT inbox_username FROM users WHERE id = ? LIMIT 1', userId);
  const inboxUsername = normalizeInboxUsername(userRow?.inbox_username);
  const preferredAddressEmail = inboxUsername && inboundDomain ? `${inboxUsername}@${inboundDomain}` : null;

  const address = ensureAddress
    ? await getOrCreateInboundAddress(db, userId, { inboundDomain })
    : await getActiveInboundAddress(db, userId, { includeInactive: false });
  const inboundSyncMeta = await getLatestInboundSyncMeta(userId);
  const signalRow = await getUserInboxSignal(userId);
  const inactiveSince = new Date(
    Date.now() - INBOUND_INACTIVE_WARNING_WINDOW_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();
  const inactiveAddressBind = boolBind(db, false);
  const recentInactiveInbound = await dbGet(
    `SELECT im.received_at, im.subject, ia.address_email
     FROM inbound_messages im
     INNER JOIN inbound_addresses ia ON ia.id = im.inbound_address_id
     WHERE im.user_id = ?
       AND ia.is_active = ?
       AND im.received_at >= ?
     ORDER BY im.received_at DESC, im.created_at DESC
     LIMIT 1`,
    userId,
    inactiveAddressBind,
    inactiveSince
  );

  if (!address) {
    const pendingCount = signalRow ? Number(signalRow.pending_count || 0) : 0;
    return {
      address_email: null,
      preferred_address_email: preferredAddressEmail,
      inbox_username: inboxUsername,
      is_active: false,
      address_status: 'missing',
      confirmed_at: null,
      last_received_at: null,
      last_received_subject: null,
      forwarding_readiness: 'not_started',
      address_reachable: false,
      inbox_reachable: false,
      gmail_confirmation_received_at: null,
      gmail_forwarding_active: false,
      forwarding_active_at: null,
      setup_complete: false,
      setup_test_sent_at: null,
      setup_test_received_at: null,
      has_non_verification_inbound: false,
      gmail_verification_pending: false,
      gmail_forwarding_verification: null,
      forwarding_verification: buildForwardingVerificationStatus(),
      message_count_7d: 0,
      inbound_pending_count: Number.isFinite(pendingCount) ? Math.max(0, pendingCount) : 0,
      inbound_signal_updated_at: signalRow?.updated_at || null,
      inbound_signal_last_inbound_at: signalRow?.last_inbound_at || null,
      inbound_signal_last_subject: truncateInboundSubject(signalRow?.last_subject_preview || null),
      inactive_address_warning: Boolean(recentInactiveInbound),
      inactive_address_warning_meta: recentInactiveInbound
        ? {
            address_email: recentInactiveInbound.address_email || null,
            last_received_at: recentInactiveInbound.received_at || null,
            subject: truncateInboundSubject(recentInactiveInbound.subject || null)
          }
        : null,
      setup_state: 'not_started',
      connected: false,
      effective_connected: false,
      last_inbound_sync_at: inboundSyncMeta?.last_inbound_sync_at || null,
      last_inbound_sync: inboundSyncMeta || null
    };
  }

  const latestInbound = await dbGet(
    `SELECT subject, received_at
     FROM inbound_messages
     WHERE user_id = ? AND inbound_address_id = ?
     ORDER BY received_at DESC, created_at DESC
     LIMIT 1`,
    userId,
    address.id
  );
  const recentInboundRows = await dbTimed(async () => {
    const rowsOrPromise = db
      .prepare(
        `SELECT subject, body_text, body_html, raw_payload, received_at, created_at
         FROM inbound_messages
         WHERE user_id = ? AND inbound_address_id = ?
         ORDER BY received_at DESC, created_at DESC
         LIMIT 25`
      )
      .all(userId, address.id);
    return rowsOrPromise && typeof rowsOrPromise.then === 'function' ? await rowsOrPromise : rowsOrPromise;
  });
  const countSince = new Date(Date.now() - INBOUND_MESSAGE_COUNT_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const countRow = await dbGet(
    `SELECT COUNT(*) AS count
     FROM inbound_messages
     WHERE user_id = ? AND inbound_address_id = ? AND received_at >= ?`,
    userId,
    address.id,
    countSince
  );

  const lastReceivedAt = address.last_received_at || latestInbound?.received_at || null;
  if (latestInbound?.received_at && (!address.last_received_at || latestInbound.received_at > address.last_received_at)) {
    await dbRun('UPDATE inbound_addresses SET last_received_at = ? WHERE id = ?', latestInbound.received_at, address.id);
  }

  const recentThreshold = new Date(Date.now() - INBOUND_CONNECTED_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const parsedLastReceived = parseIsoDate(lastReceivedAt);
  const hasRecentInbound = Boolean(parsedLastReceived && parsedLastReceived >= recentThreshold);
  const inboundRows = Array.isArray(recentInboundRows) ? recentInboundRows : [];
  let latestGmailVerification = null;
  let hasNonVerificationInbound = false;
  let latestNonVerificationInboundAt = null;
  for (const row of inboundRows) {
    const verification = extractGmailForwardingVerificationInfo({
      subject: row?.subject || null,
      bodyText: row?.body_text || null,
      bodyHtml: row?.body_html || null,
      rawPayload: row?.raw_payload || null
    });
    if (verification.detected) {
      if (!latestGmailVerification) {
        latestGmailVerification = {
          received_at: row?.received_at || null,
          subject: truncateInboundSubject(row?.subject || null),
          confirmation_url: verification.confirmation_url || null,
          confirmation_code: verification.confirmation_code || null
        };
      }
      continue;
    }
    hasNonVerificationInbound = true;
    latestNonVerificationInboundAt = row?.received_at || row?.created_at || null;
    break;
  }
  const gmailConfirmationReceivedAt =
    address.last_gmail_confirmation_at || latestGmailVerification?.received_at || null;
  const forwardingActiveAt =
    address.forwarding_active_at ||
    address.setup_test_received_at ||
    latestNonVerificationInboundAt ||
    null;
  const gmailForwardingActive = Boolean(forwardingActiveAt || hasNonVerificationInbound);
  const setupState = inferInboundSetupState({
    hasAddress: true,
    confirmedAt: address.confirmed_at || gmailConfirmationReceivedAt || null,
    forwardingActiveAt
  });
  const forwardingReadiness = inferForwardingReadiness({
    hasAddress: true,
    setupState,
    lastReceivedAt,
    forwardingActiveAt,
    hasNonVerificationInbound,
    hasGmailVerification: Boolean(latestGmailVerification || gmailConfirmationReceivedAt)
  });
  const storedGmailVerification =
    !latestGmailVerification &&
    gmailConfirmationReceivedAt &&
    (address.gmail_verification_url || address.gmail_verification_code)
      ? {
          received_at: gmailConfirmationReceivedAt,
          subject: null,
          confirmation_url: address.gmail_verification_url || null,
          confirmation_code: address.gmail_verification_code || null
        }
      : null;
  const forwardingVerification = buildForwardingVerificationStatus({
    latestGmailVerification: latestGmailVerification || storedGmailVerification,
    storedVerificationUrl: address.gmail_verification_url || null,
    storedVerificationCode: address.gmail_verification_code || null,
    gmailConfirmationReceivedAt,
    forwardingActiveAt
  });
  const fallbackPendingCount = signalRow ? null : await countPendingInboundQueue(userId);
  const pendingCount = signalRow ? Number(signalRow.pending_count || 0) : Number(fallbackPendingCount || 0);
  const signalLastInboundAt = signalRow?.last_inbound_at || lastReceivedAt || null;
  const signalLastSubject = truncateInboundSubject(
    signalRow?.last_subject_preview || latestInbound?.subject || null
  );

  return {
    address_email: address.address_email || null,
    preferred_address_email: preferredAddressEmail,
    inbox_username: inboxUsername,
    is_active: normalizeDbBool(address.is_active),
    address_status: normalizeInboundAddressStatus(address.status, {
      isActive: address.is_active,
      rotatedAt: address.rotated_at
    }),
    confirmed_at: address.confirmed_at || null,
    last_received_at: lastReceivedAt,
    last_received_subject: truncateInboundSubject(latestInbound?.subject || null),
    forwarding_readiness: forwardingReadiness,
    address_reachable: Boolean(lastReceivedAt),
    inbox_reachable: Boolean(lastReceivedAt || gmailConfirmationReceivedAt),
    gmail_confirmation_received_at: gmailConfirmationReceivedAt,
    gmail_forwarding_active: gmailForwardingActive,
    forwarding_active_at: forwardingActiveAt,
    setup_complete: gmailForwardingActive,
    setup_test_sent_at: address.setup_test_sent_at || null,
    setup_test_received_at: address.setup_test_received_at || null,
    has_non_verification_inbound: Boolean(hasNonVerificationInbound),
    gmail_verification_pending: forwardingReadiness === 'gmail_verification_pending',
    gmail_forwarding_verification: latestGmailVerification || storedGmailVerification,
    forwarding_verification: forwardingVerification,
    message_count_7d: Number(countRow?.count || 0),
    inbound_pending_count: Number.isFinite(pendingCount) ? Math.max(0, pendingCount) : 0,
    inbound_signal_updated_at: signalRow?.updated_at || null,
    inbound_signal_last_inbound_at: signalLastInboundAt,
    inbound_signal_last_subject: signalLastSubject,
    inactive_address_warning: Boolean(recentInactiveInbound),
    inactive_address_warning_meta: recentInactiveInbound
      ? {
          address_email: recentInactiveInbound.address_email || null,
          last_received_at: recentInactiveInbound.received_at || null,
          subject: truncateInboundSubject(recentInactiveInbound.subject || null)
        }
      : null,
    setup_state: setupState,
    connected: Boolean(gmailForwardingActive && hasRecentInbound),
    effective_connected: Boolean(lastReceivedAt),
    last_inbound_sync_at: inboundSyncMeta?.last_inbound_sync_at || null,
    last_inbound_sync: inboundSyncMeta || null
  };
}

function isGoogleInvalidGrantError(err) {
  const queue = [err];
  const visited = new Set();
  while (queue.length) {
    const current = queue.shift();
    if (!current || typeof current !== 'object') {
      continue;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    const responseData = current.response && current.response.data ? current.response.data : null;
    const responseError =
      responseData && typeof responseData === 'object' ? responseData.error : null;
    const responseDescription =
      responseData && typeof responseData === 'object' ? responseData.error_description : null;
    if (String(responseError || '').toLowerCase() === 'invalid_grant') {
      return true;
    }
    const text = `${current.code || ''} ${current.name || ''} ${current.message || ''} ${
      responseError || ''
    } ${responseDescription || ''}`;
    if (/invalid_grant/i.test(text)) {
      return true;
    }
    if (Array.isArray(current.errors)) {
      current.errors.forEach((child) => queue.push(child));
    }
    if (current.cause) {
      queue.push(current.cause);
    }
    if (responseData && typeof responseData === 'object') {
      queue.push(responseData);
    }
  }
  return false;
}

function getPreauthCsrfToken(req) {
  const csrfId = req.cookies[CSRF_COOKIE];
  if (!csrfId) {
    return null;
  }
  const entry = preauthCsrfStore.get(csrfId);
  if (!entry || entry.expiresAt <= Date.now()) {
    preauthCsrfStore.delete(csrfId);
    return null;
  }
  return { csrfId, token: entry.token };
}

async function issueCsrfToken(req, res) {
  if (req.session && req.session.id) {
    if (!req.session.csrf_token) {
      const csrfToken = crypto.randomBytes(32).toString('hex');
      await dbTimed(async () => {
        const writeRes = db.prepare('UPDATE sessions SET csrf_token = ? WHERE id = ?').run(csrfToken, req.session.id);
        if (writeRes && typeof writeRes.then === 'function') {
          await writeRes;
        }
      });
      req.session.csrf_token = csrfToken;
    }
    return req.session.csrf_token;
  }

  const existing = getPreauthCsrfToken(req);
  if (existing) {
    return existing.token;
  }

  const csrfId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  preauthCsrfStore.set(csrfId, { token, expiresAt: Date.now() + CSRF_TTL_MS });
  setCsrfCookie(res, csrfId);
  return token;
}

function enforceCsrf(req, res, next) {
  if (!req.path.startsWith('/api/')) {
    return next();
  }
  if (CSRF_BYPASS_PATHS.has(req.path)) {
    return next();
  }
  if (!['POST', 'PATCH', 'DELETE'].includes(req.method)) {
    return next();
  }
  const token = req.get(CSRF_HEADER);
  if (!token) {
    return res.status(403).json({ error: 'CSRF_REQUIRED' });
  }

  if (req.session && req.session.csrf_token && req.session.csrf_token === token) {
    return next();
  }

  const preauth = getPreauthCsrfToken(req);
  if (preauth && preauth.token === token) {
    return next();
  }

  return res.status(403).json({ error: 'CSRF_INVALID' });
}

function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'AUTH_REQUIRED' });
  }
  return next();
}

function hasDevAccess(req) {
  if (process.env.JOBTRACK_DEV_MODE === '1') {
    return true;
  }
  const adminEmail = normalizeEmail(process.env.JOBTRACK_ADMIN_EMAIL);
  if (adminEmail && req.user && normalizeEmail(req.user.email) === adminEmail) {
    return true;
  }
  return false;
}

function hashSampleId(value) {
  if (!value) {
    return null;
  }
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function getEventTimestamp(event) {
  const fallback = event.created_at ? new Date(event.created_at) : new Date();
  return toIsoFromInternalDate(event.internal_date, fallback);
}

function getClassificationConfidence(event) {
  if (!event) {
    return 0;
  }
  const value = event.classification_confidence ?? event.confidence_score;
  return Number.isFinite(value) ? value : 0;
}

function applyEventToApplication(application, event) {
  if (application.archived) {
    return;
  }
  const updates = {};
  const eventTimestamp = getEventTimestamp(event);
  const classificationConfidence = getClassificationConfidence(event);

  if (!application.last_activity_at || eventTimestamp > application.last_activity_at) {
    updates.last_activity_at = eventTimestamp;
  }

  if (
    event.detected_type === 'confirmation' &&
    classificationConfidence >= 0.9 &&
    (!application.applied_at || eventTimestamp < application.applied_at)
  ) {
    updates.applied_at = eventTimestamp;
  }

  if (Object.keys(updates).length) {
    updates.updated_at = nowIso();
    const keys = Object.keys(updates);
    const setClause = keys.map((key) => `${key} = ?`).join(', ');
    const toPatchBindValue = (value) => {
      if (value === undefined || value === null) {
        return null;
      }
      if (typeof value === 'boolean') {
        return boolBind(db, value);
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (typeof value === 'object') {
        try {
          return JSON.stringify(value);
        } catch (_) {
          return String(value);
        }
      }
      return value;
    };
    const values = keys.map((key) => toPatchBindValue(updates[key]));
    values.push(application.id);
    db.prepare(`UPDATE job_applications SET ${setClause} WHERE id = ?`).run(...values);
  }

  const identity = extractThreadIdentity({
    subject: event.subject,
    sender: event.sender,
    snippet: event.snippet
  });
  applyCompanyCandidate(db, application, selectCompanyCandidate(identity));
  applyRoleCandidate(db, application, selectRoleCandidate(identity, event));
  applyExternalReqId(db, application, event.external_req_id);
}

const SORTABLE_FIELDS = {
  last_activity_at: coalesceTimestamps(['last_activity_at', 'updated_at']),
  company_name: 'company_name',
  job_title: 'job_title',
  status: 'current_status',
  confidence: 'status_confidence',
  created_at: 'created_at'
};

function clampNumber(value, min, max) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(Math.max(value, min), max);
}

function parseListQuery(query) {
  const limit = clampNumber(Number(query.limit) || 25, 1, 100);
  const offset = Math.max(Number(query.offset) || 0, 0);
  const status = normalizeApplicationStatusValue(query.status);
  const search = query.search ? String(query.search).trim() : null;
  const company = query.company ? String(query.company).trim() : null;
  const role = query.role ? String(query.role).trim() : null;
  const recencyDays = Number(query.recency_days);
  const minConfidence = Number(query.min_confidence);
  const suggestionsOnly = query.suggestions_only === '1' || query.suggestions_only === 'true';
  const archived =
    query.archived === undefined ? null : query.archived === '1' || query.archived === 'true';
  const sortByKey = query.sort_by && SORTABLE_FIELDS[query.sort_by] ? query.sort_by : 'last_activity_at';
  const sortDir = query.sort_dir === 'asc' ? 'ASC' : 'DESC';

  return {
    limit,
    offset,
    status,
    search,
    company,
    role,
    recencyDays: Number.isFinite(recencyDays) && recencyDays > 0 ? recencyDays : null,
    minConfidence: Number.isFinite(minConfidence) && minConfidence >= 0 ? minConfidence : null,
    suggestionsOnly,
    archived,
    sortBy: SORTABLE_FIELDS[sortByKey],
    sortDir
  };
}

function parseBulkApplicationIds(body) {
  const rawIds = Array.isArray(body?.ids) ? body.ids : [];
  const ids = Array.from(
    new Set(
      rawIds
        .map((id) => String(id || '').trim())
        .filter(Boolean)
    )
  );
  if (!ids.length) {
    return { ok: false, error: 'IDS_REQUIRED' };
  }
  if (ids.length > 250) {
    return { ok: false, error: 'TOO_MANY_IDS' };
  }
  return { ok: true, ids };
}

function sqlInPlaceholders(count) {
  return new Array(Math.max(0, count)).fill('?').join(', ');
}

function buildApplicationFilters({
  userId,
  archived,
  status,
  search,
  company,
  role,
  recencyDays,
  minConfidence,
  suggestionsOnly
}) {
  const clauses = ['user_id = ?'];
  const params = [userId];

  if (typeof archived === 'boolean') {
    clauses.push('archived = ?');
    // SQLite stores archived as INTEGER(0/1); Postgres stores it as boolean.
    params.push(db && db.isAsync ? archived : archived ? 1 : 0);
  }
  if (status) {
    clauses.push('UPPER(COALESCE(current_status, status)) = ?');
    params.push(status);
  }
  if (search) {
    clauses.push('(LOWER(company_name) LIKE ? OR LOWER(job_title) LIKE ? OR LOWER(role) LIKE ?)');
    const term = `%${search.toLowerCase()}%`;
    params.push(term, term, term);
  }
  if (company) {
    clauses.push('LOWER(company_name) LIKE ?');
    params.push(`%${company.toLowerCase()}%`);
  }
  if (role) {
    clauses.push('(LOWER(job_title) LIKE ? OR LOWER(role) LIKE ?)');
    params.push(`%${role.toLowerCase()}%`, `%${role.toLowerCase()}%`);
  }
  if (recencyDays) {
    const cutoff = new Date(Date.now() - recencyDays * 24 * 60 * 60 * 1000).toISOString();
    clauses.push(`${coalesceTimestamps(['last_activity_at', 'updated_at'])} >= ?`);
    params.push(cutoff);
  }
  if (minConfidence !== null) {
    clauses.push(`${suggestionsOnly ? 'suggested_confidence' : 'status_confidence'} >= ?`);
    params.push(minConfidence);
  }
  if (suggestionsOnly) {
    clauses.push('suggested_status IS NOT NULL');
  }

  return {
    whereClause: clauses.join(' AND '),
    params
  };
}

const authIpLimiter = createRateLimiter({
  keyGenerator: (req) => {
    const ip = getClientIp(req);
    return ip ? `ip:${ip}` : null;
  }
});
const authEmailLimiter = createRateLimiter({
  keyGenerator: (req) => {
    const email = normalizeEmail(req.body?.email);
    const ip = getClientIp(req);
    return email && ip ? `ip:${ip}|email:${email}` : null;
  }
});
const contactIpLimiter = createRateLimiter({
  keyGenerator: (req) => {
    const ip = getClientIp(req);
    return ip ? `ip:${ip}` : null;
  }
});
const analyticsEventLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 180,
  keyGenerator: (req) => {
    const visitor = String(req.body?.visitor_id || req.body?.visitorId || '').trim();
    const ip = getClientIp(req);
    return visitor || ip ? `analytics:${visitor || ip}` : null;
  }
});

app.use(async (req, res, next) => {
  try {
    const token = req.cookies[SESSION_COOKIE];
    authDebug({
      origin: req.headers.origin || null,
      host: req.headers.host || null,
      hasCookie: Boolean(token),
      path: req.path,
      cookieDomain: COOKIE_DOMAIN || '(host-only)',
      preview: IS_VERCEL_PREVIEW
    });
    if (!token) {
      req.user = null;
      req.session = null;
      return next();
    }
    const session = await getSession(token);
    if (!session) {
      req.user = null;
      req.session = null;
      return next();
    }
    if (new Date(session.expires_at).getTime() < Date.now()) {
      await deleteSession(token);
      req.user = null;
      req.session = null;
      return next();
    }
    const user = await getUserById(session.user_id);
    req.user = user || null;
    req.session = session;
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.debug('[auth] session user', {
        origin: req.headers.origin || null,
        userId: user?.id || null,
        sessionId: session?.id || null
      });
    }
    return next();
  } catch (err) {
    req.user = null;
    req.session = null;
    if (isDbUnavailableError(err) && req.path.startsWith('/api/')) {
      return respondDbUnavailable(res, err, 'auth.session_middleware');
    }
    if (req.path.startsWith('/api/')) {
      logError('auth.session_middleware.failed', buildDbUnavailableMeta(err, 'auth.session_middleware'));
      return res.status(500).json({ error: 'AUTH_SESSION_FAILED' });
    }
    return next();
  }
});

app.post('/api/analytics/event', analyticsEventLimiter, async (req, res) => {
  const payloadBytes = estimateJsonBytes(req.body || {});
  if (payloadBytes > ANALYTICS_EVENT_PAYLOAD_MAX_BYTES) {
    logWarn('analytics.event.payload_rejected', {
      payload_bytes: payloadBytes,
      max_bytes: ANALYTICS_EVENT_PAYLOAD_MAX_BYTES,
      ip: getClientIp(req) || null
    });
    return res.status(413).json({ error: 'ANALYTICS_PAYLOAD_TOO_LARGE' });
  }
  const eventName = String(req.body?.event_name || req.body?.eventName || '').trim().toLowerCase();
  if (eventName !== ANALYTICS_EVENT_NAMES.PAGE_VIEW) {
    return res.status(400).json({ error: 'UNSUPPORTED_ANALYTICS_EVENT' });
  }
  try {
    await recordAnalyticsEvent(db, {
      eventName: ANALYTICS_EVENT_NAMES.PAGE_VIEW,
      userId: req.user?.id || null,
      visitorId: req.body?.visitor_id || req.body?.visitorId || null,
      sessionId: req.body?.session_id || req.body?.sessionId || null,
      path: req.body?.path || '/',
      referrer: req.body?.referrer || req.get('referer') || null,
      utmSource: req.body?.utm_source || null,
      utmMedium: req.body?.utm_medium || null,
      utmCampaign: req.body?.utm_campaign || null,
      utmTerm: req.body?.utm_term || null,
      utmContent: req.body?.utm_content || null,
      gclid: req.body?.gclid || null,
      gbraid: req.body?.gbraid || null,
      wbraid: req.body?.wbraid || null,
      gadSource: req.body?.gad_source || null,
      metadata: {
        title: req.body?.title || null,
        user_agent_family: req.get('user-agent') ? String(req.get('user-agent')).slice(0, 80) : null
      }
    });
    return res.json({ ok: true });
  } catch (err) {
    logWarn('analytics.event.endpoint_failed', {
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 180) : String(err)
    });
    return res.status(202).json({ ok: false });
  }
});

app.use(enforceCsrf);

app.get('/api/auth/csrf', async (req, res) => {
  try {
    const csrfToken = await issueCsrfToken(req, res);
    return res.json({ csrfToken });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'auth.csrf');
    }
    logError('auth.csrf.failed', buildDbUnavailableMeta(err, 'auth.csrf'));
    return res.status(500).json({ error: 'CSRF_FAILED' });
  }
});

app.get('/api/health', (_req, res) => {
  return res.json({ ok: true });
});

app.get('/api/health/db', async (_req, res) => {
  try {
    const row = await withTimeout(
      Promise.resolve().then(() => db.prepare('SELECT 1 AS ok').get()),
      DB_HEALTH_TIMEOUT_MS,
      'ETIMEDOUT'
    );
    return res.json({ ok: Boolean(row) });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return res.status(503).json({ ok: false, error: 'DB_UNAVAILABLE' });
    }
    logError('health.db.failed', buildDbUnavailableMeta(err, 'health.db'));
    return res.status(503).json({ ok: false, error: 'DB_UNAVAILABLE' });
  }
});

async function recordInboundWebhookEvent({
  provider = 'postmark',
  recipientEmail = null,
  mappedAddress = null,
  addressStatus = null,
  reason,
  subject = null,
  receivedAt = null
} = {}) {
  const normalizedReason = String(reason || '').trim();
  if (!normalizedReason) {
    return;
  }
  const timestamp = nowIso();
  try {
    await dbTimed(async () => {
      const runRes = db
        .prepare(
          `INSERT INTO inbound_webhook_events
           (id, provider, recipient_email, inbound_address_id, user_id, address_status, reason, subject, received_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          crypto.randomUUID(),
          provider,
          recipientEmail ? normalizeEmail(recipientEmail) : null,
          mappedAddress?.id || null,
          mappedAddress?.user_id || null,
          addressStatus || null,
          normalizedReason,
          subject || null,
          receivedAt || timestamp,
          timestamp
        );
      if (runRes && typeof runRes.then === 'function') {
        await runRes;
      }
    });
  } catch (err) {
    logWarn('inbound.webhook_event.record_failed', {
      reason: normalizedReason,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 180) : String(err)
    });
  }
}

app.post('/api/inbound/postmark', async (req, res) => {
  const configuredSecret = String(process.env.POSTMARK_INBOUND_SECRET || '').trim();
  const querySecretRaw = req.query?.secret;
  const querySecret = Array.isArray(querySecretRaw)
    ? querySecretRaw[0]
    : querySecretRaw;
  const headerSecret = req.get(INBOUND_SECRET_HEADER);
  const hasQuerySecret = Boolean(String(querySecret || '').trim());
  const hasHeaderSecret = Boolean(String(headerSecret || '').trim());
  const authModeAttempted = hasQuerySecret ? 'query' : hasHeaderSecret ? 'header' : 'none';
  const webhookAuthMeta = {
    provider: 'postmark',
    has_query_secret: hasQuerySecret,
    has_header_secret: hasHeaderSecret,
    env_secret_present: Boolean(configuredSecret),
    auth_mode_attempted: authModeAttempted
  };

  logInfo('inbound.webhook.received', webhookAuthMeta);

  if (!configuredSecret) {
    logError('inbound.webhook.missing_env', webhookAuthMeta);
    return res.status(503).json({
      error: 'INBOUND_NOT_READY',
      message: 'POSTMARK_INBOUND_SECRET not configured'
    });
  }

  const querySecretMatches = safeCompareSecret(querySecret, configuredSecret);
  const headerSecretMatches = safeCompareSecret(headerSecret, configuredSecret);
  if (!querySecretMatches && !headerSecretMatches) {
    logWarn('inbound.webhook.auth_failed', webhookAuthMeta);
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }
  logInfo('inbound.webhook.auth_success', {
    ...webhookAuthMeta,
    auth_mode: querySecretMatches ? 'query' : 'header'
  });

  const payload = req.body && typeof req.body === 'object' ? req.body : null;
  if (!payload) {
    return res.status(400).json({ error: 'INVALID_PAYLOAD' });
  }

  const inboundDomain = String(process.env.INBOUND_DOMAIN || '')
    .trim()
    .toLowerCase()
    .replace(/^@+/, '');
  const provider = 'postmark';
  const recipientEmail = extractInboundRecipient(payload, { inboundDomain });
  const subject = String(payload.Subject || '').trim() || null;
  const providerMessageId = payload.MessageID ? String(payload.MessageID).trim() : null;
  const messageIdHeader = extractMessageIdHeader(payload);
  const receivedAt = toIsoDate(payload.Date);
  let fromEmail = null;
  let bodyText = '';
  let bodyHtml = null;
  let sha256 = '';

  logInfo('inbound.received', {
    provider,
    recipientEmail: recipientEmail || null,
    providerMessageIdHash: hashSampleId(providerMessageId),
    messageIdHeaderHash: hashSampleId(messageIdHeader),
    subjectLength: subject ? subject.length : 0
  });

  if (!recipientEmail) {
    logWarn('inbound.mapped_user', {
      provider,
      mapped: false,
      reason: 'missing_recipient'
    });
    await recordInboundWebhookEvent({
      provider,
      recipientEmail: null,
      reason: 'missing_recipient',
      subject,
      receivedAt
    });
    return res.status(200).json({ ok: true, ignored: true, reason: 'missing_recipient' });
  }

  try {
    const mappedAddress = await dbTimed(async () => {
      const rowOrPromise = db
        .prepare(
          `SELECT id, user_id, address_email, is_active, status, rotated_at,
                  setup_test_token_hash, setup_test_sent_at, setup_test_received_at,
                  forwarding_active_at, last_gmail_confirmation_at,
                  gmail_verification_url, gmail_verification_code
           FROM inbound_addresses
           WHERE lower(address_email) = ?
           ORDER BY is_active DESC, created_at DESC
           LIMIT 1`
        )
        .get(String(recipientEmail).toLowerCase());
      return rowOrPromise && typeof rowOrPromise.then === 'function' ? await rowOrPromise : rowOrPromise;
    });

    if (!mappedAddress) {
      logInfo('inbound.mapped_user', {
        provider,
        mapped: false,
        recipientEmail
      });
      await recordInboundWebhookEvent({
        provider,
        recipientEmail,
        reason: 'unknown_recipient',
        subject,
        receivedAt
      });
      return res.status(200).json({ ok: true, ignored: true, reason: 'unknown_recipient' });
    }

    const mappedAddressStatus = normalizeInboundAddressStatus(mappedAddress.status, {
      isActive: mappedAddress.is_active,
      rotatedAt: mappedAddress.rotated_at
    });
    const mappedAddressActive =
      mappedAddressStatus === 'active' && normalizeDbBool(mappedAddress.is_active);

    logInfo('inbound.mapped_user', {
      provider,
      mapped: true,
      userId: mappedAddress.user_id,
      inboundAddressId: mappedAddress.id,
      inboundAddressActive: mappedAddressActive,
      inboundAddressStatus: mappedAddressStatus
    });

    if (!mappedAddressActive) {
      logWarn('inbound.address_drop', {
        provider,
        userId: mappedAddress.user_id,
        inboundAddressId: mappedAddress.id,
        recipientEmail,
        addressStatus: mappedAddressStatus,
        reason: 'inbox_address_disabled'
      });
      await recordInboundWebhookEvent({
        provider,
        recipientEmail,
        mappedAddress,
        addressStatus: mappedAddressStatus,
        reason: 'inbox_address_disabled',
        subject,
        receivedAt
      });
      return res.status(200).json({ ok: true, ignored: true, reason: 'inbox_address_disabled' });
    }

    const dedupeByHeader = messageIdHeader
      ? await dbTimed(async () => {
          const rowOrPromise = db
            .prepare(
              `SELECT id
               FROM inbound_messages
               WHERE user_id = ?
                 AND provider = ?
                 AND message_id_header = ?
               LIMIT 1`
            )
            .get(mappedAddress.user_id, provider, messageIdHeader);
          return rowOrPromise && typeof rowOrPromise.then === 'function' ? await rowOrPromise : rowOrPromise;
        })
      : null;
    if (dedupeByHeader) {
      logInfo('inbound.deduped', {
        provider,
        userId: mappedAddress.user_id,
        reason: 'message_id_header',
        inboundMessageId: dedupeByHeader.id
      });
      return res.status(200).json({ ok: true, deduped: true });
    }

    const dedupeByProviderId = providerMessageId
      ? await dbTimed(async () => {
          const rowOrPromise = db
            .prepare(
              `SELECT id
               FROM inbound_messages
               WHERE user_id = ?
                 AND provider = ?
                 AND provider_message_id = ?
               LIMIT 1`
            )
            .get(mappedAddress.user_id, provider, providerMessageId);
          return rowOrPromise && typeof rowOrPromise.then === 'function' ? await rowOrPromise : rowOrPromise;
        })
      : null;
    if (dedupeByProviderId) {
      logInfo('inbound.deduped', {
        provider,
        userId: mappedAddress.user_id,
        reason: 'provider_message_id',
        inboundMessageId: dedupeByProviderId.id
      });
      return res.status(200).json({ ok: true, deduped: true });
    }

    fromEmail = extractInboundSenderEmail(payload);
    bodyText = normalizeInboundText(payload.TextBody || '');
    bodyHtml = payload.HtmlBody ? String(payload.HtmlBody) : null;
    sha256 = buildInboundMessageSha256({
      fromEmail,
      subject,
      receivedAt,
      textBody: bodyText,
      htmlBody: bodyHtml
    });
    logInfo('inbound.content_prepared', {
      provider,
      userId: mappedAddress.user_id,
      inboundAddressId: mappedAddress.id,
      fromEmail: fromEmail || null,
      bodyTextLength: bodyText.length,
      bodyHtmlLength: bodyHtml ? bodyHtml.length : 0,
      sha256Prefix: sha256.slice(0, 12)
    });

    const gmailVerification = extractGmailForwardingVerificationInfo({
      subject,
      bodyText,
      bodyHtml,
      rawPayload: payload
    });
    if (gmailVerification.detected) {
      const confirmationAt = nowIso();
      await dbRun(
        `UPDATE inbound_addresses
            SET last_received_at = ?,
                last_gmail_confirmation_at = COALESCE(last_gmail_confirmation_at, ?),
                gmail_verification_url = COALESCE(?, gmail_verification_url),
                gmail_verification_code = COALESCE(?, gmail_verification_code)
          WHERE id = ?`,
        confirmationAt,
        confirmationAt,
        gmailVerification.confirmation_url || null,
        gmailVerification.confirmation_code || null,
        mappedAddress.id
      );
      await touchUserInboxSignal(mappedAddress.user_id, {
        lastInboundAt: confirmationAt,
        lastSubjectPreview: subject || null
      });
      logInfo('gmail_confirmation_received', {
        provider,
        userId: mappedAddress.user_id,
        inboundAddressId: mappedAddress.id,
        recipientEmail
      });
    }

    const setupTokens = extractInboundSetupTokens({ subject, bodyText, bodyHtml });
    if (hasMatchingInboundSetupToken(mappedAddress, setupTokens)) {
      const receivedAtIso = nowIso();
      await dbRun(
        `UPDATE inbound_addresses
            SET last_received_at = ?,
                setup_test_received_at = ?,
                forwarding_active_at = COALESCE(forwarding_active_at, ?)
          WHERE id = ?`,
        receivedAtIso,
        receivedAtIso,
        receivedAtIso,
        mappedAddress.id
      );
      await touchUserInboxSignal(mappedAddress.user_id, {
        lastInboundAt: receivedAtIso,
        lastSubjectPreview: subject || null
      });
      await recordAnalyticsEvent(db, {
        eventName: ANALYTICS_EVENT_NAMES.FORWARDING_COMPLETE,
        userId: mappedAddress.user_id,
        path: '/app',
        source: 'product',
        occurredAt: receivedAtIso,
        idempotencyKey: `forwarding_complete:${mappedAddress.user_id}`,
        metadata: {
          inbound_address_id: mappedAddress.id,
          trigger: 'setup_test_email'
        }
      });
      await recordInboundWebhookEvent({
        provider,
        recipientEmail,
        mappedAddress,
        addressStatus: mappedAddressStatus,
        reason: 'setup_test_email_received',
        subject,
        receivedAt
      });
      logInfo('setup_test_email_received', {
        provider,
        userId: mappedAddress.user_id,
        inboundAddressId: mappedAddress.id,
        recipientEmail
      });
      logInfo('setup_completed_from_test_email', {
        provider,
        userId: mappedAddress.user_id,
        inboundAddressId: mappedAddress.id
      });
      return res.status(200).json({
        ok: true,
        ignored: true,
        reason: 'setup_test_email_received'
      });
    }

    const dedupeBySha = await dbTimed(async () => {
      const rowOrPromise = db
        .prepare(
          `SELECT id
           FROM inbound_messages
           WHERE sha256 = ?
           LIMIT 1`
        )
        .get(sha256);
      return rowOrPromise && typeof rowOrPromise.then === 'function' ? await rowOrPromise : rowOrPromise;
    });
    if (dedupeBySha) {
      logInfo('inbound.deduped', {
        provider,
        userId: mappedAddress.user_id,
        reason: 'sha256',
        inboundMessageId: dedupeBySha.id
      });
      return res.status(200).json({ ok: true, deduped: true });
    }

    const processingInboundUsage = await Promise.resolve(
      applyInboundEmailReceiptUsage(db, {
        userId: mappedAddress.user_id,
        countable: true
      })
    );
    const processingInboundCap = processingInboundUsage?.cap || null;
    const processingInboundOverCap = Boolean(processingInboundCap?.overCap);
    const processingInboundUsageCount = Number(processingInboundCap?.usage || 0);
    const processingInboundLimitCount = Number(processingInboundCap?.limit || 0);
    const processingInboundSoftThreshold =
      processingInboundLimitCount > 0 ? Math.ceil(processingInboundLimitCount * 0.7) : 0;
    const processingInboundStrongThreshold =
      processingInboundLimitCount > 0 ? Math.ceil(processingInboundLimitCount * 0.9) : 0;
    const forwardingFairUse = resolveForwardingFairUseStatus({
      planTier: processingInboundUsage?.plan?.planTier || 'free',
      billingPlan: processingInboundUsage?.plan?.billingPlan || null,
      inboundUsage: processingInboundUsageCount,
      inboundRelevant: processingInboundUsage?.plan?.inboundRelevant || 0,
      inboundDroppedIrrelevant: processingInboundUsage?.plan?.inboundDroppedIrrelevant || 0,
      inboundDroppedOverCap: processingInboundUsage?.plan?.inboundDroppedOverCap || 0
    });

    if (!processingInboundOverCap && processingInboundLimitCount > 0) {
      if (processingInboundUsageCount === processingInboundSoftThreshold) {
        logInfo('inbound.processing_cap.warning_70', {
          provider,
          userId: mappedAddress.user_id,
          usage: processingInboundUsageCount,
          limit: processingInboundLimitCount
        });
      } else if (processingInboundUsageCount === processingInboundStrongThreshold) {
        logWarn('inbound.processing_cap.warning_90', {
          provider,
          userId: mappedAddress.user_id,
          usage: processingInboundUsageCount,
          limit: processingInboundLimitCount
        });
      }
    }

    if (
      !processingInboundOverCap &&
      forwardingFairUse.status !== 'healthy' &&
      processingInboundUsageCount >= 100 &&
      processingInboundUsageCount % 100 === 0
    ) {
      logWarn('inbound.forwarding_filter.review_recommended', {
        provider,
        userId: mappedAddress.user_id,
        status: forwardingFairUse.status,
        reason: forwardingFairUse.reason,
        inbound_usage: processingInboundUsageCount,
        inbound_relevant: Number(processingInboundUsage?.plan?.inboundRelevant || 0),
        relevance_rate: forwardingFairUse.relevanceRate
      });
    }

    if (processingInboundOverCap) {
      await Promise.resolve(
        applyInboundOutcomeUsage(db, {
          userId: mappedAddress.user_id,
          dropped: true,
          dropReason: 'processing_cap'
        })
      );

      const usage = processingInboundUsageCount;
      const limit = processingInboundLimitCount;
      const relevant = Number(processingInboundUsage?.plan?.inboundRelevant || 0);
      const relevanceRatio = usage > 0 ? relevant / usage : null;

      logWarn('inbound.processing_cap.reached', {
        provider,
        userId: mappedAddress.user_id,
        inboundAddressId: mappedAddress.id,
        recipientEmail,
        usage,
        limit
      });
      await recordInboundWebhookEvent({
        provider,
        recipientEmail,
        mappedAddress,
        addressStatus: mappedAddressStatus,
        reason: 'processing_cap_reached',
        subject,
        receivedAt
      });

      if (usage >= 100 && Number.isFinite(relevanceRatio) && relevanceRatio < 0.2) {
        logWarn('inbound.anomaly.low_relevance_ratio', {
          provider,
          userId: mappedAddress.user_id,
          inbound_usage: usage,
          inbound_relevant: relevant,
          relevance_ratio: Number(relevanceRatio.toFixed(4)),
          dropped_over_cap: Number(processingInboundUsage?.plan?.inboundDroppedOverCap || 0)
        });
      }

      return res.status(200).json({
        ok: true,
        ignored: true,
        reason: 'processing_cap_reached'
      });
    }

    await recordInboundWebhookEvent({
      provider,
      recipientEmail,
      mappedAddress,
      addressStatus: mappedAddressStatus,
      reason: 'accepted',
      subject,
      receivedAt
    });

    const inboundReceivedAt = nowIso();
    await dbTimed(async () => {
      const runRes = db
        .prepare(
          gmailVerification.detected
            ? 'UPDATE inbound_addresses SET last_received_at = ? WHERE id = ?'
            : 'UPDATE inbound_addresses SET last_received_at = ?, forwarding_active_at = COALESCE(forwarding_active_at, ?) WHERE id = ?'
        )
        .run(
          ...(gmailVerification.detected
            ? [inboundReceivedAt, mappedAddress.id]
            : [inboundReceivedAt, inboundReceivedAt, mappedAddress.id])
        );
      if (runRes && typeof runRes.then === 'function') {
        await runRes;
      }
    });
    await touchUserInboxSignal(mappedAddress.user_id, {
      lastInboundAt: inboundReceivedAt,
      lastSubjectPreview: subject || null
    });
    if (!gmailVerification.detected) {
      await recordAnalyticsEvent(db, {
        eventName: ANALYTICS_EVENT_NAMES.FORWARDING_COMPLETE,
        userId: mappedAddress.user_id,
        path: '/app',
        source: 'product',
        occurredAt: inboundReceivedAt,
        idempotencyKey: `forwarding_complete:${mappedAddress.user_id}`,
        metadata: {
          inbound_address_id: mappedAddress.id,
          trigger: 'first_forwarded_email'
        }
      });
    }

    const inboundMessageId = crypto.randomUUID();
    const createdAt = nowIso();
    const rawPayload = db && db.isAsync ? payload : JSON.stringify(payload);

    try {
      await dbTimed(async () => {
        const runRes = db
          .prepare(
            `INSERT INTO inbound_messages
             (id, user_id, inbound_address_id, provider, provider_message_id, message_id_header,
              subject, from_email, to_email, received_at, body_text, body_html, raw_payload, sha256, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            inboundMessageId,
            mappedAddress.user_id,
            mappedAddress.id,
            provider,
            providerMessageId || null,
            messageIdHeader || null,
            subject,
            fromEmail || null,
            recipientEmail,
            receivedAt,
            bodyText || null,
            bodyHtml,
            rawPayload,
            sha256,
            createdAt
          );
        if (runRes && typeof runRes.then === 'function') {
          await runRes;
        }
      });
    } catch (insertErr) {
      if (isUniqueConstraintError(insertErr)) {
        logInfo('inbound.deduped', {
          provider,
          userId: mappedAddress.user_id,
          reason: 'unique_constraint',
          sha256Prefix: sha256.slice(0, 12)
        });
        return res.status(200).json({ ok: true, deduped: true });
      }
      throw insertErr;
    }

    logInfo('inbound.persisted', {
      provider,
      inboundMessageId,
      userId: mappedAddress.user_id,
      inboundAddressId: mappedAddress.id,
      subjectLength: subject ? subject.length : 0,
      bodyTextLength: bodyText.length,
      bodyHtmlLength: bodyHtml ? bodyHtml.length : 0,
      sha256Prefix: sha256.slice(0, 12),
      inboundUsage: Number(processingInboundCap?.usage || 0),
      inboundLimit: Number(processingInboundCap?.limit || 0)
    });

    await upsertUserInboxSignalIncrement(mappedAddress.user_id, {
      lastInboundAt: inboundReceivedAt,
      lastSubjectPreview: subject || null
    });

    logInfo('inbound.queued', {
      provider,
      inboundMessageId,
      userId: mappedAddress.user_id
    });

    return res.status(200).json({
      ok: true,
      inbound_message_id: inboundMessageId,
      deduped: false
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.postmark');
    }
    logError('inbound.failed', {
      provider,
      code: err && err.code ? String(err.code) : null,
      detail: err && err.message ? String(err.message).slice(0, 240) : String(err),
      recipientEmail: recipientEmail || null,
      providerMessageIdHash: hashSampleId(providerMessageId),
      messageIdHeaderHash: hashSampleId(messageIdHeader),
      sha256Prefix: sha256.slice(0, 12)
    });
    return res.status(500).json({ error: 'INBOUND_FAILED' });
  }
});

app.use('/api/resume-curator', resumeCuratorRouter);

app.get('/api/auth/session', (req, res) => {
  if (!req.user) {
    return res.status(401).json({ error: 'NO_SESSION' });
  }
  return res.json({ user: toSessionUserPayload(req.user) });
});

app.post('/api/auth/login', authIpLimiter, authEmailLimiter, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const password = req.body.password ? String(req.body.password) : '';
    if (!email) {
      return res.status(400).json({ error: 'EMAIL_REQUIRED' });
    }
    if (!password) {
      return res.status(400).json({ error: 'PASSWORD_REQUIRED' });
    }

    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
    }
    if (!user.password_hash && user.auth_provider === 'google') {
      return res
        .status(400)
        .json({ error: "This account was created with Google. Use 'Continue with Google' or set a password." });
    }
    if (!user.password_hash) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
    }
    if (!verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
    }

    const existingToken = req.cookies[SESSION_COOKIE];
    if (existingToken) {
      await deleteSession(existingToken);
    }

    const session = await createSession(user.id);
    setSessionCookie(res, session.token);
    clearCsrfCookie(res);

    return res.json({
      user: toSessionUserPayload(user)
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'auth.login');
    }
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('login failed', err);
    }
    return res.status(500).json({ error: err.code || 'LOGIN_FAILED' });
  }
});

app.post('/api/auth/signup', authIpLimiter, authEmailLimiter, async (req, res) => {
  const email = normalizeEmail(req.body.email);
  const name = req.body.name ? String(req.body.name).trim() : null;
  const password = req.body.password ? String(req.body.password) : '';
  const inboxValidation = validateInboxUsername(req.body.inbox_username, { allowEmpty: true });

  // Validation must short-circuit before any session logic runs
  if (!email) {
    return res.status(400).json({ error: 'EMAIL_REQUIRED' });
  }
  if (!password) {
    return res.status(400).json({ error: 'PASSWORD_REQUIRED' });
  }
  if (!isPasswordValid(password)) {
    return res.status(400).json({ error: 'PASSWORD_TOO_SHORT', minLength: PASSWORD_MIN_LENGTH });
  }
  if (!inboxValidation.ok) {
    return res.status(400).json({ error: inboxValidation.code || 'INBOX_USERNAME_INVALID' });
  }

  try {
    let user = await getUserByEmail(email);
    const inboxUsername = inboxValidation.value;
    if (inboxUsername) {
      const currentUsername = normalizeInboxUsername(user?.inbox_username);
      if (currentUsername && currentUsername !== inboxUsername) {
        return res.status(409).json({ error: 'INBOX_USERNAME_IMMUTABLE' });
      }

      const availability = await checkInboxUsernameAvailability(inboxUsername, {
        excludeUserId: user?.id || null
      });
      if (!availability.available) {
        return res.status(409).json({
          error: availability.error || 'INBOX_USERNAME_TAKEN',
          suggestions: Array.isArray(availability.suggestions) ? availability.suggestions : []
        });
      }
    }
    const passwordHash = hashPassword(password);

    if (user) {
      if (user.password_hash) {
        return res.status(409).json({ error: 'ACCOUNT_EXISTS' });
      }
      const updates = {
        password_hash: passwordHash,
        auth_provider: mergeAuthProvider(user.auth_provider, 'password')
      };
      if (!user.name && name) {
        updates.name = name;
      }
      if (inboxUsername && (!user.inbox_username || normalizeInboxUsername(user.inbox_username) !== inboxUsername)) {
        updates.inbox_username = inboxUsername;
      }
      await updateUser(user.id, updates);
      user = await getUserById(user.id);
    } else {
      user = await createUser({
        email,
        name,
        passwordHash,
        authProvider: 'password',
        inboxUsername
      });
    }

    if (!user || !user.id) {
      return res.status(500).json({ error: 'AUTH_USER_ID_MISSING' });
    }

    const existingToken = req.cookies[SESSION_COOKIE];
    if (existingToken) {
      await deleteSession(existingToken);
    }

    const session = await createSession(user.id);
    setSessionCookie(res, session.token);
    clearCsrfCookie(res);

    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.debug('[auth] created user id:', user.id);
    }

    await recordAnalyticsEvent(db, {
      eventName: ANALYTICS_EVENT_NAMES.SIGNUP,
      userId: user.id,
      path: '/app',
      source: 'product',
      idempotencyKey: `signup:${user.id}`,
      metadata: {
        auth_provider: user.auth_provider || 'password',
        inbox_mode: resolveInboxModeForUser(user)
      }
    });

    return res.json({
      ok: true,
      user: toSessionUserPayload(user)
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'auth.signup');
    }
    if (isUniqueConstraintError(err) && /inbox_username/i.test(String(err?.message || ''))) {
      return res.status(409).json({ error: 'INBOX_USERNAME_TAKEN' });
    }
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('signup failed', err);
    }
    return res.status(500).json({ error: err.code || 'SIGNUP_FAILED' });
  }
});

app.get('/api/inbound/username/availability', authIpLimiter, async (req, res) => {
  try {
    const availability = await checkInboxUsernameAvailability(req.query.username, {
      excludeUserId: req.user?.id || null
    });
    return res.json(availability);
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.username_availability');
    }
    logError('inbound.username_availability.failed', {
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOX_USERNAME_AVAILABILITY_FAILED' });
  }
});

app.get('/api/auth/google/start', authIpLimiter, (req, res) => {
  const oAuthClient = getGoogleOAuthClient();
  const authConfig = getGoogleAuthConfig();
  if (!oAuthClient || !authConfig) {
    return res.redirect(getWebAuthErrorRedirect('GOOGLE_NOT_CONFIGURED'));
  }
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(GOOGLE_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || isProd(),
    maxAge: GOOGLE_STATE_TTL_MS,
    ...cookieDomainOptions()
  });
  if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
    logInfo('google.oauth.scopes_requested', {
      scopes: GOOGLE_SIGNIN_SCOPES
    });
    // eslint-disable-next-line no-console
    console.debug('[google-auth] start', {
      redirect_uri: authConfig.redirectUri,
      scopes: GOOGLE_SIGNIN_SCOPES,
      app_domain: WEB_BASE_URL
    });
  }
  const url = getGoogleAuthUrl(oAuthClient, state, {
    accessType: 'online',
    prompt: 'select_account'
  });
  return res.redirect(url);
});

app.get('/api/auth/google/callback', authIpLimiter, async (req, res) => {
  const oAuthClient = getGoogleOAuthClient();
  if (!oAuthClient) {
    return res.redirect(getWebAuthErrorRedirect('GOOGLE_NOT_CONFIGURED'));
  }

  const state = String(req.query.state || '');
  const storedState = req.cookies[GOOGLE_STATE_COOKIE];
  if (!state || !storedState || state !== storedState) {
    clearOAuthStateCookie(res, GOOGLE_STATE_COOKIE);
    return res.redirect(getWebAuthErrorRedirect('OAUTH_STATE_INVALID'));
  }
  clearOAuthStateCookie(res, GOOGLE_STATE_COOKIE);

  let profile = null;
  if (process.env.NODE_ENV === 'test' && req.query.test_email) {
    profile = {
      email: String(req.query.test_email),
      emailVerified: true,
      name: req.query.test_name ? String(req.query.test_name) : null
    };
  } else {
    const code = req.query.code;
    if (!code) {
      return res.redirect(getWebAuthErrorRedirect('OAUTH_CODE_MISSING'));
    }
    try {
      const result = await getGoogleProfileFromCode(oAuthClient, code);
      profile = result || null;
    } catch (err) {
      logError('google-auth.verify-failed', {
        code: err && err.code ? String(err.code) : null,
        message: err && err.message ? String(err.message) : String(err)
      });
      return res.redirect(getWebAuthErrorRedirect('GOOGLE_AUTH_VERIFY_FAILED'));
    }
  }

  if (!profile?.email || !profile.emailVerified) {
    return res.redirect(getWebAuthErrorRedirect('GOOGLE_EMAIL_UNVERIFIED'));
  }

  const email = normalizeEmail(profile.email);
  let user = await getUserByEmail(email);
  if (!user) {
    await createUser({
      email,
      name: profile.name,
      passwordHash: null,
      authProvider: 'google'
    });
    user = await getUserByEmail(email);
  } else {
    const updates = {};
    const nextProvider = mergeAuthProvider(user.auth_provider, 'google');
    if (nextProvider !== user.auth_provider) {
      updates.auth_provider = nextProvider;
    }
    if (!user.name && profile.name) {
      updates.name = profile.name;
    }
    if (Object.keys(updates).length) {
      await updateUser(user.id, updates);
      user = await getUserById(user.id);
    }
  }

  // Guard against missing user id before session creation (dialect-safe)
  if (!user || !user.id) {
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('[auth][google] user missing after create/update', { email });
    }
    clearSessionCookie(res);
    clearCsrfCookie(res);
    if (process.env.NODE_ENV === 'test') {
      return res.status(500).json({ error: 'OAUTH_USER_CREATE_FAILED' });
    }
    return res.redirect(getWebAuthErrorRedirect('OAUTH_USER_CREATE_FAILED'));
  }

  const existingToken = req.cookies[SESSION_COOKIE];
  if (existingToken) {
    await deleteSession(existingToken);
  }

  const session = await createSession(user.id);
  setSessionCookie(res, session.token);
  clearCsrfCookie(res);
  return res.redirect(`${WEB_BASE_URL}/app`);
});

app.get('/api/auth/google/internal/start', authIpLimiter, (req, res) => {
  if (!req.user) {
    return res.redirect(getWebAuthErrorRedirect('NO_SESSION'));
  }
  if (!isInternalGmailUser(req.user)) {
    return res.redirect(getWebAuthErrorRedirect('INTERNAL_GMAIL_FORBIDDEN'));
  }
  if (!isEncryptionReady()) {
    return res.redirect(getWebAuthErrorRedirect('TOKEN_ENC_KEY_REQUIRED'));
  }
  const internalRedirectUri = resolveInternalGoogleRedirectUri(req);
  const oAuthClient = getInternalGoogleOAuthClient({ redirectUri: internalRedirectUri });
  const authConfig = getInternalGoogleAuthConfig({ redirectUri: internalRedirectUri });
  if (!oAuthClient || !authConfig) {
    return res.redirect(getWebAuthErrorRedirect('GMAIL_NOT_CONFIGURED'));
  }
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie(GOOGLE_INTERNAL_STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: isCrossSiteAuth() ? 'none' : 'lax',
    secure: isCrossSiteAuth() || isProd(),
    maxAge: GOOGLE_STATE_TTL_MS,
    ...cookieDomainOptions()
  });
  if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
    logInfo('google.internal.oauth.scopes_requested', {
      userId: req.user.id,
      scopes: INTERNAL_GMAIL_SCOPES,
      redirect_uri: authConfig.redirectUri,
      login_hint: normalizeEmail(req.user.email) || null
    });
  }
  const url = getInternalGoogleAuthUrl(oAuthClient, state, {
    accessType: 'offline',
    prompt: 'select_account consent',
    loginHint: normalizeEmail(req.user.email),
    redirectUri: authConfig.redirectUri
  });
  return res.redirect(url);
});

app.get('/api/auth/google/internal/callback', authIpLimiter, async (req, res) => {
  if (!req.user) {
    return res.redirect(getWebAuthErrorRedirect('NO_SESSION'));
  }
  if (!isInternalGmailUser(req.user)) {
    return res.redirect(getWebAuthErrorRedirect('INTERNAL_GMAIL_FORBIDDEN'));
  }
  if (!isEncryptionReady()) {
    return res.redirect(getWebAuthErrorRedirect('TOKEN_ENC_KEY_REQUIRED'));
  }

  const internalRedirectUri = resolveInternalGoogleRedirectUri(req);
  const oAuthClient = getInternalGoogleOAuthClient({ redirectUri: internalRedirectUri });
  if (!oAuthClient) {
    return res.redirect(getWebAuthErrorRedirect('GMAIL_NOT_CONFIGURED'));
  }

  const state = String(req.query.state || '');
  const storedState = req.cookies[GOOGLE_INTERNAL_STATE_COOKIE];
  if (!state || !storedState || state !== storedState) {
    clearOAuthStateCookie(res, GOOGLE_INTERNAL_STATE_COOKIE);
    return res.redirect(getWebAuthErrorRedirect('OAUTH_STATE_INVALID'));
  }
  clearOAuthStateCookie(res, GOOGLE_INTERNAL_STATE_COOKIE);

  const normalizedUserEmail = normalizeEmail(req.user.email);
  let hadStoredTokens = false;
  try {
    const existing = await getStoredTokens(db, req.user.id);
    hadStoredTokens = Boolean(existing?.refresh_token || existing?.access_token);
  } catch (err) {
    logWarn('google.internal.callback.precheck_failed', {
      userId: req.user.id,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
  }
  logInfo('google.internal.callback.received', {
    userId: req.user.id,
    connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
    has_code: Boolean(req.query.code),
    test_mode: process.env.NODE_ENV === 'test'
  });

  let exchangedTokens = null;
  let connectedEmail = null;
  let connectedEmailSource = 'unknown';
  let connectedEmailVerified = false;

  if (process.env.NODE_ENV === 'test' && req.query.test_email) {
    const testEmail = normalizeEmail(req.query.test_email);
    const skipIdToken = String(req.query.test_skip_id_token || '') === '1';
    exchangedTokens = {
      access_token: 'test-internal-access-token',
      refresh_token: 'test-internal-refresh-token',
      scope: INTERNAL_GMAIL_SCOPES.join(' '),
      expiry_date: Date.now() + 60 * 60 * 1000,
      ...(skipIdToken ? {} : { id_token: buildUnsignedTestGoogleIdToken(testEmail || normalizedUserEmail) })
    };
  } else {
    const code = req.query.code ? String(req.query.code) : '';
    if (!code) {
      return res.redirect(getWebAuthErrorRedirect('OAUTH_CODE_MISSING'));
    }
    try {
      const tokenResponse = await oAuthClient.getToken({
        code,
        redirect_uri: internalRedirectUri
      });
      exchangedTokens = tokenResponse?.tokens || null;
      if (!exchangedTokens || (!exchangedTokens.access_token && !exchangedTokens.refresh_token && !exchangedTokens.id_token)) {
        logWarn('google.internal.callback.token_exchange_empty', {
          userId: req.user.id,
          connect_mode: hadStoredTokens ? 'reconnect' : 'first_time'
        });
        return res.redirect(getWebAuthErrorRedirect('GMAIL_CONNECT_FAILED'));
      }
      logInfo('google.internal.callback.token_exchanged', {
        userId: req.user.id,
        connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
        has_access_token: Boolean(exchangedTokens.access_token),
        has_refresh_token: Boolean(exchangedTokens.refresh_token),
        has_id_token: Boolean(exchangedTokens.id_token),
        granted_scopes: sanitizeGrantedGoogleScopes(exchangedTokens.scope)
      });
    } catch (err) {
      logError('google.internal.callback.failed', {
        userId: req.user.id,
        code: err?.code || null,
        detail: err?.message ? String(err.message).slice(0, 220) : String(err)
      });
      return res.redirect(getWebAuthErrorRedirect('GMAIL_CONNECT_FAILED'));
    }
  }

  oAuthClient.setCredentials(exchangedTokens || {});

  const grantedScopeValue = String(exchangedTokens?.scope || '').trim();
  if (grantedScopeValue && !hasRequiredInternalGmailScope(grantedScopeValue)) {
    logWarn('google.internal.callback.scope_missing', {
      userId: req.user.id,
      connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
      granted_scopes: sanitizeGrantedGoogleScopes(grantedScopeValue)
    });
    return res.redirect(getWebAuthErrorRedirect('GMAIL_CONNECT_FAILED'));
  }
  if (!grantedScopeValue) {
    logWarn('google.internal.callback.scope_unreported', {
      userId: req.user.id,
      connect_mode: hadStoredTokens ? 'reconnect' : 'first_time'
    });
  }

  connectedEmail = extractEmailFromGoogleIdToken(exchangedTokens?.id_token);
  if (connectedEmail) {
    connectedEmailSource = 'id_token';
    connectedEmailVerified = true;
  } else {
    const profileLookupDisabledInTest = process.env.NODE_ENV === 'test' && String(req.query.test_profile_lookup_fail || '') === '1';
    if (!profileLookupDisabledInTest) {
      try {
        connectedEmail = await fetchConnectedEmailWithRetry(oAuthClient, {
          attempts: 2,
          retryDelayMs: 180
        });
        if (connectedEmail) {
          connectedEmailSource = 'gmail_profile';
          connectedEmailVerified = true;
        }
      } catch (err) {
        logWarn('google.internal.callback.profile_lookup_failed', {
          userId: req.user.id,
          connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
          code: err?.code || null,
          detail: err?.message ? String(err.message).slice(0, 220) : String(err)
        });
      }
    }
  }

  if (!connectedEmail) {
    connectedEmail = normalizedUserEmail;
    connectedEmailSource = 'session_fallback';
    connectedEmailVerified = false;
    logWarn('google.internal.callback.email_fallback', {
      userId: req.user.id,
      connect_mode: hadStoredTokens ? 'reconnect' : 'first_time'
    });
  }

  if (connectedEmailVerified && connectedEmail && connectedEmail !== normalizedUserEmail) {
    logWarn('google.internal.callback.account_mismatch', {
      userId: req.user.id,
      connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
      connected_email: connectedEmail,
      expected_email: normalizedUserEmail,
      source: connectedEmailSource
    });
    return res.redirect(getWebAuthErrorRedirect('GMAIL_ACCOUNT_MISMATCH'));
  }

  try {
    await upsertTokens(db, req.user.id, exchangedTokens || {}, connectedEmail || req.user.email);
    const persisted = await waitForStoredGmailTokens(req.user.id, {
      attempts: 3,
      retryDelayMs: 80
    });
    if (!persisted?.refresh_token && !persisted?.access_token) {
      logError('google.internal.tokens.persist_not_visible', {
        userId: req.user.id,
        connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
        source: connectedEmailSource
      });
      return res.redirect(getWebAuthErrorRedirect('GMAIL_CONNECT_FAILED'));
    }
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'google.internal.callback');
    }
    logError('google.internal.tokens.persist_failed', {
      userId: req.user.id,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.redirect(getWebAuthErrorRedirect('GMAIL_CONNECT_FAILED'));
  }

  logInfo('google.internal.callback.completed', {
    userId: req.user.id,
    connect_mode: hadStoredTokens ? 'reconnect' : 'first_time',
    connected_email: connectedEmail || null,
    source: connectedEmailSource
  });
  return res.redirect(getWebRedirectWithParams({ gmail_connected: '1' }));
});

app.post('/api/auth/logout', requireAuth, async (req, res) => {
  try {
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      await deleteSession(token);
      clearSessionCookie(res);
    }
    return res.json({ ok: true });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'auth.logout');
    }
    logError('auth.logout.failed', buildDbUnavailableMeta(err, 'auth.logout'));
    return res.status(500).json({ error: 'LOGOUT_FAILED' });
  }
});

app.post('/api/account/password', requireAuth, async (req, res) => {
  try {
    const currentPassword = req.body?.currentPassword ? String(req.body.currentPassword) : '';
    const newPassword = req.body?.newPassword ? String(req.body.newPassword) : '';
    const hasPassword = Boolean(req.user?.password_hash);

    if (!newPassword || !isPasswordValid(newPassword)) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', minLength: PASSWORD_MIN_LENGTH });
    }

    if (hasPassword) {
      if (!currentPassword) {
        return res.status(400).json({ error: 'VALIDATION_ERROR' });
      }
      if (!verifyPassword(currentPassword, req.user.password_hash)) {
        return res.status(401).json({ error: 'INVALID_CURRENT_PASSWORD' });
      }
    }

    await updateUser(req.user.id, {
      password_hash: hashPassword(newPassword),
      auth_provider: mergeAuthProvider(req.user.auth_provider, 'password')
    });

    // Recommended: revoke other sessions for this user (keep current session token).
    const keepToken = req.session?.id || null;
    const revokeRes = keepToken
      ? db.prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?').run(req.user.id, keepToken)
      : db.prepare('DELETE FROM sessions WHERE user_id = ?').run(req.user.id);
    if (revokeRes && typeof revokeRes.then === 'function') {
      await revokeRes;
    }

    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.debug('[account] password updated', { userId: req.user.id, hadPassword: hasPassword });
    }

    return res.json({ ok: true });
  } catch (err) {
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      logError('password update failed', {
        error: err && err.message ? err.message : String(err)
      });
    }
    return res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

app.post('/api/account/inbox-username', requireAuth, async (req, res) => {
  const validation = validateInboxUsername(req.body?.inbox_username, { allowEmpty: false });
  if (!validation.ok) {
    return res.status(400).json({ error: validation.code || 'INBOX_USERNAME_INVALID' });
  }

  try {
    const desiredUsername = validation.value;
    const user = await getUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'USER_NOT_FOUND' });
    }

    const currentUsername = normalizeInboxUsername(user.inbox_username);
    if (currentUsername !== desiredUsername) {
      const availability = await checkInboxUsernameAvailability(desiredUsername, {
        excludeUserId: req.user.id
      });
      if (!availability.available) {
        return res.status(409).json({
          error: availability.error || 'INBOX_USERNAME_TAKEN',
          suggestions: Array.isArray(availability.suggestions) ? availability.suggestions : []
        });
      }
    }

    const inboundDomain = String(process.env.INBOUND_DOMAIN || '')
      .trim()
      .toLowerCase()
      .replace(/^@+/, '');
    await rotateInboundAddress(db, req.user.id, {
      inboundDomain,
      preferredLocal: desiredUsername,
      allowFallbackRandom: false
    });
    if (currentUsername !== desiredUsername) {
      await updateUser(req.user.id, { inbox_username: desiredUsername });
    }

    const updatedUser = await getUserById(req.user.id);
    const inboundStatus = await buildInboundAddressStatus(req.user.id, { ensureAddress: true });

    return res.json({
      ok: true,
      user: toSessionUserPayload(updatedUser),
      inbound_status: inboundStatus
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'account.inbox_username');
    }
    if (isUniqueConstraintError(err) && /inbox_username/i.test(String(err?.message || ''))) {
      return res.status(409).json({ error: 'INBOX_USERNAME_TAKEN' });
    }
    if (err?.code === 'INBOUND_ADDRESS_LOCAL_CONFLICT') {
      return res.status(409).json({ error: 'INBOX_USERNAME_TAKEN' });
    }
    if (err?.code === 'INBOUND_DOMAIN_REQUIRED') {
      return res.status(503).json({ error: 'INBOUND_NOT_CONFIGURED' });
    }
    logError('account.inbox_username.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOX_USERNAME_UPDATE_FAILED' });
  }
});

// Return fresh plan/usage summary
app.get('/api/account/plan', requireAuth, async (req, res) => {
  try {
    const userRow = await getUserById(req.user.id);
    if (!userRow) {
      return res.status(404).json({ error: 'USER_NOT_FOUND' });
    }
    const planState = await Promise.resolve(ensurePlanState(db, req.user.id));
    const normalizedTier = String(planState.planTier || 'free').toLowerCase();
    const isFreeTier = normalizedTier === 'free';
    const globalCap = process.env.GLOBAL_TRACKED_EMAIL_CAP
      ? Number(process.env.GLOBAL_TRACKED_EMAIL_CAP)
      : null;
    let globalUsage = null;
    if (globalCap) {
      const row = db
        .prepare(
          `SELECT SUM(tracked_email_count_current_month) AS total FROM users WHERE tracked_email_month_bucket = ?`
        )
        .get(planState.bucket);
      globalUsage = Number(row?.total || 0);
    }
    const limit = planState.limit == null
      ? resolvePlanLimit(planState.planTier, null, planState.billingPlan)
      : planState.limit;
    const usage = planState.usage || 0;
    const subscriptionStatus =
      normalizeSubscriptionStatus(userRow.subscription_status) ||
      (String(planState.billingType || '').toLowerCase() === BILLING_TYPES.SUBSCRIPTION ? 'active' : null);
    const currentPeriodEnd = userRow.current_period_end || null;
    const cancelAtPeriodEnd = normalizeDbBool(userRow.cancel_at_period_end);
    const inboundLimit = planState.inboundLimit == null
      ? resolveInboundLimit(planState.planTier, null, planState.billingPlan)
      : planState.inboundLimit;
    const inboundUsage = Number(planState.inboundUsage || 0);
    const inboundRelevant = Number(planState.inboundRelevant || 0);
    const inboundDropped = Number(planState.inboundDropped || 0);
    const inboundDroppedIrrelevant = Number(planState.inboundDroppedIrrelevant || 0);
    const inboundDroppedOverCap = Number(planState.inboundDroppedOverCap || 0);
    const fairUseThresholds = resolveForwardingFairUseThresholds();
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);
    const dailyInboundRow = await dbGet(
      `SELECT COUNT(*) AS count
         FROM inbound_messages
        WHERE user_id = ?
          AND received_at >= ?`,
      req.user.id,
      todayStart.toISOString()
    );
    const dailyInboundUsage = Number(dailyInboundRow?.count || 0);
    const forwardingFairUse = resolveForwardingFairUseStatus({
      planTier: planState.planTier,
      billingPlan: planState.billingPlan,
      inboundUsage,
      inboundRelevant,
      inboundDroppedIrrelevant,
      inboundDroppedOverCap,
      dailyInboundUsage,
      thresholds: fairUseThresholds
    });
    const inboundWarningSoftThreshold = isFreeTier
      ? inboundLimit > 0
        ? Math.ceil(inboundLimit * 0.7)
        : 0
      : fairUseThresholds.paidWarningThreshold;
    const inboundWarningStrongThreshold = isFreeTier
      ? inboundLimit > 0
        ? Math.ceil(inboundLimit * 0.9)
        : 0
      : fairUseThresholds.paidReviewThreshold;
    const inboundUsageRatio = inboundLimit > 0 ? inboundUsage / inboundLimit : 0;
    const inboundWarningLevel =
      isFreeTier
        ? inboundLimit > 0 && inboundUsage >= inboundWarningStrongThreshold
          ? 'strong'
          : inboundLimit > 0 && inboundUsage >= inboundWarningSoftThreshold
            ? 'soft'
            : 'none'
        : forwardingFairUse.level;
    const nearLimitThresholdCount = limit > 0 ? Math.ceil(limit * PLAN_NEAR_LIMIT_THRESHOLD) : 0;
    const nearLimit = isFreeTier && limit > 0 ? usage >= nearLimitThresholdCount && usage < limit : false;
    const atLimit = isFreeTier && limit > 0 ? usage >= limit : false;
    const processingInboundOverCap = inboundLimit > 0 ? inboundUsage > inboundLimit : false;
    const planExpiresAt = planState.planExpiresAt || null;
    const oneTimeActive =
      String(planState.billingType || '').toLowerCase() === BILLING_TYPES.ONE_TIME &&
      Boolean(planExpiresAt) &&
      Number.isFinite(new Date(planExpiresAt).getTime()) &&
      new Date(planExpiresAt).getTime() > Date.now();
    const response = {
      plan_tier: planState.planTier,
      plan_status: planState.planStatus,
      billing_plan: planState.billingPlan || (normalizedTier === 'pro' ? BILLING_OPTIONS.PRO_MONTHLY : 'free'),
      billing_type: planState.billingType || BILLING_TYPES.NONE,
      plan_expires_at: planExpiresAt,
      billing_failure_state: planState.billingFailureState || null,
      subscription_status: subscriptionStatus,
      current_period_end: currentPeriodEnd,
      cancel_at_period_end: cancelAtPeriodEnd,
      job_search_plan_active: oneTimeActive,
      monthly_tracked_email_limit: limit,
      tracked_email_count_current_month: usage,
      tracked_email_month_bucket: planState.bucket,
      monthly_inbound_email_limit: inboundLimit,
      inbound_email_count_current_month: inboundUsage,
      inbound_email_month_bucket: planState.inboundBucket || planState.bucket,
      inbound_email_relevant_count_current_month: inboundRelevant,
      inbound_email_dropped_count_current_month: inboundDropped,
      inbound_email_dropped_irrelevant_count_current_month: inboundDroppedIrrelevant,
      inbound_email_dropped_over_cap_count_current_month: inboundDroppedOverCap,
      inbound_warning_level: inboundWarningLevel,
      inbound_warning_soft_threshold: inboundWarningSoftThreshold,
      inbound_warning_strong_threshold: inboundWarningStrongThreshold,
      inbound_usage_ratio: Number.isFinite(inboundUsageRatio) ? Number(inboundUsageRatio.toFixed(4)) : 0,
      forwarding_filter_status: forwardingFairUse.status,
      forwarding_filter_status_level: forwardingFairUse.level,
      forwarding_filter_status_label: forwardingFairUse.label,
      forwarding_filter_status_detail: forwardingFairUse.detail,
      forwarding_filter_status_reason: forwardingFairUse.reason,
      forwarding_relevance_rate: forwardingFairUse.relevanceRate,
      forwarding_daily_count: dailyInboundUsage,
      forwarding_fair_use_thresholds: forwardingFairUse.thresholds,
      processing_inbound_over_cap: processingInboundOverCap,
      raw_inbound_over_cap: processingInboundOverCap,
      near_limit: nearLimit,
      at_limit: atLimit,
      near_limit_threshold: PLAN_NEAR_LIMIT_THRESHOLD,
      near_limit_threshold_count: nearLimitThresholdCount,
      global_cap: globalCap,
      global_usage: globalUsage,
      global_blocked: Boolean(globalCap && globalUsage >= globalCap && isFreeTier)
    };
    return res.json(response);
  } catch (err) {
    logError('plan.summary.failed', { userId: req.user?.id || null, error: err?.message || String(err) });
    return res.status(500).json({ error: 'PLAN_SUMMARY_FAILED' });
  }
});

app.get('/api/billing/status', requireAuth, async (req, res) => {
  try {
    const config = getStripeBillingConfig();
    const planState = await Promise.resolve(ensurePlanState(db, req.user.id));
    const userRow = await getUserById(req.user.id);
    return res.json({
      configured: isStripeCheckoutConfigured(config),
      checkout_enabled: isStripeCheckoutConfigured(config),
      webhook_enabled: isStripeWebhookConfigured(config),
      publishable_key: config.publishableKey || null,
      plan_tier: planState.planTier || 'free',
      plan_status: planState.planStatus || 'active',
      billing_plan: planState.billingPlan || null,
      billing_type: planState.billingType || null,
      plan_expires_at: planState.planExpiresAt || null,
      subscription_status: normalizeSubscriptionStatus(userRow?.subscription_status),
      current_period_end: userRow?.current_period_end || null,
      cancel_at_period_end: normalizeDbBool(userRow?.cancel_at_period_end)
    });
  } catch (err) {
    logError('billing.status.failed', { userId: req.user?.id || null, error: err?.message || String(err) });
    return res.status(500).json({ error: 'BILLING_STATUS_FAILED' });
  }
});

async function createCheckoutSessionHandler(req, res) {
  try {
    const config = getStripeBillingConfig();
    if (!isStripeCheckoutConfigured(config)) {
      return res.status(503).json({ error: 'BILLING_NOT_CONFIGURED' });
    }
    const requestedPlan =
      req.body?.plan ||
      req.body?.plan_key ||
      req.body?.billing_option ||
      req.body?.billingOption ||
      BILLING_OPTIONS.PRO_MONTHLY;
    const planConfig = getCheckoutPlanConfig(requestedPlan, process.env);
    if (!planConfig) {
      return res.status(400).json({ error: 'UNSUPPORTED_BILLING_PLAN' });
    }
    if (!planConfig.priceId) {
      return res.status(503).json({ error: 'BILLING_PRICE_NOT_CONFIGURED' });
    }

    const user = await getUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'USER_NOT_FOUND' });
    }

    const successUrl = `${buildBillingRedirectUrl({ billing: 'success' })}#dashboard`;
    const cancelUrl = `${buildBillingRedirectUrl({ billing: 'cancel' })}#dashboard`;

    const checkoutSession = await createCheckoutSession({
      stripeSecretKey: config.secretKey,
      planKey: planConfig.planKey,
      mode: planConfig.mode,
      priceId: planConfig.priceId,
      userId: user.id,
      userEmail: user.email,
      stripeCustomerId: user.stripe_customer_id || null,
      successUrl,
      cancelUrl
    });

    if (!checkoutSession?.url) {
      logError('billing.checkout.missing_url', {
        userId: req.user?.id || null,
        planKey: planConfig.planKey,
        sessionId: checkoutSession?.id || null
      });
      return res.status(502).json({ error: 'BILLING_CHECKOUT_URL_MISSING' });
    }

    return res.json({
      ok: true,
      checkout_url: checkoutSession.url,
      checkout_session_id: checkoutSession.id || null,
      plan_key: planConfig.planKey
    });
  } catch (err) {
    logError('billing.checkout.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      status: err?.status || null,
      detail: err?.message ? String(err.message).slice(0, 240) : String(err)
    });
    if (String(err?.code || '').startsWith('STRIPE_')) {
      return res.status(502).json({ error: 'BILLING_PROVIDER_ERROR' });
    }
    return res.status(500).json({ error: 'BILLING_CHECKOUT_FAILED' });
  }
}

app.post('/api/billing/create-checkout-session', requireAuth, createCheckoutSessionHandler);

// Backward-compatible alias used by older frontend builds.
app.post('/api/account/plan/upgrade', requireAuth, createCheckoutSessionHandler);

app.post('/api/billing/cancel-subscription', requireAuth, async (req, res) => {
  try {
    const config = getStripeBillingConfig();
    if (!config.secretKey) {
      return res.status(503).json({ error: 'BILLING_NOT_CONFIGURED' });
    }

    const user = await getUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ error: 'USER_NOT_FOUND' });
    }

    const billingType = String(user.billing_type || '').toLowerCase();
    const billingPlan = String(user.billing_plan || '').toLowerCase();
    const isMonthlySubscription =
      billingType === BILLING_TYPES.SUBSCRIPTION || billingPlan === BILLING_OPTIONS.PRO_MONTHLY;
    if (!isMonthlySubscription) {
      return res.status(400).json({ error: 'SUBSCRIPTION_NOT_CANCELLABLE' });
    }
    if (!user.stripe_subscription_id) {
      return res.status(409).json({ error: 'SUBSCRIPTION_REFERENCE_MISSING' });
    }

    if (normalizeDbBool(user.cancel_at_period_end)) {
      return res.json({
        ok: true,
        already_scheduled: true,
        subscription_status: normalizeSubscriptionStatus(user.subscription_status),
        cancel_at_period_end: true,
        current_period_end: user.current_period_end || null
      });
    }

    const subscription = await updateStripeSubscription({
      stripeSecretKey: config.secretKey,
      subscriptionId: user.stripe_subscription_id,
      cancelAtPeriodEnd: true
    });
    const snapshot = toSubscriptionSnapshot(subscription);
    await runPrepared(
      db,
      `UPDATE users
          SET subscription_status = COALESCE(?, subscription_status),
              current_period_end = COALESCE(?, current_period_end),
              cancel_at_period_end = ?,
              stripe_customer_id = COALESCE(?, stripe_customer_id),
              stripe_subscription_id = COALESCE(?, stripe_subscription_id),
              updated_at = ?
        WHERE id = ?`,
      [
        snapshot.status,
        snapshot.currentPeriodEnd || null,
        boolBind(db, snapshot.cancelAtPeriodEnd),
        subscription?.customer ? String(subscription.customer) : null,
        subscription?.id ? String(subscription.id) : null,
        nowIso(),
        user.id
      ],
      'run'
    );

    return res.json({
      ok: true,
      subscription_status: snapshot.status,
      cancel_at_period_end: snapshot.cancelAtPeriodEnd,
      current_period_end: snapshot.currentPeriodEnd || null
    });
  } catch (err) {
    logError('billing.cancel_subscription.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      status: err?.status || null,
      detail: err?.message ? String(err.message).slice(0, 240) : String(err)
    });
    if (String(err?.code || '').startsWith('STRIPE_')) {
      return res.status(502).json({ error: 'BILLING_PROVIDER_ERROR' });
    }
    return res.status(500).json({ error: 'BILLING_CANCELLATION_FAILED' });
  }
});

app.post('/api/billing/webhook', async (req, res) => {
  const config = getStripeBillingConfig();
  if (!isStripeWebhookConfigured(config)) {
    return res.status(503).json({ error: 'BILLING_WEBHOOK_NOT_CONFIGURED' });
  }

  let event = null;
  try {
    event = constructWebhookEvent({
      rawBody: req.rawBody || '',
      signatureHeader: req.get('stripe-signature'),
      webhookSecret: config.webhookSecret
    });
  } catch (err) {
    const code = String(err?.code || '');
    const status = code.includes('SIGNATURE') ? 400 : 422;
    logWarn('billing.webhook.invalid', {
      code: code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(status).json({ error: code || 'BILLING_WEBHOOK_INVALID' });
  }

  const eventType = String(event?.type || '').toLowerCase();
  const eventId = String(event?.id || '').trim() || null;
  const eventIso = toIsoFromUnixSeconds(event?.created) || nowIso();

  try {
    if (eventType === 'checkout.session.completed') {
      const session = event?.data?.object || {};
      const metadata = session?.metadata && typeof session.metadata === 'object' ? session.metadata : {};
      const rawPlan =
        metadata.plan_key ||
        metadata.internal_plan_key ||
        metadata.billing_option ||
        metadata.plan ||
        metadata.planKey ||
        null;
      const normalizedPlan = resolveBillingPlanLabel(normalizeBillingOption(rawPlan));
      const fallbackPlan =
        session.mode === 'subscription'
          ? BILLING_OPTIONS.PRO_MONTHLY
          : session.mode === 'payment'
            ? BILLING_OPTIONS.JOB_SEARCH_PLAN
            : null;
      const planKey = normalizedPlan || fallbackPlan;

      const metadataUserId =
        metadata.user_id || metadata.userId || session.client_reference_id || null;
      const customerEmail = getCheckoutSessionCustomerEmail(session);

      let user = metadataUserId ? await getUserById(String(metadataUserId)) : null;
      if (!user && session.customer) {
        user = await getUserByStripeCustomerId(String(session.customer));
      }
      if (!user && customerEmail) {
        user = await getUserByEmail(customerEmail);
      }

      if (!user) {
        logWarn('billing.webhook.user_not_found', {
          eventType,
          eventId,
          sessionId: session.id || null,
          metadataUserId: metadataUserId || null,
          customer: session.customer || null,
          customerEmail: maskEmailForLog(customerEmail)
        });
        return res.json({ received: true, ignored: true });
      }

      if (isStaleStripeEventForUser(user, event)) {
        return res.json({ received: true, duplicate: true });
      }

      if (planKey === BILLING_OPTIONS.PRO_MONTHLY) {
        let subscriptionSnapshot = {
          status: 'active',
          currentPeriodEnd: null,
          cancelAtPeriodEnd: false
        };
        if (session.subscription && config.secretKey) {
          try {
            const stripeSubscription = await fetchStripeSubscription({
              stripeSecretKey: config.secretKey,
              subscriptionId: session.subscription
            });
            subscriptionSnapshot = toSubscriptionSnapshot(stripeSubscription);
          } catch (fetchErr) {
            logWarn('billing.webhook.subscription_fetch_failed', {
              eventId,
              subscriptionId: session.subscription,
              code: fetchErr?.code || null,
              detail: fetchErr?.message ? String(fetchErr.message).slice(0, 220) : String(fetchErr)
            });
          }
        }
        await markMonthlyPlanActive(user.id, {
          stripeCustomerId: session.customer || user.stripe_customer_id || null,
          stripeSubscriptionId: session.subscription || null,
          subscriptionStatus: subscriptionSnapshot.status || 'active',
          currentPeriodEnd: subscriptionSnapshot.currentPeriodEnd || null,
          cancelAtPeriodEnd: subscriptionSnapshot.cancelAtPeriodEnd,
          eventId,
          eventIso
        });
        await recordAnalyticsEvent(db, {
          eventName: ANALYTICS_EVENT_NAMES.SUBSCRIPTION_STARTED,
          userId: user.id,
          path: '/app',
          source: 'billing',
          occurredAt: eventIso,
          idempotencyKey: `subscription_started:${eventId || session.id || user.id}`,
          metadata: {
            plan_key: planKey,
            billing_type: BILLING_TYPES.SUBSCRIPTION,
            checkout_session_id: session.id || null,
            stripe_customer_id: session.customer || null,
            stripe_subscription_id: session.subscription || null
          }
        });
        logInfo('billing.webhook.checkout_applied', {
          eventId,
          sessionId: session.id || null,
          paymentIntent: session.payment_intent || null,
          customer: session.customer || null,
          planKey,
          userId: user.id
        });
        return res.json({ received: true, applied: true });
      }

      if (planKey === BILLING_OPTIONS.JOB_SEARCH_PLAN) {
        const expiresAt = computeJobSearchPlanExpiration({ now: eventIso, days: 90 });
        await markJobSearchPlanActive(user.id, {
          stripeCustomerId: session.customer || user.stripe_customer_id || null,
          eventId,
          eventIso,
          expiresAt
        });
        await recordAnalyticsEvent(db, {
          eventName: ANALYTICS_EVENT_NAMES.SUBSCRIPTION_STARTED,
          userId: user.id,
          path: '/app',
          source: 'billing',
          occurredAt: eventIso,
          idempotencyKey: `subscription_started:${eventId || session.id || user.id}`,
          metadata: {
            plan_key: planKey,
            billing_type: BILLING_TYPES.ONE_TIME,
            checkout_session_id: session.id || null,
            stripe_customer_id: session.customer || null,
            expires_at: expiresAt
          }
        });
        logInfo('billing.webhook.checkout_applied', {
          eventId,
          sessionId: session.id || null,
          paymentIntent: session.payment_intent || null,
          customer: session.customer || null,
          planKey,
          userId: user.id,
          expiresAt
        });
        return res.json({ received: true, applied: true });
      }

      logWarn('billing.webhook.unrecognized_checkout_plan', {
        eventId,
        eventType,
        rawPlan: rawPlan || null,
        mode: session.mode || null
      });
      return res.json({ received: true, ignored: true });
    }

    if (eventType === 'payment_intent.succeeded') {
      const paymentIntent = event?.data?.object || {};
      const metadata =
        paymentIntent?.metadata && typeof paymentIntent.metadata === 'object' ? paymentIntent.metadata : {};
      const rawPlan =
        metadata.plan_key ||
        metadata.internal_plan_key ||
        metadata.billing_option ||
        metadata.plan ||
        metadata.planKey ||
        null;
      const planKey = resolveBillingPlanLabel(normalizeBillingOption(rawPlan));
      if (planKey !== BILLING_OPTIONS.JOB_SEARCH_PLAN) {
        return res.json({ received: true, ignored: true });
      }

      const metadataUserId = metadata.user_id || metadata.userId || null;
      const customerEmail = getPaymentIntentCustomerEmail(paymentIntent);
      let user = metadataUserId ? await getUserById(String(metadataUserId)) : null;
      if (!user && paymentIntent.customer) {
        user = await getUserByStripeCustomerId(String(paymentIntent.customer));
      }
      if (!user && customerEmail) {
        user = await getUserByEmail(customerEmail);
      }

      if (!user) {
        logWarn('billing.webhook.user_not_found', {
          eventType,
          eventId,
          paymentIntent: paymentIntent.id || null,
          metadataUserId: metadataUserId || null,
          customer: paymentIntent.customer || null,
          customerEmail: maskEmailForLog(customerEmail)
        });
        return res.json({ received: true, ignored: true });
      }
      if (isStaleStripeEventForUser(user, event)) {
        return res.json({ received: true, duplicate: true });
      }

      const expiresAt = computeJobSearchPlanExpiration({ now: eventIso, days: 90 });
      await markJobSearchPlanActive(user.id, {
        stripeCustomerId: paymentIntent.customer || user.stripe_customer_id || null,
        eventId,
        eventIso,
        expiresAt
      });
      await recordAnalyticsEvent(db, {
        eventName: ANALYTICS_EVENT_NAMES.SUBSCRIPTION_STARTED,
        userId: user.id,
        path: '/app',
        source: 'billing',
        occurredAt: eventIso,
        idempotencyKey: `subscription_started:${eventId || paymentIntent.id || user.id}`,
        metadata: {
          plan_key: planKey,
          billing_type: BILLING_TYPES.ONE_TIME,
          payment_intent_id: paymentIntent.id || null,
          stripe_customer_id: paymentIntent.customer || null,
          expires_at: expiresAt
        }
      });
      logInfo('billing.webhook.payment_intent_applied', {
        eventId,
        paymentIntent: paymentIntent.id || null,
        customer: paymentIntent.customer || null,
        planKey,
        userId: user.id,
        expiresAt
      });
      return res.json({ received: true, applied: true });
    }

    if (eventType === 'customer.subscription.deleted') {
      const subscription = event?.data?.object || {};
      let user = null;
      if (subscription.id) {
        user = await getUserByStripeSubscriptionId(String(subscription.id));
      }
      if (!user && subscription.customer) {
        user = await getUserByStripeCustomerId(String(subscription.customer));
      }

      if (!user) {
        return res.json({ received: true, ignored: true });
      }
      if (isStaleStripeEventForUser(user, event)) {
        return res.json({ received: true, duplicate: true });
      }

      if (isJobSearchPlanActive(user)) {
        await runPrepared(
          db,
          `UPDATE users
             SET stripe_subscription_id = NULL,
                 subscription_status = NULL,
                 current_period_end = NULL,
                 cancel_at_period_end = ?,
                 billing_last_event_id = COALESCE(?, billing_last_event_id),
                 billing_last_event_at = COALESCE(?, billing_last_event_at),
                 updated_at = ?
           WHERE id = ?`,
          [boolBind(db, false), eventId, eventIso, nowIso(), user.id],
          'run'
        );
        return res.json({ received: true, applied: true });
      }

      await markFreePlanActive(user.id, {
        stripeCustomerId: subscription.customer || user.stripe_customer_id || null,
        eventId,
        eventIso
      });
      return res.json({ received: true, applied: true });
    }

    if (eventType === 'customer.subscription.updated') {
      const subscription = event?.data?.object || {};
      let user = null;
      if (subscription.id) {
        user = await getUserByStripeSubscriptionId(String(subscription.id));
      }
      if (!user && subscription.customer) {
        user = await getUserByStripeCustomerId(String(subscription.customer));
      }
      if (!user) {
        return res.json({ received: true, ignored: true });
      }
      if (isStaleStripeEventForUser(user, event)) {
        return res.json({ received: true, duplicate: true });
      }

      const snapshot = toSubscriptionSnapshot(subscription);
      await runPrepared(
        db,
        `UPDATE users
            SET stripe_customer_id = COALESCE(?, stripe_customer_id),
                stripe_subscription_id = COALESCE(?, stripe_subscription_id),
                subscription_status = COALESCE(?, subscription_status),
                current_period_end = COALESCE(?, current_period_end),
                cancel_at_period_end = ?,
                billing_last_event_id = COALESCE(?, billing_last_event_id),
                billing_last_event_at = COALESCE(?, billing_last_event_at),
                updated_at = ?
          WHERE id = ?`,
        [
          subscription.customer ? String(subscription.customer) : null,
          subscription.id ? String(subscription.id) : null,
          snapshot.status,
          snapshot.currentPeriodEnd || null,
          boolBind(db, snapshot.cancelAtPeriodEnd),
          eventId,
          eventIso,
          nowIso(),
          user.id
        ],
        'run'
      );
      return res.json({ received: true, applied: true });
    }

    if (eventType === 'invoice.payment_failed') {
      const invoice = event?.data?.object || {};
      let user = null;
      if (invoice.subscription) {
        user = await getUserByStripeSubscriptionId(String(invoice.subscription));
      }
      if (!user && invoice.customer) {
        user = await getUserByStripeCustomerId(String(invoice.customer));
      }

      if (!user) {
        return res.json({ received: true, ignored: true });
      }
      if (isStaleStripeEventForUser(user, event)) {
        return res.json({ received: true, duplicate: true });
      }

      const billingType = String(user.billing_type || '').toLowerCase();
      const billingPlan = String(user.billing_plan || '').toLowerCase();
      if (billingType === BILLING_TYPES.SUBSCRIPTION || billingPlan === BILLING_OPTIONS.PRO_MONTHLY) {
        await markMonthlyPaymentFailed(user.id, { eventId, eventIso });
      } else {
        await runPrepared(
          db,
          `UPDATE users
             SET billing_last_event_id = COALESCE(?, billing_last_event_id),
                 billing_last_event_at = COALESCE(?, billing_last_event_at),
                 updated_at = ?
           WHERE id = ?`,
          [eventId, eventIso, nowIso(), user.id],
          'run'
        );
      }
      return res.json({ received: true, applied: true });
    }

    return res.json({ received: true, ignored: true });
  } catch (err) {
    logError('billing.webhook.failed', {
      eventId,
      eventType,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 240) : String(err)
    });
    return res.status(500).json({ error: 'BILLING_WEBHOOK_FAILED' });
  }
});

// Dev/admin-only plan setter, gated by PLAN_ADMIN_SECRET header
app.post('/api/account/plan/dev-set', async (req, res) => {
  try {
    if (!PLAN_ADMIN_SECRET || req.headers['x-plan-admin'] !== PLAN_ADMIN_SECRET) {
      return res.status(403).json({ error: 'FORBIDDEN' });
    }
    const userId = req.body?.user_id || req.body?.userId;
    const tier = req.body?.tier || 'pro';
    const status = req.body?.status || 'active';
    if (!userId) {
      return res.status(400).json({ error: 'USER_ID_REQUIRED' });
    }
    updateUserPlan(db, { userId, tier, status });
    const refreshed = await getUserById(userId);
    return res.json({ ok: true, user: toSessionUserPayload(refreshed) });
  } catch (err) {
    logError('plan.dev_set.failed', { error: err?.message || String(err) });
    return res.status(500).json({ error: 'PLAN_SET_FAILED' });
  }
});

// Admin analytics (internal-only)
function getCurrentMonthRangeIso() {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return {
    start: start.toISOString(),
    end: end.toISOString()
  };
}

function normalizeAdminInboundRows(rows = []) {
  return (Array.isArray(rows) ? rows : rows?.rows || []).map((row) => {
    const normalized = { ...row };
    for (const key of Object.keys(normalized)) {
      if (/_count$/.test(key) || key === 'count') {
        normalized[key] = Number(normalized[key] || 0);
      }
    }
    return normalized;
  });
}

async function buildAdminInboundAbuseSummary(dbInstance, { hasInboundWebhookEvents = true } = {}) {
  if (!hasInboundWebhookEvents) {
    return {
      inbound_by_recipient: [],
      unknown_recipient_count: 0,
      over_cap_count: 0,
      disabled_address_count: 0,
      active_address_total: 0,
      disabled_or_rotated_address_total: 0,
      top_noisy_recipients_month: []
    };
  }

  const monthRange = getCurrentMonthRangeIso();
  const monthParams = [monthRange.start, monthRange.end];
  const inboundByRecipient = normalizeAdminInboundRows(
    await runPrepared(
      dbInstance,
      `SELECT COALESCE(recipient_email, '(missing recipient)') AS recipient_email,
              COUNT(*) AS count
         FROM inbound_webhook_events
        WHERE received_at >= ? AND received_at < ?
        GROUP BY COALESCE(recipient_email, '(missing recipient)')
        ORDER BY count DESC, recipient_email ASC
        LIMIT 25`,
      monthParams,
      'all'
    )
  );
  const unknownRecipientCount = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count
       FROM inbound_webhook_events
      WHERE received_at >= ? AND received_at < ?
        AND reason IN ('unknown_recipient', 'missing_recipient')`,
    monthParams
  );
  const overCapCount = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count
       FROM inbound_webhook_events
      WHERE received_at >= ? AND received_at < ?
        AND reason = 'processing_cap_reached'`,
    monthParams
  );
  const disabledAddressCount = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count
       FROM inbound_webhook_events
      WHERE received_at >= ? AND received_at < ?
        AND reason = 'inbox_address_disabled'`,
    monthParams
  );
  const activeAddressTotal = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count
       FROM inbound_addresses
      WHERE is_active = ? AND status = 'active'`,
    [boolBind(dbInstance, true)]
  );
  const disabledOrRotatedAddressTotal = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count
       FROM inbound_addresses
      WHERE status IN ('disabled', 'rotated') OR is_active = ?`,
    [boolBind(dbInstance, false)]
  );
  const topNoisyRecipients = normalizeAdminInboundRows(
    await runPrepared(
      dbInstance,
      `SELECT COALESCE(recipient_email, '(missing recipient)') AS recipient_email,
              COUNT(*) AS count,
              SUM(CASE WHEN reason IN ('unknown_recipient', 'missing_recipient') THEN 1 ELSE 0 END) AS unknown_count,
              SUM(CASE WHEN reason = 'processing_cap_reached' THEN 1 ELSE 0 END) AS over_cap_count,
              SUM(CASE WHEN reason = 'inbox_address_disabled' THEN 1 ELSE 0 END) AS disabled_count,
              MAX(received_at) AS last_received_at
         FROM inbound_webhook_events
        WHERE received_at >= ? AND received_at < ?
        GROUP BY COALESCE(recipient_email, '(missing recipient)')
        ORDER BY count DESC, disabled_count DESC, over_cap_count DESC
        LIMIT 10`,
      monthParams,
      'all'
    )
  );

  return {
    inbound_by_recipient: inboundByRecipient,
    unknown_recipient_count: unknownRecipientCount,
    over_cap_count: overCapCount,
    disabled_address_count: disabledAddressCount,
    active_address_total: activeAddressTotal,
    disabled_or_rotated_address_total: disabledOrRotatedAddressTotal,
    top_noisy_recipients_month: topNoisyRecipients
  };
}

function daysAgoIso(days) {
  const normalizedDays = Math.max(1, Math.floor(Number(days) || 1));
  return new Date(Date.now() - (normalizedDays - 1) * 24 * 60 * 60 * 1000).toISOString();
}

function toRate(numerator, denominator) {
  const top = Number(numerator || 0);
  const bottom = Number(denominator || 0);
  if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= 0) return 0;
  return Number((top / bottom).toFixed(4));
}

async function countUniquePageViewVisitors(dbInstance, cutoffIso, { hasAnalyticsEvents = true } = {}) {
  if (!hasAnalyticsEvents) return 0;
  return readCount(
    dbInstance,
    `SELECT COUNT(DISTINCT COALESCE(visitor_id, session_id, user_id, id)) AS count
       FROM analytics_events
      WHERE event_name = ?
        AND occurred_at >= ?`,
    [ANALYTICS_EVENT_NAMES.PAGE_VIEW, cutoffIso]
  );
}

async function countActiveUsersForWindow(dbInstance, cutoffIso, { hasInboundMessages = true } = {}) {
  const sources = [
    `SELECT user_id FROM email_events WHERE user_id IS NOT NULL AND created_at >= ?`,
    `SELECT user_id FROM job_applications WHERE user_id IS NOT NULL AND (created_at >= ? OR updated_at >= ?)`
  ];
  const params = [cutoffIso, cutoffIso, cutoffIso];
  if (hasInboundMessages) {
    sources.push(`SELECT user_id FROM inbound_messages WHERE user_id IS NOT NULL AND (created_at >= ? OR received_at >= ?)`);
    params.push(cutoffIso, cutoffIso);
  }
  return readCount(
    dbInstance,
    `SELECT COUNT(DISTINCT user_id) AS count FROM (${sources.join(' UNION ')}) active_users`,
    params
  );
}

async function countForwardingCompletions(
  dbInstance,
  cutoffIso,
  { hasInboundAddresses = true, hasInboundForwardingCompletionFields = true } = {}
) {
  if (!hasInboundAddresses || !hasInboundForwardingCompletionFields) return 0;
  return readCount(
    dbInstance,
    `SELECT COUNT(DISTINCT user_id) AS count
       FROM inbound_addresses
      WHERE user_id IS NOT NULL
        AND COALESCE(forwarding_active_at, setup_test_received_at, last_received_at) >= ?`,
    [cutoffIso]
  );
}

async function countPaidConversions(dbInstance, cutoffIso, { hasPlanTier = true, hasBillingFields = true, hasAnalyticsEvents = true } = {}) {
  const eventCount = hasAnalyticsEvents
    ? await readCount(
        dbInstance,
        `SELECT COUNT(DISTINCT COALESCE(user_id, visitor_id, id)) AS count
           FROM analytics_events
          WHERE event_name = ?
            AND occurred_at >= ?`,
        [ANALYTICS_EVENT_NAMES.SUBSCRIPTION_STARTED, cutoffIso]
      )
    : 0;
  const userCount =
    hasPlanTier && hasBillingFields
      ? await readCount(
          dbInstance,
          `SELECT COUNT(*) AS count
             FROM users
            WHERE lower(COALESCE(plan_tier,'free')) = 'pro'
              AND billing_last_event_at >= ?`,
          [cutoffIso]
        )
      : 0;
  return Math.max(eventCount, userCount);
}

function buildTrafficSourceCaseExpression() {
  const storedSource = "LOWER(COALESCE(source, ''))";
  const utmSource = "LOWER(COALESCE(utm_source, ''))";
  const utmMedium = "LOWER(COALESCE(utm_medium, ''))";
  const paidMedium = `REPLACE(${utmMedium}, '-', '_') IN ('cpc', 'ppc', 'paid', 'paid_search', 'search', 'sem', 'display', 'ad', 'ads')`;
  const pathValue = "LOWER(COALESCE(path, ''))";
  const referrerValue = "LOWER(COALESCE(referrer, ''))";
  const metadataValue = "LOWER(COALESCE(metadata_json, ''))";
  const knownSourceList =
    "'direct', 'google_search', 'google_ads', 'instagram', 'tiktok', 'youtube', 'linkedin', 'reddit', 'twitter'";

  return `CASE
    WHEN (${pathValue} LIKE '%gclid=%'
       OR ${pathValue} LIKE '%gbraid=%'
       OR ${pathValue} LIKE '%wbraid=%'
       OR ${pathValue} LIKE '%gad_source=%'
       OR ${metadataValue} LIKE '%"gclid"%'
       OR ${metadataValue} LIKE '%"gbraid"%'
       OR ${metadataValue} LIKE '%"wbraid"%'
       OR ${metadataValue} LIKE '%"gad_source"%') THEN 'google_ads'
    WHEN ${utmSource} <> '' THEN
      CASE
        WHEN (${utmSource} LIKE '%google%' AND ${paidMedium}) THEN 'google_ads'
        WHEN (${utmSource} IN ('instagram', 'ig') OR ${utmSource} LIKE '%instagram%') THEN 'instagram'
        WHEN (${utmSource} IN ('tiktok', 'tik_tok') OR ${utmSource} LIKE '%tiktok%') THEN 'tiktok'
        WHEN (${utmSource} IN ('youtube', 'yt') OR ${utmSource} LIKE '%youtube%') THEN 'youtube'
        WHEN (${utmSource} IN ('linkedin', 'linked_in', 'lnkd_in') OR ${utmSource} LIKE '%linkedin%') THEN 'linkedin'
        WHEN (${utmSource} LIKE '%reddit%') THEN 'reddit'
        WHEN (${utmSource} IN ('x', 'twitter', 'x_twitter', 't.co', 't_co') OR ${utmSource} LIKE '%twitter%') THEN 'twitter'
        WHEN (${utmSource} LIKE '%google%') THEN 'google_search'
        WHEN (${utmSource} = 'direct') THEN 'direct'
        ELSE 'other'
      END
    WHEN ${referrerValue} <> '' THEN
      CASE
        WHEN (${referrerValue} LIKE '%google.%') THEN 'google_search'
        WHEN (${referrerValue} LIKE '%instagram.com%') THEN 'instagram'
        WHEN (${referrerValue} LIKE '%tiktok.com%') THEN 'tiktok'
        WHEN (${referrerValue} LIKE '%youtube.com%' OR ${referrerValue} LIKE '%youtu.be%') THEN 'youtube'
        WHEN (${referrerValue} LIKE '%linkedin.com%' OR ${referrerValue} LIKE '%lnkd.in%') THEN 'linkedin'
        WHEN (${referrerValue} LIKE '%reddit.com%') THEN 'reddit'
        WHEN (${referrerValue} LIKE '%twitter.com%' OR ${referrerValue} LIKE '%x.com%' OR ${referrerValue} LIKE '%t.co%') THEN 'twitter'
        WHEN (${referrerValue} LIKE '%applictus.com%') THEN 'direct'
        WHEN (${storedSource} IN (${knownSourceList}) AND ${storedSource} <> 'other') THEN ${storedSource}
        ELSE 'other'
      END
    WHEN (${storedSource} IN (${knownSourceList}) AND ${storedSource} <> 'other') THEN ${storedSource}
    ELSE 'direct'
  END`;
}

async function buildTrafficSourceBreakdown(dbInstance, cutoffIso, { hasAnalyticsEvents = true } = {}) {
  const emptySources = TRAFFIC_SOURCE_ORDER.map((key) => ({
    source: key,
    label: normalizeTrafficSourceLabel(key),
    page_views: 0,
    visitors: 0
  }));
  if (!hasAnalyticsEvents) return { sources: emptySources, other_breakdown: [] };
  const sourceCase = buildTrafficSourceCaseExpression();
  const sourceRows = await runPrepared(
    dbInstance,
    `SELECT classified_source AS source,
            COUNT(*) AS page_views,
            COUNT(DISTINCT COALESCE(visitor_id, session_id, user_id, id)) AS visitors
       FROM (
         SELECT ${sourceCase} AS classified_source,
                visitor_id,
                session_id,
                user_id,
                id
           FROM analytics_events
          WHERE event_name = ?
            AND occurred_at >= ?
       ) classified
      GROUP BY classified_source`,
    [ANALYTICS_EVENT_NAMES.PAGE_VIEW, cutoffIso],
    'all'
  );
  const sourceTotals = new Map();
  for (const row of sourceRows || []) {
    const key = String(row.source || 'other').toLowerCase();
    sourceTotals.set(key, {
      page_views: Number(row.page_views || 0),
      visitors: Number(row.visitors || 0)
    });
  }
  const otherRows = await runPrepared(
    dbInstance,
    `SELECT MIN(COALESCE(referrer, '')) AS referrer_sample,
            MIN(COALESCE(utm_source, '')) AS utm_source,
            MIN(COALESCE(utm_medium, '')) AS utm_medium,
            COUNT(*) AS page_views,
            COUNT(DISTINCT COALESCE(visitor_id, session_id, user_id, id)) AS visitors
       FROM (
         SELECT ${sourceCase} AS classified_source,
                visitor_id,
                session_id,
                user_id,
                id,
                referrer,
                utm_source,
                utm_medium
           FROM analytics_events
          WHERE event_name = ?
            AND occurred_at >= ?
       ) classified
      WHERE classified_source = 'other'
      GROUP BY LOWER(COALESCE(referrer, '')), LOWER(COALESCE(utm_source, '')), LOWER(COALESCE(utm_medium, ''))
      ORDER BY page_views DESC, visitors DESC
      LIMIT ?`,
    [ANALYTICS_EVENT_NAMES.PAGE_VIEW, cutoffIso, ADMIN_TRAFFIC_OTHER_BREAKDOWN_LIMIT],
    'all'
  );

  const sources = TRAFFIC_SOURCE_ORDER.map((key) => ({
    source: key,
    label: normalizeTrafficSourceLabel(key),
    page_views: sourceTotals.get(key)?.page_views || 0,
    visitors: sourceTotals.get(key)?.visitors || 0
  }));
  const other_breakdown = (otherRows || [])
    .map((row) => ({
      referrer_domain: extractTrafficSourceHostname(row.referrer_sample) || null,
      utm_source: String(row.utm_source || '').trim() || null,
      utm_medium: String(row.utm_medium || '').trim() || null,
      page_views: Number(row.page_views || 0),
      visitors: Number(row.visitors || 0)
    }))
    .map((row) => {
      const labelParts = [];
      if (row.referrer_domain) labelParts.push(row.referrer_domain);
      if (row.utm_source) labelParts.push(`utm_source=${row.utm_source}`);
      if (row.utm_medium) labelParts.push(`utm_medium=${row.utm_medium}`);
      return {
        ...row,
        label: labelParts.join(' · ') || 'Unknown source'
      };
    });

  return { sources, other_breakdown };
}

async function buildAdminAnalyticsSummary(dbInstance, caps = null) {
  const isPg = !!dbInstance.isAsync;
  const filters = getDateFilters(isPg);
  const bucket = currentMonthBucket();

  const {
    hasPlanTier = true,
    hasPlanUsage = true,
    hasInboundUsage = true,
    hasInboundWebhookEvents = true,
    hasInboundAddresses = true,
    hasInboundForwardingCompletionFields = true,
    hasInboundMessages = true,
    hasAnalyticsEvents = true,
    hasBillingFields = true
  } =
    caps || (await getAdminSchemaCapabilities(dbInstance));
  if (!hasPlanTier || !hasPlanUsage || !hasInboundUsage) {
    logWarn('admin.analytics.schema.missing_plan_fields', { hasPlanTier, hasPlanUsage, hasInboundUsage });
  }

  const totalUsers = await readCount(dbInstance, 'SELECT COUNT(*) AS count FROM users');
  const proUsers = hasPlanTier
    ? await readCount(
        dbInstance,
        "SELECT COUNT(*) AS count FROM users WHERE lower(COALESCE(plan_tier,'free')) = 'pro'"
      )
    : 0;
  const freeUsers = hasPlanTier
    ? await readCount(
        dbInstance,
        "SELECT COUNT(*) AS count FROM users WHERE lower(COALESCE(plan_tier,'free')) = 'free'"
      )
    : totalUsers;
  const totalApplications = await readCount(dbInstance, 'SELECT COUNT(*) AS count FROM job_applications');
  const cutoff7d = daysAgoIso(7);
  const cutoff30d = daysAgoIso(30);
  const uniqueVisitors30d = await countUniquePageViewVisitors(dbInstance, cutoff30d, { hasAnalyticsEvents });
  const signups30d = await readCount(dbInstance, 'SELECT COUNT(*) AS count FROM users WHERE created_at >= ?', [cutoff30d]);
  const activeUsers7d = await countActiveUsersForWindow(dbInstance, cutoff7d, { hasInboundMessages });
  const activeUsers30d = await countActiveUsersForWindow(dbInstance, cutoff30d, { hasInboundMessages });
  const forwardingCompletions30d = await countForwardingCompletions(dbInstance, cutoff30d, {
    hasInboundAddresses,
    hasInboundForwardingCompletionFields
  });
  const paidConversions30d = await countPaidConversions(dbInstance, cutoff30d, {
    hasPlanTier,
    hasBillingFields,
    hasAnalyticsEvents
  });

  const trackedMonth = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count FROM email_events WHERE ingest_decision IS NOT NULL AND ${filters.monthBucket}`,
    [bucket]
  );
  const trackedToday = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count FROM email_events WHERE ingest_decision IS NOT NULL AND ${filters.today}`
  );
  const trackedWeek = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count FROM email_events WHERE ingest_decision IS NOT NULL AND ${filters.week}`
  );
  const newUsersMonth = await readCount(
    dbInstance,
    `SELECT COUNT(*) AS count FROM users WHERE ${filters.monthBucket}`,
    [bucket]
  );
  const applications30d = await readCount(
    dbInstance,
    'SELECT COUNT(*) AS count FROM job_applications WHERE created_at >= ?',
    [cutoff30d]
  );
  const updatesProcessed30d = await readCount(
    dbInstance,
    'SELECT COUNT(*) AS count FROM email_events WHERE ingest_decision IS NOT NULL AND created_at >= ?',
    [cutoff30d]
  );
  const inboundReceivedMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COALESCE(SUM(inbound_email_count_current_month), 0) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?`,
        [bucket, bucket]
      )
    : 0;
  const inboundRelevantMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COALESCE(SUM(inbound_email_relevant_count_current_month), 0) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?`,
        [bucket, bucket]
      )
    : 0;
  const inboundDroppedMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COALESCE(SUM(inbound_email_dropped_count_current_month), 0) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?`,
        [bucket, bucket]
      )
    : 0;
  const inboundDroppedIrrelevantMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COALESCE(SUM(inbound_email_dropped_irrelevant_count_current_month), 0) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?`,
        [bucket, bucket]
      )
    : 0;
  const inboundDroppedOverCapMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COALESCE(SUM(inbound_email_dropped_over_cap_count_current_month), 0) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?`,
        [bucket, bucket]
      )
    : 0;
  const usersOverInboundCapMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COUNT(*) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?
            AND COALESCE(monthly_inbound_email_limit, 0) > 0
            AND COALESCE(inbound_email_count_current_month, 0) > COALESCE(monthly_inbound_email_limit, 0)`,
        [bucket, bucket]
      )
    : 0;
  const usersNearInboundCapMonth = hasInboundUsage
    ? await readCount(
        dbInstance,
        `SELECT COUNT(*) AS count
           FROM users
          WHERE COALESCE(inbound_email_month_bucket, tracked_email_month_bucket, ?) = ?
            AND COALESCE(monthly_inbound_email_limit, 0) > 0
            AND COALESCE(inbound_email_count_current_month, 0) >= ((COALESCE(monthly_inbound_email_limit, 0) * 7 + 9) / 10)`,
        [bucket, bucket]
      )
    : 0;
  const inboundRelevanceRatioMonth =
    inboundReceivedMonth > 0 ? Number((inboundRelevantMonth / inboundReceivedMonth).toFixed(4)) : 0;
  const inboundAbuse = await buildAdminInboundAbuseSummary(dbInstance, { hasInboundWebhookEvents });
  const trafficSourceBreakdown = await buildTrafficSourceBreakdown(dbInstance, cutoff30d, { hasAnalyticsEvents });
  const trafficSources30d = trafficSourceBreakdown.sources || [];
  const trafficSourceOtherBreakdown30d = trafficSourceBreakdown.other_breakdown || [];
  const monthlyPaidUsers =
    hasPlanTier && hasBillingFields
      ? await readCount(
          dbInstance,
          `SELECT COUNT(*) AS count
             FROM users
            WHERE lower(COALESCE(plan_tier,'free')) = 'pro'
              AND lower(COALESCE(plan_status,'active')) = 'active'
              AND lower(COALESCE(billing_plan,'')) = ?`,
          [BILLING_OPTIONS.PRO_MONTHLY]
        )
      : 0;
  const monthlyPriceCents = Math.max(0, Number(process.env.ANALYTICS_PRO_MONTHLY_PRICE_CENTS || 999) || 999);
  const mrrCents = monthlyPaidUsers * monthlyPriceCents;
  const growthFunnel = {
    unique_visitors_30d: uniqueVisitors30d,
    signups_30d: signups30d,
    forwarding_setup_completions_30d: forwardingCompletions30d,
    active_users_30d: activeUsers30d,
    paid_conversions_30d: paidConversions30d,
    stages: [
      { key: 'unique_visitors', label: 'Unique visitors', value: uniqueVisitors30d },
      { key: 'signups', label: 'Signups', value: signups30d, conversion_rate: toRate(signups30d, uniqueVisitors30d) },
      {
        key: 'forwarding_complete',
        label: 'Forwarding setup completions',
        value: forwardingCompletions30d,
        conversion_rate: toRate(forwardingCompletions30d, signups30d)
      },
      { key: 'active_users', label: 'Active users', value: activeUsers30d, conversion_rate: toRate(activeUsers30d, forwardingCompletions30d) },
      { key: 'paid_conversions', label: 'Paid conversions', value: paidConversions30d, conversion_rate: toRate(paidConversions30d, activeUsers30d) }
    ]
  };
  const productUsage = {
    active_users_7d: activeUsers7d,
    active_users_30d: activeUsers30d,
    applications_tracked_30d: applications30d,
    applications_tracked_total: totalApplications,
    updates_processed_30d: updatesProcessed30d,
    average_applications_per_active_user: activeUsers30d > 0 ? Number((applications30d / activeUsers30d).toFixed(2)) : 0,
    forwarding_completion_rate_30d: toRate(forwardingCompletions30d, signups30d)
  };
  const revenue = {
    free_users: freeUsers,
    paid_users: proUsers,
    monthly_paid_users: monthlyPaidUsers,
    visitor_to_paid_conversion_rate_30d: toRate(paidConversions30d, uniqueVisitors30d),
    signup_to_paid_conversion_rate_30d: toRate(paidConversions30d, signups30d),
    mrr_cents: mrrCents,
    mrr: Number((mrrCents / 100).toFixed(2))
  };
  const trafficAcquisition = {
    unique_visitors_30d: uniqueVisitors30d,
    traffic_sources_30d: trafficSources30d,
    other_breakdown_30d: trafficSourceOtherBreakdown30d,
    supports_utm_attribution: true
  };
  const systemIngestionHealth = {
    tracked_emails_month: trackedMonth,
    tracked_emails_today: trackedToday,
    tracked_emails_week: trackedWeek,
    inbound_received_month: inboundReceivedMonth,
    inbound_relevant_month: inboundRelevantMonth,
    inbound_dropped_month: inboundDroppedMonth,
    inbound_dropped_irrelevant_month: inboundDroppedIrrelevantMonth,
    inbound_dropped_over_cap_month: inboundDroppedOverCapMonth,
    inbound_relevance_ratio_month: inboundRelevanceRatioMonth,
    users_near_inbound_cap_month: usersNearInboundCapMonth,
    users_over_inbound_cap_month: usersOverInboundCapMonth,
    inbound_abuse: inboundAbuse
  };

  return {
    growth_funnel: growthFunnel,
    traffic_acquisition: trafficAcquisition,
    product_usage: productUsage,
    revenue,
    system_ingestion_health: systemIngestionHealth,
    total_users: totalUsers,
    pro_users: proUsers,
    free_users: freeUsers,
    total_applications: totalApplications,
    tracked_emails_month: trackedMonth,
    tracked_emails_today: trackedToday,
    tracked_emails_week: trackedWeek,
    tracked_updates_month: trackedMonth,
    inbound_received_month: inboundReceivedMonth,
    inbound_relevant_month: inboundRelevantMonth,
    inbound_dropped_month: inboundDroppedMonth,
    inbound_dropped_irrelevant_month: inboundDroppedIrrelevantMonth,
    inbound_dropped_over_cap_month: inboundDroppedOverCapMonth,
    inbound_relevance_ratio_month: inboundRelevanceRatioMonth,
    users_near_inbound_cap_month: usersNearInboundCapMonth,
    users_over_inbound_cap_month: usersOverInboundCapMonth,
    inbound_abuse: inboundAbuse,
    new_users_month: newUsersMonth
  };
}

function buildTrendQuery({ metric, range, isPg, hasPlanTier = true, hasAnalyticsEvents = true }) {
  const rangeKey = range || '30d';
  const metricKey = metric || 'tracked_emails';
  const pgCreatedAt = "COALESCE(created_at, (now() at time zone 'utc'))";
  const rangeConfig = {
    '7d': { days: 7, bucket: 'day' },
    '14d': { days: 14, bucket: 'day' },
    '30d': { days: 30, bucket: 'day' },
    '90d': { days: 90, bucket: 'day' },
    '12m': { months: 12, bucket: 'month' }
  }[rangeKey] || { days: 30, bucket: 'day' };

  const filters = getDateFilters(isPg);
  const bucketExpr =
    rangeConfig.bucket === 'month'
      ? isPg
        ? `to_char(${pgCreatedAt},'YYYY-MM')`
        : "strftime('%Y-%m', created_at)"
      : isPg
        ? `to_char(${pgCreatedAt},'YYYY-MM-DD')`
        : 'date(created_at)';

  let table = 'users';
  let where =
    rangeConfig.bucket === 'month'
      ? `WHERE ${filters.monthCutoff}`
      : `WHERE ${filters.daysCutoff(rangeConfig.days)}`;

  switch (metricKey) {
    case 'unique_visitors':
      if (!hasAnalyticsEvents) {
        return { sql: null, bucketType: rangeConfig.bucket, empty: true };
      }
      table = 'analytics_events';
      where += ` AND event_name = '${ANALYTICS_EVENT_NAMES.PAGE_VIEW}'`;
      return {
        sql: `SELECT ${bucketExpr} AS bucket,
                     COUNT(DISTINCT COALESCE(visitor_id, session_id, user_id, id)) AS value
                FROM ${table}
                ${where}
               GROUP BY 1
               ORDER BY 1`,
        bucketType: rangeConfig.bucket
      };
    case 'page_views':
      if (!hasAnalyticsEvents) {
        return { sql: null, bucketType: rangeConfig.bucket, empty: true };
      }
      table = 'analytics_events';
      where += ` AND event_name = '${ANALYTICS_EVENT_NAMES.PAGE_VIEW}'`;
      break;
    case 'registered_users':
      table = 'users';
      break;
    case 'pro_users':
      table = 'users';
      if (!hasPlanTier) {
        return { sql: null, bucketType: rangeConfig.bucket, empty: true };
      }
      where += " AND lower(COALESCE(plan_tier,'free')) = 'pro'";
      break;
    case 'tracked_applications':
      table = 'job_applications';
      break;
    case 'tracked_emails':
    case 'tracked_updates':
      table = 'email_events';
      where += ' AND ingest_decision IS NOT NULL';
      break;
    case 'inbound_received':
      table = 'inbound_messages';
      break;
    case 'inbound_relevant':
      table = 'inbound_messages';
      where += " AND (processing_status = 'processed' OR processing_error IN ('plan_limit_reached', 'global_cap_reached'))";
      break;
    case 'inbound_dropped_irrelevant':
      table = 'inbound_messages';
      where +=
        " AND processing_status = 'ignored' AND COALESCE(processing_error,'') <> 'raw_inbound_cap_reached' AND COALESCE(processing_error,'') NOT IN ('plan_limit_reached', 'global_cap_reached')";
      break;
    case 'inbound_dropped_over_cap':
      table = 'inbound_messages';
      where += " AND processing_status = 'ignored' AND processing_error = 'raw_inbound_cap_reached'";
      break;
    case 'new_users':
    default:
      table = 'users';
      break;
  }

  const sql = `SELECT ${bucketExpr} AS bucket, COUNT(*) AS value FROM ${table} ${where} GROUP BY 1 ORDER BY 1`;
  return {
    sql,
    bucketType: rangeConfig.bucket
  };
}

app.get('/api/admin/analytics/summary', requireAuth, async (req, res) => {
  try {
    if (!isInternalAdminUser(req.user)) {
      return res.status(403).json({ error: 'ADMIN_ONLY' });
    }
    const cacheAge = Date.now() - adminAnalyticsCache.summary.ts;
    if (adminAnalyticsCache.summary.data && cacheAge < ADMIN_CACHE_TTL_MS) {
      const payload = { ...adminAnalyticsCache.summary.data, cache: 'hit' };
      logInfo('admin.analytics.summary.cache_hit', {
        age_ms: cacheAge,
        payload_bytes: estimateJsonBytes(payload),
        traffic_source_rows: payload.traffic_acquisition?.traffic_sources_30d?.length || 0,
        other_breakdown_rows: payload.traffic_acquisition?.other_breakdown_30d?.length || 0
      });
      setPrivateCacheHeaders(res);
      return res.json(payload);
    }
    logInfo('admin.analytics.summary.request', { userId: req.user?.id || null, email: req.user?.email || null });
    const hasUsers = await pgHasTable(db, 'users');
    const hasApps = await pgHasTable(db, 'job_applications');
    const hasEvents = await pgHasTable(db, 'email_events');
    if (!hasUsers || !hasApps || !hasEvents) {
      logWarn('admin.analytics.schema.missing_table', { hasUsers, hasApps, hasEvents });
      return res.status(500).json({
        error: 'ANALYTICS_SCHEMA_MISSING',
        detail: 'Required tables missing',
        tables: { users: hasUsers, job_applications: hasApps, email_events: hasEvents }
      });
    }
    const caps = await getAdminSchemaCapabilities(db);
    const summary = await buildAdminAnalyticsSummary(db, caps);
    summary.schema_capabilities = caps;
    adminAnalyticsCache.summary = { data: summary, ts: Date.now() };
    logInfo('admin.analytics.summary.response', {
      cache: 'miss',
      payload_bytes: estimateJsonBytes(summary),
      traffic_source_rows: summary.traffic_acquisition?.traffic_sources_30d?.length || 0,
      other_breakdown_rows: summary.traffic_acquisition?.other_breakdown_30d?.length || 0,
      cache_ttl_ms: ADMIN_CACHE_TTL_MS
    });
    setPrivateCacheHeaders(res);
    return res.json(summary);
  } catch (err) {
    logError('admin.analytics.summary.failed', {
      userId: req.user?.id || null,
      error: err?.message || String(err)
    });
    return res.status(500).json({ error: 'ANALYTICS_FAILED' });
  }
});

app.get('/api/admin/analytics/trends', requireAuth, async (req, res) => {
  try {
    if (!isInternalAdminUser(req.user)) {
      return res.status(403).json({ error: 'ADMIN_ONLY' });
    }
    const metric = String(req.query.metric || 'tracked_emails');
    const range = String(req.query.range || '30d');

    const cacheKey = `${metric}:${range}`;
    const cached = adminAnalyticsCache.trends.get(cacheKey);
    const cacheAge = cached ? Date.now() - cached.ts : Infinity;
    if (cached && cacheAge < ADMIN_CACHE_TTL_MS) {
      const payload = { ...cached.data, cache: 'hit' };
      logInfo('admin.analytics.trends.cache_hit', {
        metric,
        range,
        age_ms: cacheAge,
        points: payload.points?.length || 0,
        payload_bytes: estimateJsonBytes(payload)
      });
      setPrivateCacheHeaders(res);
      return res.json(payload);
    }

    logInfo('admin.analytics.trends.request', {
      userId: req.user?.id || null,
      email: req.user?.email || null,
      metric,
      range
    });
    const hasUsers = await pgHasTable(db, 'users');
    const hasApps = await pgHasTable(db, 'job_applications');
    const hasEvents = await pgHasTable(db, 'email_events');
    if (!hasUsers || !hasApps || !hasEvents) {
      logWarn('admin.analytics.schema.missing_table', { hasUsers, hasApps, hasEvents });
      return res.status(500).json({
        error: 'ANALYTICS_SCHEMA_MISSING',
        detail: 'Required tables missing',
        tables: { users: hasUsers, job_applications: hasApps, email_events: hasEvents }
      });
    }
    const caps = await getAdminSchemaCapabilities(db);
    const { sql, bucketType, empty } = buildTrendQuery({
      metric,
      range,
      isPg: !!db.isAsync,
      hasPlanTier: caps.hasPlanTier,
      hasAnalyticsEvents: caps.hasAnalyticsEvents
    });
    if (empty && metric === 'pro_users') {
      return res.status(500).json({ error: 'ANALYTICS_SCHEMA_MISSING', detail: 'plan_tier missing' });
    }
    const rows = empty ? [] : await runPrepared(db, sql, [], 'all');
    const payload = {
      metric,
      range,
      bucket_type: bucketType,
      points: rows || [],
      schema_capabilities: caps
    };
    adminAnalyticsCache.trends.set(cacheKey, { data: payload, ts: Date.now() });
    logInfo('admin.analytics.trends.response', {
      metric,
      range,
      cache: 'miss',
      points: payload.points.length,
      payload_bytes: estimateJsonBytes(payload),
      cache_ttl_ms: ADMIN_CACHE_TTL_MS
    });
    setPrivateCacheHeaders(res);
    return res.json(payload);
  } catch (err) {
    logError('admin.analytics.trends.failed', {
      userId: req.user?.id || null,
      error: err?.message || String(err)
    });
    return res.status(500).json({ error: 'ANALYTICS_FAILED' });
  }
});

// Admin: list recent users for diagnostics (limited)
app.get('/api/admin/analytics/users', requireAuth, async (req, res) => {
  try {
    if (!isInternalAdminUser(req.user)) {
      return res.status(403).json({ error: 'ADMIN_ONLY' });
    }
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100));
    const cacheKey = `limit:${limit}`;
    const cached = adminAnalyticsCache.users.get(cacheKey);
    const cacheAge = cached ? Date.now() - cached.ts : Infinity;
    if (cached && cacheAge < ADMIN_CACHE_TTL_MS) {
      const payload = { ...cached.data, cache: 'hit' };
      logInfo('admin.analytics.users.cache_hit', {
        limit,
        age_ms: cacheAge,
        users: payload.users?.length || 0,
        payload_bytes: estimateJsonBytes(payload)
      });
      setPrivateCacheHeaders(res);
      return res.json(payload);
    }
    const hasInboxMode = db.isAsync ? await pgHasColumns(db, 'users', ['inbox_mode']) : true;
    const fields = hasInboxMode
      ? 'id, email, name, plan_tier, plan_status, inbox_mode, created_at'
      : 'id, email, name, plan_tier, plan_status, created_at';
    const sql = db.isAsync
      ? `SELECT ${fields} FROM users ORDER BY created_at DESC NULLS LAST LIMIT $1`
      : `SELECT ${fields} FROM users ORDER BY created_at DESC LIMIT ?`;
    const rows = await runPrepared(db, sql, [limit], 'all');
    const payload = { users: rows || [] };
    adminAnalyticsCache.users.set(cacheKey, { data: payload, ts: Date.now() });
    logInfo('admin.analytics.users.response', {
      limit,
      users: payload.users.length,
      payload_bytes: estimateJsonBytes(payload),
      cache_ttl_ms: ADMIN_CACHE_TTL_MS
    });
    setPrivateCacheHeaders(res);
    return res.json(payload);
  } catch (err) {
    logError('admin.analytics.users.failed', {
      userId: req.user?.id || null,
      error: err?.message || String(err)
    });
    return res.status(500).json({ error: 'ANALYTICS_FAILED' });
  }
});

app.post('/api/admin/inbound/users/:userId/rotate', requireAuth, async (req, res) => {
  try {
    if (!isInternalAdminUser(req.user)) {
      return res.status(403).json({ error: 'ADMIN_ONLY' });
    }
    const targetUserId = String(req.params.userId || '').trim();
    if (!targetUserId) {
      return res.status(400).json({ error: 'USER_ID_REQUIRED' });
    }
    const user = await runPrepared(db, 'SELECT id, email FROM users WHERE id = ? LIMIT 1', [targetUserId], 'get');
    if (!user) {
      return res.status(404).json({ error: 'USER_NOT_FOUND' });
    }
    const previousAddress = await getActiveInboundAddress(db, targetUserId, { includeInactive: false });
    const address = await rotateInboundAddress(db, targetUserId, {
      inboundDomain: process.env.INBOUND_DOMAIN
    });
    resetAdminCache();
    logWarn('admin.inbound_address.rotated', {
      adminUserId: req.user?.id || null,
      userId: targetUserId,
      previousInboundAddressId: previousAddress?.id || null,
      newInboundAddressId: address?.id || null
    });
    return res.json({
      ok: true,
      user: { id: user.id, email: user.email },
      previous_address: previousAddress || null,
      address
    });
  } catch (err) {
    logError('admin.inbound_address.rotate_failed', {
      adminUserId: req.user?.id || null,
      targetUserId: req.params?.userId || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_ADDRESS_ROTATE_FAILED' });
  }
});

app.post('/api/admin/inbound/addresses/:addressId/disable', requireAuth, async (req, res) => {
  try {
    if (!isInternalAdminUser(req.user)) {
      return res.status(403).json({ error: 'ADMIN_ONLY' });
    }
    const addressId = String(req.params.addressId || '').trim();
    if (!addressId) {
      return res.status(400).json({ error: 'ADDRESS_ID_REQUIRED' });
    }
    const existing = await runPrepared(
      db,
      `SELECT id, user_id, address_local, address_email, is_active, status, created_at, rotated_at, confirmed_at, last_received_at
         FROM inbound_addresses
        WHERE id = ?
        LIMIT 1`,
      [addressId],
      'get'
    );
    if (!existing) {
      return res.status(404).json({ error: 'ADDRESS_NOT_FOUND' });
    }
    const activeFalse = boolBind(db, false);
    await runPrepared(
      db,
      "UPDATE inbound_addresses SET is_active = ?, status = 'disabled' WHERE id = ?",
      [activeFalse, addressId],
      'run'
    );
    const disabled = await runPrepared(
      db,
      `SELECT id, user_id, address_local, address_email, is_active, status, created_at, rotated_at, confirmed_at, last_received_at
         FROM inbound_addresses
        WHERE id = ?
        LIMIT 1`,
      [addressId],
      'get'
    );
    resetAdminCache();
    logWarn('admin.inbound_address.disabled', {
      adminUserId: req.user?.id || null,
      userId: existing.user_id,
      inboundAddressId: addressId
    });
    return res.json({
      ok: true,
      address: {
        ...disabled,
        is_active: normalizeDbBool(disabled?.is_active)
      }
    });
  } catch (err) {
    logError('admin.inbound_address.disable_failed', {
      adminUserId: req.user?.id || null,
      addressId: req.params?.addressId || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_ADDRESS_DISABLE_FAILED' });
  }
});

app.post('/api/contact', contactIpLimiter, async (req, res) => {
  try {
    const name = normalizeContactField(req.body?.name);
    const email = normalizeContactField(req.body?.email);
    const subject = normalizeContactField(req.body?.subject);
    const message = normalizeContactMessage(req.body?.message);

    if (!name) {
      return res.status(400).json({ error: 'NAME_REQUIRED' });
    }
    if (name.length > CONTACT_NAME_MAX) {
      return res.status(400).json({ error: 'NAME_TOO_LONG' });
    }
    if (!email) {
      return res.status(400).json({ error: 'EMAIL_REQUIRED' });
    }
    if (email.length > CONTACT_EMAIL_MAX) {
      return res.status(400).json({ error: 'EMAIL_TOO_LONG' });
    }
    if (!isLikelyEmail(email)) {
      return res.status(400).json({ error: 'INVALID_EMAIL' });
    }
    if (!message) {
      return res.status(400).json({ error: 'MESSAGE_REQUIRED' });
    }
    if (message.length > CONTACT_MESSAGE_MAX) {
      return res.status(400).json({ error: 'MESSAGE_TOO_LONG' });
    }

    const id = crypto.randomUUID();
    const createdAt = nowIso();
    const userId = req.user?.id || null;

    const runRes = db
      .prepare(
        `INSERT INTO contact_messages (id, created_at, user_id, name, email, message)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, createdAt, userId, name, email, message);
    if (runRes && typeof runRes.then === 'function') {
      await runRes;
    }

    try {
      await sendContactNotificationEmail({
        id,
        createdAt,
        userId,
        name,
        email,
        subject,
        message
      });
      logInfo('contact.notification.sent', {
        contactMessageId: id,
        userId,
        submitterEmail: maskEmailForLog(email),
        destination: maskEmailForLog(
          process.env.CONTACT_NOTIFICATION_EMAIL ||
            process.env.SUPPORT_NOTIFICATION_EMAIL ||
            'jasonconklin.dev@gmail.com'
        )
      });
    } catch (notifyErr) {
      logError('contact.notification.failed', {
        contactMessageId: id,
        userId,
        submitterEmail: maskEmailForLog(email),
        code: notifyErr?.code || null,
        status: notifyErr?.status || null,
        missing: Array.isArray(notifyErr?.missing) ? notifyErr.missing : undefined,
        detail: notifyErr?.message ? String(notifyErr.message).slice(0, 220) : String(notifyErr)
      });
      if (
        notifyErr?.code === 'OUTBOUND_EMAIL_NOT_CONFIGURED' ||
        notifyErr?.code === 'CONTACT_NOTIFICATION_RECIPIENT_INVALID'
      ) {
        return res.status(503).json({ error: 'CONTACT_NOTIFICATION_NOT_CONFIGURED' });
      }
      return res.status(502).json({ error: 'CONTACT_NOTIFICATION_FAILED' });
    }

    return res.json({ ok: true, contact_message_id: id });
  } catch (err) {
    logError('contact.submit.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err && err.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'CONTACT_SUBMIT_FAILED' });
  }
});

app.get('/api/inbound/address', requireAuth, async (req, res) => {
  try {
    const status = await buildInboundAddressStatus(req.user.id, { ensureAddress: true });
    return res.json(status);
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.address');
    }
    if (err?.code === 'INBOUND_DOMAIN_REQUIRED') {
      return res.status(503).json({ error: 'INBOUND_NOT_CONFIGURED' });
    }
    logError('inbound.address.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_STATUS_FAILED' });
  }
});

app.post('/api/inbound/address/confirm', requireAuth, async (req, res) => {
  try {
    const inboundDomain = String(process.env.INBOUND_DOMAIN || '')
      .trim()
      .toLowerCase()
      .replace(/^@+/, '');
    const address = await getOrCreateInboundAddress(db, req.user.id, { inboundDomain });
    const confirmedAt = nowIso();
    await dbRun(
      'UPDATE inbound_addresses SET confirmed_at = COALESCE(confirmed_at, ?) WHERE id = ?',
      confirmedAt,
      address.id
    );
    const status = await buildInboundAddressStatus(req.user.id, { ensureAddress: false });
    return res.json(status);
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.address.confirm');
    }
    if (err?.code === 'INBOUND_DOMAIN_REQUIRED') {
      return res.status(503).json({ error: 'INBOUND_NOT_CONFIGURED' });
    }
    logError('inbound.address.confirm.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_CONFIRM_FAILED' });
  }
});

app.post('/api/inbound/address/rotate', requireAuth, async (req, res) => {
  try {
    const inboundDomain = String(process.env.INBOUND_DOMAIN || '')
      .trim()
      .toLowerCase()
      .replace(/^@+/, '');
    const previous = await buildInboundAddressStatus(req.user.id, { ensureAddress: true });
    await rotateInboundAddress(db, req.user.id, {
      inboundDomain,
      preferredLocal: normalizeInboxUsername(req.user?.inbox_username)
    });
    const status = await buildInboundAddressStatus(req.user.id, { ensureAddress: false });
    return res.json({
      ...status,
      rotated_from: previous.address_email || null
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.address.rotate');
    }
    if (err?.code === 'INBOUND_DOMAIN_REQUIRED') {
      return res.status(503).json({ error: 'INBOUND_NOT_CONFIGURED' });
    }
    logError('inbound.address.rotate.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_ROTATE_FAILED' });
  }
});

app.get('/api/inbound/status', requireAuth, async (req, res) => {
  try {
    const status = await buildInboundAddressStatus(req.user.id, { ensureAddress: false });
    return res.json(status);
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.status');
    }
    logError('inbound.status.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_STATUS_FAILED' });
  }
});

app.post('/api/inbound/test-email', requireAuth, async (req, res) => {
  let setupTestTokenHash = null;
  try {
    const statusBefore = await buildInboundAddressStatus(req.user.id, { ensureAddress: true });
    logInfo('verify_setup_clicked', {
      userId: req.user?.id || null,
      forwardingReadiness: statusBefore.forwarding_readiness || null,
      setupComplete: Boolean(statusBefore.setup_complete)
    });
    if (!statusBefore.address_email) {
      return res.status(409).json({
        error: 'INBOUND_ADDRESS_MISSING',
        message: 'Create your Applictus inbox address before sending a setup test email.',
        status: statusBefore
      });
    }

    if (statusBefore.setup_complete || statusBefore.gmail_forwarding_active) {
      return res.json({
        ok: true,
        sent: false,
        already_received: true,
        status: statusBefore
      });
    }

    if (!statusBefore.address_reachable && !statusBefore.inbox_reachable) {
      return res.status(409).json({
        error: 'INBOX_NOT_REACHABLE',
        message:
          "Applictus has not received Gmail's confirmation email yet. In Gmail, click Verify or Resend verification, then try again.",
        status: statusBefore
      });
    }

    const targetEmail = normalizeEmail(req.user?.email || '');
    if (!targetEmail) {
      return res.status(400).json({
        error: 'USER_EMAIL_REQUIRED',
        message: 'Your account needs a primary email address before Applictus can send a setup test.',
        status: statusBefore
      });
    }

    const activeAddress = await getActiveInboundAddress(db, req.user.id, { includeInactive: false });
    if (!activeAddress) {
      return res.status(409).json({
        error: 'INBOUND_ADDRESS_MISSING',
        message: 'Create your Applictus inbox address before sending a setup test email.',
        status: statusBefore
      });
    }
    const setupToken = generateInboundSetupToken();
    setupTestTokenHash = hashInboundSetupToken(setupToken);
    const sentAt = nowIso();
    await dbRun(
      `UPDATE inbound_addresses
          SET setup_test_token_hash = ?,
              setup_test_sent_at = ?,
              setup_test_received_at = NULL
        WHERE id = ?`,
      setupTestTokenHash,
      sentAt,
      activeAddress.id
    );
    logInfo('setup_test_email_send_attempt', {
      userId: req.user?.id || null,
      inboundAddressId: activeAddress.id,
      toEmail: targetEmail
    });
    await sendInboundSetupTestEmail({
      toEmail: targetEmail,
      userEmail: targetEmail,
      token: setupToken
    });
    logInfo('setup_test_email_sent', {
      userId: req.user?.id || null,
      inboundAddressId: activeAddress.id,
      toEmail: targetEmail
    });

    const statusAfter = await buildInboundAddressStatus(req.user.id, { ensureAddress: false });
    return res.json({
      ok: true,
      sent: true,
      already_received: false,
      message: 'Test email sent. Waiting for Gmail to forward it…',
      status: statusAfter
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.test_email');
    }
    if (err?.code === 'INBOUND_DOMAIN_REQUIRED') {
      return res.status(503).json({ error: 'INBOUND_NOT_CONFIGURED' });
    }
    if (err?.code === 'OUTBOUND_EMAIL_NOT_CONFIGURED') {
      logWarn('setup_test_email_send_failed', {
        userId: req.user?.id || null,
        code: err.code,
        missing: Array.isArray(err.missing) ? err.missing : []
      });
      return res.status(503).json({
        error: 'OUTBOUND_EMAIL_NOT_CONFIGURED',
        missing: Array.isArray(err.missing) ? err.missing : [],
        message:
          'Automatic setup test email is not configured. Set POSTMARK_SERVER_TOKEN, POSTMARK_FROM_EMAIL, and POSTMARK_OUTBOUND_MESSAGE_STREAM.'
      });
    }
    if (err?.code === 'OUTBOUND_EMAIL_SEND_FAILED') {
      logError('setup_test_email_send_failed', {
        userId: req.user?.id || null,
        status: err.status || null,
        detail: err.detail || err.message || String(err)
      });
      return res.status(502).json({
        error: 'OUTBOUND_EMAIL_SEND_FAILED',
        message: 'Unable to send the setup test email right now.'
      });
    }
    logError('inbound.test_email.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_TEST_EMAIL_FAILED' });
  }
});

app.get('/api/inbound/recent', requireAuth, async (req, res) => {
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  try {
    const limit = clampNumber(Number(req.query.limit) || 50, 1, 200);
    const rows = await db
      .prepare(
        `SELECT id,
                received_at,
                from_email,
                subject,
                provider,
                derived_company,
                derived_role,
                derived_status,
                derived_application_id,
                processing_status,
                processing_error,
                derived_debug_json
         FROM inbound_messages
         WHERE user_id = ?
         ORDER BY received_at DESC, created_at DESC
         LIMIT ?`
      )
      .all(req.user.id, limit);

    const normalizedRows = (Array.isArray(rows) ? rows : rows?.rows || []).map((row) => {
      const processingState = row.processing_status || null;
      const errorValue = String(row.processing_error || '').trim();
      const suppressReason =
        processingState === 'ignored' && errorValue.startsWith('suppressed:')
          ? errorValue.slice('suppressed:'.length)
          : null;
      let debugJson = null;
      if (row.derived_debug_json && typeof row.derived_debug_json === 'object') {
        debugJson = row.derived_debug_json;
      } else if (row.derived_debug_json) {
        try {
          debugJson = JSON.parse(String(row.derived_debug_json));
        } catch (_) {
          debugJson = null;
        }
      }
      const derivedProviderId =
        (debugJson && (debugJson.provider_id || debugJson.providerId || debugJson.provider_hint || debugJson.providerHint)) ||
        null;
      return {
        id: row.id,
        received_at: row.received_at || null,
        from_email: row.from_email || null,
        subject: row.subject || null,
        provider_id: derivedProviderId || row.provider || null,
        derived_company: row.derived_company || null,
        derived_role: row.derived_role || null,
        derived_status: row.derived_status || null,
        derived_application_id: row.derived_application_id || null,
        processing_state: processingState,
        suppress_reason: suppressReason,
        derived_debug_json: debugJson
      };
    });
    const signalRow = await getUserInboxSignal(req.user.id);
    const pendingFallback = signalRow ? null : await countPendingInboundQueue(req.user.id);
    return res.json({
      signal: {
        pending_count: signalRow
          ? Number(signalRow.pending_count || 0)
          : Number.isFinite(Number(pendingFallback))
            ? Number(pendingFallback)
            : 0,
        last_inbound_at: signalRow?.last_inbound_at || null,
        last_subject_preview: truncateInboundSubject(signalRow?.last_subject_preview || null),
        updated_at: signalRow?.updated_at || null
      },
      messages: normalizedRows
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.recent');
    }
    logError('inbound.recent.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_RECENT_FAILED' });
  }
});

app.get('/api/inbound/hints', requireAuth, async (req, res) => {
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  try {
    const limit = clampNumber(Number(req.query.limit) || 100, 1, 300);
    const rowsRaw = await db
      .prepare(
        `SELECT id,
                provider_id,
                from_domain,
                subject_pattern,
                job_id_token,
                company_override,
                role_override,
                status_override,
                hit_count,
                last_hit_at,
                created_at,
                updated_at
         FROM user_parse_hints
         WHERE user_id = ?
         ORDER BY updated_at DESC
         LIMIT ?`
      )
      .all(req.user.id, limit);
    const rows = Array.isArray(rowsRaw) ? rowsRaw : rowsRaw?.rows || [];
    return res.json({ hints: rows });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.hints.list');
    }
    logError('inbound.hints.list.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_HINTS_LIST_FAILED' });
  }
});

app.delete('/api/inbound/hints/:id', requireAuth, async (req, res) => {
  if (!isAdminUser(req.user)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  try {
    const id = String(req.params.id || '').trim();
    if (!id) {
      return res.status(400).json({ error: 'INVALID_HINT_ID' });
    }
    const existing = await db
      .prepare('SELECT id FROM user_parse_hints WHERE id = ? AND user_id = ?')
      .get(id, req.user.id);
    if (!existing) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    await db.prepare('DELETE FROM user_parse_hints WHERE id = ? AND user_id = ?').run(id, req.user.id);
    return res.json({ ok: true });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.hints.delete');
    }
    logError('inbound.hints.delete.failed', {
      userId: req.user?.id || null,
      hintId: req.params?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_HINT_DELETE_FAILED' });
  }
});

app.post('/api/inbound/sync', requireAuth, async (req, res) => {
  if (isInternalGmailUser(req.user)) {
    return res.status(409).json({
      error: 'INBOX_MODE_GMAIL_INTERNAL',
      message: 'This account uses internal Gmail ingestion mode.'
    });
  }
  const lockToken = acquireInboundSyncLock(req.user?.id || null);
  if (!lockToken) {
    return res.status(409).json({ error: 'SYNC_IN_PROGRESS' });
  }
  try {
    const limit = Math.max(1, Math.min(500, Math.floor(Number(req.body?.limit) || 120)));
    const statusBefore = await buildInboundAddressStatus(req.user.id, { ensureAddress: true });
    if (!statusBefore.last_received_at || statusBefore.setup_state !== 'active') {
      return res.json({
        status: 'not_connected',
        processed: 0,
        ignored: 0,
        errors: 0,
        created: 0,
        updated: 0,
        pending_remaining: Number(statusBefore?.inbound_pending_count || 0),
        sample: [],
        ...statusBefore
      });
    }

    const result = await syncInboundForwardedMessages({
      db,
      userId: req.user.id,
      limit
    });
    const pendingRemaining = Number.isFinite(Number(result?.pending_remaining))
      ? Number(result.pending_remaining)
      : await countPendingInboundQueue(req.user.id);
    await setUserInboxSignalPendingCount(req.user.id, pendingRemaining, {
      lastInboundAt: result?.last_received_at || statusBefore?.last_received_at || null,
      lastSubjectPreview: statusBefore?.last_received_subject || null
    });

    const inboundSyncMeta = normalizeInboundSyncMeta({
      last_inbound_sync_at: result.last_processed_at || nowIso(),
      processed: result.processed,
      ignored: result.ignored,
      created: result.created,
      updated: result.updated,
      errors: result.errors
    });
    if (inboundSyncMeta) {
      await storeInboundSyncMeta(req.user.id, inboundSyncMeta);
    }

    const statusAfter = await buildInboundAddressStatus(req.user.id, { ensureAddress: false });
    return res.json({
      status: result.status || 'ok',
      processed: result.processed || 0,
      ignored: result.ignored || 0,
      errors: result.errors || 0,
      errors_detail: Array.isArray(result.errors_detail) ? result.errors_detail.slice(0, 5) : [],
      created: result.created || 0,
      updated: result.updated || 0,
      pending_remaining: pendingRemaining,
      sample: Array.isArray(result.sample) ? result.sample.slice(0, 3) : [],
      last_processed_at: result.last_processed_at || inboundSyncMeta?.last_inbound_sync_at || null,
      ...statusAfter,
      last_inbound_sync_at:
        inboundSyncMeta?.last_inbound_sync_at || statusAfter.last_inbound_sync_at || null,
      last_inbound_sync: inboundSyncMeta || statusAfter.last_inbound_sync || null
    });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'inbound.sync');
    }
    logError('inbound.sync.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 240) : String(err)
    });
    return res.status(500).json({ error: 'INBOUND_SYNC_FAILED' });
  } finally {
    releaseInboundSyncLock(req.user?.id || null, lockToken);
  }
});

app.get('/api/email/status', requireAuth, async (req, res) => {
  if (!isInternalGmailUser(req.user)) {
    return res.json({
      configured: false,
      encryptionReady: false,
      connected: false,
      email: null,
      legacy_disabled: true
    });
  }
  const internalConfig = getInternalGoogleAuthConfig();
  const encryptionReady = isEncryptionReady();
  let connectedEmail = null;
  let connected = false;
  try {
    const stored = await getStoredTokens(db, req.user.id);
    connectedEmail = stored?.connected_email || null;
    connected = Boolean(stored?.refresh_token || stored?.access_token);
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'gmail.internal.status');
    }
    logError('gmail.internal.status.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'GMAIL_STATUS_FAILED' });
  }
  return res.json({
    configured: Boolean(internalConfig),
    encryptionReady,
    connected: Boolean(Boolean(internalConfig) && encryptionReady && connected),
    email: connectedEmail,
    legacy_disabled: false,
    internal_mode: true
  });
});

app.post('/api/email/disconnect', requireAuth, async (req, res) => {
  if (!isInternalGmailUser(req.user)) {
    return res.json({ ok: true, legacy_disabled: true });
  }
  try {
    await dbRun('DELETE FROM oauth_tokens WHERE provider = ? AND user_id = ?', 'gmail', req.user.id);
    return res.json({ ok: true, legacy_disabled: false, internal_mode: true });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'gmail.internal.disconnect');
    }
    logError('gmail.internal.disconnect.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'GMAIL_DISCONNECT_FAILED' });
  }
});

app.get('/api/email/connect/start', requireAuth, (req, res) => {
  if (!isInternalGmailUser(req.user)) {
    return res.status(410).json({
      error: 'GMAIL_LEGACY_DISABLED',
      message: 'Legacy Gmail API connect has been disabled. Use forwarding-based inbox setup.'
    });
  }
  if (!getInternalGoogleAuthConfig()) {
    return res.status(503).json({ error: 'GMAIL_NOT_CONFIGURED' });
  }
  if (!isEncryptionReady()) {
    return res.status(503).json({ error: 'TOKEN_ENC_KEY_REQUIRED' });
  }
  const url = new URL('/api/auth/google/internal/start', getRequestBaseUrl(req)).toString();
  return res.json({ ok: true, url, internal_mode: true });
});

app.post('/api/email/connect', requireAuth, (req, res) => {
  if (!isInternalGmailUser(req.user)) {
    return res.status(410).json({
      error: 'GMAIL_LEGACY_DISABLED',
      message: 'Legacy Gmail API connect has been disabled. Use forwarding-based inbox setup.'
    });
  }
  if (!getInternalGoogleAuthConfig()) {
    return res.status(503).json({ error: 'GMAIL_NOT_CONFIGURED' });
  }
  if (!isEncryptionReady()) {
    return res.status(503).json({ error: 'TOKEN_ENC_KEY_REQUIRED' });
  }
  const url = new URL('/api/auth/google/internal/start', getRequestBaseUrl(req)).toString();
  return res.json({ ok: true, url, internal_mode: true });
});

app.get('/api/email/callback', requireAuth, (req, res) => {
  if (isInternalGmailUser(req.user)) {
    return res.redirect(getWebRedirectWithParams({ auth_error: 'USE_INTERNAL_GMAIL_CALLBACK' }));
  }
  return res.redirect(getWebRedirectWithParams({ auth_error: 'GMAIL_LEGACY_DISABLED' }));
});

app.post('/api/email/sync', requireAuth, async (req, res) => {
  if (!isInternalGmailUser(req.user)) {
    return res.status(410).json({
      error: 'GMAIL_LEGACY_DISABLED',
      message: 'Legacy Gmail sync has been disabled. Use forwarding-based inbox sync.'
    });
  }
  const oAuthClient = getInternalGoogleOAuthClient();
  if (!oAuthClient) {
    return res.status(503).json({ error: 'GMAIL_NOT_CONFIGURED' });
  }
  if (!isEncryptionReady()) {
    return res.status(503).json({ error: 'TOKEN_ENC_KEY_REQUIRED' });
  }
  try {
    const stored = await getStoredTokens(db, req.user.id);
    if (!stored?.access_token && !stored?.refresh_token) {
      return res.json({ status: 'not_connected' });
    }
    oAuthClient.setCredentials({
      access_token: stored.access_token || undefined,
      refresh_token: stored.refresh_token || undefined,
      scope: stored.scope || undefined,
      expiry_date: stored.expiry_date || undefined
    });

    const mode = req.body?.mode === 'days' ? 'days' : 'since_last';
    const days = clampNumber(Number(req.body?.days) || 30, 1, 365);
    const maxResults = clampNumber(Number(req.body?.max_results) || 2000, 1, 2000);
    const syncId = req.body?.sync_id ? String(req.body.sync_id) : null;

    const result = await syncGmailMessages({
      db,
      userId: req.user.id,
      days,
      maxResults,
      syncId,
      mode,
      authClientOverride: oAuthClient,
      authenticatedUserEmailOverride: stored.connected_email || req.user.email || null
    });

    if (result?.status === 'not_connected') {
      return res.json({ status: 'not_connected' });
    }
    return res.json({
      status: 'success',
      ...result
    });
  } catch (err) {
    if (isGoogleInvalidGrantError(err)) {
      await dbRun('DELETE FROM oauth_tokens WHERE provider = ? AND user_id = ?', 'gmail', req.user.id);
      return res.status(401).json({
        error: 'GMAIL_RECONNECT_REQUIRED',
        message: 'Gmail authorization expired. Reconnect Gmail to continue.'
      });
    }
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'gmail.internal.sync');
    }
    logError('gmail.internal.sync.failed', {
      userId: req.user?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'GMAIL_SYNC_FAILED' });
  }
});

app.get('/api/email/sync/status', requireAuth, (req, res) => {
  if (!isInternalGmailUser(req.user)) {
    return res.json({
      ok: false,
      status: 'gmail_legacy_disabled'
    });
  }
  const syncId = req.query.sync_id ? String(req.query.sync_id).trim() : '';
  if (!syncId) {
    return res.json({ ok: false, status: 'missing_sync_id' });
  }
  const progress = getSyncProgress(syncId);
  if (!progress) {
    return res.json({ ok: false, status: 'unknown_sync_id' });
  }
  return res.json({
    ok: true,
    ...progress
  });
});

app.get('/api/email/unsorted', requireAuth, (req, res) => {
  const events = db
    .prepare(
      `SELECT id, sender, subject, internal_date, snippet, detected_type, confidence_score, classification_confidence,
              identity_confidence, identity_company_name, identity_job_title, identity_company_confidence,
              role_title, role_confidence, role_source, role_explanation,
              reason_code, reason_detail, ingest_decision, explanation
       FROM email_events
       WHERE user_id = ? AND application_id IS NULL AND detected_type IS NOT NULL
       ORDER BY internal_date DESC
       LIMIT 100`
    )
    .all(req.user.id);
  return res.json({ events });
});

app.post('/api/email/events/:id/attach', requireAuth, (req, res) => {
  const applicationId = req.body.applicationId;
  if (!applicationId) {
    return res.status(400).json({ error: 'APPLICATION_REQUIRED' });
  }
  const event = db
    .prepare('SELECT * FROM email_events WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!event) {
    return res.status(404).json({ error: 'EVENT_NOT_FOUND' });
  }
  const application = db
    .prepare('SELECT * FROM job_applications WHERE id = ? AND user_id = ?')
    .get(applicationId, req.user.id);
  if (!application) {
    return res.status(404).json({ error: 'APPLICATION_NOT_FOUND' });
  }
  if (application.archived) {
    return res.status(400).json({ error: 'APPLICATION_ARCHIVED' });
  }

  db.prepare('UPDATE email_events SET application_id = ? WHERE id = ?').run(applicationId, event.id);
  applyEventToApplication(application, event);

  createUserAction(db, {
    userId: req.user.id,
    applicationId,
    actionType: 'ATTACH_EVENT',
    payload: { eventId: event.id }
  });

  runStatusInferenceForApplication(db, req.user.id, applicationId);

  return res.json({ ok: true });
});

app.post('/api/email/events/:id/create-application', requireAuth, async (req, res) => {
  const companyName = String(req.body.company_name || '').trim();
  const jobTitle = String(req.body.job_title || '').trim();
  const jobLocation = req.body.job_location ? String(req.body.job_location).trim() : null;
  const sourceInput = req.body.source ? String(req.body.source).trim() : null;

  if (!companyName || !jobTitle) {
    return res.status(400).json({ error: 'COMPANY_AND_TITLE_REQUIRED' });
  }

  const event = db
    .prepare('SELECT * FROM email_events WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!event) {
    return res.status(404).json({ error: 'EVENT_NOT_FOUND' });
  }
  if (event.application_id) {
    return res.status(400).json({ error: 'EVENT_ALREADY_ASSIGNED' });
  }

  const identity = extractThreadIdentity({
    subject: event.subject,
    sender: event.sender,
    snippet: event.snippet
  });
  const source = sourceInput || identity.senderDomain || null;
  const eventTimestamp = getEventTimestamp(event);
  const initialStatus = inferInitialStatus(event, eventTimestamp);
  const statusExplanation =
    initialStatus.status === ApplicationStatus.APPLIED
      ? `User created from confirmation event ${event.id}.`
      : 'User created from email event.';
  const statusConfidence = initialStatus.status !== ApplicationStatus.UNKNOWN ? 100 : null;
  const companyConfidence = companyName ? 100 : null;
  const companySource = companyName ? 'user' : null;
  const companyExplanation = companyName ? 'Manual entry.' : null;
  const roleConfidence = jobTitle ? 100 : null;
  const roleSource = jobTitle ? 'user' : null;
  const roleExplanation = jobTitle ? 'Manual entry.' : null;
  const applicationKey = buildApplicationKey({
    company: companyName,
    role: jobTitle
  })?.key || null;

  const id = crypto.randomUUID();
  const createdAt = nowIso();
  db.prepare(
    `INSERT INTO job_applications
     (id, user_id, company, role, status, status_source, company_name, job_title, job_location, source,
      external_req_id, applied_at, current_status, status_confidence, status_explanation, status_updated_at,
      company_confidence, company_source, company_explanation, role_confidence, role_source, role_explanation,
      last_activity_at, archived, user_override, application_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    req.user.id,
    companyName,
    jobTitle,
    initialStatus.status,
    'user',
    companyName,
    jobTitle,
    jobLocation,
    source,
    event.external_req_id || null,
    initialStatus.appliedAt,
    initialStatus.status,
    statusConfidence,
    statusExplanation,
    createdAt,
    companyConfidence,
    companySource,
    companyExplanation,
    roleConfidence,
    roleSource,
    roleExplanation,
    eventTimestamp,
    0,
    1,
    applicationKey,
    createdAt,
    createdAt
  );

  await recordFirstApplicationDetected(db, req.user.id, {
    occurredAt: createdAt,
    applicationId: id,
    source: 'event_link'
  });

  db.prepare('UPDATE email_events SET application_id = ? WHERE id = ?').run(id, event.id);

  createUserAction(db, {
    userId: req.user.id,
    applicationId: id,
    actionType: 'CREATE_APPLICATION_FROM_EVENT',
    payload: { eventId: event.id }
  });

  const application = db.prepare('SELECT * FROM job_applications WHERE id = ?').get(id);
  runStatusInferenceForApplication(db, req.user.id, id);
  return res.json({ application });
});

app.get('/api/applications', requireAuth, async (req, res) => {
  try {
    const listQuery = parseListQuery(req.query);
    const { whereClause, params } = buildApplicationFilters({
      userId: req.user.id,
      archived: typeof listQuery.archived === 'boolean' ? listQuery.archived : false,
      status: listQuery.status,
      search: listQuery.search,
      company: listQuery.company,
      role: listQuery.role,
      recencyDays: listQuery.recencyDays,
      minConfidence: listQuery.minConfidence,
      suggestionsOnly: listQuery.suggestionsOnly
    });

    const totalRow = await db
      .prepare(`SELECT COUNT(*) as count FROM job_applications WHERE ${whereClause}`)
      .get(...params);
    const total = totalRow && totalRow.count !== undefined ? Number(totalRow.count) : 0;

    const rawApplications = await db
      .prepare(
        `SELECT id, company_name, job_title, job_location, source, applied_at,
                current_status, status_confidence, status_explanation, status_source,
                suggested_status, suggested_confidence, suggested_explanation,
                last_activity_at, archived, user_override,
                created_at, updated_at
         FROM job_applications
         WHERE ${whereClause}
         ORDER BY ${listQuery.sortBy} ${listQuery.sortDir}
         LIMIT ? OFFSET ?`
      )
      .all(...params, listQuery.limit, listQuery.offset);

    const applications = Array.isArray(rawApplications)
      ? rawApplications
      : rawApplications && Array.isArray(rawApplications.rows)
        ? rawApplications.rows
        : [];

    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.debug('[api] /api/applications result', {
        userId: req.user.id,
        total,
        returned: applications.length,
        archived: typeof listQuery.archived === 'boolean' ? listQuery.archived : false,
        status: listQuery.status || null,
        search: listQuery.search || null
      });
    }

    return res.json({
      applications,
      total,
      limit: listQuery.limit,
      offset: listQuery.offset
    });
  } catch (err) {
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('[api] /api/applications failed', {
        code: err && err.code ? String(err.code) : null,
        message: err && err.message ? String(err.message) : String(err)
      });
    }
    return res.status(500).json({ error: 'LIST_APPLICATIONS_FAILED' });
  }
});

app.get('/api/applications/archived', requireAuth, async (req, res) => {
  try {
    const listQuery = parseListQuery({ ...req.query, archived: '1' });
    const { whereClause, params } = buildApplicationFilters({
      userId: req.user.id,
      archived: true,
      status: listQuery.status,
      search: listQuery.search,
      company: listQuery.company,
      role: listQuery.role,
      recencyDays: listQuery.recencyDays,
      minConfidence: listQuery.minConfidence,
      suggestionsOnly: listQuery.suggestionsOnly
    });

    const totalRow = await db
      .prepare(`SELECT COUNT(*) as count FROM job_applications WHERE ${whereClause}`)
      .get(...params);
    const total = totalRow && totalRow.count !== undefined ? Number(totalRow.count) : 0;

    const rawApplications = await db
      .prepare(
        `SELECT id, company_name, job_title, job_location, source, applied_at,
                current_status, status_confidence, status_explanation, status_source,
                suggested_status, suggested_confidence, suggested_explanation,
                last_activity_at, archived, user_override,
                created_at, updated_at
         FROM job_applications
         WHERE ${whereClause}
         ORDER BY ${listQuery.sortBy} ${listQuery.sortDir}
         LIMIT ? OFFSET ?`
      )
      .all(...params, listQuery.limit, listQuery.offset);

    const applications = Array.isArray(rawApplications)
      ? rawApplications
      : rawApplications && Array.isArray(rawApplications.rows)
        ? rawApplications.rows
        : [];

    return res.json({
      applications,
      total,
      limit: listQuery.limit,
      offset: listQuery.offset
    });
  } catch (err) {
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('[api] /api/applications/archived failed', {
        code: err && err.code ? String(err.code) : null,
        message: err && err.message ? String(err.message) : String(err)
      });
    }
    return res.status(500).json({ error: 'LIST_ARCHIVED_APPLICATIONS_FAILED' });
  }
});

app.get('/api/applications/pipeline', requireAuth, async (req, res) => {
  try {
    const listQuery = parseListQuery(req.query);
    const perStatusLimit = clampNumber(Number(req.query.per_status_limit) || 20, 1, 50);
    const statuses = listQuery.status ? [listQuery.status] : Object.values(ApplicationStatus);

    const columns = await Promise.all(
      statuses.map(async (status) => {
        const { whereClause, params } = buildApplicationFilters({
          userId: req.user.id,
          archived: typeof listQuery.archived === 'boolean' ? listQuery.archived : false,
          status,
          company: listQuery.company,
          role: listQuery.role,
          recencyDays: listQuery.recencyDays,
          minConfidence: listQuery.minConfidence,
          suggestionsOnly: listQuery.suggestionsOnly
        });

        const countRow = await db
          .prepare(`SELECT COUNT(*) as count FROM job_applications WHERE ${whereClause}`)
          .get(...params);
        const count = countRow && countRow.count !== undefined ? Number(countRow.count) : 0;

        const rawApplications = await db
          .prepare(
            `SELECT id, company_name, job_title, job_location, source, applied_at,
                    current_status, status_confidence, status_explanation, status_source,
                    suggested_status, suggested_confidence, suggested_explanation,
                    last_activity_at, archived, user_override,
                    created_at, updated_at
             FROM job_applications
             WHERE ${whereClause}
             ORDER BY ${coalesceTimestamps(['last_activity_at', 'updated_at'])} DESC
             LIMIT ?`
          )
          .all(...params, perStatusLimit);

        const applications = Array.isArray(rawApplications)
          ? rawApplications
          : rawApplications && Array.isArray(rawApplications.rows)
            ? rawApplications.rows
            : [];

        return {
          status,
          count,
          applications
        };
      })
    );

    return res.json({ columns });
  } catch (err) {
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('[api] /api/applications/pipeline failed', {
        code: err && err.code ? String(err.code) : null,
        message: err && err.message ? String(err.message) : String(err)
      });
    }
    return res.status(500).json({ error: 'PIPELINE_FAILED' });
  }
});

app.get('/api/applications/:id', requireAuth, async (req, res) => {
  try {
    const application = await db
      .prepare('SELECT * FROM job_applications WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user.id);
    if (!application) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    const limit = clampNumber(Number(req.query.limit) || 50, 1, 200);
    const events = await db
      .prepare(
        `SELECT id, sender, subject, internal_date, snippet,
                detected_type, confidence_score, classification_confidence, ingest_decision, explanation, created_at
         FROM email_events
         WHERE application_id = ?
         ORDER BY internal_date DESC
         LIMIT ?`
      )
      .all(application.id, limit);

    const rows = Array.isArray(events)
      ? events
      : events && Array.isArray(events.rows)
      ? events.rows
      : [];

    function normalizeEpochMs(value) {
      if (!value) return null;
      if (value instanceof Date) return value.getTime();
      if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return null;
        if (/^\d+$/.test(trimmed)) {
          const num = Number(trimmed);
          if (!Number.isFinite(num)) return null;
          return num < 1e12 ? num * 1000 : num;
        }
        const parsed = Date.parse(trimmed);
        return Number.isNaN(parsed) ? null : parsed;
      }
      return null;
    }

    const normalizedEvents = rows.map((row) => ({
      ...row,
      internal_date: normalizeEpochMs(row.internal_date)
    }));
    const latestInbound = await db
      .prepare(
        `SELECT id
         FROM inbound_messages
         WHERE user_id = ?
           AND derived_application_id = ?
         ORDER BY received_at DESC, created_at DESC
         LIMIT 1`
      )
      .get(req.user.id, application.id);

    return res.json({
      application: {
        ...application,
        last_inbound_message_id: latestInbound?.id || null
      },
      events: normalizedEvents
    });
  } catch (err) {
    if (process.env.JOBTRACK_LOG_LEVEL === 'debug') {
      // eslint-disable-next-line no-console
      console.error('[api] /api/applications/:id failed', {
        code: err && err.code ? String(err.code) : null,
        message: err && err.message ? String(err.message) : String(err)
      });
    }
    return res.status(500).json({ error: 'GET_APPLICATION_FAILED' });
  }
});

app.post('/api/applications', requireAuth, async (req, res) => {
  const companyName = String(req.body.company_name || req.body.company || '').trim();
  const jobTitle = String(req.body.job_title || req.body.role || '').trim();
  const rawStatus = req.body.current_status || req.body.status || '';
  const status = rawStatus
    ? normalizeApplicationStatusValue(rawStatus)
    : ApplicationStatus.UNKNOWN;
  const jobLocation = req.body.job_location ? String(req.body.job_location).trim() : null;
  const source = req.body.source ? String(req.body.source).trim() : null;

  if (!companyName || !jobTitle) {
    return res.status(400).json({ error: 'COMPANY_AND_ROLE_REQUIRED' });
  }
  if (!status) {
    return res.status(400).json({ error: 'INVALID_STATUS' });
  }

  const id = crypto.randomUUID();
  const timestamp = nowIso();
  const appliedAt = status === ApplicationStatus.APPLIED ? timestamp : null;
  const statusConfidence = status !== ApplicationStatus.UNKNOWN ? 100 : null;
  const statusExplanation =
    status !== ApplicationStatus.UNKNOWN ? 'User set initial status.' : null;
  const companyConfidence = companyName ? 100 : null;
  const companySource = companyName ? 'user' : null;
  const companyExplanation = companyName ? 'Manual entry.' : null;
  const roleConfidence = jobTitle ? 100 : null;
  const roleSource = jobTitle ? 'user' : null;
  const roleExplanation = jobTitle ? 'Manual entry.' : null;
  const applicationKey = buildApplicationKey({
    company: companyName,
    role: jobTitle
  })?.key || null;
  db.prepare(
    `INSERT INTO job_applications
     (id, user_id, company, role, status, status_source, company_name, job_title, job_location, source,
      applied_at, current_status, status_confidence, status_explanation, status_updated_at,
      company_confidence, company_source, company_explanation, role_confidence, role_source, role_explanation,
      last_activity_at, archived, user_override, application_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    req.user.id,
    companyName,
    jobTitle,
    status,
    'user',
    companyName,
    jobTitle,
    jobLocation,
    source,
    appliedAt,
    status,
    statusConfidence,
    statusExplanation,
    timestamp,
    companyConfidence,
    companySource,
    companyExplanation,
    roleConfidence,
    roleSource,
    roleExplanation,
    timestamp,
    0,
    1,
    applicationKey,
    timestamp,
    timestamp
  );

  await recordFirstApplicationDetected(db, req.user.id, {
    occurredAt: timestamp,
    applicationId: id,
    source: 'manual_create'
  });

  createUserAction(db, {
    userId: req.user.id,
    applicationId: id,
    actionType: 'CREATE_APPLICATION',
    payload: { company_name: companyName, job_title: jobTitle, status }
  });

  const application = db.prepare('SELECT * FROM job_applications WHERE id = ?').get(id);
  return res.json({ application });
});

app.patch('/api/applications/:id', requireAuth, async (req, res) => {
  try {
    const application = await db
      .prepare('SELECT * FROM job_applications WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.user.id);
    if (!application) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }

    const updates = { updated_at: nowIso() };
    const payload = {};
    let statusOverride = null;
    const metadataChanges = {};
    let archiveChange = null;
    const changedForHints = {};
    let coreMetadataChanged = false;
    const hasOwn = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
    const normalizeOptionalText = (value) => {
      if (value === null || value === undefined) {
        return null;
      }
      const next = String(value).trim();
      return next || null;
    };
    const summarizeForAudit = (value) => {
      if (value === null || value === undefined) {
        return null;
      }
      const normalized = String(value);
      if (!normalized) {
        return null;
      }
      if (normalized.length <= 220) {
        return normalized;
      }
      return `${normalized.slice(0, 217)}...`;
    };

    if (req.body.company_name || req.body.company) {
      const nextCompany = String(req.body.company_name || req.body.company).trim();
      const prevCompany = String(application.company_name || application.company || '').trim();
      if (nextCompany && nextCompany !== prevCompany) {
        updates.company_name = nextCompany;
        updates.company = nextCompany;
        updates.company_confidence = 100;
        updates.company_source = 'user';
        updates.company_explanation = 'Manual edit.';
        coreMetadataChanged = true;
        payload.company_name = nextCompany;
        metadataChanges.company_name = {
          previous_value: prevCompany || null,
          new_value: nextCompany
        };
        changedForHints.company_override = nextCompany;
      }
    }

    if (req.body.job_title || req.body.role) {
      const nextRole = String(req.body.job_title || req.body.role).trim();
      const prevRole = String(application.job_title || application.role || '').trim();
      if (nextRole && nextRole !== prevRole) {
        updates.job_title = nextRole;
        updates.role = nextRole;
        updates.role_confidence = 100;
        updates.role_source = 'user';
        updates.role_explanation = 'Manual edit.';
        coreMetadataChanged = true;
        payload.job_title = nextRole;
        metadataChanges.job_title = {
          previous_value: prevRole || null,
          new_value: nextRole
        };
        changedForHints.role_override = nextRole;
      }
    }

    if (updates.company_name || updates.job_title) {
      const nextCompany = updates.company_name || application.company_name || application.company || null;
      const nextRole = updates.job_title || application.job_title || application.role || null;
      updates.application_key =
        buildApplicationKey({
          company: nextCompany,
          role: nextRole
        })?.key || null;
    }

    if (req.body.job_location) {
      const nextLocation = String(req.body.job_location).trim();
      const prevLocation = String(application.job_location || '').trim();
      if (nextLocation !== prevLocation) {
        updates.job_location = nextLocation;
        coreMetadataChanged = true;
        payload.job_location = nextLocation;
        metadataChanges.job_location = {
          previous_value: prevLocation || null,
          new_value: nextLocation
        };
      }
    }

    if (req.body.source) {
      const nextSource = String(req.body.source).trim();
      const prevSource = String(application.source || '').trim();
      if (nextSource !== prevSource) {
        updates.source = nextSource;
        coreMetadataChanged = true;
        payload.source = nextSource;
        metadataChanges.source = {
          previous_value: prevSource || null,
          new_value: nextSource
        };
      }
    }

    if (hasOwn('personal_notes')) {
      const nextNotes = normalizeOptionalText(req.body.personal_notes);
      const prevNotes = normalizeOptionalText(application.personal_notes);
      if (nextNotes !== prevNotes) {
        updates.personal_notes = nextNotes;
        payload.personal_notes = nextNotes;
        metadataChanges.personal_notes = {
          previous_value: summarizeForAudit(prevNotes),
          new_value: summarizeForAudit(nextNotes),
          previous_length: prevNotes ? prevNotes.length : 0,
          new_length: nextNotes ? nextNotes.length : 0
        };
      }
    }

    if (hasOwn('job_description')) {
      const nextDescription = normalizeOptionalText(req.body.job_description);
      const prevDescription = normalizeOptionalText(application.job_description);
      if (nextDescription !== prevDescription) {
        updates.job_description = nextDescription;
        payload.job_description = nextDescription;
        metadataChanges.job_description = {
          previous_value: summarizeForAudit(prevDescription),
          new_value: summarizeForAudit(nextDescription),
          previous_length: prevDescription ? prevDescription.length : 0,
          new_length: nextDescription ? nextDescription.length : 0
        };
      }
    }

    if (req.body.current_status || req.body.status) {
      const nextStatus = normalizeApplicationStatusValue(req.body.current_status || req.body.status);
      if (!nextStatus) {
        return res.status(400).json({ error: 'INVALID_STATUS' });
      }
      const prevStatus =
        normalizeApplicationStatusValue(application.current_status || application.status) ||
        ApplicationStatus.UNKNOWN;
      if (nextStatus !== prevStatus) {
        statusOverride = {
          nextStatus,
          explanation: req.body.status_explanation
        };
        payload.current_status = nextStatus;
        changedForHints.status_override = nextStatus;
      }
    }

    if (typeof req.body.archived === 'boolean') {
      updates.archived = Boolean(req.body.archived);
      payload.archived = updates.archived;
      archiveChange = {
        previous_value: Boolean(application.archived),
        new_value: updates.archived
      };
    }

    if (coreMetadataChanged) {
      updates.user_override = true;
    }

    const keys = Object.keys(updates);
    const setClause = keys.map((key) => `${key} = ?`).join(', ');
    const toPatchBindValue = (value) => {
      if (value === undefined || value === null) {
        return null;
      }
      if (typeof value === 'boolean') {
        return boolBind(db, value);
      }
      if (value instanceof Date) {
        return value.toISOString();
      }
      if (typeof value === 'object') {
        try {
          return JSON.stringify(value);
        } catch (_) {
          return String(value);
        }
      }
      return value;
    };
    const values = keys.map((key) => toPatchBindValue(updates[key]));
    values.push(application.id);
    if (keys.length) {
      await db.prepare(`UPDATE job_applications SET ${setClause} WHERE id = ?`).run(...values);
    }

    if (Object.keys(metadataChanges).length) {
      createUserAction(db, {
        userId: req.user.id,
        applicationId: application.id,
        actionType: 'EDIT_METADATA',
        payload: metadataChanges
      });
    }

    let updated = await db.prepare('SELECT * FROM job_applications WHERE id = ?').get(application.id);
    if (statusOverride) {
      updated = await applyStatusOverride(db, {
        userId: req.user.id,
        application: updated,
        nextStatus: statusOverride.nextStatus,
        explanation: statusOverride.explanation
      });
    }

    let hintLearning = null;
    if (
      changedForHints.company_override !== undefined ||
      changedForHints.role_override !== undefined ||
      changedForHints.status_override !== undefined
    ) {
      const context = await resolveHintSourceContext({
        userId: req.user.id,
        applicationId: application.id,
        lastInboundMessageId: req.body.last_inbound_message_id || null,
        lastEventId: req.body.last_event_id || null
      });

      if (context?.providerId) {
        const fingerprint = buildHintFingerprintFromEmail({
          providerId: context.providerId,
          fromDomain: context.fromDomain,
          subject: context.subject,
          text: context.text
        });
        const hint = await upsertUserHint(db, req.user.id, fingerprint, {
          company_override: changedForHints.company_override,
          role_override: changedForHints.role_override,
          status_override: normalizeHintStatus(changedForHints.status_override)
        });
        if (hint) {
          hintLearning = {
            learned: true,
            hint_id: hint.id,
            source_type: context.sourceType,
            source_id: context.sourceId
          };
        }
      }
    }

    if (archiveChange) {
      createUserAction(db, {
        userId: req.user.id,
        applicationId: application.id,
        actionType: updates.archived ? 'ARCHIVE' : 'UNARCHIVE',
        payload: archiveChange
      });
    }

    if (
      Object.keys(payload).length &&
      !Object.keys(metadataChanges).length &&
      !statusOverride &&
      typeof req.body.archived !== 'boolean'
    ) {
      createUserAction(db, {
        userId: req.user.id,
        applicationId: application.id,
        actionType: 'UPDATE_APPLICATION',
        payload
      });
    }

    return res.json({ application: updated, hint_learning: hintLearning });
  } catch (err) {
    if (isDbUnavailableError(err)) {
      return respondDbUnavailable(res, err, 'applications.patch');
    }
    logError('applications.patch.failed', {
      userId: req.user?.id || null,
      applicationId: req.params?.id || null,
      code: err?.code || null,
      detail: err?.message ? String(err.message).slice(0, 220) : String(err)
    });
    return res.status(500).json({ error: 'UPDATE_APPLICATION_FAILED' });
  }
});

app.post('/api/applications/bulk-archive', requireAuth, async (req, res) => {
  const parsed = parseBulkApplicationIds(req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  const ids = parsed.ids;
  const placeholders = sqlInPlaceholders(ids.length);
  const archivedTrue = db && db.isAsync ? true : 1;

  try {
    const existingRes = db
      .prepare(`SELECT id, archived FROM job_applications WHERE user_id = ? AND id IN (${placeholders})`)
      .all(req.user.id, ...ids);
    const existing =
      existingRes && typeof existingRes.then === 'function' ? await existingRes : existingRes || [];

    if (!existing.length) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }

    const archiveIds = existing.filter((row) => !Boolean(row.archived)).map((row) => row.id);
    if (!archiveIds.length) {
      return res.json({
        ok: true,
        requestedCount: ids.length,
        matchedCount: existing.length,
        archivedCount: 0
      });
    }

    const archivePlaceholders = sqlInPlaceholders(archiveIds.length);
    const timestamp = nowIso();
    const updateRes = db
      .prepare(
        `UPDATE job_applications
         SET archived = ?, updated_at = ?
         WHERE user_id = ? AND id IN (${archivePlaceholders})`
      )
      .run(archivedTrue, timestamp, req.user.id, ...archiveIds);
    if (updateRes && typeof updateRes.then === 'function') {
      await updateRes;
    }

    for (const applicationId of archiveIds) {
      createUserAction(db, {
        userId: req.user.id,
        applicationId,
        actionType: 'ARCHIVE',
        payload: { previous_value: false, new_value: true }
      });
    }

    return res.json({
      ok: true,
      requestedCount: ids.length,
      matchedCount: existing.length,
      archivedCount: archiveIds.length
    });
  } catch (err) {
    logError('bulk archive failed', {
      userId: req.user?.id || null,
      requestedCount: ids.length,
      code: err?.code || null,
      detail: err?.detail || null,
      message: err?.message || String(err)
    });
    return res.status(500).json({
      ok: false,
      error: err?.code || 'BULK_ARCHIVE_FAILED'
    });
  }
});

app.post('/api/applications/bulk-delete', requireAuth, async (req, res) => {
  const parsed = parseBulkApplicationIds(req.body);
  if (!parsed.ok) {
    return res.status(400).json({ error: parsed.error });
  }

  const ids = parsed.ids;
  const placeholders = sqlInPlaceholders(ids.length);

  try {
    const existingRes = db
      .prepare(`SELECT id FROM job_applications WHERE user_id = ? AND id IN (${placeholders})`)
      .all(req.user.id, ...ids);
    const existing =
      existingRes && typeof existingRes.then === 'function' ? await existingRes : existingRes || [];

    if (!existing.length) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }

    const deleteIds = existing.map((row) => row.id);
    const deletePlaceholders = sqlInPlaceholders(deleteIds.length);

    if (db.isAsync) {
      await db.transaction(async (tx) => {
        await tx
          .prepare(`DELETE FROM email_events WHERE user_id = ? AND application_id IN (${deletePlaceholders})`)
          .run(req.user.id, ...deleteIds);
        await tx
          .prepare(`DELETE FROM user_actions WHERE user_id = ? AND application_id IN (${deletePlaceholders})`)
          .run(req.user.id, ...deleteIds);
        await tx
          .prepare(`DELETE FROM job_applications WHERE user_id = ? AND id IN (${deletePlaceholders})`)
          .run(req.user.id, ...deleteIds);
      });
    } else {
      const deleteBulk = db.transaction((userId, targetIds) => {
        const ph = sqlInPlaceholders(targetIds.length);
        db.prepare(`DELETE FROM email_events WHERE user_id = ? AND application_id IN (${ph})`).run(
          userId,
          ...targetIds
        );
        db.prepare(`DELETE FROM user_actions WHERE user_id = ? AND application_id IN (${ph})`).run(
          userId,
          ...targetIds
        );
        db.prepare(`DELETE FROM job_applications WHERE user_id = ? AND id IN (${ph})`).run(
          userId,
          ...targetIds
        );
      });
      deleteBulk(req.user.id, deleteIds);
    }

    return res.json({
      ok: true,
      requestedCount: ids.length,
      matchedCount: existing.length,
      deletedCount: deleteIds.length
    });
  } catch (err) {
    logError('bulk delete failed', {
      userId: req.user?.id || null,
      requestedCount: ids.length,
      code: err?.code || null,
      detail: err?.detail || null,
      message: err?.message || String(err)
    });
    return res.status(500).json({
      ok: false,
      error: err?.code || 'BULK_DELETE_FAILED'
    });
  }
});

app.post('/api/applications/:id/merge', requireAuth, (req, res) => {
  const targetId = req.body.targetId;
  if (!targetId) {
    return res.status(400).json({ error: 'TARGET_REQUIRED' });
  }

  const result = mergeApplications(db, {
    userId: req.user.id,
    sourceId: req.params.id,
    targetId
  });

  if (result.status === 'invalid') {
    return res.status(400).json({ error: result.error || 'INVALID_MERGE' });
  }
  if (result.status === 'not_found') {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }

  runStatusInferenceForApplication(db, req.user.id, targetId);
  return res.json({ result });
});

app.post('/api/applications/:id/suggestion/accept', requireAuth, (req, res) => {
  const application = db
    .prepare('SELECT * FROM job_applications WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!application) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }
  if (!application.suggested_status) {
    return res.status(400).json({ error: 'NO_SUGGESTION' });
  }

  const updates = {
    current_status: application.suggested_status,
    status: application.suggested_status,
    status_confidence: 100,
    status_explanation: `${application.suggested_explanation || 'Suggestion accepted.'} User confirmed.`,
    status_updated_at: nowIso(),
    status_source: 'user',
    suggested_status: null,
    suggested_confidence: null,
    suggested_explanation: null,
    user_override: 1,
    updated_at: nowIso()
  };

  const keys = Object.keys(updates);
  const setClause = keys.map((key) => `${key} = ?`).join(', ');
  const values = keys.map((key) => updates[key]);
  values.push(application.id);
  db.prepare(`UPDATE job_applications SET ${setClause} WHERE id = ?`).run(...values);

  createUserAction(db, {
    userId: req.user.id,
    applicationId: application.id,
    actionType: 'ACCEPT_SUGGESTION',
    payload: { status: updates.current_status }
  });

  const updated = db.prepare('SELECT * FROM job_applications WHERE id = ?').get(application.id);
  return res.json({ application: updated });
});

app.post('/api/applications/:id/suggestion/dismiss', requireAuth, (req, res) => {
  const application = db
    .prepare('SELECT * FROM job_applications WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!application) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }
  if (!application.suggested_status) {
    return res.status(400).json({ error: 'NO_SUGGESTION' });
  }

  db.prepare(
    'UPDATE job_applications SET suggested_status = NULL, suggested_confidence = NULL, suggested_explanation = NULL, updated_at = ? WHERE id = ?'
  ).run(nowIso(), application.id);

  createUserAction(db, {
    userId: req.user.id,
    applicationId: application.id,
    actionType: 'DISMISS_SUGGESTION',
    payload: null
  });

  const updated = db.prepare('SELECT * FROM job_applications WHERE id = ?').get(application.id);
  return res.json({ application: updated });
});

app.delete('/api/applications/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  const existingRes = db
    .prepare('SELECT id FROM job_applications WHERE id = ? AND user_id = ?')
    .get(id, req.user.id);
  const existing = existingRes && typeof existingRes.then === 'function' ? await existingRes : existingRes;
  if (!existing) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }
  try {
    if (db.isAsync) {
      await db.transaction(async (tx) => {
        await tx
          .prepare('DELETE FROM email_events WHERE application_id = ? AND user_id = ?')
          .run(id, req.user.id);
        await tx
          .prepare('DELETE FROM user_actions WHERE application_id = ? AND user_id = ?')
          .run(id, req.user.id);
        await tx
          .prepare('DELETE FROM job_applications WHERE id = ? AND user_id = ?')
          .run(id, req.user.id);
      });
    } else {
      const deleteApplication = db.transaction((applicationId, userId) => {
        db.prepare('DELETE FROM email_events WHERE application_id = ? AND user_id = ?').run(
          applicationId,
          userId
        );
        db.prepare('DELETE FROM user_actions WHERE application_id = ? AND user_id = ?').run(
          applicationId,
          userId
        );
        db.prepare('DELETE FROM job_applications WHERE id = ? AND user_id = ?').run(
          applicationId,
          userId
        );
      });
      deleteApplication(id, req.user.id);
    }
    return res.json({ ok: true, deletedApplicationId: id });
  } catch (err) {
    logError('application delete failed', {
      userId: req.user?.id || null,
      applicationId: id,
      code: err?.code || null,
      detail: err?.detail || null,
      message: err?.message || String(err)
    });
    return res.status(500).json({
      ok: false,
      error: err?.code || 'DELETE_FAILED'
    });
  }
});

app.get('/api/email/events', requireAuth, (req, res) => {
  if (!hasDevAccess(req)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  const events = db
    .prepare(
      `SELECT provider_message_id, sender, subject, internal_date, snippet,
              detected_type, confidence_score, classification_confidence, identity_confidence,
              identity_company_name, identity_job_title, identity_company_confidence,
              role_title, role_confidence, role_source, role_explanation,
              reason_code, reason_detail, ingest_decision, explanation, created_at
       FROM email_events
       WHERE user_id = ?
       ORDER BY internal_date DESC
       LIMIT 50`
    )
    .all(req.user.id);
  return res.json({ events });
});

function parseSenderFields(sender) {
  if (!sender) {
    return { senderName: null, senderEmail: null };
  }
  const match = String(sender).match(/^(.*)<([^>]+)>/);
  if (match) {
    return {
      senderName: match[1].replace(/"/g, '').trim() || null,
      senderEmail: match[2].trim() || null
    };
  }
  const emailMatch = String(sender).match(/([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})/i);
  if (emailMatch) {
    return { senderName: null, senderEmail: emailMatch[1] };
  }
  return { senderName: sender.trim() || null, senderEmail: null };
}

app.get('/api/email/skipped-sample', requireAuth, (req, res) => {
  if (!hasDevAccess(req)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  const limit = clampNumber(Number(req.query.limit) || 50, 1, 200);
  const days = clampNumber(Number(req.query.days) || 30, 1, 365);
  let reason = req.query.reason ? String(req.query.reason) : null;
  if (reason === 'not_job_related') {
    reason = 'classified_not_job_related';
  }
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT provider_message_id, sender, subject, reason_code, created_at
       FROM email_skip_samples
       WHERE user_id = ?
         AND created_at >= ?
         ${reason ? 'AND reason_code = ?' : ''}
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(req.user.id, ...(reason ? [since, reason, limit] : [since, limit]));
  const samples = rows.map((row) => {
    const senderFields = parseSenderFields(row.sender || '');
    return {
      id: hashSampleId(row.provider_message_id),
      date: row.created_at,
      from: row.sender || null,
      senderName: senderFields.senderName,
      senderEmail: senderFields.senderEmail,
      subject: row.subject || null,
      decision: 'skipped',
      reason: row.reason_code
    };
  });
  return res.json({ samples });
});

app.get('/api/email/sync-debug', requireAuth, (req, res) => {
  if (!hasDevAccess(req)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  const limit = clampNumber(Number(req.query.limit) || 20, 1, 100);
  const reason = req.query.reason ? String(req.query.reason) : null;
  const samples = {};

  function addSample(reasonCode, sample) {
    if (!samples[reasonCode]) {
      samples[reasonCode] = [];
    }
    samples[reasonCode].push(sample);
  }

  const skipReasons = new Set(['classified_not_job_related', 'denylisted']);
  const eventReasons = new Set([
    'missing_identity',
    'low_confidence',
    'not_confident_for_create',
    'ambiguous_sender'
  ]);

  if (!reason || skipReasons.has(reason)) {
    const rows = db
      .prepare(
        `SELECT provider_message_id, sender, subject, reason_code, created_at
         FROM email_skip_samples
         WHERE user_id = ?
           ${reason ? 'AND reason_code = ?' : ''}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(req.user.id, ...(reason ? [reason] : []), limit);
    for (const row of rows) {
      addSample(row.reason_code, {
        id: hashSampleId(row.provider_message_id),
        sender: row.sender || null,
        subject: row.subject || null,
        created_at: row.created_at
      });
    }
  }

  if (!reason || eventReasons.has(reason)) {
    const rows = db
      .prepare(
        `SELECT id, provider_message_id, sender, subject, reason_code, reason_detail, created_at
         FROM email_events
         WHERE user_id = ?
           AND application_id IS NULL
           AND reason_code IS NOT NULL
           ${reason ? 'AND reason_code = ?' : ''}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(req.user.id, ...(reason ? [reason] : []), limit);
    for (const row of rows) {
      addSample(row.reason_code, {
        id: hashSampleId(row.provider_message_id || row.id),
        sender: row.sender || null,
        subject: row.subject || null,
        detail: row.reason_detail || null,
        created_at: row.created_at
      });
    }
  }

  return res.json({ samples });
});

if (!isProd()) {
  app.get('/animation', (req, res) => {
    return res.sendFile(path.join(__dirname, '..', '..', 'public', 'animation.html'));
  });

  app.get(['/app', '/app/*'], (req, res) => {
    return res.sendFile(path.join(__dirname, '..', '..', 'public', 'app', 'index.html'));
  });

  // Every other page address. In production Vercel serves the same file with a 404.
  app.get(/^\/(?!api\/)/, (_req, res) => res.status(404).sendFile(path.join(PUBLIC_DIR, '404.html')));
}

let server = null;

function startServer(port = PORT, options = {}) {
  const shouldLog = options.log !== false;
  const host = options.host || process.env.HOST || '0.0.0.0';
  return (async () => {
    const shouldRunPgMigrations =
      Boolean(getRuntimeDatabaseUrl()) && db && db.isAsync && process.env.NODE_ENV !== 'test';
    if (shouldRunPgMigrations) {
      await pgMigrate(db, { log: shouldLog });
      await assertPgSchema(db);
    }
    await cleanupExpiredSessions();

    return new Promise((resolve, reject) => {
      server = app
        .listen(port, host, () => {
          if (shouldLog) {
            const address = server.address();
            const actualPort =
              address && typeof address === 'object' && address.port ? address.port : port;
            console.log(`Applictus running on http://${host}:${actualPort}`);
          }
          resolve(server);
        })
        .on('error', (err) => {
          reject(err);
        });
    });
  })();
}

function stopServer() {
  if (!server) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    server.close((err) => {
      server = null;
      if (err) {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

module.exports = {
  app,
  db,
  startServer,
  stopServer,
  sessionCookieOptions
};
