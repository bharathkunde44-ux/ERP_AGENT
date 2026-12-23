/**
 * Test Suite: Instant /health Endpoint & Self-Healing Startup Scan
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const axios = require('axios');
const {
  createWebhookApp,
  handleWhatsAppCommand,
  startWhatsAppWebhookServer,
  stopWhatsAppWebhookServer,
} = require('../src/webhook/whatsappServer');
const { scheduleSelfHealingScanIfNeeded, createGracefulShutdown } = require('../src/index');
const { startFolderWatcher, stopFolderWatcher } = require('../src/scanner/folderWatcher');
const db = require('../src/db/database');
const { config } = require('../src/config/env');
const erp = require('../src/browser/erpAutomation');
const scanner = require('../src/scanner/folderScanner');
const driveSync = require('../src/services/driveSync');
const notifier = require('../src/notifications/notifier');
const telegramBot = require('../src/services/telegramBot');
const orchestrator = require('../src/agent/orchestrator');

function makeGetRequest(port, path) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const req = http.request({ host: 'localhost', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body,
          durationMs: Date.now() - start,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function runTests() {
  console.log('🧪 Starting Health Endpoint & Self-Healing Startup Tests...\n');

  // Test 1: Instant /health endpoint returning 200 JSON
  console.log('Test 1: Verification of instant GET /health JSON endpoint...');
  const app = createWebhookApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(3105, resolve));

  try {
    const res = await makeGetRequest(3105, '/health');
    assert.strictEqual(res.status, 200, 'GET /health must return HTTP 200');
    assert.ok(res.durationMs < 1000, `GET /health should be instant, took ${res.durationMs}ms`);

    const payload = JSON.parse(res.body);
    assert.strictEqual(payload.status, 'ok', 'payload.status must equal "ok"');
    assert.strictEqual(typeof payload.uptime, 'number', 'payload.uptime must be a number');
    assert.strictEqual(payload.uptime, Math.floor(payload.uptime), 'payload.uptime must be an integer');
    assert.ok(!isNaN(Date.parse(payload.timestamp)), 'payload.timestamp must be a valid ISO date');
    console.log(`✅ Test 1 Passed (${res.durationMs}ms):`, payload, '\n');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Test 2: Self-healing startup scan skips when DB already has active deadlines
  console.log('Test 2: Verification of startup skip when active deadlines > 0...');
  let scrapeCalledWhenPopulated = false;
  const mockDbPopulated = {
    getPendingDeadlines: async () => [{ assignment_id: 'cs210_lab_5' }],
  };
  const mockOrchestratorPopulated = {
    runAgentCycle: async () => {
      scrapeCalledWhenPopulated = true;
      return { status: 'COMPLETED' };
    },
  };

  const timerWhenPopulated = await scheduleSelfHealingScanIfNeeded({
    delayMs: 50,
    deps: {
      db: mockDbPopulated,
      orchestrator: mockOrchestratorPopulated,
    },
  });

  assert.strictEqual(timerWhenPopulated, null, 'Should return null when DB already has active deadlines');
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(scrapeCalledWhenPopulated, false, 'Should not run recovery scrape when DB is populated');
  console.log('✅ Test 2 Passed: Skipped recovery scan cleanly when DB already has deadlines.\n');

  // Test 3: Self-healing startup scan runs scrape + Drive sync + Telegram confirmation when DB has 0 deadlines
  console.log('Test 3: Verification of self-healing background scan when active deadlines === 0...');
  const callOrder = [];
  let dbDeadlines = [];
  let sentTelegramText = null;

  const mockDbEmpty = {
    getPendingDeadlines: async () => dbDeadlines,
  };
  const mockOrchestrator = {
    runAgentCycle: async ({ dryRun }) => {
      callOrder.push(`scrape(dryRun=${dryRun})`);
      dbDeadlines = [
        { assignment_id: 'cs210_lab_5' },
        { assignment_id: 'ds201_quiz_3' },
      ];
      return { status: 'COMPLETED', executedActions: [] };
    },
  };
  const mockDriveSync = {
    syncGoogleDriveFiles: async () => {
      callOrder.push('driveSync');
      return { synced: 1, skipped: false };
    },
  };
  const mockTelegram = {
    sendTelegramMessage: async (msg) => {
      callOrder.push('telegram');
      sentTelegramText = msg;
      return { success: true };
    },
  };

  const recoveryTimer = await scheduleSelfHealingScanIfNeeded({
    delayMs: 80,
    dryRun: false,
    deps: {
      db: mockDbEmpty,
      orchestrator: mockOrchestrator,
      driveSync: mockDriveSync,
      telegramBot: mockTelegram,
    },
  });

  assert.ok(recoveryTimer !== null, 'Should return timer handle when DB has 0 active deadlines');

  // Ensure nothing ran immediately before delayMs
  assert.strictEqual(callOrder.length, 0, 'Scrape should wait for delay before firing');

  // Wait for background scan + async steps to finish
  await new Promise((r) => setTimeout(r, 200));

  assert.deepStrictEqual(
    callOrder,
    ['scrape(dryRun=false)', 'driveSync', 'telegram'],
    `Expected sequential recovery order [scrape, driveSync, telegram], got ${JSON.stringify(callOrder)}`
  );
  assert.ok(
    sentTelegramText && sentTelegramText.includes('*2*') && sentTelegramText.includes('Auto-Recovery'),
    `Expected Telegram confirmation mentioning 2 restored deadlines, got: "${sentTelegramText}"`
  );
  console.log('✅ Test 3 Passed: Self-healing scan waited, repopulated DB before Drive sync, and notified Telegram.\n');

  // ------------------------------------------------------------------
  // Tests 4-6: Cold-Start Status Auto-Sync, Startup Scan Wait, & IST Formatting
  // ------------------------------------------------------------------
  const tempDbPath = path.join(__dirname, 'temp_cold_start_status_test.db');
  if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
  await db.closeDb();
  await db.initDb(tempDbPath);

  const origWaConfig = { ...config.whatsapp };
  const origEmailConfig = { ...config.email };
  const origGroqKey = config.groq.apiKey;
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
  const telegramOut = [];

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      whatsappOut.push(payload?.text?.body || '');
      return { data: { messages: [{ id: `wamid.COLD_${whatsappOut.length}` }] } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  telegramBot.sendTelegramMessage = async (text) => {
    telegramOut.push(text);
    return { success: true, messageId: telegramOut.length };
  };
  scanner.scanAssignmentsFolder = async () => [];
  driveSync.listGoogleDriveFiles = async () => ({ files: [], skipped: true });

  try {
    // Test 4: Calling status on empty cold-start DB triggers live sync & immediate alert evaluation
    console.log('Test 4: Cold-start empty DB triggers live sync on WhatsApp "status" & Telegram "/status"...');
    orchestrator.resetSyncStateForTesting();

    let liveScrapeCount = 0;
    const due12hIso = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
    const due36hIso = new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString();

    erp.scrapeDeadlines = async () => {
      liveScrapeCount++;
      await db.upsertDeadline({
        assignmentId: 'cs210_cold_quiz',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Module 6 Quiz (QUIZ)',
        description: 'Type: QUIZ',
        dueDate: due12hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
      await db.upsertDeadline({
        assignmentId: 'ds201_cold_upload',
        subject: 'DS201 - Foundations of Data Science',
        title: 'Lab Report 4 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        dueDate: due36hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    await handleWhatsAppCommand('status');

    assert.strictEqual(
      whatsappOut[0],
      "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes.",
      `First reply on empty cold-start status must be immediate fresh-restart notice, got: ${whatsappOut[0]}`
    );

    await orchestrator.waitForColdStartStatusDelivery();

    assert.strictEqual(liveScrapeCount, 1, 'WhatsApp cold-start status must trigger live Sidus scrape');
    assert.ok(orchestrator.getSyncState().lastSyncedAt !== null, 'lastSyncedAt must be set after sync');
    const waStatusReply = whatsappOut[whatsappOut.length - 1];
    assert.ok(
      waStatusReply.includes('Sidus ERP Deadlines Status (2 Active)') &&
        waStatusReply.includes('Module 6 Quiz') &&
        waStatusReply.includes('Lab Report 4'),
      `Status follow-up push must show populated deadlines instead of "All Caught Up!", got: ${waStatusReply}`
    );
    assert.ok(!waStatusReply.includes('All Caught Up'), 'Must NOT say All Caught Up when scrape finds deadlines');

    // Immediate alert evaluation on cold-start scrape completion
    assert.strictEqual(await db.hasMilestoneAlertBeenSent('cs210_cold_quiz', 'DUE_24H'), true, 'DUE_24H must evaluate immediately');
    assert.strictEqual(await db.hasMilestoneAlertBeenSent('ds201_cold_upload', 'MISSING_FILE_WARNING'), true, 'MISSING_FILE_WARNING must evaluate immediately');

    // Also test Telegram /status cold-start directly via handleTelegramText with a mock bot instance
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    orchestrator.resetSyncStateForTesting();
    whatsappOut.length = 0;
    telegramOut.length = 0;

    const directTelegramMessages = [];
    telegramBot.setTelegramBotForTesting({
      sendMessage: async (_chatId, text) => {
        directTelegramMessages.push(text);
        return { message_id: directTelegramMessages.length };
      },
      isPolling: () => false,
    });

    try {
      await telegramBot.handleTelegramText('/status');
      assert.strictEqual(
        directTelegramMessages[0],
        "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes.",
        `First Telegram cold-start reply must be fresh-restart notice, got: ${directTelegramMessages[0]}`
      );
      await orchestrator.waitForColdStartStatusDelivery();
    } finally {
      telegramBot.setTelegramBotForTesting(null);
    }

    assert.strictEqual(liveScrapeCount, 2, 'Telegram cold-start /status must also trigger live Sidus scrape');
    assert.ok((await db.getPendingDeadlines()).length === 2, 'Telegram /status must populate deadlines before push');
    const tgStatusReply = directTelegramMessages[directTelegramMessages.length - 1];
    assert.ok(
      tgStatusReply.includes('Sidus ERP Deadlines Status (2 Active)') &&
        tgStatusReply.includes('Module 6 Quiz') &&
        tgStatusReply.includes('Lab Report 4'),
      `Telegram status follow-up must contain populated deadlines, got: ${tgStatusReply}`
    );
    console.log('✅ Test 4 Passed: Cold-start empty DB sent immediate notice and pushed full deadlines upon completion.\n');

    // Test 5: Sending status while isStartupScanRunning === true sends notice immediately and pushes once scan settles
    console.log('Test 5: Status while isStartupScanRunning === true pushes restored deadline list upon completion...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    orchestrator.resetSyncStateForTesting();
    whatsappOut.length = 0;

    const delayedStartupPromise = (async () => {
      await new Promise((r) => setTimeout(r, 80));
      await db.upsertDeadline({
        assignmentId: 'ma113_startup_asgt',
        subject: 'MA113 - Linear Algebra',
        title: 'Assignment 3 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        dueDate: new Date(Date.now() + 20 * 60 * 60 * 1000).toISOString(),
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    })();
    orchestrator.setStartupScanState(true, delayedStartupPromise);

    try {
      await handleWhatsAppCommand('status');
      assert.strictEqual(
        whatsappOut[0],
        "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes."
      );
      await orchestrator.waitForColdStartStatusDelivery();
    } finally {
      orchestrator.setStartupScanState(false, null);
    }

    assert.ok(
      whatsappOut[whatsappOut.length - 1].includes('Assignment 3') &&
        whatsappOut[whatsappOut.length - 1].includes('Linear Algebra'),
      `Status push after startup scan must contain restored assignment, got: ${whatsappOut[whatsappOut.length - 1]}`
    );
    console.log('✅ Test 5 Passed: Status replied immediately on cold start and pushed restored deadline list once scan finished.\n');

    // Test 6: Asia/Kolkata (IST) clock formatting (23:59:59+05:30 -> 11:59:59 PM IST)
    console.log('Test 6: Verification of Asia/Kolkata (IST) formatting for 23:59:59+05:30...');
    const istIso = '2026-12-09T23:59:59+05:30';
    const istTimeStr = `${new Date(istIso).toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata' })} IST`;
    assert.strictEqual(istTimeStr, '11:59:59 PM IST', `Expected 11:59:59 PM IST, got ${istTimeStr}`);
    assert.ok(
      notifier.formatIstShort(istIso).includes('11:59:59 PM IST'),
      `formatIstShort must output 11:59:59 PM IST, got ${notifier.formatIstShort(istIso)}`
    );

    whatsappOut.length = 0;
    const istDeadline = {
      assignment_id: 'cs210_ist_cutoff_check',
      subject: 'CS210 - Backend Development Fundamentals',
      title: 'Final Cutoff Quiz (QUIZ)',
      description: 'Type: QUIZ',
      due_date: istIso,
      portal_url: 'https://www.sidus.net/modules/assessments/assessments',
    };
    await db.upsertDeadline({
      assignmentId: istDeadline.assignment_id,
      subject: istDeadline.subject,
      title: istDeadline.title,
      description: istDeadline.description,
      dueDate: istIso,
      portalUrl: istDeadline.portal_url,
    });
    const fakeNowMs = new Date('2026-12-09T12:00:00+05:30').getTime();
    await notifier.notifyUpcomingDeadline(
      istDeadline,
      { filename: 'Online Portal Activity (Complete directly on Sidus)' },
      { milestoneKey: 'DUE_24H', nowMs: fakeNowMs }
    );
    assert.strictEqual(whatsappOut.length, 1);
    assert.ok(
      whatsappOut[0].includes('11:59:59 PM IST'),
      `Deadline alert message must display 11:59:59 PM IST, got: ${whatsappOut[0]}`
    );
    assert.ok(!whatsappOut[0].includes('6:29:'), 'Must NEVER display UTC 6:29 PM');
    console.log('✅ Test 6 Passed: 23:59:59+05:30 formatted strictly as 11:59:59 PM IST.\n');

    // ------------------------------------------------------------------
    // Test 7: Consecutive 5-Minute Ticks Silence [Skip Future Opening] Spam (unless DEBUG_LOGS=true)
    // ------------------------------------------------------------------
    console.log('Test 7: Consecutive 5-minute milestone checks must NOT repeat [Skip Future Opening] logs...');
    const origDebugLogs = process.env.DEBUG_LOGS;
    delete process.env.DEBUG_LOGS;

    const futureOpensIso = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString();
    const futureDueIso = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    for (let u = 1; u <= 5; u++) {
      await db.upsertDeadline({
        assignmentId: `future_quiet_${u}`,
        subject: `DS20${u} - Data Science`,
        title: `Week 10 Task ${u} (QUIZ)`,
        description: 'Type: QUIZ',
        opensAt: futureOpensIso,
        dueDate: futureDueIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    }

    const tickLogsDefault = [];
    const origConsoleLog = console.log;
    console.log = (...args) => {
      tickLogsDefault.push(args.join(' '));
      origConsoleLog.apply(console, args);
    };
    try {
      await orchestrator.checkDeadlineMilestonesFromDb();
      await orchestrator.checkDeadlineMilestonesFromDb();
      await orchestrator.processDeterministicMissingFileWarnings({
        deadlines: await db.getPendingDeadlines(),
        candidateFiles: [],
      });
    } finally {
      console.log = origConsoleLog;
    }

    const spamLinesDefault = tickLogsDefault.filter((l) => l.includes('Skip Future'));
    assert.strictEqual(
      spamLinesDefault.length,
      0,
      `Expected ZERO [Skip Future] log lines across consecutive 5-min ticks when DEBUG_LOGS!=true, got: ${JSON.stringify(spamLinesDefault)}`
    );

    // Confirm DEBUG_LOGS=true re-enables verbose skip logging when needed
    process.env.DEBUG_LOGS = 'true';
    const tickLogsDebug = [];
    console.log = (...args) => {
      tickLogsDebug.push(args.join(' '));
      origConsoleLog.apply(console, args);
    };
    try {
      await orchestrator.checkDeadlineMilestonesFromDb();
    } finally {
      console.log = origConsoleLog;
      if (origDebugLogs === undefined) delete process.env.DEBUG_LOGS;
      else process.env.DEBUG_LOGS = origDebugLogs;
    }
    assert.ok(
      tickLogsDebug.some((l) => l.includes('[Skip Future Opening]')),
      'DEBUG_LOGS=true must re-enable detailed [Skip Future Opening] diagnostics'
    );
    console.log('✅ Test 7 Passed: Unopened assessments stayed silent on consecutive 5-min checks (and verbose under DEBUG_LOGS=true).\n');

    // ------------------------------------------------------------------
    // Test 8: Single SIGTERM Cleanly Stops Folder Watcher, WhatsApp Webhook & Telegram Bot
    // ------------------------------------------------------------------
    console.log('Test 8: Single SIGTERM shuts down folder watcher, WhatsApp webhook & Telegram cleanly with logs...');
    const tempWatchDir = path.join(__dirname, 'temp_watch_sigterm_test');
    if (!fs.existsSync(tempWatchDir)) fs.mkdirSync(tempWatchDir, { recursive: true });

    let stopPollingCalls = 0;
    let deleteWebhookCalled = false;
    let cron1Stopped = false;
    let cron2Stopped = false;
    let exitCodeCaptured = null;

    telegramBot.setTelegramBotForTesting({
      isPolling: () => true,
      stopPolling: async () => {
        stopPollingCalls++;
      },
      deleteWebHook: async () => {
        deleteWebhookCalled = true;
      },
      removeAllListeners: () => {},
    });

    const shutdownLogs = [];
    let shutdownDoneResolve = null;
    const shutdownDonePromise = new Promise((resolve) => {
      shutdownDoneResolve = resolve;
    });

    startFolderWatcher(tempWatchDir);
    await startWhatsAppWebhookServer(3111);

    const sigtermShutdown = createGracefulShutdown({
      scheduledTask: { stop: () => { cron1Stopped = true; } },
      milestoneWatcherTask: { stop: () => { cron2Stopped = true; } },
      onExit: (code) => {
        exitCodeCaptured = code;
        shutdownDoneResolve();
      },
      deps: {
        stopFolderWatcher,
        stopWhatsAppWebhookServer,
        stopTelegramBot: telegramBot.stopTelegramBot,
        db: { closeDb: async () => {} },
      },
    });

    console.log = (...args) => {
      shutdownLogs.push(args.join(' '));
      origConsoleLog.apply(console, args);
    };

    const sigListener = () => {
      sigtermShutdown('SIGTERM');
    };
    process.on('SIGTERM', sigListener);

    try {
      process.emit('SIGTERM');
      // Emit a rapid 2nd SIGTERM to verify idempotent single shutdown
      process.emit('SIGTERM');
      await shutdownDonePromise;
    } finally {
      process.removeListener('SIGTERM', sigListener);
      console.log = origConsoleLog;
      await stopWhatsAppWebhookServer().catch(() => {});
      stopFolderWatcher();
      telegramBot.setTelegramBotForTesting(null);
      if (fs.existsSync(tempWatchDir)) {
        fs.rmSync(tempWatchDir, { recursive: true, force: true });
      }
    }

    assert.strictEqual(exitCodeCaptured, 0, 'Graceful shutdown must exit with code 0');
    assert.strictEqual(cron1Stopped, true, 'Cron task 1 must stop');
    assert.strictEqual(cron2Stopped, true, 'Cron task 2 must stop');
    assert.strictEqual(stopPollingCalls, 1, 'Telegram polling must stop cleanly exactly once');
    assert.strictEqual(deleteWebhookCalled, false, 'Shutdown MUST NOT delete remote Render webhook');
    assert.ok(shutdownLogs.some((l) => l.includes('[Folder Watcher] Stopped.')), 'Must log [Folder Watcher] Stopped.');
    assert.ok(shutdownLogs.some((l) => l.includes('[WhatsApp Webhook] Server stopped.')), 'Must log [WhatsApp Webhook] Server stopped.');
    assert.ok(shutdownLogs.some((l) => l.includes('[Telegram Bot] Stopped.')), 'Must log [Telegram Bot] Stopped.');
    assert.strictEqual(
      shutdownLogs.filter((l) => l.includes('[Telegram Bot] Stopped.')).length,
      1,
      'Idempotent SIGTERM shutdown must run once'
    );
    console.log('✅ Test 8 Passed: Single SIGTERM cleanly stopped folder watcher, WhatsApp webhook & Telegram bot with exact logs.\n');

    console.log('🎉 All Health Endpoint, Self-Healing, Cold-Start & SIGTERM Tests Passed!');
  } finally {
    axios.post = origAxiosPost;
    erp.scrapeDeadlines = origScrape;
    scanner.scanAssignmentsFolder = origScanFolder;
    driveSync.listGoogleDriveFiles = origListDrive;
    telegramBot.sendTelegramMessage = origSendTg;
    orchestrator.resetSyncStateForTesting();

    Object.assign(config.whatsapp, origWaConfig);
    Object.assign(config.email, origEmailConfig);
    config.groq.apiKey = origGroqKey;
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
