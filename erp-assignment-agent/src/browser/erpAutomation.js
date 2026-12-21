/**
 * Playwright Browser Automation for Aurora University ERP (sidus.net)
 * Handles persistent browser session storage, automatic interactive login fallback,
 * multi-tab table scraping (Theory / Lab / Project), stale-deadline cleanup,
 * number-mismatch safety guard, and filechooser upload automation.
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');
const { config } = require('../config/env');
const db = require('../db/database');

const DEFAULT_SCRAPE_TIMEOUT_MS = 120000;
let browserLockTail = Promise.resolve();

function formatRssMb() {
  return (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
}

/**
 * Serializes real Playwright browser launches so only one Chromium instance runs at a time
 * on memory-constrained Render containers.
 */
function withSingleBrowser(fn) {
  const run = browserLockTail.then(() => fn(), () => fn());
  browserLockTail = run.catch(() => {});
  return run;
}

/**
 * Returns the exact configured portal URL without altering subdomain cookies
 */
function getPortalUrl(rawUrl) {
  return (rawUrl || config.erp.portalUrl || 'https://www.sidus.net/modules/assessments/assessments').trim();
}

/**
 * Creates or reuses a persistent Playwright browser context
 */
async function launchBrowser(customHeadless = null) {
  const sessionDir = config.paths.browserSession;
  if (!fs.existsSync(sessionDir)) {
    fs.mkdirSync(sessionDir, { recursive: true });
  }

  const isHeadless = customHeadless !== null ? customHeadless : config.agent.headless;

  let storageStateOption = undefined;
  let decodedState = null;

  // 1. Support SIDUS_AUTH_B64 (Base64-encoded storageState JSON)
  const authB64 = (process.env.SIDUS_AUTH_B64 || config.erp.authB64 || '').trim();
  if (authB64) {
    try {
      const rawJson = Buffer.from(authB64, 'base64').toString('utf8');
      decodedState = JSON.parse(rawJson);
      const stateFilePath = path.join(sessionDir, 'sidus_storage_state.json');
      fs.writeFileSync(stateFilePath, rawJson, 'utf8');
      storageStateOption = stateFilePath;
      console.log('[Browser] Successfully decoded and applied SIDUS_AUTH_B64 storageState.');
    } catch (err) {
      console.warn('[Browser] Warning: Failed to parse SIDUS_AUTH_B64 as JSON:', err.message);
    }
  } else {
    const existingState = path.join(sessionDir, 'sidus_storage_state.json');
    if (fs.existsSync(existingState)) {
      storageStateOption = existingState;
    }
  }

  const launchOptions = {
    headless: isHeadless,
    viewport: { width: 1280, height: 800 },
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-software-rasterizer',
    ],
  };

  if (storageStateOption) {
    launchOptions.storageState = storageStateOption;
  }

  const context = await chromium.launchPersistentContext(sessionDir, launchOptions);

  if (decodedState && Array.isArray(decodedState.cookies) && decodedState.cookies.length > 0) {
    try {
      await context.addCookies(decodedState.cookies);
      console.log(`[Browser] Injected ${decodedState.cookies.length} session cookies into context.`);
    } catch (err) {
      console.warn('[Browser] Warning injecting cookies:', err.message);
    }
  }

  return context;
}

/**
 * Helper: Strictly waits until Sidus renders "View assessments" or assessment table rows.
 * If redirected to /login, attempts automated headless login with credentials if provided.
 */
async function ensureSidusLoadedAndAuthenticated(page, targetUrl) {
  const hasAssessmentsRendered = async () => {
    const viewCount = await page.getByText(/View assessments/i).count().catch(() => 0);
    const rowCount = await page.locator('table tbody tr').count().catch(() => 0);
    return viewCount > 0 || rowCount > 0;
  };

  // Quick check: If already authenticated and rendered, return immediately
  for (let i = 0; i < 6; i++) {
    if (await hasAssessmentsRendered()) {
      await page.waitForTimeout(1000);
      return;
    }
    await page.waitForTimeout(1000);
  }

  const currentUrl = page.url();
  console.log(`\n[Browser Scraper] Current Page URL: ${currentUrl}`);

  const isLoginPage =
    currentUrl.toLowerCase().includes('login') ||
    currentUrl.toLowerCase().includes('auth') ||
    (await page.locator('input[type="password"]').count().catch(() => 0)) > 0;

  const sidusEmail = (process.env.SIDUS_EMAIL || config.erp.username || '').trim();
  const sidusPass = (process.env.SIDUS_PASSWORD || config.erp.password || '').trim();

  if (isLoginPage) {
    console.log('='.repeat(68));
    console.log('[Browser] SIDUS LOGIN PAGE DETECTED');
    if (sidusEmail && sidusPass && sidusEmail !== 'student_2026' && sidusPass !== 'student_pass_secure') {
      console.log(`[Browser] Performing automated login for "${sidusEmail}"...`);
      try {
        const emailSelectors = [
          'input[type="email"]',
          'input[name*="email" i]',
          'input[name*="user" i]',
          'input[id*="email" i]',
          'input[id*="user" i]',
          'input[placeholder*="email" i]',
          'input[type="text"]',
        ];
        let userField = null;
        for (const sel of emailSelectors) {
          const loc = page.locator(sel).first();
          if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
            userField = loc;
            break;
          }
        }
        if (!userField) {
          const fallbackUser = page.locator('input[type="email"], input[type="text"]').first();
          if ((await fallbackUser.count().catch(() => 0)) > 0) userField = fallbackUser;
        }

        const passSelectors = [
          'input[type="password"]',
          'input[name*="pass" i]',
          'input[id*="pass" i]',
        ];
        let passField = null;
        for (const sel of passSelectors) {
          const loc = page.locator(sel).first();
          if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
            passField = loc;
            break;
          }
        }
        if (!passField) {
          const fallbackPass = page.locator('input[type="password"]').first();
          if ((await fallbackPass.count().catch(() => 0)) > 0) passField = fallbackPass;
        }

        if (userField && passField) {
          await userField.fill(sidusEmail);
          await page.waitForTimeout(300);
          await passField.fill(sidusPass);
          await page.waitForTimeout(300);
          console.log('[Browser] Credentials entered into login form.');

          const submitSelectors = [
            'button[type="submit"]',
            'input[type="submit"]',
            'button:has-text("Log In")',
            'button:has-text("Login")',
            'button:has-text("Sign In")',
            'button:has-text("Submit")',
            'form button',
          ];
          let submitBtn = null;
          for (const sel of submitSelectors) {
            const btn = page.locator(sel).first();
            if ((await btn.count().catch(() => 0)) > 0 && (await btn.isVisible().catch(() => false))) {
              submitBtn = btn;
              break;
            }
          }

          if (submitBtn) {
            console.log('[Browser] Submitting login form via button click...');
            await Promise.all([
              page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
              submitBtn.click().catch(() => {}),
            ]);
          } else {
            console.log('[Browser] Submitting login form via Enter key...');
            await Promise.all([
              page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
              passField.press('Enter').catch(() => {}),
            ]);
          }

          await page.waitForTimeout(3000);
          console.log(`[Browser] Post-login URL: ${page.url()}`);

          const postUrl = page.url().toLowerCase();
          if (postUrl.includes('sidus.net') && !postUrl.includes('login') && !postUrl.includes('auth')) {
            console.log('[Browser] Automated login succeeded!');
            try {
              const sessionDir = config.paths.browserSession;
              const stateFile = path.join(sessionDir, 'sidus_storage_state.json');
              await page.context().storageState({ path: stateFile }).catch(() => {});
              console.log('[Browser] Persisted updated session state to sidus_storage_state.json');
            } catch (_) {}

            if (!postUrl.includes('/assessments')) {
              console.log(`[Browser] Redirecting to target assessments page: ${targetUrl}`);
              await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            }
          } else {
            const errorText = await page.locator('.alert-danger, .error-message, [role="alert"]').innerText().catch(() => '');
            if (errorText) {
              console.error(`[Browser] Login warning/error message on page: ${errorText.trim()}`);
            }
          }
        } else {
          console.warn('[Browser] Could not locate username or password input fields on login page.');
        }
      } catch (loginErr) {
        console.error('[Browser] Automated login attempt encountered error:', loginErr.message);
      }
    } else {
      console.log('[Browser] WAITING FOR SIDUS ASSESSMENTS CARDS TO APPEAR...');
      console.log(' -> If running interactively, please sign in now in the browser window.');
      console.log(' -> Once "View assessments" cards appear, scraping will start!');
    }
    console.log('='.repeat(68) + '\n');
  }

  const isHeadless = config.agent.headless;
  const maxWaitLoops = isHeadless ? 25 : 90; // 50s in headless, 180s in interactive
  for (let loop = 0; loop < maxWaitLoops; loop++) {
    if (await hasAssessmentsRendered()) {
      console.log('[Browser] Assessments cards detected on page!');
      await page.waitForTimeout(1500);

      try {
        const stateFile = path.join(config.paths.browserSession, 'sidus_storage_state.json');
        await page.context().storageState({ path: stateFile }).catch(() => {});
      } catch (_) {}

      return;
    }

    const curUrl = page.url().toLowerCase();
    if (
      curUrl.includes('sidus.net') &&
      !curUrl.includes('login') &&
      !curUrl.includes('auth') &&
      !curUrl.includes('/assessments')
    ) {
      console.log('[Browser] Logged in! Redirecting to Assessments module...');
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    }

    await page.waitForTimeout(2000);
  }

  console.warn(`[Browser] Finished waiting (${maxWaitLoops * 2}s). Current URL: ${page.url()}`);
}

/**
 * Helper: Walks up the DOM from a "View assessments" element to find its full Subject Card text
 */
async function getSubjectCardText(buttonLocator) {
  return await buttonLocator
    .evaluate((el) => {
      let curr = el;
      for (let depth = 0; depth < 8; depth++) {
        if (!curr.parentElement) break;
        curr = curr.parentElement;
        const txt = (curr.innerText || '').trim();
        if (txt.includes('Ongoing') && (txt.includes('Total') || txt.includes('Published'))) {
          return txt;
        }
      }
      return (curr.innerText || '').trim();
    })
    .catch(() => '');
}

/**
 * Interactive login session
 */
async function loginInteractive({ portalUrl = null } = {}) {
  const url = getPortalUrl(portalUrl);

  console.log('\n[Browser] Launching interactive login window...');
  console.log(`[Browser] Session directory: ${config.paths.browserSession}`);
  console.log(`[Browser] Navigating to: ${url}`);

  return withSingleBrowser(async () => {
    const context = await launchBrowser(false);
    const page = context.pages()[0] || (await context.newPage());

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await ensureSidusLoadedAndAuthenticated(page, url);

      console.log('[Browser] Interactive session verified and saved successfully!');
      try {
        const stateFile = path.join(config.paths.browserSession, 'sidus_storage_state.json');
        await context.storageState({ path: stateFile });
        const b64 = Buffer.from(fs.readFileSync(stateFile, 'utf8')).toString('base64');
        console.log('\n[Session Export] Generated SIDUS_AUTH_B64 (copy this to Render if needed):');
        console.log(b64);
      } catch (_) {}
      await db.recordAuditLog('INTERACTIVE_LOGIN', { portalUrl: url, status: 'SUCCESS' });
    } finally {
      if (page && typeof page.close === 'function') await page.close().catch(() => {});
      await context.close().catch(() => {});
    }
  });
}

/**
 * Checks if a valid authenticated session exists
 */
async function checkSession({ portalUrl = null } = {}) {
  const url = getPortalUrl(portalUrl);
  return withSingleBrowser(async () => {
    const context = await launchBrowser(true);
    const page = context.pages()[0] || (await context.newPage());

    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForTimeout(4000);
      const viewCount = await page.getByText(/View assessments/i).count().catch(() => 0);
      return viewCount > 0;
    } catch (error) {
      return false;
    } finally {
      if (page && typeof page.close === 'function') await page.close().catch(() => {});
      await context.close().catch(() => {});
    }
  });
}

const MONTHS_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

/**
 * Parses a calendar date string like "3 Dec 2026" or "30 Nov 2026" into YYYY-MM-DD
 */
function parseCalendarDateString(dateStr) {
  if (!dateStr) return null;
  const m = String(dateStr).trim().match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/);
  if (!m) return null;

  const day = parseInt(m[1], 10);
  const monthNum = MONTHS_MAP[m[2].toLowerCase()];
  const year = parseInt(m[3], 10);

  if (!monthNum || day < 1 || day > 31) return null;

  const mm = String(monthNum).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/**
 * Formats an epoch timestamp (ms) strictly in IST (UTC+05:30), independent of server OS timezone.
 */
function formatIstIsoFromMs(ms) {
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const d = new Date(ms + istOffsetMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${min}:${sec}+05:30`;
}

/**
 * Normalizes any calendar date, ISO date, or datetime value into YYYY-MM-DDTHH:mm:ss+05:30.
 * Date-only due dates (without explicit clock time) lock strictly to 23:59:59+05:30.
 */
function normalizeDateValue(rawVal, { isEndDate = false } = {}) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;

  if (typeof rawVal === 'number' && Number.isFinite(rawVal)) {
    return formatIstIsoFromMs(rawVal);
  }
  if (rawVal instanceof Date) {
    const ms = rawVal.getTime();
    return Number.isNaN(ms) ? null : formatIstIsoFromMs(ms);
  }

  const str = String(rawVal).trim();
  if (!str) return null;

  // 1. ISO date-only YYYY-MM-DD (no explicit clock time -> lock due_date to 23:59:59+05:30)
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return isEndDate ? `${str}T23:59:59+05:30` : `${str}T00:00:00+05:30`;
  }

  // 2. ISO datetime with explicit Z or ±HH:MM timezone offset
  const tzIsoMatch = str.match(
    /^(\d{4}-\d{2}-\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i
  );
  if (tzIsoMatch) {
    const ms = Date.parse(str);
    return Number.isNaN(ms) ? null : formatIstIsoFromMs(ms);
  }

  // 3. Naive YYYY-MM-DD HH:MM(:SS) without timezone offset -> interpret as IST (+05:30)
  const naiveIsoMatch = str.match(/^(\d{4}-\d{2}-\d{2})[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (naiveIsoMatch) {
    const hh = String(parseInt(naiveIsoMatch[2], 10)).padStart(2, '0');
    const min = String(parseInt(naiveIsoMatch[3], 10)).padStart(2, '0');
    const sec = naiveIsoMatch[4] ? String(parseInt(naiveIsoMatch[4], 10)).padStart(2, '0') : '00';
    return `${naiveIsoMatch[1]}T${hh}:${min}:${sec}+05:30`;
  }

  // 4. Calendar date with optional clock time: e.g. "9 Dec 2026" or "5 Dec 2026, 05:00 pm"
  const calMatch = str.match(
    /(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})(?:\s*,?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?/i
  );
  if (calMatch) {
    const ymd = parseCalendarDateString(calMatch[1]);
    if (ymd) {
      if (calMatch[2] !== undefined && calMatch[3] !== undefined) {
        let hh = parseInt(calMatch[2], 10);
        const min = parseInt(calMatch[3], 10);
        const sec = calMatch[4] ? parseInt(calMatch[4], 10) : 0;
        const ampm = (calMatch[5] || '').toUpperCase();
        if (ampm === 'PM' && hh < 12) hh += 12;
        if (ampm === 'AM' && hh === 12) hh = 0;
        return `${ymd}T${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}+05:30`;
      }
      return isEndDate ? `${ymd}T23:59:59+05:30` : `${ymd}T00:00:00+05:30`;
    }
  }

  // 5. Generic Date.parse fallback for RFC strings
  const ms = Date.parse(str);
  return Number.isNaN(ms) ? null : formatIstIsoFromMs(ms);
}

function normalizeMatchKey(str) {
  return String(str || '')
    .replace(/\([^)]*\)\s*$/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/**
 * Extracts assessment start_date/opens_at and end_date/due_date pairs from intercepted Sidus API JSON payloads.
 */
function extractAssessmentDatesFromApiPayload(payload, apiMap = new Map()) {
  if (!payload || typeof payload !== 'object') return 0;

  let added = 0;
  const visited = new WeakSet();

  const pickFirstValue = (obj, keys) => {
    for (const k of keys) {
      if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') {
        return obj[k];
      }
    }
    return null;
  };

  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 8) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }

    const rawTitle = pickFirstValue(node, [
      'title',
      'name',
      'assessment_name',
      'assessmentTitle',
      'assessment_title',
    ]);
    const rawExplicitOpens = pickFirstValue(node, [
      'opens_at',
      'opensAt',
      'open_at',
      'openAt',
      'available_from',
      'availableFrom',
      'open_date',
      'openDate',
    ]);
    const rawStart = pickFirstValue(node, [
      'start_date',
      'startDate',
      'start_at',
      'startAt',
    ]);
    const rawDue = pickFirstValue(node, [
      'due_date',
      'dueDate',
      'due_at',
      'dueAt',
      'deadline',
      'submission_deadline',
      'submissionDeadline',
      'end_date',
      'endDate',
      'close_at',
      'closeAt',
    ]);

    if (rawTitle && (rawDue || rawExplicitOpens || rawStart)) {
      const opensAt = normalizeDateValue(rawExplicitOpens || rawStart, { isEndDate: false });
      const startDate = normalizeDateValue(rawStart || rawExplicitOpens, { isEndDate: false });
      const dueDate = normalizeDateValue(rawDue, { isEndDate: true });

      if (dueDate || opensAt) {
        const rawSubj = pickFirstValue(node, [
          'subject_code',
          'subjectCode',
          'course_code',
          'courseCode',
          'subject',
          'course',
        ]);
        const subjectCode =
          typeof rawSubj === 'object' && rawSubj
            ? rawSubj.code || rawSubj.subject_code || rawSubj.name || ''
            : String(rawSubj || '');
        const rawId = pickFirstValue(node, ['id', 'assessment_id', 'assessmentId', '_id', 'uuid']);

        const record = {
          id: rawId ? String(rawId) : null,
          title: String(rawTitle),
          subjectCode,
          opensAt,
          startDate,
          dueDate,
        };

        if (record.id) {
          apiMap.set(`id:${record.id.toLowerCase()}`, record);
        }
        const normTitle = normalizeMatchKey(record.title);
        const normSubj = normalizeMatchKey(record.subjectCode);
        if (normTitle) {
          if (normSubj) {
            apiMap.set(`subj_title:${normSubj}::${normTitle}`, record);
          }
          apiMap.set(`title:${normTitle}`, record);
        }
        added++;
      }
    }

    for (const val of Object.values(node)) {
      if (val && typeof val === 'object') {
        walk(val, depth + 1);
      }
    }
  };

  walk(payload, 0);
  return added;
}

/**
 * Looks up intercepted API date metadata for a scraped table row.
 */
function lookupApiDatesForRow(apiMap, { title = '', subjectCode = '', subjectName = '', href = '' } = {}) {
  if (!apiMap || typeof apiMap.get !== 'function' || apiMap.size === 0) return null;

  if (href) {
    const idParamMatch = String(href).match(/[?&]id=([^&]+)/i) || String(href).match(/\/([a-z0-9_-]{4,})\/?$/i);
    if (idParamMatch) {
      const byId = apiMap.get(`id:${idParamMatch[1].toLowerCase()}`);
      if (byId) return byId;
    }
  }

  const normTitle = normalizeMatchKey(title);
  if (!normTitle) return null;

  const subjCandidates = [subjectCode, subjectName].map(normalizeMatchKey).filter(Boolean);
  for (const normSubj of subjCandidates) {
    const bySubjTitle = apiMap.get(`subj_title:${normSubj}::${normTitle}`);
    if (bySubjTitle) return bySubjTitle;
  }

  return apiMap.get(`title:${normTitle}`) || null;
}

/**
 * Parses a single table cell for a Sidus calendar date + optional clock time.
 */
function extractCellDateCandidate(cleanedCell, colIdx) {
  if (!cleanedCell) return null;
  const dateRegex = /\b\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}\b/g;
  const matches = cleanedCell.match(dateRegex);
  if (!matches || matches.length === 0) return [];

  const candidates = [];
  for (const dateStr of matches) {
    const ymd = parseCalendarDateString(dateStr);
    if (!ymd) continue;

    const escapedDate = dateStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const timeRegex = new RegExp(
      `${escapedDate}(?:\\s*,?\\s*(\\d{1,2}):(\\d{2})(?::(\\d{2}))?\\s*(AM|PM)?)`,
      'i'
    );
    const timeMatch = cleanedCell.match(timeRegex);

    let isoEnd = `${ymd}T23:59:59+05:30`;
    let isoStart = `${ymd}T00:00:00+05:30`;
    if (timeMatch && timeMatch[1] !== undefined && timeMatch[2] !== undefined) {
      let hh = parseInt(timeMatch[1], 10);
      const min = parseInt(timeMatch[2], 10);
      const sec = timeMatch[3] ? parseInt(timeMatch[3], 10) : 0;
      const ampm = (timeMatch[4] || '').toUpperCase();
      if (ampm === 'PM' && hh < 12) hh += 12;
      if (ampm === 'AM' && hh === 12) hh = 0;
      const explicitIso = `${ymd}T${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}+05:30`;
      isoEnd = explicitIso;
      isoStart = explicitIso;
    }

    const msEnd = new Date(isoEnd).getTime();
    if (!Number.isNaN(msEnd)) {
      candidates.push({
        colIdx,
        dateStr,
        ymd,
        cellStr: cleanedCell,
        isoEnd,
        isoStart,
        msEnd,
      });
    }
  }
  return candidates;
}

/**
 * Extracts Start/Opens and Due/End dates from explicit Sidus <td> columns (td[2]=Start, td[3]=Due)
 * or intercepted API JSON payload, strips "Opens ..." action text, locks date-only due dates
 * strictly to 23:59:59+05:30 (11:59:59 PM IST), and enforces dueDateMs > opensDateMs.
 */
function parseSidusRowDates(cellTexts = [], rowTitle = '', apiDates = null) {
  const opensRegex = /Opens\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})(?:\s*,?\s*(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?))?/i;
  const opensStripRegex = /Opens\s+\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4}[^|\n\r]*/gi;

  // 1. Capture explicit "Opens <date>[, <time>]" primarily from action/status columns (td[5]/td[6]), fallback all cells
  let explicitDomOpens = null;
  const opensSearchOrder = cellTexts.length >= 6
    ? [...cellTexts.slice(5), ...cellTexts.slice(0, 5)]
    : cellTexts;

  for (const rawCell of opensSearchOrder) {
    const om = String(rawCell || '').trim().match(opensRegex);
    if (om) {
      const normalized = normalizeDateValue(`${om[1]}${om[2] ? `, ${om[2]}` : ''}`, { isEndDate: false });
      if (normalized) {
        explicitDomOpens = normalized;
        break;
      }
    }
  }

  // 2. Clean every cell by explicitly stripping "Opens ..." substrings
  const cleanedCells = cellTexts.map((rawCell) =>
    String(rawCell || '').trim().replace(opensStripRegex, '').trim()
  );

  // 3. Map explicit column indices (td[2]=Opens/Start Date, td[3]=Due/End Date) on full Sidus rows
  const isFullSidusRow = cellTexts.length >= 6;
  const dateColIndices = isFullSidusRow
    ? cleanedCells.map((_, idx) => idx).filter((idx) => idx >= 2)
    : cleanedCells.map((_, idx) => idx);

  const columnCandidates = [];
  const candidatesByCol = new Map();

  for (const colIdx of dateColIndices) {
    const cands = extractCellDateCandidate(cleanedCells[colIdx], colIdx);
    if (cands && cands.length > 0) {
      candidatesByCol.set(colIdx, cands);
      columnCandidates.push(...cands);
    }
  }

  if (columnCandidates.length < 2 && !apiDates?.dueDate) {
    console.warn(
      `[Browser Scraper] Warning: Row "${rowTitle || 'Untitled'}" has fewer than two dates (found ${columnCandidates.length}).`
    );
  }

  let startMatch = null;
  let endMatch = null;
  if (isFullSidusRow) {
    startMatch = (candidatesByCol.get(2) && candidatesByCol.get(2)[0]) || columnCandidates[0] || null;
    endMatch =
      (candidatesByCol.get(3) && candidatesByCol.get(3)[0]) ||
      (columnCandidates.length >= 2 ? columnCandidates[1] : columnCandidates[0]) ||
      null;
  } else {
    startMatch = columnCandidates[0] || null;
    endMatch = (columnCandidates.length >= 2 ? columnCandidates[1] : columnCandidates[0]) || null;
  }

  // 4. Resolve opensAt and base isoDueDate (preferring API JSON payload when available)
  const resolvedOpensAt =
    (apiDates && apiDates.opensAt) ||
    explicitDomOpens ||
    (apiDates && apiDates.startDate) ||
    null;

  let source = 'DOM_TABLE';
  let isoDueDate = null;
  let dueDateOnly = '';
  let endDateStr = endMatch ? endMatch.dateStr : '';

  if (apiDates && apiDates.dueDate) {
    const normalizedApiDue = normalizeDateValue(apiDates.dueDate, { isEndDate: true });
    if (normalizedApiDue) {
      isoDueDate = normalizedApiDue;
      dueDateOnly = normalizedApiDue.split('T')[0];
      source = 'API_JSON';
    }
  }

  if (!isoDueDate && endMatch) {
    isoDueDate = endMatch.isoEnd;
    dueDateOnly = endMatch.ymd;
  }

  // 5. Hard Date Sanity Invariant: enforce dueDateMs > opensDateMs
  const opensRefIso = resolvedOpensAt || (startMatch ? startMatch.isoStart : null);
  if (opensRefIso && isoDueDate && columnCandidates.length > 0) {
    const opensMs = new Date(opensRefIso).getTime();
    const dueMs = new Date(isoDueDate).getTime();
    if (!Number.isNaN(opensMs) && !Number.isNaN(dueMs) && dueMs <= opensMs) {
      const sortedLatest = [...columnCandidates].sort((a, b) => b.msEnd - a.msEnd);
      const bestCandidate = sortedLatest.find((c) => c.msEnd > opensMs) || sortedLatest[0];
      if (bestCandidate && bestCandidate.msEnd > dueMs) {
        console.warn(
          `[Browser Scraper] Date sanity guard triggered for "${rowTitle || 'Untitled'}": parsed due_date (${isoDueDate}) <= opens_at (${opensRefIso}); overriding with latest valid column date (${bestCandidate.isoEnd}).`
        );
        isoDueDate = bestCandidate.isoEnd;
        dueDateOnly = bestCandidate.ymd;
        endDateStr = bestCandidate.dateStr;
      }
    }
  }

  if (isoDueDate) {
    return {
      startDateStr: startMatch ? startMatch.dateStr : '',
      endDateStr: endDateStr || dueDateOnly,
      dueDateOnly: dueDateOnly || isoDueDate.split('T')[0],
      isoDueDate,
      opensAt: resolvedOpensAt,
      dateCount: columnCandidates.length,
      source,
    };
  }

  return {
    startDateStr: startMatch ? startMatch.dateStr : '',
    endDateStr: '',
    dueDateOnly: '',
    isoDueDate: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
    opensAt: resolvedOpensAt,
    dateCount: columnCandidates.length,
    source,
  };
}

/**
 * Helper: Extracts Ongoing rows from the active Sidus assessment table
 */
async function extractTableRowsOnCurrentTab(page, tabName, url, subjectIdx, apiMap = null) {
  const rows = page.locator('table tbody tr');
  const rowCount = await rows.count();
  const extracted = [];
  const origin = new URL(url).origin;

  for (let r = 0; r < rowCount; r++) {
    try {
      const row = rows.nth(r);
      const cells = row.locator('td');
      const cellCount = await cells.count();
      if (cellCount < 6) continue;

      const allCellTexts = [];
      for (let c = 0; c < cellCount; c++) {
        allCellTexts.push((await cells.nth(c).innerText().catch(() => '')).trim());
      }

      const assessmentCellText = allCellTexts[0] || '';
      const subjectCellText = allCellTexts[1] || '';
      const startText = allCellTexts[2] || '';
      const pointsText = allCellTexts[4] || '';
      const statusText = allCellTexts[5] || '';

      if (!/Ongoing/i.test(statusText)) {
        continue;
      }

      const assessmentLines = assessmentCellText.split('\n').map((s) => s.trim()).filter(Boolean);
      const title = assessmentLines[0] || 'Untitled Assessment';
      const assessmentType = assessmentLines[1] || 'ASSESSMENT';

      const subjectLines = subjectCellText.split('\n').map((s) => s.trim()).filter(Boolean);
      const subjectName = subjectLines[0] || 'Unknown Subject';
      const subjectCode = subjectLines[1] || '';

      const actionCell = cells.nth(Math.min(6, cellCount - 1));
      const linkEl = actionCell.locator('a').first();
      const href = (await linkEl.count()) > 0 ? await linkEl.getAttribute('href') : null;

      const apiDates = lookupApiDatesForRow(apiMap, {
        title,
        subjectCode,
        subjectName,
        href,
      });
      const parsedDates = parseSidusRowDates(allCellTexts, title, apiDates);
      const isoDueDate = parsedDates.isoDueDate;
      const resolvedStart = parsedDates.startDateStr || startText;
      const resolvedEnd = parsedDates.endDateStr || (allCellTexts[3] || '');

      const cleanSlug = `${subjectCode}_${tabName}_${title}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '');

      extracted.push({
        assignmentId: cleanSlug,
        subject: subjectCode ? `${subjectCode} - ${subjectName}` : subjectName,
        title: `${title} (${assessmentType})`,
        description: `SubjectIndex: ${subjectIdx} | SubjectName: ${subjectName} | SubjectCode: ${subjectCode} | Tab: ${tabName} | Type: ${assessmentType} | Start: ${resolvedStart} | Due: ${resolvedEnd}${parsedDates.opensAt ? ` | Opens: ${parsedDates.opensAt}` : ''} | Max Points: ${pointsText}`,
        dueDate: isoDueDate,
        dueDateOnly: parsedDates.dueDateOnly || isoDueDate.split('T')[0],
        opensAt: parsedDates.opensAt || null,
        status: 'PENDING',
        portalUrl: href
          ? `${origin}${href.startsWith('/') ? '' : '/'}${href}`
          : `${url}#subjectIdx=${subjectIdx}&subject=${encodeURIComponent(subjectName)}&tab=${encodeURIComponent(tabName)}&title=${encodeURIComponent(title)}`,
      });
    } catch (err) {
      // Skip malformed row
    }
  }

  return extracted;
}

/**
 * Helper: Reliably navigates back from a subject assessment table to the cards list.
 * Avoids accidentally clicking "Back to Dashboard", and waits for subject cards to load.
 */
async function navigateBackToSubjectCards(page, url) {
  try {
    // 1. Try finding the inner back button inside the main container (NOT the sidebar Back to Dashboard)
    const chevronBtns = page.locator('main button:has(svg.lucide-chevron-left), [role="main"] button:has(svg.lucide-chevron-left), button:has(svg.lucide-chevron-left)');
    const count = await chevronBtns.count();
    let clicked = false;

    for (let c = 0; c < count; c++) {
      const btn = chevronBtns.nth(c);
      const txt = (await btn.innerText().catch(() => '')).trim();
      // Skip the sidebar "Back to Dashboard" button
      if (!/Dashboard/i.test(txt)) {
        await btn.click().catch(() => {});
        clicked = true;
        break;
      }
    }

    // 2. Poll up to 10 seconds for subject cards to reload
    for (let w = 0; w < 10; w++) {
      const cardCount = await page.getByText(/View assessments/i).count().catch(() => 0);
      if (cardCount > 0) {
        await page.waitForTimeout(800);
        return cardCount;
      }
      await page.waitForTimeout(1000);
    }

    // 3. Fallback: If cards haven't reappeared, navigate to portal URL
    console.log('[Browser Scraper] Navigating to assessments URL to restore subject cards...');
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await ensureSidusLoadedAndAuthenticated(page, url);

    for (let w = 0; w < 10; w++) {
      const cardCount = await page.getByText(/View assessments/i).count().catch(() => 0);
      if (cardCount > 0) {
        await page.waitForTimeout(800);
        return cardCount;
      }
      await page.waitForTimeout(1000);
    }
  } catch (err) {
    console.warn('[Browser Scraper] Notice during back navigation:', err.message);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  }

  return await page.getByText(/View assessments/i).count().catch(() => 0);
}

/**
 * Scrapes all Ongoing deadlines across all subjects and tabs (Theory, Lab, Project) on sidus.net
 * Also marks stale DB deadlines that are no longer Ongoing on the portal as CLOSED_ON_PORTAL.
 */
async function scrapeAssignments(customPageOrOptions = null, customUrlOrOptions = null) {
  const isCustomPage = Boolean(customPageOrOptions && typeof customPageOrOptions.goto === 'function');
  const optionsObj =
    typeof customUrlOrOptions === 'object' && customUrlOrOptions !== null
      ? customUrlOrOptions
      : !isCustomPage && customPageOrOptions && typeof customPageOrOptions === 'object'
      ? customPageOrOptions
      : {};
  const resolvedCustomUrl =
    (typeof customUrlOrOptions === 'string' ? customUrlOrOptions : optionsObj.portalUrl || optionsObj.url) || null;
  const scrapeTimeoutMs = Number(optionsObj.timeoutMs) > 0 ? Number(optionsObj.timeoutMs) : DEFAULT_SCRAPE_TIMEOUT_MS;

  const runScrape = async () => {
    let page = null;
    let context = null;

    if (isCustomPage) {
      page = customPageOrOptions;
    } else {
      context = await launchBrowser(config.agent.headless);
      page = context.pages()[0] || (await context.newPage());
    }

    const url = getPortalUrl(resolvedCustomUrl);
    const scrapedDeadlines = [];
    const interceptedApiMap = new Map();
    const pendingApiReads = new Set();

    const responseHandler = (response) => {
      const readPromise = (async () => {
        try {
          const reqUrl = typeof response?.url === 'function' ? response.url() : '';
          const headers = typeof response?.headers === 'function' ? response.headers() : {};
          const contentType = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
          const status = typeof response?.status === 'function' ? response.status() : 200;
          if (status < 200 || status >= 400) return;

          const looksLikeJson =
            contentType.includes('application/json') ||
            contentType.includes('json') ||
            /\/api\/|assessment|assignment|quiz|journal|course|subject/i.test(reqUrl);
          if (!looksLikeJson || typeof response?.json !== 'function') return;

          const payload = await response.json().catch(() => null);
          if (payload) {
            const captured = extractAssessmentDatesFromApiPayload(payload, interceptedApiMap);
            if (captured > 0) {
              console.log(`[Browser Scraper] Intercepted ${captured} assessment date record(s) from API JSON (${reqUrl}).`);
            }
          }
        } catch (_) {
          // Ignore non-JSON, opaque, or aborted network responses
        }
      })();

      pendingApiReads.add(readPromise);
      readPromise.finally(() => pendingApiReads.delete(readPromise));
    };

    if (page && typeof page.on === 'function') {
      page.on('response', responseHandler);
    }

    let timeoutHandle = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new Error(`Sidus portal scrape timed out after ${Math.round(scrapeTimeoutMs / 1000)}s`));
      }, scrapeTimeoutMs);
    });

    const executeCore = async () => {
      console.log(`[Browser Scraper] Memory RSS (start): ${formatRssMb()} MB`);
      console.log(`[Browser Scraper] Navigating to ERP portal at ${url}...`);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });

      console.log('[Browser Scraper] Waiting for Sidus subject cards to load...');
      await ensureSidusLoadedAndAuthenticated(page, url);

      const screenshotsDir = config.paths.screenshots;
      if (!fs.existsSync(screenshotsDir)) {
        fs.mkdirSync(screenshotsDir, { recursive: true });
      }
      await page.screenshot({ path: path.join(screenshotsDir, 'debug_scrape.png'), fullPage: true });

      // If an inner assessment table is open on page load, navigate back to cards
      if ((await page.locator('table tbody tr').count()) > 0) {
        console.log('[Browser Scraper] Inner table view detected on load. Navigating to subject cards list...');
        await navigateBackToSubjectCards(page, url);
      }

      // Scroll to reveal all subject cards (handling any lazy loading / infinite scroll)
      for (let s = 0; s < 4; s++) {
        await page.evaluate(() => window.scrollBy(0, 500));
        await page.waitForTimeout(300);
      }
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(500);

      const viewButtons = page.getByText(/View assessments/i);
      const totalSubjects = await viewButtons.count();
      console.log(`[Browser Scraper] Found ${totalSubjects} subject card(s) on Sidus.`);

      for (let i = 0; i < totalSubjects; i++) {
        let subjectHeader = `Subject_${i + 1}`;
        let subjectOngoingCount = 0;

        try {
          let currentViewButtons = page.getByText(/View assessments/i);
          let currentCount = await currentViewButtons.count();

          // If cards aren't ready or count is insufficient, reload cards
          if (currentCount <= i) {
            console.log(`[Browser Scraper] Subject cards re-rendering (current: ${currentCount} <= target index: ${i}). Waiting for cards...`);
            currentCount = await navigateBackToSubjectCards(page, url);
            currentViewButtons = page.getByText(/View assessments/i);
          }

          if (currentCount <= i) {
            console.warn(`[Browser Scraper] Card index ${i} exceeds available cards (${currentCount}). Ending loop.`);
            break;
          }

          const buttonEl = currentViewButtons.nth(i);
          await buttonEl.scrollIntoViewIfNeeded().catch(() => {});
          await page.waitForTimeout(200);

          const cardText = await getSubjectCardText(buttonEl);
          const cardLines = cardText.split('\n').map((s) => s.trim()).filter(Boolean);
          subjectHeader = cardLines[0] && !/View assessments/i.test(cardLines[0]) ? cardLines[0] : `Subject_${i + 1}`;

          const ongoingIdx = cardLines.findIndex((l) => /^Ongoing$/i.test(l));
          const ongoingCount = ongoingIdx > 0 ? parseInt(cardLines[ongoingIdx - 1], 10) : 1;

          if (ongoingCount === 0) {
            console.log(`[Browser Scraper] Skipping ${subjectHeader} (0 Ongoing assessments).`);
            console.log(`[Browser Scraper] >>> Subject: "${subjectHeader}" -> Found 0 ongoing assignment(s).`);
            continue;
          }

          console.log(`[Browser Scraper] Inspecting ${subjectHeader} (${ongoingCount} Ongoing)...`);
          await buttonEl.click();

          await page.waitForSelector('table tbody tr', { timeout: 12000 }).catch(() => {});
          await page.waitForTimeout(1000);

          const tabNames = ['Theory', 'Lab', 'Project'];
          for (const tabName of tabNames) {
            const tabButton = page
              .locator('button, div[role="tab"]')
              .filter({ hasText: new RegExp(`^${tabName}`, 'i') })
              .first();

            if ((await tabButton.count()) > 0) {
              const tabText = (await tabButton.innerText().catch(() => '')).trim();
              if (new RegExp(`^${tabName}\\s*\\n?\\s*0$`, 'i').test(tabText)) {
                continue;
              }
              await tabButton.click().catch(() => {});
              await page.waitForTimeout(800);
            }

            // Scroll table container to bottom to trigger any virtualized/infinite-scroll table rows
            await page.evaluate(() => {
              const tableParent = document.querySelector('table')?.parentElement;
              if (tableParent && tableParent.scrollTo) {
                tableParent.scrollTo(0, 10000);
              }
              window.scrollTo(0, document.body.scrollHeight);
            });
            await page.waitForTimeout(600);

            if (pendingApiReads.size > 0) {
              await Promise.allSettled([...pendingApiReads]);
            }
            const items = await extractTableRowsOnCurrentTab(page, tabName, url, i, interceptedApiMap);
            for (const item of items) {
              const upsertRes = await db.upsertDeadline(item);
              item.isNew = upsertRes.isNew;
              item.dueDateChanged = upsertRes.dueDateChanged;
              item.oldDueDate = upsertRes.oldDueDate;
              item.newDueDate = upsertRes.newDueDate;

              if (!scrapedDeadlines.some((d) => d.assignmentId === item.assignmentId)) {
                scrapedDeadlines.push(item);
                subjectOngoingCount++;
                console.log(`   -> Found Ongoing: [${item.subject}] ${item.title} (Due: ${item.dueDateOnly || item.dueDate.split('T')[0]})`);
              }
            }
          }

          // Requirement 3: Add a log line printing each subject name and how many ongoing assignments were found for it
          console.log(`[Browser Scraper] >>> Subject: "${subjectHeader}" -> Found ${subjectOngoingCount} ongoing assignment(s).`);

          // Reliably navigate back to subject cards
          await navigateBackToSubjectCards(page, url);
        } catch (subErr) {
          console.warn(`[Browser Scraper] Warning on subject #${i + 1} (${subjectHeader}):`, subErr.message);
          console.log(`[Browser Scraper] >>> Subject: "${subjectHeader}" -> Found ${subjectOngoingCount} ongoing assignment(s) (with warnings).`);
          await navigateBackToSubjectCards(page, url);
        }
      }

      // Reconcile stale PENDING records that were already submitted/closed on Sidus
      if (totalSubjects > 0) {
        const activeIds = new Set(scrapedDeadlines.map((d) => d.assignmentId));
        const existingPending = await db.getPendingDeadlines();
        for (const oldRecord of existingPending) {
          const oldId = oldRecord.assignment_id || oldRecord.assignmentId;
          if (oldId && !activeIds.has(oldId)) {
            await db.markDeadlineSubmitted(oldId, 'CLOSED_OR_SUBMITTED_ON_PORTAL');
            console.log(`[Browser Scraper] Synced status: "${oldRecord.title}" is no longer Ongoing on Sidus (marked closed).`);
          }
        }
      }

      console.log(`[Browser Scraper] Successfully scraped ${scrapedDeadlines.length} Ongoing assignment(s) from portal.`);
      await db.recordAuditLog('SCRAPE_DEADLINES', { count: scrapedDeadlines.length });
      return scrapedDeadlines;
    };

    const corePromise = executeCore();
    // Prevent late unhandled rejection if timeoutPromise wins and closing context aborts executeCore
    corePromise.catch(() => {});

    try {
      return await Promise.race([corePromise, timeoutPromise]);
    } catch (error) {
      console.error(`[Browser Scraper] Failed to scrape deadlines:`, error.message);
      throw error;
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (page && typeof page.off === 'function') {
        page.off('response', responseHandler);
      } else if (page && typeof page.removeListener === 'function') {
        page.removeListener('response', responseHandler);
      }
      if (context) {
        if (page && typeof page.close === 'function') {
          await page.close().catch(() => {});
        }
        await context.close().catch(() => {});
      }
      console.log(`[Browser Scraper] Memory RSS (end): ${formatRssMb()} MB`);
    }
  };

  return isCustomPage ? runScrape() : withSingleBrowser(runScrape);
}

/**
 * Automates file submission for a Sidus FILE UPLOAD assessment with proof screenshot
 */
async function submitAssignment({
  portalUrl = null,
  assignmentId,
  filePath,
  dryRun = false,
  confidenceScore = 100,
  reasoning = '',
}) {
  const baseUrl = getPortalUrl(portalUrl);
  const filename = path.basename(filePath);

  console.log(`\n[Browser Uploader] Preparing to submit "${filename}" for ${assignmentId}`);
  console.log(`[Browser Uploader] Mode: ${dryRun ? 'DRY-RUN (SIMULATION)' : 'LIVE SUBMISSION'}`);

  if (!fs.existsSync(filePath)) {
    throw new Error(`Submission file not found at path: ${filePath}`);
  }

  const pendingList = await db.getPendingDeadlines();
  const targetRecord = pendingList.find(
    (a) => (a.assignment_id || a.assignmentId) === assignmentId
  );

  const cleanTitle = targetRecord
    ? targetRecord.title.replace(/\s*\(.*?\)\s*$/, '').trim()
    : assignmentId.replace(/^[a-z0-9]+_(theory|lab|project)_/i, '').replace(/_/g, ' ');

  if (targetRecord && !/FILE UPLOAD/i.test(targetRecord.title) && !/FILE UPLOAD/i.test(targetRecord.description || '')) {
    console.warn(
      `[Browser Uploader] Blocked upload: "${targetRecord.title}" is an online portal activity, not a FILE UPLOAD.`
    );
    return {
      success: false,
      skipped: true,
      message: `Skipped: ${targetRecord.title} is not a file upload assessment.`,
    };
  }

  const titleNumbers = cleanTitle.match(/\d+/g);
  const fileNumbers = filename.replace(/\.[^/.]+$/, '').match(/\d+/g);
  if (titleNumbers && titleNumbers.length > 0) {
    const requiredNum = titleNumbers[titleNumbers.length - 1];
    if (!fileNumbers || !fileNumbers.includes(requiredNum)) {
      console.warn(
        `[Browser Uploader] SAFETY BLOCK: "${cleanTitle}" requires #${requiredNum}, but matched file is "${filename}". Refusing to upload wrong lab/assignment number!`
      );
      return {
        success: false,
        skipped: true,
        message: `Blocked mismatched number: ${cleanTitle} requires #${requiredNum}, file is ${filename}.`,
      };
    }
  }

  const screenshotsDir = config.paths.screenshots;
  if (!fs.existsSync(screenshotsDir)) {
    fs.mkdirSync(screenshotsDir, { recursive: true });
  }

  return withSingleBrowser(async () => {
    const context = await launchBrowser();
    const page = context.pages()[0] || (await context.newPage());

    try {
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await ensureSidusLoadedAndAuthenticated(page, baseUrl);

    let subjectName = '';
    if (targetRecord && targetRecord.subject) {
      const parts = targetRecord.subject.split(' - ');
      subjectName = (parts.length > 1 ? parts.slice(1).join(' - ') : parts[0]).trim();
    }

    const idxMatch =
      targetRecord && targetRecord.description
        ? targetRecord.description.match(/SubjectIndex:\s*(\d+)/i)
        : null;
    const savedSubjectIdx = idxMatch ? parseInt(idxMatch[1], 10) : null;

    console.log(`[Browser Uploader] Target Subject Card: "${subjectName}" | Target Row: "${cleanTitle}"`);

    // Ensure all subject cards are scrolled and revealed
    for (let s = 0; s < 4; s++) {
      await page.evaluate(() => window.scrollBy(0, 500));
      await page.waitForTimeout(200);
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(300);

    let clickedSubject = false;
    const viewButtons = page.getByText(/View assessments/i);
    const totalCards = await viewButtons.count();

    for (let i = 0; i < totalCards; i++) {
      const btn = viewButtons.nth(i);
      const fullCardText = await getSubjectCardText(btn);
      if (subjectName && fullCardText.toLowerCase().includes(subjectName.toLowerCase())) {
        console.log(`[Browser Uploader] Matched subject card #${i + 1} ("${subjectName}")`);
        await btn.click();
        clickedSubject = true;
        break;
      }
    }

    if (!clickedSubject && savedSubjectIdx !== null && savedSubjectIdx < totalCards) {
      console.log(`[Browser Uploader] Clicking subject card by index #${savedSubjectIdx + 1}...`);
      await viewButtons.nth(savedSubjectIdx).click();
      clickedSubject = true;
    }

    if (!clickedSubject) {
      throw new Error(`Could not find subject card for "${subjectName}" on Sidus assessments page.`);
    }

    await page.waitForSelector('table tbody tr', { timeout: 10000 }).catch(() => { });
    await page.waitForTimeout(1000);

    const tabToClick =
      targetRecord && targetRecord.description && targetRecord.description.includes('Tab: Lab')
        ? 'Lab'
        : targetRecord && targetRecord.description && targetRecord.description.includes('Tab: Project')
          ? 'Project'
          : /_lab_/i.test(assignmentId)
            ? 'Lab'
            : /_project_/i.test(assignmentId)
              ? 'Project'
              : 'Theory';

    const tabBtn = page
      .locator('button, div[role="tab"]')
      .filter({ hasText: new RegExp(`^${tabToClick}`, 'i') })
      .first();

    if ((await tabBtn.count()) > 0) {
      console.log(`[Browser Uploader] Switching to "${tabToClick}" tab...`);
      await tabBtn.click();
      await page.waitForTimeout(1200);
    }

    const targetRow = page
      .locator('table tbody tr')
      .filter({ hasText: new RegExp(cleanTitle, 'i') })
      .first();

    if ((await targetRow.count()) === 0) {
      throw new Error(`Could not locate assessment row for "${cleanTitle}" inside ${subjectName} (${tabToClick} tab).`);
    }

    // Verify row is still Ongoing (not already Submitted/Closed)
    const rowStatus = (await targetRow.locator('td').nth(5).innerText().catch(() => '')).trim();
    if (rowStatus && !/Ongoing/i.test(rowStatus)) {
      console.log(`[Browser Uploader] Row "${cleanTitle}" status is "${rowStatus}" (already submitted/closed). Marking complete in DB.`);
      await db.markDeadlineSubmitted(assignmentId, filePath);
      return {
        success: false,
        skipped: true,
        message: `Assessment "${cleanTitle}" is already ${rowStatus} on Sidus.`,
      };
    }

    await targetRow.scrollIntoViewIfNeeded();
    const timestamp = Date.now();

    if (dryRun) {
      await targetRow.evaluate((el) => {
        el.style.outline = '4px solid #10b981';
        el.style.backgroundColor = '#ecfdf5';
      });
      await page.waitForTimeout(500);

      const screenshotPath = path.join(screenshotsDir, `dryrun_${assignmentId}_${timestamp}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });

      await db.recordSubmission({
        assignmentId,
        filename,
        filepath: filePath,
        screenshotPath,
        confidenceScore,
        reasoning: `[DRY-RUN] Verified row target for ${cleanTitle} with local file ${filename}. ${reasoning}`,
        status: 'DRY_RUN',
      });

      console.log(`[Browser Uploader] Dry-run completed! Highlighted proof screenshot saved to: ${screenshotPath}`);
      return {
        success: true,
        dryRun: true,
        screenshotPath,
        message: 'Dry-run submission verified target row on Sidus without uploading file.',
      };
    }

    // Handle direct <input type="file"> or native filechooser button
    const hiddenFileInput = targetRow.locator('input[type="file"]').first();
    if ((await hiddenFileInput.count()) > 0) {
      await hiddenFileInput.setInputFiles(filePath);
    } else {
      const actionBtn = targetRow.locator('td').nth(6).locator('button, a, [role="button"]').first();
      const [fileChooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 10000 }),
        actionBtn.click(),
      ]);
      await fileChooser.setFiles(filePath);
    }

    console.log(`[Browser Uploader] Attached file: ${filePath}`);
    await page.waitForTimeout(2500);

    const confirmBtn = page
      .locator('button:has-text("Submit"), button:has-text("Upload"), button:has-text("Confirm")')
      .first();
    if ((await confirmBtn.count()) > 0 && (await confirmBtn.isVisible())) {
      await confirmBtn.click();
      await page.waitForTimeout(2500);
    }

    const screenshotPath = path.join(screenshotsDir, `submission_${assignmentId}_${timestamp}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });

    await db.markDeadlineSubmitted(assignmentId, filePath);
    await db.recordSubmission({
      assignmentId,
      filename,
      filepath: filePath,
      screenshotPath,
      confidenceScore,
      reasoning,
      status: 'SUCCESS',
    });

    console.log(`[Browser Uploader] Live submission completed! Proof screenshot: ${screenshotPath}`);
    return {
      success: true,
      dryRun: false,
      screenshotPath,
      message: 'Assignment submitted successfully to Sidus portal.',
    };
  } catch (error) {
    const errorScreenshotPath = path.join(screenshotsDir, `failed_${assignmentId}_${Date.now()}.png`);
    try {
      await page.screenshot({ path: errorScreenshotPath, fullPage: true });
    } catch (_) { }

    await db.recordSubmission({
      assignmentId,
      filename,
      filepath: filePath,
      screenshotPath: errorScreenshotPath,
      confidenceScore,
      reasoning,
      status: 'FAILED',
      errorMessage: error.message,
    });

    console.error(`[Browser Uploader] Submission failed:`, error.message);
    throw error;
  } finally {
    if (page && typeof page.close === 'function') await page.close().catch(() => {});
    await context.close().catch(() => {});
  }
  });
}

module.exports = {
  loginInteractive,
  checkSession,
  scrapeAssignments,
  scrapeDeadlines: scrapeAssignments,
  submitAssignment,
  parseCalendarDateString,
  parseSidusRowDates,
  extractTableRowsOnCurrentTab,
  normalizeDateValue,
  extractAssessmentDatesFromApiPayload,
  lookupApiDatesForRow,
};