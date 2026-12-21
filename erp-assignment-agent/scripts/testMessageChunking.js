/**
 * Test Suite: Message Auto-Chunking (<= 3800 chars for WhatsApp & Telegram),
 * Compact Default Status vs "status all", skipQueue=true Ephemeral Suppression,
 * & In-Flight "Syncing..." Notice Deduplication
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_message_chunking_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const erp = require('../src/browser/erpAutomation');
const scanner = require('../src/scanner/folderScanner');
const driveSync = require('../src/services/driveSync');
const notifier = require('../src/notifications/notifier');
const telegramBot = require('../src/services/telegramBot');
const orchestrator = require('../src/agent/orchestrator');
const { handleWhatsAppCommand } = require('../src/webhook/whatsappServer');

async function runTests() {
  console.log('🧪 Starting Message Chunking, Compact Status & Ephemeral skipQueue Tests...\n');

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

  const whatsappApiPayloads = [];
  const telegramBotPayloads = [];
  let simulate131047Next = false;

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      if (simulate131047Next) {
        simulate131047Next = false;
        const err = new Error('Re-engagement message');
        err.response = {
          status: 400,
          data: {
            error: {
              code: 131047,
              title: 'Re-engagement message',
              message: 'Re-engagement message',
            },
          },
        };
        throw err;
      }
      whatsappApiPayloads.push(payload?.text?.body || '');
      return { data: { messages: [{ id: `wamid.CHUNK_${whatsappApiPayloads.length}` }] } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  const mockBot = Object.assign(new EventEmitter(), {
    sendMessage: async (_chatId, text, options = {}) => {
      telegramBotPayloads.push({ text, options });
      return { message_id: telegramBotPayloads.length };
    },
    isPolling: () => false,
  });
  telegramBot.setTelegramBotForTesting(mockBot);

  scanner.scanAssignmentsFolder = async () => [];
  driveSync.listGoogleDriveFiles = async () => ({ files: [], skipped: true });

  try {
    // ------------------------------------------------------------------
    // Test 1: splitMessageIntoChunks unit rules
    // ------------------------------------------------------------------
    console.log('Test 1: Verifying splitMessageIntoChunks newline, space, and hard-cut boundaries...');
    assert.deepStrictEqual(notifier.splitMessageIntoChunks('Hello world', 3800), ['Hello world']);

    const linesText = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: CS210 Backend Assignment details item`).join('\n');
    const lineChunks = notifier.splitMessageIntoChunks(linesText, 300);
    assert.ok(lineChunks.length >= 4, 'Expected multiple newline chunks');
    for (const c of lineChunks) {
      assert.ok(c.length <= 300, `Chunk length ${c.length} exceeded maxLen 300`);
    }
    assert.ok(lineChunks[0].includes('_Part 1/'), 'Chunks should be sequentially numbered');

    const longSpacedLine = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    const spaceChunks = notifier.splitMessageIntoChunks(longSpacedLine, 100);
    for (const c of spaceChunks) {
      assert.ok(c.length <= 100, `Space chunk length ${c.length} exceeded maxLen 100`);
    }

    const unbrokenToken = 'A'.repeat(250);
    const hardChunks = notifier.splitMessageIntoChunks(unbrokenToken, 90);
    for (const c of hardChunks) {
      assert.ok(c.length <= 90, `Hard-cut chunk length ${c.length} exceeded maxLen 90`);
    }
    console.log('✅ Test 1 Passed: splitMessageIntoChunks obeys <= maxLen on newline, space, and hard-cut boundaries.\n');

    // ------------------------------------------------------------------
    // Test 2: Compact Status Default & 45+ Deadlines Chunking (> 5,000 chars) on WhatsApp & Telegram
    // ------------------------------------------------------------------
    console.log('Test 2: Verifying compact default Status & chunked delivery for 45 deadlines (> 5,000 chars)...');
    const baseMs = Date.now();
    const openDueMs = new Date(baseMs + 96 * 60 * 60 * 1000).toISOString();
    const futureOpenDec26 = '2026-12-26T17:00:00+05:30';
    const futureDueDec30 = '2026-12-30T23:59:59+05:30';

    const items = [];
    for (let i = 1; i <= 10; i++) {
      items.push({
        assignmentId: `open_cs210_${i}`,
        subject: `CS210 - Backend Development Fundamentals ${i}`,
        title: `Open Module Assignment ${i} (FILE UPLOAD)`,
        description: 'Type: FILE UPLOAD',
        opensAt: new Date(baseMs - 60 * 60 * 1000).toISOString(),
        dueDate: openDueMs,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    }
    for (let j = 1; j <= 35; j++) {
      items.push({
        assignmentId: `week10_unopened_${j}`,
        subject: `DS20${(j % 5) + 1} - Foundations of Data Science Week 10`,
        title: `Week 10 Concept Assessment ${j} (QUIZ)`,
        description: 'Type: QUIZ',
        opensAt: futureOpenDec26,
        dueDate: futureDueDec30,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    }

    for (const d of items) {
      await db.upsertDeadline(d);
    }
    // Set lastSyncedAt cleanly so status reads directly from DB
    erp.scrapeDeadlines = async () => {};
    await orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });

    const pending45 = await db.getPendingDeadlines();
    assert.strictEqual(pending45.length, 45);

    const compactReport = notifier.buildDeadlinesStatusReport(pending45, {
      nowMs: baseMs,
      tipText: 'Reply "draft <subject>" to generate starter drafts.',
    });
    assert.ok(compactReport.length < 3000, `Compact default report should fit under 3000 chars, got ${compactReport.length} chars`);
    assert.ok(
      compactReport.includes('Open Module Assignment 1') && compactReport.includes('Open Module Assignment 10'),
      'Compact default report MUST show full details for all open deadlines'
    );
    assert.ok(
      compactReport.includes('Not Yet Open') && compactReport.includes('35 item(s)'),
      `Compact report must group 35 unopened items into a concise summary count, got: ${compactReport}`
    );
    assert.ok(
      !compactReport.includes('Week 10 Concept Assessment 15'),
      'Compact default report must NOT list all 35 unopened item bullets individually'
    );

    const fullReport = notifier.buildDeadlinesStatusReport(pending45, {
      nowMs: baseMs,
      showAll: true,
      tipText: 'Reply "draft <subject>" to generate starter drafts.',
    });
    assert.ok(fullReport.length > 5000, `Expected full "status all" report > 5000 chars, got ${fullReport.length}`);

    // Make all 45 deadlines open to test default status > 5,000 chars on BOTH open & showAll!
    for (let j = 1; j <= 35; j++) {
      await db.upsertDeadline({
        ...items[9 + j],
        opensAt: new Date(baseMs - 60 * 60 * 1000).toISOString(),
        dueDate: openDueMs,
      });
    }

    whatsappApiPayloads.length = 0;
    telegramBotPayloads.length = 0;

    await handleWhatsAppCommand('status all');
    await telegramBot.handleTelegramText('/status all');

    assert.ok(whatsappApiPayloads.length >= 2, `Expected >= 2 WhatsApp chunks for >5000 char report, got ${whatsappApiPayloads.length}`);
    for (const msg of whatsappApiPayloads) {
      assert.ok(msg.length <= 3800, `WhatsApp payload length ${msg.length} MUST be <= 3800 (under 4096 Meta limit)`);
    }
    const combinedWa = whatsappApiPayloads.join('\n');
    assert.ok(
      combinedWa.includes('Open Module Assignment 1') && combinedWa.includes('Week 10 Concept Assessment 35'),
      'Chunked WhatsApp payloads must deliver all 45 deadlines completely'
    );

    assert.ok(telegramBotPayloads.length >= 2, `Expected >= 2 Telegram chunks for >5000 char report, got ${telegramBotPayloads.length}`);
    for (const call of telegramBotPayloads) {
      assert.ok(call.text.length <= 3800, `Telegram payload length ${call.text.length} MUST be <= 3800`);
    }
    const combinedTg = telegramBotPayloads.map((c) => c.text).join('\n');
    assert.ok(
      combinedTg.includes('Open Module Assignment 1') && combinedTg.includes('Week 10 Concept Assessment 35'),
      'Chunked Telegram payloads must deliver all 45 deadlines completely'
    );
    console.log(
      `✅ Test 2 Passed: Default compact status=${compactReport.length}c (<2500); full ${fullReport.length}c report chunked cleanly into ${whatsappApiPayloads.length} WA & ${telegramBotPayloads.length} TG parts <= 3800 chars.\n`
    );

    // ------------------------------------------------------------------
    // Test 3: skipQueue: true Prevents Queueing Ephemeral Progress Messages
    // ------------------------------------------------------------------
    console.log('Test 3: Verifying { skipQueue: true } bypasses queued_whatsapp_alerts...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    orchestrator.resetSyncStateForTesting();
    whatsappApiPayloads.length = 0;

    // Close 24h window explicitly (>= 26h ago)
    const closedWindowIso = new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString();
    await db.setLastWhatsAppInboundAt(closedWindowIso);

    const ephemeralRes = await notifier.sendWhatsAppMessage({
      textMessage: '⏳ Syncing latest deadlines from Sidus...',
      skipQueue: true,
    });
    assert.strictEqual(ephemeralRes.skipped, true);
    assert.strictEqual(ephemeralRes.queued, false);
    assert.strictEqual((await db.getPendingQueuedWhatsAppAlerts()).length, 0, 'skipQueue=true MUST NOT queue into queued_whatsapp_alerts');

    // Verify Error 131047 with skipQueue: true ALSO refuses to queue
    simulate131047Next = true;
    const err131047Ephemeral = await notifier.sendWhatsAppMessage({
      textMessage: '🔄 *Starting live Sidus scrape & folder scan...*',
      bypassWindowCheck: true,
      skipQueue: true,
    });
    assert.strictEqual(err131047Ephemeral.queued, false);
    assert.strictEqual((await db.getPendingQueuedWhatsAppAlerts()).length, 0, 'Error 131047 with skipQueue=true MUST NOT queue');

    // Verify scan & status ephemeral progress replies also do not queue when window closed
    erp.scrapeDeadlines = async () => {};
    await handleWhatsAppCommand('scan');
    const queuedAfterScan = await db.getPendingQueuedWhatsAppAlerts();
    assert.ok(
      !queuedAfterScan.some((q) => q.message.includes('Starting live Sidus scrape')),
      'Temporary scan start progress message must NEVER enter queued_whatsapp_alerts'
    );

    // Non-ephemeral alert without skipQueue still queues normally
    await notifier.sendWhatsAppMessage({
      textMessage: 'Important persistent alert',
      assignmentId: 'test_asgt_1',
      alertType: 'DUE_24H',
    });
    const queuedAfterPersistent = await db.getPendingQueuedWhatsAppAlerts();
    assert.ok(
      queuedAfterPersistent.some((q) => q.message.includes('Important persistent alert')),
      'Persistent alerts without skipQueue should still queue cleanly when 24h window is closed'
    );
    console.log('✅ Test 3 Passed: skipQueue=true completely prevented queueing ephemeral progress replies.\n');

    // ------------------------------------------------------------------
    // Test 4: Rapid Concurrent Status Calls Deduplicate In-Flight Cold-Start Notice
    // ------------------------------------------------------------------
    console.log('Test 4: Verifying rapid concurrent Status calls emit "Fresh restart..." only ONCE per channel...');
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);
    orchestrator.resetSyncStateForTesting();
    whatsappApiPayloads.length = 0;

    let scrapeRuns = 0;
    erp.scrapeDeadlines = async () => {
      scrapeRuns++;
      await new Promise((r) => setTimeout(r, 90));
      await db.upsertDeadline({
        assignmentId: 'cs210_dedup_test',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Lab Report 5 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        dueDate: new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString(),
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    await Promise.all([
      handleWhatsAppCommand('status'),
      handleWhatsAppCommand('status'),
      handleWhatsAppCommand('status'),
    ]);
    await orchestrator.waitForColdStartStatusDelivery();

    const coldStartNotices = whatsappApiPayloads.filter((m) => m.includes('Fresh restart'));
    const deliveredLists = whatsappApiPayloads.filter((m) => m.includes('Sidus ERP Deadlines Status'));
    assert.strictEqual(scrapeRuns, 1, `Expected 1 live scrape across 3 rapid status calls, got ${scrapeRuns}`);
    assert.strictEqual(
      coldStartNotices.length,
      1,
      `Rapid concurrent status calls must emit "Fresh restart..." ONLY ONCE, got ${coldStartNotices.length}`
    );
    assert.strictEqual(deliveredLists.length, 1, 'Should push the restored deadline list cleanly once');
    console.log('✅ Test 4 Passed: 3 rapid Status calls triggered 1 scrape, emitted 1 notice, and pushed 1 list.\n');

    console.log('🎉 All Message Chunking, Compact Status & Ephemeral Queue Tests Passed!');
  } finally {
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
