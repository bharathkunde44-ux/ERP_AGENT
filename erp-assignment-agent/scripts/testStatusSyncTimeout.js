/**
 * Test Suite: Bounded Cycle Timeout, Single-Browser Scrape Timeout & RSS Logging,
 * Lock Cleanup, SQLite/Health Diagnostics, & Non-Hanging Status / Scan Handling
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
  console.log('🧪 Starting Status Sync Timeout, Lock Cleanup & Non-Hanging Scan Tests...\n');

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
    // Test (a): Status awaiting an in-progress cycle that succeeds
    // ------------------------------------------------------------------
    console.log('Test (a): Status awaits shared active scan promise and returns populated deadlines...');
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
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, true, 'Cycle lock must be active while running');

    // Both WhatsApp & Telegram status arrive concurrently during active cycle
    const [waStatusPromise, tgStatusPromise] = [
      handleWhatsAppCommand('status'),
      telegramBot.handleTelegramText('/status'),
    ];
    await Promise.all([inProgressCycle, waStatusPromise, tgStatusPromise]);

    assert.strictEqual(scrapeCallCount, 1, 'Status must reuse shared active promise without launching a 2nd scrape');
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, false, 'Cycle lock must release in finally');
    assert.strictEqual(whatsappOut[0], '⏳ Syncing latest deadlines from Sidus...');
    assert.ok(
      whatsappOut[whatsappOut.length - 1].includes('Lab Report 5') &&
        whatsappOut[whatsappOut.length - 1].includes('Sidus ERP Deadlines Status (1 Active)'),
      `WhatsApp status must deliver populated deadlines, got: ${whatsappOut[whatsappOut.length - 1]}`
    );
    assert.strictEqual(telegramBotMessages[0], '⏳ Syncing latest deadlines from Sidus...');
    assert.ok(
      telegramBotMessages[telegramBotMessages.length - 1].includes('Lab Report 5'),
      `Telegram /status must deliver populated deadlines, got: ${telegramBotMessages[telegramBotMessages.length - 1]}`
    );

    // Check SQLite & GET /health diagnostics populated cleanly
    const healthAfterSuccess = JSON.parse((await makeGetRequest(3108, '/health')).body);
    assert.strictEqual(healthAfterSuccess.isCycleRunning, false);
    assert.strictEqual(healthAfterSuccess.isStartupScanRunning, false);
    assert.ok(healthAfterSuccess.last_cycle_started_at, '/health must expose last_cycle_started_at');
    assert.ok(healthAfterSuccess.last_cycle_finished_at, '/health must expose last_cycle_finished_at');
    assert.strictEqual(healthAfterSuccess.last_cycle_error, null, 'Clean cycle must have null last_cycle_error');
    console.log('✅ Test (a) Passed: Shared scan awaited once, locks released, /health & status populated.\n');

    // ------------------------------------------------------------------
    // Test (b1): Status awaiting a cycle that hangs past timeout
    // ------------------------------------------------------------------
    console.log('Test (b1): Status awaiting a cycle that hangs past bounded timeout releases lock & reports error...');
    whatsappOut.length = 0;
    telegramBotMessages.length = 0;
    orchestrator.resetSyncStateForTesting();
    config.agent.statusWaitTimeoutMs = 120;
    config.agent.cycleTimeoutMs = 120;

    // Seed 1 cached deadline first to confirm cached deadlines are included after sync failure
    await db.upsertDeadline({
      assignmentId: 'ds201_cached_item',
      subject: 'DS201 - Foundations of Data Science',
      title: 'Cached Lab 2 (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      dueDate: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    // Hanging scrape promise that never resolves
    erp.scrapeDeadlines = () => new Promise(() => {});

    const hungCycle = orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true, timeoutMs: 120 });
    let hungCycleThrew = false;
    hungCycle.catch(() => {
      hungCycleThrew = true;
    });

    await handleWhatsAppCommand('status');
    await new Promise((r) => setTimeout(r, 30));

    assert.strictEqual(hungCycleThrew, true, 'Hung cycle must reject at bounded timeout');
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, false, 'Cycle lock MUST release on timeout');
    assert.strictEqual(orchestrator.getSyncState().isStartupScanRunning, false, 'Startup lock MUST release on timeout');
    assert.strictEqual(whatsappOut[0], '⏳ Syncing latest deadlines from Sidus...');
    const waTimeoutReply = whatsappOut[whatsappOut.length - 1];
    assert.ok(
      waTimeoutReply.includes('Sidus sync timed out/failed:') &&
        waTimeoutReply.includes('timed out') &&
        waTimeoutReply.includes('Cached Lab 2'),
      `Timeout reply must state real error & show cached deadlines, got: ${waTimeoutReply}`
    );

    const healthAfterTimeout = JSON.parse((await makeGetRequest(3108, '/health')).body);
    assert.ok(
      healthAfterTimeout.last_cycle_error && healthAfterTimeout.last_cycle_error.includes('timed out'),
      `/health must persist last_cycle_error in SQLite, got: ${JSON.stringify(healthAfterTimeout)}`
    );
    console.log('✅ Test (b1) Passed: Hung cycle timed out cleanly, lock released, error + cached list sent.\n');

    // ------------------------------------------------------------------
    // Test (b2): Status when scrape rejects explicitly + empty DB never says "All Caught Up!"
    // ------------------------------------------------------------------
    console.log('Test (b2): Status when scrape rejects on empty DB releases lock and sends explicit error...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    whatsappOut.length = 0;
    telegramBotMessages.length = 0;
    orchestrator.resetSyncStateForTesting();

    erp.scrapeDeadlines = async () => {
      throw new Error('ECONNREFUSED sidus.net');
    };

    await telegramBot.handleTelegramText('/status');
    assert.strictEqual(orchestrator.getSyncState().isCycleRunning, false);
    assert.strictEqual(telegramBotMessages[0], '⏳ Syncing latest deadlines from Sidus...');
    const tgErrReply = telegramBotMessages[telegramBotMessages.length - 1];
    assert.ok(
      tgErrReply.includes('Sidus sync timed out/failed:') && tgErrReply.includes('ECONNREFUSED sidus.net'),
      `Expected explicit error message on rejection, got: ${tgErrReply}`
    );
    assert.ok(!tgErrReply.includes('All Caught Up'), 'Empty failed sync must NEVER falsely claim All Caught Up');
    console.log('✅ Test (b2) Passed: Scrape rejection reported cleanly without hanging or false "All Caught Up".\n');

    // ------------------------------------------------------------------
    // Test (b3): Playwright scrapeAssignments bounded timeout & RSS logging
    // ------------------------------------------------------------------
    console.log('Test (b3): erp.scrapeAssignments bounded timeout & RSS logging on hung page...');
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
    console.log('✅ Test (b3) Passed: scrapeAssignments timed out cleanly at 80ms & logged start/end RSS memory.\n');

    // ------------------------------------------------------------------
    // Test (c): Scan arriving during an active cycle waits & reports completion
    // ------------------------------------------------------------------
    console.log('Test (c): Scan during active cycle reports final completion without launching a 2nd scrape...');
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

    console.log('🎉 All Status Sync Timeout, Lock Cleanup & Scan Handling Tests Passed!');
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
