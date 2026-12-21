/**
 * Test Suite: Instant Cached Status Replies, Empty-DB Non-Blocking Cold-Start Push,
 * Direct Concurrent API Scraper (page.request.get + 0-Ongoing Skip + DOM Fallback + AbortController),
 * Lock Cleanup, Single Groq Execution, & Concurrent Scan Handling
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const http = require('http');
const path = require('path');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_status_sync_timeout_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const erp = require('../src/browser/erpAutomation');
const scanner = require('../src/scanner/folderScanner');
const driveSync = require('../src/services/driveSync');
const telegramBot = require('../src/services/telegramBot');
const orchestrator = require('../src/agent/orchestrator');
const { createWebhookApp, handleWhatsAppCommand } = require('../src/webhook/whatsappServer');

function makeGetRequest(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: 'localhost', port, path: reqPath, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function runTests() {
  console.log('🧪 Starting Instant Cached Status, Fast Concurrent Scraper & Timeout Tests...\n');

  if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  await db.closeDb();
  await db.initDb(tempDbPath);

  const origWaConfig = { ...config.whatsapp };
  const origEmailConfig = { ...config.email };
  const origGroqKey = config.groq.apiKey;
  const origCycleTimeout = config.agent.cycleTimeoutMs;
  const origStatusTimeout = config.agent.statusWaitTimeoutMs;
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origTgChat = process.env.TELEGRAM_CHAT_ID;
  const origResendKey = process.env.RESEND_API_KEY;
  const origGmailRefresh = process.env.GMAIL_REFRESH_TOKEN;
  const origAxiosPost = axios.post;
  const origScrape = erp.scrapeDeadlines;
  const origScanFolder = scanner.scanAssignmentsFolder;
  const origListDrive = driveSync.listGoogleDriveFiles;
  const origSendTg = telegramBot.sendTelegramMessage;

  config.whatsapp.apiToken = 'test_wa_token';
  config.whatsapp.phoneNumberId = '1234567890';
  config.whatsapp.recipientPhone = '916309049745';
  config.email.user = '';
  config.email.pass = '';
  config.email.resendApiKey = '';
  config.groq.apiKey = '';
  delete process.env.RESEND_API_KEY;
  delete process.env.GMAIL_REFRESH_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN';
  process.env.TELEGRAM_CHAT_ID = '987654321';

  const whatsappOut = [];
  const telegramBotMessages = [];

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      whatsappOut.push(payload?.text?.body || '');
      return { data: { messages: [{ id: `wamid.SYNC_TIMEOUT_${whatsappOut.length}` }] } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  const mockBot = Object.assign(new EventEmitter(), {
    sendMessage: async (_chatId, text) => {
      telegramBotMessages.push(text);
      return { message_id: telegramBotMessages.length };
    },
    isPolling: () => false,
  });
  telegramBot.setTelegramBotForTesting(mockBot);
  telegramBot.sendTelegramMessage = async (text) => {
    telegramBotMessages.push(text);
    return { success: true, messageId: telegramBotMessages.length };
  };

  scanner.scanAssignmentsFolder = async () => [];
  driveSync.listGoogleDriveFiles = async () => ({ files: [], skipped: true });

  const app = createWebhookApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(3108, resolve));

  try {
    // ------------------------------------------------------------------
    // Test (a1): Status while a scrape IS in progress returns CACHED deadlines IMMEDIATELY (<100ms)
    // ------------------------------------------------------------------
    console.log('Test (a1): Status during active scrape returns cached deadlines immediately without waiting...');
    orchestrator.resetSyncStateForTesting();
    await db.upsertDeadline({
      assignmentId: 'ds201_cached_instant',
      subject: 'DS201 - Foundations of Data Science',
      title: 'Cached Lab 3 (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      dueDate: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    let resolveSlowScrape = null;
    erp.scrapeDeadlines = () =>
      new Promise((resolve) => {
        resolveSlowScrape = resolve;
      });

    const slowBgCycle = orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, true);

    const tStart = Date.now();
    await handleWhatsAppCommand('status');
    await telegramBot.handleTelegramText('/status');
    const elapsedMs = Date.now() - tStart;

    assert.ok(elapsedMs < 200, `Cached status MUST return instantly without waiting for scrape, took ${elapsedMs}ms`);
    assert.strictEqual(whatsappOut.length, 1);
    assert.ok(
      whatsappOut[0].includes('Cached Lab 3') && whatsappOut[0].includes('🔄 Refreshing in background...'),
      `WhatsApp cached status must show Cached Lab 3 & background refresh footer, got: ${whatsappOut[0]}`
    );
    assert.ok(
      telegramBotMessages[0].includes('Cached Lab 3') && telegramBotMessages[0].includes('🔄 Refreshing in background...'),
      `Telegram cached status must show Cached Lab 3 & background refresh footer, got: ${telegramBotMessages[0]}`
    );

    resolveSlowScrape();
    await slowBgCycle;
    console.log(`✅ Test (a1) Passed: Cached status returned in ${elapsedMs}ms without awaiting active scrape.\n`);

    // ------------------------------------------------------------------
    // Test (a2): Empty DB returns instant cold-start notice & delivers full list once scan resolves
    // ------------------------------------------------------------------
    console.log('Test (a2): Empty DB cold-start status replies immediately and pushes full list once scan finishes...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    whatsappOut.length = 0;
    telegramBotMessages.length = 0;
    orchestrator.resetSyncStateForTesting();

    let scrapeCallCount = 0;
    erp.scrapeDeadlines = async () => {
      scrapeCallCount++;
      await new Promise((r) => setTimeout(r, 90));
      await db.upsertDeadline({
        assignmentId: 'cs210_sync_lab_5',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Lab Report 5 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        dueDate: new Date(Date.now() + 60 * 60 * 60 * 1000).toISOString(),
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    const inProgressCycle = orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, true);

    const tColdStart = Date.now();
    await Promise.all([
      handleWhatsAppCommand('status'),
      telegramBot.handleTelegramText('/status'),
    ]);
    const coldNoticeElapsed = Date.now() - tColdStart;

    assert.ok(coldNoticeElapsed < 100, `Cold-start notice must return immediately, took ${coldNoticeElapsed}ms`);
    assert.strictEqual(
      whatsappOut[0],
      "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes."
    );
    assert.strictEqual(
      telegramBotMessages[0],
      "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes."
    );

    await Promise.all([inProgressCycle, orchestrator.waitForColdStartStatusDelivery()]);

    assert.strictEqual(scrapeCallCount, 1, 'Cold-start status must reuse active scan without launching a 2nd scrape');
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, false, 'Cycle lock must release in finally');
    assert.ok(
      whatsappOut.length === 2 && whatsappOut[1].includes('Lab Report 5') && whatsappOut[1].includes('Sidus ERP Deadlines Status (1 Active)'),
      `WhatsApp must push populated deadline list on scan completion, got: ${JSON.stringify(whatsappOut)}`
    );
    assert.ok(
      telegramBotMessages.length === 2 && telegramBotMessages[1].includes('Lab Report 5'),
      `Telegram must push populated deadline list on scan completion, got: ${JSON.stringify(telegramBotMessages)}`
    );

    const healthAfterSuccess = JSON.parse((await makeGetRequest(3108, '/health')).body);
    assert.strictEqual(healthAfterSuccess.isCycleRunning, false);
    assert.strictEqual(healthAfterSuccess.isStartupScanRunning, false);
    assert.ok(healthAfterSuccess.last_cycle_started_at);
    assert.ok(healthAfterSuccess.last_cycle_finished_at);
    assert.strictEqual(healthAfterSuccess.last_cycle_error, null);
    console.log('✅ Test (a2) Passed: Empty DB sent immediate cold-start notice and auto-pushed full deadline list on completion.\n');

    // ------------------------------------------------------------------
    // Test (b1): Cycle hangs past bounded timeout releases lock, persists error & cold-start push reports error
    // ------------------------------------------------------------------
    console.log('Test (b1): Hung cycle releases locks at bounded timeout & cold-start status pushes error...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    whatsappOut.length = 0;
    telegramBotMessages.length = 0;
    orchestrator.resetSyncStateForTesting();
    config.agent.cycleTimeoutMs = 120;

    erp.scrapeDeadlines = () => new Promise(() => {});

    const hungCycle = orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true, timeoutMs: 120 });
    let hungCycleThrew = false;
    hungCycle.catch(() => {
      hungCycleThrew = true;
    });

    await handleWhatsAppCommand('status');
    assert.strictEqual(
      whatsappOut[0],
      "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes."
    );

    await orchestrator.waitForColdStartStatusDelivery();
    await new Promise((r) => setTimeout(r, 20));

    assert.strictEqual(hungCycleThrew, true, 'Hung cycle must reject at bounded timeout');
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, false, 'Cycle lock MUST release on timeout');
    assert.strictEqual(orchestrator.getSyncState().isStartupScanRunning, false, 'Startup lock MUST release on timeout');
    const waTimeoutReply = whatsappOut[whatsappOut.length - 1];
    assert.ok(
      waTimeoutReply.includes('Sidus sync timed out/failed:') && waTimeoutReply.includes('timed out'),
      `Timeout push must report real error reason, got: ${waTimeoutReply}`
    );

    const healthAfterTimeout = JSON.parse((await makeGetRequest(3108, '/health')).body);
    assert.ok(
      healthAfterTimeout.last_cycle_error && healthAfterTimeout.last_cycle_error.includes('timed out'),
      `/health must persist last_cycle_error in SQLite, got: ${JSON.stringify(healthAfterTimeout)}`
    );
    console.log('✅ Test (b1) Passed: Hung cycle timed out cleanly, released locks, persisted /health error, and pushed error reply.\n');

    // ------------------------------------------------------------------
    // Test (b2): Empty DB cold-start rejection sends explicit error (never "All Caught Up!")
    // ------------------------------------------------------------------
    console.log('Test (b2): Scrape rejection on empty DB releases lock and pushes explicit error...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    whatsappOut.length = 0;
    telegramBotMessages.length = 0;
    orchestrator.resetSyncStateForTesting();
    config.agent.cycleTimeoutMs = 5000;

    erp.scrapeDeadlines = async () => {
      throw new Error('ECONNREFUSED sidus.net');
    };

    await telegramBot.handleTelegramText('/status');
    await orchestrator.waitForColdStartStatusDelivery();

    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, false);
    assert.strictEqual(
      telegramBotMessages[0],
      "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes."
    );
    const tgErrReply = telegramBotMessages[telegramBotMessages.length - 1];
    assert.ok(
      tgErrReply.includes('Sidus sync timed out/failed:') && tgErrReply.includes('ECONNREFUSED sidus.net'),
      `Expected explicit error push on rejection, got: ${tgErrReply}`
    );
    assert.ok(!tgErrReply.includes('All Caught Up'), 'Empty failed sync must NEVER falsely claim All Caught Up');
    console.log('✅ Test (b2) Passed: Scrape rejection pushed explicit error cleanly.\n');

    // ------------------------------------------------------------------
    // Test (b3): Direct Concurrent API Scraper (page.request.get + 0-Ongoing Skip + DOM Fallback + AbortController)
    // ------------------------------------------------------------------
    console.log('Test (b3): Direct page.request.get API scraping (concurrency<=3), 0-Ongoing skip, DOM fallback & AbortController...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);

    // Seed existing item to verify complete-snapshot protection on abort/timeout
    await db.upsertDeadline({
      assignmentId: 'cached_must_survive_abort',
      subject: 'CS210 - Backend Development Fundamentals',
      title: 'Existing Assignment (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      dueDate: new Date(Date.now() + 96 * 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    const cardDefs = [
      { header: 'CS100 - Skip Zero One\n0\nOngoing\n2 Total', subjectId: '100', ongoing: 0 },
      { header: 'CS101 - Skip Zero Two\n0\nOngoing\n1 Total', subjectId: '101', ongoing: 0 },
      { header: 'CS210 - Backend Dev\n1\nOngoing\n3 Total', subjectId: '210', ongoing: 1 },
      { header: 'DS201 - Data Science\n1\nOngoing\n3 Total', subjectId: '201', ongoing: 1 },
      { header: 'MA113 - Linear Algebra\n1\nOngoing\n3 Total', subjectId: '113', ongoing: 1 },
      { header: 'EC201 - Fallback Subject\n1\nOngoing\n3 Total', subjectId: '202', ongoing: 1 },
    ];

    const domClicks = [];
    const apiUrlsCalled = [];
    let currentConcurrentApi = 0;
    let maxConcurrentApi = 0;
    let activeCardDom = false;

    const hybridPage = Object.assign(new EventEmitter(), {
      url: () => 'https://www.sidus.net/modules/assessments/assessments',
      goto: async () => {
        hybridPage.emit('response', {
          url: () => 'https://www.sidus.net/api/assessments?subject_id=999',
          status: () => 200,
          request: () => ({ headers: () => ({ authorization: 'Bearer test_jwt_123' }) }),
          headers: () => ({ 'content-type': 'application/json' }),
          json: async () => ({
            courses: cardDefs.map((c) => ({
              id: c.subjectId,
              code: c.header.split(' - ')[0],
              name: c.header.split('\n')[0].split(' - ')[1],
            })),
          }),
        });
      },
      waitForTimeout: async () => {},
      waitForSelector: async () => {},
      evaluate: async () => null,
      screenshot: async () => {},
      context: () => ({ storageState: async () => {} }),
      request: {
        get: async (reqUrl, reqOpts) => {
          assert.strictEqual(reqOpts.headers.authorization, 'Bearer test_jwt_123', 'Must forward captured Bearer auth');
          apiUrlsCalled.push(reqUrl);
          currentConcurrentApi++;
          if (currentConcurrentApi > maxConcurrentApi) maxConcurrentApi = currentConcurrentApi;
          await new Promise((r) => setTimeout(r, 35));
          currentConcurrentApi--;

          if (reqUrl.includes('subject_id=202')) {
            // Simulate API failure on Subject 202 so ONLY Subject 202 falls back to DOM
            return { ok: () => false, status: () => 500 };
          }
          const codeMatch = reqUrl.match(/subject_id=(\d+)/);
          const codeNum = codeMatch ? codeMatch[1] : '210';
          return {
            ok: () => true,
            status: () => 200,
            json: async () => ({
              assessments: [
                {
                  id: `api_item_${codeNum}`,
                  title: `API Assessment ${codeNum}`,
                  type: 'FILE UPLOAD',
                  status: 'Ongoing',
                  opens_at: '2026-12-01T10:00:00+05:30',
                  due_date: '2026-12-28',
                },
              ],
            }),
          };
        },
      },
      getByText: () => ({
        count: async () => cardDefs.length,
        nth: (i) => ({
          scrollIntoViewIfNeeded: async () => {},
          evaluate: async () => cardDefs[i].header,
          click: async () => {
            domClicks.push(cardDefs[i].subjectId);
            activeCardDom = true;
          },
        }),
      }),
      locator: (sel) => {
        if (sel === 'table tbody tr') {
          return {
            count: async () => (activeCardDom ? 1 : 0),
            nth: () => ({
              locator: () => ({
                count: async () => 7,
                nth: (idx) => ({
                  innerText: async () =>
                    [
                      'Fallback Essay\nFILE UPLOAD',
                      'Fallback Subject\nEC201',
                      '10 Dec 2026',
                      '28 Dec 2026',
                      '20',
                      'Ongoing',
                      'View',
                    ][idx],
                  locator: () => ({ first: () => ({ count: async () => 0 }) }),
                }),
              }),
            }),
          };
        }
        return {
          filter: ({ hasText }) => {
            const tabStr = hasText instanceof RegExp ? hasText.source.replace(/^\^/, '') : 'Theory';
            return {
              first: () => ({
                count: async () => 1,
                innerText: async () => (/^Theory$/i.test(tabStr) ? 'Theory\n1' : `${tabStr}\n0`),
                click: async () => {},
              }),
            };
          },
        };
      },
    });

    const scrapedHybrid = await erp.scrapeAssignments(
      hybridPage,
      'https://www.sidus.net/modules/assessments/assessments'
    );

    assert.strictEqual(scrapedHybrid.length, 4, `Expected 3 API + 1 DOM fallback assignments, got ${scrapedHybrid.length}`);
    assert.ok(!apiUrlsCalled.some((u) => u.includes('100') || u.includes('101')), 'Must skip 0-Ongoing subjects');
    assert.ok(maxConcurrentApi >= 2 && maxConcurrentApi <= 3, `API concurrency should be 2..3, got ${maxConcurrentApi}`);
    assert.deepStrictEqual(domClicks, ['202'], `Only failing subject 202 should trigger DOM fallback click, got ${JSON.stringify(domClicks)}`);
    console.log(`✅ Test (b3-1) Passed: 0-Ongoing skipped, 3 API subjects ran concurrently (max=${maxConcurrentApi}), and only failing EC201 used DOM.\n`);

    // Also test AbortController + partial-snapshot protection on stalled page
    await db.upsertDeadline({
      assignmentId: 'must_stay_pending_on_abort',
      subject: 'CS210 - Backend Development Fundamentals',
      title: 'Survive Timeout Task (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: new Date(Date.now() + 80 * 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    const logsB3 = [];
    const origLog = console.log;
    console.log = (...args) => {
      logsB3.push(args.join(' '));
      origLog.apply(console, args);
    };
    const hangingPage = {
      goto: () => new Promise(() => {}),
      on: () => {},
      off: () => {},
    };
    let scraperTimedOut = false;
    try {
      await erp.scrapeAssignments(hangingPage, {
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
        timeoutMs: 80,
      });
    } catch (scrapeTimeoutErr) {
      scraperTimedOut = /timed out/i.test(scrapeTimeoutErr.message);
    } finally {
      console.log = origLog;
    }
    assert.strictEqual(scraperTimedOut, true, 'scrapeAssignments must enforce bounded timeout on stalled page');
    assert.ok(logsB3.some((l) => l.includes('Memory RSS (start):')), 'Must log Memory RSS at scrape start');
    assert.ok(logsB3.some((l) => l.includes('Memory RSS (end):')), 'Must log Memory RSS at scrape end');
    const survivingRow = await db.getDeadlineById('must_stay_pending_on_abort');
    assert.strictEqual(survivingRow.status, 'PENDING', 'Stalled/aborted scan MUST NOT close cached deadlines');
    console.log('✅ Test (b3-2) Passed: AbortController timed out cleanly, logged RSS, and preserved cached DB snapshot.\n');

    // ------------------------------------------------------------------
    // Test (c): Scan arriving during an active cycle waits & reports completion without 2nd scrape
    // ------------------------------------------------------------------
    console.log('Test (c): Scan during active cycle reports final completion without launching a 2nd scrape...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    whatsappOut.length = 0;
    telegramBotMessages.length = 0;
    orchestrator.resetSyncStateForTesting();
    config.agent.cycleTimeoutMs = 5000;
    config.agent.statusWaitTimeoutMs = 5000;

    let concurrentScrapeCalls = 0;
    erp.scrapeDeadlines = async () => {
      concurrentScrapeCalls++;
      await new Promise((r) => setTimeout(r, 100));
      await db.upsertDeadline({
        assignmentId: 'ec201_scan_live',
        subject: 'EC201 - Technical Communication',
        title: 'Reflective Journal 2 (REFLECTIVE JOURNAL)',
        description: 'Type: REFLECTIVE JOURNAL',
        dueDate: new Date(Date.now() + 96 * 60 * 60 * 1000).toISOString(),
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    const backgroundCycle = orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, true);

    await Promise.all([
      backgroundCycle,
      handleWhatsAppCommand('scan'),
      telegramBot.handleTelegramText('/scan'),
    ]);

    assert.strictEqual(concurrentScrapeCalls, 1, 'Concurrent scan must NOT start a second scrape/browser');
    assert.ok(
      whatsappOut[0].includes('already in progress') &&
        whatsappOut[whatsappOut.length - 1].includes('Sidus Cycle Complete!') &&
        whatsappOut[whatsappOut.length - 1].includes('Active Deadlines: *1*'),
      `WhatsApp scan must report active cycle outcome on completion, got: ${JSON.stringify(whatsappOut)}`
    );
    assert.ok(
      telegramBotMessages[0].includes('already in progress') &&
        telegramBotMessages[telegramBotMessages.length - 1].includes('Sidus Cycle Complete!') &&
        telegramBotMessages[telegramBotMessages.length - 1].includes('Active Deadlines: *1*'),
      `Telegram /scan must report active cycle outcome on completion, got: ${JSON.stringify(telegramBotMessages)}`
    );
    console.log('✅ Test (c) Passed: Concurrent Scan awaited active cycle & reported final completion outcome.\n');

    console.log('🎉 All Instant Cached Status, Fast Concurrent Scraper & Timeout Tests Passed!');
  } finally {
    await new Promise((resolve) => server.close(resolve));

    axios.post = origAxiosPost;
    erp.scrapeDeadlines = origScrape;
    scanner.scanAssignmentsFolder = origScanFolder;
    driveSync.listGoogleDriveFiles = origListDrive;
    telegramBot.sendTelegramMessage = origSendTg;
    telegramBot.setTelegramBotForTesting(null);
    orchestrator.resetSyncStateForTesting();

    Object.assign(config.whatsapp, origWaConfig);
    Object.assign(config.email, origEmailConfig);
    config.groq.apiKey = origGroqKey;
    config.agent.cycleTimeoutMs = origCycleTimeout;
    config.agent.statusWaitTimeoutMs = origStatusTimeout;
    if (origTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = origTgToken;
    if (origTgChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = origTgChat;
    if (origResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = origResendKey;
    if (origGmailRefresh === undefined) delete process.env.GMAIL_REFRESH_TOKEN;
    else process.env.GMAIL_REFRESH_TOKEN = origGmailRefresh;

    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  }
}

runTests().catch((err) => {
  console.error('❌ Test Failure:', err);
  process.exit(1);
});
