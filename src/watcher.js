'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');
const {
  ALLOWED_SENDER,
  DEFAULT_MAX_AGE_MS,
  parseAtomEntries,
  pickBestOtpCandidate,
  isAllowedSender
} = require('./parser');

const GMAIL_SEARCH_URL = 'https://mail.google.com/mail/u/0/#search/from%3Aalert%40mediassist.in';
const GMAIL_ATOM_URL = 'https://mail.google.com/mail/u/0/feed/atom';
const POLL_INTERVAL_MS = 3000;
const DOM_POLL_INTERVAL_MS = 6000;
const RELOAD_FALLBACK_MS = 10 * 60 * 1000;
const MAX_SEEN_KEYS = 200;
const MAX_LOG_BYTES = 512 * 1024;

function getDataDir() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dir = path.join(localAppData, 'VpnOtpWatcher');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findEdgeExecutable() {
  const candidates = [
    process.env.EDGE_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
      : null
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class Logger {
  constructor(logPath) {
    this.logPath = logPath;
  }

  write(level, message, extra) {
    try {
      if (fs.existsSync(this.logPath) && fs.statSync(this.logPath).size > MAX_LOG_BYTES) {
        const content = fs.readFileSync(this.logPath, 'utf8');
        fs.writeFileSync(this.logPath, content.slice(-Math.floor(MAX_LOG_BYTES / 2)), 'utf8');
      }
      const line = `${new Date().toISOString()} [${level}] ${message}${extra ? ' ' + JSON.stringify(extra) : ''}\n`;
      fs.appendFileSync(this.logPath, line, 'utf8');
    } catch (_) {
      // Logging must never crash the watcher
    }
  }
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function loadState(statePath) {
  try {
    if (!fs.existsSync(statePath)) {
      return { seenKeys: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      seenKeys: Array.isArray(parsed.seenKeys) ? parsed.seenKeys.slice(-MAX_SEEN_KEYS) : []
    };
  } catch (_) {
    return { seenKeys: [] };
  }
}

function saveState(statePath, seenSet) {
  try {
    const seenKeys = Array.from(seenSet).slice(-MAX_SEEN_KEYS);
    fs.writeFileSync(statePath, JSON.stringify({ seenKeys, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  } catch (_) {
    // Ignore transient disk write failures
  }
}

function isGmailSessionUrl(url) {
  if (!url) return false;
  return /^https:\/\/mail\.google\.com\/mail\//i.test(url);
}

async function scrapeGmailRows(page) {
  return page.evaluate(() => {
    const mains = Array.from(document.querySelectorAll('div[role="main"]')).filter((m) => m.offsetParent !== null);
    const containers = mains.length > 0 ? mains : [document];
    const rows = containers.flatMap((m) => Array.from(m.querySelectorAll('tr.zA'))).filter((r) => r.offsetParent !== null).slice(0, 12);

    return rows.map((row) => {
      const emailEls = Array.from(row.querySelectorAll('[email], [data-hovercard-id]'));
      const emails = emailEls
        .map((el) => el.getAttribute('email') || el.getAttribute('data-hovercard-id') || '')
        .filter(Boolean);
      const senderNames = emailEls.map((el) => (el.textContent || '').trim()).filter(Boolean);

      const subjectEl = row.querySelector('.bog, .bqe, [data-thread-id]');
      const snippetEl = row.querySelector('.y2');
      const timeSpan = row.querySelector('td.xW span[title], td.xW span[aria-label], td.xW span');
      const timeCell = row.querySelector('td.xW');

      const threadEl = row.querySelector('[data-legacy-thread-id], [data-thread-id]');
      const threadId =
        row.getAttribute('data-legacy-thread-id') ||
        (threadEl && (threadEl.getAttribute('data-legacy-thread-id') || threadEl.getAttribute('data-thread-id'))) ||
        row.id ||
        '';

      return {
        source: 'dom',
        emails,
        senderName: senderNames.join(' '),
        subject: subjectEl ? (subjectEl.textContent || '').trim() : '',
        snippet: snippetEl ? (snippetEl.textContent || '').trim() : '',
        rowText: (row.innerText || '').trim(),
        threadId,
        timestampTitle: timeSpan ? (timeSpan.getAttribute('title') || '') : '',
        timestampAria: timeSpan ? (timeSpan.getAttribute('aria-label') || '') : '',
        timestampText: timeCell ? (timeCell.textContent || '').trim() : ''
      };
    });
  });
}

async function refreshGmailSearchView(page) {
  const currentUrl = page.url();
  if (!currentUrl.includes('from%3Aalert%40mediassist.in')) {
    await page.goto(GMAIL_SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1500);
    return;
  }

  const refreshBtn = page.locator('div[role="button"][aria-label^="Refresh" i]:visible, div[role="button"][data-tooltip^="Refresh" i]:visible').first();
  if (await refreshBtn.count() > 0) {
    await refreshBtn.click({ timeout: 3000 });
    await page.waitForTimeout(1200);
  } else {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(1500);
  }
}

class OtpWatcher {
  constructor() {
    this.dataDir = getDataDir();
    this.profileDir = path.join(this.dataDir, 'edge-profile');
    this.statePath = path.join(this.dataDir, 'state.json');
    this.logger = new Logger(path.join(this.dataDir, 'watcher.log'));
    this.edgePath = findEdgeExecutable();
    this.seenSet = new Set(loadState(this.statePath).seenKeys);

    this.context = null;
    this.page = null;
    this.paused = false;
    this.inLoginMode = false;
    this.shuttingDown = false;
    this.authNotified = false;
    this.pollTimer = null;
    this.isPolling = false;
    this.pendingManualCheck = false;
    this.lastEmittedState = null;
    this.lastAtomSignal = '';
    this.lastAtomIssuedMs = 0;
    this.lastAtomIssuedIso = '';
    this.lastFullNavAt = 0;
    this.lastDomPollAt = 0;
    this.loginProcess = null;
  }

  emitStatus(state) {
    if (this.lastEmittedState !== state) {
      this.lastEmittedState = state;
      emit({ event: 'status', state });
    }
  }

  async start() {
    if (!this.edgePath) {
      const msg = 'Microsoft Edge executable (msedge.exe) not found.';
      this.logger.write('ERROR', msg);
      emit({ event: 'error', message: msg });
      process.exit(1);
    }

    fs.mkdirSync(this.profileDir, { recursive: true });
    this.setupIpc();

    if (process.argv.includes('--login')) {
      await this.runInteractiveLogin(true);
      return;
    }

    await this.launchHeadlessWatcher();
    this.scheduleLoop();
  }

  setupIpc() {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', async (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        await this.handleCommand(msg);
      } catch (err) {
        this.logger.write('WARN', 'Invalid IPC command', { line: trimmed, error: err.message });
      }
    });

    rl.on('close', () => {
      if (!process.argv.includes('--login') && !process.argv.includes('--check-once')) {
        this.shutdown(0);
      }
    });

    process.on('SIGINT', () => this.shutdown(0));
    process.on('SIGTERM', () => this.shutdown(0));
  }

  async handleCommand(msg) {
    switch (msg.cmd) {
      case 'check_now':
        await this.pollOnce(true);
        break;
      case 'pause':
        this.paused = true;
        this.emitStatus('paused');
        break;
      case 'resume':
        this.paused = false;
        this.emitStatus('watching');
        await this.pollOnce(false);
        break;
      case 'login':
        await this.runInteractiveLogin(false);
        break;
      case 'quit':
        await this.shutdown(0);
        break;
      default:
        break;
    }
  }

  async closeContext() {
    if (this.context) {
      try {
        await this.context.close();
      } catch (_) {
        // Ignore close errors
      }
      this.context = null;
      this.page = null;
    }
  }

  async launchHeadlessWatcher() {
    await this.closeContext();
    this.logger.write('INFO', 'Launching headless MS Edge watcher', { profileDir: this.profileDir });
    this.emitStatus('starting');

    try {
      this.context = await chromium.launchPersistentContext(this.profileDir, {
        executablePath: this.edgePath,
        headless: true,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-gpu'
        ]
      });

      this.context.on('close', () => {
        if (!this.inLoginMode && !this.shuttingDown) {
          this.logger.write('WARN', 'Headless Edge context closed unexpectedly');
          this.emitStatus('restarting');
        }
      });

      this.page = this.context.pages()[0] || await this.context.newPage();
      await this.page.goto(GMAIL_SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
      this.lastFullNavAt = Date.now();
      await this.page.waitForSelector('div[role="main"] tr.zA', { timeout: 8000 }).catch(() => {});
      await this.pollOnce(false);
    } catch (err) {
      this.logger.write('ERROR', 'Failed to start headless Edge', { error: err.message });
      emit({ event: 'error', message: `Edge startup error: ${err.message}` });
    }
  }

  async runInteractiveLogin(exitAfter) {
    if (this.inLoginMode) {
      emit({ event: 'info', message: 'Edge sign-in window is already open.' });
      return;
    }

    this.inLoginMode = true;
    await this.closeContext();

    this.emitStatus('login_open');
    this.logger.write('INFO', 'Opening visible Edge window for Gmail sign-in');

    const args = [
      `--user-data-dir=${this.profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://mail.google.com/mail/u/0/#inbox'
    ];

    this.loginProcess = spawn(this.edgePath, args, { stdio: 'ignore' });
    this.loginProcess.on('exit', async () => {
      this.loginProcess = null;
      this.inLoginMode = false;
      this.authNotified = false;
      this.logger.write('INFO', 'Visible Edge sign-in window closed');

      if (exitAfter) {
        process.exit(0);
      } else if (!this.shuttingDown) {
        await this.launchHeadlessWatcher();
      }
    });
  }

  scheduleLoop() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
    }
    this.pollTimer = setInterval(() => {
      if (!this.paused && !this.inLoginMode && !this.shuttingDown) {
        this.pollOnce(false);
      }
    }, POLL_INTERVAL_MS);
  }

  /**
   * Check Gmail Atom feed ONLY as a fast change signal (because Atom <summary>
   * shows the first message in a Gmail conversation thread rather than the latest).
   */
  async checkAtomSignal() {
    try {
      const resp = await this.context.request.get(GMAIL_ATOM_URL, { timeout: 5000 });
      if (resp.status() !== 200) {
        return { changed: false };
      }
      const xml = await resp.text();
      if (!xml.includes('<feed')) {
        return { changed: false };
      }
      const entries = parseAtomEntries(xml).filter((e) => isAllowedSender(e.senderEmail, e.senderName));
      if (entries.length > 0) {
        let newestMs = 0;
        let newestIso = '';
        for (const e of entries) {
          const ms = Date.parse(e.timestampTitle);
          if (!Number.isNaN(ms) && ms > newestMs) {
            newestMs = ms;
            newestIso = e.timestampTitle;
          }
        }
        if (newestMs > 0) {
          this.lastAtomIssuedMs = newestMs;
          this.lastAtomIssuedIso = newestIso;
        }
      }
      const signal = entries.map((e) => `${e.threadId}|${e.timestampTitle}`).join(';');
      if (signal && signal !== this.lastAtomSignal) {
        this.lastAtomSignal = signal;
        return { changed: true };
      }
      return { changed: false };
    } catch (err) {
      this.logger.write('WARN', 'Atom signal fetch failed', { error: err.message });
      return { changed: false };
    }
  }

  async pollOnce(forceManual) {
    if (this.inLoginMode || this.shuttingDown) {
      return;
    }
    if (this.isPolling) {
      if (forceManual) {
        this.pendingManualCheck = true;
      }
      return;
    }
    this.isPolling = true;

    try {
      if (!this.context || !this.page || this.page.isClosed()) {
        await this.launchHeadlessWatcher();
        return;
      }

      const now = Date.now();
      const currentUrl = this.page.url();

      if (!isGmailSessionUrl(currentUrl)) {
        await this.page.waitForTimeout(1000);
        const settledUrl = this.page.url();
        if (!isGmailSessionUrl(settledUrl)) {
          if (!this.authNotified || forceManual) {
            this.authNotified = true;
            this.lastEmittedState = 'auth_required';
            this.logger.write('WARN', 'Gmail authentication required', { url: settledUrl });
            emit({ event: 'auth_required', url: settledUrl });
          }
          return;
        }
      }

      if (this.authNotified) {
        this.authNotified = false;
      }

      this.emitStatus(this.paused ? 'paused' : 'watching');

      const atomSignal = forceManual ? { changed: false } : await this.checkAtomSignal();
      const shouldCheckDom =
        forceManual ||
        atomSignal.changed ||
        (now - this.lastDomPollAt >= DOM_POLL_INTERVAL_MS);

      if (!shouldCheckDom) {
        return;
      }

      this.lastDomPollAt = now;
      if (now - this.lastFullNavAt > RELOAD_FALLBACK_MS) {
        await this.page.goto(GMAIL_SEARCH_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
        this.lastFullNavAt = now;
        await this.page.waitForSelector('div[role="main"] tr.zA', { timeout: 8000 }).catch(() => {});
      } else {
        await refreshGmailSearchView(this.page);
      }

      const rawRows = await scrapeGmailRows(this.page);
      const { parseGmailTimestamp } = require('./parser');
      const domCandidates = rawRows.map((rawRow) => {
        const candidate = {
          ...rawRow,
          senderEmail: rawRow.emails.find((e) => isAllowedSender(e, rawRow.senderName)) || rawRow.emails[0] || ''
        };
        if (this.lastAtomIssuedMs > 0 && this.lastAtomIssuedIso) {
          const domTs = parseGmailTimestamp(candidate.timestampTitle || candidate.timestampAria || candidate.timestampText);
          if (domTs !== null && Math.floor(domTs / 60000) === Math.floor(this.lastAtomIssuedMs / 60000)) {
            candidate.timestampTitle = this.lastAtomIssuedIso;
          }
        }
        return candidate;
      });

      const matched = pickBestOtpCandidate(domCandidates, {
        seenKeys: this.seenSet,
        maxAgeMs: DEFAULT_MAX_AGE_MS,
        nowMs: Date.now(),
        forceManual
      });

      if (matched) {
        const { candidate, verdict } = matched;
        this.seenSet.add(verdict.dedupKey);
        saveState(this.statePath, this.seenSet);
        this.logger.write('INFO', 'OTP detected', {
          source: 'dom',
          ageSeconds: verdict.ageSeconds,
          manual: forceManual,
          subject: candidate.subject
        });
        emit({
          event: 'otp',
          code: verdict.otp,
          sender: ALLOWED_SENDER,
          subject: candidate.subject || 'VPN OTP',
          ageSeconds: verdict.ageSeconds,
          manual: forceManual
        });
      } else if (forceManual) {
        emit({
          event: 'info',
          message: `No OTP from ${ALLOWED_SENDER} received in the last 1 minute.`
        });
      }
    } catch (err) {
      this.logger.write('ERROR', 'Poll error', { error: err.message });
      if (forceManual) {
        emit({ event: 'error', message: `Check failed: ${err.message}` });
      }
    } finally {
      this.isPolling = false;
      if (this.pendingManualCheck && !this.inLoginMode && !this.shuttingDown) {
        this.pendingManualCheck = false;
        setImmediate(() => this.pollOnce(true));
      }
    }
  }

  async shutdown(exitCode = 0) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    await this.closeContext();
    process.exit(exitCode);
  }
}

const watcher = new OtpWatcher();
watcher.start().catch((err) => {
  emit({ event: 'error', message: err.message });
  process.exit(1);
});
