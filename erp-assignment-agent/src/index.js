#!/usr/bin/env node

/**
 * Autonomous College ERP Assignment Agent
 * Main Entry Point and CLI Controller
 * 
 * Flags:
 *   --login     Launch interactive browser window for manual login / CAPTCHA session saving
 *   --run-once  Execute one autonomous check cycle immediately and exit
 *   --mock      Start and target local Mock ERP portal (http://localhost:3000)
 *   --dry-run   Simulate matching and submission (no actual portal form submission, proof screenshots captured)
 *   --daemon    Run continuously on a cron schedule with 24/7 WhatsApp Webhook & Folder Watcher (default)
 */

const cron = require('node-cron');
const path = require('path');
const { config, validateConfig } = require('./config/env');
const db = require('./db/database');
const erp = require('./browser/erpAutomation');
const orchestrator = require('./agent/orchestrator');
const { startWhatsAppWebhookServer, stopWhatsAppWebhookServer } = require('./webhook/whatsappServer');
const { startFolderWatcher, stopFolderWatcher } = require('./scanner/folderWatcher');
const { startMockServer, stopMockServer } = require('../mock_erp/mockServer');
const driveSync = require('./services/driveSync');
const telegramBot = require('./services/telegramBot');

const args = process.argv.slice(2);
const isLoginMode = args.includes('--login');
const isRunOnce = args.includes('--run-once');
const isMock = args.includes('--mock');
const isDryRun = args.includes('--dry-run');

function printBanner() {
  console.log(`
╔══════════════════════════════════════════════════════════════════════╗
║                AUTONOMOUS COLLEGE ERP ASSIGNMENT AGENT               ║
║              24/7 Bidirectional AI Assistant & Monitor               ║
╚══════════════════════════════════════════════════════════════════════╝
  Local Time:     ${new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST
  ERP Portal:     ${isMock ? 'http://localhost:3000 (MOCK)' : config.erp.portalUrl}
  Groq Model:     ${config.groq.model}
  Assignments:    ${config.paths.collegeAssignments}
  Drafts Dir:     ${config.paths.drafts}
  Database:       ${config.paths.database}
  Webhook Port:   ${config.webhook.port}
  Mode:           ${isDryRun ? 'DRY-RUN (SIMULATION)' : 'LIVE EXECUTION'}
────────────────────────────────────────────────────────────────────────
`);
}

let errorHandlersRegistered = false;

/**
 * Registers process-level diagnostic handlers for unhandled rejections & uncaught exceptions
 */
function setupGlobalErrorHandlers() {
  if (errorHandlersRegistered) return;
  errorHandlersRegistered = true;

  process.on('unhandledRejection', (reason) => {
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    console.error(`[Unhandled Rejection] [${new Date().toISOString()}] [RSS=${rssMb}MB]`, reason);
  });

  process.on('uncaughtException', (err) => {
    const rssMb = (process.memoryUsage().rss / (1024 * 1024)).toFixed(1);
    console.error(`[Uncaught Exception] [${new Date().toISOString()}] [RSS=${rssMb}MB]`, err);
  });
}

async function main() {
  setupGlobalErrorHandlers();
  printBanner();

  // Validate configuration warnings
  const validation = validateConfig({ isMock, isDryRun, isLoginMode });
  if (validation.warnings.length > 0) {
    validation.warnings.forEach((w) => console.log(w));
    console.log('────────────────────────────────────────────────────────────────────────\n');
  }

  // If mock mode is requested, start the local mock ERP server
  let mockServerInstance = null;
  if (isMock) {
    console.log('[System] Launching local Mock ERP Portal on port 3000...');
    config.erp.portalUrl = `http://localhost:${config.mockServer.port}`;
    mockServerInstance = await startMockServer(config.mockServer.port);
  }

  // Initialize SQLite database
  await db.initDb();

  // 1. Interactive Login Mode
  if (isLoginMode) {
    console.log('[Mode: Login] Starting interactive session manager...');
    try {
      await erp.loginInteractive({
        portalUrl: config.erp.portalUrl,
        username: config.erp.username,
        password: config.erp.password,
      });
      console.log('\n[System] Interactive login completed. Browser cookies and session saved to:');
      console.log(`         ${config.paths.browserSession}`);
    } catch (err) {
      console.error('[System] Error during interactive login:', err.message);
    } finally {
      if (mockServerInstance) await stopMockServer();
      await db.closeDb();
      process.exit(0);
    }
    return;
  }

  // 2. Run-Once Mode
  if (isRunOnce) {
    console.log('[Mode: Run-Once] Executing single autonomous agent cycle...');
    try {
      await orchestrator.runAgentCycle({ dryRun: isDryRun });
      console.log('\n[System] Single autonomous cycle finished successfully.');
    } catch (err) {
      console.error('[System] Cycle encountered an error:', err.message);
    } finally {
      if (mockServerInstance) await stopMockServer();
      await db.closeDb();
      process.exit(0);
    }
    return;
  }

  // 3. 24/7 Bidirectional Assistant Daemon Mode
  console.log(`[Mode: 24/7 Daemon] Starting background services...`);

  // Start Two-Way WhatsApp Command Webhook Server
  await startWhatsAppWebhookServer();

  // Start Telegram Bot Integration (@bharath_sidus_bot)
  await telegramBot.initTelegramBot();

  // Start Real-Time Assignments Folder Watcher (5s debounce)
  startFolderWatcher();

  // Self-Healing Startup Scan: repopulate DB if ephemeral storage reset to 0 deadlines
  const recoveryTimer = await scheduleSelfHealingScanIfNeeded({
    delayMs: 10000,
    dryRun: isDryRun,
  });

  console.log(`[Mode: 24/7 Daemon] Scheduling background monitor with cron: "${config.agent.cronSchedule}"`);
  console.log('[System] Press Ctrl+C at any time to gracefully stop the agent.\n');

  // Schedule recurring full scrape + Drive sync cycles (default every 30 min)
  const scheduledTask = cron.schedule(config.agent.cronSchedule, async () => {
    console.log(
      `\n[Cron Trigger] Scheduled check fired at ${new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata' })} IST...`
    );
    try {
      await orchestrator.runAgentCycle({ dryRun: isDryRun });
      await driveSync.syncGoogleDriveFiles().catch((e) => console.warn('[System] Drive sync notice:', e.message));
    } catch (err) {
      console.error('[System] Scheduled cycle error:', err.message);
    }
  });

  // Lightweight DB-only urgency check every 5 minutes to catch exact <=15m due windows accurately
  const milestoneWatcherTask = cron.schedule('*/5 * * * *', async () => {
    try {
      await orchestrator.checkDeadlineMilestonesFromDb();
    } catch (err) {
      console.warn('[System] Milestone check notice:', err.message);
    }
  });

  // Graceful shutdown handling (single idempotent handler across SIGINT / SIGTERM)
  const shutdown = createGracefulShutdown({
    getRecoveryTimer: () => recoveryTimer,
    scheduledTask,
    milestoneWatcherTask,
    getMockServer: () => mockServerInstance,
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/**
 * Builds an idempotent graceful shutdown handler that cleanly stops cron jobs,
 * folder watcher, WhatsApp Express server, Telegram bot listener, and SQLite DB.
 */
function createGracefulShutdown({
  getRecoveryTimer = () => null,
  scheduledTask = null,
  milestoneWatcherTask = null,
  getMockServer = () => null,
  onExit = (code) => process.exit(code),
  deps = {},
} = {}) {
  const stopFolder = deps.stopFolderWatcher || stopFolderWatcher;
  const stopWhatsApp = deps.stopWhatsAppWebhookServer || stopWhatsAppWebhookServer;
  const stopTelegram = deps.stopTelegramBot || telegramBot.stopTelegramBot;
  const stopMock = deps.stopMockServer || stopMockServer;
  const dbRef = deps.db || db;

  let isShuttingDown = false;

  return async function shutdown(signal = 'SIGTERM') {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`\n[System] Graceful shutdown requested (${signal})...`);
    const recoveryTimer = typeof getRecoveryTimer === 'function' ? getRecoveryTimer() : null;
    if (recoveryTimer) {
      clearTimeout(recoveryTimer);
    }
    try {
      if (scheduledTask && typeof scheduledTask.stop === 'function') scheduledTask.stop();
    } catch (_) {}
    try {
      if (milestoneWatcherTask && typeof milestoneWatcherTask.stop === 'function') milestoneWatcherTask.stop();
    } catch (_) {}

    stopFolder();
    await stopWhatsApp();
    await stopTelegram();
    if (getMockServer && getMockServer()) {
      await stopMock();
    }
    await dbRef.closeDb();
    console.log('[System] Agent shut down cleanly. Goodbye!');
    if (typeof onExit === 'function') {
      onExit(0);
    }
  };
}

/**
 * Runs background Sidus ERP scrape + Google Drive sync to repopulate database
 * and sends a confirmation message to Telegram upon completion.
 */
async function performSelfHealingScan({ dryRun = false, deps = {} } = {}) {
  const dbRef = deps.db || db;
  const orchestratorRef = deps.orchestrator || orchestrator;
  const driveSyncRef = deps.driveSync || driveSync;
  const telegramBotRef = deps.telegramBot || telegramBot;

  const scanPromise = (async () => {
    console.log('\n[Self-Healing] Starting background Sidus ERP scrape + Google Drive sync...');

    let cycleResult = null;
    try {
      cycleResult = await orchestratorRef.runAgentCycle({ dryRun, isInitialBoot: true });
    } catch (err) {
      console.error('[Self-Healing] Sidus ERP scrape error:', err.message);
    }

    if (cycleResult && cycleResult.status === 'ALREADY_RUNNING') {
      console.log('[Self-Healing] Scan already in progress via another trigger; skipping duplicate recovery.');
      return { status: 'SKIPPED_ALREADY_RUNNING' };
    }

    try {
      await driveSyncRef.syncGoogleDriveFiles();
    } catch (driveErr) {
      console.warn('[Self-Healing] Google Drive sync notice:', driveErr.message);
    }

    try {
      const recoveredDeadlines = await dbRef.getPendingDeadlines();
      const recoveredCount = Array.isArray(recoveredDeadlines) ? recoveredDeadlines.length : 0;
      console.log(`[Self-Healing] Auto-recovery scan complete. Active deadlines restored: ${recoveredCount}`);

      await telegramBotRef.sendTelegramMessage(
        `🔄 *Auto-Recovery Scan Complete:* System initialized cleanly and restored *${recoveredCount}* active Sidus deadline(s).`
      );

      return { status: 'COMPLETED', recoveredCount };
    } catch (err) {
      console.warn('[Self-Healing] Error finalizing recovery confirmation:', err.message);
      return { status: 'COMPLETED_WITH_WARNINGS', error: err.message };
    }
  })();

  if (typeof orchestratorRef.setStartupScanState === 'function') {
    orchestratorRef.setStartupScanState(true, scanPromise);
  }

  try {
    return await scanPromise;
  } finally {
    if (typeof orchestratorRef.setStartupScanState === 'function') {
      orchestratorRef.setStartupScanState(false, null);
    }
  }
}

/**
 * Checks active deadline count right after startup; if 0, waits 10s then triggers
 * a non-blocking background auto-recovery scan.
 */
async function scheduleSelfHealingScanIfNeeded({ delayMs = 10000, dryRun = false, deps = {} } = {}) {
  const dbRef = deps.db || db;
  const orchestratorRef = deps.orchestrator || orchestrator;
  const pending = await dbRef.getPendingDeadlines();
  const activeCount = Array.isArray(pending) ? pending.length : 0;

  if (activeCount > 0) {
    console.log(`[Self-Healing] Found ${activeCount} active deadline(s) in database. Skipping startup recovery scan.`);
    return null;
  }

  console.log(
    `[Self-Healing] 0 active deadlines found in database (fresh restart). Scheduling background Sidus ERP + Drive scan in ${Math.round(delayMs / 1000)}s...`
  );

  const timer = setTimeout(() => {
    const syncState =
      typeof orchestratorRef.getSyncState === 'function' ? orchestratorRef.getSyncState() : null;
    if (syncState && (syncState.lastSyncedAt !== null || syncState.hasActivePromise)) {
      console.log('[Self-Healing] Sync already completed or in progress via user command; skipping scheduled startup scan.');
      return;
    }
    performSelfHealingScan({ dryRun, deps }).catch((err) => {
      console.error('[Self-Healing] Unexpected recovery failure:', err.message);
    });
  }, delayMs);

  return timer;
}

if (require.main === module) {
  main().catch(async (error) => {
    console.error('[Fatal Error]:', error);
    await db.closeDb();
    process.exit(1);
  });
}

module.exports = {
  performSelfHealingScan,
  scheduleSelfHealingScanIfNeeded,
  setupGlobalErrorHandlers,
  createGracefulShutdown,
};
