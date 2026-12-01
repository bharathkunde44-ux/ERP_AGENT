/**
 * Test Suite: 24-Hour WhatsApp Service Window, Queued Alerts Flush,
 * Async Delivery Failure Logging (131047), & Telegram Proactive Mirroring
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_wa_window_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const notifier = require('../src/notifications/notifier');
const telegramBot = require('../src/services/telegramBot');
const { createWebhookApp, handleWebhookPayload } = require('../src/webhook/whatsappServer');
const orchestrator = require('../src/agent/orchestrator');

async function runTests() {
  console.log('🧪 Starting WhatsApp 24h Window & Telegram Mirroring Tests...\n');

  if (fs.existsSync(tempDbPath)) {
    fs.unlinkSync(tempDbPath);
  }

  // Isolate SQLite to temporary test DB
  await db.closeDb();
  await db.initDb(tempDbPath);

  // Configure mock credentials
  const origWaConfig = { ...config.whatsapp };
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origTgChat = process.env.TELEGRAM_CHAT_ID;
  const origAxiosPost = axios.post;
  const origConsoleError = console.error;
  const origConsoleLog = console.log;

  config.whatsapp.apiToken = 'test_wa_token';
  config.whatsapp.phoneNumberId = '1234567890';
  config.whatsapp.recipientPhone = '916309049745';
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN';
  process.env.TELEGRAM_CHAT_ID = '987654321';

  const whatsappApiCalls = [];
  const telegramCalls = [];
  const capturedErrors = [];
  const capturedLogs = [];

  // Stub bot sendMessage before tests
  const mockBot = telegramBot.getTelegramBot() || {};
  const fakeBotSendMessage = async (chatId, text, options) => {
    telegramCalls.push({ chatId, text, options });
    return { message_id: telegramCalls.length };
  };

  // Monkey-patch telegramBot module methods cleanly via bot instance creation or wrapper
  // Because notifier requires telegramBot dynamically, let's intercept axios.post and telegramBot.sendTelegramMessage
  const origSendTelegram = telegramBot.sendTelegramMessage;

  // Replace sendTelegramMessage on exported object for notifier/orchestrator calls
  telegramBot.sendTelegramMessage = async (text, options = {}) => {
    telegramCalls.push({ chatId: process.env.TELEGRAM_CHAT_ID, text, options });
    return { success: true, messageId: telegramCalls.length };
  };

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      whatsappApiCalls.push({ url, payload });
      return { data: { messages: [{ id: `wamid.MOCK_${whatsappApiCalls.length}` }] } };
    }
    if (String(url).includes('api.telegram.org')) {
      telegramCalls.push({ url, payload });
      return { data: { ok: true, result: { message_id: telegramCalls.length } } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  console.error = (...args) => {
    capturedErrors.push(args.join(' '));
    origConsoleError.apply(console, args);
  };
  console.log = (...args) => {
    capturedLogs.push(args.join(' '));
    origConsoleLog.apply(console, args);
  };

  try {
    // Seed an active assignment in SQLite for testing
    const dueSoonIso = new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString();
    await db.upsertDeadline({
      assignmentId: 'cs210_lab_lab_5',
      subject: 'CS210 - Backend Development Fundamentals',
      title: 'Lab Report 5 (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      dueDate: dueSoonIso,
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    await db.upsertDeadline({
      assignmentId: 'ds201_theory_quiz_4',
      subject: 'DS201 - Foundations of Data Science',
      title: 'Module 4 Quiz (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: dueSoonIso,
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    const missingAsgt = await db.getDeadlineById('cs210_lab_lab_5');
    const quizAsgt = await db.getDeadlineById('ds201_theory_quiz_4');

    // ------------------------------------------------------------------
    // Test 1: 24h Window Closed (no inbound recorded) -> Queued, NO WhatsApp API call, Telegram still sent
    // ------------------------------------------------------------------
    origConsoleLog('Test 1: Verification of closed 24h WhatsApp window queuing & Telegram mirroring...');
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), false, 'Window must start closed when DB has no inbound');

    await notifier.notifyMissingFileWarning(missingAsgt);

    assert.strictEqual(whatsappApiCalls.length, 0, 'Must NOT call WhatsApp API when 24h window is closed');
    assert.ok(
      capturedLogs.some((l) => l.includes('[WhatsApp] 24h window closed; alert queued for next inbound message')),
      'Must log exact 24h window closed message'
    );

    const waSentBeforeFlush = await db.hasAlertBeenSent('cs210_lab_lab_5', 'WHATSAPP', 'MISSING_FILE', 6);
    assert.strictEqual(waSentBeforeFlush, false, 'Must NOT record WHATSAPP alert in alerts_sent while queued');

    const tgSentBeforeFlush = await db.hasAlertBeenSent('cs210_lab_lab_5', 'TELEGRAM', 'MISSING_FILE', 6);
    assert.strictEqual(tgSentBeforeFlush, true, 'Telegram alert MUST be sent and recorded even when WhatsApp window closed');
    assert.ok(
      telegramCalls.some((c) => c.text.includes('URGENT: Assignment Due Soon') && c.text.includes('CS210')),
      'Telegram should receive the MISSING_FILE alert'
    );

    let queued = await db.getPendingQueuedWhatsAppAlerts();
    assert.strictEqual(queued.length, 1, 'One alert should be queued in queued_whatsapp_alerts');
    assert.strictEqual(queued[0].assignment_id, 'cs210_lab_lab_5');
    assert.strictEqual(queued[0].alert_type, 'MISSING_FILE');
    origConsoleLog('✅ Test 1 Passed: Alert queued safely, no Meta API call, Telegram delivered.\n');

    // ------------------------------------------------------------------
    // Test 2: Expired 24h Window (25h ago) + Queue Deduplication + Urgent Online Reminder
    // ------------------------------------------------------------------
    origConsoleLog('Test 2: Verification of expired 24h timestamp, queue deduplication & online reminder...');
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await db.setLastWhatsAppInboundAt(twentyFiveHoursAgo);
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), false, '25h old inbound timestamp must be closed');

    // Triggering MISSING_FILE again must deduplicate rather than insert a second row
    await notifier.notifyMissingFileWarning(missingAsgt);
    await notifier.notifyUpcomingDeadline(quizAsgt, { filename: 'Online Portal Activity (Complete directly on Sidus)' });

    assert.strictEqual(whatsappApiCalls.length, 0, 'Still must NOT call WhatsApp API when expired');
    queued = await db.getPendingQueuedWhatsAppAlerts();
    assert.strictEqual(queued.length, 2, 'Should have 2 distinct queued alerts (MISSING_FILE + UPCOMING_DEADLINE)');
    assert.ok(
      telegramCalls.some((c) => c.text.includes('ERP Deadline Alert') && c.text.includes('DS201')),
      'Telegram should receive Urgent Online Reminder alert'
    );
    origConsoleLog('✅ Test 2 Passed: Expired timestamp closed, queue deduplicated, Telegram mirrored.\n');

    // ------------------------------------------------------------------
    // Test 3: Async Meta Delivery Failure Status Logging (Error 131047)
    // ------------------------------------------------------------------
    origConsoleLog('Test 3: Verification of POST /webhook statuses[] Error 131047 logging...');
    await handleWebhookPayload({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA_ID',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                statuses: [
                  {
                    id: 'wamid.FAILED_131047',
                    status: 'failed',
                    timestamp: '1700000000',
                    recipient_id: '916309049745',
                    errors: [
                      {
                        code: 131047,
                        title: 'Re-engagement message',
                        message: 'Re-engagement message',
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    assert.ok(
      capturedErrors.some(
        (e) =>
          e.includes('[WhatsApp Delivery Failed] ID: wamid.FAILED_131047 | Code: 131047 | Reason: Re-engagement message')
      ),
      `Expected exact delivery failure log, got: ${JSON.stringify(capturedErrors)}`
    );
    // Delivery failure status must NOT open the 24h inbound window
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), false, 'Status webhook must NOT open 24h window');
    origConsoleLog('✅ Test 3 Passed: Status failure logged clearly without opening 24h window.\n');

    // ------------------------------------------------------------------
    // Test 4: Inbound Student Command Opens 24h Window & Flushes Queued Alerts After Reply
    // ------------------------------------------------------------------
    origConsoleLog('Test 4: Verification of inbound command opening window & flushing queued alerts...');
    await handleWebhookPayload({
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA_ID',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                messages: [
                  {
                    from: '916309049745',
                    id: 'wamid.INBOUND_STATUS',
                    timestamp: Math.floor(Date.now() / 1000).toString(),
                    type: 'text',
                    text: { body: 'status' },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), true, 'Inbound command must open 24h window');
    assert.strictEqual(
      whatsappApiCalls.length,
      3,
      `Expected 3 WhatsApp calls (1 status reply + 2 flushed alerts), got ${whatsappApiCalls.length}`
    );

    // 1st message MUST be the reply to 'status', followed by the 2 flushed alerts in FIFO order
    assert.ok(
      whatsappApiCalls[0].payload.text.body.includes('Sidus ERP Deadlines Status'),
      '1st message must be the reply to status command'
    );
    assert.ok(
      whatsappApiCalls[1].payload.text.body.includes('URGENT: Assignment Due Soon'),
      '2nd message must be flushed MISSING_FILE alert'
    );
    assert.ok(
      whatsappApiCalls[2].payload.text.body.includes('ERP Deadline Alert'),
      '3rd message must be flushed UPCOMING_DEADLINE alert'
    );

    const remainingQueued = await db.getPendingQueuedWhatsAppAlerts();
    assert.strictEqual(remainingQueued.length, 0, 'Queued alerts table must have 0 PENDING rows after flush');

    const waSentAfterFlush = await db.hasAlertBeenSent('cs210_lab_lab_5', 'WHATSAPP', 'MISSING_FILE', 6);
    assert.strictEqual(waSentAfterFlush, true, 'WHATSAPP alert must be marked sent in alerts_sent after flush');
    origConsoleLog('✅ Test 4 Passed: Inbound command opened window, replied first, and flushed all queued alerts FIFO.\n');

    // ------------------------------------------------------------------
    // Test 5: Orchestrator Cycle Summary Mirrors to Telegram
    // ------------------------------------------------------------------
    origConsoleLog('Test 5: Verification of orchestrator cycle summary mirroring to Telegram...');
    const beforeTgCount = telegramCalls.length;
    await orchestrator.sendTelegramCycleSummary({
      pendingCount: 2,
      executedActions: [
        { action: 'NOTIFICATION', assignmentId: 'cs210_lab_lab_5' },
        { action: 'ONLINE_DEADLINE_ALERTS', count: 1 },
      ],
      assistantSummary: 'Urgent alerts sent.',
    });
    assert.strictEqual(telegramCalls.length, beforeTgCount + 1, 'Cycle summary should be delivered to Telegram');
    assert.ok(
      telegramCalls[telegramCalls.length - 1].text.includes('Sidus Agent Cycle Summary'),
      'Telegram summary should contain cycle summary heading'
    );
    origConsoleLog('✅ Test 5 Passed: Cycle summary delivered cleanly to Telegram.\n');

    origConsoleLog('🎉 All WhatsApp 24h Window & Telegram Mirroring Tests Passed Successfully!');
  } finally {
    axios.post = origAxiosPost;
    telegramBot.sendTelegramMessage = origSendTelegram;
    console.error = origConsoleError;
    console.log = origConsoleLog;

    Object.assign(config.whatsapp, origWaConfig);
    if (origTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = origTgToken;
    if (origTgChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = origTgChat;

    await db.closeDb();
    if (fs.existsSync(tempDbPath)) {
      fs.unlinkSync(tempDbPath);
    }
  }
}

runTests().catch((err) => {
  console.error('❌ Test Failure:', err);
  process.exit(1);
});
