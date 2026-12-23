/**
 * Autonomous AI Agent Orchestrator & Decision Brain
 * - Evaluates FILE UPLOAD assessments with strict lab/assignment number matching.
 * - Sends Gmail + WhatsApp reminders for urgent online Quizzes & Reflective Journals (<= 24h left).
 * - Uses ultra-compact prompts (~900 tokens) to guarantee zero Groq 413 TPM rate limit errors.
 */

const { Groq } = require('groq-sdk');
const path = require('path');
const { config } = require('../config/env');
const db = require('../db/database');
const scanner = require('../scanner/folderScanner');
const notifier = require('../notifications/notifier');
const erp = require('../browser/erpAutomation');
const driveSync = require('../services/driveSync');
const {
  SUBJECT_ALIASES,
  normalizeSubjectCodes,
  extractSubjectCodes,
  hasNumberConflict,
  evaluateStrictFileMatchForAssignment,
  findStrictMatchingFiles,
} = require('./assignmentMatcher');

function isFileUploadAssignment(asgt) {
  if (!asgt) return false;
  return /FILE UPLOAD/i.test(asgt.title || '') || /Type:\s*FILE UPLOAD/i.test(asgt.description || '');
}

function createGroqClient(apiKey) {
  return new Groq({ apiKey });
}

/**
 * Helper: Logs routine cycle summaries strictly to backend console logs
 * (Never sends routine 30-minute summaries to WhatsApp or Telegram)
 */
function logCycleSummary({ pendingCount, executedActions = [], assistantSummary = '' }) {
  console.log('\n' + '='.repeat(60));
  console.log('SIDUS AGENT CYCLE SUMMARY (BACKEND LOG ONLY)');
  console.log(`Active Deadlines: ${pendingCount}`);
  console.log(`Actions Executed: ${executedActions.length}`);

  if (executedActions.length > 0) {
    executedActions.forEach((a, idx) => {
      const detail = a.assignmentId ? ` (${a.assignmentId})` : a.count ? ` (count=${a.count})` : '';
      console.log(`  ${idx + 1}. ${a.action}${detail}`);
    });
  }

  if (assistantSummary) {
    console.log(`Groq Summary: ${assistantSummary.trim()}`);
  }

  console.log('='.repeat(60) + '\n');
}

function isDebugLogsEnabled() {
  return String(process.env.DEBUG_LOGS || '').trim().toLowerCase() === 'true';
}

/**
 * Helper: Returns true if an assessment has an opens_at timestamp that is still in the future
 */
function isAssignmentOpensInFuture(assignment, nowMs = Date.now()) {
  const opensAtIso = assignment?.opens_at || assignment?.opensAt || null;
  if (!opensAtIso) return false;
  const opensMs = new Date(opensAtIso).getTime();
  return !Number.isNaN(opensMs) && opensMs > nowMs;
}

/**
 * Helper: Checks all pending deadlines against distinct urgency milestones
 * (24h, 6h, 1h, <=15m) and sends deduplicated alerts keyed by (assignment_id, milestone_key).
 * Skips assignments whose opens_at is still in the future.
 */
async function checkAndNotifyDeadlineMilestones(deadlines, nowMs = Date.now()) {
  let sentCount = 0;

  for (const asgt of deadlines) {
    if (isAssignmentOpensInFuture(asgt, nowMs)) {
      if (isDebugLogsEnabled()) {
        console.log(`  [Skip Future Opening] [${asgt.subject}] ${asgt.title} opens at ${asgt.opens_at || asgt.opensAt}`);
      }
      continue;
    }

    const milestone = notifier.getDeadlineMilestone(asgt.due_date, nowMs);
    if (!milestone) continue;

    const alreadySent = await db.hasMilestoneAlertBeenSent(asgt.assignment_id, milestone.key);
    if (alreadySent) continue;

    const isFileUpload =
      /FILE UPLOAD/i.test(asgt.title) || /Type:\s*FILE UPLOAD/i.test(asgt.description || '');

    console.log(
      `  [Deadline Milestone ${milestone.key}] [${asgt.subject}] ${asgt.title} (${milestone.label}) -> Dispatching deduplicated alert...`
    );

    const matchingFile = isFileUpload
      ? null
      : { filename: 'Online Portal Activity (Complete directly on Sidus)' };

    const res = await notifier.notifyUpcomingDeadline(asgt, matchingFile, {
      milestoneKey: milestone.key,
      nowMs,
    });

    if (res && !res.skipped) {
      sentCount++;
    }
  }

  return sentCount;
}

/**
 * Lightweight SQLite-only check for deadline urgency milestones (safe for frequent cron)
 */
async function checkDeadlineMilestonesFromDb() {
  await db.initDb();
  const pendingDeadlines = await db.getPendingDeadlines();
  if (!pendingDeadlines || pendingDeadlines.length === 0) return 0;
  return checkAndNotifyDeadlineMilestones(pendingDeadlines);
}

/**
 * Deterministically checks ALL active FILE UPLOAD deadlines due within <= 48 hours
 * (after opens_at) against local college_assignments/ and Google Drive files using
 * strict subject-code + number/type matching. Dispatches MISSING_FILE_WARNING immediately
 * for EVERY unmatched subject without relying on LLM tool calls or per-cycle caps.
 */
async function processDeterministicMissingFileWarnings({
  deadlines = [],
  candidateFiles = [],
  nowMs = Date.now(),
}) {
  const warningActions = [];

  for (const asgt of deadlines) {
    if (!isFileUploadAssignment(asgt)) {
      continue;
    }

    if (isAssignmentOpensInFuture(asgt, nowMs)) {
      if (isDebugLogsEnabled()) {
        console.log(
          `  [Skip Future Missing-File Check] [${asgt.subject}] ${asgt.title} opens at ${asgt.opens_at || asgt.opensAt}`
        );
      }
      continue;
    }

    const dueMs = new Date(asgt.due_date).getTime();
    if (Number.isNaN(dueMs)) continue;

    const hoursUntilDue = (dueMs - nowMs) / (1000 * 60 * 60);
    if (hoursUntilDue > 48) {
      continue;
    }

    const strictMatches = findStrictMatchingFiles(asgt, candidateFiles);
    if (strictMatches.length > 0) {
      console.log(
        `  [Strict Match Found] [${asgt.subject}] ${asgt.title} -> matched "${strictMatches[0].file.filename}" (${strictMatches[0].score}%)`
      );
      continue;
    }

    const alreadyWarned = await db.hasMilestoneAlertBeenSent(asgt.assignment_id, 'MISSING_FILE_WARNING');
    if (alreadyWarned) {
      continue;
    }

    console.log(
      `  [Missing File Loop] 🚨 No strict subject-matched file for [${asgt.subject}] ${asgt.title} (${hoursUntilDue.toFixed(1)}h left) -> Sending MISSING_FILE_WARNING...`
    );

    const warnRes = await notifier.notifyMissingFileWarning(asgt, { nowMs });
    if (warnRes && !warnRes.skipped) {
      warningActions.push({
        assignmentId: asgt.assignment_id,
        action: 'MISSING_FILE_WARNING',
        subject: asgt.subject,
      });
    }
  }

  return warningActions;
}

/**
 * Tool definitions exposed to the Groq LLM (strictly for candidate file verification & submission)
 */
const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'submit_assignment_file',
      description:
        'Submits a verified local assignment document to the ERP portal (ONLY when subject AND exact assignment number match).',
      parameters: {
        type: 'object',
        properties: {
          assignment_id: {
            type: 'string',
            description: 'The assignment ID from the ERP portal.',
          },
          filepath: {
            type: 'string',
            description: 'Full path to the local completed assignment document.',
          },
          confidence_score: {
            type: 'number',
            description: 'AI confidence score between 0 and 100.',
          },
          reasoning: {
            type: 'string',
            description: 'Short explanation of why the subject and exact assignment number match.',
          },
        },
        required: ['assignment_id', 'filepath', 'confidence_score', 'reasoning'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_student_notification',
      description: 'Sends an alert to the student about an urgent missing file (<48h) or matched upcoming file.',
      parameters: {
        type: 'object',
        properties: {
          assignment_id: {
            type: 'string',
            description: 'The assignment ID from the ERP portal.',
          },
          alert_type: {
            type: 'string',
            enum: ['UPCOMING_DEADLINE', 'MISSING_FILE_WARNING'],
            description: 'Type of alert to send.',
          },
          matching_filename: {
            type: 'string',
            description: 'Name of the matched local file, if one exists.',
          },
          reason: {
            type: 'string',
            description: 'Brief context for the notification.',
          },
        },
        required: ['assignment_id', 'alert_type'],
      },
    },
  },
];

/**
 * Heuristic matching engine (Strictly enforces Subject Code + Number/Type & notifies urgent online tasks)
 */
async function runHeuristicDecisionEngine({
  deadlines,
  localFiles,
  candidateFiles = null,
  dryRun = false,
  skipMissingFileWarnings = false,
}) {
  console.log('\n[Agent Brain] Running strict subject-code + number-aware matching engine...');
  const results = [];
  const allCandidates = candidateFiles || localFiles || [];

  for (const asgt of deadlines) {
    const isFileUpload = isFileUploadAssignment(asgt);

    const hoursUntilDue = Math.max(
      0,
      (new Date(asgt.due_date).getTime() - Date.now()) / (1000 * 60 * 60)
    );

    if (!isFileUpload) {
      if (isAssignmentOpensInFuture(asgt)) {
        if (isDebugLogsEnabled()) {
          console.log(`  [Skip Future Opening] [${asgt.subject}] ${asgt.title} opens at ${asgt.opens_at || asgt.opensAt}`);
        }
        continue;
      }
      const milestone = notifier.getDeadlineMilestone(asgt.due_date);
      if (milestone && !(await db.hasMilestoneAlertBeenSent(asgt.assignment_id, milestone.key))) {
        console.log(
          `  [Urgent Online Activity - ${milestone.key}] [${asgt.subject}] ${asgt.title} (${milestone.label}) -> Sending reminder!`
        );
        const res = await notifier.notifyUpcomingDeadline(
          asgt,
          { filename: 'Online Portal Activity (Complete directly on Sidus)' },
          { milestoneKey: milestone.key }
        );
        if (res && !res.skipped) {
          results.push({
            assignmentId: asgt.assignment_id,
            action: 'ONLINE_REMINDER_SENT',
            milestoneKey: milestone.key,
            file: null,
            score: 100,
          });
        }
      } else {
        console.log(`  [Skip Online Activity] [${asgt.subject}] ${asgt.title} (Due in ${hoursUntilDue.toFixed(1)}h)`);
      }
      continue;
    }

    console.log(`\n------------------------------------------------------------`);
    console.log(`Evaluating FILE UPLOAD: [${asgt.subject}] ${asgt.title}`);
    console.log(`Due Date: ${new Date(asgt.due_date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST (${hoursUntilDue.toFixed(1)}h left)`);

    // Strictly evaluate candidate files (local + Drive) by subject code + number + type
    const strictLocalMatches = findStrictMatchingFiles(asgt, localFiles);
    const bestStrictLocal = strictLocalMatches.length > 0 ? strictLocalMatches[0] : null;
    const anyStrictCandidate = bestStrictLocal || (findStrictMatchingFiles(asgt, allCandidates)[0] || null);

    const bestMatch = bestStrictLocal ? bestStrictLocal.file : null;
    const highestScore = bestStrictLocal ? bestStrictLocal.score : 0;
    const matchReason = bestStrictLocal ? bestStrictLocal.reason : '';

    const isConfident = highestScore >= config.agent.confidenceThreshold;
    const isWithinSubmissionWindow = hoursUntilDue <= config.agent.hoursBeforeDeadlineToSubmit;

    if (isConfident && bestMatch) {
      console.log(`  => Confident Strict Match Found: "${bestMatch.filename}" (${highestScore}%)`);
      console.log(`  => Reasoning: ${matchReason}`);

      if (isWithinSubmissionWindow) {
        console.log(`  => ACTION: Triggering Auto-Submission (Due in ${hoursUntilDue.toFixed(1)}h)`);
        const subResult = await erp.submitAssignment({
          portalUrl: config.erp.portalUrl,
          assignmentId: asgt.assignment_id,
          filePath: bestMatch.filepath,
          dryRun,
          confidenceScore: highestScore,
          reasoning: matchReason,
        });

        if (subResult && subResult.success) {
          await notifier.notifyAutoSubmitted(
            asgt,
            bestMatch.filepath,
            subResult.screenshotPath,
            highestScore,
            matchReason
          );

          results.push({
            assignmentId: asgt.assignment_id,
            action: 'AUTO_SUBMIT',
            file: bestMatch.filename,
            score: highestScore,
            dryRun,
          });
        } else {
          console.log(`  => Submission skipped/blocked: ${subResult ? subResult.message : 'Unknown reason'}`);
        }
      } else {
        console.log(`  => ACTION: File ready, waiting for submission window (<= ${config.agent.hoursBeforeDeadlineToSubmit}h).`);
      }
    } else {
      console.log(`  => No strict subject-matched local file ready for auto-submission.`);
      let warningSent = false;
      if (!skipMissingFileWarnings && !anyStrictCandidate && !isAssignmentOpensInFuture(asgt) && hoursUntilDue <= 48) {
        const alreadyWarned = await db.hasMilestoneAlertBeenSent(asgt.assignment_id, 'MISSING_FILE_WARNING');
        if (!alreadyWarned) {
          console.log(`  => ACTION: Urgent FILE UPLOAD due in ${hoursUntilDue.toFixed(1)}h! Sending one-time missing file warning.`);
          const warnRes = await notifier.notifyMissingFileWarning(asgt);
          if (warnRes && !warnRes.skipped) {
            warningSent = true;
          }
        }
      }

      // Check milestone alerts (24h, 6h, 1h, <=15m) for still-pending FILE UPLOAD task (unless opens in future)
      if (!isAssignmentOpensInFuture(asgt)) {
        const milestone = notifier.getDeadlineMilestone(asgt.due_date);
        if (milestone && !(await db.hasMilestoneAlertBeenSent(asgt.assignment_id, milestone.key))) {
          await notifier.notifyUpcomingDeadline(asgt, null, { milestoneKey: milestone.key });
        }
      }

      results.push({
        assignmentId: asgt.assignment_id,
        action: warningSent ? 'MISSING_FILE_WARNING' : 'MISSING_FILE',
        file: null,
        score: highestScore,
      });
    }
  }

  return results;
}

const DEFAULT_CYCLE_TIMEOUT_MS = 270000;
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 270000;

let isCycleRunning = false;
let activeCycleToken = 0;
let activeScanPromise = null;
let coldStartSyncPromise = null;
let inFlightSyncNoticeChannels = new Set();
const coldStartStatusWaiters = new Map();
const attachedColdStartPromises = new WeakSet();
let coldStartDeliveryPromise = null;
let isStartupScanRunning = false;
let startupScanPromise = null;
let lastSyncedAt = null;
let lastCycleStartedAt = null;
let lastCycleFinishedAt = null;
let lastCycleError = null;

function formatDurationLabel(ms) {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
}

function getEffectiveCycleTimeoutMs(overrideMs = null) {
  const configured = Number(overrideMs || config.agent?.cycleTimeoutMs);
  return configured > 0 ? configured : DEFAULT_CYCLE_TIMEOUT_MS;
}

function getEffectiveStatusWaitTimeoutMs(overrideMs = null) {
  const configured = Number(overrideMs || config.agent?.statusWaitTimeoutMs);
  return configured > 0 ? configured : DEFAULT_STATUS_WAIT_TIMEOUT_MS;
}

function withTimeout(promise, timeoutMs, message) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function setStartupScanState(running, promise = null) {
  isStartupScanRunning = Boolean(running);
  if (running) {
    startupScanPromise = promise || startupScanPromise;
    if (promise) {
      activeScanPromise = promise;
    }
  } else {
    inFlightSyncNoticeChannels.clear();
    if (startupScanPromise && activeScanPromise === startupScanPromise) {
      activeScanPromise = null;
    }
    startupScanPromise = null;
  }
}

function getSyncState() {
  return {
    isStartupScanRunning,
    isCycleRunning,
    lastSyncedAt,
    last_cycle_started_at: lastCycleStartedAt,
    last_cycle_finished_at: lastCycleFinishedAt,
    last_cycle_error: lastCycleError,
    hasActivePromise: Boolean(startupScanPromise || activeScanPromise),
  };
}

function resetSyncStateForTesting() {
  isStartupScanRunning = false;
  startupScanPromise = null;
  activeScanPromise = null;
  coldStartSyncPromise = null;
  coldStartDeliveryPromise = null;
  coldStartStatusWaiters.clear();
  inFlightSyncNoticeChannels.clear();
  activeCycleToken = 0;
  isCycleRunning = false;
  lastSyncedAt = null;
  lastCycleStartedAt = null;
  lastCycleFinishedAt = null;
  lastCycleError = null;
}

function waitForColdStartStatusDelivery() {
  return coldStartDeliveryPromise || Promise.resolve();
}

function scheduleColdStartStatusDelivery(targetPromise) {
  if (!targetPromise || attachedColdStartPromises.has(targetPromise)) {
    return coldStartDeliveryPromise;
  }
  attachedColdStartPromises.add(targetPromise);

  const deliveryWork = (async () => {
    let scanError = null;
    try {
      const result = await targetPromise;
      if (result && (result.error || result.scrapeError || result.status === 'FAILED')) {
        scanError = result.error || result.scrapeError || 'Sidus scrape failed';
      }
    } catch (err) {
      scanError = err?.message || 'Sidus sync failed';
    } finally {
      if (coldStartSyncPromise === targetPromise) {
        coldStartSyncPromise = null;
      }
    }

    const waiters = Array.from(coldStartStatusWaiters.values());
    coldStartStatusWaiters.clear();
    inFlightSyncNoticeChannels.clear();

    if (waiters.length === 0) return;

    const freshPending = await db.getPendingDeadlines().catch(() => []);
    for (const waiter of waiters) {
      try {
        const msg = scanError
          ? notifier.buildSyncErrorStatusReport(scanError, freshPending, {
              tipText: waiter.tipText,
              showAll: waiter.showAll,
            })
          : notifier.buildDeadlinesStatusReport(freshPending, {
              tipText: waiter.tipText,
              showAll: waiter.showAll,
            });
        await waiter.sendReply(msg, { skipQueue: false });
      } catch (notifyErr) {
        console.error('[Cold-Start Status Push Error]:', notifyErr.message);
      }
    }
  })();

  coldStartDeliveryPromise = deliveryWork.finally(() => {
    if (coldStartDeliveryPromise === deliveryWork) {
      coldStartDeliveryPromise = null;
    }
  });

  return coldStartDeliveryPromise;
}

/**
 * Handles "status" / "/status" / "status all" instantly without blocking on background scrapes.
 * - If SQLite has >= 1 cached deadline, replies in <1s (adding a "Refreshing in background..." footer if scanning).
 * - Only when SQLite has 0 rows (fresh cold start), replies immediately with a non-queued notice
 *   and pushes the full deadline list automatically when the initial scan completes.
 */
async function handleStatusRequest({
  channel = 'whatsapp',
  showAll = false,
  tipText = '',
  sendReply,
  dryRun = false,
} = {}) {
  await db.initDb();
  const allDeadlines = await db.getAllDeadlines();
  const pending = await db.getPendingDeadlines();
  const syncState = getSyncState();
  const isRefreshing = Boolean(
    syncState.isCycleRunning ||
      syncState.isStartupScanRunning ||
      startupScanPromise ||
      activeScanPromise ||
      coldStartSyncPromise
  );

  // 1. Instant reply whenever >= 1 cached deadline row exists in SQLite
  if (Array.isArray(allDeadlines) && allDeadlines.length > 0) {
    const report = notifier.buildDeadlinesStatusReport(pending, {
      tipText,
      showAll,
      footerNote: isRefreshing ? '🔄 Refreshing in background...' : '',
    });
    await sendReply(report, { skipQueue: false });
    return {
      mode: isRefreshing ? 'CACHED_WHILE_REFRESHING' : 'CACHED',
      pendingCount: pending.length,
      error: null,
    };
  }

  // 2. Empty DB after an already-completed clean sync -> immediate All Caught Up reply
  if (!isRefreshing && lastSyncedAt !== null) {
    const report = notifier.buildDeadlinesStatusReport([], { tipText, showAll });
    await sendReply(report, { skipQueue: false });
    return { mode: 'EMPTY_AFTER_SYNC', pendingCount: 0, error: null };
  }

  // 3. Fresh cold start (0 rows): instant non-blocking notice + automatic push on completion
  const channelKey = String(channel || 'default');
  const coldStartNotice =
    "⏳ Fresh restart—first Sidus scan is running. I'll send the full deadline list as soon as it finishes.";

  const shouldSendNotice = !inFlightSyncNoticeChannels.has(channelKey);
  if (shouldSendNotice) {
    inFlightSyncNoticeChannels.add(channelKey);
    await sendReply(coldStartNotice, { skipQueue: true });
  }

  const waiterKey = `${channelKey}:${showAll ? 'all' : 'compact'}`;
  if (!coldStartStatusWaiters.has(waiterKey)) {
    coldStartStatusWaiters.set(waiterKey, {
      channel: channelKey,
      showAll,
      tipText,
      sendReply,
    });
  }

  let targetPromise = startupScanPromise || activeScanPromise || coldStartSyncPromise;
  if (!targetPromise) {
    targetPromise = Promise.resolve().then(() =>
      module.exports.runAgentCycle({
        dryRun,
        isInitialBoot: true,
      })
    );
    coldStartSyncPromise = targetPromise;
    targetPromise.catch(() => {});
  }

  scheduleColdStartStatusDelivery(targetPromise);

  return {
    mode: 'COLD_START_PENDING',
    noticeSent: shouldSendNotice,
    pendingCount: 0,
    error: null,
  };
}

/**
 * Awaits the currently active startup scan or agent cycle with a bounded timeout
 * (and guarantees lock cleanup if the wait exceeds the hard timeout).
 */
async function waitForActiveScan({ timeoutMs = null } = {}) {
  const effectiveWaitMs = getEffectiveStatusWaitTimeoutMs(timeoutMs);
  const targetPromise = startupScanPromise || activeScanPromise;
  if (!targetPromise) {
    return {
      waited: false,
      status: lastCycleError ? 'FAILED' : 'IDLE',
      executedActions: [],
      error: lastCycleError,
    };
  }

  try {
    const result = await withTimeout(
      Promise.resolve(targetPromise),
      effectiveWaitMs,
      `Active Sidus scan timed out after ${formatDurationLabel(effectiveWaitMs)}`
    );
    if (result && (result.error || result.scrapeError || result.status === 'FAILED')) {
      return {
        waited: true,
        status: result.status || 'FAILED',
        executedActions: result.executedActions || [],
        error: result.error || result.scrapeError,
      };
    }
    return {
      waited: true,
      status: result?.status || 'COMPLETED',
      executedActions: result?.executedActions || [],
      error: null,
    };
  } catch (err) {
    const errMsg = err?.message || 'Active Sidus scan failed';
    lastCycleError = errMsg;
    lastCycleFinishedAt = new Date().toISOString();
    if (/timed out/i.test(errMsg)) {
      activeCycleToken++;
      isCycleRunning = false;
      isStartupScanRunning = false;
      startupScanPromise = null;
      activeScanPromise = null;
      await db
        .setCycleDiagnostics({
          lastCycleFinishedAt,
          lastCycleError: errMsg,
        })
        .catch(() => {});
    }
    return {
      waited: true,
      status: 'FAILED',
      executedActions: [],
      error: errMsg,
    };
  }
}

/**
 * Ensures deadlines are synced before serving a "status" request on a cold-start container.
 * Awaits any in-progress startup recovery scan / cycle with a bounded timeout (never starts a second overlap),
 * or runs an immediate scrape + alert evaluation if the database has 0 deadlines and no sync completed yet.
 * Deduplicates in-flight "Syncing..." replies per channel so rapid Status calls don't emit repeated notices.
 */
async function ensureDeadlinesSyncedOnColdStart({
  onSyncStart = null,
  dryRun = false,
  timeoutMs = null,
  channel = 'default',
} = {}) {
  const effectiveWaitMs = getEffectiveStatusWaitTimeoutMs(timeoutMs);
  await db.initDb();
  const allDeadlines = await db.getAllDeadlines();
  const hasAnyDeadlines = Array.isArray(allDeadlines) && allDeadlines.length > 0;
  const sharedPromise = startupScanPromise || activeScanPromise || coldStartSyncPromise;
  const needsSync =
    isStartupScanRunning ||
    isCycleRunning ||
    Boolean(sharedPromise) ||
    (!hasAnyDeadlines && lastSyncedAt === null);

  if (!needsSync) {
    return { synced: false, reason: 'ALREADY_SYNCED', lastSyncedAt, error: null };
  }

  // Deduplicate in-flight "Syncing..." notices per channel while the same sync is active
  const channelKey = String(channel || 'default');
  const shouldEmitSyncNotice =
    typeof onSyncStart === 'function' && !inFlightSyncNoticeChannels.has(channelKey);
  if (shouldEmitSyncNotice) {
    inFlightSyncNoticeChannels.add(channelKey);
  }

  // Ensure rapid concurrent cold-start callers share ONE single in-flight cycle promise
  let ownsColdStartPromise = false;
  let targetPromise = sharedPromise;
  if (!targetPromise) {
    ownsColdStartPromise = true;
    targetPromise = Promise.resolve().then(() =>
      module.exports.runAgentCycle({
        dryRun,
        isInitialBoot: !hasAnyDeadlines,
        timeoutMs: effectiveWaitMs,
      })
    );
    coldStartSyncPromise = targetPromise;
    targetPromise.catch(() => {});
  }

  try {
    if (shouldEmitSyncNotice) {
      await onSyncStart();
    }

    const result = await withTimeout(
      Promise.resolve(targetPromise),
      effectiveWaitMs,
      `Sidus sync timed out after ${formatDurationLabel(effectiveWaitMs)}`
    );

    if (result && (result.error || result.scrapeError || result.status === 'FAILED')) {
      const errMsg = result.error || result.scrapeError || 'Sidus scrape failed';
      return {
        synced: false,
        reason: 'SYNC_ERROR',
        error: errMsg,
        lastSyncedAt,
        result,
      };
    }

    return {
      synced: true,
      reason: sharedPromise ? 'AWAITED_ACTIVE_SCAN' : 'TRIGGERED_COLD_START_SYNC',
      lastSyncedAt,
      error: null,
      result,
    };
  } catch (err) {
    const errMsg = err?.message || 'Sidus sync failed';
    lastCycleError = errMsg;
    lastCycleFinishedAt = new Date().toISOString();
    if (/timed out/i.test(errMsg)) {
      activeCycleToken++;
      isCycleRunning = false;
      isStartupScanRunning = false;
      startupScanPromise = null;
      activeScanPromise = null;
      await db
        .setCycleDiagnostics({
          lastCycleFinishedAt,
          lastCycleError: errMsg,
        })
        .catch(() => {});
    }
    return {
      synced: false,
      reason: 'SYNC_FAILED',
      error: errMsg,
      lastSyncedAt,
    };
  } finally {
    if (ownsColdStartPromise && coldStartSyncPromise === targetPromise) {
      coldStartSyncPromise = null;
    }
    if (ownsColdStartPromise || (!isStartupScanRunning && !isCycleRunning && !coldStartSyncPromise)) {
      inFlightSyncNoticeChannels.clear();
    }
  }
}

/**
 * Main Autonomous Orchestration Cycle
 */
async function runAgentCycle(options = {}) {
  const {
    dryRun = false,
    isInitialBoot = false,
    timeoutMs = null,
    cycleTimeoutMs = null,
  } = options;
  const effectiveTimeoutMs = getEffectiveCycleTimeoutMs(cycleTimeoutMs || timeoutMs);
  const scraperTimeoutMs = Math.min(effectiveTimeoutMs, 210000);

  if (isCycleRunning) {
    console.log(
      '\n[Agent Brain] ⚠️ A cycle is already actively running. Sharing active cycle promise instead of launching a second browser.'
    );
    return {
      status: 'ALREADY_RUNNING',
      message: 'A cycle is already in progress.',
      activePromise: activeScanPromise,
    };
  }

  const runToken = ++activeCycleToken;
  isCycleRunning = true;
  lastCycleStartedAt = new Date().toISOString();
  lastCycleError = null;

  let scrapeError = null;
  let fatalError = null;
  let lockReleased = false;
  let groqInvokedThisCycle = false;

  const releaseCycleLocks = () => {
    if (lockReleased) return;
    lockReleased = true;
    if (activeCycleToken === runToken) {
      isCycleRunning = false;
      activeScanPromise = null;
      inFlightSyncNoticeChannels.clear();
    }
  };

  const executeCycleBody = async () => {
    console.log('\n' + '='.repeat(60));
    console.log(`AUTONOMOUS AGENT CYCLE STARTED [${lastCycleStartedAt}]`);
    console.log(`Mode: ${dryRun ? 'DRY-RUN (SIMULATION)' : 'LIVE EXECUTION'}`);
    console.log('='.repeat(60));

    await db.initDb();
    await db.setCycleDiagnostics({
      lastCycleStartedAt,
      lastCycleError: '',
    });
    await db.recordAuditLog('CYCLE_START', { dryRun, isInitialBoot });

    // Snapshot existing assignments BEFORE scraping to detect NEW_ASSIGNMENT & DEADLINE_UPDATED
    const existingDeadlines = await db.getAllDeadlines();
    const existingMap = new Map(existingDeadlines.map((r) => [r.assignment_id, r]));
    const isFreshContainerSeed = Boolean(isInitialBoot || existingMap.size === 0);

    // 1. Scrape latest deadlines from ERP portal
    try {
      await erp.scrapeDeadlines({ portalUrl: config.erp.portalUrl, timeoutMs: scraperTimeoutMs });
      lastSyncedAt = new Date().toISOString();
    } catch (err) {
      scrapeError = err?.message || 'Sidus portal scrape failed';
      console.warn(`[Browser Scraper] Note: Scrape step had issue (${scrapeError}). Checking cached DB records...`);
    }

    // 2. Fetch pending deadlines from DB
    const pendingDeadlines = await db.getPendingDeadlines();
    console.log(`[Agent Brain] Found ${pendingDeadlines.length} pending assignment(s) in database.`);

    // 2b. During regular scheduled cycles (not fresh recovery boot), detect NEW_ASSIGNMENT and DEADLINE_UPDATED
    const eventActions = [];
    if (!isFreshContainerSeed && pendingDeadlines.length > 0 && !scrapeError) {
      for (const asgt of pendingDeadlines) {
        const prev = existingMap.get(asgt.assignment_id);

        if (!prev) {
          console.log(`[New Assignment Detected] [${asgt.subject}] ${asgt.title} (${asgt.assignment_id})`);
          const notifyRes = await notifier.notifyNewAssignment(asgt);
          if (notifyRes && !notifyRes.skipped) {
            eventActions.push({ action: 'NEW_ASSIGNMENT', assignmentId: asgt.assignment_id });
          }
        } else if (prev.due_date && asgt.due_date) {
          const oldMs = new Date(prev.due_date).getTime();
          const newMs = new Date(asgt.due_date).getTime();
          const changed = !Number.isNaN(oldMs) && !Number.isNaN(newMs)
            ? oldMs !== newMs
            : prev.due_date !== asgt.due_date;

          if (changed) {
            console.log(
              `[Deadline Updated Detected] [${asgt.subject}] ${asgt.title}: ${prev.due_date} -> ${asgt.due_date}`
            );
            await db.clearTimeMilestoneAlerts(asgt.assignment_id);
            const updateRes = await notifier.notifyDeadlineUpdated(asgt, prev.due_date, asgt.due_date);
            if (updateRes && !updateRes.skipped) {
              eventActions.push({ action: 'DEADLINE_UPDATED', assignmentId: asgt.assignment_id });
            }
          }
        }
      }
    } else if (isFreshContainerSeed && pendingDeadlines.length > 0) {
      console.log('[New Assignment Check] Fresh container / initial boot detected; seeded DB silently without spamming existing assignments.');
    }

    if (pendingDeadlines.length === 0) {
      if (scrapeError) {
        console.error(`[Agent Brain] Scrape failed (${scrapeError}) with 0 cached deadlines.`);
        await db.recordAuditLog('CYCLE_END', { status: 'FAILED', error: scrapeError });
        return {
          status: 'FAILED',
          error: scrapeError,
          scrapeError,
          executedActions: [],
        };
      }
      console.log('[Agent Brain] No pending assignments requiring action. Cycle finished.');
      logCycleSummary({ pendingCount: 0, executedActions: [] });
      await db.recordAuditLog('CYCLE_END', { status: 'NO_PENDING_ASSIGNMENTS' });
      return { status: 'NO_PENDING_ASSIGNMENTS', executedActions: [] };
    }

    // 3. Scan local assignments folder + list Google Drive candidate files
    console.log(`[Agent Brain] Scanning local folder: ${config.paths.collegeAssignments}...`);
    const localFiles = await scanner.scanAssignmentsFolder();
    console.log(`[Agent Brain] Scanned ${localFiles.length} assignment document(s) (.pdf / .docx).`);

    let driveFiles = [];
    try {
      const driveList = await driveSync.listGoogleDriveFiles();
      if (driveList && Array.isArray(driveList.files)) {
        driveFiles = driveList.files;
      }
    } catch (driveErr) {
      console.warn(`[Agent Brain] Note: Could not list Google Drive files (${driveErr.message}).`);
    }

    const seenNames = new Set(localFiles.map((f) => String(f.filename || '').toLowerCase()));
    const allCandidateFiles = [
      ...localFiles.map((f) => ({ ...f, source: 'local' })),
      ...driveFiles
        .filter((df) => df && df.name && !seenNames.has(String(df.name).toLowerCase()))
        .map((df) => ({
          filename: df.name,
          filepath: null,
          driveFileId: df.id,
          extractedText: '',
          textSnippet: '',
          source: 'google_drive',
        })),
    ];

    if (driveFiles.length > 0) {
      console.log(`[Agent Brain] Detected ${driveFiles.length} document(s) in Google Drive shared folder.`);
    }

    // 4. Deterministic MISSING_FILE_WARNING Loop across ALL FILE UPLOAD deadlines <= 48h (never delegated to LLM)
    console.log('\n[Agent Brain] Running deterministic missing-file check across all FILE UPLOAD deadlines (<= 48h)...');
    const missingFileActions = await processDeterministicMissingFileWarnings({
      deadlines: pendingDeadlines,
      candidateFiles: allCandidateFiles,
    });

    const executedActions = [...eventActions, ...missingFileActions];

    // Filter down to open FILE UPLOAD assignments eligible for file verification/submission
    const fileUploadDeadlines = pendingDeadlines
      .filter((d) => isFileUploadAssignment(d) && !isAssignmentOpensInFuture(d))
      .map((d) => ({
        assignment_id: d.assignment_id,
        subject: d.subject,
        title: d.title,
        due_date: d.due_date,
        hours_left: Math.round((new Date(d.due_date).getTime() - Date.now()) / (1000 * 60 * 60)),
      }));

    // 5. Keep Groq LLM strictly for file-to-assignment verification & auto-submission when candidate files exist
    const hasCandidateFiles = allCandidateFiles.length > 0;
    const hasGroqKey = Boolean(config.groq.apiKey && config.groq.apiKey !== 'gsk_your_groq_api_key_here');

    if (!hasCandidateFiles || fileUploadDeadlines.length === 0) {
      console.log(
        `[Agent Brain] ${!hasCandidateFiles ? 'Zero candidate files in college_assignments/ or Google Drive' : 'No open FILE UPLOAD deadlines'}. Skipping Groq LLM (reserved for file verification & submission).`
      );

      const remainingPending = await db.getPendingDeadlines();
      const milestoneAlerts = await checkAndNotifyDeadlineMilestones(remainingPending);
      if (milestoneAlerts > 0) {
        executedActions.push({ action: 'DEADLINE_MILESTONE_ALERTS', count: milestoneAlerts });
      }

      logCycleSummary({
        pendingCount: pendingDeadlines.length,
        executedActions,
      });
      await db.recordAuditLog('CYCLE_END', {
        engine: 'DETERMINISTIC_NO_FILES',
        groqInvoked: false,
        scrapeError,
        executedActions,
      });
      return {
        status: scrapeError ? 'COMPLETED_WITH_SCRAPE_ERROR' : 'COMPLETED',
        engine: 'DETERMINISTIC_NO_FILES',
        groqInvoked: false,
        error: scrapeError,
        scrapeError,
        executedActions,
      };
    }

    const compactFiles = allCandidateFiles.map((f) => ({
      filename: f.filename,
      filepath: f.filepath,
      source: f.source,
      snippet: (f.textSnippet || '').slice(0, 80),
    }));

    if (!hasGroqKey) {
      const results = await runHeuristicDecisionEngine({
        deadlines: pendingDeadlines,
        localFiles,
        candidateFiles: allCandidateFiles,
        dryRun,
        skipMissingFileWarnings: true,
      });
      const heuristicActions = [
        ...executedActions,
        ...results.filter(
          (r) =>
            r.action === 'AUTO_SUBMIT' ||
            r.action === 'ONLINE_REMINDER_SENT'
        ),
      ];
      logCycleSummary({
        pendingCount: pendingDeadlines.length,
        executedActions: heuristicActions,
      });
      await db.recordAuditLog('CYCLE_END', {
        engine: 'HEURISTIC',
        groqInvoked: false,
        scrapeError,
        executedActions: heuristicActions,
      });
      return {
        status: scrapeError ? 'COMPLETED_WITH_SCRAPE_ERROR' : 'COMPLETED',
        engine: 'HEURISTIC',
        groqInvoked: false,
        error: scrapeError,
        scrapeError,
        results,
        executedActions: heuristicActions,
      };
    }

    // 6. Single-Turn Ultra-Compact Groq Brain (strictly for candidate file verification & auto-submission; once per cycle)
    if (groqInvokedThisCycle) {
      console.warn('[Agent Brain] Duplicate Groq initialization prevented within single cycle.');
      return { status: scrapeError ? 'COMPLETED_WITH_SCRAPE_ERROR' : 'COMPLETED', groqInvoked: true, executedActions };
    }
    groqInvokedThisCycle = true;
    console.log(`[Agent Brain] Initializing Groq Brain with model: ${config.groq.model}`);
    const groq = options.groqClient || module.exports.createGroqClient(config.groq.apiKey);

    const compactSystemPrompt = `You are an Autonomous College ERP File Verification Agent.
RULES:
1. Verify open 'FILE UPLOAD' assignments against candidate files for auto-submission ONLY.
2. STRICT SUBJECT + NUMBER + TYPE RULE: A candidate file MUST contain the exact Subject Code (e.g. CS210, DS201, MA113, EC201, APT), matching assignment number (e.g. "5" for "Lab Report 5"), and compatible type. NEVER match generic filenames like "Assignment_1.pdf" or wrong-subject files like CS_209 to CS210!
3. Subject aliases: CS210 = BACKEND, DS201 = FDS, CS209 = DSA/ADS, MA113 = MATH, EC201 = ENGLISH, APT = APTITUDE.
4. Only when confidence >= ${config.agent.confidenceThreshold}% and hours_left <= ${config.agent.hoursBeforeDeadlineToSubmit} for a local file with a valid filepath, call 'submit_assignment_file'.
5. NEVER handle missing-file warnings; missing-file alerts are already sent deterministically.`;

    const messages = [
      { role: 'system', content: compactSystemPrompt },
      {
        role: 'user',
        content: `Open FILE UPLOAD Deadlines:\n${JSON.stringify(fileUploadDeadlines)}\n\nCandidate Files (Local + Google Drive):\n${JSON.stringify(compactFiles)}\n\nVerify strict matches and call submit_assignment_file only if confident and eligible.`,
      },
    ];

    const verificationTools = AGENT_TOOLS.filter((t) => t.function.name === 'submit_assignment_file');

    try {
      console.log(`\n[Groq LLM] Verifying ${fileUploadDeadlines.length} FILE UPLOAD deadlines against ${compactFiles.length} candidate file(s)...`);
      const response = await groq.chat.completions.create({
        model: config.groq.model,
        messages,
        tools: verificationTools,
        tool_choice: 'auto',
        temperature: 0.1,
      });

      const assistantMessage = response.choices[0].message;

      if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
        for (const toolCall of assistantMessage.tool_calls) {
          const funcName = toolCall.function.name;
          let args = {};
          try {
            args = JSON.parse(toolCall.function.arguments);
          } catch (_) { }

          console.log(`[LLM Tool Call] ${funcName}(${JSON.stringify(args)})`);

          if (funcName === 'submit_assignment_file') {
            if (!args.filepath) {
              console.warn('[Brain Safety Guard] Ignored LLM submit call without local filepath.');
              continue;
            }

            const asgt = await db.getDeadlineById(args.assignment_id);
            if (!asgt || isAssignmentOpensInFuture(asgt)) continue;

            const baseName = path.basename(args.filepath);
            const strictCheck = evaluateStrictFileMatchForAssignment(asgt, {
              filename: baseName,
              filepath: args.filepath,
            });
            if (!strictCheck.matched || hasNumberConflict(asgt.title, baseName)) {
              console.warn(
                `[Brain Safety Guard] Blocked LLM from matching "${baseName}" to "${asgt.title}" (${strictCheck.reason || 'Number/Subject mismatch!'})`
              );
              continue;
            }

            if (Number(args.confidence_score || 0) < config.agent.confidenceThreshold) {
              console.log(
                `[Brain Verification] Confidence ${args.confidence_score}% below threshold ${config.agent.confidenceThreshold}% for "${baseName}". Queuing approval instead of auto-submitting.`
              );
              await db.savePendingApproval({
                filePath: args.filepath,
                fileName: baseName,
                assignmentId: args.assignment_id,
                subject: asgt.subject,
                title: asgt.title,
                source: 'Agent Verification',
              });
              continue;
            }

            const subResult = await erp.submitAssignment({
              portalUrl: config.erp.portalUrl,
              assignmentId: args.assignment_id,
              filePath: args.filepath,
              dryRun,
              confidenceScore: args.confidence_score,
              reasoning: args.reasoning,
            });

            if (subResult && subResult.success) {
              await notifier.notifyAutoSubmitted(
                asgt,
                args.filepath,
                subResult.screenshotPath,
                args.confidence_score,
                args.reasoning
              );
              executedActions.push({ action: 'SUBMISSION', assignmentId: args.assignment_id });
            }
          }
        }
      }

      // Check remaining pending deadlines for distinct urgency milestones (24h, 6h, 1h, <=15m)
      const remainingPending = await db.getPendingDeadlines();
      const milestoneAlerts = await checkAndNotifyDeadlineMilestones(remainingPending);
      if (milestoneAlerts > 0) {
        executedActions.push({ action: 'DEADLINE_MILESTONE_ALERTS', count: milestoneAlerts });
      }

      logCycleSummary({
        pendingCount: pendingDeadlines.length,
        executedActions,
        assistantSummary: assistantMessage.content || '',
      });
    } catch (err) {
      console.error(`[Groq LLM Error] API request failed: ${err.message}`);
      console.log('[Agent Brain] Falling back to strict subject-code heuristic engine...');
      const results = await runHeuristicDecisionEngine({
        deadlines: pendingDeadlines,
        localFiles,
        candidateFiles: allCandidateFiles,
        dryRun,
        skipMissingFileWarnings: true,
      });
      const fallbackActions = [
        ...executedActions,
        ...results.filter(
          (r) =>
            r.action === 'AUTO_SUBMIT' ||
            r.action === 'ONLINE_REMINDER_SENT'
        ),
      ];
      logCycleSummary({
        pendingCount: pendingDeadlines.length,
        executedActions: fallbackActions,
      });
      return {
        status: 'COMPLETED_WITH_FALLBACK',
        groqInvoked: true,
        error: scrapeError,
        scrapeError,
        results,
        executedActions: fallbackActions,
      };
    }

    await db.recordAuditLog('CYCLE_END', { scrapeError, executedActions });
    return {
      status: scrapeError ? 'COMPLETED_WITH_SCRAPE_ERROR' : 'COMPLETED',
      groqInvoked: true,
      error: scrapeError,
      scrapeError,
      executedActions,
    };
  };

  const workPromise = executeCycleBody();
  // Prevent late unhandled rejections if outer bounded cycle timeout rejects first
  workPromise.catch(() => {});

  const boundedPromise = withTimeout(
    workPromise,
    effectiveTimeoutMs,
    `Agent cycle timed out after ${formatDurationLabel(effectiveTimeoutMs)}`
  );

  activeScanPromise = boundedPromise;

  try {
    return await boundedPromise;
  } catch (err) {
    fatalError = err;
    console.error(`[Agent Brain] Cycle aborted/failed: ${err.message}`);
    throw err;
  } finally {
    lastCycleFinishedAt = new Date().toISOString();
    lastCycleError = fatalError ? fatalError.message : (scrapeError || null);
    releaseCycleLocks();
    try {
      await db.setCycleDiagnostics({
        lastCycleStartedAt,
        lastCycleFinishedAt,
        lastCycleError: lastCycleError || '',
      });
    } catch (_) {}
  }
}

module.exports = {
  runAgentCycle,
  runHeuristicDecisionEngine,
  processDeterministicMissingFileWarnings,
  checkAndNotifyDeadlineMilestones,
  checkDeadlineMilestonesFromDb,
  handleStatusRequest,
  waitForColdStartStatusDelivery,
  ensureDeadlinesSyncedOnColdStart,
  waitForActiveScan,
  setStartupScanState,
  getSyncState,
  resetSyncStateForTesting,
  isAssignmentOpensInFuture,
  isFileUploadAssignment,
  createGroqClient,
  logCycleSummary,
};