'use strict';

const ALLOWED_SENDER = 'alert@mediassist.in';
const DEFAULT_MAX_AGE_MS = 60 * 1000;
const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000;

/**
 * Extract a 4-8 digit OTP code from an email snippet or text body.
 * @param {string} text
 * @returns {string|null}
 */
function extractOtp(text) {
  if (!text || typeof text !== 'string') {
    return null;
  }

  const normalized = text.replace(/\s+/g, ' ').trim();

  const beforeKeyword = normalized.match(/\b(\d{4,8})\s+is\s+your\s+(?:otp|one[- ]time\s+password|verification\s+code|code|pin)\b/i);
  if (beforeKeyword) {
    return beforeKeyword[1];
  }

  const afterKeyword = normalized.match(/\b(?:otp|one[- ]time\s+password|verification\s+code|passcode|pin)\b[^0-9]{0,25}\b(\d{4,8})\b/i);
  if (afterKeyword) {
    return afterKeyword[1];
  }

  const sixDigit = normalized.match(/\b(\d{6})\b/);
  if (sixDigit) {
    return sixDigit[1];
  }

  return null;
}

/**
 * Parse Gmail row timestamp strings (from span[title] or span[aria-label]) into epoch ms.
 * Handles formats like:
 * - "Mon, Dec 7, 2026, 1:46 AM"
 * - "Dec 7, 2026, 1:46 AM"
 * - "Mon, Dec 7, 2026 at 1:46 AM"
 * - "7 Dec 2026, 13:46"
 * - "1:46 AM" (assumes today in local time)
 * @param {string} raw
 * @param {number} [nowMs]
 * @returns {number|null}
 */
function parseGmailTimestamp(raw, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'string') {
    return null;
  }

  let cleaned = raw
    .replace(/\u202f|\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\bat\b/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) {
    return null;
  }

  const timeOnly = cleaned.match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
  if (timeOnly) {
    let hours = Number(timeOnly[1]);
    const minutes = Number(timeOnly[2]);
    const meridiem = timeOnly[3] ? timeOnly[3].toUpperCase() : null;
    if (meridiem === 'PM' && hours < 12) hours += 12;
    if (meridiem === 'AM' && hours === 12) hours = 0;

    const dt = new Date(nowMs);
    dt.setHours(hours, minutes, 0, 0);
    // If parsed time is >12 hours in the future (e.g. near midnight), assume yesterday.
    if (dt.getTime() - nowMs > 12 * 60 * 60 * 1000) {
      dt.setDate(dt.getDate() - 1);
    }
    return dt.getTime();
  }

  const parsedDirect = Date.parse(cleaned);
  if (!Number.isNaN(parsedDirect)) {
    return parsedDirect;
  }

  // Try stripping leading weekday ("Mon, ") in case locale confuses Date.parse
  const withoutWeekday = cleaned.replace(/^[A-Za-z]+,\s*/, '');
  const parsedNoWeekday = Date.parse(withoutWeekday);
  if (!Number.isNaN(parsedNoWeekday)) {
    return parsedNoWeekday;
  }

  return null;
}

/**
 * Check whether an email row belongs to the allowed Medi Assist OTP sender.
 * @param {string} senderEmail
 * @param {string} senderName
 * @returns {boolean}
 */
function isAllowedSender(senderEmail, senderName) {
  const email = (senderEmail || '').trim().toLowerCase();
  const name = (senderName || '').trim().toLowerCase();
  return email === ALLOWED_SENDER || email.includes(ALLOWED_SENDER) || name.includes(ALLOWED_SENDER);
}

/**
 * Decode basic XML character entities.
 * @param {string} str
 * @returns {string}
 */
function decodeXmlEntities(str) {
  if (!str) return '';
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

/**
 * Parse Gmail Atom feed XML entries into candidate row objects compatible with evaluateOtpCandidate.
 * @param {string} xml
 * @returns {Array<object>}
 */
function parseAtomEntries(xml) {
  if (!xml || typeof xml !== 'string') {
    return [];
  }

  const entries = [];
  const entryMatches = xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g);
  for (const match of entryMatches) {
    const block = match[1];
    const tag = (name) => {
      const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
      return m ? decodeXmlEntities(m[1].trim()) : '';
    };
    const authorBlock = (block.match(/<author>([\s\S]*?)<\/author>/i) || [])[1] || '';
    const authorEmail = decodeXmlEntities(((authorBlock.match(/<email>([\s\S]*?)<\/email>/i) || [])[1] || '').trim());
    const authorName = decodeXmlEntities(((authorBlock.match(/<name>([\s\S]*?)<\/name>/i) || [])[1] || '').trim());

    const issued = tag('issued') || tag('modified');
    const id = tag('id');
    const title = tag('title');
    const summary = tag('summary');

    entries.push({
      source: 'atom',
      senderEmail: authorEmail,
      senderName: authorName,
      subject: title,
      snippet: summary,
      rowText: summary,
      threadId: id,
      timestampTitle: issued,
      timestampAria: issued,
      timestampText: issued
    });
  }

  return entries;
}

/**
 * Evaluate a scraped Gmail row against sender, OTP pattern, freshness, and deduplication rules.
 * @param {object} row
 * @param {object} options
 * @returns {object}
 */
function evaluateOtpCandidate(row, options = {}) {
  const {
    seenKeys = new Set(),
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    nowMs = Date.now(),
    forceManual = false
  } = options;

  if (!row || !isAllowedSender(row.senderEmail, row.senderName)) {
    return { accept: false, reason: 'sender_mismatch' };
  }

  const otp = extractOtp(`${row.snippet || ''} ${row.subject || ''} ${row.rowText || ''}`);
  if (!otp) {
    return { accept: false, reason: 'no_otp_found' };
  }

  const rawTime = row.timestampTitle || row.timestampAria || row.timestampText || '';
  const timestampMs = parseGmailTimestamp(rawTime, nowMs);
  const ageMs = timestampMs === null ? null : nowMs - timestampMs;
  const ageSeconds = ageMs === null ? null : Math.max(0, Math.round(ageMs / 1000));
  const minuteBucket = timestampMs === null ? rawTime : String(Math.floor(timestampMs / 60000));
  const dedupKey = `${minuteBucket}|${otp}`;

  if (timestampMs === null) {
    return { accept: false, reason: 'unparseable_timestamp', otp, rawTime };
  }
  if (ageMs > maxAgeMs) {
    return { accept: false, reason: 'expired', otp, ageSeconds };
  }
  if (ageMs < -MAX_CLOCK_SKEW_MS) {
    return { accept: false, reason: 'future_timestamp', otp, ageSeconds };
  }
  if (!forceManual && seenKeys.has(dedupKey)) {
    return { accept: false, reason: 'already_seen', otp, ageSeconds };
  }

  return {
    accept: true,
    otp,
    dedupKey,
    timestampMs,
    ageSeconds,
    rawTime
  };
}

/**
 * Pick the newest accepted OTP candidate from multiple rows (sorted by timestamp descending).
 * @param {Array<object>} rows
 * @param {object} options
 * @returns {{ candidate: object, verdict: object } | null}
 */
function pickBestOtpCandidate(rows, options = {}) {
  const accepted = [];
  for (const row of rows || []) {
    const verdict = evaluateOtpCandidate(row, options);
    if (verdict.accept) {
      accepted.push({ candidate: row, verdict });
    }
  }

  if (accepted.length === 0) {
    return null;
  }

  accepted.sort((a, b) => (b.verdict.timestampMs || 0) - (a.verdict.timestampMs || 0));
  return accepted[0];
}

module.exports = {
  ALLOWED_SENDER,
  DEFAULT_MAX_AGE_MS,
  extractOtp,
  parseGmailTimestamp,
  parseAtomEntries,
  isAllowedSender,
  evaluateOtpCandidate,
  pickBestOtpCandidate
};
