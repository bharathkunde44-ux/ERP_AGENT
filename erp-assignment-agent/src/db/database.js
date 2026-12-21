/**
 * SQLite Database & Audit Log Management
 * Uses sqlite and sqlite3 for storing deadlines, scanned local files, alerts, and submissions.
 */

const { open } = require('sqlite');
const sqlite3 = require('sqlite3');
const { config } = require('../config/env');

let dbInstance = null;

/**
 * Initializes and opens the SQLite database, ensuring all tables exist
 */
async function initDb(customDbPath = null) {
  if (dbInstance) {
    return dbInstance;
  }

  const dbPath = customDbPath || config.paths.database;

  dbInstance = await open({
    filename: dbPath,
    driver: sqlite3.Database,
  });

  // Enable WAL mode for better concurrency and integrity
  await dbInstance.exec('PRAGMA journal_mode = WAL;');

  // Table: Deadlines scraped from ERP
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS deadlines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      assignment_id TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      subject TEXT NOT NULL,
      description TEXT,
      due_date TEXT NOT NULL,
      opens_at TEXT,
      status TEXT DEFAULT 'PENDING',
      portal_url TEXT,
      last_scraped_at TEXT NOT NULL,
      submitted_at TEXT,
      submission_path TEXT
    );
  `);

  // Safe migration for pre-existing deadlines tables without opens_at
  const deadlineCols = await dbInstance.all('PRAGMA table_info(deadlines);');
  if (!deadlineCols.some((c) => c.name === 'opens_at')) {
    await dbInstance.exec('ALTER TABLE deadlines ADD COLUMN opens_at TEXT;');
  }

  // Table: Scanned local assignment files
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS local_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filepath TEXT UNIQUE NOT NULL,
      filename TEXT NOT NULL,
      file_type TEXT NOT NULL,
      file_size INTEGER,
      extracted_text TEXT,
      file_hash TEXT NOT NULL,
      detected_subject TEXT,
      detected_title TEXT,
      last_scanned_at TEXT NOT NULL
    );
  `);

  // Table: Notification alerts sent to prevent duplicate spamming
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS alerts_sent (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      assignment_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      alert_type TEXT NOT NULL,
      milestone_key TEXT,
      recipient TEXT,
      message TEXT,
      sent_at TEXT NOT NULL
    );
  `);

  // Safe migration for pre-existing alerts_sent tables without milestone_key
  const alertCols = await dbInstance.all('PRAGMA table_info(alerts_sent);');
  if (!alertCols.some((c) => c.name === 'milestone_key')) {
    await dbInstance.exec('ALTER TABLE alerts_sent ADD COLUMN milestone_key TEXT;');
  }
  await dbInstance.exec(
    'CREATE INDEX IF NOT EXISTS idx_alerts_assignment_milestone ON alerts_sent (assignment_id, milestone_key);'
  );

  // Table: Audit log of submission attempts and proof screenshots
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      assignment_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      filepath TEXT NOT NULL,
      screenshot_path TEXT,
      confidence_score REAL,
      reasoning TEXT,
      status TEXT NOT NULL,
      error_message TEXT,
      submitted_at TEXT NOT NULL
    );
  `);

  // Table: System audit log for agent decision tracing
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      details TEXT,
      created_at TEXT NOT NULL
    );
  `);

  // Table: Pending user approval queue for WhatsApp & Google Drive uploads
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS pending_approvals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      assignment_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT DEFAULT 'PENDING',
      created_at TEXT NOT NULL
    );
  `);

  // Table: Processed Google Drive file IDs to prevent duplicate downloads
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS processed_drive_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      drive_file_id TEXT UNIQUE NOT NULL,
      file_name TEXT NOT NULL,
      downloaded_at TEXT NOT NULL
    );
  `);

  // Table: Persistent key-value runtime state (e.g., last_whatsapp_inbound_at)
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS system_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  // Table: Queued WhatsApp alerts held while the 24-hour customer service window is closed
  await dbInstance.exec(`
    CREATE TABLE IF NOT EXISTS queued_whatsapp_alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      assignment_id TEXT,
      alert_type TEXT,
      message TEXT NOT NULL,
      file_path TEXT,
      filename TEXT,
      status TEXT DEFAULT 'PENDING',
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
  `);

  return dbInstance;
}

/**
 * Upserts a scraped assignment deadline.
 * Always overwrites due_date, title, and status on conflict and returns change metadata.
 */
async function upsertDeadline(deadline) {
  const db = await initDb();
  const now = new Date().toISOString();

  const existing = await db.get(
    'SELECT assignment_id, due_date, title, status FROM deadlines WHERE assignment_id = ?',
    [deadline.assignmentId]
  );

  const isNew = !existing;
  const oldDueDate = existing ? existing.due_date : null;
  const newDueDate = deadline.dueDate;

  let dueDateChanged = false;
  if (!isNew && oldDueDate && newDueDate) {
    const oldMs = new Date(oldDueDate).getTime();
    const newMs = new Date(newDueDate).getTime();
    if (!Number.isNaN(oldMs) && !Number.isNaN(newMs)) {
      dueDateChanged = oldMs !== newMs;
    } else {
      dueDateChanged = oldDueDate !== newDueDate;
    }
  }

  const query = `
    INSERT INTO deadlines (
      assignment_id, title, subject, description, due_date, opens_at, status, portal_url, last_scraped_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(assignment_id) DO UPDATE SET
      title = excluded.title,
      subject = excluded.subject,
      description = excluded.description,
      due_date = excluded.due_date,
      opens_at = excluded.opens_at,
      status = excluded.status,
      portal_url = excluded.portal_url,
      last_scraped_at = excluded.last_scraped_at;
  `;

  await db.run(query, [
    deadline.assignmentId,
    deadline.title,
    deadline.subject,
    deadline.description || '',
    deadline.dueDate,
    deadline.opensAt || deadline.opens_at || null,
    deadline.status || 'PENDING',
    deadline.portalUrl || '',
    now,
  ]);

  // Whenever due_date shifts, reset prior urgency milestone alerts so genuine reminders fire cleanly
  if (dueDateChanged) {
    await db.run(
      `DELETE FROM alerts_sent
       WHERE assignment_id = ?
         AND COALESCE(milestone_key, alert_type) IN ('DUE_24H', 'DUE_6H', 'DUE_1H', 'DUE_NOW', 'DUE_15M', 'UPCOMING_DEADLINE')`,
      [deadline.assignmentId]
    );
    await db.run(
      `DELETE FROM queued_whatsapp_alerts
       WHERE status = 'PENDING'
         AND assignment_id = ?
         AND alert_type IN ('DUE_24H', 'DUE_6H', 'DUE_1H', 'DUE_NOW', 'DUE_15M', 'UPCOMING_DEADLINE')`,
      [deadline.assignmentId]
    );
  }

  return {
    isNew,
    dueDateChanged,
    oldDueDate,
    newDueDate,
  };
}

/**
 * Fetches all pending deadlines from database
 */
async function getPendingDeadlines() {
  const db = await initDb();
  return db.all("SELECT * FROM deadlines WHERE status = 'PENDING' ORDER BY due_date ASC");
}

/**
 * Fetches all deadlines
 */
async function getAllDeadlines() {
  const db = await initDb();
  return db.all('SELECT * FROM deadlines ORDER BY due_date ASC');
}

/**
 * Fetches all existing assignment IDs currently stored in deadlines table
 */
async function getAllAssignmentIds() {
  const db = await initDb();
  const rows = await db.all('SELECT assignment_id FROM deadlines');
  return rows.map((r) => r.assignment_id);
}

/**
 * Gets a specific deadline by assignment ID
 */
async function getDeadlineById(assignmentId) {
  const db = await initDb();
  return db.get('SELECT * FROM deadlines WHERE assignment_id = ?', [assignmentId]);
}

/**
 * Marks a deadline as submitted in the database
 */
async function markDeadlineSubmitted(assignmentId, filePath, submittedAt = null) {
  const db = await initDb();
  const timestamp = submittedAt || new Date().toISOString();

  await db.run(
    `UPDATE deadlines 
     SET status = 'SUBMITTED', submission_path = ?, submitted_at = ? 
     WHERE assignment_id = ?`,
    [filePath, timestamp, assignmentId]
  );
}

/**
 * Upserts a scanned local assignment file
 */
async function upsertLocalFile(fileData) {
  const db = await initDb();
  const now = new Date().toISOString();

  const query = `
    INSERT INTO local_files (
      filepath, filename, file_type, file_size, extracted_text, file_hash, detected_subject, detected_title, last_scanned_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(filepath) DO UPDATE SET
      filename = excluded.filename,
      file_type = excluded.file_type,
      file_size = excluded.file_size,
      extracted_text = excluded.extracted_text,
      file_hash = excluded.file_hash,
      detected_subject = excluded.detected_subject,
      detected_title = excluded.detected_title,
      last_scanned_at = excluded.last_scanned_at;
  `;

  await db.run(query, [
    fileData.filepath,
    fileData.filename,
    fileData.fileType,
    fileData.fileSize,
    fileData.extractedText,
    fileData.fileHash,
    fileData.detectedSubject || '',
    fileData.detectedTitle || '',
    now,
  ]);
}

/**
 * Fetches all scanned local assignment files
 */
async function getAllLocalFiles() {
  const db = await initDb();
  return db.all('SELECT * FROM local_files ORDER BY last_scanned_at DESC');
}

/**
 * Checks if a specific alert has been sent within a cooldown period (or forever if cooldownHours === null)
 */
async function hasAlertBeenSent(assignmentId, channel, alertType, cooldownHours = 12) {
  const db = await initDb();

  if (cooldownHours === null || cooldownHours === Infinity) {
    const row = await db.get(
      `SELECT id FROM alerts_sent
       WHERE assignment_id = ? AND channel = ? AND COALESCE(milestone_key, alert_type) = ?`,
      [assignmentId, channel, alertType]
    );
    return Boolean(row);
  }

  const cooldownTimestamp = new Date(Date.now() - cooldownHours * 60 * 60 * 1000).toISOString();

  const row = await db.get(
    `SELECT id FROM alerts_sent 
     WHERE assignment_id = ? AND channel = ? AND COALESCE(milestone_key, alert_type) = ? AND sent_at > ?`,
    [assignmentId, channel, alertType, cooldownTimestamp]
  );

  return Boolean(row);
}

/**
 * Checks if an assignment milestone alert has already been recorded in alerts_sent
 * Keyed by (assignment_id, milestone_key) or optionally narrowed by channel
 */
async function hasMilestoneAlertBeenSent(assignmentId, milestoneKey, channel = null) {
  const db = await initDb();

  if (channel) {
    const row = await db.get(
      `SELECT id FROM alerts_sent
       WHERE assignment_id = ? AND channel = ? AND COALESCE(milestone_key, alert_type) = ?`,
      [assignmentId, channel, milestoneKey]
    );
    return Boolean(row);
  }

  const row = await db.get(
    `SELECT id FROM alerts_sent
     WHERE assignment_id = ? AND COALESCE(milestone_key, alert_type) = ?`,
    [assignmentId, milestoneKey]
  );
  return Boolean(row);
}

/**
 * Checks whether a PENDING WhatsApp alert already exists in the queue for an assignment + key
 */
async function hasQueuedWhatsAppAlert(assignmentId, milestoneKey) {
  const db = await initDb();
  const row = await db.get(
    "SELECT id FROM queued_whatsapp_alerts WHERE status = 'PENDING' AND assignment_id = ? AND alert_type = ?",
    [assignmentId, milestoneKey]
  );
  return Boolean(row);
}

/**
 * Records an alert notification in the audit log
 */
async function recordAlert(assignmentId, channel, alertType, recipient, message, milestoneKey = null) {
  const db = await initDb();
  const now = new Date().toISOString();
  const resolvedMilestone = milestoneKey || alertType;

  await db.run(
    `INSERT INTO alerts_sent (assignment_id, channel, alert_type, milestone_key, recipient, message, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [assignmentId, channel, alertType, resolvedMilestone, recipient, message, now]
  );
}

/**
 * Clears old time milestone alerts (and prior DEADLINE_UPDATED rows) when faculty changes an assignment's due_date
 */
async function clearTimeMilestoneAlerts(assignmentId) {
  const db = await initDb();
  await db.run(
    `DELETE FROM alerts_sent
     WHERE assignment_id = ?
       AND COALESCE(milestone_key, alert_type) IN ('DUE_24H', 'DUE_6H', 'DUE_1H', 'DUE_NOW', 'DUE_15M', 'UPCOMING_DEADLINE', 'DEADLINE_UPDATED')`,
    [assignmentId]
  );
  await db.run(
    `DELETE FROM queued_whatsapp_alerts
     WHERE status = 'PENDING'
       AND assignment_id = ?
       AND alert_type IN ('DUE_24H', 'DUE_6H', 'DUE_1H', 'DUE_NOW', 'DUE_15M', 'UPCOMING_DEADLINE', 'DEADLINE_UPDATED')`,
    [assignmentId]
  );
}

/**
 * Records a submission attempt (successful, dry run, or failed)
 */
async function recordSubmission(submission) {
  const db = await initDb();
  const now = new Date().toISOString();

  const result = await db.run(
    `INSERT INTO submissions (
      assignment_id, filename, filepath, screenshot_path, confidence_score, reasoning, status, error_message, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      submission.assignmentId,
      submission.filename,
      submission.filepath,
      submission.screenshotPath || null,
      submission.confidenceScore || 0,
      submission.reasoning || '',
      submission.status,
      submission.errorMessage || null,
      now,
    ]
  );

  return result.lastID;
}

/**
 * Fetches submission history
 */
async function getSubmissions(limit = 20) {
  const db = await initDb();
  return db.all('SELECT * FROM submissions ORDER BY submitted_at DESC LIMIT ?', [limit]);
}

/**
 * Records an audit log entry for system actions
 */
async function recordAuditLog(action, details = '') {
  const db = await initDb();
  const now = new Date().toISOString();
  const detailsStr = typeof details === 'object' ? JSON.stringify(details) : String(details);

  await db.run('INSERT INTO audit_logs (action, details, created_at) VALUES (?, ?, ?)', [
    action,
    detailsStr,
    now,
  ]);
}

/**
 * Saves a new pending assignment approval request
 */
async function savePendingApproval({ filePath, fileName, assignmentId, subject, title, source }) {
  const db = await initDb();
  const now = new Date().toISOString();

  // Cancel any existing PENDING approval for this assignment to keep queue clean
  await db.run(
    "UPDATE pending_approvals SET status = 'SUPERSEDED' WHERE assignment_id = ? AND status = 'PENDING'",
    [assignmentId]
  );

  const result = await db.run(
    `INSERT INTO pending_approvals (file_path, file_name, assignment_id, subject, title, source, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
    [filePath, fileName, assignmentId, subject, title, source, now]
  );

  return result.lastID;
}

/**
 * Gets the most recent PENDING approval record
 */
async function getLatestPendingApproval() {
  const db = await initDb();
  return db.get("SELECT * FROM pending_approvals WHERE status = 'PENDING' ORDER BY id DESC LIMIT 1");
}

/**
 * Marks a pending approval as APPROVED, CANCELLED, etc.
 */
async function resolvePendingApproval(id, status = 'APPROVED') {
  const db = await initDb();
  await db.run('UPDATE pending_approvals SET status = ? WHERE id = ?', [status, id]);
}

/**
 * Checks if a Google Drive file ID has already been processed
 */
async function isDriveFileProcessed(driveFileId) {
  const db = await initDb();
  const row = await db.get('SELECT id FROM processed_drive_files WHERE drive_file_id = ?', [driveFileId]);
  return !!row;
}

/**
 * Marks a Google Drive file ID as processed
 */
async function markDriveFileProcessed(driveFileId, fileName) {
  const db = await initDb();
  const now = new Date().toISOString();
  await db.run(
    'INSERT OR REPLACE INTO processed_drive_files (drive_file_id, file_name, downloaded_at) VALUES (?, ?, ?)',
    [driveFileId, fileName, now]
  );
}

/**
 * Generic SQLite system_state helpers for cycle diagnostics & persistent runtime state
 */
async function setSystemState(key, value) {
  const db = await initDb();
  const now = new Date().toISOString();
  const valStr = value === null || value === undefined ? '' : String(value);

  await db.run(
    `INSERT INTO system_state (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
    [key, valStr, now]
  );

  return valStr;
}

async function getSystemState(key) {
  const db = await initDb();
  const row = await db.get('SELECT value FROM system_state WHERE key = ?', [key]);
  return row ? (row.value === '' ? null : row.value) : null;
}

async function setCycleDiagnostics({
  lastCycleStartedAt,
  lastCycleFinishedAt,
  lastCycleError,
} = {}) {
  if (lastCycleStartedAt !== undefined) {
    await setSystemState('last_cycle_started_at', lastCycleStartedAt || '');
  }
  if (lastCycleFinishedAt !== undefined) {
    await setSystemState('last_cycle_finished_at', lastCycleFinishedAt || '');
  }
  if (lastCycleError !== undefined) {
    await setSystemState('last_cycle_error', lastCycleError || '');
  }
}

async function getCycleDiagnostics(dbRef = null) {
  const db = dbRef || (await initDb());
  const rows = await db.all(
    "SELECT key, value FROM system_state WHERE key IN ('last_cycle_started_at', 'last_cycle_finished_at', 'last_cycle_error')"
  );
  const map = new Map((rows || []).map((r) => [r.key, r.value === '' ? null : r.value]));
  return {
    last_cycle_started_at: map.get('last_cycle_started_at') || null,
    last_cycle_finished_at: map.get('last_cycle_finished_at') || null,
    last_cycle_error: map.get('last_cycle_error') || null,
  };
}

async function getCycleDiagnosticsIfReady() {
  if (!dbInstance) {
    return null;
  }
  try {
    return await getCycleDiagnostics(dbInstance);
  } catch (_) {
    return null;
  }
}

/**
 * Stores the ISO timestamp of the latest authorized inbound WhatsApp message
 */
async function setLastWhatsAppInboundAt(isoTimestamp = null) {
  const db = await initDb();
  const value = isoTimestamp || new Date().toISOString();
  const now = new Date().toISOString();

  await db.run(
    `INSERT INTO system_state (key, value, updated_at)
     VALUES ('last_whatsapp_inbound_at', ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
    [value, now]
  );

  return value;
}

/**
 * Retrieves the ISO timestamp of the latest authorized inbound WhatsApp message
 */
async function getLastWhatsAppInboundAt() {
  const db = await initDb();
  const row = await db.get(
    "SELECT value FROM system_state WHERE key = 'last_whatsapp_inbound_at'"
  );
  return row ? row.value : null;
}

/**
 * Queues a WhatsApp notification while the 24-hour Meta service window is closed.
 * Deduplicates active PENDING alerts for the same assignment & alert_type or exact message.
 */
async function queueWhatsAppAlert({
  assignmentId = null,
  alertType = null,
  message = '',
  filePath = null,
  filename = null,
}) {
  const db = await initDb();
  const now = new Date().toISOString();

  let existing = null;
  if (assignmentId && alertType) {
    existing = await db.get(
      "SELECT id FROM queued_whatsapp_alerts WHERE status = 'PENDING' AND assignment_id = ? AND alert_type = ?",
      [assignmentId, alertType]
    );
  } else {
    existing = await db.get(
      "SELECT id FROM queued_whatsapp_alerts WHERE status = 'PENDING' AND message = ? AND COALESCE(file_path, '') = ?",
      [message, filePath || '']
    );
  }

  if (existing) {
    await db.run(
      'UPDATE queued_whatsapp_alerts SET message = ?, file_path = ?, filename = ?, created_at = ? WHERE id = ?',
      [message, filePath, filename, now, existing.id]
    );
    return existing.id;
  }

  const result = await db.run(
    `INSERT INTO queued_whatsapp_alerts (assignment_id, alert_type, message, file_path, filename, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`,
    [assignmentId, alertType, message, filePath, filename, now]
  );
  return result.lastID;
}

/**
 * Returns all PENDING queued WhatsApp alerts in chronological FIFO order
 */
async function getPendingQueuedWhatsAppAlerts() {
  const db = await initDb();
  return db.all("SELECT * FROM queued_whatsapp_alerts WHERE status = 'PENDING' ORDER BY id ASC");
}

/**
 * Marks a queued WhatsApp alert as SENT
 */
async function markQueuedWhatsAppAlertSent(id) {
  const db = await initDb();
  const now = new Date().toISOString();
  await db.run(
    "UPDATE queued_whatsapp_alerts SET status = 'SENT', sent_at = ? WHERE id = ? AND status = 'PENDING'",
    [now, id]
  );
}

/**
 * Closes the database connection
 */
async function closeDb() {
  if (dbInstance) {
    await dbInstance.close();
    dbInstance = null;
  }
}

module.exports = {
  initDb,
  upsertDeadline,
  getPendingDeadlines,
  getAllDeadlines,
  getAllAssignmentIds,
  getDeadlineById,
  markDeadlineSubmitted,
  upsertLocalFile,
  getAllLocalFiles,
  hasAlertBeenSent,
  hasMilestoneAlertBeenSent,
  hasQueuedWhatsAppAlert,
  recordAlert,
  clearTimeMilestoneAlerts,
  recordSubmission,
  getSubmissions,
  recordAuditLog,
  savePendingApproval,
  getLatestPendingApproval,
  resolvePendingApproval,
  isDriveFileProcessed,
  markDriveFileProcessed,
  setLastWhatsAppInboundAt,
  getLastWhatsAppInboundAt,
  setSystemState,
  getSystemState,
  setCycleDiagnostics,
  getCycleDiagnostics,
  getCycleDiagnosticsIfReady,
  queueWhatsAppAlert,
  getPendingQueuedWhatsAppAlerts,
  markQueuedWhatsAppAlertSent,
  closeDb,
};

