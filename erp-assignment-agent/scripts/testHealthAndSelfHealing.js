/**
 * Test Suite: Instant /health Endpoint & Self-Healing Startup Scan
 */

const assert = require('assert');
const http = require('http');
const { createWebhookApp } = require('../src/webhook/whatsappServer');
const { scheduleSelfHealingScanIfNeeded } = require('../src/index');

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

  console.log('🎉 All Health Endpoint & Self-Healing Tests Passed!');
}

runTests().catch((err) => {
  console.error('❌ Test Failure:', err);
  process.exit(1);
});
