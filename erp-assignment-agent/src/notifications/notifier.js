/**
 * Notification Service (Email, WhatsApp Cloud API & Telegram)
 * Handles sending rich HTML emails (via Resend HTTPS, Gmail API HTTPS, or Nodemailer SMTP),
 * WhatsApp text and document alerts via Meta Cloud API, and Telegram messages/documents.
 * Includes alert throttling and duplicate spam prevention.
 */

const nodemailer = require('nodemailer');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const FormData = require('form-data');
const { config } = require('../config/env');
const db = require('../db/database');

/**
 * Creates and configures Nodemailer transporter for SMTP
 */
function createEmailTransporter() {
  if (!config.email.user || !config.email.pass) {
    return null;
  }

  return nodemailer.createTransport({
    host: config.email.host,
    port: config.email.port,
    secure: config.email.secure,
    connectionTimeout: 4000,
    greetingTimeout: 4000,
    socketTimeout: 4000,
    auth: {
      user: config.email.user,
      pass: config.email.pass,
    },
  });
}

/**
 * Sends a rich Email alert via Resend API (HTTPS), Gmail API (HTTPS), or Nodemailer (SMTP)
 * @returns {Promise<{ success: boolean, messageId?: string, error?: string, simulated?: boolean }>}
 */
async function sendEmail({ subject, htmlContent, textContent, attachments = [] }) {
  const recipient = (config.email.recipient || config.email.user || '').trim();
  const resendApiKey = (process.env.RESEND_API_KEY || config.email.resendApiKey || '').trim();
  const googleClientId = (process.env.GMAIL_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || config.email.googleClientId || '').trim();
  const googleClientSecret = (process.env.GMAIL_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET || config.email.googleClientSecret || '').trim();
  const googleRefreshToken = (process.env.GMAIL_REFRESH_TOKEN || process.env.GOOGLE_REFRESH_TOKEN || config.email.googleRefreshToken || '').trim();
  const isRender = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);

  // 1. Prioritize Resend HTTP API (Port 443 HTTPS - Works reliably on Render Free Tier)
  if (resendApiKey) {
    try {
      const resendFrom = (process.env.RESEND_FROM || config.email.resendFrom || 'College ERP Agent <onboarding@resend.dev>').trim();
      const resendAttachments = attachments
        .filter((att) => att.path && fs.existsSync(att.path))
        .map((att) => ({
          filename: att.filename || path.basename(att.path),
          content: fs.readFileSync(att.path).toString('base64'),
        }));

      const res = await axios.post(
        'https://api.resend.com/emails',
        {
          from: resendFrom,
          to: [recipient || 'delivered@resend.dev'],
          subject,
          html: htmlContent,
          text: textContent,
          attachments: resendAttachments.length > 0 ? resendAttachments : undefined,
        },
        {
          headers: {
            Authorization: `Bearer ${resendApiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 15000,
        }
      );

      const msgId = res.data?.id;
      console.log(`[Email Sent via Resend HTTPS] ID: ${msgId}`);
      return { success: true, messageId: msgId, provider: 'resend' };
    } catch (err) {
      const errMsg = err.response?.data?.message || err.response?.data?.error?.message || err.message;
      console.error(`[Email Failed via Resend] Error: ${errMsg}`);
      return { success: false, error: `Resend API: ${errMsg}` };
    }
  }

  // 2. Google OAuth / Gmail API (Port 443 HTTPS)
  if (googleClientId && googleClientSecret && googleRefreshToken) {
    try {
      const { google } = require('googleapis');
      const oauth2Client = new google.auth.OAuth2(googleClientId, googleClientSecret);
      oauth2Client.setCredentials({ refresh_token: googleRefreshToken });
      const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

      const mailComposer = nodemailer.createTransport({ streamTransport: true, buffer: true });
      const mail = await mailComposer.sendMail({
        from: `"College ERP Agent" <${config.email.user || recipient}>`,
        to: recipient,
        subject,
        text: textContent,
        html: htmlContent,
        attachments: attachments.filter((att) => att.path && fs.existsSync(att.path)),
      });

      const rawBase64 = Buffer.from(mail.message)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

      const res = await gmail.users.messages.send({
        userId: 'me',
        requestBody: { raw: rawBase64 },
      });

      console.log(`[Email Sent via Gmail API HTTPS] ID: ${res.data?.id}`);
      return { success: true, messageId: res.data?.id, provider: 'gmail_api' };
    } catch (err) {
      console.error(`[Email Failed via Gmail API] Error: ${err.message}`);
      return { success: false, error: `Gmail API: ${err.message}` };
    }
  }

  // 3. Fallback: Nodemailer SMTP
  if (!config.email.user || !config.email.pass || !recipient) {
    console.log('\n[Simulated Email Alert]');
    console.log(`To: ${recipient || '(No recipient configured)'}`);
    console.log(`Subject: ${subject}`);
    console.log(`Content:\n${textContent}\n`);
    return { success: false, error: 'Email credentials not configured', simulated: true };
  }

  // Render Free Tier blocks outbound SMTP ports 25, 465, and 587.
  const transporter = createEmailTransporter();
  const mailOptions = {
    from: `"College ERP Agent" <${config.email.user}>`,
    to: recipient,
    subject,
    text: textContent,
    html: htmlContent,
    attachments: attachments.filter((att) => att.path && fs.existsSync(att.path)),
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log(`[Email Sent via SMTP] Message ID: ${info.messageId}`);
    return { success: true, messageId: info.messageId, provider: 'smtp' };
  } catch (error) {
    let cleanErr = error.message;
    if (error.code === 'ETIMEDOUT' || error.code === 'ECONNREFUSED' || isRender) {
      cleanErr = 'Render blocks outbound SMTP (ports 465/587). Please set RESEND_API_KEY in Render.';
    }
    console.error(`[Email Failed] Error sending email: ${cleanErr}`);
    return { success: false, error: cleanErr };
  }
}

const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_CHUNK_LEN = 3800;
let isFlushingWhatsAppQueue = false;

/**
 * Splits long outgoing chat messages into safe sequential chunks (<= maxLen, default 3800)
 * on paragraph / newline boundaries, falling back to spaces or hard cuts only when a single
 * line exceeds maxLen.
 */
function splitMessageIntoChunks(text, maxLen = DEFAULT_MAX_CHUNK_LEN) {
  if (text === null || text === undefined) return [];
  const str = String(text);
  if (!str) return [];

  const limit = Math.max(10, Number(maxLen) || DEFAULT_MAX_CHUNK_LEN);
  if (str.length <= limit) {
    return [str];
  }

  const headerReserve = limit > 60 ? 22 : 0;
  const contentLimit = Math.max(10, limit - headerReserve);
  const rawChunks = [];
  let cursor = 0;

  while (cursor < str.length) {
    if (str.length - cursor <= contentLimit) {
      const tail = str.slice(cursor).trim();
      if (tail) rawChunks.push(tail);
      break;
    }

    const slice = str.slice(cursor, cursor + contentLimit);
    const doubleNl = slice.lastIndexOf('\n\n');
    const singleNl = slice.lastIndexOf('\n');

    let splitAt = -1;
    if (doubleNl >= Math.floor(contentLimit * 0.5)) {
      splitAt = doubleNl;
    } else if (singleNl > 0) {
      splitAt = singleNl;
    } else {
      splitAt = slice.lastIndexOf(' ');
    }

    if (splitAt <= 0) {
      splitAt = contentLimit;
    }

    const chunk = str.slice(cursor, cursor + splitAt).trimEnd();
    if (chunk.length > 0) {
      rawChunks.push(chunk);
    }

    cursor += splitAt;
    while (cursor < str.length && (str[cursor] === '\n' || str[cursor] === ' ')) {
      cursor++;
    }
  }

  if (rawChunks.length <= 1 || headerReserve === 0) {
    return rawChunks;
  }

  return rawChunks.map((part, idx) => `_Part ${idx + 1}/${rawChunks.length}_\n${part}`);
}

/**
 * Checks whether the 24-hour WhatsApp customer service window is open.
 * Returns true optimistically when no inbound timestamp is recorded yet
 * (e.g. fresh container after Render restart/deploy) so automatic alerts attempt delivery.
 * Only returns false when a recorded timestamp is >= 24 hours old.
 */
async function isWhatsAppWindowOpen(nowMs = Date.now()) {
  const lastInboundIso = await db.getLastWhatsAppInboundAt();
  if (!lastInboundIso) {
    return true;
  }
  const lastInboundMs = new Date(lastInboundIso).getTime();
  if (Number.isNaN(lastInboundMs)) {
    return true;
  }
  return nowMs - lastInboundMs < WHATSAPP_WINDOW_MS;
}

/**
 * Records an expired inbound timestamp (>= 24h ago) after Meta returns Error 131047
 */
async function markWhatsAppWindowClosedBy131047() {
  const expiredIso = new Date(Date.now() - WHATSAPP_WINDOW_MS - 60 * 60 * 1000).toISOString();
  await db.setLastWhatsAppInboundAt(expiredIso);
}

/**
 * Sends a WhatsApp alert via Meta Cloud API (enforces 24h service window, auto-chunks > 3800 chars,
 * and supports skipQueue=true for ephemeral progress messages).
 */
async function sendWhatsAppMessage({
  textMessage,
  assignmentId = null,
  alertType = null,
  bypassWindowCheck = false,
  skipQueue = false,
}) {
  const chunks = splitMessageIntoChunks(textMessage, DEFAULT_MAX_CHUNK_LEN);
  if (chunks.length === 0) {
    return { success: false, skipped: true };
  }

  if (!bypassWindowCheck) {
    const windowOpen = await isWhatsAppWindowOpen();
    if (!windowOpen) {
      if (skipQueue) {
        console.log('[WhatsApp] 24h window closed; skipping ephemeral message (skipQueue=true)');
        return { success: false, skipped: true, queued: false };
      }
      await db.queueWhatsAppAlert({
        assignmentId,
        alertType,
        message: textMessage,
      });
      console.log('[WhatsApp] 24h window closed; alert queued for next inbound message');
      return { success: false, queued: true };
    }
  }

  if (
    !config.whatsapp.apiToken ||
    !config.whatsapp.phoneNumberId ||
    !config.whatsapp.recipientPhone
  ) {
    for (const chunk of chunks) {
      console.log('\n[Simulated WhatsApp Alert]');
      console.log(`To: ${config.whatsapp.recipientPhone || '(No phone configured)'}`);
      console.log(`Message:\n${chunk}\n`);
    }
    return { success: true, simulated: true, chunksSent: chunks.length };
  }

  const url = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${config.whatsapp.phoneNumberId}/messages`;
  // Clean phone number (strip spaces, dashes, leading '+')
  const cleanPhone = config.whatsapp.recipientPhone.replace(/[^0-9]/g, '');

  let lastResponseData = null;
  let sentChunks = 0;

  try {
    for (const chunk of chunks) {
      const response = await axios.post(
        url,
        {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanPhone,
          type: 'text',
          text: { preview_url: false, body: chunk },
        },
        {
          headers: {
            Authorization: `Bearer ${config.whatsapp.apiToken}`,
            'Content-Type': 'application/json',
          },
        }
      );
      lastResponseData = response.data;
      sentChunks++;
      console.log(`[WhatsApp Sent] ID: ${response.data.messages?.[0]?.id || 'OK'}`);
    }

    return { success: true, data: lastResponseData, chunksSent: sentChunks };
  } catch (error) {
    const errCode = error.response?.data?.error?.code;
    const errMsg = error.response?.data?.error?.message || error.message;
    if (Number(errCode) === 131047) {
      await markWhatsAppWindowClosedBy131047();
      if (skipQueue) {
        console.warn('[WhatsApp] 24h window closed (131047); skipping ephemeral message (skipQueue=true)');
        return { success: false, skipped: true, queued: false, errorCode: 131047, error: errMsg };
      }
      await db.queueWhatsAppAlert({
        assignmentId,
        alertType,
        message: textMessage,
      });
      console.warn('[WhatsApp] 24h window closed; alert queued for next inbound message (Error 131047)');
      return { success: false, queued: true, errorCode: 131047, error: errMsg };
    }
    console.error(`[WhatsApp Failed] Meta API Error: ${errMsg}`);
    return { success: false, error: errMsg, chunksSent: sentChunks };
  }
}

/**
 * Sends a document file via Meta WhatsApp Cloud API
 */
async function sendWhatsAppDocument({
  filePath,
  filename,
  caption = '',
  assignmentId = null,
  alertType = null,
  bypassWindowCheck = false,
}) {
  if (!bypassWindowCheck) {
    const windowOpen = await isWhatsAppWindowOpen();
    if (!windowOpen) {
      await db.queueWhatsAppAlert({
        assignmentId,
        alertType: alertType || 'DOCUMENT_ATTACHMENT',
        message: caption || `Document ready: ${filename || path.basename(filePath)}`,
        filePath,
        filename: filename || path.basename(filePath),
      });
      console.log('[WhatsApp] 24h window closed; alert queued for next inbound message');
      return { success: false, queued: true };
    }
  }

  if (
    !config.whatsapp.apiToken ||
    !config.whatsapp.phoneNumberId ||
    !config.whatsapp.recipientPhone
  ) {
    console.log('\n[Simulated WhatsApp Document Alert]');
    console.log(`To: ${config.whatsapp.recipientPhone || '(No phone configured)'}`);
    console.log(`File: ${filePath} (${filename || path.basename(filePath)})`);
    console.log(`Caption:\n${caption}\n`);
    return { success: true, simulated: true };
  }

  if (!fs.existsSync(filePath)) {
    console.error(`[WhatsApp Document] File does not exist: ${filePath}`);
    return { success: false, error: 'File not found on disk' };
  }

  const cleanPhone = config.whatsapp.recipientPhone.replace(/[^0-9]/g, '');
  const baseFilename = filename || path.basename(filePath);

  try {
    // 1. Upload media to Meta WhatsApp Cloud API
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('file', fs.createReadStream(filePath), {
      filename: baseFilename,
      contentType: 'text/plain',
    });
    form.append('type', 'text/plain');

    const uploadUrl = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${config.whatsapp.phoneNumberId}/media`;
    const uploadRes = await axios.post(uploadUrl, form, {
      headers: {
        Authorization: `Bearer ${config.whatsapp.apiToken}`,
        ...form.getHeaders(),
      },
      timeout: 30000,
    });

    const mediaId = uploadRes.data?.id;
    if (!mediaId) {
      throw new Error('Meta did not return a media ID for the uploaded file');
    }

    // 2. Send document message with media ID
    const msgUrl = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${config.whatsapp.phoneNumberId}/messages`;
    const msgPayload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: cleanPhone,
      type: 'document',
      document: {
        id: mediaId,
        filename: baseFilename,
        caption: caption ? caption.slice(0, 1024) : '',
      },
    };

    const msgRes = await axios.post(msgUrl, msgPayload, {
      headers: {
        Authorization: `Bearer ${config.whatsapp.apiToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 30000,
    });

    console.log(`[WhatsApp Document Sent] Message ID: ${msgRes.data.messages?.[0]?.id || 'OK'}`);
    return { success: true, messageId: msgRes.data.messages?.[0]?.id };
  } catch (error) {
    const errCode = error.response?.data?.error?.code;
    const errMsg = error.response?.data?.error?.message || error.message;
    if (Number(errCode) === 131047) {
      await markWhatsAppWindowClosedBy131047();
      await db.queueWhatsAppAlert({
        assignmentId,
        alertType: alertType || 'DOCUMENT_ATTACHMENT',
        message: caption || `Document ready: ${baseFilename}`,
        filePath,
        filename: baseFilename,
      });
      console.warn('[WhatsApp] 24h window closed; alert queued for next inbound message (Error 131047)');
      return { success: false, queued: true, errorCode: 131047, error: errMsg };
    }
    console.error(`[WhatsApp Document Failed] Error: ${errMsg}`);
    return { success: false, error: errMsg };
  }
}

/**
 * Flushes all PENDING queued WhatsApp alerts once an inbound message opens the 24h window
 */
async function flushQueuedWhatsAppAlerts() {
  if (isFlushingWhatsAppQueue) {
    return { flushed: 0, skipped: true };
  }

  const windowOpen = await isWhatsAppWindowOpen();
  if (!windowOpen) {
    return { flushed: 0, skipped: true };
  }

  const queuedItems = await db.getPendingQueuedWhatsAppAlerts();
  if (!queuedItems || queuedItems.length === 0) {
    return { flushed: 0 };
  }

  isFlushingWhatsAppQueue = true;
  let flushedCount = 0;

  try {
    console.log(`[WhatsApp Queue] Flushing ${queuedItems.length} queued alert(s)...`);

    for (const item of queuedItems) {
      let sendRes = null;
      if (item.file_path && fs.existsSync(item.file_path)) {
        sendRes = await sendWhatsAppDocument({
          filePath: item.file_path,
          filename: item.filename || path.basename(item.file_path),
          caption: item.message,
          assignmentId: item.assignment_id,
          alertType: item.alert_type,
          bypassWindowCheck: true,
        });
      } else {
        sendRes = await sendWhatsAppMessage({
          textMessage: item.message,
          assignmentId: item.assignment_id,
          alertType: item.alert_type,
          bypassWindowCheck: true,
        });
      }

      if (sendRes && sendRes.success) {
        await db.markQueuedWhatsAppAlertSent(item.id);
        if (item.assignment_id && item.alert_type) {
          await db.recordAlert(
            item.assignment_id,
            'WHATSAPP',
            item.alert_type,
            config.whatsapp.recipientPhone,
            item.message
          );
        }
        flushedCount++;
      }
    }

    console.log(`[WhatsApp Queue] Successfully flushed ${flushedCount}/${queuedItems.length} queued alert(s).`);
    return { flushed: flushedCount, total: queuedItems.length };
  } finally {
    isFlushingWhatsAppQueue = false;
  }
}

/**
 * Generates modern responsive HTML email template
 */
function buildHtmlEmail({ title, badgeText, badgeColor, items, ctaText, ctaUrl, footerNote }) {
  const itemsHtml = items
    .map(
      (item) => `
      <tr>
        <td style="padding: 10px 0; border-bottom: 1px solid #f0f0f0; color: #555; font-size: 14px; width: 35%;"><strong>${item.label}:</strong></td>
        <td style="padding: 10px 0; border-bottom: 1px solid #f0f0f0; color: #222; font-size: 14px;">${item.value}</td>
      </tr>
    `
    )
    .join('');

  return `
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f7f9fb; margin: 0; padding: 20px; }
          .container { max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 14px rgba(0,0,0,0.06); }
          .header { background: #1a202c; color: #ffffff; padding: 24px; text-align: center; }
          .header h1 { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.5px; }
          .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 12px; font-weight: bold; text-transform: uppercase; margin-top: 8px; background-color: ${badgeColor}; color: #ffffff; }
          .content { padding: 24px; }
          .info-table { width: 100%; border-collapse: collapse; margin-bottom: 20px; }
          .cta-btn { display: inline-block; background-color: #3182ce; color: #ffffff; text-decoration: none; padding: 12px 24px; border-radius: 6px; font-weight: 600; font-size: 14px; margin-top: 12px; }
          .footer { background: #f8fafc; padding: 16px; text-align: center; font-size: 12px; color: #718096; border-top: 1px solid #e2e8f0; }
        </style>
      </head>
      <body>
        <div class="container">
          <div class="header">
            <h1>Autonomous ERP Assignment Agent</h1>
            <span class="badge">${badgeText}</span>
          </div>
          <div class="content">
            <h2 style="font-size: 18px; color: #2d3748; margin-top: 0;">${title}</h2>
            <table class="info-table">
              ${itemsHtml}
            </table>
            ${
              ctaUrl
                ? `<div style="text-align: center; margin: 24px 0;"><a href="${ctaUrl}" class="cta-btn" target="_blank">${ctaText || 'Open ERP Portal'}</a></div>`
                : ''
            }
          </div>
          <div class="footer">
            <p>${footerNote || 'Automated audit message from your local Autonomous Assignment Agent.'}</p>
          </div>
        </div>
      </body>
    </html>
  `;
}

/**
 * Sends a Telegram alert via telegramBot service
 */
async function sendTelegramMessage(textMessage, options = {}) {
  const telegramBot = require('../services/telegramBot');
  return telegramBot.sendTelegramMessage(textMessage, options);
}

/**
 * Sends a Telegram document attachment via telegramBot service
 */
async function sendTelegramDocument(filePath, filename, caption = '', options = {}) {
  const telegramBot = require('../services/telegramBot');
  if (typeof telegramBot.sendTelegramDocument === 'function') {
    return telegramBot.sendTelegramDocument(filePath, filename, caption, options);
  }
  return { success: false, skipped: true };
}

/**
 * Determines assignment type label (FILE UPLOAD / QUIZ / JOURNAL / ASSIGNMENT)
 */
function resolveAssignmentTypeLabel(assignment) {
  const title = assignment.title || '';
  const desc = assignment.description || '';
  if (/FILE UPLOAD/i.test(title) || /Type:\s*FILE UPLOAD/i.test(desc)) return 'FILE UPLOAD';
  if (/REFLECTIVE JOURNAL|JOURNAL/i.test(title) || /Type:\s*REFLECTIVE JOURNAL/i.test(desc)) return 'JOURNAL';
  if (/QUIZ/i.test(title) || /Type:\s*QUIZ/i.test(desc)) return 'QUIZ';
  const match = desc.match(/Type:\s*([^|]+)/i);
  return match ? match[1].trim().toUpperCase() : 'ASSIGNMENT';
}

/**
 * Computes the current urgency milestone for a due date, or null if > 24h or expired
 */
function getDeadlineMilestone(dueDateIso, nowMs = Date.now()) {
  const dueMs = new Date(dueDateIso).getTime();
  if (Number.isNaN(dueMs)) return null;

  const diffMs = dueMs - nowMs;
  if (diffMs <= 0) return null;

  const minutesLeft = Math.ceil(diffMs / (1000 * 60));

  if (minutesLeft <= 15) {
    return { key: 'DUE_NOW', label: `FINAL DUE WINDOW (${minutesLeft}m left)`, minutesLeft };
  }
  if (minutesLeft <= 60) {
    return { key: 'DUE_1H', label: `1h Warning (${minutesLeft}m left)`, minutesLeft };
  }
  if (minutesLeft <= 6 * 60) {
    return { key: 'DUE_6H', label: `6h Warning (${(minutesLeft / 60).toFixed(1)}h left)`, minutesLeft };
  }
  if (minutesLeft <= 24 * 60) {
    return { key: 'DUE_24H', label: `24h Warning (${Math.round(minutesLeft / 60)}h left)`, minutesLeft };
  }
  return null;
}

/**
 * Sends a one-time notification when faculty uploads a brand-new assignment to Sidus ERP.
 * Deduplicated permanently by (assignment_id, 'NEW_ASSIGNMENT').
 */
async function notifyNewAssignment(assignment) {
  const milestoneKey = 'NEW_ASSIGNMENT';
  const alreadyAlerted = await db.hasMilestoneAlertBeenSent(assignment.assignment_id, milestoneKey);
  if (alreadyAlerted) {
    return { skipped: true };
  }

  const typeLabel = resolveAssignmentTypeLabel(assignment);
  const dueFormatted = `${new Date(assignment.due_date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST`;
  const message = `🆕 *New Assignment Uploaded*\n\n📌 *Subject:* ${assignment.subject}\n📝 *Title:* ${assignment.title}\n🏷️ *Type:* ${typeLabel}\n📅 *Due Date:* ${dueFormatted}\n\n🔗 ${assignment.portal_url || config.erp.portalUrl}`;

  let tgRes = { success: false };
  tgRes = await sendTelegramMessage(message);
  if (tgRes && tgRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'TELEGRAM',
      milestoneKey,
      config.telegram?.chatId || 'TELEGRAM',
      message,
      milestoneKey
    );
  }

  let waRes = { success: false };
  const waAlreadyQueued = await db.hasQueuedWhatsAppAlert(assignment.assignment_id, milestoneKey);
  if (!waAlreadyQueued) {
    waRes = await sendWhatsAppMessage({
      textMessage: message,
      assignmentId: assignment.assignment_id,
      alertType: milestoneKey,
    });
    if (waRes.success && !waRes.queued) {
      await db.recordAlert(
        assignment.assignment_id,
        'WHATSAPP',
        milestoneKey,
        config.whatsapp.recipientPhone,
        message,
        milestoneKey
      );
    }
  }

  return {
    telegram: Boolean(tgRes?.success),
    whatsapp: Boolean(waRes?.success && !waRes?.queued),
    whatsappQueued: Boolean(waRes?.queued),
  };
}

/**
 * Sends a one-time notification when faculty updates an existing assignment's due_date on Sidus.
 * Tracked in alerts_sent by (assignment_id, 'DEADLINE_UPDATED').
 */
async function notifyDeadlineUpdated(assignment, oldDueDate, newDueDate) {
  const milestoneKey = 'DEADLINE_UPDATED';
  const alreadyAlerted = await db.hasMilestoneAlertBeenSent(assignment.assignment_id, milestoneKey);
  if (alreadyAlerted) {
    return { skipped: true };
  }

  const oldLabel = oldDueDate ? `${new Date(oldDueDate).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST` : 'Unknown';
  const newLabel = `${new Date(newDueDate || assignment.due_date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST`;
  const typeLabel = resolveAssignmentTypeLabel(assignment);

  const message = `📅 *Assignment Deadline Updated*\n\n📌 *Subject:* ${assignment.subject}\n📝 *Title:* ${assignment.title}\n🏷️ *Type:* ${typeLabel}\n🕒 *Previous Due:* ${oldLabel}\n🆕 *New Due:* ${newLabel}\n\n🔗 ${assignment.portal_url || config.erp.portalUrl}`;

  const tgRes = await sendTelegramMessage(message);
  if (tgRes && tgRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'TELEGRAM',
      milestoneKey,
      config.telegram?.chatId || 'TELEGRAM',
      message,
      milestoneKey
    );
  }

  let waRes = { success: false };
  const waAlreadyQueued = await db.hasQueuedWhatsAppAlert(assignment.assignment_id, milestoneKey);
  if (!waAlreadyQueued) {
    waRes = await sendWhatsAppMessage({
      textMessage: message,
      assignmentId: assignment.assignment_id,
      alertType: milestoneKey,
    });
    if (waRes.success && !waRes.queued) {
      await db.recordAlert(
        assignment.assignment_id,
        'WHATSAPP',
        milestoneKey,
        config.whatsapp.recipientPhone,
        message,
        milestoneKey
      );
    }
  }

  return {
    telegram: Boolean(tgRes?.success),
    whatsapp: Boolean(waRes?.success && !waRes?.queued),
    whatsappQueued: Boolean(waRes?.queued),
  };
}

/**
 * Sends upcoming deadline alert at distinct urgency milestones (24h, 6h, 1h, <=15m).
 * Keyed in alerts_sent by (assignment_id, milestone_key) so warnings never repeat every 30m.
 * Never fires countdown milestones while opens_at is still in the future.
 */
async function notifyUpcomingDeadline(assignment, matchingFile = null, options = {}) {
  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
  const opensAtIso = assignment.opens_at || assignment.opensAt || null;
  if (opensAtIso) {
    const opensMs = new Date(opensAtIso).getTime();
    if (!Number.isNaN(opensMs) && opensMs > nowMs) {
      return { skipped: true, reason: 'OPENS_IN_FUTURE', opensAt: opensAtIso };
    }
  }

  const msLeft = new Date(assignment.due_date).getTime() - nowMs;
  const minutesLeft = Math.max(0, Math.ceil(msLeft / (1000 * 60)));
  const inferredMilestone = getDeadlineMilestone(assignment.due_date, nowMs);
  const milestoneKey = options.milestoneKey || inferredMilestone?.key || 'DUE_24H';

  // Deduplicate permanently by (assignment_id, milestone_key)
  const alreadyDispatched = await db.hasMilestoneAlertBeenSent(assignment.assignment_id, milestoneKey);
  if (alreadyDispatched) {
    return { skipped: true, milestoneKey };
  }

  const timeRemainingLabel =
    minutesLeft <= 15
      ? `${minutesLeft} minute(s) — FINAL DUE WINDOW!`
      : minutesLeft < 60
      ? `${minutesLeft} minute(s)`
      : `${Math.max(1, Math.round(msLeft / (1000 * 60 * 60)))} hours`;

  const fileStatus = matchingFile
    ? `Completed file identified (${matchingFile.filename})`
    : 'No matching completed file found yet in college_assignments/';

  const subjectPrefix = milestoneKey === 'DUE_NOW' ? '[FINAL DUE WINDOW]' : `[ERP Reminder - ${milestoneKey}]`;
  const subject = `${subjectPrefix} ${assignment.subject} - ${assignment.title} (${timeRemainingLabel})`;

  const items = [
    { label: 'Subject', value: assignment.subject },
    { label: 'Assignment', value: assignment.title },
    { label: 'Due Date', value: `${new Date(assignment.due_date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST` },
    { label: 'Time Remaining', value: timeRemainingLabel },
    { label: 'File Status', value: fileStatus },
  ];

  const htmlContent = buildHtmlEmail({
    title: milestoneKey === 'DUE_NOW' ? 'URGENT: Exact Due Window Reached!' : 'Upcoming College Assignment Deadline',
    badgeText: timeRemainingLabel,
    badgeColor: minutesLeft <= 60 ? '#e53e3e' : '#dd6b20',
    items,
    ctaText: 'Check ERP Portal',
    ctaUrl: assignment.portal_url || config.erp.portalUrl,
    footerNote: matchingFile
      ? 'Agent will auto-submit this file safely prior to the deadline.'
      : 'Please place your completed assignment PDF/DOCX inside the college_assignments folder.',
  });

  const textContent = `Deadline Alert (${milestoneKey})!\n\nSubject: ${assignment.subject}\nAssignment: ${assignment.title}\nDue Date: ${assignment.due_date}\nTime Remaining: ${timeRemainingLabel}\nLocal File: ${fileStatus}\nPortal: ${assignment.portal_url || config.erp.portalUrl}`;

  const headerEmoji = milestoneKey === 'DUE_NOW' ? '🚨 *FINAL DUE WINDOW*' : '⏰ *ERP Deadline Alert*';
  const waMessage = `${headerEmoji} (${milestoneKey})\n\n📌 *Subject:* ${assignment.subject}\n📝 *Assignment:* ${assignment.title}\n⏳ *Due in:* ${timeRemainingLabel} (${new Date(assignment.due_date).toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata' })} IST)\n📁 *Status:* ${fileStatus}\n\n🔗 ${assignment.portal_url || config.erp.portalUrl}`;

  // Email
  const emailRes = await sendEmail({ subject, htmlContent, textContent });
  if (emailRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'EMAIL',
      milestoneKey,
      config.email.recipient,
      subject,
      milestoneKey
    );
  }

  // WhatsApp (avoid duplicate queuing if already PENDING in queue)
  const waAlreadyQueued = await db.hasQueuedWhatsAppAlert(assignment.assignment_id, milestoneKey);
  if (!waAlreadyQueued) {
    const res = await sendWhatsAppMessage({
      textMessage: waMessage,
      assignmentId: assignment.assignment_id,
      alertType: milestoneKey,
    });
    if (res.success && !res.queued) {
      await db.recordAlert(
        assignment.assignment_id,
        'WHATSAPP',
        milestoneKey,
        config.whatsapp.recipientPhone,
        waMessage,
        milestoneKey
      );
    }
  }

  // Telegram
  const tgRes = await sendTelegramMessage(waMessage);
  if (tgRes && tgRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'TELEGRAM',
      milestoneKey,
      config.telegram?.chatId || 'TELEGRAM',
      waMessage,
      milestoneKey
    );
  }

  return { skipped: false, milestoneKey };
}

/**
 * Sends notification confirming that an assignment has been successfully auto-submitted
 */
async function notifyAutoSubmitted(assignment, filePath, screenshotPath, confidenceScore, reasoning) {
  const alertType = 'AUTO_SUBMITTED';
  const filename = path.basename(filePath);

  const subject = `[ERP Success] Auto-Submitted: ${assignment.subject} - ${assignment.title}`;

  const items = [
    { label: 'Subject', value: assignment.subject },
    { label: 'Assignment', value: assignment.title },
    { label: 'Submitted File', value: filename },
    { label: 'AI Match Confidence', value: `${confidenceScore}%` },
    { label: 'Decision Reason', value: reasoning },
    { label: 'Submitted At', value: `${new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST` },
  ];

  const attachments = [];
  if (screenshotPath && fs.existsSync(screenshotPath)) {
    attachments.push({
      filename: path.basename(screenshotPath),
      path: screenshotPath,
    });
  }

  const htmlContent = buildHtmlEmail({
    title: 'Assignment Successfully Auto-Submitted!',
    badgeText: 'Auto-Submitted',
    badgeColor: '#38a169',
    items,
    ctaText: 'View Submission on ERP',
    ctaUrl: assignment.portal_url || config.erp.portalUrl,
    footerNote: 'Proof screenshot attached. Verified and submitted by your local AI Agent.',
  });

  const textContent = `Assignment Auto-Submitted!\n\nSubject: ${assignment.subject}\nAssignment: ${assignment.title}\nFile: ${filename}\nConfidence: ${confidenceScore}%\nReasoning: ${reasoning}\nProof: ${screenshotPath || 'Saved in screenshots/'}`;

  const waMessage = `✅ *Assignment Auto-Submitted!*\n\n📌 *Subject:* ${assignment.subject}\n📝 *Assignment:* ${assignment.title}\n📎 *File:* ${filename}\n🎯 *Match Confidence:* ${confidenceScore}%\n💡 *Reasoning:* ${reasoning}\n📸 Proof screenshot saved locally.`;

  // Email
  const emailRes = await sendEmail({ subject, htmlContent, textContent, attachments });
  if (emailRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'EMAIL',
      alertType,
      config.email.recipient,
      subject
    );
  }

  // WhatsApp
  const waRes = await sendWhatsAppMessage({
    textMessage: waMessage,
    assignmentId: assignment.assignment_id,
    alertType,
  });
  if (waRes.success && !waRes.queued) {
    await db.recordAlert(
      assignment.assignment_id,
      'WHATSAPP',
      alertType,
      config.whatsapp.recipientPhone,
      waMessage
    );
  }

  // Telegram
  const tgRes = await sendTelegramMessage(waMessage);
  if (tgRes && tgRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'TELEGRAM',
      alertType,
      config.telegram?.chatId || 'TELEGRAM',
      waMessage
    );
  }
}

/**
 * Formats an ISO/timestamp string in human-readable IST (Asia/Kolkata), independent of OS TZ.
 */
const IST_SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatIstShort(dateInput) {
  const ms = typeof dateInput === 'number' ? dateInput : new Date(dateInput).getTime();
  if (Number.isNaN(ms)) return String(dateInput || '');
  const ist = new Date(ms + 5.5 * 60 * 60 * 1000);
  const day = ist.getUTCDate();
  const mon = IST_SHORT_MONTHS[ist.getUTCMonth()];
  const year = ist.getUTCFullYear();
  let hh = ist.getUTCHours();
  const min = String(ist.getUTCMinutes()).padStart(2, '0');
  const sec = String(ist.getUTCSeconds()).padStart(2, '0');
  const ampm = hh >= 12 ? 'PM' : 'AM';
  hh = hh % 12 || 12;
  return `${day} ${mon} ${year}, ${hh}:${min}:${sec} ${ampm} IST`;
}

/**
 * Builds the formatted Sidus ERP deadlines status report for WhatsApp & Telegram.
 * Separates assessments whose opens_at is still in the future into UPCOMING (Not Yet Open)
 * so they never appear under CRITICAL (Due in < 24 Hours).
 * Compact by default: summarizes multi-item unopened groups cleanly unless options.showAll is true.
 */
function buildDeadlinesStatusReport(pending = [], options = {}) {
  if (!pending || pending.length === 0) {
    const emptyBase = '🎉 *All Caught Up!* No pending deadlines found on Sidus ERP.';
    return options.footerNote ? `${emptyBase}\n\n${options.footerNote}` : emptyBase;
  }

  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
  const showAll = Boolean(options.showAll);
  const urgent24 = [];
  const soon72 = [];
  const notYetOpenItems = [];
  const later = [];

  for (const d of pending) {
    const dueMs = new Date(d.due_date || d.dueDate).getTime();
    const opensAtIso = d.opens_at || d.opensAt || null;
    const opensMs = opensAtIso ? new Date(opensAtIso).getTime() : NaN;
    const isUnopened = !Number.isNaN(opensMs) && nowMs < opensMs;

    const hoursLeft = Math.max(0, Math.round((dueMs - nowMs) / (1000 * 60 * 60)));
    const isFileUpload = /FILE UPLOAD/i.test(d.title) || /Type:\s*FILE UPLOAD/i.test(d.description || '');
    const isJournal = /REFLECTIVE JOURNAL/i.test(d.title);
    const isQuiz = /QUIZ/i.test(d.title);

    const typeBadge = isFileUpload ? '📎 FILE UPLOAD' : isJournal ? '📝 JOURNAL' : isQuiz ? '❓ QUIZ' : '📌 TASK';
    const subjectStr = String(d.subject || '');
    const cleanSubject = subjectStr.includes('-')
      ? subjectStr.split('-').slice(1).join('-').trim()
      : subjectStr.trim();
    const cleanTitle = String(d.title || '').replace(/\s*\(.*?\)\s*$/, '').trim();
    const dueLabel = Number.isNaN(dueMs) ? String(d.due_date || '') : formatIstShort(dueMs);

    if (isUnopened) {
      const opensLabel = formatIstShort(opensMs);
      notYetOpenItems.push({
        cleanSubject,
        cleanTitle,
        typeBadge,
        opensMs,
        dueMs,
        opensLabel,
        dueLabel,
      });
      continue;
    }

    const itemStr = `• *[${cleanSubject}]* ${cleanTitle}\n  _${typeBadge}_ | Due in *${hoursLeft}h* (${dueLabel})`;

    if (hoursLeft <= 24) urgent24.push(itemStr);
    else if (hoursLeft <= 72) soon72.push(itemStr);
    else later.push(itemStr);
  }

  let report = `📊 *Sidus ERP Deadlines Status (${pending.length} Active)*\n`;

  if (urgent24.length > 0) {
    report += `\n🚨 *CRITICAL (Due in < 24 Hours):*\n${urgent24.join('\n\n')}\n`;
  }
  if (soon72.length > 0) {
    report += `\n⚠️ *UPCOMING (Due in 1-3 Days):*\n${soon72.join('\n\n')}\n`;
  }
  if (notYetOpenItems.length > 0) {
    if (showAll || notYetOpenItems.length <= 2) {
      const detailLines = notYetOpenItems.map(
        (it) => `• *[${it.cleanSubject}]* ${it.cleanTitle}\n  _${it.typeBadge}_ | Opens: *${it.opensLabel}* | Due: *${it.dueLabel}*`
      );
      report += `\n⏳ *UPCOMING (Not Yet Open):*\n${detailLines.join('\n\n')}\n`;
    } else {
      const grouped = new Map();
      const sorted = [...notYetOpenItems].sort((a, b) => a.opensMs - b.opensMs);
      for (const it of sorted) {
        const entry = grouped.get(it.opensLabel) || { opensLabel: it.opensLabel, count: 0 };
        entry.count++;
        grouped.set(it.opensLabel, entry);
      }
      const summaryLines = Array.from(grouped.values()).map(
        (g) => `• ⏳ *Not Yet Open:* *${g.count} item(s)* (opens *${g.opensLabel}*)`
      );
      report += `\n⏳ *UPCOMING (Not Yet Open):*\n${summaryLines.join('\n')}\n_Send "status all" to view all ${notYetOpenItems.length} unopened items._\n`;
    }
  }
  if (later.length > 0) {
    report += `\n📅 *OPEN / FUTURE DEADLINES:*\n${later.join('\n\n')}\n`;
  }

  if (options.tipText) {
    report += `\n💡 _Tip: ${options.tipText}_`;
  }

  if (options.footerNote) {
    report += `\n\n${options.footerNote}`;
  }

  return report;
}

/**
 * Formats an explicit sync timeout/error message alongside any cached SQLite deadlines
 */
function buildSyncErrorStatusReport(errorMessage, pending = [], options = {}) {
  const header = `⚠️ *Sidus sync timed out/failed:* ${errorMessage || 'Unknown error'}`;
  if (Array.isArray(pending) && pending.length > 0) {
    const cachedReport = buildDeadlinesStatusReport(pending, options);
    return `${header}\n\nShowing *${pending.length}* cached deadline(s):\n\n${cachedReport}`;
  }
  return `${header}\n\nNo cached deadlines are currently stored in SQLite. Please try \`scan\` in a moment.`;
}

/**
 * Sends one-time urgent warning when a FILE UPLOAD deadline is due soon and no matching file exists.
 * Keyed in alerts_sent by (assignment_id, 'MISSING_FILE_WARNING') so it never repeats.
 */
async function notifyMissingFileWarning(assignment, options = {}) {
  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
  const opensAtIso = assignment.opens_at || assignment.opensAt || null;
  if (opensAtIso) {
    const opensMs = new Date(opensAtIso).getTime();
    if (!Number.isNaN(opensMs) && opensMs > nowMs) {
      return { skipped: true, reason: 'OPENS_IN_FUTURE', opensAt: opensAtIso };
    }
  }

  const milestoneKey = options.milestoneKey || 'MISSING_FILE_WARNING';
  const alreadyDispatched = await db.hasMilestoneAlertBeenSent(assignment.assignment_id, milestoneKey);
  if (alreadyDispatched) {
    return { skipped: true, milestoneKey };
  }

  const msLeft = new Date(assignment.due_date).getTime() - Date.now();
  const hoursLeft = Math.max(0, Math.round(msLeft / (1000 * 60 * 60)));

  const subject = `[URGENT ERP Alert] Missing Completed File: ${assignment.subject} (${hoursLeft}h left)`;

  const items = [
    { label: 'Subject', value: assignment.subject },
    { label: 'Assignment', value: assignment.title },
    { label: 'Due Date', value: `${new Date(assignment.due_date).toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })} IST` },
    { label: 'Time Remaining', value: `ONLY ${hoursLeft} hours left!` },
    {
      label: 'Warning',
      value: 'No completed document matching this assignment was detected in college_assignments/.',
    },
  ];

  const htmlContent = buildHtmlEmail({
    title: 'Urgent: Missing Assignment File',
    badgeText: 'Action Required',
    badgeColor: '#e53e3e',
    items,
    ctaText: 'Open ERP Portal',
    ctaUrl: assignment.portal_url || config.erp.portalUrl,
    footerNote:
      'Please drop your completed PDF or DOCX file into the college_assignments folder right away.',
  });

  const textContent = `URGENT: Missing Assignment File!\n\nSubject: ${assignment.subject}\nAssignment: ${assignment.title}\nDue: ${assignment.due_date}\nHours Left: ${hoursLeft}\n\nPlease place your completed file into college_assignments/ immediately.`;

  const waMessage = `🚨 *URGENT: Assignment Due Soon!*\n\n📌 *Subject:* ${assignment.subject}\n📝 *Assignment:* ${assignment.title}\n⏳ *Time Left:* ${hoursLeft} hours\n⚠️ *Alert:* No matching file found in college_assignments/.\n\nPlease drop your completed PDF/DOCX file into the folder so the agent can auto-submit.`;

  // Email
  const emailRes = await sendEmail({ subject, htmlContent, textContent });
  if (emailRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'EMAIL',
      milestoneKey,
      config.email.recipient,
      subject,
      milestoneKey
    );
  }

  // WhatsApp
  const waAlreadyQueued = await db.hasQueuedWhatsAppAlert(assignment.assignment_id, milestoneKey);
  if (!waAlreadyQueued) {
    const res = await sendWhatsAppMessage({
      textMessage: waMessage,
      assignmentId: assignment.assignment_id,
      alertType: milestoneKey,
    });
    if (res.success && !res.queued) {
      await db.recordAlert(
        assignment.assignment_id,
        'WHATSAPP',
        milestoneKey,
        config.whatsapp.recipientPhone,
        waMessage,
        milestoneKey
      );
    }
  }

  // Telegram
  const tgRes = await sendTelegramMessage(waMessage);
  if (tgRes && tgRes.success) {
    await db.recordAlert(
      assignment.assignment_id,
      'TELEGRAM',
      milestoneKey,
      config.telegram?.chatId || 'TELEGRAM',
      waMessage,
      milestoneKey
    );
  }

  return { skipped: false, milestoneKey };
}

module.exports = {
  notifyNewAssignment,
  notifyDeadlineUpdated,
  notifyUpcomingDeadline,
  notifyAutoSubmitted,
  notifyMissingFileWarning,
  getDeadlineMilestone,
  buildDeadlinesStatusReport,
  buildSyncErrorStatusReport,
  splitMessageIntoChunks,
  formatIstShort,
  sendEmail,
  sendWhatsAppMessage,
  sendWhatsAppDocument,
  sendTelegramMessage,
  sendTelegramDocument,
  isWhatsAppWindowOpen,
  flushQueuedWhatsAppAlerts,
};

