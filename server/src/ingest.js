const crypto = require('crypto');
const { google } = require('googleapis');
const { getAuthorizedClient, fetchConnectedEmail } = require('./email');
const {
  classifyEmail,
  isRelevantApplicationEmail,
  isLinkedInJobsUpdateEmail,
  isLinkedInJobsApplicationSentEmail,
  isOutboundUserMessage
} = require('../../shared/emailClassifier');
const { matchAndAssignEvent } = require('./matching');
const {
  extractThreadIdentity,
  extractJobTitle,
  extractExternalReqId,
  normalizeJobIdentity
} = require('../../shared/matching');
const { runStatusInferenceForApplication } = require('./statusInferenceRunner');
const { detectJobOffer } = require('../../shared/jobOffer');
const { STATUS_PRIORITY } = require('../../shared/statusInference');
const { ApplicationStatus } = require('../../shared/types');
const { logInfo, logDebug } = require('./logger');
const { runLlmExtraction, getConfig: getLlmConfig } = require('./llmClient');
const { shouldInvokeLlm } = require('./llmGate');
const { getEmailEventColumns } = require('./db');
const normalizeJobFields = require('./normalizeJobFields');
const { shouldSuppressEmail } = require('./suppressEmail');
const { parseJobEmail } = require('./parseJobEmail');
const { extractForwardedOriginalMessage } = require('./forwardedMessage');
const { buildApplicationKey: buildDeterministicApplicationKey } = require('./applicationKey');
const { applyTrackedEmailUsage, applyInboundOutcomeUsage, ensurePlanState } = require('./planUsage');
const {
  normalizeCompany: normalizeValidatedCompany,
  normalizeRole: normalizeValidatedRole
} = require('./validateJobFields');
const {
  applyFieldUpdate,
  normalizeFieldSource,
  normalizeFieldConfidenceForStorage
} = require('./safeFieldUpdate');

async function awaitMaybe(value) {
  return value && typeof value.then === 'function' ? await value : value;
}

function normalizeRowList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.rows)) return value.rows;
  if (value && typeof value === 'object') return [value];
  return [];
}

function boolBind(db, value) {
  if (db && db.isAsync) {
    return Boolean(value);
  }
  return value ? 1 : 0;
}

function normalizeDbBool(value) {
  return value === true || value === 1 || value === '1';
}

const REASON_KEYS = [
  'not_relevant',
  'classified_not_job_related',
  'denylisted',
  'missing_identity',
  'low_confidence',
  'not_confident_for_create',
  'ambiguous_sender',
  'ambiguous_match',
  'ambiguous_match_rejection',
  'ambiguous_linkedin_match',
  'below_threshold',
  'outbound_ignored',
  'provider_filtered',
  'parse_error',
  'duplicate',
  'duplicate_provider_message_id',
  'duplicate_rfc_message_id',
  'matched_existing',
  'auto_created',
  'unsorted_created',
  'plan_limit_reached',
  'global_cap_reached'
];

const HIGH_SIGNAL_TYPES = new Set([
  'offer',
  'interview',
  'interview_requested',
  'interview_scheduled',
  'meeting_requested'
]);

const GENERIC_MAIL_BASES = new Set([
  'gmail',
  'yahoo',
  'outlook',
  'hotmail',
  'protonmail',
  'icloud'
]);

const PARSE_CONFIDENCE_THRESHOLDS = Object.freeze({
  company: 70,
  role: 70,
  status: 60,
  key: 80
});

function initReasonCounters() {
  return REASON_KEYS.reduce((acc, key) => {
    acc[key] = 0;
    return acc;
  }, {});
}

function isHighSignalClassification(classification) {
  const type = String(classification?.detectedType || '').toLowerCase();
  const reason = String(classification?.reason || '').toLowerCase();
  const confidence = Number.isFinite(classification?.confidenceScore) ? classification.confidenceScore : 0;
  if (HIGH_SIGNAL_TYPES.has(type)) {
    return true;
  }
  if (type === 'rejection' && (confidence >= 0.95 || reason === 'rejection_override' || reason === 'rejection_strong')) {
    return true;
  }
  return false;
}

function buildClassificationLogDetails(classification) {
  const debug = classification?.debug && typeof classification.debug === 'object' ? classification.debug : {};
  const matchedKeywords = Array.from(
    new Set(
      [
        ...(Array.isArray(debug.matchedKeywords) ? debug.matchedKeywords : []),
        ...(Array.isArray(debug.rejectionMatches) ? debug.rejectionMatches : []),
        ...(Array.isArray(debug.interviewMatches) ? debug.interviewMatches : []),
        ...(Array.isArray(debug.appliedMatches) ? debug.appliedMatches : [])
      ].filter(Boolean)
    )
  );
  const rejectedKeywords = Array.from(
    new Set(
      [
        ...(Array.isArray(debug.rejectedKeywords) ? debug.rejectedKeywords : []),
        ...(Array.isArray(debug.negativeMatches) ? debug.negativeMatches : [])
      ].filter(Boolean)
    )
  );
  return {
    matched_keywords: matchedKeywords,
    rejected_keywords: rejectedKeywords,
    final_status: mapDetectedTypeToDerivedStatus(classification?.detectedType),
    detected_type: classification?.detectedType || null,
    classification_reason: classification?.reason || null,
    action_needed: Boolean(classification?.actionNeeded || debug.actionNeeded),
    action_reason: classification?.actionReason || debug.actionReason || null
  };
}

function extractSenderEmail(sender) {
  const text = String(sender || '').trim();
  if (!text) {
    return null;
  }
  const angled = text.match(/<([^>]+)>/);
  const candidate = angled && angled[1] ? angled[1] : text;
  const direct = String(candidate).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return direct ? direct[0].toLowerCase() : null;
}

function inferCompanyFromSenderDomain(sender) {
  const senderEmail = extractSenderEmail(sender);
  if (!senderEmail) {
    return null;
  }
  const parts = senderEmail.split('@');
  if (parts.length !== 2) {
    return null;
  }
  const domain = String(parts[1] || '').toLowerCase();
  if (!domain) {
    return null;
  }
  const domainParts = domain.split('.').filter(Boolean);
  if (domainParts.length < 2) {
    return null;
  }
  const base = domainParts[domainParts.length - 2];
  if (!base || GENERIC_MAIL_BASES.has(base)) {
    return null;
  }
  const words = base
    .split(/[-_]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1));
  if (!words.length) {
    return null;
  }
  return words.join(' ');
}

function inferFallbackRole(subject, snippet, bodyText) {
  const text = `${String(subject || '')}\n${String(snippet || '')}\n${String(bodyText || '')}`;
  if (/\b(technical|software|engineer|developer|coding|projects?|resume|transcript)\b/i.test(text)) {
    return 'Technical opportunity';
  }
  return 'Intro call';
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function buildGmailSyncQuery({ afterSeconds, beforeSeconds }) {
  const safeAfter = Number.isFinite(afterSeconds) ? Math.max(0, Math.floor(afterSeconds)) : 0;
  const safeBefore = Number.isFinite(beforeSeconds)
    ? Math.max(safeAfter + 1, Math.ceil(beforeSeconds))
    : safeAfter + 1;
  return `in:anywhere -in:trash -in:spam -from:me -in:sent after:${safeAfter} before:${safeBefore}`;
}

function applyHighSignalFallbackIdentity({
  classification,
  identity,
  rolePayload,
  sender,
  subject,
  snippet,
  bodyText
}) {
  if (!isHighSignalClassification(classification)) {
    return {
      identity,
      rolePayload,
      fallbackApplied: false
    };
  }

  const nextIdentity = { ...(identity || {}) };
  let nextRolePayload = rolePayload;
  let fallbackApplied = false;

  if (String(nextIdentity.companyName || '').includes('@')) {
    nextIdentity.companyName = null;
  }

  if (!nextIdentity.companyName) {
    const inferredFromDomain = inferCompanyFromSenderDomain(sender);
    if (inferredFromDomain) {
      nextIdentity.companyName = inferredFromDomain;
      nextIdentity.companyConfidence = Math.max(nextIdentity.companyConfidence || 0, 0.78);
      nextIdentity.explanation = `${nextIdentity.explanation || 'No identity match.'} Derived company from sender domain for high-signal event.`;
      fallbackApplied = true;
    }
  }

  if (!nextIdentity.companyName) {
    nextIdentity.companyName = 'Direct Outreach';
    nextIdentity.companyConfidence = Math.max(nextIdentity.companyConfidence || 0, 0.72);
    nextIdentity.explanation = `${nextIdentity.explanation || 'No identity match.'} Applied Direct Outreach fallback for high-signal event.`;
    fallbackApplied = true;
  }

  if (!nextRolePayload?.jobTitle) {
    const roleFallback = inferFallbackRole(subject, snippet, bodyText);
    nextRolePayload = {
      jobTitle: roleFallback,
      confidence: 0.66,
      source: 'fallback',
      explanation: 'High-signal scheduling fallback role.'
    };
    fallbackApplied = true;
  }

  if (!nextIdentity.jobTitle && nextRolePayload?.jobTitle) {
    nextIdentity.jobTitle = nextRolePayload.jobTitle;
  }
  if (!Number.isFinite(nextIdentity.roleConfidence) && Number.isFinite(nextRolePayload?.confidence)) {
    nextIdentity.roleConfidence = nextRolePayload.confidence;
  }
  if (!Number.isFinite(nextIdentity.domainConfidence)) {
    nextIdentity.domainConfidence = 0.35;
  }
  if (!Number.isFinite(nextIdentity.matchConfidence)) {
    const companyConf = Number.isFinite(nextIdentity.companyConfidence) ? nextIdentity.companyConfidence : 0;
    const roleConf = Number.isFinite(nextRolePayload?.confidence) ? nextRolePayload.confidence : companyConf;
    nextIdentity.matchConfidence = Math.min(companyConf || 0.72, roleConf || 0.66);
  }

  return {
    identity: nextIdentity,
    rolePayload: nextRolePayload,
    fallbackApplied
  };
}

// Simple in-memory sync progress tracker keyed by sync_id
const syncProgressStore = new Map();
const SYNC_PROGRESS_TTL_MS = 10 * 60 * 1000; // keep completed records around briefly for UI polling

function pruneSyncProgressStore(now = Date.now()) {
  for (const [syncId, entry] of syncProgressStore.entries()) {
    if (!entry) continue;
    if (entry.status === 'running') continue;
    const updatedAt = entry.updatedAt ? Date.parse(entry.updatedAt) : NaN;
    if (!Number.isNaN(updatedAt) && now - updatedAt > SYNC_PROGRESS_TTL_MS) {
      syncProgressStore.delete(syncId);
    }
  }
}

function setSyncProgress(syncId, payload) {
  if (!syncId) return;
  pruneSyncProgressStore();
  const existing = syncProgressStore.get(syncId) || {};
  const total =
    payload.total !== undefined ? payload.total : existing.total !== undefined ? existing.total : null;
  syncProgressStore.set(syncId, {
    syncId,
    status: payload.status || existing.status || 'running',
    phase: payload.phase || existing.phase || 'listing',
    processed: payload.processed ?? existing.processed ?? 0,
    total,
    pagesFetched: payload.pagesFetched ?? existing.pagesFetched ?? 0,
    createdApplications: payload.createdApplications ?? existing.createdApplications ?? 0,
    matchedExisting: payload.matchedExisting ?? existing.matchedExisting ?? 0,
    llmCalls: payload.llmCalls ?? existing.llmCalls ?? 0,
    error: payload.error || null,
    updatedAt: new Date().toISOString()
  });
}

function getSyncProgress(syncId) {
  if (!syncId) return null;
  pruneSyncProgressStore();
  return syncProgressStore.get(syncId) || null;
}

function truncateSnippet(snippet, max = 140) {
  if (!snippet) {
    return null;
  }
  const clean = String(snippet).replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

function decodeBase64Url(value) {
  if (!value) {
    return '';
  }
  const normalized = String(value).replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, '=');
  return Buffer.from(padded, 'base64').toString('utf8');
}

function decodeQuotedPrintable(value) {
  const source = String(value || '');
  if (!source || !/(=\r?\n|=[0-9A-Fa-f]{2})/.test(source)) {
    return source;
  }
  const cleaned = source.replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    const hex = cleaned.slice(i + 1, i + 3);
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(cleaned.charCodeAt(i));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function decodeHtmlEntities(value) {
  const named = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'"
  };
  return String(value || '').replace(/&([a-zA-Z0-9#]+);/g, (match, entity) => {
    const key = String(entity).toLowerCase();
    if (named[key] !== undefined) {
      return named[key];
    }
    if (key.startsWith('#x')) {
      const codePoint = parseInt(key.slice(2), 16);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    if (key.startsWith('#')) {
      const codePoint = parseInt(key.slice(1), 10);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
    }
    return match;
  });
}

function normalizeExtractedText(value) {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stripHtml(value) {
  const withBreaks = String(value || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return normalizeExtractedText(decodeHtmlEntities(withBreaks));
}

function collectTextParts(payload, list = []) {
  if (!payload) {
    return list;
  }
  const mimeType = String(payload.mimeType || '').toLowerCase();
  const body = payload.body || {};
  if (
    mimeType.startsWith('text/plain') ||
    mimeType.startsWith('text/html')
  ) {
    list.push({
      mimeType,
      data: body.data || null,
      attachmentId: body.attachmentId || null
    });
  }
  const parts = payload.parts || [];
  for (const part of parts) {
    collectTextParts(part, list);
  }
  return list;
}

async function loadPartBodyText(part, { gmail, messageId, fetchAttachmentBodies = false } = {}) {
  if (!part) {
    return '';
  }
  let raw = '';
  if (part.data) {
    raw = decodeBase64Url(part.data);
  } else if (part.attachmentId && fetchAttachmentBodies && gmail && messageId) {
    try {
      const attachment = await gmail.users.messages.attachments.get({
        userId: 'me',
        messageId,
        id: part.attachmentId
      });
      raw = decodeBase64Url(attachment?.data?.data);
    } catch (err) {
      if (process.env.DEBUG_INGEST_LINKEDIN === '1') {
        logDebug('ingest.attachment_fetch_failed', {
          messageId,
          attachmentId: part.attachmentId,
          error: err && err.message ? String(err.message) : String(err)
        });
      }
      raw = '';
    }
  }
  if (!raw) {
    return '';
  }
  const decoded = decodeQuotedPrintable(raw);
  if (part.mimeType.startsWith('text/html')) {
    return stripHtml(decoded);
  }
  return normalizeExtractedText(decodeHtmlEntities(decoded));
}

async function extractEmailBodyText(payload, options = {}) {
  if (!payload) {
    return '';
  }
  const parts = collectTextParts(payload, []);
  if (!parts.length) {
    const rootMime = String(payload.mimeType || '').toLowerCase();
    const rootData = payload?.body?.data || null;
    const rootAttachmentId = payload?.body?.attachmentId || null;
    if (rootMime.startsWith('text/plain') || rootMime.startsWith('text/html')) {
      parts.push({ mimeType: rootMime, data: rootData, attachmentId: rootAttachmentId });
    }
  }
  const bodyChunks = [];
  for (const part of parts) {
    const partText = await loadPartBodyText(part, options);
    if (partText) {
      bodyChunks.push(partText);
    }
  }
  return truncateBodyText(bodyChunks.join('\n\n'));
}

function truncateBodyText(text, max = 4000) {
  if (!text) {
    return '';
  }
  const clean = String(text)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

async function extractMessageMetadata(details, options = {}) {
  const headers = details?.payload?.headers || [];
  const sender = parseHeader(headers, 'From');
  const subject = parseHeader(headers, 'Subject');
  const rfcMessageId = parseHeader(headers, 'Message-ID') || null;
  const snippet = details?.snippet || '';
  const internalDate = details?.internalDate ? Number(details.internalDate) : null;
  const bodyText = await extractEmailBodyText(details?.payload, options);
  return { sender, subject, rfcMessageId, snippet, internalDate, bodyText };
}

function parseHeader(headers, name) {
  const header = (headers || []).find(
    (entry) => entry.name && entry.name.toLowerCase() === name.toLowerCase()
  );
  return header?.value || '';
}

function categorizeSenderDomain(sender = '') {
  const domain = sender.includes('@') ? sender.split('@')[1].replace(/[> ]/g, '').toLowerCase() : '';
  if (!domain) return 'unknown';
  if (domain.includes('indeed')) return 'indeed';
  if (domain.includes('greenhouse')) return 'greenhouse';
  if (domain.includes('myworkday') || domain.includes('workday')) return 'workday';
  if (domain.includes('icims')) return 'icims';
  if (domain.includes('workable')) return 'workable';
  if (domain.includes('breezy')) return 'breezy';
  if (domain.includes('applytojob')) return 'applytojob';
  if (domain.includes('lever')) return 'lever';
  if (domain.includes('smartrecruiters')) return 'smartrecruiters';
  if (domain.includes('taleo') || domain.includes('talemetry')) return 'taleo';
  if (domain.includes('ashby')) return 'ashby';
  if (domain.includes('gmail')) return 'gmail';
  return domain;
}

async function recordSkipSample({ db, userId, provider, messageId, sender, subject, reasonCode }) {
  try {
    const res = db
      .prepare(
        `INSERT INTO email_skip_samples
         (id, user_id, provider, provider_message_id, sender, subject, reason_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        crypto.randomUUID(),
        userId,
        provider,
        messageId,
        sender || null,
        subject || null,
        reasonCode,
        new Date().toISOString()
      );
    await awaitMaybe(res);
  } catch (err) {
    logDebug('ingest.skip_sample_failed', { userId, messageId, reasonCode });
  }
}

const COLUMN_TO_PAYLOAD = {
  id: 'id',
  user_id: 'userId',
  provider: 'provider',
  message_id: 'messageId',
  provider_message_id: 'providerMessageId',
  rfc_message_id: 'rfcMessageId',
  sender: 'sender',
  subject: 'subject',
  internal_date: 'internalDate',
  snippet: 'snippet',
  detected_type: 'detectedType',
  confidence_score: 'confidenceScore',
  classification_confidence: 'classificationConfidence',
  identity_confidence: 'identityConfidence',
  identity_company_name: 'identityCompanyName',
  identity_job_title: 'identityJobTitle',
  identity_company_confidence: 'identityCompanyConfidence',
  identity_explanation: 'identityExplanation',
  explanation: 'explanation',
  reason_code: 'reasonCode',
  reason_detail: 'reasonDetail',
  role_title: 'roleTitle',
  role_confidence: 'roleConfidence',
  role_source: 'roleSource',
  role_explanation: 'roleExplanation',
  external_req_id: 'externalReqId',
  ingest_decision: 'ingestDecision',
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  llm_ran: 'llmRan',
  llm_status: 'llmStatus',
  llm_error: 'llmError',
  llm_model: 'llmModel',
  llm_latency_ms: 'llmLatency',
  llm_event_type: 'llmEventType',
  llm_confidence: 'llmConfidence',
  llm_company_name: 'llmCompanyName',
  llm_job_title: 'llmJobTitle',
  llm_external_req_id: 'llmExternalReqId',
  llm_provider_guess: 'llmProviderGuess',
  llm_reason_codes: 'llmReasonCodes',
  llm_raw_json: 'llmRawJson'
};

function normalizeSqliteValue(v) {
  if (v === undefined) return null;
  if (v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Array.isArray(v)) return JSON.stringify(v);
  if (Buffer.isBuffer(v)) return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return v;
}

function insertEmailEventRecord(db, payload) {
  const now = new Date().toISOString();
  const createdAt = payload.createdAt || now;
  const updatedAt = payload.updatedAt || createdAt;

  // SQLite evolves via ALTER TABLE migrations; we probe columns at runtime.
  // Postgres schema is migration-managed; avoid SQLite PRAGMA queries.
  const columnsAvailable = db && db.isAsync ? null : getEmailEventColumns(db);
  const cols = [];
  const placeholders = [];
  const values = [];
  for (const [column, prop] of Object.entries(COLUMN_TO_PAYLOAD)) {
    if (columnsAvailable && !columnsAvailable.has(column)) {
      continue;
    }
    cols.push(column);
    placeholders.push('?');
    if (column === 'llm_ran') {
      values.push(normalizeSqliteValue(payload.llmRan ?? (payload.llmStatus ? 1 : 0)));
    } else if (column === 'created_at') {
      values.push(createdAt);
    } else if (column === 'updated_at') {
      values.push(updatedAt);
    } else if (db && db.isAsync && column === 'internal_date') {
      const raw = payload[prop];
      values.push(raw === null || raw === undefined ? null : new Date(Number(raw)).toISOString());
    } else {
      values.push(normalizeSqliteValue(payload[prop]));
    }
  }
  const sql = `INSERT INTO email_events (${cols.join(',')}) VALUES (${placeholders.join(',')})`;
  if (process.env.NODE_ENV !== 'production') {
    values.forEach((val, idx) => {
      const col = cols[idx];
      const t = typeof val;
      const ok = val === null || t === 'number' || t === 'string' || t === 'bigint' || Buffer.isBuffer(val);
      if (!ok) {
        throw new Error(`Unsupported SQLite bind for column ${col}: ${t}`);
      }
    });
  }
  return db.prepare(sql).run(...values);
}

function updateEmailEventRecord(db, eventId, payload) {
  const now = new Date().toISOString();
  const updatedAt = payload.updatedAt || now;
  const columnsAvailable = db && db.isAsync ? null : getEmailEventColumns(db);
  const assignments = [];
  const values = [];
  for (const [column, prop] of Object.entries(COLUMN_TO_PAYLOAD)) {
    if (column === 'id' || column === 'created_at') {
      continue;
    }
    if (columnsAvailable && !columnsAvailable.has(column)) {
      continue;
    }
    assignments.push(`${column} = ?`);
    if (column === 'llm_ran') {
      values.push(normalizeSqliteValue(payload.llmRan ?? (payload.llmStatus ? 1 : 0)));
    } else if (column === 'updated_at') {
      values.push(updatedAt);
    } else if (db && db.isAsync && column === 'internal_date') {
      const raw = payload[prop];
      values.push(raw === null || raw === undefined ? null : new Date(Number(raw)).toISOString());
    } else {
      values.push(normalizeSqliteValue(payload[prop]));
    }
  }
  if (!assignments.length) {
    return { changes: 0 };
  }
  values.push(eventId);
  const sql = `UPDATE email_events SET ${assignments.join(', ')} WHERE id = ?`;
  return db.prepare(sql).run(...values);
}

function isIndeedApplicationConfirmationEnvelope({ sender, subject, snippet, body } = {}) {
  const senderText = String(sender || '').toLowerCase();
  const subjectText = String(subject || '');
  const source = `${subject || ''}\n${snippet || ''}\n${body || ''}`;
  const senderLooksIndeed =
    /\bindeed\b/i.test(senderText) || /@[^@\s>]*indeed[^@\s>]*\.[a-z]{2,}/i.test(senderText);
  const hasIndeedSubject = /\bindeed application:\s*.+/i.test(subjectText);
  if (!senderLooksIndeed && !hasIndeedSubject) {
    return false;
  }
  const hasConfirmationCue =
    /\bapplication submitted\b/i.test(source) ||
    /\bthe following items were sent to\b/i.test(source) ||
    /\bgood luck\b/i.test(source) ||
    /\b(?:employer|job advertiser) may reach out to you about your application\b/i.test(source);
  const hasAlertCue =
    /\b(job alert|recommended jobs?|jobs? for you|new jobs? in|based on your search|view more jobs)\b/i.test(source);
  return (hasIndeedSubject || hasConfirmationCue) && hasConfirmationCue && !hasAlertCue;
}

function isGenericAppliedConfirmationEnvelope({ sender, subject, snippet, body } = {}) {
  const source = `${subject || ''}\n${snippet || ''}\n${body || ''}`;
  const senderText = String(sender || '').toLowerCase();
  const hasConfirmationCue =
    /\bthank you for applying(?:\s+(?:at|to))?\b/i.test(source) ||
    /\bwe have successfully received your application\b/i.test(source) ||
    /\bwe (?:have )?received your application\b/i.test(source) ||
    /\b(?:it is|your application is)\s+currently under review\b/i.test(source) ||
    /\bcheck the status of your application\b/i.test(source) ||
    /\bapplication (?:status|update)\b/i.test(source);
  const hasInterviewStageCue =
    /\b(?:we(?:'|’)re|we are)\s+pleased to invite you to\b/i.test(source) ||
    /\binvite you to the next step in our hiring process\b/i.test(source) ||
    /\bnext step in our hiring process\b/i.test(source) ||
    /\binitial interview\b/i.test(source) ||
    /\bscreening test\b/i.test(source) ||
    /\battached questions?\b/i.test(source) ||
    /\bsubmit your responses?\b/i.test(source) ||
    /\bprogression to the next stage\b/i.test(source);
  const hasLifecycleCue =
    /\b(application|role|position|candidate|under review|recruit(?:ment|ing)|talent acquisition)\b/i.test(source) ||
    /\b(?:@|^)(?:careers?|jobs?|recruit(?:ing|ment)|talent)\b/i.test(senderText);
  const hasAlertCue =
    /\b(job alert|recommended jobs?|jobs? for you|new jobs? in|based on your search|view more jobs|jobs you may like)\b/i.test(
      source
    );
  return (hasConfirmationCue || hasInterviewStageCue) && hasLifecycleCue && !hasAlertCue;
}

function isLinkedInDuplicateReprocessCandidate(existingEvent) {
  if (!existingEvent || !existingEvent.id) {
    return false;
  }
  const linkedInRejectionEnvelope = isLinkedInJobsUpdateEmail({
    sender: existingEvent.sender || '',
    subject: existingEvent.subject || '',
    snippet: existingEvent.snippet || '',
    body: ''
  });
  const linkedInConfirmationEnvelope = isLinkedInJobsApplicationSentEmail({
    sender: existingEvent.sender || '',
    subject: existingEvent.subject || '',
    snippet: existingEvent.snippet || '',
    body: ''
  });
  if (!linkedInRejectionEnvelope && !linkedInConfirmationEnvelope) {
    return false;
  }
  const detectedType = String(existingEvent.detected_type || '').toLowerCase();
  const reasonCode = String(existingEvent.reason_code || '').toLowerCase();
  const storedRole = String(existingEvent.role_title || existingEvent.identity_job_title || '').toLowerCase();
  const malformedLinkedInRole =
    !storedRole ||
    /your application was sent to/i.test(storedRole) ||
    /linkedin/i.test(storedRole) ||
    storedRole === 'unknown role';
  if (linkedInConfirmationEnvelope) {
    if (!detectedType) {
      return true;
    }
    if (reasonCode && ['classified_not_job_related', 'denylisted', 'below_threshold'].includes(reasonCode)) {
      return true;
    }
    if (detectedType !== 'confirmation') {
      return true;
    }
    return malformedLinkedInRole;
  }
  if (!detectedType) {
    return true;
  }
  return detectedType !== 'rejection';
}

function isIndeedDuplicateReprocessCandidate(existingEvent) {
  if (!existingEvent || !existingEvent.id) {
    return false;
  }
  const senderText = String(existingEvent.sender || '').toLowerCase();
  const subjectText = String(existingEvent.subject || '');
  const snippetText = String(existingEvent.snippet || '');
  const senderLooksIndeed =
    /\bindeed\b/i.test(senderText) || /@[^@\s>]*indeed[^@\s>]*\.[a-z]{2,}/i.test(senderText);
  const looksLikeIndeedLifecycleSubject =
    /\bindeed application:\s*.+/i.test(subjectText) || /\bapplication update\b/i.test(subjectText);
  const likelyAlertEnvelope =
    /\b(job alert|recommended jobs?|jobs? for you|new jobs? in|based on your search|view more jobs)\b/i.test(
      `${subjectText}\n${snippetText}`
    );
  const looksLikeIndeedConfirmation = isIndeedApplicationConfirmationEnvelope({
    sender: senderText,
    subject: subjectText,
    snippet: snippetText,
    body: ''
  });
  if (!looksLikeIndeedConfirmation && !(senderLooksIndeed && looksLikeIndeedLifecycleSubject && !likelyAlertEnvelope)) {
    return false;
  }

  const detectedType = String(existingEvent.detected_type || '').toLowerCase();
  const reasonCode = String(existingEvent.reason_code || '').toLowerCase();
  const ingestDecision = String(existingEvent.ingest_decision || '').toLowerCase();
  const storedRole = String(existingEvent.role_title || existingEvent.identity_job_title || '').toLowerCase();
  const malformedRole =
    !storedRole ||
    storedRole === 'unknown role' ||
    /indeed o['’]clock|application submitted|next steps|company logo|indeed application:/i.test(storedRole);
  const recoverableReason = new Set([
    'classified_not_job_related',
    'denylisted',
    'below_threshold',
    'not_relevant',
    'missing_identity',
    'not_confident_for_create',
    'low_confidence',
    'ambiguous_sender',
    'ambiguous_match',
    'ambiguous_match_rejection'
  ]);

  if (!detectedType) {
    return true;
  }
  if (recoverableReason.has(reasonCode)) {
    return true;
  }
  if (detectedType !== 'confirmation') {
    return true;
  }
  if (!existingEvent.application_id && ingestDecision === 'unsorted') {
    return true;
  }
  return malformedRole;
}

function isDuplicateReprocessCandidate(existingEvent) {
  return (
    isLinkedInDuplicateReprocessCandidate(existingEvent) ||
    isIndeedDuplicateReprocessCandidate(existingEvent) ||
    isGenericDuplicateReprocessCandidate(existingEvent)
  );
}

function isGenericDuplicateReprocessCandidate(existingEvent) {
  if (!existingEvent || !existingEvent.id) {
    return false;
  }
  const looksLikeGenericConfirmation = isGenericAppliedConfirmationEnvelope({
    sender: existingEvent.sender || '',
    subject: existingEvent.subject || '',
    snippet: existingEvent.snippet || '',
    body: ''
  });
  if (!looksLikeGenericConfirmation) {
    return false;
  }
  const detectedType = String(existingEvent.detected_type || '').toLowerCase();
  const reasonCode = String(existingEvent.reason_code || '').toLowerCase();
  const ingestDecision = String(existingEvent.ingest_decision || '').toLowerCase();
  const recoverableReason = new Set([
    'classified_not_job_related',
    'denylisted',
    'below_threshold',
    'not_relevant',
    'missing_identity',
    'not_confident_for_create',
    'low_confidence',
    'ambiguous_sender',
    'ambiguous_match',
    'ambiguous_match_rejection'
  ]);
  if (!detectedType) {
    return true;
  }
  if (recoverableReason.has(reasonCode)) {
    return true;
  }
  if (['interview', 'interview_requested', 'interview_scheduled', 'meeting_requested'].includes(detectedType)) {
    return true;
  }
  if (!existingEvent.application_id && ingestDecision === 'unsorted') {
    return true;
  }
  return false;
}

function hasLinkedInRejectionPhrase(text) {
  return /(?:unfortunately,\s*)?we will not be moving forward with your application/i.test(
    String(text || '')
  );
}

function toValidMs(value) {
  if (!value) {
    return null;
  }
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function pickApplicationAnchorMs(app) {
  return (
    toValidMs(app.applied_at) ||
    toValidMs(app.last_activity_at) ||
    toValidMs(app.updated_at) ||
    toValidMs(app.created_at)
  );
}

function normalizeLinkedInIdentityKey(companyName, roleTitle) {
  const companyKey = normalizeJobIdentity(companyName || null);
  const roleKey = normalizeJobIdentity(roleTitle || null);
  if (!companyKey || !roleKey) {
    return null;
  }
  return `${companyKey}|${roleKey}`;
}

function pickLinkedInMergeWinner(candidates) {
  const scored = [...candidates].sort((a, b) => {
    const scoreA = (a.rejectionCount > 0 ? 2 : 0) + (a.confirmationCount > 0 ? 1 : 0);
    const scoreB = (b.rejectionCount > 0 ? 2 : 0) + (b.confirmationCount > 0 ? 1 : 0);
    if (scoreA !== scoreB) {
      return scoreB - scoreA;
    }
    const anchorA = pickApplicationAnchorMs(a);
    const anchorB = pickApplicationAnchorMs(b);
    if (anchorA && anchorB) {
      return anchorA - anchorB;
    }
    if (anchorA && !anchorB) return -1;
    if (!anchorA && anchorB) return 1;
    return String(a.id).localeCompare(String(b.id));
  });
  return scored[0] || null;
}

async function repairLinkedInSplitApplications(db, userId, { syncStart, syncEnd } = {}) {
  const startIso = syncStart ? new Date(syncStart).toISOString() : new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
  const endIso = syncEnd ? new Date(syncEnd).toISOString() : new Date().toISOString();
  const archivedFalse = boolBind(db, false);
  const archivedTrue = boolBind(db, true);

  const rows = normalizeRowList(
    await awaitMaybe(
      db
        .prepare(
          `SELECT
             a.id,
             a.company,
             a.company_name,
             a.role,
             a.job_title,
             a.applied_at,
             a.last_activity_at,
             a.updated_at,
             a.created_at,
             a.current_status,
             SUM(CASE WHEN e.detected_type = 'rejection' THEN 1 ELSE 0 END) AS rejection_count,
             SUM(CASE WHEN e.detected_type = 'confirmation' THEN 1 ELSE 0 END) AS confirmation_count,
             COUNT(e.id) AS event_count
           FROM job_applications a
           JOIN email_events e ON e.application_id = a.id
           WHERE a.user_id = ?
             AND a.archived = ?
             AND e.user_id = ?
             AND COALESCE(a.applied_at, a.last_activity_at, a.updated_at, a.created_at) >= ?
             AND COALESCE(a.applied_at, a.last_activity_at, a.updated_at, a.created_at) <= ?
             AND lower(e.sender) LIKE ?
           GROUP BY a.id`
        )
        .all(userId, archivedFalse, userId, startIso, endIso, '%jobs-noreply@linkedin.com%')
    )
  );

  const candidates = rows
    .map((row) => {
      const key = normalizeLinkedInIdentityKey(row.company_name || row.company, row.job_title || row.role);
      return {
        ...row,
        identityKey: key,
        rejectionCount: Number(row.rejection_count || 0),
        confirmationCount: Number(row.confirmation_count || 0),
        eventCount: Number(row.event_count || 0)
      };
    })
    .filter((row) => row.identityKey && row.eventCount > 0 && row.eventCount <= 5);

  const byKey = new Map();
  for (const row of candidates) {
    if (!byKey.has(row.identityKey)) {
      byKey.set(row.identityKey, []);
    }
    byKey.get(row.identityKey).push(row);
  }

  let mergedPairs = 0;
  let movedEvents = 0;
  let archivedApps = 0;
  for (const [identityKey, group] of byKey.entries()) {
    if (group.length !== 2) {
      continue;
    }
    const hasRejection = group.some((g) => g.rejectionCount > 0 || String(g.current_status || '').toUpperCase() === 'REJECTED');
    const hasConfirmation = group.some((g) => g.confirmationCount > 0 || String(g.current_status || '').toUpperCase() === 'APPLIED');
    if (!hasRejection || !hasConfirmation) {
      continue;
    }

    const anchors = group.map((g) => pickApplicationAnchorMs(g)).filter((ms) => Number.isFinite(ms));
    if (anchors.length < 2) {
      continue;
    }
    const spanDays = Math.abs(Math.max(...anchors) - Math.min(...anchors)) / (24 * 60 * 60 * 1000);
    if (spanDays > 21) {
      continue;
    }

    const winner = pickLinkedInMergeWinner(group);
    if (!winner) {
      continue;
    }
    const losers = group.filter((g) => g.id !== winner.id);
    if (losers.length !== 1) {
      continue;
    }
    const loser = losers[0];

    const moved = await awaitMaybe(
      db
        .prepare('UPDATE email_events SET application_id = ? WHERE user_id = ? AND application_id = ?')
        .run(winner.id, userId, loser.id)
    );
    const movedCount = Number(moved?.changes || moved?.rowCount || 0);
    if (movedCount <= 0) {
      continue;
    }
    movedEvents += movedCount;

    await awaitMaybe(
      db
        .prepare('UPDATE job_applications SET archived = ?, user_override = ?, updated_at = ? WHERE user_id = ? AND id = ?')
        .run(archivedTrue, archivedTrue, new Date().toISOString(), userId, loser.id)
    );
    archivedApps += 1;
    mergedPairs += 1;

    await awaitMaybe(runStatusInferenceForApplication(db, userId, winner.id));

    if (process.env.DEBUG_INGEST_LINKEDIN_MATCH === '1') {
      logDebug('ingest.linkedin_repair_merge_applied', {
        userId,
        identityKey,
        winnerId: winner.id,
        loserId: loser.id,
        movedEvents: movedCount,
        spanDays: Number(spanDays.toFixed(3))
      });
    }
  }

  if (process.env.DEBUG_INGEST_LINKEDIN_MATCH === '1') {
    logDebug('ingest.linkedin_repair_merge_summary', {
      userId,
      syncStart: startIso,
      syncEnd: endIso,
      candidateCount: candidates.length,
      mergedPairs,
      movedEvents,
      archivedApps
    });
  }

  return {
    mergedPairs,
    movedEvents,
    archivedApps
  };
}

async function syncGmailMessages({
  db,
  userId,
  days = 30,
  maxResults = 100,
  syncId = null,
  mode = 'days',
  timeWindowStart = null,
  timeWindowEnd = null,
  authClientOverride = null,
  gmailServiceOverride = null,
  authenticatedUserEmailOverride = null
}) {
  const authClient = authClientOverride || (await getAuthorizedClient(db, userId));
  if (!authClient && !gmailServiceOverride) {
    return { status: 'not_connected' };
  }

  const gmail = gmailServiceOverride || google.gmail({ version: 'v1', auth: authClient });
  let authenticatedUserEmail = normalizeEmail(authenticatedUserEmailOverride);
  if (!authenticatedUserEmail) {
    try {
      authenticatedUserEmail = normalizeEmail(await fetchConnectedEmail(authClient));
    } catch (_) {
      authenticatedUserEmail = '';
    }
  }
  let pageToken;
  let fetched = 0;
  let pagesFetched = 0;
  let totalMessagesListed = 0;
  let created = 0;
  let skippedDuplicate = 0;
  let skippedNotJob = 0;
  let matchedExisting = 0;
  let createdApplications = 0;
  let unsortedCreated = 0;
  let jobRelatedCandidates = 0;
  let filteredOutDenylist = 0;
  let classifiedConfirmation = 0;
  let classifiedRejection = 0;
  let storedEventsTotal = 0;
  let storedEventsConfirmation = 0;
  let storedEventsRejection = 0;
  let matchedEventsConfirmation = 0;
  let matchedEventsRejection = 0;
  let createdAppsConfirmation = 0;
  let createdAppsRejectionOnly = 0;
  let unsortedConfirmationTotal = 0;
  let updatedRejectedTotal = 0;
  let updatedAppliedTotal = 0;
  let unsortedRejectionTotal = 0;
  let skippedDuplicatesProvider = 0;
  let skippedDuplicatesRfc = 0;
  let linkedInRepairMergedPairs = 0;
  let linkedInRepairMovedEvents = 0;
  let linkedInRepairArchivedApps = 0;
  let llmCalls = 0;
  let llmCacheHits = 0;
  let llmFailures = 0;
  let llmUpgradedConfirmations = 0;
  let llmUpgradedRejections = 0;
  let llmAgreements = 0;
  let llmDisagreements = 0;
  let llmUsedIdentity = 0;
  let llmUsedType = 0;
  let llmUsedReqId = 0;
  let llmUsedRole = 0;
  let stoppedReason = 'completed';
  const messageSourceCounts = {};
  const reasons = initReasonCounters();

  const requestedDays = Math.max(1, Math.min(days, 365));
  const parsedWindowEnd = new Date(timeWindowEnd || new Date());
  const safeWindowEnd = Number.isNaN(parsedWindowEnd.getTime()) ? new Date() : parsedWindowEnd;
  const parsedWindowStart = new Date(
    timeWindowStart || new Date(safeWindowEnd.getTime() - requestedDays * 24 * 60 * 60 * 1000)
  );
  let safeWindowStart = Number.isNaN(parsedWindowStart.getTime())
    ? new Date(safeWindowEnd.getTime() - requestedDays * 24 * 60 * 60 * 1000)
    : parsedWindowStart;
  if (safeWindowStart.getTime() >= safeWindowEnd.getTime()) {
    safeWindowStart = new Date(safeWindowEnd.getTime() - 60 * 1000);
  }
  const queryDays = Math.max(
    1,
    Math.round((safeWindowEnd.getTime() - safeWindowStart.getTime()) / (24 * 60 * 60 * 1000))
  );
  const afterSeconds = Math.floor(safeWindowStart.getTime() / 1000);
  const beforeSeconds = Math.max(afterSeconds + 1, Math.ceil(safeWindowEnd.getTime() / 1000));
  const gmailQuery = buildGmailSyncQuery({
    afterSeconds,
    beforeSeconds
  });
  logInfo('ingest.start', {
    userId,
    mode,
    days: queryDays,
    maxResults,
    gmailQuery,
    syncId,
    timeWindowStart: safeWindowStart.toISOString(),
    timeWindowEnd: safeWindowEnd.toISOString()
  });
  const limit = Math.max(1, Math.min(maxResults, 2000));

  setSyncProgress(syncId, {
    status: 'running',
    phase: 'listing',
    processed: 0,
    total: limit,
    pagesFetched: 0
  });

  do {
    if (fetched >= limit) {
      break;
    }
    const list = await gmail.users.messages.list({
      userId: 'me',
      q: gmailQuery,
      maxResults: Math.min(100, limit - fetched),
      pageToken
    });

    pagesFetched += 1;
    const messages = list.data.messages || [];
    const estimate = list.data.resultSizeEstimate;
    // Treat limit as total so progress is determinate even before all pages are known
    const totalForRun = limit;
    if (Number.isFinite(estimate)) {
      setSyncProgress(syncId, { total: estimate });
    }
    totalMessagesListed += messages.length;
    setSyncProgress(syncId, {
      phase: 'fetching',
      pagesFetched,
      processed: fetched,
      total: Number.isFinite(estimate) ? estimate : totalForRun
    });
    for (const message of messages) {
      if (fetched >= limit) {
        break;
      }
      const existingProvider = await awaitMaybe(
        db
          .prepare(
            `SELECT id, application_id, sender, subject, snippet, detected_type, reason_code, ingest_decision,
                    role_title, identity_job_title, created_at
             FROM email_events
             WHERE user_id = ? AND provider = ? AND (provider_message_id = ? OR message_id = ?)`
          )
          .get(userId, 'gmail', message.id, message.id)
      );
      const shouldReprocessLinkedInDuplicate = isLinkedInDuplicateReprocessCandidate(existingProvider);
      const shouldReprocessDuplicate = isDuplicateReprocessCandidate(existingProvider);
      const existingIndeedConfirmationEnvelope = isIndeedApplicationConfirmationEnvelope({
        sender: existingProvider?.sender || '',
        subject: existingProvider?.subject || '',
        snippet: existingProvider?.snippet || '',
        body: ''
      });
      if (
        shouldReprocessLinkedInDuplicate &&
        process.env.DEBUG_INGEST_LINKEDIN === '1' &&
        /jobs-noreply@linkedin\.com/i.test(String(existingProvider?.sender || ''))
      ) {
        logDebug('ingest.linkedin_jobs_reprocess_duplicate', {
          providerMessageId: message.id,
          subject: existingProvider.subject || null,
          sender: existingProvider.sender || null,
          existingDetectedType: existingProvider.detected_type || null,
          existingReasonCode: existingProvider.reason_code || null,
          existingDecision: existingProvider.ingest_decision || null
        });
      }
      if (shouldReprocessDuplicate && existingIndeedConfirmationEnvelope) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'duplicate_reprocess_candidate',
          reason_code: existingProvider?.reason_code || null,
          ingest_decision: existingProvider?.ingest_decision || null,
          existing_detected_type: existingProvider?.detected_type || null,
          existing_role: existingProvider?.role_title || existingProvider?.identity_job_title || null
        });
      }
      if (existingProvider && !shouldReprocessDuplicate) {
        skippedDuplicate += 1;
        reasons.duplicate += 1;
        reasons.duplicate_provider_message_id += 1;
        skippedDuplicatesProvider += 1;
        fetched += 1;
        if (
          process.env.DEBUG_INGEST_LINKEDIN === '1' &&
          /jobs-noreply@linkedin\.com/i.test(String(existingProvider.sender || ''))
        ) {
          logDebug('ingest.linkedin_jobs_duplicate_skipped', {
            providerMessageId: message.id,
            subject: existingProvider.subject || null,
            sender: existingProvider.sender || null,
            duplicateReason: 'existing_email_event',
            existingDetectedType: existingProvider.detected_type || null,
            existingReasonCode: existingProvider.reason_code || null,
            existingDecision: existingProvider.ingest_decision || null
          });
        }
        if (existingIndeedConfirmationEnvelope) {
          logDebug('ingest.indeed_confirmation_trace', {
            userId,
            messageId: message.id,
            stage: 'duplicate_skipped',
            reason: 'duplicate_provider_message_id',
            reason_code: existingProvider.reason_code || null,
            ingest_decision: existingProvider.ingest_decision || null,
            existing_detected_type: existingProvider.detected_type || null
          });
        }
        logDebug('ingest.skip_duplicate', {
          userId,
          messageId: message.id,
          reason: 'duplicate_provider_message_id'
        });
        continue;
      }

      const details = await gmail.users.messages.get({
        userId: 'me',
        id: message.id,
        format: 'full'
      });

      const previewHeaders = details.data?.payload?.headers || [];
      const previewSender = parseHeader(previewHeaders, 'From');
      const previewSubject = parseHeader(previewHeaders, 'Subject');
      const shouldFetchLinkedInAttachments = isLinkedInJobsUpdateEmail({
        sender: previewSender,
        subject: previewSubject,
        snippet: details.data?.snippet || '',
        body: ''
      });

      const {
        sender,
        subject,
        rfcMessageId,
        snippet,
        internalDate,
        bodyText
      } = await extractMessageMetadata(details.data, {
        gmail,
        messageId: message.id,
        fetchAttachmentBodies: shouldFetchLinkedInAttachments
      });
      const messageLabels = Array.isArray(details?.data?.labelIds) ? details.data.labelIds : [];
      const outboundMessage = isOutboundUserMessage({
        sender,
        authenticatedUserEmail,
        messageLabels
      });
      if (outboundMessage) {
        skippedNotJob += 1;
        reasons.outbound_ignored += 1;
        await recordSkipSample({
          db,
          userId,
          provider: 'gmail',
          messageId: message.id,
          sender,
          subject,
          reasonCode: 'outbound_ignored'
        });
        fetched += 1;
        logDebug('ingest.skip_outbound', {
          userId,
          messageId: message.id,
          sender: sender || null
        });
        continue;
      }
      const sourceBucket = categorizeSenderDomain(sender);
      messageSourceCounts[sourceBucket] = (messageSourceCounts[sourceBucket] || 0) + 1;

      if (rfcMessageId) {
        const existingRfc = await awaitMaybe(
          db
            .prepare('SELECT id FROM email_events WHERE user_id = ? AND provider = ? AND rfc_message_id = ?')
            .get(userId, 'gmail', rfcMessageId)
        );
        const isSameReprocessEvent =
          shouldReprocessDuplicate &&
          existingProvider &&
          existingRfc &&
          String(existingRfc.id) === String(existingProvider.id);
        if (existingRfc && !isSameReprocessEvent) {
          skippedDuplicate += 1;
          reasons.duplicate += 1;
          reasons.duplicate_rfc_message_id += 1;
          skippedDuplicatesRfc += 1;
          fetched += 1;
          if (
            isIndeedApplicationConfirmationEnvelope({
              sender,
              subject,
              snippet,
              body: bodyText
            })
          ) {
            logDebug('ingest.indeed_confirmation_trace', {
              userId,
              messageId: message.id,
              stage: 'duplicate_rfc_skipped',
              reason: 'duplicate_rfc_message_id'
            });
          }
          logDebug('ingest.skip_duplicate', {
            userId,
            messageId: message.id,
            reason: 'duplicate_rfc_message_id'
          });
          continue;
        }
      }

      const linkedInJobsUpdate = isLinkedInJobsUpdateEmail({ subject, snippet, sender, body: bodyText });
      if (process.env.DEBUG_INGEST_LINKEDIN === '1' && /jobs-noreply@linkedin\.com/i.test(String(sender || ''))) {
        logDebug('ingest.linkedin_jobs_fetched', {
          providerMessageId: message.id,
          subject: subject || null,
          sender: sender || null,
          isLinkedInJobsUpdate: linkedInJobsUpdate,
          reprocessingDuplicate: Boolean(shouldReprocessLinkedInDuplicate),
          snippetLength: String(snippet || '').length,
          snippetPreview: truncateSnippet(snippet, 120),
          bodyTextLength: String(bodyText || '').length,
          bodyHasRejectionPhrase: hasLinkedInRejectionPhrase(bodyText),
          fetchedAttachmentBodies: shouldFetchLinkedInAttachments
        });
      }
      const indeedConfirmationTrace = isIndeedApplicationConfirmationEnvelope({
        sender,
        subject,
        snippet,
        body: bodyText
      });
      if (indeedConfirmationTrace) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'retrieved',
          sender: sender || null,
          normalized_subject: String(subject || '').replace(/\s+/g, ' ').trim() || null
        });
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'dedupe_decision',
          existing_event_id: existingProvider?.id || null,
          reprocess_duplicate: Boolean(shouldReprocessDuplicate),
          decision: shouldReprocessDuplicate ? 'reprocess_existing' : 'process_as_new'
        });
      }
      const relevanceDecision = isRelevantApplicationEmail({
        subject,
        snippet,
        sender,
        body: bodyText
      });
      logDebug('ingest.relevance_filter', {
        userId,
        messageId: message.id,
        relevance_decision: relevanceDecision.isRelevant ? 'relevant' : 'ignored',
        matched_keywords: relevanceDecision.matchedKeywords || [],
        rejected_keywords: relevanceDecision.rejectedKeywords || [],
        reason: relevanceDecision.reason || null
      });
      if (indeedConfirmationTrace) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'relevance',
          relevance_decision: relevanceDecision.isRelevant ? 'relevant' : 'ignored',
          matched_keywords: relevanceDecision.matchedKeywords || [],
          rejected_keywords: relevanceDecision.rejectedKeywords || [],
          reason: relevanceDecision.reason || null
        });
      }
      if (!relevanceDecision.isRelevant) {
        const relevanceReasonCode = String(relevanceDecision.reason || 'not_relevant').trim() || 'not_relevant';
        skippedNotJob += 1;
        reasons.not_relevant += 1;
        if (
          relevanceReasonCode === 'excluded_non_job_linkedin_notification' ||
          relevanceReasonCode === 'excluded_social_analytics_email'
        ) {
          reasons.provider_filtered += 1;
        }
        await recordSkipSample({
          db,
          userId,
          provider: 'gmail',
          messageId: message.id,
          sender,
          subject,
          reasonCode: relevanceReasonCode
        });
        fetched += 1;
        logDebug('ingest.skip_not_relevant', {
          userId,
          messageId: message.id,
          reasonCode: relevanceReasonCode,
          matchedKeywords: relevanceDecision.matchedKeywords || [],
          rejectedKeywords: relevanceDecision.rejectedKeywords || []
        });
        if (indeedConfirmationTrace) {
          logDebug('ingest.indeed_confirmation_trace', {
            userId,
            messageId: message.id,
            stage: 'skipped_not_relevant'
          });
        }
        continue;
      }
      const classification = classifyEmail({
        subject,
        snippet,
        sender,
        body: bodyText,
        authenticatedUserEmail,
        messageLabels
      });
      const classificationDetails = buildClassificationLogDetails(classification);
      logDebug('ingest.classification_decision', {
        userId,
        messageId: message.id,
        relevance_decision: 'relevant',
        classification_reason: classificationDetails.classification_reason,
        matched_keywords: classificationDetails.matched_keywords,
        rejected_keywords: classificationDetails.rejected_keywords,
        final_status: classificationDetails.final_status,
        detected_type: classificationDetails.detected_type,
        action_needed: classificationDetails.action_needed,
        action_reason: classificationDetails.action_reason
      });
      if (indeedConfirmationTrace) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'classification',
          classification_reason: classificationDetails.classification_reason,
          matched_keywords: classificationDetails.matched_keywords,
          rejected_keywords: classificationDetails.rejected_keywords,
          final_status: classificationDetails.final_status,
          detected_type: classificationDetails.detected_type,
          action_needed: classificationDetails.action_needed,
          action_reason: classificationDetails.action_reason
        });
      }
      if (
        process.env.DEBUG_INGEST_LINKEDIN === '1' &&
        linkedInJobsUpdate &&
        (!classification.isJobRelated || classification.detectedType === 'confirmation')
      ) {
        const linkedInText = `${subject || ''}\n${snippet || ''}\n${bodyText || ''}`;
        const linkedInIdentity = extractThreadIdentity({ subject, sender, snippet, bodyText });
        const hasUnfortunatelyMovingForward =
          /unfortunately,\s*we will not be moving forward with your application/i.test(linkedInText);
        const hasMovingForwardExact =
          /we will not be moving forward with your application/i.test(linkedInText);
        const hasNotBeMovingForward =
          /not be moving forward with your application/i.test(linkedInText);
        const snippetHasRejectionPhrase = hasLinkedInRejectionPhrase(snippet);
        const bodyHasRejectionPhrase = hasLinkedInRejectionPhrase(bodyText);
        logDebug('ingest.linkedin_jobs_classification_debug', {
          providerMessageId: message.id,
          subject: subject || null,
          sender: sender || null,
          hasSubjectPattern: /^your application to\s+.+\s+at\s+.+/i.test(String(subject || '')),
          hasUpdateFromPattern: /your update from\s+.+/i.test(linkedInText),
          hasUnfortunatelyMovingForward,
          hasMovingForwardExact,
          hasNotBeMovingForward,
          snippetHasRejectionPhrase,
          bodyHasRejectionPhrase,
          extractedCompany: linkedInIdentity?.companyName || null,
          extractedRole: linkedInIdentity?.jobTitle || null,
          classification: classification.detectedType || null,
          isJobRelated: Boolean(classification.isJobRelated),
          reason: classification.reason || null
        });
      }
      const parsedEmail = await parseJobEmail({
        fromEmail: sender,
        fromDomain: sender ? String(sender).toLowerCase().split('@')[1] || '' : '',
        subject,
        text: bodyText,
        html: '',
        headers: previewHeaders,
        db,
        userId
      });

      const parseConfidence = parsedEmail?.confidence || {};
      const parsedDetectedType = mapParsedStatusToDetectedType(parsedEmail?.status);
      const parserHasHighSignal =
        parsedDetectedType &&
        Number(parseConfidence.status || 0) >= PARSE_CONFIDENCE_THRESHOLDS.status &&
        (parsedEmail?.company || parsedEmail?.role);
      if (indeedConfirmationTrace) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'parser',
          provider_detected: parsedEmail?.providerId || null,
          parser_chosen: parsedEmail?.providerId || null,
          derived_company: parsedEmail?.company || null,
          derived_role: parsedEmail?.role || null,
          parser_status: parsedEmail?.status || null,
          company_source: parsedEmail?.parserDebug?.company_source || null,
          role_source: parsedEmail?.parserDebug?.role_source || null
        });
      }

      if (!classification.isJobRelated && !parserHasHighSignal) {
        skippedNotJob += 1;
        let reasonCode = 'classified_not_job_related';
        if (classification.reason === 'denylisted') {
          reasonCode = 'denylisted';
          filteredOutDenylist += 1;
        } else if (classification.reason === 'newsletter_digest') {
          reasonCode = 'newsletter_digest';
        } else if (classification.reason === 'below_threshold') {
          reasonCode = 'below_threshold';
        }
        if (reasonCode === 'denylisted') {
          reasons.denylisted += 1;
        } else if (reasonCode === 'below_threshold') {
          reasons.below_threshold += 1;
        } else {
          reasons.classified_not_job_related += 1;
        }
        if (process.env.DEBUG_INGEST_LINKEDIN === '1' && linkedInJobsUpdate) {
          logDebug('ingest.linkedin_jobs_dropped', {
            providerMessageId: message.id,
            subject: subject || null,
            sender: sender || null,
            reasonCode,
            classifierReason: classification.reason || null,
            classifierType: classification.detectedType || null
          });
        }
        await recordSkipSample({
          db,
          userId,
          provider: 'gmail',
          messageId: message.id,
          sender,
          subject,
          reasonCode
        });
        fetched += 1;
        logDebug('ingest.skip_not_job', {
          userId,
          messageId: message.id,
          reasonCode,
          classifierReason: classification.reason || null,
          classifierType: classification.detectedType || null,
          explanation: classification.explanation,
          relevanceReason: relevanceDecision.reason || null
        });
        if (indeedConfirmationTrace) {
          logDebug('ingest.indeed_confirmation_trace', {
            userId,
            messageId: message.id,
            stage: 'skipped_not_job_related',
            reason_code: reasonCode
          });
        }
        continue;
      }
      jobRelatedCandidates += 1;
      if (classification.detectedType === 'confirmation') {
        classifiedConfirmation += 1;
      }
      if (classification.detectedType === 'rejection') {
        classifiedRejection += 1;
      }

      const usageResult = await Promise.resolve(applyTrackedEmailUsage(db, {
        userId,
        isJobRelated: true,
        newEvent: !shouldReprocessDuplicate
      }));

      if (!usageResult.allowed) {
        const reasonCode = usageResult.reason === 'global_cap_reached'
          ? 'global_cap_reached'
          : 'plan_limit_reached';
        reasons[reasonCode] = (reasons[reasonCode] || 0) + 1;
        skippedNotJob += 1;
        await recordSkipSample({
          db,
          userId,
          provider: 'gmail',
          messageId: message.id,
          sender,
          subject,
          reasonCode
        });
        fetched += 1;
        logDebug('ingest.plan_limit_block', {
          userId,
          messageId: message.id,
          reason: usageResult.reason,
          plan: usageResult.plan || null,
          global: usageResult.global || null
        });
        continue;
      }

      setSyncProgress(syncId, {
        phase: 'classifying',
        processed: fetched,
        pagesFetched,
        total: Number.isFinite(estimate) ? estimate : totalForRun
      });

      const identity = extractThreadIdentity({ subject, sender, snippet, bodyText });
      const indeedApplyDebugEnabled =
        process.env.JOBTRACK_LOG_LEVEL === 'debug' || String(process.env.DEBUG_INGEST_INDEED_MATCH || '') === '1';
      if (indeedApplyDebugEnabled && /indeedapply@indeed\.com/i.test(String(sender || ''))) {
        logDebug('ingest.indeed_apply_identity', {
          providerMessageId: message.id,
          subject: subject || null,
          sender: sender || null,
          providerHint: identity?.providerHint || null,
          extractedCompany: identity?.companyName || null,
          extractedRole: identity?.jobTitle || null,
          companyConfidence: identity?.companyConfidence || 0,
          roleConfidence: identity?.roleConfidence || 0,
          explanation: identity?.explanation || null
        });
      }
      const roleResult = extractJobTitle({
        subject,
        snippet,
        bodyText,
        sender,
        companyName: identity.companyName
      });
      const rolePayload = roleResult && roleResult.jobTitle ? roleResult : null;
      const parsedCompanyCandidate =
        Number(parseConfidence.company || 0) >= PARSE_CONFIDENCE_THRESHOLDS.company
          ? parsedEmail?.company || null
          : null;
      const parsedRoleCandidate =
        Number(parseConfidence.role || 0) >= PARSE_CONFIDENCE_THRESHOLDS.role ? parsedEmail?.role || null : null;
      const bestCompanyCandidate = parsedCompanyCandidate || identity.companyName || null;
      const bestRoleCandidate = parsedRoleCandidate || rolePayload?.jobTitle || identity.jobTitle || null;

      const reqResult = extractExternalReqId({ subject, snippet, bodyText });
      let externalReqId = reqResult.externalReqId || null;
      let effectiveClassification = { ...classification };
      if (parsedDetectedType && Number(parseConfidence.status || 0) >= PARSE_CONFIDENCE_THRESHOLDS.status) {
        effectiveClassification = {
          ...effectiveClassification,
          isJobRelated: true,
          detectedType: parsedDetectedType,
          confidenceScore: Math.max(
            Number(parseConfidence.status || 0) / 100,
            Number.isFinite(classification.confidenceScore) ? classification.confidenceScore : 0.7
          ),
          explanation: classification.explanation || 'provider_parser',
          reason: 'parser_high_confidence'
        };
      }
      let effectiveIdentity = { ...identity };
      if (bestCompanyCandidate) {
        effectiveIdentity.companyName = bestCompanyCandidate;
        if (parsedCompanyCandidate) {
          effectiveIdentity.companyConfidence = Math.max(
            Number(parseConfidence.company || 0) / 100,
            Number(effectiveIdentity.companyConfidence || 0)
          );
          effectiveIdentity.explanation = 'provider_parser';
        }
      }
      let effectiveRole = rolePayload;
      if (parsedRoleCandidate) {
        effectiveRole = {
          jobTitle: parsedRoleCandidate,
          confidence: Number(parseConfidence.role || 0) / 100,
          source: `${parsedEmail?.providerId || 'parser'}_parser`,
          explanation: 'provider_parser'
        };
      } else if (!effectiveRole && bestRoleCandidate) {
        effectiveRole = {
          jobTitle: bestRoleCandidate,
          confidence: Number(rolePayload?.confidence || identity.roleConfidence || 0),
          source: rolePayload?.source || identity.explanation || null,
          explanation: rolePayload?.explanation || identity.explanation || null
        };
      }
      let llmStatus = 'skipped';
      let llmError = null;
      let llmModel = null;
      let llmLatency = null;
      let llmReasonCodes = [];
      let llmRaw = null;

      const gate = shouldInvokeLlm({
        classification,
        extracted: identity,
        matchResult: null,
        reason: null
      });
      const llmConfig = getLlmConfig();
      const maxCalls = llmConfig.maxCallsPerSync || 20;
      if (gate.invoke && llmCalls < maxCalls) {
        llmCalls += 1;
        llmReasonCodes = gate.why;
        const llmResponse = await runLlmExtraction({
          subject,
          snippet,
          from: sender,
          to: null,
          date: internalDate ? new Date(internalDate).toISOString() : null,
          headers: { rfcMessageId },
          provider: 'gmail',
          messageId: message.id,
          bodyText
        });
        llmModel = llmResponse.model || null;
        llmLatency = llmResponse.latencyMs || null;
        llmStatus = llmResponse.ok ? 'ok' : llmResponse.skipped ? 'skipped' : 'failed';
        if (llmResponse.ok && llmResponse.data) {
          llmRaw = JSON.stringify(llmResponse.data);
          const llmData = llmResponse.data;
          const agreeType = llmData.event_type === classification.detectedType;
          if (agreeType) {
            llmAgreements += 1;
          } else {
            llmDisagreements += 1;
          }
          const llmConf = llmData.confidence || 0;
          const safeUse = llmConf >= 0.85;
          if (safeUse && (!effectiveIdentity.companyName || effectiveIdentity.companyConfidence < 0.85)) {
            if (llmData.company_name) {
              effectiveIdentity = {
                ...effectiveIdentity,
                companyName: llmData.company_name,
                companyConfidence: llmConf,
                explanation: 'LLM'
              };
              llmUsedIdentity += 1;
            }
          }
          if (safeUse && (!effectiveRole || !effectiveRole.jobTitle) && llmData.job_title) {
            effectiveRole = {
              jobTitle: llmData.job_title,
              confidence: llmConf,
              source: 'llm',
              explanation: 'LLM'
            };
            llmUsedRole += 1;
          }
          if (safeUse && llmData.external_req_id && !externalReqId) {
            externalReqId = llmData.external_req_id;
            llmUsedReqId += 1;
          }
          if (safeUse && !classification.isJobRelated && llmData.is_job_related) {
            effectiveClassification = {
              isJobRelated: true,
              detectedType: llmData.event_type === 'non_job' ? 'other_job_related' : llmData.event_type,
              confidenceScore: llmConf,
              explanation: 'LLM',
              reason: 'llm'
            };
            llmUsedType += 1;
          }
        } else {
          llmError = llmResponse.error || llmResponse.reason || null;
          if (!llmResponse.skipped) {
            llmFailures += 1;
          }
        }
      }

      const highSignalFallback = applyHighSignalFallbackIdentity({
        classification: effectiveClassification,
        identity: effectiveIdentity,
        rolePayload: effectiveRole,
        sender,
        subject,
        snippet,
        bodyText
      });
      effectiveIdentity = highSignalFallback.identity;
      effectiveRole = highSignalFallback.rolePayload;

      if (process.env.JOBTRACK_LOG_LEVEL === 'debug' && isHighSignalClassification(effectiveClassification)) {
        logDebug('ingest.high_signal_classification', {
          providerMessageId: message.id,
          sender: sender || null,
          subject: subject || null,
          detectedType: effectiveClassification.detectedType || null,
          confidenceScore: effectiveClassification.confidenceScore || null,
          reason: effectiveClassification.reason || null,
          extractedCompany: effectiveIdentity.companyName || null,
          extractedRole: effectiveRole?.jobTitle || effectiveIdentity.jobTitle || null,
          fallbackApplied: highSignalFallback.fallbackApplied
        });
      }

      const nowIso = new Date().toISOString();
      const eventId = shouldReprocessDuplicate && existingProvider?.id
        ? existingProvider.id
        : crypto.randomUUID();
      const existingCreatedAtMs =
        shouldReprocessDuplicate && existingProvider?.created_at
          ? Date.parse(String(existingProvider.created_at))
          : NaN;
      const createdAt =
        Number.isFinite(existingCreatedAtMs)
          ? new Date(existingCreatedAtMs).toISOString()
          : nowIso;
      const identityConfidence = effectiveIdentity.matchConfidence || 0;
      const eventPayload = {
        id: eventId,
        userId,
        provider: 'gmail',
        messageId: message.id,
        providerMessageId: message.id,
        rfcMessageId: rfcMessageId || null,
        sender: sender || null,
        subject: subject || null,
        internalDate,
        snippet: truncateSnippet(snippet),
        detectedType: effectiveClassification.detectedType,
        confidenceScore: effectiveClassification.confidenceScore,
        classificationConfidence: effectiveClassification.confidenceScore,
        identityConfidence,
        identityCompanyName: effectiveIdentity.companyName || null,
        identityJobTitle: effectiveIdentity.jobTitle || null,
        identityCompanyConfidence: effectiveIdentity.companyConfidence || null,
        identityExplanation: effectiveIdentity.explanation || null,
        explanation: effectiveClassification.explanation,
        reasonCode: null,
        reasonDetail: null,
        roleTitle: effectiveRole?.jobTitle || null,
        roleConfidence: Number.isFinite(effectiveRole?.confidence) ? effectiveRole.confidence : null,
        roleSource: effectiveRole?.source || null,
        roleExplanation: effectiveRole?.explanation || null,
        externalReqId,
        ingestDecision: null,
        createdAt,
        llmStatus,
        llmError,
        llmModel,
        llmLatency,
        llmEventType: llmStatus === 'ok' ? effectiveClassification.detectedType : null,
        llmConfidence: llmStatus === 'ok' ? effectiveClassification.confidenceScore : null,
        llmCompanyName: llmStatus === 'ok' ? effectiveIdentity.companyName : null,
        llmJobTitle: llmStatus === 'ok' ? effectiveRole?.jobTitle || null : null,
        llmExternalReqId: llmStatus === 'ok' ? externalReqId : null,
        llmReasonCodes: llmReasonCodes.length ? JSON.stringify(llmReasonCodes) : null,
        llmRawJson: llmRaw
      };
      if (shouldReprocessDuplicate) {
        await awaitMaybe(updateEmailEventRecord(db, eventId, eventPayload));
      } else {
        await awaitMaybe(insertEmailEventRecord(db, eventPayload));
      }
      if (indeedConfirmationTrace) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'persist_event',
          persistence_decision: shouldReprocessDuplicate ? 'updated_existing_event' : 'inserted_new_event',
          event_id: eventId
        });
      }
      storedEventsTotal += 1;
      if (classification.detectedType === 'confirmation') {
        storedEventsConfirmation += 1;
      }
      if (classification.detectedType === 'rejection') {
        storedEventsRejection += 1;
      }

      const matchResult = await awaitMaybe(matchAndAssignEvent({
        db,
        userId,
        event: {
          id: eventId,
          sender,
          subject,
          snippet,
          internal_date: internalDate,
          detected_type: effectiveClassification.detectedType,
          confidence_score: effectiveClassification.confidenceScore,
          classification_confidence: effectiveClassification.confidenceScore,
          classification_reason: effectiveClassification.reason || null,
          bodyText,
          role_title: effectiveRole?.jobTitle || null,
          role_confidence: Number.isFinite(effectiveRole?.confidence) ? effectiveRole.confidence : null,
          role_source: effectiveRole?.source || null,
          role_explanation: effectiveRole?.explanation || null,
          external_req_id: externalReqId,
          created_at: createdAt
        },
        identity: effectiveIdentity
      }));
      const priorApplicationId =
        shouldReprocessDuplicate && existingProvider?.application_id
          ? String(existingProvider.application_id)
          : null;
      const matchedApplicationId = matchResult?.applicationId ? String(matchResult.applicationId) : null;
      if (
        priorApplicationId &&
        matchedApplicationId &&
        priorApplicationId !== matchedApplicationId
      ) {
        try {
          const remaining = await awaitMaybe(
            db
              .prepare('SELECT COUNT(*) AS count FROM email_events WHERE user_id = ? AND application_id = ?')
              .get(userId, priorApplicationId)
          );
          const remainingCount = Number(remaining?.count || 0);
          if (remainingCount === 0) {
            await awaitMaybe(
              db
                .prepare('UPDATE job_applications SET archived = ?, updated_at = ? WHERE user_id = ? AND id = ?')
                .run(db && db.isAsync ? true : 1, new Date().toISOString(), userId, priorApplicationId)
            );
            if (process.env.DEBUG_INGEST_LINKEDIN === '1') {
              logDebug('ingest.linkedin_jobs_orphan_archived', {
                userId,
                priorApplicationId,
                reassignedTo: matchedApplicationId
              });
            }
          }
        } catch (err) {
          if (process.env.DEBUG_INGEST_LINKEDIN === '1') {
            logDebug('ingest.linkedin_jobs_orphan_archive_failed', {
              userId,
              priorApplicationId,
              error: err && err.message ? String(err.message) : String(err)
            });
          }
        }
      }
      let rejectionApplied = false;
      let finalIngestDecision = null;
      if (process.env.DEBUG_INGEST_LINKEDIN === '1' && linkedInJobsUpdate) {
        logDebug('ingest.linkedin_jobs_match_result', {
          providerMessageId: message.id,
          subject: subject || null,
          sender: sender || null,
          classification: classification.detectedType || null,
          classificationConfidence: classification.confidenceScore || null,
          companyName: effectiveIdentity.companyName || null,
          jobTitle: effectiveIdentity.jobTitle || effectiveRole?.jobTitle || null,
          matchAction: matchResult.action,
          matchReason: matchResult.reason || null
        });
      }

      logDebug('ingest.event_classified', {
        userId,
        eventId,
        detectedType: classification.detectedType,
        confidenceScore: classification.confidenceScore,
        matchAction: matchResult.action,
        matchReason: matchResult.reason || null
      });

      if (matchResult.action === 'matched_existing') {
        matchedExisting += 1;
        reasons.matched_existing += 1;
        if (classification.detectedType === 'confirmation') {
          matchedEventsConfirmation += 1;
        }
        if (classification.detectedType === 'rejection') {
          matchedEventsRejection += 1;
        }
        await awaitMaybe(
          db.prepare('UPDATE email_events SET ingest_decision = ? WHERE id = ?').run('matched', eventId)
        );
        finalIngestDecision = 'matched';
        const inference = await awaitMaybe(
          runStatusInferenceForApplication(db, userId, matchResult.applicationId)
        );
        if (inference?.applied && inference?.inferred_status === 'REJECTED') {
          updatedRejectedTotal += 1;
          rejectionApplied = true;
        }
        if (inference?.applied && inference?.inferred_status === 'APPLIED') {
          updatedAppliedTotal += 1;
        }
      }
      if (matchResult.action === 'created_application') {
        createdApplications += 1;
        reasons.auto_created += 1;
        if (classification.detectedType === 'confirmation') {
          createdAppsConfirmation += 1;
        }
        if (classification.detectedType === 'rejection') {
          createdAppsRejectionOnly += 1;
        }
        await awaitMaybe(
          db.prepare('UPDATE email_events SET ingest_decision = ? WHERE id = ?').run('auto_created', eventId)
        );
        finalIngestDecision = 'auto_created';
        const inference = await awaitMaybe(
          runStatusInferenceForApplication(db, userId, matchResult.applicationId)
        );
        if (inference?.applied && inference?.inferred_status === 'REJECTED') {
          updatedRejectedTotal += 1;
          rejectionApplied = true;
        }
        if (inference?.applied && inference?.inferred_status === 'APPLIED') {
          updatedAppliedTotal += 1;
        }
      }
      if (matchResult.action === 'unassigned') {
        unsortedCreated += 1;
        reasons.unsorted_created += 1;
        if (classification.detectedType === 'confirmation') {
          unsortedConfirmationTotal += 1;
        }
        if (classification.detectedType === 'rejection') {
          unsortedRejectionTotal += 1;
        }
        await awaitMaybe(
          db.prepare('UPDATE email_events SET ingest_decision = ? WHERE id = ?').run('unsorted', eventId)
        );
        finalIngestDecision = 'unsorted';
        if (matchResult.reason || matchResult.reasonDetail) {
          await awaitMaybe(
            db
              .prepare('UPDATE email_events SET reason_code = ?, reason_detail = ? WHERE id = ?')
              .run(matchResult.reason || null, matchResult.reasonDetail || null, eventId)
          );
        }
        if (matchResult.reason === 'missing_identity') {
          reasons.missing_identity += 1;
        } else if (matchResult.reason === 'low_confidence') {
          reasons.low_confidence += 1;
        } else if (matchResult.reason === 'not_confident_for_create') {
          reasons.not_confident_for_create += 1;
        } else if (matchResult.reason === 'ambiguous_sender') {
          reasons.ambiguous_sender += 1;
        } else if (matchResult.reason === 'ambiguous_match') {
          reasons.ambiguous_match += 1;
        } else if (matchResult.reason === 'ambiguous_match_rejection') {
          reasons.ambiguous_match_rejection += 1;
        } else if (matchResult.reason === 'ambiguous_linkedin_match') {
          reasons.ambiguous_linkedin_match += 1;
        } else if (matchResult.reason === 'provider_filtered') {
          reasons.provider_filtered += 1;
        }
      }
      if (indeedConfirmationTrace) {
        logDebug('ingest.indeed_confirmation_trace', {
          userId,
          messageId: message.id,
          stage: 'persistence_decision',
          match_action: matchResult?.action || null,
          ingest_decision: finalIngestDecision,
          application_id: matchResult?.applicationId || null,
          reason: matchResult?.reason || null,
          reason_detail: matchResult?.reasonDetail || null
        });
      }
      created += 1;
      fetched += 1;
      setSyncProgress(syncId, {
        phase: 'matching',
        processed: fetched,
        pagesFetched,
        total: Number.isFinite(estimate) ? estimate : totalForRun,
        createdApplications,
        matchedExisting
      });

      if (effectiveClassification.detectedType === 'rejection') {
        const senderDomain = sender && sender.includes('@')
          ? sender.split('@')[1]?.replace(/[> ]/g, '').toLowerCase()
          : null;
        const companyPreview = (effectiveIdentity.companyName || '').slice(0, 80);
        const rolePreview = (effectiveIdentity.jobTitle || effectiveRole?.jobTitle || '').slice(0, 80);
        logInfo('ingest.rejection_trace', {
          userId,
          providerMessageId: message.id,
          senderDomain: senderDomain || null,
          classifierType: effectiveClassification.detectedType,
          confidence: effectiveClassification.confidenceScore,
          company: companyPreview || null,
          role: rolePreview || null,
          matchAction: matchResult.action,
          matchReason: matchResult.reason || null,
          rejectedApplied: rejectionApplied
        });
      }
    }

    pageToken = list.data.nextPageToken;
    if (fetched >= limit && pageToken) {
      stoppedReason = 'result_limit_reached';
    }
  } while (pageToken && fetched < limit);

  try {
    const repair = await repairLinkedInSplitApplications(db, userId, {
      syncStart: safeWindowStart,
      syncEnd: safeWindowEnd
    });
    linkedInRepairMergedPairs = Number(repair?.mergedPairs || 0);
    linkedInRepairMovedEvents = Number(repair?.movedEvents || 0);
    linkedInRepairArchivedApps = Number(repair?.archivedApps || 0);
  } catch (err) {
    if (process.env.DEBUG_INGEST_LINKEDIN_MATCH === '1') {
      logDebug('ingest.linkedin_repair_merge_failed', {
        userId,
        error: err && err.message ? String(err.message) : String(err)
      });
    }
  }

  setSyncProgress(syncId, {
    status: 'completed',
    phase: 'finalizing',
    processed: fetched,
    total: totalMessagesListed || fetched || limit,
    pagesFetched,
    createdApplications,
    matchedExisting,
    llmCalls,
    llmFailures
  });

  logInfo('ingest.complete', {
    userId,
    fetched,
    created,
    skippedDuplicate,
    skippedNotJob,
    matchedExisting,
    createdApplications,
    unsortedCreated,
    filteredOutDenylist,
    classifiedConfirmation,
    classifiedRejection,
    storedEventsTotal,
    storedEventsConfirmation,
    storedEventsRejection,
    matchedEventsConfirmation,
    matchedEventsRejection,
    createdAppsConfirmation,
    createdAppsRejectionOnly,
    updatedRejectedTotal,
    updatedAppliedTotal,
    unsortedConfirmationTotal,
    unsortedRejectionTotal,
    skippedDuplicatesProvider,
    skippedDuplicatesRfc,
    llmCalls,
    llmCacheHits,
    llmFailures,
    llmUpgradedConfirmations,
    llmUpgradedRejections,
    llmAgreements,
    llmDisagreements,
    llmUsedIdentity,
    llmUsedType,
    llmUsedReqId,
    llmUsedRole,
    pagesFetched,
    totalMessagesListed,
    messageSourceCounts,
    linkedInRepairMergedPairs,
    linkedInRepairMovedEvents,
    linkedInRepairArchivedApps,
    timeWindowStart: safeWindowStart.toISOString(),
    timeWindowEnd: safeWindowEnd.toISOString(),
    stoppedReason,
    reasons,
    days: queryDays,
    mode
  });

  return {
    status: 'ok',
    fetched,
    totalScanned: fetched,
    jobRelatedCandidates,
    created,
    skippedDuplicate,
    skippedNotJob,
    matchedExisting,
    createdApplications,
    unsortedCreated,
    reasons,
    fetched_total: fetched,
    filtered_out_denylist: filteredOutDenylist,
    classified_job_related_total: jobRelatedCandidates,
    classified_confirmation: classifiedConfirmation,
    classified_rejection: classifiedRejection,
    stored_events_total: storedEventsTotal,
    stored_events_confirmation_total: storedEventsConfirmation,
    stored_events_rejection: storedEventsRejection,
    matched_events_total: matchedExisting,
    matched_events_confirmation_total: matchedEventsConfirmation,
    matched_events_rejection: matchedEventsRejection,
    created_apps_total: createdApplications,
    created_apps_confirmation_total: createdAppsConfirmation,
    created_apps_rejection_only_total: createdAppsRejectionOnly,
    updated_status_to_rejected_total: updatedRejectedTotal,
    updated_status_to_applied_total: updatedAppliedTotal,
    unsorted_total: unsortedCreated,
    unsorted_confirmation_total: unsortedConfirmationTotal,
    unsorted_rejection_total: unsortedRejectionTotal,
    skipped_duplicates_provider: skippedDuplicatesProvider,
    skipped_duplicates_rfc: skippedDuplicatesRfc,
    llm_calls: llmCalls,
    llm_cache_hits: llmCacheHits,
    llm_failures: llmFailures,
    llm_upgraded_confirmations: llmUpgradedConfirmations,
    llm_upgraded_rejections: llmUpgradedRejections,
    llm_agree_total: llmAgreements,
    llm_disagree_total: llmDisagreements,
    llm_used_identity_total: llmUsedIdentity,
    llm_used_type_total: llmUsedType,
    llm_used_req_id_total: llmUsedReqId,
    llm_used_role_total: llmUsedRole,
    pages_fetched: pagesFetched,
    total_messages_listed: totalMessagesListed,
    message_source_counts: messageSourceCounts,
    linkedin_repair_merged_pairs: linkedInRepairMergedPairs,
    linkedin_repair_moved_events: linkedInRepairMovedEvents,
    linkedin_repair_archived_apps: linkedInRepairArchivedApps,
    time_window_start: safeWindowStart.toISOString(),
    time_window_end: safeWindowEnd.toISOString(),
    stopped_reason: stoppedReason,
    days: queryDays,
    mode
  };
}

function parseInboundRawPayload(rawPayload) {
  if (!rawPayload) {
    return null;
  }
  if (typeof rawPayload === 'object') {
    return rawPayload;
  }
  if (typeof rawPayload !== 'string') {
    return null;
  }
  try {
    return JSON.parse(rawPayload);
  } catch (_) {
    return null;
  }
}

function looksLikeEmailOrDomain(text) {
  return normalizeJobFields.looksLikeEmailOrDomain(text);
}

function normalizeDerivedCompany(value) {
  const text = normalizeValidatedCompany(value);
  if (!text) {
    return null;
  }
  if (looksLikeEmailOrDomain(text)) {
    return null;
  }
  return text;
}

function normalizeDerivedRole(value) {
  return normalizeValidatedRole(value) || null;
}

function normalizeIdentityToken(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function confidencePercentToRatio(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return 0;
  }
  return numeric > 1 ? numeric / 100 : numeric;
}

function buildForwardingMatchConfidence({
  derivedCompany,
  derivedRole,
  deterministic,
  identity,
  parseConfidence,
  classification,
  usedOriginalForParsing
}) {
  const classificationConfidence = Number.isFinite(classification?.confidenceScore)
    ? classification.confidenceScore
    : 0;
  const classificationType = String(classification?.detectedType || '').toLowerCase();
  const parsedCompanyRatio = confidencePercentToRatio(parseConfidence?.company);
  const parsedRoleRatio = confidencePercentToRatio(parseConfidence?.role);
  const hasStrongJobDecision =
    classificationConfidence >= 0.85 ||
    confidencePercentToRatio(parseConfidence?.status) >= 0.85 ||
    Boolean(
      classification?.isJobRelated &&
        classificationType &&
        classificationType !== 'other_job_related' &&
        classificationType !== 'message_received'
    );

  let companyConfidence = Number.isFinite(identity?.companyConfidence) ? identity.companyConfidence : 0;
  if (derivedCompany) {
    companyConfidence = Math.max(
      companyConfidence,
      parsedCompanyRatio,
      deterministic?.companyName ? 0.9 : 0,
      hasStrongJobDecision ? 0.86 : 0
    );
  }

  let roleConfidence = Number.isFinite(identity?.roleConfidence) ? identity.roleConfidence : null;
  if (derivedRole) {
    roleConfidence = Math.max(
      Number.isFinite(roleConfidence) ? roleConfidence : 0,
      parsedRoleRatio,
      deterministic?.jobTitle ? 0.88 : 0,
      hasStrongJobDecision ? 0.82 : 0
    );
  }

  const domainConfidence = Math.max(
    Number.isFinite(identity?.domainConfidence) ? identity.domainConfidence : 0,
    derivedCompany && usedOriginalForParsing ? 0.6 : 0
  );
  const matchConfidence = Math.max(
    Number.isFinite(identity?.matchConfidence) ? identity.matchConfidence : 0,
    derivedCompany && hasStrongJobDecision ? 0.86 : 0,
    derivedCompany && deterministic?.companyName ? 0.88 : 0
  );

  return {
    companyConfidence,
    roleConfidence,
    domainConfidence,
    matchConfidence,
    promoted: Boolean(
      derivedCompany &&
        (
          companyConfidence > (Number.isFinite(identity?.companyConfidence) ? identity.companyConfidence : 0) ||
          domainConfidence > (Number.isFinite(identity?.domainConfidence) ? identity.domainConfidence : 0) ||
          matchConfidence > (Number.isFinite(identity?.matchConfidence) ? identity.matchConfidence : 0)
        )
    )
  };
}

function isLikelyLocationText(value) {
  return normalizeJobFields.isLikelyLocationRole(value);
}

function extractDeterministicForwardedIdentity({ subject, bodyText }) {
  const normalizedSubject = String(subject || '').replace(/\s+/g, ' ').trim();
  const normalizedBody = String(bodyText || '').replace(/\r\n/g, '\n');
  const lines = normalizedBody
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  let companyName = null;
  let jobTitle = null;
  let explanation = null;

  const linkedinSubjectMatch = normalizedSubject.match(/^(?:.+,\s*)?your application was sent to\s+(.+)$/i);
  if (linkedinSubjectMatch && linkedinSubjectMatch[1]) {
    companyName = normalizeDerivedCompany(linkedinSubjectMatch[1]);
    const companyLineIdx = companyName
      ? lines.findIndex((line) => line.toLowerCase() === companyName.toLowerCase())
      : -1;
    if (companyLineIdx >= 0) {
      for (let i = companyLineIdx + 1; i < lines.length; i += 1) {
        const candidate = normalizeDerivedRole(lines[i]);
        if (!candidate) continue;
        if (isLikelyLocationText(candidate)) continue;
        if (companyName && candidate.toLowerCase() === companyName.toLowerCase()) continue;
        jobTitle = candidate;
        break;
      }
    }
    if (!jobTitle) {
      const nearbyRole = lines.find((line) => {
        const candidate = normalizeDerivedRole(line);
        if (!candidate) return false;
        if (isLikelyLocationText(candidate)) return false;
        if (companyName && candidate.toLowerCase() === companyName.toLowerCase()) return false;
        return true;
      });
      jobTitle = normalizeDerivedRole(nearbyRole);
    }
    explanation = 'linkedin_forwarded_subject';
  }

  const workableSubjectMatch = normalizedSubject.match(/^thanks for applying to\s+(.+)$/i);
  if (!companyName && workableSubjectMatch && workableSubjectMatch[1]) {
    companyName = normalizeDerivedCompany(workableSubjectMatch[1]);
  }
  const workableRoleMatch = normalizedBody.match(
    /your application for (?:the )?(.+?)\s+job was submitted successfully/i
  );
  if (!jobTitle && workableRoleMatch && workableRoleMatch[1]) {
    jobTitle = normalizeDerivedRole(workableRoleMatch[1]);
    explanation = explanation || 'workable_confirmation_sentence';
  }

  if (!jobTitle) {
    const workdayRoleMatch = normalizedBody.match(
      /thank you for applying for the role of\s+(.+?)(?:[\n.]|$)/i
    );
    if (workdayRoleMatch && workdayRoleMatch[1]) {
      jobTitle = normalizeDerivedRole(workdayRoleMatch[1]);
      explanation = explanation || 'workday_role_sentence';
    }
  }

  const indeedRoleMatch = normalizedSubject.match(/indeed application:\s*(.+)$/i);
  if (!jobTitle && indeedRoleMatch && indeedRoleMatch[1]) {
    jobTitle = normalizeDerivedRole(indeedRoleMatch[1]);
    explanation = explanation || 'indeed_subject';
  }
  if (!companyName || !jobTitle) {
    const submittedIdx = lines.findIndex((line) => /application submitted/i.test(line));
    if (submittedIdx >= 0) {
      for (let i = submittedIdx + 1; i < lines.length; i += 1) {
        const candidate = normalizeDerivedRole(lines[i]);
        if (!candidate) continue;
        if (!jobTitle && !/^(indeed|next steps?)$/i.test(candidate)) {
          jobTitle = candidate;
          continue;
        }
        if (jobTitle && !companyName) {
          const companyCandidate = lines[i].split(' - ')[0];
          companyName = normalizeDerivedCompany(companyCandidate);
          if (companyName) {
            break;
          }
        }
      }
      explanation = explanation || 'indeed_application_submitted_block';
    }
  }
  if (!companyName) {
    const sentToMatch = normalizedBody.match(/sent to\s+(.+?)\.\s*good luck!?/i);
    if (sentToMatch && sentToMatch[1]) {
      companyName = normalizeDerivedCompany(sentToMatch[1]);
      explanation = explanation || 'sent_to_sentence';
    }
  }

  const daiichiSubjectMatch =
    normalizedSubject.match(/^thank you for your application to\s+(.+)$/i) ||
    normalizedSubject.match(/\bapplication submitted to\s+(.+)$/i);
  if (daiichiSubjectMatch && daiichiSubjectMatch[1]) {
    const cleaned = daiichiSubjectMatch[1]
      .replace(/\s*\(.*?\)\s*$/g, '')
      .replace(/\s*\[.*?\]\s*$/g, '')
      .trim();
    const split = normalizeJobFields.splitCompanyRoleCombined(cleaned);
    if (split?.role) {
      companyName = normalizeDerivedCompany(split.company) || companyName;
      jobTitle = normalizeDerivedRole(split.role) || jobTitle;
      explanation = explanation || 'application_to_subject_split';
    } else {
      companyName = normalizeDerivedCompany(cleaned) || companyName;
    }
  }

  if (jobTitle && isLikelyLocationText(jobTitle)) {
    jobTitle = null;
  }

  return {
    companyName: normalizeDerivedCompany(companyName),
    jobTitle: normalizeDerivedRole(jobTitle),
    explanation
  };
}

function mapDetectedTypeToDerivedStatus(detectedType) {
  const value = String(detectedType || '').toLowerCase();
  if (value === 'message_received') return null;
  if (value === 'confirmation') return 'applied';
  if (value === 'rejection') return 'rejected';
  if (value === 'offer') return 'offer_received';
  if (value === 'interview' || value === 'interview_requested' || value === 'interview_scheduled') {
    return 'interview_requested';
  }
  if (value === 'ghosted') return 'ghosted';
  return 'unknown';
}

function mapParsedStatusToDetectedType(status) {
  const value = String(status || '').toLowerCase();
  if (value === 'applied') return 'confirmation';
  if (value === 'message_received') return 'message_received';
  if (value === 'interview_requested') return 'interview_requested';
  if (value === 'offer_received') return 'offer';
  if (value === 'rejected') return 'rejection';
  if (value === 'ghosted') return 'ghosted';
  return null;
}

function normalizeDerivedStatusValue(status) {
  const value = String(status || '').trim().toLowerCase();
  if (value === 'applied') return ApplicationStatus.APPLIED;
  if (value === 'under_review') return ApplicationStatus.UNDER_REVIEW;
  if (value === 'interview_requested') return ApplicationStatus.INTERVIEW_REQUESTED;
  if (value === 'interview_completed') return ApplicationStatus.INTERVIEW_COMPLETED;
  if (value === 'offer_received') return ApplicationStatus.OFFER_RECEIVED;
  if (value === 'rejected') return ApplicationStatus.REJECTED;
  if (value === 'ghosted') return ApplicationStatus.GHOSTED;
  return null;
}

function buildFieldUpdateAudit({
  accepted,
  reason,
  previousSource,
  newSource,
  previousConfidence,
  newConfidence
}) {
  return {
    accepted: Boolean(accepted),
    reason: reason || 'rejected_lower_priority',
    previous_source: normalizeFieldSource(previousSource || 'parser'),
    new_source: normalizeFieldSource(newSource || 'parser'),
    previous_confidence: normalizeFieldConfidenceForStorage(previousConfidence),
    new_confidence: normalizeFieldConfidenceForStorage(newConfidence)
  };
}

async function applySafeApplicationFieldUpdates({
  db,
  applicationId,
  derivedCompany,
  derivedRole,
  derivedStatus,
  parseConfidence,
  parsedEmail,
  eventId
}) {
  const emptyAudit = {
    company: buildFieldUpdateAudit({
      accepted: false,
      reason: 'rejected_lower_priority',
      previousSource: 'parser',
      newSource: 'parser',
      previousConfidence: 0,
      newConfidence: parseConfidence?.company || 0
    }),
    role: buildFieldUpdateAudit({
      accepted: false,
      reason: 'rejected_lower_priority',
      previousSource: 'parser',
      newSource: 'parser',
      previousConfidence: 0,
      newConfidence: parseConfidence?.role || 0
    }),
    status: buildFieldUpdateAudit({
      accepted: false,
      reason: 'rejected_lower_priority',
      previousSource: 'parser',
      newSource: 'parser',
      previousConfidence: 0,
      newConfidence: parseConfidence?.status || 0
    })
  };

  if (!applicationId) {
    return { application: null, fieldUpdates: emptyAudit };
  }

  const application = await awaitMaybe(
    db
      .prepare(
        `SELECT id, company_name, company, company_source, company_confidence, company_explanation,
                job_title, role, role_source, role_confidence, role_explanation,
                current_status, status, status_source, status_confidence, status_explanation, application_key
         FROM job_applications
         WHERE id = ?
         LIMIT 1`
      )
      .get(applicationId)
  );

  if (!application) {
    return { application: null, fieldUpdates: emptyAudit };
  }

  const hintOverrides = parsedEmail?.hints?.overrides || null;
  const companySource = hintOverrides?.company_override ? 'hint' : 'parser';
  const roleSource = hintOverrides?.role_override ? 'hint' : 'parser';
  const statusSource = hintOverrides?.status_override ? 'hint' : 'parser';

  const companyDecision = applyFieldUpdate({
    existingValue: application.company_name || application.company || null,
    existingConfidence: application.company_confidence,
    existingSource: application.company_source || 'parser',
    newValue: derivedCompany || null,
    newConfidence: Number(parseConfidence?.company || 0),
    newSource: companySource
  });

  const roleDecision = applyFieldUpdate({
    existingValue: application.job_title || application.role || null,
    existingConfidence: application.role_confidence,
    existingSource: application.role_source || 'parser',
    newValue: derivedRole || null,
    newConfidence: Number(parseConfidence?.role || 0),
    newSource: roleSource
  });

  const normalizedExistingStatus = normalizeDerivedStatusValue(
    application.current_status || application.status || null
  );
  const normalizedIncomingStatus = normalizeDerivedStatusValue(derivedStatus);

  const statusDecisionRaw = applyFieldUpdate({
    existingValue: normalizedExistingStatus,
    existingConfidence: application.status_confidence,
    existingSource: application.status_source || 'parser',
    newValue: normalizedIncomingStatus,
    newConfidence: Number(parseConfidence?.status || 0),
    newSource: statusSource
  });

  let statusDecision = statusDecisionRaw;
  if (statusDecision.accepted && normalizedExistingStatus && normalizedIncomingStatus) {
    const existingOrder = STATUS_PRIORITY[normalizedExistingStatus] || 0;
    const incomingOrder = STATUS_PRIORITY[normalizedIncomingStatus] || 0;
    if (incomingOrder < existingOrder && statusDecision.source !== 'user') {
      statusDecision = {
        accepted: false,
        reason: 'rejected_lower_priority',
        value: normalizedExistingStatus,
        confidence: normalizeFieldConfidenceForStorage(application.status_confidence),
        source: normalizeFieldSource(application.status_source || 'parser')
      };
    }
  }

  const fieldUpdates = {
    company: buildFieldUpdateAudit({
      accepted: companyDecision.accepted,
      reason: companyDecision.reason,
      previousSource: application.company_source || 'parser',
      newSource: companySource,
      previousConfidence: application.company_confidence,
      newConfidence: parseConfidence?.company || 0
    }),
    role: buildFieldUpdateAudit({
      accepted: roleDecision.accepted,
      reason: roleDecision.reason,
      previousSource: application.role_source || 'parser',
      newSource: roleSource,
      previousConfidence: application.role_confidence,
      newConfidence: parseConfidence?.role || 0
    }),
    status: buildFieldUpdateAudit({
      accepted: statusDecision.accepted,
      reason: statusDecision.reason,
      previousSource: application.status_source || 'parser',
      newSource: statusSource,
      previousConfidence: application.status_confidence,
      newConfidence: parseConfidence?.status || 0
    })
  };

  const updates = {};
  if (companyDecision.accepted && companyDecision.value) {
    const currentCompany = String(application.company_name || application.company || '').trim();
    if (
      companyDecision.value !== currentCompany ||
      companyDecision.confidence !== normalizeFieldConfidenceForStorage(application.company_confidence) ||
      companyDecision.source !== normalizeFieldSource(application.company_source || 'parser')
    ) {
      updates.company_name = companyDecision.value;
      updates.company = companyDecision.value;
      updates.company_confidence = companyDecision.confidence;
      updates.company_source = companyDecision.source;
      updates.company_explanation = `Inbound parse (${companyDecision.source}) from event ${eventId}.`;
    }
  }

  if (roleDecision.accepted && roleDecision.value) {
    const currentRole = String(application.job_title || application.role || '').trim();
    if (
      roleDecision.value !== currentRole ||
      roleDecision.confidence !== normalizeFieldConfidenceForStorage(application.role_confidence) ||
      roleDecision.source !== normalizeFieldSource(application.role_source || 'parser')
    ) {
      updates.job_title = roleDecision.value;
      updates.role = roleDecision.value;
      updates.role_confidence = roleDecision.confidence;
      updates.role_source = roleDecision.source;
      updates.role_explanation = `Inbound parse (${roleDecision.source}) from event ${eventId}.`;
    }
  }

  if (statusDecision.accepted && statusDecision.value) {
    const currentStatus = normalizeDerivedStatusValue(application.current_status || application.status || null);
    if (
      statusDecision.value !== currentStatus ||
      statusDecision.confidence !== normalizeFieldConfidenceForStorage(application.status_confidence) ||
      statusDecision.source !== normalizeFieldSource(application.status_source || 'parser')
    ) {
      updates.current_status = statusDecision.value;
      updates.status = statusDecision.value;
      updates.status_confidence = statusDecision.confidence;
      updates.status_source = statusDecision.source;
      updates.status_explanation = `Inbound parse (${statusDecision.source}) from event ${eventId}.`;
      updates.status_updated_at = new Date().toISOString();
    }
  }

  if (updates.company_name || updates.job_title) {
    const keyPayload = normalizeJobFields.buildApplicationKey({
      company: updates.company_name || application.company_name || application.company || null,
      role: updates.job_title || application.job_title || application.role || null
    });
    updates.application_key = keyPayload?.key || null;
  }

  if (Object.keys(updates).length) {
    updates.updated_at = new Date().toISOString();
    const keys = Object.keys(updates);
    const setClause = keys.map((key) => `${key} = ?`).join(', ');
    const values = keys.map((key) => updates[key]);
    values.push(application.id);
    await awaitMaybe(db.prepare(`UPDATE job_applications SET ${setClause} WHERE id = ?`).run(...values));
  }

  const refreshed = await awaitMaybe(
    db
      .prepare(
        `SELECT id, company_name, company, company_source, company_confidence,
                job_title, role, role_source, role_confidence,
                current_status, status, status_source, status_confidence, application_key
         FROM job_applications
         WHERE id = ?
         LIMIT 1`
      )
      .get(application.id)
  );

  return {
    application: refreshed || application,
    fieldUpdates
  };
}

const INTERVIEW_SIGNAL_PATTERNS = [
  /we would like to speak with you/i,
  /i would like to speak with you/i,
  /schedule (?:a|an|your)\s+(?:call|interview|phone screen)/i,
  /let(?:'|’)s schedule/i,
  /are you available/i,
  /here are some times?/i,
  /what time works/i,
  /phone screen|screening call/i,
  /zoom (?:invitation|invite)/i,
  /calendar invite/i,
  /\binterview\b/i
];

const JOB_CONTEXT_PATTERN =
  /\b(application|applied|position|role|candidate|requisition|job|thank you for applying|your application)\b/i;

const DAY_PATTERN =
  /\b(mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday|sun|sunday)\b/i;
const TIME_PATTERN =
  /\b(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)\b|\d{1,2}\s*(?:-|–|to)\s*\d{1,2}\s*(?:am|pm)\b|\d{1,2}:\d{2}\b|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?)\b/i;

function collectSignalScore(text, patterns, basePoints = 10) {
  const source = String(text || '');
  const hits = [];
  let score = 0;
  for (const pattern of patterns) {
    if (pattern.test(source)) {
      hits.push(pattern.source);
      score += basePoints;
    }
  }
  return { score, hits };
}

function hasDigestVeto({ sender, subject, bodyText }) {
  const senderText = String(sender || '').toLowerCase();
  const subjectText = String(subject || '').toLowerCase();
  const body = String(bodyText || '').toLowerCase();
  const readMoreCount = (body.match(/\bread more\b/g) || []).length;
  const fromDigestDomain =
    senderText.includes('glassdoor.com') || senderText.includes('linkedin.com');
  return Boolean(
    fromDigestDomain &&
      body.includes('unsubscribe') &&
      readMoreCount >= 2 &&
      /tech buzz|jobs recommended|top job picks|job alert|community|digest|newsletter/.test(
        `${subjectText} ${body}`
      )
  );
}

function enforceForwardingStatusGuardrails({
  detectedType,
  subject,
  snippet,
  bodyText,
  sender,
  company,
  role
}) {
  const mergedText = `${String(subject || '')}\n${String(snippet || '')}\n${String(bodyText || '')}`;
  const interviewSignal = collectSignalScore(mergedText, INTERVIEW_SIGNAL_PATTERNS, 9);
  const offerLabel = detectJobOffer({ subject, text: bodyText || snippet });
  const offerSignal = { score: offerLabel ? 24 : 0, hits: offerLabel ? [offerLabel] : [] };
  const timeSlotEvidence = DAY_PATTERN.test(mergedText) || TIME_PATTERN.test(mergedText);
  if (timeSlotEvidence) {
    interviewSignal.score += 8;
  }
  const jobContextEvidence = JOB_CONTEXT_PATTERN.test(`${subject}\n${snippet}`) || Boolean(company && role);
  const normalizedType = String(detectedType || '').toLowerCase();

  if (hasDigestVeto({ sender, subject, bodyText })) {
    return {
      ignoreReason: 'bulk_digest_veto',
      detectedType: normalizedType,
      interviewSignal: { ...interviewSignal, timeSlotEvidence },
      offerSignal,
      jobContextEvidence
    };
  }

  if (
    normalizedType === 'interview' ||
    normalizedType === 'interview_requested' ||
    normalizedType === 'interview_scheduled' ||
    normalizedType === 'meeting_requested'
  ) {
    const strongIntent =
      interviewSignal.score >= 24 ||
      (interviewSignal.hits.length >= 2 && timeSlotEvidence);
    if (!strongIntent || !jobContextEvidence) {
      return {
        detectedType: 'other_job_related',
        demotedReason: !jobContextEvidence ? 'interview_missing_job_context' : 'interview_signal_weak',
        interviewSignal: { ...interviewSignal, timeSlotEvidence },
        offerSignal,
        jobContextEvidence
      };
    }
  }

  if (normalizedType === 'offer') {
    if (!offerLabel || !jobContextEvidence) {
      return {
        detectedType: 'other_job_related',
        demotedReason: !jobContextEvidence ? 'offer_missing_job_context' : 'offer_signal_weak',
        interviewSignal: { ...interviewSignal, timeSlotEvidence },
        offerSignal,
        jobContextEvidence
      };
    }
  }

  return {
    detectedType: normalizedType,
    interviewSignal: { ...interviewSignal, timeSlotEvidence },
    offerSignal,
    jobContextEvidence
  };
}

function encodeDebugJson(db, payload) {
  if (!payload) {
    return null;
  }
  if (db && db.isAsync) {
    return payload;
  }
  try {
    return JSON.stringify(payload);
  } catch (_) {
    return null;
  }
}

async function syncInboundForwardedMessages({ db, userId, limit = 100 }) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('DB_REQUIRED');
  }
  if (!userId) {
    throw new Error('USER_ID_REQUIRED');
  }

  const activeBind = boolBind(db, true);
  const activeAddress = await awaitMaybe(
    db
      .prepare(
        `SELECT id, address_email, last_received_at
         FROM inbound_addresses
         WHERE user_id = ? AND is_active = ?
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(userId, activeBind)
  );

  if (!activeAddress) {
    return {
      status: 'not_connected',
      processed: 0,
      ignored: 0,
      errors: 0,
      created: 0,
      updated: 0,
      pending_remaining: 0,
      last_received_at: null,
      last_processed_at: null,
      sample: []
    };
  }

  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const pendingRowsRaw = await awaitMaybe(
    db
      .prepare(
        `SELECT im.*,
                ia.is_active AS inbound_address_is_active,
                ia.address_email AS inbound_address_email
         FROM inbound_messages im
         LEFT JOIN inbound_addresses ia ON ia.id = im.inbound_address_id
         WHERE im.user_id = ?
           AND (im.processing_status IS NULL OR im.processing_status IN ('pending', 'error'))
         ORDER BY received_at ASC, created_at ASC
         LIMIT ?`
      )
      .all(userId, safeLimit)
  );
  const pendingRows = normalizeRowList(pendingRowsRaw);
  const userRow = await awaitMaybe(db.prepare('SELECT email, name FROM users WHERE id = ?').get(userId));
  const userEmail = normalizeEmail(userRow?.email || '');
  const userName = String(userRow?.name || '').trim();

  let processed = 0;
  let ignored = 0;
  let errors = 0;
  let created = 0;
  let updated = 0;
  const sample = [];
  const errorSamples = [];
  let lastProcessedAt = null;
  const planState = await Promise.resolve(ensurePlanState(db, userId));
  const rawInboundOverCap =
    Number(planState?.inboundLimit || 0) > 0 &&
    Number(planState?.inboundUsage || 0) > Number(planState?.inboundLimit || 0);

  if (rawInboundOverCap) {
    logInfo('inbound.sync.raw_cap_short_circuit', {
      userId,
      usage: Number(planState?.inboundUsage || 0),
      limit: Number(planState?.inboundLimit || 0),
      pending: pendingRows.length
    });
  }

  for (const row of pendingRows) {
    const startedAt = new Date().toISOString();
    let debugMeta = null;
    await awaitMaybe(
      db
        .prepare(
          `UPDATE inbound_messages
           SET processing_status = 'processing', processing_error = NULL
           WHERE id = ?`
        )
        .run(row.id)
    );

    try {
      if (rawInboundOverCap) {
        ignored += 1;
        const processedAt = new Date().toISOString();
        const reasonCode = 'raw_inbound_cap_reached';
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(
              processedAt,
              reasonCode,
              encodeDebugJson(db, {
                version: 'v1',
                suppression: { applied: true, reason: reasonCode }
              }),
              row.id
            )
        );
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'raw_inbound_cap'
          })
        );
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(String(row?.subject || ''), 96) || '(no subject)',
            reason: reasonCode
          });
        }
        lastProcessedAt = processedAt;
        continue;
      }

      const rawPayload = parseInboundRawPayload(row.raw_payload);
      const headers = Array.isArray(rawPayload?.Headers) ? rawPayload.Headers : [];
      const wrapperSender = String(row.from_email || rawPayload?.From || '').trim();
      const wrapperSubject = String(row.subject || rawPayload?.Subject || '').trim();
      const fromTextBody = truncateBodyText(row.body_text || rawPayload?.TextBody || '');
      const fromHtmlBody = fromTextBody
        ? ''
        : truncateBodyText(stripHtml(row.body_html || rawPayload?.HtmlBody || ''));
      const wrapperBodyText = fromTextBody || fromHtmlBody;
      const forwardedWrapper = extractForwardedOriginalMessage({
        subject: wrapperSubject,
        text: wrapperBodyText,
        html: row.body_html || rawPayload?.HtmlBody || '',
        fromEmail: wrapperSender
      });
      const originalTextCandidate =
        forwardedWrapper.isForwarded && forwardedWrapper.originalText
          ? truncateBodyText(forwardedWrapper.originalText)
          : '';
      const sender =
        forwardedWrapper.isForwarded && forwardedWrapper.originalFromEmail
          ? String(forwardedWrapper.originalFromEmail).trim()
          : wrapperSender;
      const senderDisplayName =
        forwardedWrapper.isForwarded && forwardedWrapper.originalFromName
          ? String(forwardedWrapper.originalFromName).trim()
          : String(rawPayload?.FromFull?.Name || '').trim();
      const senderForParsing =
        senderDisplayName && sender
          ? `${senderDisplayName} <${sender}>`
          : sender;
      const subject =
        forwardedWrapper.isForwarded && forwardedWrapper.originalSubject
          ? String(forwardedWrapper.originalSubject).trim()
          : wrapperSubject;
      const bodyText = originalTextCandidate || wrapperBodyText;
      const usedOriginalForParsing = Boolean(
        forwardedWrapper.isForwarded &&
          (
            String(sender || '').toLowerCase() !== String(wrapperSender || '').toLowerCase() ||
            String(subject || '').trim() !== String(wrapperSubject || '').trim() ||
            Boolean(originalTextCandidate)
          )
      );
      const snippet = truncateSnippet(bodyText || subject || '', 180) || '';
      const senderLower = String(sender || '').toLowerCase();
      const senderDomain = senderLower.includes('@') ? senderLower.split('@')[1] : '';
      const providerHint = senderLower.includes('linkedin.com')
        ? 'linkedin'
        : senderLower.includes('workablemail.com')
          ? 'workable'
          : senderLower.includes('workday.com') || senderLower.includes('myworkday.com')
            ? 'workday'
            : senderLower.includes('indeed')
              ? 'indeed'
              : 'generic';
      debugMeta = {
        version: 'v1',
        provider_hint: providerHint,
        provider_id: providerHint,
        provider_reason: 'sender_heuristic',
        suppression: { applied: false },
        extracted: {
          company_candidates: [],
          role_candidates: [],
          status_candidates: [],
          chosen: { company: null, role: null, status: null }
        },
        normalization: {
          company_in: null,
          company_out: null,
          role_in: null,
          role_out: null,
          parser_company_in: null,
          parser_role_in: null
        },
        matching: {
          application_key: null,
          application_key_inputs: null,
          matched_by: null,
          matched_application_id: null
        },
        confidence: {
          company: 0,
          role: 0,
          status: 0,
          key: 0
        },
        hints: {
          applied: false,
          reason: 'none',
          hint_id: null,
          fingerprint: null,
          overrides: null
        },
        validation: {
          notes: []
        },
        signals: {
          interview: { score: 0, phrases_hit: [], time_slot_evidence: false },
          offer: { score: 0, phrases_hit: [] }
        },
        forwarding_wrapper: {
          detected: Boolean(forwardedWrapper.isForwarded),
          wrapper_subject: wrapperSubject || null,
          original_subject: forwardedWrapper.originalSubject || null,
          original_from_email: forwardedWrapper.originalFromEmail || null,
          original_from_name: forwardedWrapper.originalFromName || null,
          used_original_for_parsing: usedOriginalForParsing
        }
      };

      if (!normalizeDbBool(row.inbound_address_is_active)) {
        ignored += 1;
        const processedAt = new Date().toISOString();
        debugMeta.suppression = {
          applied: true,
          reason: 'inactive_forwarding_address'
        };
        debugMeta.matching = {
          ...(debugMeta.matching || {}),
          matched_by: 'inactive_address'
        };
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(subject, 96) || '(no subject)',
            reason: 'suppressed:inactive_forwarding_address'
          });
        }
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(
              processedAt,
              'suppressed:inactive_forwarding_address',
              encodeDebugJson(db, debugMeta),
              row.id
            )
        );
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'irrelevant'
          })
        );
        lastProcessedAt = processedAt;
        continue;
      }

      const suppression = shouldSuppressEmail({
        from: sender,
        subject,
        text: bodyText,
        headers,
        to: row.to_email || rawPayload?.To || '',
        userEmail,
        userName,
        forwardingWrapper: {
          detected: Boolean(forwardedWrapper.isForwarded),
          originalFromEmail: forwardedWrapper.originalFromEmail || null
        }
      });
      if (suppression?.suppress) {
        ignored += 1;
        const processedAt = new Date().toISOString();
        debugMeta.suppression = {
          applied: true,
          reason: suppression.reason || 'suppressed'
        };
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(subject, 96) || '(no subject)',
            reason: `suppressed:${suppression.reason || 'suppressed'}`
          });
        }
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(
              processedAt,
              `suppressed:${suppression.reason || 'suppressed'}`,
              encodeDebugJson(db, debugMeta),
              row.id
            )
        );
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'irrelevant'
          })
        );
        lastProcessedAt = processedAt;
        continue;
      }

      const relevanceDecision = isRelevantApplicationEmail({
        subject,
        snippet,
        sender: senderForParsing,
        body: bodyText
      });
      debugMeta.relevance = {
        decision: relevanceDecision.isRelevant ? 'relevant' : 'ignored',
        matched_keywords: relevanceDecision.matchedKeywords || [],
        rejected_keywords: relevanceDecision.rejectedKeywords || [],
        reason: relevanceDecision.reason || null
      };
      logDebug('inbound.relevance_filter', {
        userId,
        inboundMessageId: row.id,
        relevance_decision: relevanceDecision.isRelevant ? 'relevant' : 'ignored',
        matched_keywords: relevanceDecision.matchedKeywords || [],
        rejected_keywords: relevanceDecision.rejectedKeywords || [],
        reason: relevanceDecision.reason || null
      });
      if (!relevanceDecision.isRelevant) {
        const suppressionReason = String(relevanceDecision.reason || 'not_relevant').trim() || 'not_relevant';
        ignored += 1;
        const processedAt = new Date().toISOString();
        debugMeta.suppression = {
          applied: true,
          reason: suppressionReason
        };
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(subject, 96) || '(no subject)',
            reason: `suppressed:${suppressionReason}`
          });
        }
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(processedAt, `suppressed:${suppressionReason}`, encodeDebugJson(db, debugMeta), row.id)
        );
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'irrelevant'
          })
        );
        lastProcessedAt = processedAt;
        continue;
      }

      const parsedEmail = await parseJobEmail({
        fromEmail: sender,
        sender: senderForParsing,
        fromName: senderDisplayName,
        fromDomain: senderDomain,
        subject,
        text: bodyText,
        html: usedOriginalForParsing ? '' : row.body_html || rawPayload?.HtmlBody || '',
        headers,
        db,
        userId
      });
      const parseConfidence = parsedEmail?.confidence || {};
      debugMeta.provider_id = parsedEmail?.providerId || providerHint;
      debugMeta.provider_reason = parsedEmail?.providerReason || 'sender_heuristic';
      debugMeta.confidence = {
        company: Number(parseConfidence.company || 0),
        role: Number(parseConfidence.role || 0),
        status: Number(parseConfidence.status || 0),
        key: Number(parseConfidence.key || 0)
      };
      debugMeta.validation.notes = Array.isArray(parsedEmail?.notes) ? parsedEmail.notes : [];
      debugMeta.extracted.company_candidates = Array.from(
        new Set([...(parsedEmail?.candidates?.company || []), parsedEmail?.company].filter(Boolean))
      );
      debugMeta.extracted.role_candidates = Array.from(
        new Set([...(parsedEmail?.candidates?.role || []), parsedEmail?.role].filter(Boolean))
      );
      debugMeta.normalization.parser_company_in = parsedEmail?.company || null;
      debugMeta.normalization.parser_role_in = parsedEmail?.role || null;
      debugMeta.hints = parsedEmail?.hints || debugMeta.hints;
      if (parsedEmail?.parserDebug && typeof parsedEmail.parserDebug === 'object') {
        debugMeta.parser_debug = parsedEmail.parserDebug;
      }
      if (String(parsedEmail?.providerId || '') === 'linkedin_jobs' && parsedEmail?.parserDebug) {
        debugMeta.linkedin_company_line = parsedEmail.parserDebug.linkedin_company_line || null;
        debugMeta.linkedin_company_line_detected = parsedEmail.parserDebug.linkedin_company_line_detected || null;
        debugMeta.linkedin_anchor_line = parsedEmail.parserDebug.linkedin_anchor_line || null;
        debugMeta.linkedin_lines_after_anchor = Array.isArray(parsedEmail.parserDebug.linkedin_lines_after_anchor)
          ? parsedEmail.parserDebug.linkedin_lines_after_anchor
          : [];
        debugMeta.linkedin_parser_mode = parsedEmail.parserDebug.linkedin_parser_mode || null;
        debugMeta.linkedin_role_window = Array.isArray(parsedEmail.parserDebug.linkedin_role_window)
          ? parsedEmail.parserDebug.linkedin_role_window
          : [];
        debugMeta.linkedin_role_candidates_scored = Array.isArray(parsedEmail.parserDebug.linkedin_role_candidates_scored)
          ? parsedEmail.parserDebug.linkedin_role_candidates_scored
          : [];
        debugMeta.linkedin_role_selected = parsedEmail.parserDebug.linkedin_role_selected || null;
        debugMeta.linkedin_role_candidate_raw = parsedEmail.parserDebug.linkedin_role_candidate_raw || null;
        debugMeta.linkedin_role_candidate_cleaned = parsedEmail.parserDebug.linkedin_role_candidate_cleaned || null;
        debugMeta.linkedin_role_rejected_reason = parsedEmail.parserDebug.linkedin_role_rejected_reason || null;
        debugMeta.linkedin_role_source = parsedEmail.parserDebug.linkedin_role_source || null;
        debugMeta.linkedin_role_line_detected = parsedEmail.parserDebug.linkedin_role_line_detected || null;
        debugMeta.linkedin_role_cleaned = parsedEmail.parserDebug.linkedin_role_cleaned || null;
        debugMeta.role_source = parsedEmail.parserDebug.role_source || null;
      }
      if (String(parsedEmail?.providerId || '') === 'workday' && parsedEmail?.parserDebug) {
        debugMeta.rejection_phrase_detected = parsedEmail.parserDebug.rejection_phrase_detected || null;
        debugMeta.company_source = parsedEmail.parserDebug.company_source || null;
        debugMeta.role_source = parsedEmail.parserDebug.role_source || null;
        debugMeta.ignored_metadata_lines = Array.isArray(parsedEmail.parserDebug.ignored_metadata_lines)
          ? parsedEmail.parserDebug.ignored_metadata_lines
          : [];
      }

      const parsedDetectedType = mapParsedStatusToDetectedType(parsedEmail?.status);
      const parserHasHighSignal = Boolean(
        parsedDetectedType &&
          Number(parseConfidence.status || 0) >= PARSE_CONFIDENCE_THRESHOLDS.status &&
          (parsedEmail?.company || parsedEmail?.role)
      );

      const classification = classifyEmail({
        subject,
        snippet,
        sender: senderForParsing,
        body: bodyText,
        headers,
        authenticatedUserEmail: userEmail,
        messageLabels: []
      });
      if (classification?.debug && typeof classification.debug === 'object') {
        debugMeta.classifier_debug = classification.debug;
      }
      const classificationDetails = buildClassificationLogDetails(classification);
      debugMeta.classification = {
        reason: classificationDetails.classification_reason,
        matched_keywords: classificationDetails.matched_keywords,
        rejected_keywords: classificationDetails.rejected_keywords,
        final_status: classificationDetails.final_status,
        detected_type: classificationDetails.detected_type,
        action_needed: classificationDetails.action_needed,
        action_reason: classificationDetails.action_reason
      };
      logDebug('inbound.classification_decision', {
        userId,
        inboundMessageId: row.id,
        relevance_decision: 'relevant',
        classification_reason: classificationDetails.classification_reason,
        matched_keywords: classificationDetails.matched_keywords,
        rejected_keywords: classificationDetails.rejected_keywords,
        final_status: classificationDetails.final_status,
        detected_type: classificationDetails.detected_type,
        action_needed: classificationDetails.action_needed,
        action_reason: classificationDetails.action_reason
      });

      if (!classification?.isJobRelated && !parserHasHighSignal) {
        ignored += 1;
        const processedAt = new Date().toISOString();
        const reason = classification?.reason ? `suppressed:${classification.reason}` : 'suppressed:not_job_related';
        debugMeta.suppression = {
          applied: true,
          reason: classification?.reason || 'not_job_related'
        };
        debugMeta.extracted.status_candidates = [String(classification?.detectedType || 'other_job_related')];
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(subject, 96) || '(no subject)',
            reason
          });
        }
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(processedAt, reason, encodeDebugJson(db, debugMeta), row.id)
        );
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'irrelevant'
          })
        );
        lastProcessedAt = processedAt;
        continue;
      }

      const identity = extractThreadIdentity({
        subject,
        sender: senderForParsing,
        snippet,
        bodyText
      });
      const roleResult = extractJobTitle({
        subject,
        snippet,
        bodyText,
        sender: senderForParsing,
        companyName: identity.companyName || null
      });
      const deterministic = extractDeterministicForwardedIdentity({ subject, bodyText });

      const companyCandidates = [
        parsedEmail?.company || null,
        deterministic.companyName || null,
        identity.companyName || null
      ].filter(Boolean);
      const roleCandidates = [
        parsedEmail?.role || null,
        deterministic.jobTitle || null,
        roleResult?.jobTitle || null,
        identity.jobTitle || null
      ].filter(Boolean);
      debugMeta.extracted.company_candidates = Array.from(new Set(companyCandidates));
      debugMeta.extracted.role_candidates = Array.from(new Set(roleCandidates));

      const parsedCompanyCandidate =
        Number(parseConfidence.company || 0) >= PARSE_CONFIDENCE_THRESHOLDS.company
          ? parsedEmail?.company || null
          : null;
      const parsedRoleCandidate =
        Number(parseConfidence.role || 0) >= PARSE_CONFIDENCE_THRESHOLDS.role
          ? parsedEmail?.role || null
          : null;

      const bestCompanyCandidate = parsedCompanyCandidate || deterministic.companyName || identity.companyName || null;
      const bestRoleCandidate =
        parsedRoleCandidate || deterministic.jobTitle || roleResult?.jobTitle || identity.jobTitle || null;
      debugMeta.normalization.company_in = bestCompanyCandidate;
      debugMeta.normalization.role_in = bestRoleCandidate;

      const derivedCompany = normalizeDerivedCompany(bestCompanyCandidate);
      let derivedRole = normalizeDerivedRole(bestRoleCandidate);
      if (
        derivedCompany &&
        derivedRole &&
        normalizeIdentityToken(derivedCompany) &&
        normalizeIdentityToken(derivedCompany) === normalizeIdentityToken(derivedRole)
      ) {
        derivedRole = null;
        if (!Array.isArray(debugMeta.validation.notes)) {
          debugMeta.validation.notes = [];
        }
        debugMeta.validation.notes.push('role_rejected:matches_company');
      }
      debugMeta.normalization.company_out = derivedCompany;
      debugMeta.normalization.role_out = derivedRole;
      const externalReqId = extractExternalReqId({ subject, snippet, bodyText })?.externalReqId || null;
      const deterministicAppKeyPayload = buildDeterministicApplicationKey({
        providerId: parsedEmail?.providerId || providerHint,
        company: derivedCompany,
        role: derivedRole,
        jobId: externalReqId || parsedEmail?.application_key_payload?.normalizedJobId || null
      });
      const appKeyPayload =
        Number(parseConfidence.key || 0) >= PARSE_CONFIDENCE_THRESHOLDS.key && parsedEmail?.application_key_payload
          ? parsedEmail.application_key_payload
          : deterministicAppKeyPayload || normalizeJobFields.buildApplicationKey({
            company: derivedCompany,
            role: derivedRole
          });
      const derivedApplicationKey = appKeyPayload?.key || parsedEmail?.application_key || null;
      debugMeta.matching.application_key = derivedApplicationKey;
      debugMeta.matching.application_key_inputs = appKeyPayload?.inputs || null;

      const parserDetectedType =
        parsedDetectedType && Number(parseConfidence.status || 0) >= PARSE_CONFIDENCE_THRESHOLDS.status
          ? parsedDetectedType
          : null;
      const statusGuard = enforceForwardingStatusGuardrails({
        detectedType: parserDetectedType || classification.detectedType || 'other_job_related',
        subject,
        snippet,
        bodyText,
        sender,
        company: derivedCompany,
        role: derivedRole
      });
      debugMeta.signals.interview = {
        score: statusGuard.interviewSignal?.score || 0,
        phrases_hit: statusGuard.interviewSignal?.hits || [],
        time_slot_evidence: Boolean(statusGuard.interviewSignal?.timeSlotEvidence)
      };
      debugMeta.signals.offer = {
        score: statusGuard.offerSignal?.score || 0,
        phrases_hit: statusGuard.offerSignal?.hits || []
      };

      if (statusGuard.ignoreReason) {
        ignored += 1;
        const processedAt = new Date().toISOString();
        debugMeta.suppression = {
          applied: true,
          reason: statusGuard.ignoreReason
        };
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(
              processedAt,
              `suppressed:${statusGuard.ignoreReason}`,
              encodeDebugJson(db, debugMeta),
              row.id
            )
        );
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'irrelevant'
          })
        );
        lastProcessedAt = processedAt;
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(subject, 96) || '(no subject)',
            reason: `suppressed:${statusGuard.ignoreReason}`
          });
        }
        continue;
      }

      let detectedType = String(
        statusGuard.detectedType || parserDetectedType || classification.detectedType || 'other_job_related'
      ).toLowerCase();
      if (detectedType === 'other_job_related' && derivedCompany && (derivedRole || externalReqId)) {
        const lifecycleText = `${subject || ''}\n${snippet || ''}\n${bodyText || ''}`;
        if (/\b(?:interview|schedule|scheduling|availability|phone screen|technical screen)\b/i.test(lifecycleText)) {
          detectedType = 'interview_requested';
        } else if (/\b(?:not be moving forward|after careful consideration|unfortunately|regret)\b/i.test(lifecycleText)) {
          detectedType = 'rejection';
        } else {
          detectedType = 'confirmation';
        }
        debugMeta.classification = {
          ...(debugMeta.classification || {}),
          forwarded_lifecycle_fallback: detectedType
        };
      }
      const classifierDetectedType = String(classification.detectedType || '').toLowerCase();
      const statusDecisionOverride =
        Boolean(classifierDetectedType) && Boolean(detectedType) && classifierDetectedType !== detectedType;
      const finalStatusExplanation = statusGuard.demotedReason
        ? `Status guard adjusted classification (${statusGuard.demotedReason}).`
        : statusDecisionOverride
          ? `Final status set to ${detectedType} (classifier suggested ${classifierDetectedType}).`
          : classification.explanation || 'Forwarded inbound email processed.';
      debugMeta.extracted.status_candidates = Array.from(
        new Set(
          [
            String(classification.detectedType || 'other_job_related'),
            String(parsedDetectedType || ''),
            detectedType
          ].filter(Boolean)
        )
      );
      const parserStatusConfidence = Number(parseConfidence.status || 0) / 100;
      const confidence = parserDetectedType
        ? Math.max(
            parserStatusConfidence,
            Number.isFinite(classification.confidenceScore) ? classification.confidenceScore : 0.6
          )
        : Number.isFinite(classification.confidenceScore)
          ? classification.confidenceScore
          : 0.7;
      const internalDateMs = row.received_at ? new Date(row.received_at).getTime() : Date.now();
      const eventCreatedAt = row.created_at ? new Date(row.created_at).toISOString() : startedAt;
      const providerMessageId = String(
        row.provider_message_id || row.message_id_header || row.sha256 || row.id
      ).trim();
      const messageId = `inbound:${row.id}`;

      const eventPayload = {
        id: row.derived_event_id || crypto.randomUUID(),
        userId,
        provider: 'inbound_forward',
        messageId,
        providerMessageId: providerMessageId || null,
        rfcMessageId: row.message_id_header || null,
        sender: sender || null,
        subject: subject || null,
        internalDate: Number.isFinite(internalDateMs) ? internalDateMs : Date.now(),
        snippet: snippet || null,
        detectedType,
        confidenceScore: confidence,
        classificationConfidence: confidence,
        identityConfidence:
          Number(parseConfidence.company || 0) >= PARSE_CONFIDENCE_THRESHOLDS.company ||
          Number(parseConfidence.role || 0) >= PARSE_CONFIDENCE_THRESHOLDS.role
            ? Math.max(Number(parseConfidence.company || 0), Number(parseConfidence.role || 0)) / 100
            : Number.isFinite(identity.matchConfidence)
              ? identity.matchConfidence
              : null,
        identityCompanyName: derivedCompany || null,
        identityJobTitle: derivedRole || null,
        identityCompanyConfidence:
          Number(parseConfidence.company || 0) >= PARSE_CONFIDENCE_THRESHOLDS.company
            ? Number(parseConfidence.company || 0) / 100
            : Number.isFinite(identity.companyConfidence)
              ? identity.companyConfidence
              : null,
        identityExplanation:
          parsedEmail?.notes?.length
            ? `${parsedEmail.providerId || providerHint} parser: ${parsedEmail.notes.join('; ')}`
            : deterministic.explanation || identity.explanation || null,
        explanation: finalStatusExplanation,
        reasonCode: statusGuard.demotedReason || classification.reason || null,
        reasonDetail: null,
        roleTitle: derivedRole || null,
        roleConfidence:
          Number(parseConfidence.role || 0) >= PARSE_CONFIDENCE_THRESHOLDS.role
            ? Number(parseConfidence.role || 0) / 100
            : Number.isFinite(roleResult?.confidence)
              ? roleResult.confidence
              : null,
        roleSource:
          Number(parseConfidence.role || 0) >= PARSE_CONFIDENCE_THRESHOLDS.role
            ? `${parsedEmail.providerId || providerHint}_parser`
            : deterministic.jobTitle
              ? 'deterministic'
              : roleResult?.source || null,
        roleExplanation:
          Number(parseConfidence.role || 0) >= PARSE_CONFIDENCE_THRESHOLDS.role
            ? (parsedEmail?.notes || []).join('; ') || 'Deterministic provider parser output.'
            : roleResult?.explanation || deterministic.explanation || null,
        externalReqId,
        ingestDecision: 'inbound_sync',
        createdAt: eventCreatedAt,
        updatedAt: new Date().toISOString()
      };

      const existingEvent = await awaitMaybe(
        db
          .prepare(
            `SELECT id
             FROM email_events
             WHERE user_id = ? AND provider = ? AND message_id = ?
             LIMIT 1`
          )
          .get(userId, 'inbound_forward', messageId)
      );

      const usageResult = await Promise.resolve(applyTrackedEmailUsage(db, {
        userId,
        isJobRelated: true,
        newEvent: !existingEvent
      }));

      if (!usageResult.allowed) {
        const reasonCode = usageResult.reason === 'global_cap_reached'
          ? 'global_cap_reached'
          : 'plan_limit_reached';
        ignored += 1;
        const processedAt = new Date().toISOString();
        debugMeta.suppression = {
          applied: true,
          reason: reasonCode
        };
        await awaitMaybe(
          db
            .prepare(
              `UPDATE inbound_messages
               SET processing_status = 'ignored',
                   processed_at = ?,
                   processing_error = ?,
                   derived_debug_json = ?
               WHERE id = ?`
            )
            .run(processedAt, reasonCode, encodeDebugJson(db, debugMeta), row.id)
        );
        lastProcessedAt = processedAt;
        if (errorSamples.length < 5) {
          errorSamples.push({
            subject: truncateSnippet(subject, 96) || '(no subject)',
            reason: reasonCode
          });
        }
        await Promise.resolve(
          applyInboundOutcomeUsage(db, {
            userId,
            dropped: true,
            dropReason: 'tracked_cap'
          })
        );
        logDebug('ingest.plan_limit_block', {
          userId,
          messageId,
          reason: usageResult.reason,
          plan: usageResult.plan || null,
          global: usageResult.global || null
        });
        continue;
      }

      await Promise.resolve(
        applyInboundOutcomeUsage(db, {
          userId,
          relevant: true
        })
      );

      if (existingEvent?.id) {
        eventPayload.id = existingEvent.id;
        await awaitMaybe(updateEmailEventRecord(db, existingEvent.id, eventPayload));
      } else {
        await awaitMaybe(insertEmailEventRecord(db, eventPayload));
      }

      const matchIdentity = {
        ...identity,
        companyName: derivedCompany || identity.companyName || null,
        jobTitle: derivedRole || identity.jobTitle || null,
        explanation:
          parsedEmail?.notes?.length
            ? `${parsedEmail.providerId || providerHint} parser`
            : identity.explanation,
        applicationKey: derivedApplicationKey
      };
      const forwardingMatchConfidence = buildForwardingMatchConfidence({
        derivedCompany,
        derivedRole,
        deterministic,
        identity,
        parseConfidence,
        classification,
        usedOriginalForParsing
      });
      matchIdentity.companyConfidence = forwardingMatchConfidence.companyConfidence;
      matchIdentity.roleConfidence = forwardingMatchConfidence.roleConfidence;
      matchIdentity.domainConfidence = forwardingMatchConfidence.domainConfidence;
      matchIdentity.matchConfidence = forwardingMatchConfidence.matchConfidence;
      matchIdentity.explanation = forwardingMatchConfidence.promoted
        ? `${matchIdentity.explanation || 'Forwarded inbound identity.'} Forwarding parser promoted match confidence.`
        : matchIdentity.explanation;
      debugMeta.matching.identity_confidence = {
        company: matchIdentity.companyConfidence || 0,
        role: matchIdentity.roleConfidence || 0,
        domain: matchIdentity.domainConfidence || 0,
        match: matchIdentity.matchConfidence || 0,
        promoted: forwardingMatchConfidence.promoted
      };

      const matchResult = await awaitMaybe(
        matchAndAssignEvent({
          db,
          userId,
          event: {
            id: eventPayload.id,
            sender: sender || null,
            subject: subject || null,
            snippet: snippet || null,
            internal_date: eventPayload.internalDate,
            detected_type: detectedType,
            confidence_score: confidence,
            classification_confidence: confidence,
            classification_reason: statusGuard.demotedReason || classification.reason || null,
            bodyText,
            role_title: derivedRole || null,
            role_confidence: eventPayload.roleConfidence,
            role_source: eventPayload.roleSource,
            role_explanation: eventPayload.roleExplanation,
            external_req_id: externalReqId,
            created_at: eventCreatedAt
          },
          identity: matchIdentity
        })
      );

      const action = String(matchResult?.action || '');
      if (action === 'created_application') {
        created += 1;
        logDebug('inbound.job_application_created', {
          userId,
          inboundMessageId: row.id,
          eventId: eventPayload.id,
          applicationId: matchResult?.applicationId || null,
          provider: eventPayload.provider,
          derivedStatus: detectedType,
          company: derivedCompany || null,
          role: derivedRole || null
        });
      } else if (action === 'matched_existing') {
        updated += 1;
        logDebug('inbound.job_application_linked', {
          userId,
          inboundMessageId: row.id,
          eventId: eventPayload.id,
          applicationId: matchResult?.applicationId || null,
          provider: eventPayload.provider,
          derivedStatus: detectedType,
          company: derivedCompany || null,
          role: derivedRole || null
        });
      } else {
        logDebug('inbound.email_event_unassigned', {
          userId,
          inboundMessageId: row.id,
          eventId: eventPayload.id,
          reason: matchResult?.reason || null,
          reasonDetail: matchResult?.reasonDetail || null,
          provider: eventPayload.provider,
          derivedStatus: detectedType,
          company: derivedCompany || null,
          role: derivedRole || null
        });
      }

      let safeUpdateResult = {
        application: null,
        fieldUpdates: null
      };
      if (matchResult?.applicationId) {
        safeUpdateResult = await applySafeApplicationFieldUpdates({
          db,
          applicationId: matchResult.applicationId,
          derivedCompany,
          derivedRole,
          derivedStatus: mapDetectedTypeToDerivedStatus(detectedType),
          parseConfidence,
          parsedEmail,
          eventId: eventPayload.id
        });
      }
      if (action === 'matched_existing') {
        if (['interview_requested', 'offer_received'].includes(mapDetectedTypeToDerivedStatus(detectedType))) {
          // The field update above keeps whichever status was parsed with more confidence, so a clear
          // confirmation would block a later interview or offer. Inference moves the status forward instead.
          await awaitMaybe(runStatusInferenceForApplication(db, userId, matchResult.applicationId));
        }
        if (mapDetectedTypeToDerivedStatus(detectedType) !== 'interview_requested') {
          // A rejection or offer settles the application, so an earlier interview suggestion is out of date.
          await awaitMaybe(
            db
              .prepare(
                `UPDATE job_applications
                 SET suggested_status = NULL, suggested_confidence = NULL, suggested_explanation = NULL
                 WHERE id = ?
                   AND suggested_status IS NOT NULL
                   AND current_status IN ('REJECTED', 'OFFER_RECEIVED')`
              )
              .run(matchResult.applicationId)
          );
        }
      }

      let matchedBy = action === 'created_application' ? 'created_new' : 'normalized_exact';
      if (action === 'unassigned') {
        matchedBy = 'created_new';
      }
      let similarityDetail = null;
      if (matchResult?.applicationId) {
        const matchedApp =
          safeUpdateResult?.application ||
          (await awaitMaybe(
            db
              .prepare(
                `SELECT id, company_name, company, job_title, role, application_key
                 FROM job_applications
                 WHERE id = ?
                 LIMIT 1`
              )
              .get(matchResult.applicationId)
          ));
        if (matchedApp) {
          const matchedFingerprint = normalizeJobFields.buildApplicationKey({
            company: matchedApp.company_name || matchedApp.company || null,
            role: matchedApp.job_title || matchedApp.role || null
          });
          const currentRole = String(appKeyPayload?.normalizedRole || '');
          const matchedRole = String(matchedFingerprint?.normalizedRole || '');
          const containsRatio =
            currentRole && matchedRole
              ? Math.min(currentRole.length, matchedRole.length) / Math.max(currentRole.length, matchedRole.length)
              : 0;
          if (
            derivedApplicationKey &&
            matchedApp.application_key &&
            derivedApplicationKey === matchedApp.application_key
          ) {
            matchedBy = 'key';
          } else if (
            appKeyPayload?.normalizedCompany &&
            matchedFingerprint?.normalizedCompany === appKeyPayload.normalizedCompany &&
            matchedFingerprint?.normalizedRole === appKeyPayload.normalizedRole
          ) {
            matchedBy = 'normalized_exact';
          } else if (
            appKeyPayload?.normalizedCompany &&
            matchedFingerprint?.normalizedCompany === appKeyPayload.normalizedCompany &&
            containsRatio > 0.6 &&
            (currentRole.includes(matchedRole) || matchedRole.includes(currentRole))
          ) {
            matchedBy = 'contains_similarity';
            similarityDetail = {
              method: 'contains',
              a: currentRole,
              b: matchedRole
            };
          }
        }
      }
      debugMeta.extracted.chosen = {
        company: derivedCompany || null,
        role: derivedRole || null,
        status: mapDetectedTypeToDerivedStatus(detectedType)
      };
      debugMeta.matching = {
        application_key: derivedApplicationKey,
        application_key_inputs: appKeyPayload?.inputs || null,
        identity_confidence: debugMeta.matching?.identity_confidence || null,
        matched_by: matchedBy,
        matched_application_id: matchResult?.applicationId || null,
        similarity: similarityDetail,
        field_updates: safeUpdateResult?.fieldUpdates || null
      };

      processed += 1;
      const processedAt = new Date().toISOString();
      const derivedStatus = mapDetectedTypeToDerivedStatus(detectedType);
      await awaitMaybe(
        db
          .prepare(
            `UPDATE inbound_messages
             SET processing_status = 'processed',
                 processed_at = ?,
                 processing_error = ?,
                 derived_event_id = ?,
                 derived_application_id = ?,
                 derived_application_key = ?,
                 derived_status = ?,
                 derived_company = ?,
                 derived_role = ?,
                 derived_debug_json = ?
             WHERE id = ?`
          )
          .run(
            processedAt,
            action === 'unassigned' ? `unassigned:${matchResult?.reason || 'no_match'}` : null,
            eventPayload.id,
            matchResult?.applicationId || null,
            derivedApplicationKey,
            derivedStatus,
            derivedCompany || null,
            derivedRole || null,
            encodeDebugJson(db, debugMeta),
            row.id
          )
      );
      lastProcessedAt = processedAt;

      if (sample.length < 3) {
        sample.push({
          subject: truncateSnippet(subject, 120) || null,
          derived_company: derivedCompany || null,
          derived_role: derivedRole || null,
          derived_status: derivedStatus
        });
      }
    } catch (err) {
      errors += 1;
      const processedAt = new Date().toISOString();
      const errorMessage = String(err?.message || err || 'unknown_error').slice(0, 180);
      if (debugMeta && typeof debugMeta === 'object') {
        debugMeta.suppression = debugMeta.suppression || { applied: false };
        debugMeta.matching = {
          ...(debugMeta.matching || {}),
          matched_by: 'error'
        };
      }
      if (errorSamples.length < 5) {
        errorSamples.push({
          subject: truncateSnippet(String(row?.subject || ''), 96) || '(no subject)',
          reason: errorMessage
        });
      }
      await awaitMaybe(
        db
          .prepare(
            `UPDATE inbound_messages
             SET processing_status = 'error',
                 processed_at = ?,
                 processing_error = ?,
                 derived_debug_json = ?
             WHERE id = ?`
          )
          .run(processedAt, errorMessage, encodeDebugJson(db, debugMeta), row.id)
      );
      lastProcessedAt = processedAt;
      logInfo('inbound.sync_message_error', {
        userId,
        inboundMessageId: row.id,
        error: errorMessage
      });
    }
  }

  const latestReceivedRow = await awaitMaybe(
    db
      .prepare(
        `SELECT received_at
         FROM inbound_messages
         WHERE user_id = ?
         ORDER BY received_at DESC, created_at DESC
         LIMIT 1`
      )
      .get(userId)
  );
  const maxProcessedRow = await awaitMaybe(
    db
      .prepare(
        `SELECT processed_at
         FROM inbound_messages
         WHERE user_id = ? AND processed_at IS NOT NULL
         ORDER BY processed_at DESC
         LIMIT 1`
      )
      .get(userId)
  );
  const pendingRemainingRow = await awaitMaybe(
    db
      .prepare(
        `SELECT COUNT(*) AS count
         FROM inbound_messages
         WHERE user_id = ?
           AND (processing_status IS NULL OR processing_status IN ('pending', 'processing', 'error'))`
      )
      .get(userId)
  );
  const pendingRemaining = Number(pendingRemainingRow?.count || 0);

  return {
    status: 'ok',
    processed,
    ignored,
    errors,
    created,
    updated,
    last_received_at: activeAddress.last_received_at || latestReceivedRow?.received_at || null,
    last_processed_at: maxProcessedRow?.processed_at || lastProcessedAt || null,
    pending_remaining: Number.isFinite(pendingRemaining) ? Math.max(0, pendingRemaining) : 0,
    sample,
    errors_detail: errorSamples
  };
}

async function ingestInboundEmailForUser(db, userId, inboundMessage) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('DB_REQUIRED');
  }
  if (!userId) {
    throw new Error('USER_ID_REQUIRED');
  }
  if (!inboundMessage || typeof inboundMessage !== 'object') {
    throw new Error('INBOUND_MESSAGE_REQUIRED');
  }

  const sender = String(inboundMessage.from_email || '').trim() || null;
  const subject = String(inboundMessage.subject || '').trim() || null;
  const bodyText = truncateBodyText(inboundMessage.body_text || '');
  const bodyFromHtml = bodyText ? '' : stripHtml(inboundMessage.body_html || '');
  const canonicalBodyText = bodyText || truncateBodyText(bodyFromHtml || '');
  const snippet = truncateSnippet(canonicalBodyText || subject || '', 180);
  const receivedMs = inboundMessage.received_at
    ? new Date(inboundMessage.received_at).getTime()
    : Number.NaN;
  const internalDate = Number.isFinite(receivedMs) ? receivedMs : Date.now();

  const relevanceDecision = isRelevantApplicationEmail({
    subject: subject || '',
    snippet: snippet || '',
    sender: sender || '',
    body: canonicalBodyText || ''
  });
  if (!relevanceDecision.isRelevant) {
    logDebug('inbound.single.skip_not_relevant', {
      userId,
      messageId: inboundMessage.id || null,
      matched_keywords: relevanceDecision.matchedKeywords || [],
      rejected_keywords: relevanceDecision.rejectedKeywords || [],
      reason: relevanceDecision.reason || null
    });
    return {
      ok: true,
      ignored: true,
      reason: 'not_relevant',
      isJobRelated: false
    };
  }

  const classification = classifyEmail({
    subject: subject || '',
    snippet: snippet || '',
    sender: sender || '',
    body: canonicalBodyText || '',
    authenticatedUserEmail: null,
    messageLabels: []
  });
  const fallbackDetectedType = classification?.isJobRelated
    ? classification?.detectedType || 'other_job_related'
    : 'other_job_related';

  const eventId = crypto.randomUUID();
  const createdAt = inboundMessage.created_at
    ? new Date(inboundMessage.created_at).toISOString()
    : new Date().toISOString();
  const providerMessageId = String(
    inboundMessage.provider_message_id || inboundMessage.message_id_header || inboundMessage.sha256 || inboundMessage.id
  ).trim();

  await awaitMaybe(
    insertEmailEventRecord(db, {
      id: eventId,
      userId,
      provider: 'inbound_forward',
      messageId: `inbound:${inboundMessage.id || providerMessageId || eventId}`,
      providerMessageId: providerMessageId || null,
      rfcMessageId: inboundMessage.message_id_header || null,
      sender,
      subject,
      internalDate,
      snippet,
      detectedType: fallbackDetectedType,
      confidenceScore: Number.isFinite(classification?.confidenceScore)
        ? classification.confidenceScore
        : 0.5,
      classificationConfidence: Number.isFinite(classification?.confidenceScore)
        ? classification.confidenceScore
        : 0.5,
      explanation:
        classification?.explanation || 'Forwarded inbound email captured for downstream processing.',
      reasonCode: classification?.reason || null,
      reasonDetail: null,
      ingestDecision: 'inbound_raw',
      createdAt
    })
  );

  return {
    ok: true,
    eventId,
    detectedType: fallbackDetectedType,
    confidenceScore: Number.isFinite(classification?.confidenceScore) ? classification.confidenceScore : 0.5,
    isJobRelated: Boolean(classification?.isJobRelated)
  };
}

module.exports = {
  syncGmailMessages,
  syncInboundForwardedMessages,
  ingestInboundEmailForUser,
  getSyncProgress,
  REASON_KEYS,
  initReasonCounters,
  buildGmailSyncQuery,
  extractMessageMetadata,
  insertEmailEventRecord,
  isIndeedApplicationConfirmationEnvelope,
  isIndeedDuplicateReprocessCandidate,
  isDuplicateReprocessCandidate,
  isLinkedInDuplicateReprocessCandidate,
  hasLinkedInRejectionPhrase,
  repairLinkedInSplitApplications
};
