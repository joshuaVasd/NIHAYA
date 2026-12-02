// [FILE: backend/mailer.js] Email sending service (SMTP / Resend) and all HTML email templates for NIHAYA.
// QUICK CTRL+F: [FIND: EMAIL CONFIG] [FIND: SEND EMAIL] [FIND: PASSWORD RESET EMAIL] [FIND: ORDER CONFIRMATION EMAIL] [FIND: PAYMENT VERIFIED EMAIL] [FIND: ORDER STATUS EMAIL] [FIND: INQUIRY REPLY EMAIL]
// Connected to: backend/server.js (calls these functions on auth, checkout, order updates, and inquiry replies), backend/.env (SMTP settings).

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');

const UPLOADS_DIR = path.join(__dirname, 'uploads');
const INLINE_IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const MAX_INLINE_IMAGE_BYTES = 3 * 1024 * 1024;

// [FIND: EMAIL HTML ESCAPE] What it does: Escapes special HTML characters in customer/product text so emails render safely without broken markup. Connected to: all email templates in backend/mailer.js.
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// [FIND: EMAIL FORMAT PESO] What it does: Formats numbers into Philippine Peso format (e.g. PHP 1,299.00) inside emails. Connected to: order email templates.
function formatPeso(amount) {
  return '₱' + (Number(amount) || 0).toLocaleString('en-PH', { maximumFractionDigits: 0 });
}

// [FIND: EMAIL CONFIG] What it does: Reads SMTP host/user/password or Resend API key from environment variables. Connected to: backend/.env and sendMail.
function getMailConfig() {
  const from = (process.env.MAIL_FROM || 'NIHAYA Store <no-reply@nihaya.local>').trim();
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const smtpPort = Number(process.env.SMTP_PORT) || 587;
  const smtpSecure =
    String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || smtpPort === 465;
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').trim();

  if (resendApiKey) {
    return { mode: 'resend', from, resendApiKey };
  }
  if (smtpHost) {
    return { mode: 'smtp', from, smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass };
  }
  return { mode: 'console', from };
}

// [FIND: EXTRACT EMAIL] What it does: Extracts the plain email address from a "Name <email>" string. Connected to: SMTP MAIL FROM / RCPT TO commands.
function extractEmailAddress(headerValue) {
  const str = String(headerValue || '').trim();
  const angleMatch = str.match(/<([^<>\s]+@[^<>\s]+)>/);
  if (angleMatch) return angleMatch[1].trim();
  const bareMatch = str.match(/[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/);
  return (bareMatch ? bareMatch[0] : str).trim();
}

// [FIND: SANITIZE EMAIL HEADER] What it does: Removes newline characters from email headers to prevent header injection. Connected to: buildMimeMessage.
function sanitizeHeaderValue(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

// [FIND: FORMAT EMAIL ADDRESS] What it does: Formats the From/To email header cleanly for MIME messages. Connected to: buildMimeMessage.
function formatAddressHeader(headerValue) {
  const clean = sanitizeHeaderValue(headerValue);
  const email = extractEmailAddress(clean);
  if (!email) return clean;
  if (clean.includes(`<${email}>`)) return clean;
  const displayName = clean.replace(email, '').replace(/[<>"]/g, '').trim();
  return displayName ? `${displayName} <${email}>` : email;
}

// [FIND: EMAIL STATUS SUMMARY] What it does: Reports whether SMTP or Resend email is configured (shown in /api/health and startup logs). Connected to: backend/server.js.
function getMailStatusSummary() {
  const cfg = getMailConfig();
  if (cfg.mode === 'resend') return `Resend API (${extractEmailAddress(cfg.from)})`;
  if (cfg.mode === 'smtp') return `SMTP (${cfg.smtpHost}:${cfg.smtpPort}, tls=${cfg.smtpSecure ? 'implicit' : 'starttls'})`;
  return 'Console preview (no SMTP/Resend configured)';
}

// [FIND: RESEND EMAIL API] What it does: Sends an email through the Resend HTTPS API when RESEND_API_KEY is configured. Connected to: sendMail.
async function sendViaResend(cfg, { to, subject, text, html, attachments = [], replyTo = '', inReplyTo = '', references = '' }) {
  const payload = {
    from: cfg.from,
    to: Array.isArray(to) ? to : [to],
    subject,
    text,
    html,
  };
  if (replyTo) {
    payload.reply_to = formatAddressHeader(replyTo);
  }
  const extraHeaders = {};
  if (inReplyTo) extraHeaders['In-Reply-To'] = sanitizeHeaderValue(inReplyTo);
  if (references) extraHeaders.References = sanitizeHeaderValue(references);
  if (Object.keys(extraHeaders).length > 0) {
    payload.headers = extraHeaders;
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    payload.attachments = attachments.map((att) => ({
      filename: att.filename,
      content: att.base64,
      content_id: att.cid,
    }));
  }

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 300)}`);
  }

  return { delivered: true, mode: 'resend' };
}

// [FIND: BASE64 WRAP] What it does: Wraps base64 email content at 76 characters per line to follow RFC email standards. Connected to: buildMimeMessage.
function wrapBase64(b64) {
  return String(b64 || '').replace(/.{1,76}/g, '$&\r\n').trim();
}

// [FIND: BUILD MIME EMAIL] What it does: Builds the raw multi-part email (plain text + HTML + inline product images) for SMTP. Connected to: sendViaSmtp.
function buildMimeMessage({ from, to, subject, text, html, attachments = [], replyTo = '', inReplyTo = '', references = '' }) {
  const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const altBoundary = `nihaya_alt_${token}`;
  const relBoundary = `nihaya_rel_${token}`;
  const date = new Date().toUTCString();
  const fromEmail = extractEmailAddress(from);
  const domain = (fromEmail.split('@')[1] || 'nihaya.local').replace(/[^a-z0-9.-]/gi, '');
  const messageId = `<${Date.now()}.${Math.random().toString(36).slice(2, 10)}@${domain}>`;
  const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeHeaderValue(subject), 'utf8').toString('base64')}?=`;
  const hasInline = Array.isArray(attachments) && attachments.length > 0;

  const headerLines = [
    `From: ${formatAddressHeader(from)}`,
    `To: ${formatAddressHeader(to)}`,
  ];
  if (replyTo) headerLines.push(`Reply-To: ${formatAddressHeader(replyTo)}`);
  if (inReplyTo) headerLines.push(`In-Reply-To: ${sanitizeHeaderValue(inReplyTo)}`);
  if (references) headerLines.push(`References: ${sanitizeHeaderValue(references)}`);
  headerLines.push(
    `Subject: ${encodedSubject}`,
    `Date: ${date}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    hasInline
      ? `Content-Type: multipart/related; type="multipart/alternative"; boundary="${relBoundary}"`
      : `Content-Type: multipart/alternative; boundary="${altBoundary}"`
  );
  const headers = headerLines.join('\r\n');

  const altPart = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(String(text || ''), 'utf8').toString('base64')),
    `--${altBoundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(Buffer.from(String(html || ''), 'utf8').toString('base64')),
    `--${altBoundary}--`,
  ].join('\r\n');

  let body;
  if (!hasInline) {
    body = `${altPart}\r\n`;
  } else {
    const inlineParts = attachments.map((att) =>
      [
        `--${relBoundary}`,
        `Content-Type: ${att.contentType}; name="${sanitizeHeaderValue(att.filename)}"`,
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${sanitizeHeaderValue(att.cid)}>`,
        `Content-Disposition: inline; filename="${sanitizeHeaderValue(att.filename)}"`,
        '',
        wrapBase64(att.base64),
      ].join('\r\n')
    );

    body = [
      `--${relBoundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      altPart,
      ...inlineParts,
      `--${relBoundary}--`,
      '',
    ].join('\r\n');
  }

  return `${headers}\r\n\r\n${body}`.replace(/\r\n\./g, '\r\n..');
}

// [FIND: SMTP CLIENT] What it does: Connects directly to an SMTP server (Gmail, Mailtrap, etc.) using TLS/STARTTLS and sends the email. Connected to: sendMail and backend/.env SMTP settings.
function sendViaSmtp(cfg, { to, subject, text, html, attachments = [], replyTo = '', inReplyTo = '', references = '' }) {
  return new Promise((resolve, reject) => {
    const timeoutMs = 15000;
    let socket = cfg.smtpSecure
      ? tls.connect({ host: cfg.smtpHost, port: cfg.smtpPort, servername: cfg.smtpHost })
      : net.connect({ host: cfg.smtpHost, port: cfg.smtpPort });

    let settled = false;
    let buffer = '';
    let lineWaiter = null;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      try {
        socket.destroy();
      } catch {

      }
      if (err) reject(err);
      else resolve(result);
    };

    const attachSocketListeners = (sock) => {
      sock.setTimeout(timeoutMs, () => finish(new Error('SMTP connection timed out.')));
      sock.on('error', (err) => finish(err));
      sock.on('close', () => {
        if (!settled) finish(new Error('SMTP connection closed before completing delivery.'));
      });
      sock.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        while (lineWaiter) {
          const idx = buffer.indexOf('\r\n');
          if (idx === -1) break;
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          if (/^\d{3}-/.test(line)) continue;
          const waiter = lineWaiter;
          lineWaiter = null;
          waiter(line);
        }
      });
    };

    const readResponse = () =>
      new Promise((res) => {

        while (true) {
          const idx = buffer.indexOf('\r\n');
          if (idx === -1) break;
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (/^\d{3}-/.test(line)) continue;
          return res(line);
        }
        lineWaiter = res;
      });

    const sendCommand = async (cmd, expectedPrefix) => {
      socket.write(`${cmd}\r\n`);
      const resp = await readResponse();
      if (!resp.startsWith(String(expectedPrefix))) {
        throw new Error(`SMTP error after "${cmd.split(' ')[0]}": ${resp}`);
      }
      return resp;
    };

    attachSocketListeners(socket);

    (async () => {
      const greeting = await readResponse();
      if (!greeting.startsWith('220')) {
        throw new Error(`Unexpected SMTP greeting: ${greeting}`);
      }

      await sendCommand('EHLO nihaya.local', '250');

      if (!cfg.smtpSecure && cfg.smtpPort !== 25) {
        await sendCommand('STARTTLS', '220');
        socket = await new Promise((res, rej) => {
          const upgraded = tls.connect(
            { socket, servername: cfg.smtpHost },
            () => res(upgraded)
          );
          upgraded.on('error', rej);
        });
        buffer = '';
        attachSocketListeners(socket);
        await sendCommand('EHLO nihaya.local', '250');
      }

      if (cfg.smtpUser && cfg.smtpPass) {
        const authToken = Buffer.from(`\0${cfg.smtpUser}\0${cfg.smtpPass}`, 'utf8').toString('base64');
        await sendCommand(`AUTH PLAIN ${authToken}`, '235');
      }

      const envelopeFrom = extractEmailAddress(cfg.from);
      const envelopeTo = extractEmailAddress(to);
      await sendCommand(`MAIL FROM:<${envelopeFrom}>`, '250');
      await sendCommand(`RCPT TO:<${envelopeTo}>`, '250');
      await sendCommand('DATA', '354');

      const mime = buildMimeMessage({
        from: cfg.from,
        to,
        subject,
        text,
        html,
        attachments,
        replyTo,
        inReplyTo,
        references,
      });
      socket.write(`${mime}\r\n.\r\n`);
      const dataResp = await readResponse();
      if (!dataResp.startsWith('250')) {
        throw new Error(`SMTP DATA rejected: ${dataResp}`);
      }

      try {
        await sendCommand('QUIT', '221');
      } catch {

      }

      finish(null, { delivered: true, mode: 'smtp' });
    })().catch((err) => finish(err));
  });
}

// [FIND: SEND EMAIL] What it does: Main entry point that sends an email via Resend or SMTP, or logs a fallback notice if email is not set up. Connected to: all template senders below.
async function sendMail({ to, subject, text, html, attachments = [], replyTo = '', inReplyTo = '', references = '' }) {
  const cfg = getMailConfig();
  if (cfg.mode === 'resend') {
    return sendViaResend(cfg, { to, subject, text, html, attachments, replyTo, inReplyTo, references });
  }
  if (cfg.mode === 'smtp') {
    return sendViaSmtp(cfg, { to, subject, text, html, attachments, replyTo, inReplyTo, references });
  }

  console.log('\n================ [NIHAYA MAIL - CONSOLE PREVIEW] ================');
  console.log(`From    : ${cfg.from}`);
  console.log(`To      : ${to}`);
  if (replyTo) console.log(`Reply-To: ${replyTo}`);
  console.log(`Subject : ${subject}`);
  if (attachments.length > 0) {
    console.log(`Images  : ${attachments.map((a) => `${a.filename} (cid:${a.cid})`).join(', ')}`);
  }
  console.log('-----------------------------------------------------------------');
  console.log(text);
  console.log('=================================================================\n');
  return { delivered: false, mode: 'console' };
}

// [FIND: EMAIL PRODUCT IMAGES] What it does: Reads local uploaded product photos from backend/uploads and attaches them inline (CID) so item thumbnails appear in order emails. Connected to: sendOrderConfirmationEmail and sendAdminNewOrderEmail.
function prepareOrderItemImages(items = []) {
  const attachments = [];
  const srcByImagePath = new Map();
  let counter = 0;

  for (const item of items || []) {
    const rawImg = String(item?.image || '').trim();
    if (!rawImg || srcByImagePath.has(rawImg)) continue;

    const localUploadMatch = rawImg.match(/^(?:https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)?\/?uploads\/([^/?#]+)$/i);
    if (localUploadMatch) {
      const safeFile = path.basename(localUploadMatch[1]);
      const ext = path.extname(safeFile).toLowerCase();
      const contentType = INLINE_IMAGE_MIMES[ext];
      if (!contentType) continue;

      const uploadsRoot = path.resolve(UPLOADS_DIR);
      const fullPath = path.resolve(uploadsRoot, safeFile);
      if (!fullPath.startsWith(uploadsRoot + path.sep)) continue;

      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INLINE_IMAGE_BYTES) continue;
        const base64 = fs.readFileSync(fullPath).toString('base64');
        const cid = `nihaya-item-${counter}@nihaya`;
        counter += 1;
        attachments.push({
          cid,
          filename: safeFile,
          contentType,
          base64,
        });
        srcByImagePath.set(rawImg, `cid:${cid}`);
      } catch {

      }
      continue;
    }

    if (/^https:\/\//i.test(rawImg)) {
      srcByImagePath.set(rawImg, rawImg);
    }
  }

  return { attachments, srcByImagePath };
}

// [FIND: EMAIL ORDER ITEMS TABLE] What it does: Builds the HTML table rows of ordered items (thumbnail, name, color, qty, price) for order emails. Connected to: sendOrderConfirmationEmail and sendAdminNewOrderEmail.
function renderOrderItemsHtmlRows(items = [], srcByImagePath = new Map()) {
  return (items || [])
    .map((item) => {
      const name = String(item?.name || 'Product');
      const color = String(item?.color || '').trim();
      const displayName = color ? `${name} (${color})` : name;
      const qty = Math.max(1, Number(item?.qty ?? item?.quantity) || 1);
      const price = Number(item?.price) || 0;
      const lineTotal = price * qty;
      const rawImg = String(item?.image || '').trim();
      const imgSrc = srcByImagePath.get(rawImg) || '';
      const initial = (name[0] || 'P').toUpperCase();

      const thumbHtml = imgSrc
        ? `<img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(name)}" width="56" height="56" style="display:block;width:56px;height:56px;object-fit:cover;border-radius:8px;border:1px solid #e2ebe5;background:#f4f7f5;" />`
        : `<div style="width:56px;height:56px;line-height:56px;text-align:center;border-radius:8px;background:#edf7f1;color:#0f6b36;font-weight:700;font-size:18px;border:1px solid #d5e8dc;">${escapeHtml(initial)}</div>`;

      return `
        <tr>
          <td style="padding:10px 12px 10px 0;border-bottom:1px solid #eef3f0;width:56px;vertical-align:middle;">
            ${thumbHtml}
          </td>
          <td style="padding:10px 8px 10px 0;border-bottom:1px solid #eef3f0;vertical-align:middle;">
            <div style="font-weight:600;color:#12301f;font-size:14px;">${escapeHtml(displayName)}</div>
            <div style="font-size:12px;color:#5c7366;margin-top:2px;">Qty: ${qty} &times; ${escapeHtml(formatPeso(price))}</div>
          </td>
          <td style="padding:10px 0;border-bottom:1px solid #eef3f0;text-align:right;font-weight:600;color:#0f6b36;white-space:nowrap;vertical-align:middle;">
            ${escapeHtml(formatPeso(lineTotal))}
          </td>
        </tr>`;
    })
    .join('');
}

// [FIND: EMAIL LAYOUT] What it does: Wraps email content in the branded NIHAYA header and footer layout. Connected to: all email templates in backend/mailer.js.
function wrapEmailLayout(title, bodyHtml) {
  return `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#f4f7f5;font-family:Inter,Arial,sans-serif;color:#12301f;">
    <div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:12px;border:1px solid #e2ebe5;overflow:hidden;">
      <div style="background:#0f6b36;padding:20px 24px;color:#ffffff;">
        <strong style="font-size:18px;letter-spacing:0.5px;">NIHAYA</strong>
        <div style="font-size:12px;opacity:0.9;margin-top:2px;">Cellphones, Laptops &amp; Accessories · Daet</div>
      </div>
      <div style="padding:24px;font-size:14px;line-height:1.6;">
        <h2 style="margin:0 0 12px;font-size:18px;color:#12301f;">${escapeHtml(title)}</h2>
        ${bodyHtml}
      </div>
      <div style="padding:14px 24px;background:#f8faf9;border-top:1px solid #e2ebe5;font-size:12px;color:#5c7366;">
        Dolor Hotel Bldg., Vinzons Ave, Daet, Camarines Norte · Open Daily 9:00 AM – 9:00 PM
      </div>
    </div>
  </body>
</html>`;
}

// [FIND: PASSWORD RESET EMAIL] What it does: Sends an admin their one-time password reset link (expires in 15 minutes). Connected to: POST /api/auth/forgot-password in backend/server.js and admin/forgot-password.html.
async function sendPasswordResetEmail({ to, fullName, resetUrl, expiresMinutes = 15 }) {
  const subject = 'Reset your NIHAYA Admin password';
  const greeting = fullName ? `Hi ${fullName},` : 'Hi,';
  const text = [
    greeting,
    '',
    'We received a request to reset your NIHAYA Admin password.',
    `Open the link below within ${expiresMinutes} minutes to set a new password:`,
    resetUrl,
    '',
    'If you did not request this, you can safely ignore this email.',
  ].join('\n');

  const html = wrapEmailLayout(
    'Reset your password',
    `
      <p>${escapeHtml(greeting)}</p>
      <p>We received a request to reset your NIHAYA Admin password. Click the button below within <strong>${expiresMinutes} minutes</strong> to choose a new password.</p>
      <p style="margin:22px 0;">
        <a href="${escapeHtml(resetUrl)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:8px;">Reset Password</a>
      </p>
      <p style="font-size:12px;color:#5c7366;word-break:break-all;">Or copy this link: ${escapeHtml(resetUrl)}</p>
      <p style="font-size:12px;color:#5c7366;">If you did not request a password reset, you can safely ignore this email.</p>
    `
  );

  return sendMail({ to, subject, text, html });
}

// [FIND: USERNAME REMINDER EMAIL] What it does: Sends an admin their login username when they forget it. Connected to: POST /api/auth/forgot-username in backend/server.js and admin/forgot-username.html.
async function sendUsernameReminderEmail({ to, fullName, username, loginUrl }) {
  const subject = 'Your NIHAYA Admin username';
  const greeting = fullName ? `Hi ${fullName},` : 'Hi,';
  const text = [
    greeting,
    '',
    `Your NIHAYA Admin username is: ${username}`,
    `Log in here: ${loginUrl}`,
    '',
    'You can also log in using your registered email address.',
  ].join('\n');

  const html = wrapEmailLayout(
    'Your admin username',
    `
      <p>${escapeHtml(greeting)}</p>
      <p>Your NIHAYA Admin username is:</p>
      <p style="padding:12px 16px;background:#f4f7f5;border-radius:8px;font-size:16px;font-weight:700;color:#0f6b36;">${escapeHtml(username)}</p>
      <p style="margin:20px 0;">
        <a href="${escapeHtml(loginUrl)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 20px;border-radius:8px;">Go to Admin Login</a>
      </p>
      <p style="font-size:12px;color:#5c7366;">You can also log in using your registered email address.</p>
    `
  );

  return sendMail({ to, subject, text, html });
}

// [FIND: EMAIL CHECK PICKUP] What it does: Checks if an order is Store Pickup or Home Delivery so emails show the right wording. Connected to: order email templates.
function isPickupOrder(order) {
  return String(order?.deliveryMethod || '').toLowerCase().includes('pickup');
}

// [FIND: ORDER CONFIRMATION EMAIL] What it does: Sends the customer an order receipt with item list, total, delivery/pickup details, and live tracking link. Connected to: POST /api/public/orders in backend/server.js.
async function sendOrderConfirmationEmail({ order, trackingUrl, statusApiUrl }) {
  const orderTrackUrl = trackingUrl || statusApiUrl || '';
  const pickup = isPickupOrder(order);
  const deliveryLabel = order.deliveryMethod || 'Delivery (LBC)';
  const shippingRowLabel = pickup ? deliveryLabel : `Shipping (${deliveryLabel})`;
  const shippingDisplay = Number(order.shipping) === 0 ? 'Free' : formatPeso(order.shipping);
  const addressLabel = pickup ? 'Pickup Location' : 'Delivery Address';
  const subject = `Order #${order.id} received — NIHAYA`;
  const itemsText = (order.items || [])
    .map((i) => `- ${i.name}${i.color ? ` (${i.color})` : ''} x ${i.qty} (${formatPeso(i.price * i.qty)})`)
    .join('\n');

  const text = [
    `Hi ${order.customerName},`,
    '',
    `Thank you for shopping with NIHAYA! We have received your order #${order.id}.`,
    '',
    'Order Summary:',
    itemsText,
    `Subtotal: ${formatPeso(order.subtotal)}`,
    Number(order.discount) > 0
      ? `Discount${order.promoCode ? ` (${order.promoCode})` : ''}: -${formatPeso(order.discount)}`
      : '',
    `${shippingRowLabel}: ${shippingDisplay}`,
    `Total: ${formatPeso(order.total)}`,
    '',
    `Fulfillment: ${deliveryLabel}`,
    `${addressLabel}: ${order.address}`,
    `Payment Method: ${order.paymentMethod}`,
    `Payment Status: ${order.paymentStatus}`,
    `Order Status: ${order.status}`,
    orderTrackUrl ? `\nTrack your order: ${orderTrackUrl}` : '',
    '',
    pickup
      ? 'We will email you again once your payment is verified and your order is ready for pickup at our Daet store.'
      : 'We will email you again once your payment is verified and your order is on its way.',
  ].join('\n');

  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  const html = wrapEmailLayout(
    `Order #${order.id} received`,
    `
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Thank you for shopping with NIHAYA! We have received your order and will verify your QRPh payment shortly.</p>
      <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">
        ${itemsHtml}
        <tr>
          <td colspan="2" style="padding:8px 0 4px;color:#5c7366;">Subtotal</td>
          <td style="padding:8px 0 4px;text-align:right;">${escapeHtml(formatPeso(order.subtotal))}</td>
        </tr>
        ${
          Number(order.discount) > 0
            ? `<tr>
                 <td colspan="2" style="padding:4px 0;color:#0f6b36;">Discount${order.promoCode ? ` (${escapeHtml(order.promoCode)})` : ''}</td>
                 <td style="padding:4px 0;text-align:right;color:#0f6b36;font-weight:600;">-${escapeHtml(formatPeso(order.discount))}</td>
               </tr>`
            : ''
        }
        <tr>
          <td colspan="2" style="padding:4px 0;color:#5c7366;">${escapeHtml(shippingRowLabel)}</td>
          <td style="padding:4px 0;text-align:right;">${escapeHtml(shippingDisplay)}</td>
        </tr>
        <tr>
          <td colspan="2" style="padding:8px 0;font-weight:700;font-size:15px;">Total</td>
          <td style="padding:8px 0;text-align:right;font-weight:700;font-size:15px;color:#0f6b36;">${escapeHtml(formatPeso(order.total))}</td>
        </tr>
      </table>
      <p style="font-size:13px;color:#5c7366;">
        <strong>Order Number:</strong> #${escapeHtml(order.id)}<br />
        <strong>Order Date:</strong> ${escapeHtml(order.date || new Date().toISOString().slice(0, 10))}<br />
        <strong>Order Status:</strong> ${escapeHtml(order.status)}<br />
        <strong>Fulfillment:</strong> ${escapeHtml(deliveryLabel)}<br />
        <strong>Payment:</strong> ${escapeHtml(order.paymentMethod)} (${escapeHtml(order.paymentStatus)})<br />
        <strong>${escapeHtml(addressLabel)}:</strong> ${escapeHtml(order.address)}
      </p>
      ${
        orderTrackUrl
          ? `<p style="margin:20px 0;">
               <a href="${escapeHtml(orderTrackUrl)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:11px 22px;border-radius:8px;">Track Your Order</a>
             </p>
             <p style="font-size:12px;color:#5c7366;word-break:break-all;">Or copy this link: ${escapeHtml(orderTrackUrl)}</p>`
          : ''
      }
      <p>${
        pickup
          ? 'We will send another update as soon as your payment is verified and your order is ready for pickup.'
          : 'We will send another update as soon as your payment is verified and your order ships.'
      }</p>
    `
  );

  return sendMail({ to: order.email, subject, text, html, attachments });
}

// [FIND: ADMIN NEW ORDER EMAIL] What it does: Alerts the store admin by email whenever a customer places a new order. Connected to: POST /api/public/orders in backend/server.js.
async function sendAdminNewOrderEmail({ to, order, adminOrdersUrl }) {
  const pickup = isPickupOrder(order);
  const deliveryLabel = order.deliveryMethod || 'Delivery (LBC)';
  const shippingRowLabel = pickup ? deliveryLabel : `Shipping (${deliveryLabel})`;
  const shippingDisplay = Number(order.shipping) === 0 ? 'Free' : formatPeso(order.shipping);
  const addressLabel = pickup ? 'Pickup Location' : 'Delivery Address';
  const subject = `New Order #${order.id} (${formatPeso(order.total)}) — NIHAYA Admin`;
  const itemsText = (order.items || [])
    .map((i) => `- ${i.name}${i.color ? ` (${i.color})` : ''} x ${i.qty} (${formatPeso(i.price * i.qty)})`)
    .join('\n');

  const text = [
    `A new customer order has been placed on NIHAYA!`,
    '',
    `Order Number: #${order.id}`,
    `Customer: ${order.customerName}`,
    `Email: ${order.email}`,
    `Phone: ${order.phone || 'Not provided'}`,
    `Fulfillment: ${deliveryLabel}`,
    `${addressLabel}: ${order.address || 'Not provided'}`,
    order.notes ? `Notes: ${order.notes}` : '',
    '',
    'Items:',
    itemsText,
    `Subtotal: ${formatPeso(order.subtotal)}`,
    `${shippingRowLabel}: ${shippingDisplay}`,
    `Total: ${formatPeso(order.total)}`,
    '',
    `Payment Method: ${order.paymentMethod}`,
    `Payment Status: ${order.paymentStatus}`,
    adminOrdersUrl ? `\nReview in Admin Portal: ${adminOrdersUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  const html = wrapEmailLayout(
    `New Order #${order.id} received`,
    `
      <p>A new customer order was just placed in your NIHAYA store.</p>
      <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">
        ${itemsHtml}
        <tr>
          <td colspan="2" style="padding:8px 0 4px;color:#5c7366;">Subtotal</td>
          <td style="padding:8px 0 4px;text-align:right;">${escapeHtml(formatPeso(order.subtotal))}</td>
        </tr>
        ${
          Number(order.discount) > 0
            ? `<tr>
                 <td colspan="2" style="padding:4px 0;color:#0f6b36;">Discount${order.promoCode ? ` (${escapeHtml(order.promoCode)})` : ''}</td>
                 <td style="padding:4px 0;text-align:right;color:#0f6b36;font-weight:600;">-${escapeHtml(formatPeso(order.discount))}</td>
               </tr>`
            : ''
        }
        <tr>
          <td colspan="2" style="padding:4px 0;color:#5c7366;">${escapeHtml(shippingRowLabel)}</td>
          <td style="padding:4px 0;text-align:right;">${escapeHtml(shippingDisplay)}</td>
        </tr>
        <tr>
          <td colspan="2" style="padding:8px 0;font-weight:700;font-size:15px;">Total</td>
          <td style="padding:8px 0;text-align:right;font-weight:700;font-size:15px;color:#0f6b36;">${escapeHtml(formatPeso(order.total))}</td>
        </tr>
      </table>
      <p style="font-size:13px;color:#5c7366;">
        <strong>Customer:</strong> ${escapeHtml(order.customerName)}<br />
        <strong>Email:</strong> ${escapeHtml(order.email)}<br />
        <strong>Mobile:</strong> ${escapeHtml(order.phone || 'Not provided')}<br />
        <strong>Fulfillment:</strong> ${escapeHtml(deliveryLabel)}<br />
        <strong>${escapeHtml(addressLabel)}:</strong> ${escapeHtml(order.address || 'Not provided')}<br />
        <strong>Payment:</strong> ${escapeHtml(order.paymentMethod)} (${escapeHtml(order.paymentStatus)})
        ${order.notes ? `<br /><strong>Notes:</strong> ${escapeHtml(order.notes)}` : ''}
      </p>
      ${
        adminOrdersUrl
          ? `<p style="margin:20px 0;">
               <a href="${escapeHtml(adminOrdersUrl)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 20px;border-radius:8px;">Open Order in Admin Panel</a>
             </p>`
          : ''
      }
    `
  );

  return sendMail({ to, subject, text, html, attachments });
}

// [FIND: PAYMENT VERIFIED EMAIL] What it does: Emails the customer when the admin marks their QRPh payment as Paid/Verified. Connected to: PATCH /api/orders/:id/payment-status in backend/server.js.
async function sendPaymentVerifiedEmail({ order, trackingUrl = '' }) {
  const pickup = isPickupOrder(order);
  const subject = `Payment verified for Order #${order.id} — NIHAYA`;
  const text = [
    `Hi ${order.customerName},`,
    '',
    `Good news! Your ${order.paymentMethod} payment of ${formatPeso(order.total)} for Order #${order.id} has been verified.`,
    `Current Order Status: ${order.status}`,
    trackingUrl ? `\nTrack your order: ${trackingUrl}` : '',
    '',
    pickup
      ? 'We are now preparing your items for pickup at our Daet store and will notify you once ready.'
      : 'We are now preparing your items and will notify you once your order ships.',
  ].join('\n');

  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  const html = wrapEmailLayout(
    `Payment verified — Order #${order.id}`,
    `
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Good news! Your <strong>${escapeHtml(order.paymentMethod)}</strong> payment of <strong>${escapeHtml(formatPeso(order.total))}</strong> for Order <strong>#${escapeHtml(order.id)}</strong> has been verified.</p>
      <p style="padding:10px 14px;background:#edf7f1;border-radius:8px;color:#0f6b36;font-weight:600;">Payment Status: Paid</p>
      ${itemsHtml ? `<table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">${itemsHtml}</table>` : ''}
      ${
        trackingUrl
          ? `<p style="margin:20px 0;">
               <a href="${escapeHtml(trackingUrl)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 20px;border-radius:8px;">Track Your Order</a>
             </p>
             <p style="font-size:12px;color:#5c7366;word-break:break-all;">Or copy this link: ${escapeHtml(trackingUrl)}</p>`
          : ''
      }
      <p>${
        pickup
          ? 'We are preparing your order for store pickup and will notify you as soon as it is ready.'
          : 'We are preparing your order and will notify you once it is on its way.'
      }</p>
    `
  );

  return sendMail({ to: order.email, subject, text, html, attachments });
}

// [FIND: ORDER STATUS EMAIL] What it does: Emails the customer whenever the admin updates order status (Processing, Ready to Pickup, Shipped, Delivered, Completed, or Cancelled). Connected to: PATCH /api/orders/:id/status in backend/server.js.
async function sendOrderStatusUpdateEmail({ order, trackingUrl = '' }) {
  const pickup = isPickupOrder(order);
  const statusMessages = {
    Processing: pickup
      ? 'Your order is now being prepared for pickup at our Daet store.'
      : 'Your order is now being packed and prepared at our Daet store.',
    Shipped: pickup
      ? 'Your order is ready for pickup at our Daet store (Dolor Hotel Bldg., Vinzons Ave, Daet).'
      : 'Your order has been handed over for delivery and is on its way to you.',
    'Ready to Pickup':
      'Your order is ready for pickup at our Daet store (Dolor Hotel Bldg., Vinzons Ave, Daet). Please bring your order number when claiming your items.',
    Completed:
      'Your order has been picked up and completed. Please keep your receipt and original box for our 3-day replacement and 1-month service warranty.',
    Delivered: pickup
      ? 'Your order has been picked up. Please keep your receipt and original box for our 3-day replacement and 1-month service warranty.'
      : 'Your order has been marked as delivered. Please keep your receipt and original box for our 3-day replacement and 1-month service warranty.',
    Cancelled: 'Your order has been cancelled. If you have any questions or need assistance, please contact our store.',
  };
  const detail = statusMessages[order.status] || `Your order status is now ${order.status}.`;
  const subject = `Order #${order.id} is now ${order.status} — NIHAYA`;

  const trackingNo = String(order.trackingNumber || '').trim();

  const text = [
    `Hi ${order.customerName},`,
    '',
    `Your NIHAYA Order #${order.id} status has been updated to: ${order.status}`,
    detail,
    trackingNo && !pickup ? `\nLBC Tracking Number: ${trackingNo}` : '',
    '',
    `Order Total: ${formatPeso(order.total)}`,
    trackingUrl ? `\nTrack your order: ${trackingUrl}` : '',
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  const html = wrapEmailLayout(
    `Order #${order.id} — ${order.status}`,
    `
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Your NIHAYA Order <strong>#${escapeHtml(order.id)}</strong> status has been updated:</p>
      <p style="padding:10px 14px;background:#f4f7f5;border-radius:8px;color:#12301f;font-weight:700;">Status: ${escapeHtml(order.status)}</p>
      <p>${escapeHtml(detail)}</p>
      ${
        trackingNo && !pickup
          ? `<div style="margin:14px 0;padding:12px 14px;background:#edf7f1;border:1px solid #cce7d6;border-radius:8px;font-size:13.5px;color:#12301f;">
               <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#0f6b36;">LBC Delivery Tracking</div>
               <div style="margin-top:4px;"><strong>LBC Tracking #:</strong> ${escapeHtml(trackingNo)}</div>
             </div>`
          : ''
      }
      ${itemsHtml ? `<table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">${itemsHtml}</table>` : ''}
      ${
        trackingUrl
          ? `<p style="margin:20px 0;">
               <a href="${escapeHtml(trackingUrl)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 20px;border-radius:8px;">View Live Order Status</a>
             </p>
             <p style="font-size:12px;color:#5c7366;word-break:break-all;">Or copy this link: ${escapeHtml(trackingUrl)}</p>`
          : ''
      }
    `
  );

  return sendMail({ to: order.email, subject, text, html, attachments });
}

// [FIND: INQUIRY REPLY EMAIL] What it does: Emails the admin reply back to a customer who submitted the Contact Us form. Connected to: POST /api/inquiries/:id/reply in backend/server.js and admin/customers.html.
async function sendInquiryReplyEmail({ inquiry, subject, replyMessage, adminName = '', replyTo = '' }) {
  const cfg = getMailConfig();
  const safeSubject = sanitizeHeaderValue(subject) || `Re: Your inquiry to NIHAYA (#${inquiry.id})`;
  const finalSubject = /^re:/i.test(safeSubject) ? safeSubject : `Re: ${safeSubject}`;
  const cleanReply = String(replyMessage || '').trim();
  const originalMsg = String(inquiry.message || '').trim();
  const senderLabel = adminName ? `${adminName} — NIHAYA Support` : 'NIHAYA Support Team';
  const effectiveReplyTo = replyTo || extractEmailAddress(cfg.from);

  const text = [
    `Hi ${inquiry.name || 'there'},`,
    '',
    cleanReply,
    '',
    'Best regards,',
    senderLabel,
    '',
    '---',
    `Original Inquiry (#${inquiry.id}${inquiry.date ? `, ${inquiry.date}` : ''}):`,
    originalMsg,
  ].join('\n');

  const htmlReply = escapeHtml(cleanReply).replace(/\r?\n/g, '<br />');
  const htmlOriginal = escapeHtml(originalMsg).replace(/\r?\n/g, '<br />');

  const html = wrapEmailLayout(
    finalSubject,
    `
      <p>Hi ${escapeHtml(inquiry.name || 'there')},</p>
      <div style="margin:14px 0;color:#12301f;font-size:14px;line-height:1.65;">${htmlReply}</div>
      <p style="margin-top:20px;color:#12301f;">
        Best regards,<br />
        <strong>${escapeHtml(senderLabel)}</strong>
      </p>
      ${
        originalMsg
          ? `<div style="margin-top:22px;padding:12px 14px;background:#f4f7f5;border-left:3px solid #0f6b36;border-radius:6px;font-size:12.5px;color:#5c7366;">
               <div style="font-weight:600;color:#12301f;margin-bottom:6px;">Your original inquiry (#${escapeHtml(inquiry.id)}${inquiry.date ? ` &middot; ${escapeHtml(inquiry.date)}` : ''})</div>
               <div>${htmlOriginal}</div>
             </div>`
          : ''
      }
    `
  );

  return sendMail({
    to: inquiry.email,
    subject: finalSubject,
    text,
    html,
    replyTo: effectiveReplyTo,
  });
}

// [FIND: MAILER EXPORTS] What it does: Exports all email sender functions to backend/server.js.
module.exports = {
  getMailConfig,
  getMailStatusSummary,
  sendMail,
  sendPasswordResetEmail,
  sendUsernameReminderEmail,
  sendOrderConfirmationEmail,
  sendAdminNewOrderEmail,
  sendPaymentVerifiedEmail,
  sendOrderStatusUpdateEmail,
  sendInquiryReplyEmail,
};

