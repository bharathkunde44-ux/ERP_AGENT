/**
 * Test Suite: Optimistic 24-Hour WhatsApp Service Window, Error 131047 Handling,
 * Queued Alerts Flush, Async Delivery Failure Logging, & Dual-Channel Cycle Summaries
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_wa_window_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const notifier = require('../src/notifications/notifier');
const telegramBot = require('../src/services/telegramBot');
const { handleWebhookPayload } = require('../src/webhook/whatsappServer');
const orchestrator = require('../src/agent/orchestrator');

async function runTests() {
  console.log('🧪 Starting Optimistic WhatsApp 24h Window & Cycle Summary Tests...\n');

  if (fs.existsSync(tempDbPath)) {
    fs.unlinkSync(tempDbPath);
  }

  await db.closeDb();
  await db.initDb(tempDbPath);

  const origWaConfig = { ...config.whatsapp };
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origTgChat = process.env.TELEGRAM_CHAT_ID;
  const origAxiosPost = axios.post;
  const origConsoleError = console.error;
  const origConsoleLog = console.log;
  const origConsoleWarn = console.warn;

  config.whatsapp.apiToken = 'test_wa_token';
  config.whatsapp.phoneNumberId = '1234567890';
  config.whatsapp.recipientPhone = '916309049745';
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN';
  process.env.TELEGRAM_CHAT_ID = '987654321';

  const whatsappApiCalls = [];
  const telegramCalls = [];
  const capturedErrors = [];
  const capturedLogs = [];
  let simulate131047Next = false;

  const origSendTelegram = telegramBot.sendTelegramMessage;
  telegramBot.sendTelegramMessage = async (text, options = {}) => {
    telegramCalls.push({ chatId: process.env.TELEGRAM_CHAT_ID, text, options });
    return { success: true, messageId: telegramCalls.length };
  };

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
      whatsappApiCalls.push({ url, payload });
      return { data: { messages: [{ id: `wamid.MOCK_${whatsappApiCalls.length}` }] } };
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
  console.warn = (...args) => {
    capturedLogs.push(args.join(' '));
    origConsoleWarn.apply(console, args);
  };

  try {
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
    // Test 1: Optimistic Delivery When last_whatsapp_inbound_at is NULL (Fresh Render Restart)
    // ------------------------------------------------------------------
    origConsoleLog('Test 1: Verification of optimistic WhatsApp delivery when last_whatsapp_inbound_at is null...');
    assert.strictEqual(await db.getLastWhatsAppInboundAt(), null);
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), true, 'Must return true optimistically when inbound is null');

    const optRes = await notifier.sendWhatsAppMessage({
      textMessage: 'Optimistic fresh-restart alert!',
      assignmentId: 'cs210_lab_lab_5',
      alertType: 'UPCOMING_DEADLINE',
    });

    assert.strictEqual(optRes.success, true, 'Optimistic alert should attempt and succeed immediately');
    assert.strictEqual(whatsappApiCalls.length, 1, 'Should have called Meta API immediately without queuing');
    assert.strictEqual((await db.getPendingQueuedWhatsAppAlerts()).length, 0, 'Queue should remain empty on success');
    whatsappApiCalls.length = 0;
    origConsoleLog('✅ Test 1 Passed: Optimistic delivery sent immediately on fresh DB.\n');

    // ------------------------------------------------------------------
    // Test 2: Synchronous Meta Error 131047 Queues Alert & Closes Window
    // ------------------------------------------------------------------
    origConsoleLog('Test 2: Verification of synchronous Meta Error 131047 queuing & closing window...');
    simulate131047Next = true;
    await notifier.notifyMissingFileWarning(missingAsgt);

    assert.strictEqual(whatsappApiCalls.length, 0, 'Error 131047 rejection must not count as sent');
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), false, 'Error 131047 must mark 24h window closed');

    const waSentAfter131047 = await db.hasAlertBeenSent('cs210_lab_lab_5', 'WHATSAPP', 'MISSING_FILE', 6);
    assert.strictEqual(waSentAfter131047, false, 'Must NOT record WHATSAPP alert in alerts_sent on 131047 queue');

    const tgSentAfter131047 = await db.hasAlertBeenSent('cs210_lab_lab_5', 'TELEGRAM', 'MISSING_FILE', 6);
    assert.strictEqual(tgSentAfter131047, true, 'Telegram MUST still deliver immediately on 131047');

    let queued = await db.getPendingQueuedWhatsAppAlerts();
    assert.strictEqual(queued.length, 1, 'Rejected 131047 alert should be queued');
    origConsoleLog('✅ Test 2 Passed: Error 131047 queued alert, closed window, and mirrored to Telegram.\n');

    // ------------------------------------------------------------------
    // Test 3: Recorded Expired Window (>= 24h) + Queue Deduplication + Urgent Online Reminder
    // ------------------------------------------------------------------
    origConsoleLog('Test 3: Verification of expired 24h timestamp (>= 24h), queue deduplication & online reminder...');
    const twentyFiveHoursAgo = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await db.setLastWhatsAppInboundAt(twentyFiveHoursAgo);
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), false, '25h old inbound timestamp must be closed');

    await notifier.notifyMissingFileWarning(missingAsgt); // Deduplicates existing MISSING_FILE row
    await notifier.notifyUpcomingDeadline(quizAsgt, { filename: 'Online Portal Activity (Complete directly on Sidus)' });

    assert.strictEqual(whatsappApiCalls.length, 0, 'Must NOT call WhatsApp API when window >= 24h old');
    assert.ok(
      capturedLogs.some((l) => l.includes('[WhatsApp] 24h window closed; alert queued for next inbound message')),
      'Must log exact 24h window closed message'
    );
    queued = await db.getPendingQueuedWhatsAppAlerts();
    assert.strictEqual(queued.length, 2, 'Should have 2 distinct queued alerts (MISSING_FILE + UPCOMING_DEADLINE)');
    origConsoleLog('✅ Test 3 Passed: Expired timestamp closed, queue deduplicated, Telegram mirrored.\n');

    // ------------------------------------------------------------------
    // Test 4: Async Meta Delivery Failure Status Logging (Error 131047)
    // ------------------------------------------------------------------
    origConsoleLog('Test 4: Verification of POST /webhook statuses[] Error 131047 logging & window close...');
    // Simulate optimistic state before async 131047 arrives
    await db.setLastWhatsAppInboundAt(new Date(Date.now() - 60 * 1000).toISOString());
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
                    timestamp: String(Math.floor(Date.now() / 1000)),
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
      'Must log exact async delivery failure format'
    );
    assert.strictEqual(await notifier.isWhatsAppWindowOpen(), false, 'Async 131047 status must mark window closed');
    origConsoleLog('✅ Test 4 Passed: Async 131047 logged & window closed cleanly.\n');

    // ------------------------------------------------------------------
    // Test 5: Inbound Student Command Opens Window & Flushes Queued Alerts After Reply
    // ------------------------------------------------------------------
    origConsoleLog('Test 5: Verification of inbound command opening window & flushing queued alerts...');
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
    assert.strictEqual(whatsappApiCalls.length, 3, 'Expected 1 status reply + 2 flushed alerts');
    assert.ok(whatsappApiCalls[0].payload.text.body.includes('Sidus ERP Deadlines Status'));
    assert.ok(whatsappApiCalls[1].payload.text.body.includes('URGENT: Assignment Due Soon'));
    assert.ok(whatsappApiCalls[2].payload.text.body.includes('ERP Deadline Alert'));
    assert.strictEqual((await db.getPendingQueuedWhatsAppAlerts()).length, 0);
    origConsoleLog('✅ Test 5 Passed: Inbound command opened window, replied first, and flushed FIFO.\n');

    // ------------------------------------------------------------------
    // Test 6: Dual-Channel Cycle Summary (WhatsApp + Telegram)
    // ------------------------------------------------------------------
    origConsoleLog('Test 6: Verification of dual-channel Sidus Agent Cycle Summary (WhatsApp & Telegram)...');
    const waBefore = whatsappApiCalls.length;
    const tgBefore = telegramCalls.length;

    await orchestrator.sendCycleSummaries({
      pendingCount: 2,
      executedActions: [
        { action: 'NOTIFICATION', assignmentId: 'cs210_lab_lab_5' },
        { action: 'ONLINE_DEADLINE_ALERTS', count: 1 },
      ],
      assistantSummary: 'Urgent alerts sent.',
    });

    assert.strictEqual(telegramCalls.length, tgBefore + 1, 'Cycle summary must send to Telegram');
    assert.strictEqual(whatsappApiCalls.length, waBefore + 1, 'Cycle summary must send to WhatsApp when window open');
    assert.ok(telegramCalls[telegramCalls.length - 1].text.includes('Sidus Agent Cycle Summary'));
    assert.ok(whatsappApiCalls[whatsappApiCalls.length - 1].payload.text.body.includes('Sidus Agent Cycle Summary'));

    // Also verify cycle summary queues cleanly if WhatsApp window is closed
    await db.setLastWhatsAppInboundAt(twentyFiveHoursAgo);
    await orchestrator.sendCycleSummaries({
      pendingCount: 2,
      executedActions: [{ action: 'NOTIFICATION', assignmentId: 'cs210_lab_lab_5' }],
      assistantSummary: 'Queued cycle summary test.',
    });
    assert.strictEqual(telegramCalls.length, tgBefore + 2, 'Telegram must still send cycle summary when WA closed');
    assert.strictEqual(whatsappApiCalls.length, waBefore + 1, 'WhatsApp must queue summary when window closed');
    const summaryQueued = await db.getPendingQueuedWhatsAppAlerts();
    assert.ok(
      summaryQueued.some((q) => q.alert_type === 'CYCLE_SUMMARY' && q.message.includes('Sidus Agent Cycle Summary')),
      'Cycle summary must be queued in queued_whatsapp_alerts when window closed'
    );
    origConsoleLog('✅ Test 6 Passed: Cycle summaries sent to both Telegram & WhatsApp using window/queue logic.\n');

    origConsoleLog('🎉 All Optimistic WhatsApp 24h Window & Cycle Summary Tests Passed!');
  } finally {
    axios.post = origAxiosPost;
    telegramBot.sendTelegramMessage = origSendTelegram;
    console.error = origConsoleError;
    console.log = origConsoleLog;
    console.warn = origConsoleWarn;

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
