/**
 * Test Suite: Sidus Table Date Parsing, Opens Exclusion, 11:59 PM IST Normalization,
 * Database Milestone Reset on Shift Forward, & Future opens_at Alert Suppression
 */

const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_scraper_dates_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const erp = require('../src/browser/erpAutomation');
const notifier = require('../src/notifications/notifier');
const orchestrator = require('../src/agent/orchestrator');
const telegramBot = require('../src/services/telegramBot');

async function runTests() {
  console.log('🧪 Starting Sidus Scraper Dates & opens_at Guard Tests...\n');

  if (fs.existsSync(tempDbPath)) {
    fs.unlinkSync(tempDbPath);
  }

  await db.closeDb();
  await db.initDb(tempDbPath);

  const origWaConfig = { ...config.whatsapp };
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origTgChat = process.env.TELEGRAM_CHAT_ID;
  const origAxiosPost = axios.post;
  const origSendTg = telegramBot.sendTelegramMessage;

  config.whatsapp.apiToken = 'test_wa_token';
  config.whatsapp.phoneNumberId = '1234567890';
  config.whatsapp.recipientPhone = '916309049745';
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN';
  process.env.TELEGRAM_CHAT_ID = '987654321';

  const sentTelegram = [];
  const sentWhatsApp = [];

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      sentWhatsApp.push(payload?.text?.body || '');
      return { data: { messages: [{ id: `wamid.DATE_TEST_${sentWhatsApp.length}` }] } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  telegramBot.sendTelegramMessage = async (text) => {
    sentTelegram.push(text);
    return { success: true, messageId: sentTelegram.length };
  };

  try {
    // ------------------------------------------------------------------
    // Test 1: Row with 5 Dec 2026, 9 Dec 2026, and Opens 5 Dec 2026, 05:00 pm
    // ------------------------------------------------------------------
    console.log('Test 1: Verification of Opens exclusion & Due Date 2026-12-09T23:59:59+05:30...');
    const rowCells = [
      'Module Quiz 5\nQUIZ',
      'Backend Development\nCS210',
      '5 Dec 2026',
      '9 Dec 2026',
      '20',
      'Ongoing',
      'Opens 5 Dec 2026, 05:00 pm',
    ];

    const parsed = erp.parseSidusRowDates(rowCells, 'Module Quiz 5');
    assert.strictEqual(parsed.startDateStr, '5 Dec 2026', 'Start Date column must be 5 Dec 2026');
    assert.strictEqual(parsed.endDateStr, '9 Dec 2026', 'Due Date column must be 9 Dec 2026 (ignoring Opens text)');
    assert.strictEqual(parsed.dueDateOnly, '2026-12-09');
    assert.strictEqual(
      parsed.isoDueDate,
      '2026-12-09T23:59:59+05:30',
      `due_date must normalize to 2026-12-09T23:59:59+05:30 (not 2026-12-05), got ${parsed.isoDueDate}`
    );
    assert.strictEqual(
      parsed.opensAt,
      '2026-12-05T17:00:00+05:30',
      `opens_at must parse 5 Dec 2026, 05:00 pm to 2026-12-05T17:00:00+05:30, got ${parsed.opensAt}`
    );

    // Also test combined single-line format with pipe separators
    const combinedRow = ['Quiz 5 | 5 Dec 2026 | 9 Dec 2026 | Opens 5 Dec 2026, 05:00 pm'];
    const parsedCombined = erp.parseSidusRowDates(combinedRow, 'Combined Row Quiz 5');
    assert.strictEqual(
      parsedCombined.isoDueDate,
      '2026-12-09T23:59:59+05:30',
      'Combined row format must still extract 2026-12-09T23:59:59+05:30'
    );
    assert.strictEqual(parsedCombined.opensAt, '2026-12-05T17:00:00+05:30');

    // Also verify end-to-end row extraction through extractTableRowsOnCurrentTab
    const mockPage = {
      locator: () => ({
        count: async () => 1,
        nth: () => ({
          locator: () => ({
            count: async () => rowCells.length,
            nth: (idx) => ({
              innerText: async () => rowCells[idx],
              locator: () => ({ first: () => ({ count: async () => 0 }) }),
            }),
          }),
        }),
      }),
    };
    const extracted = await erp.extractTableRowsOnCurrentTab(
      mockPage,
      'Theory',
      'https://www.sidus.net/modules/assessments/assessments',
      0
    );
    assert.strictEqual(extracted.length, 1);
    assert.strictEqual(extracted[0].dueDate, '2026-12-09T23:59:59+05:30');
    assert.strictEqual(extracted[0].opensAt, '2026-12-05T17:00:00+05:30');
    console.log('✅ Test 1 Passed: Extracted 2026-12-09T23:59:59+05:30 and opens_at 2026-12-05T17:00:00+05:30.\n');

    // ------------------------------------------------------------------
    // Test 2: upsertDeadline Resets Prior False DUE_* Milestones When due_date Shifts
    // ------------------------------------------------------------------
    console.log('Test 2: Verification of milestone reset when upsertDeadline updates due_date (2026-12-05 -> 2026-12-09)...');
    const id = 'cs210_theory_module_quiz_5';
    await db.upsertDeadline({
      assignmentId: id,
      subject: 'CS210 - Backend Development',
      title: 'Module Quiz 5 (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: '2026-12-05T06:00:00.000Z',
      opensAt: '2026-12-05T17:00:00+05:30',
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    // Seed false premature milestone rows as if bug had previously fired them
    await db.recordAlert(id, 'TELEGRAM', 'DUE_24H', '987654321', 'false 24h alert', 'DUE_24H');
    await db.recordAlert(id, 'TELEGRAM', 'DUE_6H', '987654321', 'false 6h alert', 'DUE_6H');
    await db.recordAlert(id, 'TELEGRAM', 'DUE_1H', '987654321', 'false 1h alert', 'DUE_1H');
    await db.recordAlert(id, 'TELEGRAM', 'DUE_NOW', '987654321', 'false due_now alert', 'DUE_NOW');
    await db.recordAlert(id, 'TELEGRAM', 'NEW_ASSIGNMENT', '987654321', 'initial upload alert', 'NEW_ASSIGNMENT');

    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'DUE_24H'), true);
    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'DUE_NOW'), true);

    // Fix due_date via upsertDeadline (moving from 2026-12-05 to 2026-12-09T23:59:59+05:30)
    const updateRes = await db.upsertDeadline(extracted[0]);
    assert.strictEqual(updateRes.isNew, false);
    assert.strictEqual(updateRes.dueDateChanged, true);

    const dbRow = await db.getDeadlineById(id);
    assert.strictEqual(dbRow.due_date, '2026-12-09T23:59:59+05:30', 'DB due_date must overwrite to 2026-12-09T23:59:59+05:30');
    assert.strictEqual(dbRow.opens_at, '2026-12-05T17:00:00+05:30', 'DB opens_at must persist');

    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'DUE_24H'), false, 'False DUE_24H must be deleted');
    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'DUE_6H'), false, 'False DUE_6H must be deleted');
    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'DUE_1H'), false, 'False DUE_1H must be deleted');
    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'DUE_NOW'), false, 'False DUE_NOW must be deleted');
    assert.strictEqual(await db.hasMilestoneAlertBeenSent(id, 'NEW_ASSIGNMENT'), true, 'NEW_ASSIGNMENT must remain intact');
    console.log('✅ Test 2 Passed: Corrected due_date cleared all premature DUE_* milestones while keeping NEW_ASSIGNMENT.\n');

    // ------------------------------------------------------------------
    // Test 3: Suppress DUE_24H / DUE_6H / DUE_1H While opens_at Is Still In Future
    // ------------------------------------------------------------------
    console.log('Test 3: Verification of opens_at future guard suppressing premature DUE_* alerts...');
    const futureOpenIso = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
    const soonDueIso = new Date(Date.now() + 20 * 60 * 60 * 1000).toISOString(); // Inside <=24h window

    await db.upsertDeadline({
      assignmentId: 'future_open_quiz',
      subject: 'EC201 - English',
      title: 'Opening Soon Quiz (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: soonDueIso,
      opensAt: futureOpenIso,
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    const futureRow = await db.getDeadlineById('future_open_quiz');
    const sentWhileUnopened = await orchestrator.checkAndNotifyDeadlineMilestones([futureRow]);
    const directRes = await notifier.notifyUpcomingDeadline(futureRow, null, { milestoneKey: 'DUE_24H' });

    assert.strictEqual(sentWhileUnopened, 0, 'Must NOT fire DUE_24H when opens_at is still in future');
    assert.strictEqual(directRes.skipped, true);
    assert.strictEqual(directRes.reason, 'OPENS_IN_FUTURE');
    assert.strictEqual(sentTelegram.length, 0);
    assert.strictEqual(sentWhatsApp.length, 0);

    // Move opens_at into the past -> genuine DUE_24H fires cleanly
    await db.upsertDeadline({
      assignmentId: 'future_open_quiz',
      subject: 'EC201 - English',
      title: 'Opening Soon Quiz (QUIZ)',
      description: 'Type: QUIZ',
      dueDate: soonDueIso,
      opensAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    });

    const openedRow = await db.getDeadlineById('future_open_quiz');
    const sentAfterOpen = await orchestrator.checkAndNotifyDeadlineMilestones([openedRow]);
    assert.strictEqual(sentAfterOpen, 1, 'Genuine DUE_24H alert must fire once opens_at has passed');
    assert.strictEqual(sentTelegram.length, 1);
    assert.strictEqual(sentWhatsApp.length, 1);
    assert.strictEqual(await db.hasMilestoneAlertBeenSent('future_open_quiz', 'DUE_24H'), true);
    console.log('✅ Test 3 Passed: Unopened assessment suppressed DUE_24H and fired once opens_at passed.\n');

    // ------------------------------------------------------------------
    // Test 4: Playwright Network JSON Interception & 23:59:59+05:30 IST Lock
    // ------------------------------------------------------------------
    console.log('Test 4: Verification of Playwright response JSON interception & date-only 23:59:59+05:30 lock...');
    assert.strictEqual(
      erp.normalizeDateValue('2026-12-09', { isEndDate: true }),
      '2026-12-09T23:59:59+05:30',
      'Date-only string must lock strictly to 23:59:59+05:30'
    );
    assert.strictEqual(
      erp.normalizeDateValue('9 Dec 2026', { isEndDate: true }),
      '2026-12-09T23:59:59+05:30',
      'Calendar date without time must lock strictly to 23:59:59+05:30'
    );

    const emitterPage = new EventEmitter();
    let inTableView = false;
    const apiBackedRowCells = [
      'API Intercepted Quiz\nQUIZ',
      'Backend Development\nCS210',
      '5 Dec 2026',
      '9 Dec 2026',
      '20',
      'Ongoing',
      'Opens 5 Dec 2026, 05:00 pm',
    ];
    emitterPage.url = () => 'https://www.sidus.net/modules/assessments/assessments';
    emitterPage.goto = async () => {
      emitterPage.emit('response', {
        url: () => 'https://www.sidus.net/api/assessments/list',
        status: () => 200,
        headers: () => ({ 'content-type': 'application/json' }),
        json: async () => ({
          data: [
            {
              id: 'assess_991',
              title: 'API Intercepted Quiz',
              subject_code: 'CS210',
              opens_at: '2026-12-05T11:30:00.000Z', // 17:00:00+05:30
              due_date: '2026-12-09',               // date-only -> 2026-12-09T23:59:59+05:30
            },
          ],
        }),
      });
    };
    emitterPage.waitForTimeout = async () => {};
    emitterPage.waitForSelector = async () => {};
    emitterPage.evaluate = async () => {};
    emitterPage.screenshot = async () => {};
    emitterPage.context = () => ({ storageState: async () => {} });
    emitterPage.getByText = () => ({
      count: async () => (inTableView ? 0 : 1),
      nth: () => ({
        scrollIntoViewIfNeeded: async () => {},
        evaluate: async () => 'CS210 - Backend Development\n1\nOngoing\n2 Total',
        click: async () => { inTableView = true; },
      }),
    });
    emitterPage.locator = (selector) => {
      if (selector === 'table tbody tr') {
        return {
          count: async () => (inTableView ? 1 : 0),
          nth: () => ({
            locator: () => ({
              count: async () => apiBackedRowCells.length,
              nth: (idx) => ({
                innerText: async () => apiBackedRowCells[idx],
                locator: () => ({
                  first: () => ({
                    count: async () => (idx === 6 ? 1 : 0),
                    getAttribute: async () => '/assessments/assess_991',
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (String(selector).includes('chevron-left')) {
        return {
          count: async () => 1,
          nth: () => ({
            innerText: async () => '',
            click: async () => { inTableView = false; },
          }),
        };
      }
      // Tab locators
      return {
        filter: () => ({
          first: () => ({
            count: async () => 0,
          }),
        }),
      };
    };

    const scrapedViaApi = await erp.scrapeAssignments(emitterPage, 'https://www.sidus.net/modules/assessments/assessments');
    assert.strictEqual(emitterPage.listenerCount('response'), 0, 'response listener must be detached in finally');
    const interceptedItem = scrapedViaApi.find((d) => d.assignmentId.includes('api_intercepted_quiz'));
    assert(interceptedItem, 'Expected API-intercepted assessment row from scrapeAssignments');
    assert.strictEqual(interceptedItem.opensAt, '2026-12-05T17:00:00+05:30', 'UTC 11:30Z must normalize to 17:00:00+05:30');
    assert.strictEqual(interceptedItem.dueDate, '2026-12-09T23:59:59+05:30', 'API date-only due_date must lock to 23:59:59+05:30');
    console.log('✅ Test 4 Passed: Network JSON interception resolved exact IST opens_at & 23:59:59+05:30 due_date.\n');

    // ------------------------------------------------------------------
    // Test 5: Explicit <td> Column Mapping & Hard Date Sanity Invariant
    // ------------------------------------------------------------------
    console.log('Test 5: Verification of explicit <td> column mapping & dueDateMs > opensDateMs invariant...');
    // td[0] contains a misleading earlier date in the title; must NOT be picked over td[2]/td[3]
    const titleDateTrapRow = [
      'Midterm Review 1 Dec 2026\nQUIZ',
      'Backend Development\nCS210',
      '5 Dec 2026',
      '9 Dec 2026',
      '20',
      'Ongoing',
      'Opens 5 Dec 2026, 05:00 pm',
    ];
    const trapParsed = erp.parseSidusRowDates(titleDateTrapRow, 'Midterm Review 1 Dec 2026');
    assert.strictEqual(trapParsed.startDateStr, '5 Dec 2026', 'Must read td[2] and ignore date in td[0] title');
    assert.strictEqual(trapParsed.isoDueDate, '2026-12-09T23:59:59+05:30', 'Must read td[3] Due column cleanly');

    // Hard sanity invariant: when td[3] is <= opens_at and td[4] holds a later valid date (12 Dec 2026)
    const sanityViolationRow = [
      'Sanity Check Assessment\nQUIZ',
      'Backend Development\nCS210',
      '5 Dec 2026',
      '5 Dec 2026, 05:00 pm',
      '12 Dec 2026',
      'Ongoing',
      'Opens 5 Dec 2026, 05:00 pm',
    ];
    const sanityParsed = erp.parseSidusRowDates(sanityViolationRow, 'Sanity Check Assessment');
    assert.strictEqual(
      sanityParsed.isoDueDate,
      '2026-12-12T23:59:59+05:30',
      `Sanity invariant must override colliding due_date with latest column date, got ${sanityParsed.isoDueDate}`
    );
    console.log('✅ Test 5 Passed: Explicit <td> mapping ignored title date & sanity invariant enforced dueDateMs > opensDateMs.\n');

    // ------------------------------------------------------------------
    // Test 6: Separate Unopened Assessments from CRITICAL Status Report & Missing-File Warning
    // ------------------------------------------------------------------
    console.log('Test 6: Verification of UPCOMING (Not Yet Open) separation from CRITICAL alerts...');
    const nowMs = Date.now();
    const unopenedWithin24hDue = {
      assignment_id: 'unopened_within_24h',
      subject: 'CS210 - Backend Development Fundamentals',
      title: 'Lab Report 5 (QUIZ)',
      description: 'Type: QUIZ',
      opens_at: new Date(nowMs + 8 * 60 * 60 * 1000).toISOString(),
      due_date: new Date(nowMs + 18 * 60 * 60 * 1000).toISOString(), // < 24h from now, yet STILL unopened!
    };
    const openCritical = {
      assignment_id: 'open_critical_lab',
      subject: 'CS209 - Cloud Basics',
      title: 'Lab 4 (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      opens_at: new Date(nowMs - 10 * 60 * 60 * 1000).toISOString(),
      due_date: new Date(nowMs + 10 * 60 * 60 * 1000).toISOString(),
    };

    const statusReport = notifier.buildDeadlinesStatusReport([unopenedWithin24hDue, openCritical], {
      nowMs,
      tipText: 'Reply "draft <subject>" to generate starter drafts.',
    });

    const criticalSectionMatch = statusReport.match(/🚨 \*CRITICAL[\s\S]*?(?=\n⚠️|\n⏳|\n📅|\n💡|$)/);
    const upcomingNotOpenMatch = statusReport.match(/⏳ \*UPCOMING \(Not Yet Open\):\*[\s\S]*?(?=\n📅|\n💡|$)/);

    assert(criticalSectionMatch && criticalSectionMatch[0].includes('Lab 4'), 'Open critical item must appear in CRITICAL section');
    assert(!criticalSectionMatch[0].includes('Lab Report 5'), 'Unopened item MUST NEVER appear under CRITICAL');
    assert(upcomingNotOpenMatch, 'Status report must include ⏳ UPCOMING (Not Yet Open) section');
    assert(upcomingNotOpenMatch[0].includes('Lab Report 5'), 'Unopened item must appear under ⏳ UPCOMING (Not Yet Open)');
    assert(upcomingNotOpenMatch[0].includes('Opens:') && upcomingNotOpenMatch[0].includes('Due:'), 'Unopened item must show Opens and Due times');

    const missingFileSkip = await notifier.notifyMissingFileWarning(unopenedWithin24hDue, { nowMs });
    assert.strictEqual(missingFileSkip.skipped, true);
    assert.strictEqual(missingFileSkip.reason, 'OPENS_IN_FUTURE');
    console.log('✅ Test 6 Passed: Unopened assessment excluded from CRITICAL, listed under ⏳ UPCOMING (Not Yet Open), and missing-file warning skipped.\n');

    console.log('🎉 All Sidus Scraper Dates & opens_at Guard Tests Passed!');
  } finally {
    axios.post = origAxiosPost;
    telegramBot.sendTelegramMessage = origSendTg;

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
