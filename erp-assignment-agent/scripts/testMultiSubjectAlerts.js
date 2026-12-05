/**
 * Test Suite: Multi-Subject Deterministic MISSING_FILE_WARNING Loop,
 * Strict Subject-Code + Number/Type Verification (Local + Google Drive),
 * & Restricting Groq LLM Strictly to Candidate File Verification / Auto-Submission
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const axios = require('axios');

const tempDbPath = path.join(__dirname, 'temp_multi_subject_alerts_test.db');

const db = require('../src/db/database');
const { config } = require('../src/config/env');
const erp = require('../src/browser/erpAutomation');
const scanner = require('../src/scanner/folderScanner');
const driveSync = require('../src/services/driveSync');
const telegramBot = require('../src/services/telegramBot');
const orchestrator = require('../src/agent/orchestrator');
const {
  evaluateStrictFileMatchForAssignment,
  matchAssignmentForFile,
} = require('../src/agent/assignmentMatcher');

async function runTests() {
  console.log('🧪 Starting Multi-Subject Deterministic Missing-File & Strict Matcher Tests...\n');

  if (fs.existsSync(tempDbPath)) {
    fs.unlinkSync(tempDbPath);
  }

  await db.closeDb();
  await db.initDb(tempDbPath);

  const origWaConfig = { ...config.whatsapp };
  const origEmailConfig = { ...config.email };
  const origGroqConfig = { ...config.groq };
  const origSubmissionHours = config.agent.hoursBeforeDeadlineToSubmit;
  const origTgToken = process.env.TELEGRAM_BOT_TOKEN;
  const origTgChat = process.env.TELEGRAM_CHAT_ID;
  const origResendKey = process.env.RESEND_API_KEY;
  const origGmailRefresh = process.env.GMAIL_REFRESH_TOKEN;
  const origAxiosPost = axios.post;
  const origScrape = erp.scrapeDeadlines;
  const origSubmit = erp.submitAssignment;
  const origScanFolder = scanner.scanAssignmentsFolder;
  const origListDrive = driveSync.listGoogleDriveFiles;
  const origSendTg = telegramBot.sendTelegramMessage;
  const origCreateGroq = orchestrator.createGroqClient;

  config.whatsapp.apiToken = 'test_wa_token';
  config.whatsapp.phoneNumberId = '1234567890';
  config.whatsapp.recipientPhone = '916309049745';
  config.email.user = '';
  config.email.pass = '';
  config.email.resendApiKey = '';
  delete process.env.RESEND_API_KEY;
  delete process.env.GMAIL_REFRESH_TOKEN;
  config.groq.apiKey = 'gsk_test_fake_key_for_deterministic_checks';
  config.agent.hoursBeforeDeadlineToSubmit = 24;
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_BOT_TOKEN';
  process.env.TELEGRAM_CHAT_ID = '987654321';

  const whatsappMessages = [];
  const telegramMessages = [];
  const submitCalls = [];
  let groqInvokeCount = 0;
  let groqMockToolCalls = [];

  axios.post = async (url, payload, options) => {
    if (String(url).includes('graph.facebook.com')) {
      whatsappMessages.push(payload?.text?.body || '');
      return { data: { messages: [{ id: `wamid.MULTI_${whatsappMessages.length}` }] } };
    }
    return origAxiosPost.call(axios, url, payload, options);
  };

  telegramBot.sendTelegramMessage = async (text) => {
    telegramMessages.push(text);
    return { success: true, messageId: telegramMessages.length };
  };

  driveSync.listGoogleDriveFiles = async () => ({ files: [], skipped: true });

  orchestrator.createGroqClient = () => ({
    chat: {
      completions: {
        create: async () => {
          groqInvokeCount++;
          return {
            choices: [
              {
                message: {
                  content: 'Verified candidate files.',
                  tool_calls: groqMockToolCalls,
                },
              },
            ],
          };
        },
      },
    },
  });

  try {
    // ------------------------------------------------------------------
    // Test 1: 4 Simultaneous FILE UPLOAD Deadlines Due in 44h, 0 Files
    // ------------------------------------------------------------------
    console.log('Test 1: 4 simultaneous FILE UPLOAD deadlines (CS210, DS201, MA113, EC201) due in 44h -> ALL 4 warn in 1 cycle...');
    const nowMs = Date.now();
    const pastOpenIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const due44hIso = new Date(nowMs + 44 * 60 * 60 * 1000).toISOString();

    const fourDeadlines = [
      {
        assignmentId: 'cs210_lab_asgt_1',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Assignment 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        opensAt: pastOpenIso,
        dueDate: due44hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      },
      {
        assignmentId: 'ds201_lab_asgt_1',
        subject: 'DS201 - Foundations of Data Science',
        title: 'Assignment 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        opensAt: pastOpenIso,
        dueDate: due44hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      },
      {
        assignmentId: 'ma113_lab_asgt_1',
        subject: 'MA113 - Linear Algebra',
        title: 'Assignment 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        opensAt: pastOpenIso,
        dueDate: due44hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      },
      {
        assignmentId: 'ec201_lab_asgt_1',
        subject: 'EC201 - Technical Communication',
        title: 'Assignment 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        opensAt: pastOpenIso,
        dueDate: due44hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      },
    ];

    erp.scrapeDeadlines = async () => {
      for (const item of fourDeadlines) {
        await db.upsertDeadline(item);
      }
    };
    scanner.scanAssignmentsFolder = async () => [];
    driveSync.listGoogleDriveFiles = async () => ({ files: [], skipped: false });

    const cycle1 = await orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });

    assert.strictEqual(cycle1.groqInvoked, false, 'Groq MUST NOT be invoked when zero candidate files exist');
    assert.strictEqual(groqInvokeCount, 0, 'Zero Groq API calls expected when zero files exist');
    assert.strictEqual(telegramMessages.length, 4, `Expected all 4 Telegram MISSING_FILE_WARNING alerts, got ${telegramMessages.length}`);
    assert.strictEqual(whatsappMessages.length, 4, `Expected all 4 WhatsApp MISSING_FILE_WARNING alerts, got ${whatsappMessages.length}`);

    for (const code of ['CS210', 'DS201', 'MA113', 'EC201']) {
      assert.ok(
        telegramMessages.some((m) => m.includes(code) && m.includes('URGENT: Assignment Due Soon!')),
        `Telegram must receive urgent missing-file alert for ${code}`
      );
      assert.ok(
        whatsappMessages.some((m) => m.includes(code) && m.includes('URGENT: Assignment Due Soon!')),
        `WhatsApp must receive urgent missing-file alert for ${code}`
      );
    }

    for (const item of fourDeadlines) {
      assert.strictEqual(
        await db.hasMilestoneAlertBeenSent(item.assignmentId, 'MISSING_FILE_WARNING'),
        true,
        `alerts_sent must record (${item.assignmentId}, MISSING_FILE_WARNING)`
      );
    }

    // Re-running cycle must NOT repeat any MISSING_FILE_WARNING
    const cycle2 = await orchestrator.runAgentCycle({ dryRun: false });
    assert.strictEqual(cycle2.groqInvoked, false);
    assert.strictEqual(telegramMessages.length, 4, 'Second cycle must send zero duplicate alerts');
    assert.strictEqual(whatsappMessages.length, 4, 'Second cycle must send zero duplicate alerts');
    console.log('✅ Test 1 Passed: All 4 subjects alerted in 1 cycle, alerts_sent persisted, and Groq skipped.\n');

    // ------------------------------------------------------------------
    // Test 2: Strict Subject-Code Match & Generic Assignment_1.pdf Guard
    // ------------------------------------------------------------------
    console.log('Test 2: Generic Assignment_1.pdf & wrong-type/wrong-number rejection + APT Drive file match...');
    whatsappMessages.length = 0;
    telegramMessages.length = 0;
    groqInvokeCount = 0;

    // Reset DB cleanly for Test 2
    await db.closeDb();
    if (fs.existsSync(tempDbPath)) fs.unlinkSync(tempDbPath);
    await db.initDb(tempDbPath);

    const fiveSubjects = [
      ...fourDeadlines.map((d) => ({ ...d, assignmentId: `v2_${d.assignmentId}` })),
      {
        assignmentId: 'v2_apt_asgt_1',
        subject: 'APT - Quantitative Aptitude',
        title: 'Assignment 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        opensAt: pastOpenIso,
        dueDate: due44hIso,
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      },
    ];

    // Unit check direct matcher behavior first
    for (const asgt of fiveSubjects) {
      const genericCheck = evaluateStrictFileMatchForAssignment(asgt, {
        filename: 'Assignment_1.pdf',
      });
      assert.strictEqual(
        genericCheck.matched,
        false,
        `Generic Assignment_1.pdf must NEVER match ${asgt.subject}`
      );
    }
    const driveMatchCheck = await matchAssignmentForFile({
      fileName: 'APT_Assignment_1.pdf',
      caption: 'APT_Assignment_1.pdf',
      extractedText: '',
    });
    assert.strictEqual(driveMatchCheck.matched, false, 'No deadlines seeded yet');

    // Configure local folder with generic Assignment_1.pdf + mismatched type/number files,
    // and Google Drive with strictly matched APT_Assignment_1.pdf
    erp.scrapeDeadlines = async () => {
      for (const item of fiveSubjects) {
        await db.upsertDeadline(item);
      }
    };
    scanner.scanAssignmentsFolder = async () => [
      {
        filename: 'Assignment_1.pdf',
        filepath: path.join(__dirname, 'Assignment_1.pdf'),
        extractedText: 'Assignment 1 answers',
        textSnippet: 'Assignment 1 answers',
      },
      {
        filename: 'DS201_Lab_1.pdf', // Wrong category (Lab vs Assignment)
        filepath: path.join(__dirname, 'DS201_Lab_1.pdf'),
        extractedText: 'DS201 Lab 1',
        textSnippet: 'DS201 Lab 1',
      },
      {
        filename: 'CS210_Assignment_2.pdf', // Wrong number (#2 vs #1)
        filepath: path.join(__dirname, 'CS210_Assignment_2.pdf'),
        extractedText: 'CS210 Assignment 2',
        textSnippet: 'CS210 Assignment 2',
      },
    ];
    driveSync.listGoogleDriveFiles = async () => ({
      skipped: false,
      files: [
        { id: 'drv_apt_1', name: 'APT_Assignment_1.pdf' },
        { id: 'drv_generic', name: 'Assignment_1.pdf' },
      ],
    });

    // Even if Groq tries to submit generic Assignment_1.pdf to DS201, the strict guard must block it!
    erp.submitAssignment = async (params) => {
      submitCalls.push(params);
      return { success: true, screenshotPath: '/tmp/proof.png' };
    };
    groqMockToolCalls = [
      {
        function: {
          name: 'submit_assignment_file',
          arguments: JSON.stringify({
            assignment_id: 'v2_ds201_lab_asgt_1',
            filepath: path.join(__dirname, 'Assignment_1.pdf'),
            confidence_score: 95,
            reasoning: 'Hallucinated generic match',
          }),
        },
      },
    ];

    const cycleTest2 = await orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });
    assert.strictEqual(cycleTest2.groqInvoked, true, 'Groq is invoked for verification when candidate files exist');
    assert.strictEqual(submitCalls.length, 0, 'Strict safety guard must block generic Assignment_1.pdf submission');

    // APT matched strictly from Google Drive -> must NOT trigger MISSING_FILE_WARNING
    assert.strictEqual(
      await db.hasMilestoneAlertBeenSent('v2_apt_asgt_1', 'MISSING_FILE_WARNING'),
      false,
      'APT had strict Drive file APT_Assignment_1.pdf and must NOT trigger missing-file warning'
    );

    // CS210, DS201, MA113, EC201 must ALL trigger MISSING_FILE_WARNING despite Assignment_1.pdf
    assert.strictEqual(telegramMessages.length, 4, `Expected 4 missing-file warnings (all except APT), got ${telegramMessages.length}`);
    assert.strictEqual(whatsappMessages.length, 4, `Expected 4 WhatsApp missing-file warnings, got ${whatsappMessages.length}`);
    for (const asgt of fiveSubjects.slice(0, 4)) {
      assert.strictEqual(
        await db.hasMilestoneAlertBeenSent(asgt.assignmentId, 'MISSING_FILE_WARNING'),
        true,
        `${asgt.subject} must receive MISSING_FILE_WARNING`
      );
    }
    console.log('✅ Test 2 Passed: APT Drive file matched cleanly; generic Assignment_1.pdf & wrong number/type triggered all 4 remaining alerts.\n');

    // ------------------------------------------------------------------
    // Test 3: Future opens_at Must NOT Trigger MISSING_FILE_WARNING Until Opened
    // ------------------------------------------------------------------
    console.log('Test 3: Unopened FILE UPLOAD assignment suppresses MISSING_FILE_WARNING until opens_at...');
    whatsappMessages.length = 0;
    telegramMessages.length = 0;

    const futureOpenAsgt = {
      assignmentId: 'future_open_cs209',
      subject: 'CS209 - Advanced Data Structures',
      title: 'Lab Report 3 (FILE UPLOAD)',
      description: 'Type: FILE UPLOAD',
      opensAt: new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString(),
      dueDate: new Date(Date.now() + 30 * 60 * 60 * 1000).toISOString(),
      portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
    };
    await db.upsertDeadline(futureOpenAsgt);
    const futureActions = await orchestrator.processDeterministicMissingFileWarnings({
      deadlines: [await db.getDeadlineById('future_open_cs209')],
      candidateFiles: [],
    });
    assert.strictEqual(futureActions.length, 0, 'Must skip MISSING_FILE_WARNING when opens_at is in the future');
    assert.strictEqual(await db.hasMilestoneAlertBeenSent('future_open_cs209', 'MISSING_FILE_WARNING'), false);
    console.log('✅ Test 3 Passed: Future opens_at excluded cleanly from missing-file warnings.\n');

    // ------------------------------------------------------------------
    // Test 4: Strict Match Verification + Auto-Submission via Groq
    // ------------------------------------------------------------------
    console.log('Test 4: Groq LLM verifies strict local file match & executes auto-submission...');
    whatsappMessages.length = 0;
    telegramMessages.length = 0;
    submitCalls.length = 0;
    groqInvokeCount = 0;

    const cs210File = path.join(__dirname, 'CS210_Assignment_1.pdf');
    erp.scrapeDeadlines = async () => {
      await db.upsertDeadline({
        assignmentId: 'v4_cs210_asgt_1',
        subject: 'CS210 - Backend Development Fundamentals',
        title: 'Assignment 1 (FILE UPLOAD)',
        description: 'Type: FILE UPLOAD',
        opensAt: pastOpenIso,
        dueDate: new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString(),
        portalUrl: 'https://www.sidus.net/modules/assessments/assessments',
      });
    };
    // Close other test deadlines so focus is strictly on v4_cs210_asgt_1
    for (const d of fiveSubjects) {
      await db.markDeadlineSubmitted(d.assignmentId, 'done');
    }
    await db.markDeadlineSubmitted('future_open_cs209', 'done');

    scanner.scanAssignmentsFolder = async () => [
      {
        filename: 'CS210_Assignment_1.pdf',
        filepath: cs210File,
        extractedText: 'CS210 Backend Assignment 1',
        textSnippet: 'CS210 Backend Assignment 1',
      },
    ];
    driveSync.listGoogleDriveFiles = async () => ({ files: [], skipped: false });
    groqMockToolCalls = [
      {
        function: {
          name: 'submit_assignment_file',
          arguments: JSON.stringify({
            assignment_id: 'v4_cs210_asgt_1',
            filepath: cs210File,
            confidence_score: 96,
            reasoning: 'CS210 code, Assignment keyword, and #1 match.',
          }),
        },
      },
    ];

    const cycleTest4 = await orchestrator.runAgentCycle({ dryRun: false, isInitialBoot: true });
    assert.strictEqual(cycleTest4.groqInvoked, true);
    assert.strictEqual(groqInvokeCount, 1);
    assert.strictEqual(submitCalls.length, 1, 'Strict CS210_Assignment_1.pdf match must execute submission');
    assert.strictEqual(
      await db.hasMilestoneAlertBeenSent('v4_cs210_asgt_1', 'MISSING_FILE_WARNING'),
      false,
      'Matched CS210 assignment must NOT receive MISSING_FILE_WARNING'
    );
    console.log('✅ Test 4 Passed: Strict match verified via Groq and auto-submitted without false missing-file warning.\n');

    console.log('🎉 All Multi-Subject Missing-File & Strict Matcher Tests Passed!');
  } finally {
    axios.post = origAxiosPost;
    erp.scrapeDeadlines = origScrape;
    erp.submitAssignment = origSubmit;
    scanner.scanAssignmentsFolder = origScanFolder;
    driveSync.listGoogleDriveFiles = origListDrive;
    telegramBot.sendTelegramMessage = origSendTg;
    orchestrator.createGroqClient = origCreateGroq;

    Object.assign(config.whatsapp, origWaConfig);
    Object.assign(config.email, origEmailConfig);
    Object.assign(config.groq, origGroqConfig);
    config.agent.hoursBeforeDeadlineToSubmit = origSubmissionHours;
    if (origTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = origTgToken;
    if (origTgChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = origTgChat;
    if (origResendKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = origResendKey;
    if (origGmailRefresh === undefined) delete process.env.GMAIL_REFRESH_TOKEN;
    else process.env.GMAIL_REFRESH_TOKEN = origGmailRefresh;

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
