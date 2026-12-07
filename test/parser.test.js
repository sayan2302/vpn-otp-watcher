'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  extractOtp,
  parseGmailTimestamp,
  parseAtomEntries,
  evaluateOtpCandidate,
  pickBestOtpCandidate
} = require('../src/parser');

test('extractOtp extracts OTP from Medi Assist email format', () => {
  const snippet = 'Dear User, 823724 is your OTP for login to One.MediAssist.In. For security reasons it is advisable that you do not share your OTP with anyone.';
  assert.equal(extractOtp(snippet), '823724');
});

test('extractOtp extracts OTP after keyword variations', () => {
  assert.equal(extractOtp('Your verification code is 491820 for VPN.'), '491820');
  assert.equal(extractOtp('OTP: 771234 (valid for 5 mins)'), '771234');
});

test('extractOtp returns null when no valid OTP exists', () => {
  assert.equal(extractOtp('Hello user, welcome to Medi Assist SSO portal.'), null);
});

test('parseGmailTimestamp parses standard Gmail title formats', () => {
  const ts1 = parseGmailTimestamp('Mon, Dec 7, 2026, 1:46 AM');
  assert.ok(typeof ts1 === 'number' && !Number.isNaN(ts1));

  const ts2 = parseGmailTimestamp('Mon, Dec 7, 2026 at 1:46 PM');
  assert.ok(typeof ts2 === 'number' && ts2 > ts1);

  const now = new Date('2026-12-07T13:20:00').getTime();
  const ts3 = parseGmailTimestamp('1:18 PM', now);
  assert.equal(Math.round((now - ts3) / 1000), 120);
});

test('evaluateOtpCandidate accepts fresh unseen OTP from alert@mediassist.in within 1 min', () => {
  const now = new Date('2026-12-07T13:20:00').getTime();
  const row = {
    senderEmail: 'alert@mediassist.in',
    senderName: 'alert@mediassist.in',
    subject: 'Email OTP Verification - one.mediassist.in',
    snippet: 'Dear User, 823724 is your OTP for login to One.MediAssist.In.',
    threadId: 'thread-1',
    timestampTitle: 'Mon, Dec 7, 2026, 1:19 PM'
  };

  const result = evaluateOtpCandidate(row, {
    seenKeys: new Set(),
    nowMs: now
  });

  assert.equal(result.accept, true);
  assert.equal(result.otp, '823724');
  assert.equal(result.ageSeconds, 60);
});

test('evaluateOtpCandidate rejects expired OTP (>1 min) in both auto and manual mode, allows re-copy within 1 min manually', () => {
  const now = new Date('2026-12-07T13:20:00').getTime();
  const expiredRow = {
    senderEmail: 'alert@mediassist.in',
    senderName: 'alert@mediassist.in',
    subject: 'Email OTP Verification - one.mediassist.in',
    snippet: 'Dear User, 823724 is your OTP for login to One.MediAssist.In.',
    threadId: 'thread-1',
    timestampTitle: 'Mon, Dec 7, 2026, 1:18 PM'
  };

  const autoRes = evaluateOtpCandidate(expiredRow, { seenKeys: new Set(), nowMs: now, forceManual: false });
  assert.equal(autoRes.accept, false);
  assert.equal(autoRes.reason, 'expired');

  const manualExpired = evaluateOtpCandidate(expiredRow, { seenKeys: new Set(), nowMs: now, forceManual: true });
  assert.equal(manualExpired.accept, false);
  assert.equal(manualExpired.reason, 'expired');

  const freshSeenRow = { ...expiredRow, timestampTitle: 'Mon, Dec 7, 2026, 1:19 PM' };
  const first = evaluateOtpCandidate(freshSeenRow, { seenKeys: new Set(), nowMs: now, forceManual: false });
  assert.equal(first.accept, true);

  const manualFresh = evaluateOtpCandidate(freshSeenRow, { seenKeys: new Set([first.dedupKey]), nowMs: now, forceManual: true });
  assert.equal(manualFresh.accept, true);
  assert.equal(manualFresh.otp, '823724');
});

test('evaluateOtpCandidate rejects duplicate OTPs and wrong senders', () => {
  const now = new Date('2026-12-07T13:20:00').getTime();
  const row = {
    senderEmail: 'alert@mediassist.in',
    senderName: 'alert@mediassist.in',
    subject: 'Email OTP Verification - one.mediassist.in',
    snippet: 'Dear User, 823724 is your OTP for login to One.MediAssist.In.',
    threadId: 'thread-1',
    timestampTitle: 'Mon, Dec 7, 2026, 1:19 PM'
  };

  const first = evaluateOtpCandidate(row, { seenKeys: new Set(), nowMs: now });
  assert.equal(first.accept, true);

  const second = evaluateOtpCandidate(row, { seenKeys: new Set([first.dedupKey]), nowMs: now });
  assert.equal(second.accept, false);
  assert.equal(second.reason, 'already_seen');

  const wrongSender = evaluateOtpCandidate({ ...row, senderEmail: 'other@example.com', senderName: 'Other' }, { seenKeys: new Set(), nowMs: now });
  assert.equal(wrongSender.accept, false);
  assert.equal(wrongSender.reason, 'sender_mismatch');
});

test('parseAtomEntries parses Gmail Atom feed XML and matches DOM dedupKey', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <feed version="0.3" xmlns="http://purl.org/atom/ns#">
    <entry>
      <title>Email OTP Verification - one.mediassist.in</title>
      <summary>Dear User, 620277 is your OTP for login to One.MediAssist.In.</summary>
      <issued>2026-12-07T08:25:25Z</issued>
      <id>tag:gmail.google.com,2004:1883905117218250369</id>
      <author><name>alert</name><email>alert@mediassist.in</email></author>
    </entry>
  </feed>`;

  const entries = parseAtomEntries(xml);
  assert.equal(entries.length, 1);
  const now = Date.parse('2026-12-07T08:26:00Z');
  const atomVerdict = evaluateOtpCandidate(entries[0], { seenKeys: new Set(), nowMs: now });
  assert.equal(atomVerdict.accept, true);
  assert.equal(atomVerdict.otp, '620277');

  const domRow = {
    senderEmail: 'alert@mediassist.in',
    senderName: 'alert',
    subject: 'Email OTP Verification - one.mediassist.in',
    snippet: 'Dear User, 620277 is your OTP for login to One.MediAssist.In.',
    timestampTitle: 'Mon, Dec 7, 2026, 1:55 PM'
  };
  const domVerdict = evaluateOtpCandidate(domRow, { seenKeys: new Set([atomVerdict.dedupKey]), nowMs: now });
  assert.equal(domVerdict.accept, false);
  assert.equal(domVerdict.reason, 'already_seen');
});

test('pickBestOtpCandidate always selects newest OTP even if older row appears first', () => {
  const now = Date.parse('2026-12-07T08:26:00Z');
  const olderRow = {
    senderEmail: 'alert@mediassist.in',
    subject: 'Email OTP Verification - one.mediassist.in',
    snippet: 'Dear User, 406136 is your OTP for login to One.MediAssist.In.',
    timestampTitle: 'Sun, Dec 6, 2026, 6:22 AM'
  };
  const newerRow = {
    senderEmail: 'alert@mediassist.in',
    subject: 'Email OTP Verification - one.mediassist.in',
    snippet: 'Dear User, 620277 is your OTP for login to One.MediAssist.In.',
    timestampTitle: 'Mon, Dec 7, 2026, 1:55 PM'
  };

  const best = pickBestOtpCandidate([olderRow, newerRow], {
    seenKeys: new Set(),
    nowMs: now,
    forceManual: true
  });
  assert.ok(best);
  assert.equal(best.verdict.otp, '620277');
});
