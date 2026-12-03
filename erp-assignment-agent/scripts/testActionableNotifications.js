/**
 * Test Suite: Actionable Notifications Only (Log-Only Cycle Summaries,
 * New Assignment Upload Alerts, & Milestone Key Deduplication)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_actionable_alerts_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const erp = require('../src/browser/erpAutomation');
const scanner = require('../src/scanner/folderScanner');
const notifier = require('../src/notifications/notifier');
const telegramBot = require('../src/services/telegramBot');
const orchestrator = require('../src/agent/orchestrator');

async function runTests() {
  console.log('🧪 Starting Actionable Notifications & Deduplication Tests...\n');

  if (fs.existsSync(tempDbPath)) {
    fs.unlinkSync(tempDbPath);
  }

  await db.closeDb();
  await db.initDb(tempDbPath);

  const origWaConfig = { ...config.whatsapp };
  const origGroqKey = config.groq.apiKey;
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origTgChat = process.env.TELEGRAM_CHAT_ID;
  const origAxiosPost = axios.post;
  const origScrape = erp.scrapeDeadlines;
  const origScanFolder = scanner.scanAssignmentsFolder;
  const origSendTg = telegramBot.sendTelegramMessage;

  config.whatsapp.apiToken = 'test_wa_token';
  config.whatsapp.phoneNumberId = '1234567890';
  config.whatsapp.recipientPhone = '916309049745';
  config.groq.apiKey = ''; // Exercise heuristic path cleanly without external LLM network calls
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN';
  process.env.TELEGRAM_CHAT_ID = '987654321';

  const whatsappMessages = [];
  const telegramMessages = [];

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      whatsappMessages.push(payload?.text?.body || '');
      return { data: { messages: [{ id: `wamid.TEST_${whatsappMessages.length}` }] } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  telegramBot.sendTelegramMessage = async (text) => {
    telegramMessages.push(text);
    return { success: true, messageId: telegramMessages.length };
  };

  scanner.scanAssignmentsFolder = async () => [];

  try {
    // ------------------------------------------------------------------
    // Test 1: Fresh-Container Initial Boot Does NOT Spam NEW_ASSIGNMENT Alerts
    // ------------------------------------------------------------------
    console.log('Test 1: Verification of fresh-container boot suppressing NEW_ASSIGNMENT spam...');
    const future40h = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();

    erp.scrapeDeadlines = async () => {
      await db.upsertDeadline({
        assignmentId: 'cs210_lab_initial_1',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Lab Report 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        dueDate: future40h,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    await orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });

    assert.strictEqual(telegramMessages.length, 0, 'Fresh boot must NOT spam Telegram with existing assignments or cycle summaries');
    assert.strictEqual(whatsappMessages.length, 0, 'Fresh boot must NOT spam WhatsApp with existing assignments or cycle summaries');
    console.log('✅ Test 1 Passed: Fresh boot seeded SQLite silently without chat spam.\n');

    // ------------------------------------------------------------------
    // Test 2: Faculty Uploads New Assignment in Regular Cycle -> Notify ONCE
    // ------------------------------------------------------------------
    console.log('Test 2: Verification of one-time NEW_ASSIGNMENT notification on regular scheduled cycle...');
    erp.scrapeDeadlines = async () => {
      await db.upsertDeadline({
        assignmentId: 'cs210_lab_initial_1',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Lab Report 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        dueDate: future40h,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
      await db.upsertDeadline({
        assignmentId: 'ds201_quiz_new_7',
        subject: 'DS201 - Foundations of Data Science',
        title: 'Module 7 Quiz (QUIZ)',
        description: 'Type: QUIZ',
        dueDate: future40h,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    await orchestrator.runAgentCycle({ dryRun: false });

    assert.strictEqual(telegramMessages.length, 1, 'Should send exactly 1 Telegram message for the newly uploaded assignment');
    assert.strictEqual(whatsappMessages.length, 1, 'Should send exactly 1 WhatsApp message for the newly uploaded assignment');
    assert.ok(telegramMessages[0].includes('New Assignment Uploaded'), 'Telegram message must show New Assignment Uploaded');
    assert.ok(telegramMessages[0].includes('DS201') && telegramMessages[0].includes('QUIZ'), 'Must include Subject and Type');
    assert.ok(
      !(await db.hasMilestoneAlertBeenSent('cs210_lab_initial_1', 'NEW_ASSIGNMENT')),
      'Initial assignment should NOT be marked as newly uploaded'
    );
    assert.ok(
      await db.hasMilestoneAlertBeenSent('ds201_quiz_new_7', 'NEW_ASSIGNMENT'),
      'alerts_sent must record NEW_ASSIGNMENT for ds201_quiz_new_7'
    );

    // Run another cycle immediately -> ZERO messages (no repeated NEW_ASSIGNMENT, no cycle summary)
    await orchestrator.runAgentCycle({ dryRun: false });
    assert.strictEqual(telegramMessages.length, 1, 'Second cycle must NOT resend NEW_ASSIGNMENT or cycle summary');
    assert.strictEqual(whatsappMessages.length, 1, 'Second cycle must NOT resend NEW_ASSIGNMENT or cycle summary');
    console.log('✅ Test 2 Passed: Faculty upload notified once across Telegram & WhatsApp, never repeated.\n');

    // ------------------------------------------------------------------
    // Test 3: Distinct Urgency Milestones (24h, 6h, 1h, <=15m) Keyed by (assignment_id, milestone_key)
    // ------------------------------------------------------------------
    console.log('Test 3: Verification of milestone boundaries (24h, 6h, 1h, <=15m) & deduplication...');
    const now = Date.now();
    assert.strictEqual(notifier.getDeadlineMilestone(new Date(now + 30 * 60 * 60 * 1000).toISOString(), now), null);
    assert.strictEqual(notifier.getDeadlineMilestone(new Date(now + 12 * 60 * 60 * 1000).toISOString(), now).key, 'DUE_24H');
    assert.strictEqual(notifier.getDeadlineMilestone(new Date(now + 4 * 60 * 60 * 1000).toISOString(), now).key, 'DUE_6H');
    assert.strictEqual(notifier.getDeadlineMilestone(new Date(now + 45 * 60 * 1000).toISOString(), now).key, 'DUE_1H');
    assert.strictEqual(notifier.getDeadlineMilestone(new Date(now + 12 * 60 * 1000).toISOString(), now).key, 'DUE_NOW');
    assert.strictEqual(notifier.getDeadlineMilestone(new Date(now - 5 * 60 * 1000).toISOString(), now), null);

    // Move ds201_quiz_new_7 to 12 minutes left (exact <=15m due window) and run DB check twice
    await db.upsertDeadline({
      assignmentId: 'ds201_quiz_new_7',
      subject: 'DS201 - Foundations of Data Science',
      title: 'Module 7 Quiz (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: new Date(Date.now() + 12 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    await orchestrator.checkDeadlineMilestonesFromDb();
    assert.strictEqual(telegramMessages.length, 2, 'Exact <=15m window must fire Telegram alert once');
    assert.strictEqual(whatsappMessages.length, 2, 'Exact <=15m window must fire WhatsApp alert once');
    assert.ok(telegramMessages[1].includes('FINAL DUE WINDOW'), 'Exact <=15m alert must highlight FINAL DUE WINDOW');
    assert.ok(
      await db.hasMilestoneAlertBeenSent('ds201_quiz_new_7', 'DUE_NOW'),
      'alerts_sent must record (ds201_quiz_new_7, DUE_NOW)'
    );

    // Re-running milestone check again must skip DUE_NOW completely
    await orchestrator.checkDeadlineMilestonesFromDb();
    assert.strictEqual(telegramMessages.length, 2, 'Repeated check must NOT re-send DUE_NOW');
    assert.strictEqual(whatsappMessages.length, 2, 'Repeated check must NOT re-send DUE_NOW');
    console.log('✅ Test 3 Passed: Milestones triggered once per key (DUE_NOW) without repeating.\n');

    // ------------------------------------------------------------------
    // Test 4: One-Time MISSING_FILE_WARNING Deduplication
    // ------------------------------------------------------------------
    console.log('Test 4: Verification of permanent one-time MISSING_FILE_WARNING...');
    await db.upsertDeadline({
      assignmentId: 'cs209_lab_5_due_soon',
      subject: 'CS209 - Advanced Data Structures',
      title: 'Lab Report 5 (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      dueDate: new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    const labAsgt = await db.getDeadlineById('cs209_lab_5_due_soon');
    await notifier.notifyMissingFileWarning(labAsgt);
    await notifier.notifyMissingFileWarning(labAsgt);

    assert.strictEqual(telegramMessages.length, 3, 'MISSING_FILE_WARNING must send only once even if invoked twice');
    assert.strictEqual(whatsappMessages.length, 3, 'MISSING_FILE_WARNING must send only once on WhatsApp');
    assert.ok(
      await db.hasMilestoneAlertBeenSent('cs209_lab_5_due_soon', 'MISSING_FILE_WARNING'),
      'alerts_sent must record MISSING_FILE_WARNING'
    );
    console.log('✅ Test 4 Passed: MISSING_FILE_WARNING sent strictly once.\n');

    // ------------------------------------------------------------------
    // Test 5: Sidus End Date Parsing (30 Nov 2026 Start + 3 Dec 2026 End -> 2026-12-03, NOT 2026-12-06)
    // ------------------------------------------------------------------
    console.log('Test 5: Verification of Sidus Start Date / End Date column extraction...');
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => {
      warnings.push(args.join(' '));
      origWarn.apply(console, args);
    };

    try {
      const parsedTwoDates = erp.parseSidusRowDates(
        ['Lab Report 5\nFILE UPLOAD', 'Backend\nCS210', '30 Nov 2026', '3 Dec 2026', '100', 'Ongoing', 'Open'],
        'Lab Report 5'
      );

      assert.strictEqual(parsedTwoDates.startDateStr, '30 Nov 2026', 'Should detect Start Date 30 Nov 2026');
      assert.strictEqual(parsedTwoDates.endDateStr, '3 Dec 2026', 'Should select second/last End Date 3 Dec 2026');
      assert.strictEqual(parsedTwoDates.dueDateOnly, '2026-12-03', 'Must parse 3 Dec 2026 strictly as 2026-12-03 (never 2026-12-06)');
      assert.ok(parsedTwoDates.isoDueDate.startsWith('2026-12-03'), `ISO dueDate must be 2026-12-03, got ${parsedTwoDates.isoDueDate}`);
      assert.strictEqual(warnings.length, 0, 'Should NOT warn when >= 2 dates exist in row');

      // Also verify row extraction via lightweight Playwright locator stub
      const mockRowCells = ['Quiz 8\nQUIZ', 'Linear Algebra\nMA113', '30 Nov 2026', '3 Dec 2026', '20', 'Ongoing', 'Open'];
      const mockPage = {
        locator: () => ({
          count: async () => 1,
          nth: () => ({
            locator: () => ({
              count: async () => mockRowCells.length,
              nth: (idx) => ({
                innerText: async () => mockRowCells[idx],
                locator: () => ({ first: () => ({ count: async () => 0 }) }),
              }),
            }),
          }),
        }),
      };
      const extractedRows = await erp.extractTableRowsOnCurrentTab(
        mockPage,
        'Theory',
        'https://www.sidus.net/modules/assessments/assessments',
        0
      );
      assert.strictEqual(extractedRows.length, 1);
      assert.strictEqual(extractedRows[0].dueDateOnly, '2026-12-03', 'Extracted table row dueDateOnly must be 2026-12-03');

      // Upsert parsed Sidus row into SQLite and confirm stored date is 2026-12-03
      const upsert1 = await db.upsertDeadline(extractedRows[0]);
      assert.strictEqual(upsert1.isNew, true);
      assert.strictEqual(upsert1.dueDateChanged, false);
      const savedRow = await db.getDeadlineById(extractedRows[0].assignmentId);
      assert.ok(savedRow.due_date.startsWith('2026-12-03'), `SQLite due_date must be 2026-12-03, got ${savedRow.due_date}`);

      // Verify warning logged when fewer than two dates exist
      erp.parseSidusRowDates(['Quiz X\nQUIZ', 'Subject\nCS101', '30 Nov 2026', 'Ongoing'], 'Single Date Row');
      assert.ok(
        warnings.some((w) => w.includes('fewer than two dates')),
        'Must log warning when row has fewer than two dates'
      );
    } finally {
      console.warn = origWarn;
    }
    console.log('✅ Test 5 Passed: Sidus Start 30 Nov / End 3 Dec parses strictly to 2026-12-03 and saves to SQLite.\n');

    // ------------------------------------------------------------------
    // Test 6: upsertDeadline Overwrites Existing Rows & DEADLINE_UPDATED Flow
    // ------------------------------------------------------------------
    console.log('Test 6: Verification of upsertDeadline overwrite & DEADLINE_UPDATED alert (clearing old milestones)...');
    const extendedIso = new Date(Date.now() + 96 * 60 * 60 * 1000).toISOString();

    // Mark ma113_theory_quiz_8 submitted first, then confirm ON CONFLICT overwrites title, due_date, status
    await db.markDeadlineSubmitted('ma113_theory_quiz_8', 'submitted.pdf');
    const overwriteRes = await db.upsertDeadline({
      assignmentId: 'ma113_theory_quiz_8',
      subject: 'MA113 - Linear Algebra',
      title: 'Quiz 8 Extended (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: extendedIso,
      status: 'PENDING',
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });
    assert.strictEqual(overwriteRes.isNew, false);
    assert.strictEqual(overwriteRes.dueDateChanged, true);
    const reloaded = await db.getDeadlineById('ma113_theory_quiz_8');
    assert.strictEqual(reloaded.status, 'PENDING', 'ON CONFLICT must overwrite status');
    assert.strictEqual(reloaded.title, 'Quiz 8 Extended (QUIZ)', 'ON CONFLICT must overwrite title');
    assert.strictEqual(reloaded.due_date, extendedIso, 'ON CONFLICT must overwrite due_date');

    // Now test orchestrator DEADLINE_UPDATED on ds201_quiz_new_7 (which had DUE_NOW in Test 3)
    const msgCountBeforeUpdate = telegramMessages.length;
    const newExtendedDueForQuiz7 = new Date(Date.now() + 80 * 60 * 60 * 1000).toISOString();

    erp.scrapeDeadlines = async () => {
      await db.upsertDeadline({
        assignmentId: 'ds201_quiz_new_7',
        subject: 'DS201 - Foundations of Data Science',
        title: 'Module 7 Quiz (QUIZ)',
        description: 'Type: QUIZ',
        dueDate: newExtendedDueForQuiz7,
        status: 'PENDING',
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };

    await orchestrator.runAgentCycle({ dryRun: false });

    assert.strictEqual(telegramMessages.length, msgCountBeforeUpdate + 1, 'DEADLINE_UPDATED must notify Telegram once');
    assert.strictEqual(whatsappMessages.length, msgCountBeforeUpdate + 1, 'DEADLINE_UPDATED must notify WhatsApp once');
    assert.ok(
      telegramMessages[telegramMessages.length - 1].includes('Assignment Deadline Updated'),
      'Telegram update alert must show Assignment Deadline Updated'
    );
    assert.ok(
      await db.hasMilestoneAlertBeenSent('ds201_quiz_new_7', 'DEADLINE_UPDATED'),
      'alerts_sent must record DEADLINE_UPDATED'
    );
    assert.strictEqual(
      await db.hasMilestoneAlertBeenSent('ds201_quiz_new_7', 'DUE_NOW'),
      false,
      'Old DUE_NOW time milestone must be cleared when deadline updates'
    );

    // Repeat cycle with unchanged new due date -> must NOT repeat DEADLINE_UPDATED
    await orchestrator.runAgentCycle({ dryRun: false });
    assert.strictEqual(telegramMessages.length, msgCountBeforeUpdate + 1, 'Subsequent scan must NOT repeat DEADLINE_UPDATED');
    assert.strictEqual(whatsappMessages.length, msgCountBeforeUpdate + 1, 'Subsequent scan must NOT repeat DEADLINE_UPDATED');
    console.log('✅ Test 6 Passed: upsertDeadline overwrites rows cleanly and DEADLINE_UPDATED clears old milestones.\n');

    console.log('🎉 All Actionable Notification & Milestone Deduplication Tests Passed!');
  } finally {
    axios.post = origAxiosPost;
    erp.scrapeDeadlines = origScrape;
    scanner.scanAssignmentsFolder = origScanFolder;
    telegramBot.sendTelegramMessage = origSendTg;

    Object.assign(config.whatsapp, origWaConfig);
    config.groq.apiKey = origGroqKey;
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
