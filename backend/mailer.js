// ============================================================================
// FILE: backend/mailer.js
// WHAT IT DOES:
//   Sends all NIHAYA emails using either:
//     1. Resend HTTPS API (if RESEND_API_KEY is in backend/.env), OR
//     2. Direct SMTP server (if SMTP_HOST is in backend/.env), OR
//     3. Console Preview (prints the email to the terminal when neither is set).
//   Also builds the branded HTML + plain-text templates for password resets,
//   username reminders, order receipts, admin alerts, status updates, and replies.
//
// SEARCH TAGS:
//   [SEARCH: MAIL-CONFIG]     [SEARCH: MAIL-SMTP]        [SEARCH: MAIL-RESEND]
//   [SEARCH: EMAIL-ORDER]     [SEARCH: EMAIL-AUTH]       [SEARCH: EMAIL-INQUIRY]
// ============================================================================

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');

// [EMAIL_DELIVERY] Resolve the uploads folder path from the environment variable or default to the local backend uploads directory.
const UPLOADS_DIR = process.env.NIHAYA_UPLOADS_DIR || path.join(__dirname, 'uploads');
// [EMAIL_DELIVERY] Cap inline email product images at 3 MB so emails stay fast and accepted by mail providers.
const MAX_INLINE_IMAGE_BYTES = 3 * 1024 * 1024;
// [EMAIL_DELIVERY] Map supported product image file extensions to their standard MIME content types for email embedding.
const INLINE_IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

// ----------------------------------------------------------------------------
// 1. SMALL FORMATTING & HEADER HELPERS
// ----------------------------------------------------------------------------

// [EMAIL_DELIVERY] Escapes special HTML characters in customer and order text so emails render safely without broken markup or injection.
function escapeHtml(value) {
  // [EMAIL_DELIVERY] Convert the input to a string and replace HTML-sensitive characters with their safe entity equivalents.
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// [EMAIL_DELIVERY] Formats numeric prices into Philippine Peso strings so customers and admins see familiar currency amounts in emails.
function formatPeso(amount) {
  // [EMAIL_DELIVERY] Convert the amount to a whole number with Philippine locale commas and prepend the peso sign.
  return '₱' + (Number(amount) || 0).toLocaleString('en-PH', { maximumFractionDigits: 0 });
}

// [EMAIL_DELIVERY] Checks whether an order is for store pickup so email wording adapts between pickup and courier delivery.
function isPickupOrder(order) {
  // [EMAIL_DELIVERY] Inspect the order delivery method in lowercase and return true if it mentions pickup.
  return String(order?.deliveryMethod || '').toLowerCase().includes('pickup');
}

// [EMAIL_DELIVERY] Extracts a plain email address from a formatted address header for SMTP envelopes and sender display.
function extractEmailAddress(headerValue) {
  // [EMAIL_DELIVERY] Convert the header value to a trimmed string so pattern matching works cleanly.
  const str = String(headerValue || '').trim();
  // [EMAIL_DELIVERY] Look for an email address enclosed inside angle brackets such as Name <user@domain>.
  const angleMatch = str.match(/<([^<>\s]+@[^<>\s]+)>/);
  // [EMAIL_DELIVERY] Return the captured address from the angle brackets immediately if one was found.
  if (angleMatch) return angleMatch[1].trim();
  // [EMAIL_DELIVERY] Fall back to matching a bare email address anywhere in the string.
  const bareMatch = str.match(/[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/);
  // [EMAIL_DELIVERY] Return the matched email address or the original trimmed string if no pattern matched.
  return (bareMatch ? bareMatch[0] : str).trim();
}

// [EMAIL_DELIVERY] Removes line breaks from email header values to protect outgoing customer and admin mail from header injection.
function sanitizeHeader(value) {
  // [EMAIL_DELIVERY] Replace carriage returns and newlines with spaces and trim leading or trailing whitespace.
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

// [EMAIL_DELIVERY] Normalizes sender and recipient headers into a clean display-name and email format for mail providers.
function formatAddressHeader(headerValue) {
  // [EMAIL_DELIVERY] Strip unsafe line breaks from the raw header value before parsing.
  const clean = sanitizeHeader(headerValue);
  // [EMAIL_DELIVERY] Extract the underlying email address from the cleaned header string.
  const email = extractEmailAddress(clean);
  // [EMAIL_DELIVERY] Return the cleaned string as-is when no email address could be extracted.
  if (!email) return clean;
  // [EMAIL_DELIVERY] Return the header directly if it already wraps the email address in angle brackets.
  if (clean.includes(`<${email}>`)) return clean;
  // [EMAIL_DELIVERY] Remove the email address and punctuation to isolate any optional display name.
  const displayName = clean.replace(email, '').replace(/[<>"]/g, '').trim();
  // [EMAIL_DELIVERY] Format the header as "Name <email>" when a display name exists, or return just the email.
  return displayName ? `${displayName} <${email}>` : email;
}

// ----------------------------------------------------------------------------
// 2. MAIL TRANSPORT CONFIG (RESEND / SMTP / CONSOLE)
// ----------------------------------------------------------------------------

// [SEARCH: MAIL-CONFIG] Picks the mail delivery mode from environment variables.
// [EMAIL_DELIVERY] Reads email environment settings so the store chooses between Resend, SMTP, or local console preview.
function getMailConfig() {
  // [EMAIL_DELIVERY] Read the sender address from MAIL_FROM or fall back to the default NIHAYA Store sender.
  const from = (process.env.MAIL_FROM || 'NIHAYA Store <no-reply@nihaya.local>').trim();
  // [EMAIL_DELIVERY] Read the Resend API key if the deployment uses Resend HTTPS delivery.
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  // [EMAIL_DELIVERY] Read the SMTP server hostname if the deployment sends directly via SMTP.
  const smtpHost = (process.env.SMTP_HOST || '').trim();
  // [EMAIL_DELIVERY] Parse the SMTP port number and default to port 587 when omitted or invalid.
  const smtpPort = Number(process.env.SMTP_PORT) || 587;
  // [EMAIL_DELIVERY] Enable implicit TLS when SMTP_SECURE is true or when the standard secure port 465 is used.
  const smtpSecure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || smtpPort === 465;
  // [EMAIL_DELIVERY] Read the optional SMTP login username from the environment.
  const smtpUser = (process.env.SMTP_USER || '').trim();
  // [EMAIL_DELIVERY] Read the optional SMTP login password from the environment.
  const smtpPass = (process.env.SMTP_PASS || '').trim();

  // [EMAIL_DELIVERY] Prefer Resend API mode whenever a Resend API key is configured.
  if (resendApiKey) return { mode: 'resend', from, resendApiKey };
  // [EMAIL_DELIVERY] Use direct SMTP mode when no Resend key is set and an SMTP host is configured.
  if (smtpHost) return { mode: 'smtp', from, smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass };
  // [EMAIL_DELIVERY] Fall back to console preview mode when neither Resend nor SMTP credentials are provided.
  return { mode: 'console', from };
}

// [EMAIL_DELIVERY] Returns a human-readable summary of the active email provider for server startup logs and admin diagnostics.
function getMailStatusSummary() {
  // [EMAIL_DELIVERY] Load the active mail configuration to inspect which transport mode is enabled.
  const cfg = getMailConfig();
  // [EMAIL_DELIVERY] Report Resend API mode along with the configured sender address when Resend is active.
  if (cfg.mode === 'resend') return `Resend API (${extractEmailAddress(cfg.from)})`;
  // [EMAIL_DELIVERY] Report the SMTP host, port, and TLS negotiation style when direct SMTP is active.
  if (cfg.mode === 'smtp') return `SMTP (${cfg.smtpHost}:${cfg.smtpPort}, tls=${cfg.smtpSecure ? 'implicit' : 'starttls'})`;
  // [EMAIL_DELIVERY] Report console preview mode when no external mail provider is configured.
  return 'Console preview (no SMTP/Resend configured)';
}

// [SEARCH: MAIL-RESEND] Sends an email via the Resend HTTPS API using Node's built-in fetch().
// [EMAIL_DELIVERY] Delivers an outgoing customer or admin email through the Resend HTTPS API.
async function sendViaResend(cfg, { to, subject, text, html, attachments = [], replyTo = '', inReplyTo = '', references = '' }) {
  // [EMAIL_DELIVERY] Build the base JSON payload containing sender, recipient list, subject, and text/HTML bodies.
  const payload = {
    from: cfg.from,
    to: Array.isArray(to) ? to : [to],
    subject,
    text,
    html,
  };
  // [EMAIL_DELIVERY] Attach a formatted Reply-To address when replies should route to a specific support inbox.
  if (replyTo) payload.reply_to = formatAddressHeader(replyTo);

  // [EMAIL_DELIVERY] Initialize an object for optional email threading headers.
  const extraHeaders = {};
  // [EMAIL_DELIVERY] Include a sanitized In-Reply-To header when continuing an existing email thread.
  if (inReplyTo) extraHeaders['In-Reply-To'] = sanitizeHeader(inReplyTo);
  // [EMAIL_DELIVERY] Include a sanitized References header to preserve multi-message conversation threading.
  if (references) extraHeaders.References = sanitizeHeader(references);
  // [EMAIL_DELIVERY] Add the custom headers object to the Resend payload only if at least one threading header is present.
  if (Object.keys(extraHeaders).length > 0) payload.headers = extraHeaders;

  // [EMAIL_DELIVERY] Map inline image attachments into Resend's expected filename, base64 content, and content_id fields when present.
  if (attachments.length > 0) {
    // [EMAIL_DELIVERY] Convert each local inline image object into the attachment format required by the Resend API.
    payload.attachments = attachments.map((att) => ({
      filename: att.filename,
      content: att.base64,
      content_id: att.cid,
    }));
  }

  // [EMAIL_DELIVERY] Send the serialized email payload to the Resend API endpoint using Bearer token authentication.
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  // [EMAIL_DELIVERY] Check whether the Resend API returned an HTTP error and raise a descriptive exception if it failed.
  if (!res.ok) {
    // [EMAIL_DELIVERY] Read up to 300 characters of the error response body without throwing if reading fails.
    const errText = await res.text().catch(() => '');
    // [EMAIL_DELIVERY] Throw an error containing the HTTP status code and trimmed Resend error details.
    throw new Error(`Resend API error (${res.status}): ${errText.slice(0, 300)}`);
  }
  // [EMAIL_DELIVERY] Return a confirmation object indicating the email was delivered via Resend.
  return { delivered: true, mode: 'resend' };
}

// [EMAIL_DELIVERY] Wraps base64-encoded email content into 76-character lines to comply with standard MIME formatting rules.
function wrapBase64(b64) {
  // [EMAIL_DELIVERY] Split the base64 string into 76-character chunks separated by CRLF line breaks and trim trailing whitespace.
  return String(b64 || '').replace(/.{1,76}/g, '$&\r\n').trim();
}

// [EMAIL_DELIVERY] Assembles a complete RFC-compliant MIME message with plain text, HTML, and optional inline product thumbnails for SMTP delivery.
function buildMimeMessage({ from, to, subject, text, html, attachments = [], replyTo = '', inReplyTo = '', references = '' }) {
  // [EMAIL_DELIVERY] Generate a unique random token to prevent MIME boundary collisions inside the message body.
  const token = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  // [EMAIL_DELIVERY] Define the MIME boundary separating the plain-text and HTML versions of the email.
  const altBoundary = `nihaya_alt_${token}`;
  // [EMAIL_DELIVERY] Define the outer MIME boundary linking the email body with inline image attachments.
  const relBoundary = `nihaya_rel_${token}`;
  // [EMAIL_DELIVERY] Extract and sanitize the sender domain so the generated Message-ID uses a valid hostname.
  const domain = (extractEmailAddress(from).split('@')[1] || 'nihaya.local').replace(/[^a-z0-9.-]/gi, '');
  // [EMAIL_DELIVERY] Construct a unique Message-ID header so mail clients can track and thread the email.
  const messageId = `<${Date.now()}.${Math.random().toString(36).slice(2, 10)}@${domain}>`;
  // [EMAIL_DELIVERY] Encode the sanitized subject in UTF-8 base64 so symbols like the peso sign and em-dash display cleanly.
  const encodedSubject = `=?UTF-8?B?${Buffer.from(sanitizeHeader(subject), 'utf8').toString('base64')}?=`;
  // [EMAIL_DELIVERY] Check whether inline product thumbnails are attached so the proper multipart structure is chosen.
  const hasInline = attachments.length > 0;

  // [EMAIL_DELIVERY] Start the MIME header list with formatted From and To address headers.
  const headerLines = [
    `From: ${formatAddressHeader(from)}`,
    `To: ${formatAddressHeader(to)}`,
  ];
  // [EMAIL_DELIVERY] Add a formatted Reply-To header if a custom reply address was specified.
  if (replyTo) headerLines.push(`Reply-To: ${formatAddressHeader(replyTo)}`);
  // [EMAIL_DELIVERY] Add a sanitized In-Reply-To header when replying to a prior message ID.
  if (inReplyTo) headerLines.push(`In-Reply-To: ${sanitizeHeader(inReplyTo)}`);
  // [EMAIL_DELIVERY] Add a sanitized References header when linking an email to an existing thread.
  if (references) headerLines.push(`References: ${sanitizeHeader(references)}`);
  // [EMAIL_DELIVERY] Append the encoded subject, UTC timestamp, Message-ID, MIME version, and multipart Content-Type headers.
  headerLines.push(
    `Subject: ${encodedSubject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    hasInline
      ? `Content-Type: multipart/related; type="multipart/alternative"; boundary="${relBoundary}"`
      : `Content-Type: multipart/alternative; boundary="${altBoundary}"`
  );

  // [EMAIL_DELIVERY] Encode both the plain-text fallback and HTML version as base64 MIME alternative parts.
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

  // [EMAIL_DELIVERY] Default the email body to the plain-text and HTML alternative block when there are no inline images.
  let body = `${altPart}\r\n`;
  // [EMAIL_DELIVERY] Wrap the alternative body together with base64-encoded inline image parts when attachments exist.
  if (hasInline) {
    // [EMAIL_DELIVERY] Build one MIME part with Content-ID and inline disposition headers for each attached thumbnail.
    const inlineParts = attachments.map((att) =>
      [
        `--${relBoundary}`,
        `Content-Type: ${att.contentType}; name="${sanitizeHeader(att.filename)}"`,
        'Content-Transfer-Encoding: base64',
        `Content-ID: <${sanitizeHeader(att.cid)}>`,
        `Content-Disposition: inline; filename="${sanitizeHeader(att.filename)}"`,
        '',
        wrapBase64(att.base64),
      ].join('\r\n')
    );

    // [EMAIL_DELIVERY] Combine the multipart/alternative body and all inline image parts under the multipart/related boundary.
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

  // [EMAIL_DELIVERY] Join the headers and body and double any leading period on a line so SMTP does not terminate the message early.
  return `${headerLines.join('\r\n')}\r\n\r\n${body}`.replace(/\r\n\./g, '\r\n..');
}

// [SEARCH: MAIL-SMTP] Zero-dependency SMTP client using Node's built-in net/tls sockets.
// Conversation order: Server Greeting -> EHLO -> (optional STARTTLS + EHLO) -> AUTH PLAIN -> MAIL FROM -> RCPT TO -> DATA -> QUIT.
// [EMAIL_DELIVERY] Connects directly to an SMTP mail server over TCP or TLS to deliver outgoing store emails without external mail libraries.
function sendViaSmtp(cfg, messageOptions) {
  // [EMAIL_DELIVERY] Return a promise that resolves when the SMTP server accepts the email or rejects on any socket or protocol error.
  return new Promise((resolve, reject) => {
    // [EMAIL_DELIVERY] Open either an implicit TLS socket or a plain TCP socket to the configured SMTP host and port.
    let socket = cfg.smtpSecure
      ? tls.connect({ host: cfg.smtpHost, port: cfg.smtpPort, servername: cfg.smtpHost })
      : net.connect({ host: cfg.smtpHost, port: cfg.smtpPort });

    // [EMAIL_DELIVERY] Track whether the delivery promise has already settled so duplicate socket events are ignored.
    let settled = false;
    // [EMAIL_DELIVERY] Accumulate incoming UTF-8 chunks from the SMTP server until complete CRLF-terminated lines arrive.
    let buffer = '';
    // [EMAIL_DELIVERY] Store the pending promise resolver waiting for the next complete SMTP response line.
    let lineWaiter = null;

    // [EMAIL_DELIVERY] Define a single-shot cleanup callback that closes the socket and resolves or rejects the outer promise.
    const finish = (err, result) => {
      // [EMAIL_DELIVERY] Exit early if the SMTP transaction has already completed or failed.
      if (settled) return;
      // [EMAIL_DELIVERY] Mark the transaction as settled so later timeout or close events cannot settle it again.
      settled = true;
      // [EMAIL_DELIVERY] Close and destroy the underlying network socket while ignoring cleanup errors.
      try { socket.destroy(); } catch {}
      // [EMAIL_DELIVERY] Reject the promise with the failure reason when an error occurred.
      if (err) reject(err);
      // [EMAIL_DELIVERY] Resolve the promise with the delivery result when the email succeeded.
      else resolve(result);
    };

    // [EMAIL_DELIVERY] Bind timeout, error, close, and incoming data handlers to the active SMTP socket.
    const attachListeners = (sock) => {
      // [EMAIL_DELIVERY] Abort the SMTP session if the server stops responding for more than 15 seconds.
      sock.setTimeout(15000, () => finish(new Error('SMTP connection timed out.')));
      // [EMAIL_DELIVERY] Forward any low-level network or TLS socket error into the shared finish handler.
      sock.on('error', (err) => finish(err));
      // [EMAIL_DELIVERY] Fail the delivery if the remote server closes the connection before the message finishes sending.
      sock.on('close', () => {
        // [EMAIL_DELIVERY] Report an unexpected early disconnect when the SMTP session has not settled yet.
        if (!settled) finish(new Error('SMTP connection closed before completing delivery.'));
      });
      // [EMAIL_DELIVERY] Parse incoming SMTP response chunks and wake the pending line waiter when a final status line arrives.
      sock.on('data', (chunk) => {
        // [EMAIL_DELIVERY] Append the newly received bytes to the line buffer as UTF-8 text.
        buffer += chunk.toString('utf8');
        // [EMAIL_DELIVERY] Drain buffered lines whenever a command is waiting for the server's reply.
        while (lineWaiter) {
          // [EMAIL_DELIVERY] Find the next CRLF delimiter marking the end of an SMTP response line.
          const idx = buffer.indexOf('\r\n');
          // [EMAIL_DELIVERY] Wait for more socket data if a full line has not arrived yet.
          if (idx === -1) break;
          // [EMAIL_DELIVERY] Slice out the next complete response line from the front of the buffer.
          const line = buffer.slice(0, idx);
          // [EMAIL_DELIVERY] Remove the consumed line and its CRLF delimiter from the buffer.
          buffer = buffer.slice(idx + 2);
          // [EMAIL_DELIVERY] Skip intermediate lines of a multi-line SMTP reply until the final status line arrives.
          if (/^\d{3}-/.test(line)) continue; // Multi-line SMTP reply; keep waiting for final line
          // [EMAIL_DELIVERY] Capture the waiting callback before clearing the waiter slot.
          const wake = lineWaiter;
          // [EMAIL_DELIVERY] Clear the pending waiter so subsequent lines are buffered for the next command.
          lineWaiter = null;
          // [EMAIL_DELIVERY] Deliver the final SMTP status line to the awaiting command handler.
          wake(line);
        }
      });
    };

    // [EMAIL_DELIVERY] Return a promise that resolves with the next final SMTP reply line from the buffer or incoming socket stream.
    const readResponse = () =>
      new Promise((res) => {
        // [EMAIL_DELIVERY] Check whether a complete final SMTP status line is already sitting in the buffer.
        while (true) {
          // [EMAIL_DELIVERY] Locate the next CRLF line ending in the accumulated server output.
          const idx = buffer.indexOf('\r\n');
          // [EMAIL_DELIVERY] Stop scanning the buffer when no complete line is available yet.
          if (idx === -1) break;
          // [EMAIL_DELIVERY] Extract the buffered line up to the CRLF delimiter.
          const line = buffer.slice(0, idx);
          // [EMAIL_DELIVERY] Advance the buffer past the extracted line and CRLF sequence.
          buffer = buffer.slice(idx + 2);
          // [EMAIL_DELIVERY] Skip continuation lines of a multi-line SMTP response that end their code with a hyphen.
          if (/^\d{3}-/.test(line)) continue;
          // [EMAIL_DELIVERY] Resolve immediately with the final buffered SMTP status line.
          return res(line);
        }
        // [EMAIL_DELIVERY] Register this promise resolver to be called once the socket receives a full reply line.
        lineWaiter = res;
      });

    // [EMAIL_DELIVERY] Write an SMTP protocol command and verify that the server responds with the expected 3-digit status code.
    const sendCommand = async (cmd, expectedCode) => {
      // [EMAIL_DELIVERY] Transmit the SMTP command terminated by the required CRLF sequence.
      socket.write(`${cmd}\r\n`);
      // [EMAIL_DELIVERY] Wait for the SMTP server's final status line replying to this command.
      const resp = await readResponse();
      // [EMAIL_DELIVERY] Throw an error if the server reply does not begin with the expected SMTP status code.
      if (!resp.startsWith(String(expectedCode))) {
        // [EMAIL_DELIVERY] Include the command verb and server response text in the error without leaking command arguments like credentials.
        throw new Error(`SMTP error after "${cmd.split(' ')[0]}": ${resp}`);
      }
      // [EMAIL_DELIVERY] Return the validated SMTP server response line to the caller.
      return resp;
    };

    // [EMAIL_DELIVERY] Attach all socket event listeners to the initial SMTP connection before reading the greeting.
    attachListeners(socket);

    // [EMAIL_DELIVERY] Execute the full SMTP handshake, optional TLS upgrade, authentication, and message transmission sequence.
    (async () => {
      // [EMAIL_DELIVERY] Wait for the SMTP server's initial readiness banner.
      const greeting = await readResponse();
      // [EMAIL_DELIVERY] Verify the greeting starts with code 220 before sending any commands.
      if (!greeting.startsWith('220')) throw new Error(`Unexpected SMTP greeting: ${greeting}`);

      // [EMAIL_DELIVERY] Introduce the NIHAYA client to the SMTP server using EHLO and expect a 250 acknowledgment.
      await sendCommand('EHLO nihaya.local', '250');

      // [EMAIL_DELIVERY] Upgrade plain connections on non-25 ports like 587 to encrypted TLS via STARTTLS.
      if (!cfg.smtpSecure && cfg.smtpPort !== 25) {
        // [EMAIL_DELIVERY] Request the STARTTLS encryption upgrade and verify the server replies with 220 Ready.
        await sendCommand('STARTTLS', '220');
        // [EMAIL_DELIVERY] Wrap the existing TCP socket in a TLS handshake verified against the SMTP hostname.
        socket = await new Promise((res, rej) => {
          // [EMAIL_DELIVERY] Start the TLS negotiation on top of the open socket and resolve once secured.
          const upgraded = tls.connect({ socket, servername: cfg.smtpHost }, () => res(upgraded));
          // [EMAIL_DELIVERY] Reject the upgrade promise if the TLS handshake fails.
          upgraded.on('error', rej);
        });
        // [EMAIL_DELIVERY] Clear any pre-TLS buffer contents before starting the encrypted SMTP session.
        buffer = '';
        // [EMAIL_DELIVERY] Re-attach timeout, error, close, and data listeners to the newly upgraded TLS socket.
        attachListeners(socket);
        // [EMAIL_DELIVERY] Re-issue EHLO over the encrypted channel as required by the STARTTLS protocol.
        await sendCommand('EHLO nihaya.local', '250');
      }

      // [EMAIL_DELIVERY] Authenticate with AUTH PLAIN whenever both SMTP username and password are configured.
      if (cfg.smtpUser && cfg.smtpPass) {
        // [EMAIL_DELIVERY] Base64-encode the null-delimited username and password pair for SASL AUTH PLAIN.
        const authToken = Buffer.from(`\0${cfg.smtpUser}\0${cfg.smtpPass}`, 'utf8').toString('base64');
        // [EMAIL_DELIVERY] Send the AUTH PLAIN credentials and confirm the server replies with 235 Authentication Succeeded.
        await sendCommand(`AUTH PLAIN ${authToken}`, '235');
      }

      // [EMAIL_DELIVERY] Declare the envelope sender address using MAIL FROM and expect a 250 OK response.
      await sendCommand(`MAIL FROM:<${extractEmailAddress(cfg.from)}>`, '250');
      // [EMAIL_DELIVERY] Declare the recipient mailbox using RCPT TO and expect a 250 OK response.
      await sendCommand(`RCPT TO:<${extractEmailAddress(messageOptions.to)}>`, '250');
      // [EMAIL_DELIVERY] Enter message body transfer mode with DATA and verify the server replies with 354 Go Ahead.
      await sendCommand('DATA', '354');

      // [EMAIL_DELIVERY] Build the full MIME email payload combining headers, plain text, HTML, and any inline images.
      const mime = buildMimeMessage({ from: cfg.from, ...messageOptions });
      // [EMAIL_DELIVERY] Write the MIME message followed by the SMTP end-of-data terminator CRLF-dot-CRLF.
      socket.write(`${mime}\r\n.\r\n`);

      // [EMAIL_DELIVERY] Wait for the SMTP server to confirm acceptance of the transmitted email data.
      const dataResp = await readResponse();
      // [EMAIL_DELIVERY] Throw an error if the SMTP server did not accept the message with a 250 status code.
      if (!dataResp.startsWith('250')) throw new Error(`SMTP DATA rejected: ${dataResp}`);

      // [EMAIL_DELIVERY] Politely close the SMTP session with QUIT while ignoring any disconnect errors after delivery.
      try { await sendCommand('QUIT', '221'); } catch {}
      // [EMAIL_DELIVERY] Complete the promise and report successful SMTP delivery.
      finish(null, { delivered: true, mode: 'smtp' });
    })().catch((err) => finish(err));
  });
}

// [SEARCH: SEND-MAIL] Main entry point that routes an email to Resend, SMTP, or terminal preview.
// [EMAIL_DELIVERY] Routes every outgoing store email to Resend, direct SMTP, or a local terminal preview depending on server configuration.
async function sendMail(options) {
  // [EMAIL_DELIVERY] Read the active mail transport configuration from environment variables.
  const cfg = getMailConfig();
  // [EMAIL_DELIVERY] Dispatch the email through the Resend HTTPS API when Resend mode is active.
  if (cfg.mode === 'resend') return sendViaResend(cfg, options);
  // [EMAIL_DELIVERY] Dispatch the email through the built-in SMTP client when SMTP mode is active.
  if (cfg.mode === 'smtp') return sendViaSmtp(cfg, options);

  // [EMAIL_DELIVERY] Collect any inline image attachments so the local console preview can list them.
  const attachments = options.attachments || [];
  // [EMAIL_DELIVERY] Print a banner header in the server terminal to mark the start of a simulated email.
  console.log('\n================ [NIHAYA MAIL - CONSOLE PREVIEW] ================');
  // [EMAIL_DELIVERY] Display the configured sender address in the console preview.
  console.log(`From    : ${cfg.from}`);
  // [EMAIL_DELIVERY] Display the recipient email address in the console preview.
  console.log(`To      : ${options.to}`);
  // [EMAIL_DELIVERY] Display the Reply-To address in the console preview when one is set.
  if (options.replyTo) console.log(`Reply-To: ${options.replyTo}`);
  // [EMAIL_DELIVERY] Display the email subject line in the console preview.
  console.log(`Subject : ${options.subject}`);
  // [EMAIL_DELIVERY] List all inline image filenames and Content-IDs when the email includes embedded thumbnails.
  if (attachments.length > 0) {
    // [EMAIL_DELIVERY] Format each attachment's filename and cid into a single readable summary line.
    console.log(`Images  : ${attachments.map((a) => `${a.filename} (cid:${a.cid})`).join(', ')}`);
  }
  // [EMAIL_DELIVERY] Print a divider line separating the preview headers from the plain-text message body.
  console.log('-----------------------------------------------------------------');
  // [EMAIL_DELIVERY] Output the plain-text email body so developers and panelists can read it in the terminal.
  console.log(options.text);
  // [EMAIL_DELIVERY] Print the closing banner to mark the end of the simulated email preview.
  console.log('=================================================================\n');
  // [EMAIL_DELIVERY] Return a result indicating the email was only previewed in the console rather than delivered externally.
  return { delivered: false, mode: 'console' };
}

// ----------------------------------------------------------------------------
// 3. SHARED EMAIL LAYOUT & ORDER ITEM HELPERS
// ----------------------------------------------------------------------------

// [CHECKOUT] Loads local uploaded product photos as inline email attachments so order receipts show thumbnails in Gmail and Outlook.
function prepareOrderItemImages(items = []) {
  // [CHECKOUT] Collect inline base64 image attachment objects to pass into the email transport.
  const attachments = [];
  // [CHECKOUT] Map each raw product image path to its resolved cid or HTTPS URL for HTML rendering.
  const srcByImagePath = new Map();
  // [CHECKOUT] Track a sequential counter so every embedded thumbnail receives a unique Content-ID.
  let counter = 0;

  // [CHECKOUT] Loop through every item in the order to prepare its thumbnail image source.
  for (const item of items || []) {
    // [CHECKOUT] Read and trim the item's image path or URL.
    const rawImg = String(item?.image || '').trim();
    // [CHECKOUT] Skip items with no image or images that were already processed for another line item.
    if (!rawImg || srcByImagePath.has(rawImg)) continue;

    // [CHECKOUT] Check whether the image points to a local file inside the backend uploads folder.
    const match = rawImg.match(/^(?:https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)?\/?uploads\/([^/?#]+)$/i);
    // [CHECKOUT] Validate and read matching local upload files as inline base64 attachments.
    if (match) {
      // [CHECKOUT] Strip directory segments with path.basename to guard against path traversal attacks.
      const safeFile = path.basename(match[1]);
      // [CHECKOUT] Look up the MIME type from the file extension so only supported image formats are embedded.
      const contentType = INLINE_IMAGE_MIMES[path.extname(safeFile).toLowerCase()];
      // [CHECKOUT] Skip the file if its extension is not an allowed image type.
      if (!contentType) continue;

      // [CHECKOUT] Resolve the absolute path of the uploads directory root.
      const uploadsRoot = path.resolve(UPLOADS_DIR);
      // [CHECKOUT] Resolve the absolute filesystem path of the candidate product image.
      const fullPath = path.resolve(uploadsRoot, safeFile);
      // [CHECKOUT] Reject the image if the resolved path escapes outside the uploads directory.
      if (!fullPath.startsWith(uploadsRoot + path.sep)) continue;

      // [CHECKOUT] Safely inspect and read the local image file from disk without breaking email delivery if it is missing.
      try {
        // [CHECKOUT] Read file metadata to check that the path is a regular file within the size limit.
        const stat = fs.statSync(fullPath);
        // [CHECKOUT] Skip non-files, empty files, or oversized images exceeding the 3 MB inline cap.
        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_INLINE_IMAGE_BYTES) continue;
        // [CHECKOUT] Generate a unique Content-ID used by HTML img tags to reference this inline attachment.
        const cid = `nihaya-item-${counter++}@nihaya`;
        // [CHECKOUT] Read the image file as base64 and append its metadata to the inline attachments list.
        attachments.push({
          cid,
          filename: safeFile,
          contentType,
          base64: fs.readFileSync(fullPath).toString('base64'),
        });
        // [CHECKOUT] Record the cid: reference so the HTML row builder embeds this attachment for the product.
        srcByImagePath.set(rawImg, `cid:${cid}`);
      } catch {
        // [CHECKOUT] Ignore missing or unreadable image files because the HTML template renders a monogram placeholder instead.
      }
      // [CHECKOUT] Move to the next order item after handling the local upload image.
      continue;
    }

    // [CHECKOUT] Allow external HTTPS product image URLs to be referenced directly inside the email HTML.
    if (/^https:\/\//i.test(rawImg)) {
      // [CHECKOUT] Store the external HTTPS image URL unchanged in the image lookup map.
      srcByImagePath.set(rawImg, rawImg);
    }
  }

  // [CHECKOUT] Return the prepared inline attachments array alongside the image path lookup map.
  return { attachments, srcByImagePath };
}

// [CHECKOUT] Builds the HTML table rows listing each purchased item, its thumbnail, variant, quantity, and line subtotal for order emails.
function renderOrderItemsHtmlRows(items = [], srcByImagePath = new Map()) {
  // [CHECKOUT] Convert every order item into a styled HTML table row and join them into one markup string.
  return (items || [])
    .map((item) => {
      // [CHECKOUT] Read the product name and default to "Product" if the name is missing.
      const name = String(item?.name || 'Product');
      // [CHECKOUT] Read and trim any optional color variant chosen by the customer.
      const color = String(item?.color || '').trim();
      // [CHECKOUT] Append the color variant in parentheses to the display name when one was selected.
      const displayName = color ? `${name} (${color})` : name;
      // [CHECKOUT] Normalize the item quantity from qty or quantity and ensure it is at least 1.
      const qty = Math.max(1, Number(item?.qty ?? item?.quantity) || 1);
      // [CHECKOUT] Parse the unit price as a number and default to zero if missing.
      const price = Number(item?.price) || 0;
      // [CHECKOUT] Look up the resolved cid or HTTPS thumbnail URL for this item's image path.
      const imgSrc = srcByImagePath.get(String(item?.image || '').trim()) || '';
      // [CHECKOUT] Pick the uppercase first letter of the product name for the fallback monogram badge.
      const initial = (name[0] || 'P').toUpperCase();

      // [CHECKOUT] Render either an embedded product thumbnail image or a styled green monogram box when no image is available.
      const thumbHtml = imgSrc
        ? `<img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(name)}" width="56" height="56" style="display:block;width:56px;height:56px;object-fit:cover;border-radius:8px;border:1px solid #e2ebe5;background:#f4f7f5;" />`
        : `<div style="width:56px;height:56px;line-height:56px;text-align:center;border-radius:8px;background:#edf7f1;color:#0f6b36;font-weight:700;font-size:18px;border:1px solid #d5e8dc;">${escapeHtml(initial)}</div>`;

      // [CHECKOUT] Return the HTML table row containing the thumbnail, product details, unit price, and line subtotal.
      return `
        <tr>
          <td style="padding:10px 12px 10px 0;border-bottom:1px solid #eef3f0;width:56px;vertical-align:middle;">${thumbHtml}</td>
          <td style="padding:10px 8px 10px 0;border-bottom:1px solid #eef3f0;vertical-align:middle;">
            <div style="font-weight:600;color:#12301f;font-size:14px;">${escapeHtml(displayName)}</div>
            <div style="font-size:12px;color:#5c7366;margin-top:2px;">Qty: ${qty} &times; ${escapeHtml(formatPeso(price))}</div>
          </td>
          <td style="padding:10px 0;border-bottom:1px solid #eef3f0;text-align:right;font-weight:600;color:#0f6b36;white-space:nowrap;vertical-align:middle;">
            ${escapeHtml(formatPeso(price * qty))}
          </td>
        </tr>`;
    })
    .join('');
}

// [CHECKOUT] Renders the shared HTML summary rows for subtotal, promo discount, shipping or pickup, and grand total in order emails.
function renderOrderTotalsHtml(order, shippingRowLabel, shippingDisplay) {
  // [CHECKOUT] Build an optional green discount row showing the promo code and peso savings when a discount was applied.
  const discountRow =
    Number(order.discount) > 0
      ? `<tr>
           <td colspan="2" style="padding:4px 0;color:#0f6b36;">Discount${order.promoCode ? ` (${escapeHtml(order.promoCode)})` : ''}</td>
           <td style="padding:4px 0;text-align:right;color:#0f6b36;font-weight:600;">-${escapeHtml(formatPeso(order.discount))}</td>
         </tr>`
      : '';

  // [CHECKOUT] Return the complete HTML summary rows for subtotal, optional discount, delivery fee, and total amount.
  return `
    <tr>
      <td colspan="2" style="padding:8px 0 4px;color:#5c7366;">Subtotal</td>
      <td style="padding:8px 0 4px;text-align:right;">${escapeHtml(formatPeso(order.subtotal))}</td>
    </tr>
    ${discountRow}
    <tr>
      <td colspan="2" style="padding:4px 0;color:#5c7366;">${escapeHtml(shippingRowLabel)}</td>
      <td style="padding:4px 0;text-align:right;">${escapeHtml(shippingDisplay)}</td>
    </tr>
    <tr>
      <td colspan="2" style="padding:8px 0;font-weight:700;font-size:15px;">Total</td>
      <td style="padding:8px 0;text-align:right;font-weight:700;font-size:15px;color:#0f6b36;">${escapeHtml(formatPeso(order.total))}</td>
    </tr>`;
}

// [EMAIL_DELIVERY] Wraps every outgoing store email inside the branded NIHAYA green header, white content card, and Daet store footer.
function wrapEmailLayout(title, bodyHtml) {
  // [EMAIL_DELIVERY] Return the full responsive HTML document with the escaped heading, injected email body, and store location footer.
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

// [EMAIL_DELIVERY] Renders a branded green call-to-action button and optional fallback copyable URL inside customer and admin emails.
function renderActionButton(url, label, showCopyLink = true) {
  // [EMAIL_DELIVERY] Return an empty string when no destination URL is available so broken buttons are never shown.
  if (!url) return '';
  // [EMAIL_DELIVERY] Return the styled CTA button markup followed by an optional plain-text link for manual copying.
  return `
    <p style="margin:20px 0;">
      <a href="${escapeHtml(url)}" style="display:inline-block;background:#0f6b36;color:#ffffff;text-decoration:none;font-weight:600;padding:11px 22px;border-radius:8px;">${escapeHtml(label)}</a>
    </p>
    ${showCopyLink ? `<p style="font-size:12px;color:#5c7366;word-break:break-all;">Or copy this link: ${escapeHtml(url)}</p>` : ''}`;
}

// ----------------------------------------------------------------------------
// 4. EMAIL TEMPLATES (AUTH, ORDERS, INQUIRIES)
// ----------------------------------------------------------------------------

// [SEARCH: EMAIL-AUTH] Sends a 15-minute password reset link to an admin.
// [ACCOUNT_RECOVERY] Emails an admin a time-limited link so they can securely choose a new password.
async function sendPasswordResetEmail({ to, fullName, resetUrl, expiresMinutes = 15 }) {
  // [ACCOUNT_RECOVERY] Personalize the opening greeting using the admin's full name when available.
  const greeting = fullName ? `Hi ${fullName},` : 'Hi,';
  // [ACCOUNT_RECOVERY] Assemble the plain-text email body containing the expiration notice and reset link.
  const text = [
    greeting,
    '',
    'We received a request to reset your NIHAYA Admin password.',
    `Open the link below within ${expiresMinutes} minutes to set a new password:`,
    resetUrl,
    '',
    'If you did not request this, you can safely ignore this email.',
  ].join('\n');

  // [ACCOUNT_RECOVERY] Build the branded HTML version of the password reset email with a prominent reset button.
  const html = wrapEmailLayout(
    'Reset your password',
    `
      <p>${escapeHtml(greeting)}</p>
      <p>We received a request to reset your NIHAYA Admin password. Click the button below within <strong>${expiresMinutes} minutes</strong> to choose a new password.</p>
      ${renderActionButton(resetUrl, 'Reset Password')}
      <p style="font-size:12px;color:#5c7366;">If you did not request a password reset, you can safely ignore this email.</p>
    `
  );

  // [ACCOUNT_RECOVERY] Send the password reset email to the admin's registered address and return the delivery result.
  return sendMail({ to, subject: 'Reset your NIHAYA Admin password', text, html });
}

// [SEARCH: EMAIL-AUTH] Sends an admin their registered login username.
// [ACCOUNT_RECOVERY] Emails an admin their saved login username and a direct link back to the admin login page.
async function sendUsernameReminderEmail({ to, fullName, username, loginUrl }) {
  // [ACCOUNT_RECOVERY] Personalize the opening greeting with the admin's full name if provided.
  const greeting = fullName ? `Hi ${fullName},` : 'Hi,';
  // [ACCOUNT_RECOVERY] Assemble the plain-text reminder listing the admin username and login page URL.
  const text = [
    greeting,
    '',
    `Your NIHAYA Admin username is: ${username}`,
    `Log in here: ${loginUrl}`,
    '',
    'You can also log in using your registered email address.',
  ].join('\n');

  // [ACCOUNT_RECOVERY] Build the branded HTML reminder highlighting the username in a callout box with a login button.
  const html = wrapEmailLayout(
    'Your admin username',
    `
      <p>${escapeHtml(greeting)}</p>
      <p>Your NIHAYA Admin username is:</p>
      <p style="padding:12px 16px;background:#f4f7f5;border-radius:8px;font-size:16px;font-weight:700;color:#0f6b36;">${escapeHtml(username)}</p>
      ${renderActionButton(loginUrl, 'Go to Admin Login', false)}
      <p style="font-size:12px;color:#5c7366;">You can also log in using your registered email address.</p>
    `
  );

  // [ACCOUNT_RECOVERY] Send the username reminder email to the admin and return the delivery result.
  return sendMail({ to, subject: 'Your NIHAYA Admin username', text, html });
}

// [SEARCH: EMAIL-ORDER] Sends the customer their order receipt and private live tracking link.
// [CHECKOUT] Sends the customer a complete order receipt with itemized totals, embedded thumbnails, and a live tracking link after checkout.
async function sendOrderConfirmationEmail({ order, trackingUrl, statusApiUrl }) {
  // [CHECKOUT] Choose the customer-facing live tracking URL or fall back to the status API URL if provided.
  const orderTrackUrl = trackingUrl || statusApiUrl || '';
  // [CHECKOUT] Determine whether the order is for Daet store pickup so labels and next-step messaging match the fulfillment mode.
  const pickup = isPickupOrder(order);
  // [CHECKOUT] Read the order delivery method label and default to LBC delivery when unspecified.
  const deliveryLabel = order.deliveryMethod || 'Delivery (LBC)';
  // [CHECKOUT] Format the shipping summary row label differently for store pickup versus courier shipping.
  const shippingRowLabel = pickup ? deliveryLabel : `Shipping (${deliveryLabel})`;
  // [CHECKOUT] Display "Free" when the shipping fee is zero, or format the shipping fee in Philippine Pesos.
  const shippingDisplay = Number(order.shipping) === 0 ? 'Free' : formatPeso(order.shipping);
  // [CHECKOUT] Choose the address heading based on whether the customer is picking up in store or receiving delivery.
  const addressLabel = pickup ? 'Pickup Location' : 'Delivery Address';

  // [CHECKOUT] Format each purchased product into a bulleted plain-text line showing variant, quantity, and line subtotal.
  const itemsText = (order.items || [])
    .map((i) => `- ${i.name}${i.color ? ` (${i.color})` : ''} x ${i.qty} (${formatPeso(i.price * i.qty)})`)
    .join('\n');

  // [CHECKOUT] Assemble the complete plain-text order confirmation receipt while omitting any unused optional lines.
  const text = [
    `Hi ${order.customerName},`,
    '',
    `Thank you for shopping with NIHAYA! We have received your order #${order.id}.`,
    '',
    'Order Summary:',
    itemsText,
    `Subtotal: ${formatPeso(order.subtotal)}`,
    Number(order.discount) > 0 ? `Discount${order.promoCode ? ` (${order.promoCode})` : ''}: -${formatPeso(order.discount)}` : null,
    `${shippingRowLabel}: ${shippingDisplay}`,
    `Total: ${formatPeso(order.total)}`,
    '',
    `Fulfillment: ${deliveryLabel}`,
    `${addressLabel}: ${order.address}`,
    `Payment Method: ${order.paymentMethod}`,
    `Payment Status: ${order.paymentStatus}`,
    `Order Status: ${order.status}`,
    orderTrackUrl ? `\nTrack your order: ${orderTrackUrl}` : null,
    '',
    pickup
      ? 'We will email you again once your payment is verified and your order is ready for pickup at our Daet store.'
      : 'We will email you again once your payment is verified and your order is on its way.',
  ]
    .filter((line) => line !== null)
    .join('\n');

  // [CHECKOUT] Prepare inline product thumbnail attachments and map each item image path to its email source.
  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  // [CHECKOUT] Render the HTML table rows for every product included in the customer's order.
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  // [CHECKOUT] Build the branded HTML order receipt combining item rows, totals, order metadata, and the tracking button.
  const html = wrapEmailLayout(
    `Order #${order.id} received`,
    `
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Thank you for shopping with NIHAYA! We have received your order and will verify your QRPh payment shortly.</p>
      <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">
        ${itemsHtml}
        ${renderOrderTotalsHtml(order, shippingRowLabel, shippingDisplay)}
      </table>
      <p style="font-size:13px;color:#5c7366;">
        <strong>Order Number:</strong> #${escapeHtml(order.id)}<br />
        <strong>Order Date:</strong> ${escapeHtml(order.date || new Date().toISOString().slice(0, 10))}<br />
        <strong>Order Status:</strong> ${escapeHtml(order.status)}<br />
        <strong>Fulfillment:</strong> ${escapeHtml(deliveryLabel)}<br />
        <strong>Payment:</strong> ${escapeHtml(order.paymentMethod)} (${escapeHtml(order.paymentStatus)})<br />
        <strong>${escapeHtml(addressLabel)}:</strong> ${escapeHtml(order.address)}
      </p>
      ${renderActionButton(orderTrackUrl, 'Track Your Order')}
      <p>${
        pickup
          ? 'We will send another update as soon as your payment is verified and your order is ready for pickup.'
          : 'We will send another update as soon as your payment is verified and your order ships.'
      }</p>
    `
  );

  // [CHECKOUT] Dispatch the customer order confirmation email with inline thumbnails and return the delivery result.
  return sendMail({ to: order.email, subject: `Order #${order.id} received — NIHAYA`, text, html, attachments });
}

// [SEARCH: EMAIL-ORDER] Alerts the store admin whenever a new order is submitted.
// [CHECKOUT] Sends the store admin an instant alert email with full customer details, items, and a direct link to the admin orders panel.
async function sendAdminNewOrderEmail({ to, order, adminOrdersUrl }) {
  // [CHECKOUT] Check whether the new order is a Daet store pickup order so admin labels match the chosen fulfillment type.
  const pickup = isPickupOrder(order);
  // [CHECKOUT] Read the delivery method label and default to LBC delivery when none was specified.
  const deliveryLabel = order.deliveryMethod || 'Delivery (LBC)';
  // [CHECKOUT] Format the shipping total row label for pickup versus courier shipping.
  const shippingRowLabel = pickup ? deliveryLabel : `Shipping (${deliveryLabel})`;
  // [CHECKOUT] Show "Free" for zero shipping fees or format the peso shipping charge.
  const shippingDisplay = Number(order.shipping) === 0 ? 'Free' : formatPeso(order.shipping);
  // [CHECKOUT] Label the customer location as Pickup Location for store pickups or Delivery Address for shipments.
  const addressLabel = pickup ? 'Pickup Location' : 'Delivery Address';

  // [CHECKOUT] Build a plain-text bullet list of all ordered products, variants, quantities, and subtotals for the admin.
  const itemsText = (order.items || [])
    .map((i) => `- ${i.name}${i.color ? ` (${i.color})` : ''} x ${i.qty} (${formatPeso(i.price * i.qty)})`)
    .join('\n');

  // [CHECKOUT] Assemble the plain-text admin notification containing customer contact info, items, totals, payment info, and portal link.
  const text = [
    'A new customer order has been placed on NIHAYA!',
    '',
    `Order Number: #${order.id}`,
    `Customer: ${order.customerName}`,
    `Email: ${order.email}`,
    `Phone: ${order.phone || 'Not provided'}`,
    `Fulfillment: ${deliveryLabel}`,
    `${addressLabel}: ${order.address || 'Not provided'}`,
    order.notes ? `Notes: ${order.notes}` : null,
    '',
    'Items:',
    itemsText,
    `Subtotal: ${formatPeso(order.subtotal)}`,
    Number(order.discount) > 0 ? `Discount${order.promoCode ? ` (${order.promoCode})` : ''}: -${formatPeso(order.discount)}` : null,
    `${shippingRowLabel}: ${shippingDisplay}`,
    `Total: ${formatPeso(order.total)}`,
    '',
    `Payment Method: ${order.paymentMethod}`,
    `Payment Status: ${order.paymentStatus}`,
    adminOrdersUrl ? `\nReview in Admin Portal: ${adminOrdersUrl}` : null,
  ]
    .filter((line) => line !== null)
    .join('\n');

  // [CHECKOUT] Prepare inline product thumbnail attachments and map each product image path for HTML rendering.
  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  // [CHECKOUT] Render the HTML table rows listing every item in the incoming customer order.
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  // [CHECKOUT] Build the branded HTML alert email showing items, totals, customer contact details, notes, and the admin portal button.
  const html = wrapEmailLayout(
    `New Order #${order.id} received`,
    `
      <p>A new customer order was just placed in your NIHAYA store.</p>
      <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">
        ${itemsHtml}
        ${renderOrderTotalsHtml(order, shippingRowLabel, shippingDisplay)}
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
      ${renderActionButton(adminOrdersUrl, 'Open Order in Admin Panel', false)}
    `
  );

  // [CHECKOUT] Send the new-order alert email with the formatted total in the subject line to the admin recipient.
  return sendMail({
    to,
    subject: `New Order #${order.id} (${formatPeso(order.total)}) — NIHAYA Admin`,
    text,
    html,
    attachments,
  });
}

// [SEARCH: EMAIL-ORDER] Notifies the customer when admin marks their QRPh payment as Paid.
// [ADMIN_ORDERS] Emails the customer once an admin verifies their payment so they know their order is now being prepared.
async function sendPaymentVerifiedEmail({ order, trackingUrl = '' }) {
  // [ADMIN_ORDERS] Check whether the order is for store pickup so the next-step message matches pickup or shipping.
  const pickup = isPickupOrder(order);
  // [ADMIN_ORDERS] Assemble the plain-text confirmation confirming payment verification, current order status, and optional tracking URL.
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

  // [ADMIN_ORDERS] Prepare inline product thumbnail attachments and map each image path for the HTML email.
  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  // [ADMIN_ORDERS] Render the HTML table rows listing the purchased items inside the payment confirmation email.
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  // [ADMIN_ORDERS] Build the branded HTML email displaying the green Paid badge, ordered items, and tracking button.
  const html = wrapEmailLayout(
    `Payment verified — Order #${order.id}`,
    `
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Good news! Your <strong>${escapeHtml(order.paymentMethod)}</strong> payment of <strong>${escapeHtml(formatPeso(order.total))}</strong> for Order <strong>#${escapeHtml(order.id)}</strong> has been verified.</p>
      <p style="padding:10px 14px;background:#edf7f1;border-radius:8px;color:#0f6b36;font-weight:600;">Payment Status: Paid</p>
      ${itemsHtml ? `<table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">${itemsHtml}</table>` : ''}
      ${renderActionButton(trackingUrl, 'Track Your Order')}
      <p>${
        pickup
          ? 'We are preparing your order for store pickup and will notify you as soon as it is ready.'
          : 'We are preparing your order and will notify you once it is on its way.'
      }</p>
    `
  );

  // [ADMIN_ORDERS] Send the payment verification email to the customer with embedded item thumbnails and return the delivery result.
  return sendMail({
    to: order.email,
    subject: `Payment verified for Order #${order.id} — NIHAYA`,
    text,
    html,
    attachments,
  });
}

// [SEARCH: EMAIL-ORDER] Notifies the customer when their order status changes (includes LBC tracking number if set).
// [ADMIN_ORDERS] Emails the customer whenever an admin updates their order status, including the LBC tracking number for shipped orders.
async function sendOrderStatusUpdateEmail({ order, trackingUrl = '' }) {
  // [ADMIN_ORDERS] Check whether the order is for Daet store pickup so status descriptions match pickup or delivery.
  const pickup = isPickupOrder(order);
  // [ADMIN_ORDERS] Define tailored explanation messages for each order lifecycle status and fulfillment mode.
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

  // [ADMIN_ORDERS] Pick the matching status message or fall back to a generic sentence displaying the new status name.
  const detail = statusMessages[order.status] || `Your order status is now ${order.status}.`;
  // [ADMIN_ORDERS] Read and trim any LBC courier tracking number entered by the admin.
  const trackingNo = String(order.trackingNumber || '').trim();

  // [ADMIN_ORDERS] Assemble the plain-text status update email with the status explanation, optional LBC tracking number, and live tracking link.
  const text = [
    `Hi ${order.customerName},`,
    '',
    `Your NIHAYA Order #${order.id} status has been updated to: ${order.status}`,
    detail,
    trackingNo && !pickup ? `\nLBC Tracking Number: ${trackingNo}` : '',
    '',
    `Order Total: ${formatPeso(order.total)}`,
    trackingUrl ? `\nTrack your order: ${trackingUrl}` : '',
  ].join('\n');

  // [ADMIN_ORDERS] Prepare inline product thumbnail attachments and map each product image path for the HTML template.
  const { attachments, srcByImagePath } = prepareOrderItemImages(order.items);
  // [ADMIN_ORDERS] Render the HTML table rows listing the items in the updated order.
  const itemsHtml = renderOrderItemsHtmlRows(order.items, srcByImagePath);

  // [ADMIN_ORDERS] Build a highlighted LBC delivery tracking box when a tracking number is present on a non-pickup order.
  const trackingBoxHtml =
    trackingNo && !pickup
      ? `<div style="margin:14px 0;padding:12px 14px;background:#edf7f1;border:1px solid #cce7d6;border-radius:8px;font-size:13.5px;color:#12301f;">
           <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#0f6b36;">LBC Delivery Tracking</div>
           <div style="margin-top:4px;"><strong>LBC Tracking #:</strong> ${escapeHtml(trackingNo)}</div>
         </div>`
      : '';

  // [ADMIN_ORDERS] Build the branded HTML status notification with the status badge, explanation, optional LBC box, item rows, and tracking button.
  const html = wrapEmailLayout(
    `Order #${order.id} — ${order.status}`,
    `
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Your NIHAYA Order <strong>#${escapeHtml(order.id)}</strong> status has been updated:</p>
      <p style="padding:10px 14px;background:#f4f7f5;border-radius:8px;color:#12301f;font-weight:700;">Status: ${escapeHtml(order.status)}</p>
      <p>${escapeHtml(detail)}</p>
      ${trackingBoxHtml}
      ${itemsHtml ? `<table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13.5px;">${itemsHtml}</table>` : ''}
      ${renderActionButton(trackingUrl, 'View Live Order Status')}
    `
  );

  // [ADMIN_ORDERS] Send the order status update email to the customer and return the delivery result.
  return sendMail({
    to: order.email,
    subject: `Order #${order.id} is now ${order.status} — NIHAYA`,
    text,
    html,
    attachments,
  });
}

// [SEARCH: EMAIL-INQUIRY] Sends an admin's reply to a customer's Contact Us message.
// [CUSTOMER_INQUIRIES] Emails an admin's support response back to a customer while quoting their original Contact Us inquiry for context.
async function sendInquiryReplyEmail({ inquiry, subject, replyMessage, adminName = '', replyTo = '' }) {
  // [CUSTOMER_INQUIRIES] Load the active mail config so a fallback Reply-To address can be derived from the store sender address.
  const cfg = getMailConfig();
  // [CUSTOMER_INQUIRIES] Sanitize the custom reply subject or generate a default subject referencing the inquiry ID.
  const safeSubject = sanitizeHeader(subject) || `Re: Your inquiry to NIHAYA (#${inquiry.id})`;
  // [CUSTOMER_INQUIRIES] Ensure the final subject begins with "Re:" so customer mail clients recognize it as a reply.
  const finalSubject = /^re:/i.test(safeSubject) ? safeSubject : `Re: ${safeSubject}`;
  // [CUSTOMER_INQUIRIES] Clean and trim the admin's reply message text.
  const cleanReply = String(replyMessage || '').trim();
  // [CUSTOMER_INQUIRIES] Clean and trim the customer's original inquiry message so it can be quoted below the reply.
  const originalMsg = String(inquiry.message || '').trim();
  // [CUSTOMER_INQUIRIES] Format the sign-off signature using the replying admin's name or the generic NIHAYA Support Team label.
  const senderLabel = adminName ? `${adminName} — NIHAYA Support` : 'NIHAYA Support Team';

  // [CUSTOMER_INQUIRIES] Assemble the plain-text reply email containing the admin's response, signature, and quoted original inquiry.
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

  // [CUSTOMER_INQUIRIES] Escape HTML in the admin's reply and convert line breaks into HTML <br /> tags.
  const htmlReply = escapeHtml(cleanReply).replace(/\r?\n/g, '<br />');
  // [CUSTOMER_INQUIRIES] Escape HTML in the customer's original message and convert line breaks into HTML <br /> tags.
  const htmlOriginal = escapeHtml(originalMsg).replace(/\r?\n/g, '<br />');

  // [CUSTOMER_INQUIRIES] Build a styled quoted block showing the customer's original inquiry when original message text exists.
  const quotedHtml = originalMsg
    ? `<div style="margin-top:22px;padding:12px 14px;background:#f4f7f5;border-left:3px solid #0f6b36;border-radius:6px;font-size:12.5px;color:#5c7366;">
         <div style="font-weight:600;color:#12301f;margin-bottom:6px;">Your original inquiry (#${escapeHtml(inquiry.id)}${inquiry.date ? ` &middot; ${escapeHtml(inquiry.date)}` : ''})</div>
         <div>${htmlOriginal}</div>
       </div>`
    : '';

  // [CUSTOMER_INQUIRIES] Wrap the customer greeting, formatted reply, support signature, and quoted original inquiry in the NIHAYA email layout.
  const html = wrapEmailLayout(
    finalSubject,
    `
      <p>Hi ${escapeHtml(inquiry.name || 'there')},</p>
      <div style="margin:14px 0;color:#12301f;font-size:14px;line-height:1.65;">${htmlReply}</div>
      <p style="margin-top:20px;color:#12301f;">Best regards,<br /><strong>${escapeHtml(senderLabel)}</strong></p>
      ${quotedHtml}
    `
  );

  // [CUSTOMER_INQUIRIES] Send the inquiry reply email to the customer with a Reply-To header so they can continue the conversation.
  return sendMail({
    to: inquiry.email,
    subject: finalSubject,
    text,
    html,
    replyTo: replyTo || extractEmailAddress(cfg.from),
  });
}

// [EMAIL_DELIVERY] Export the mail transport helpers and all customer/admin email template senders for use by backend routes.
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
