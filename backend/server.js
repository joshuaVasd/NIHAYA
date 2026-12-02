// ============================================================================
// FILE: backend/server.js
// WHAT IT DOES:
//   Main entry point for the NIHAYA server (`node backend/server.js`).
//   Routes every incoming HTTP request to the right place:
//     1. /api/*       -> Passes to the route modules inside backend/routes/
//     2. /uploads/*   -> Serves public product/category/QR images (blocks private receipts!)
//     3. /admin/*     -> Checks admin login cookie for protected pages, then serves admin/
//     4. /customer/*  -> Logs daily site visit and serves customer/
//
// SEARCH TAGS:
//   [SEARCH: SERVER-ENTRY]   [SEARCH: API-ROUTER]   [SEARCH: ADMIN-GATE]
// ============================================================================

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const { UPLOADS_DIR, HttpError } = require('./db');
const { getMailStatusSummary } = require('./mailer');
const {
  PORT,
  HOST,
  PROTECTED_ADMIN_HTML,
  getAllowedCorsOrigin,
  buildSecurityHeaders,
  buildClearSessionCookie,
  authenticateAdmin,
  sendJson,
  serveStaticFile,
  recordStorefrontVisit,
} = require('./helpers');

// Route modules (each file owns one clear part of the API)
const { handleAuthRoutes } = require('./routes/auth');
const { handlePublicRoutes } = require('./routes/public');
const { handleProductRoutes } = require('./routes/products');
const { handleOrderRoutes } = require('./routes/orders');
const { handleCustomerAndDashboardRoutes } = require('./routes/customers');
const { handleMarketingAndAccountRoutes } = require('./routes/marketing');

// [SERVER_ROUTING] This constant resolves the project root folder one level above the backend directory.
const ROOT_DIR = path.resolve(__dirname, '..');

// [SERVER_ROUTING] This ordered list registers the six API route modules checked for every API request.
const API_ROUTERS = [
  handleAuthRoutes,
  handlePublicRoutes,
  handleProductRoutes,
  handleOrderRoutes,
  handleCustomerAndDashboardRoutes,
  handleMarketingAndAccountRoutes,
];

// [SEARCH: API-ROUTER] Handles CORS preflight, /api/health, and delegates to backend/routes/*.js.
// [SERVER_ROUTING] This feature routes every API request from the customer or admin browser to the right handler and returns a clean JSON response.
async function handleApiRequest(req, res, parsedUrl) {
  // [SERVER_ROUTING] This line reads the HTTP method in uppercase so route comparisons are consistent.
  const method = req.method.toUpperCase();
  // [SERVER_ROUTING] This line removes trailing slashes from the request path so URLs match reliably.
  const pathname = parsedUrl.pathname.replace(/\/+$/, '') || '/';

  // [SERVER_ROUTING] This check handles browser CORS preflight OPTIONS requests before any business route runs.
  if (method === 'OPTIONS') {
    // [SERVER_ROUTING] This call checks whether the requesting browser origin is on the allowed list.
    const allowedOrigin = getAllowedCorsOrigin(req);
    // [SERVER_ROUTING] This response sends status 204 for an allowed origin or 403 for a blocked origin along with API security headers.
    res.writeHead(allowedOrigin ? 204 : 403, buildSecurityHeaders(req, { isApi: true }));
    // [SERVER_ROUTING] This line finishes the preflight response without a body.
    res.end();
    // [SERVER_ROUTING] This return exits the dispatcher so the preflight request stops here.
    return;
  }

  // [SERVER_ROUTING] This try block wraps API routing so expected HTTP errors and unexpected crashes both return JSON.
  try {
    // [SERVER_ROUTING] This check matches the health endpoint used to confirm the backend server is running.
    if (method === 'GET' && pathname === '/api/health') {
      // [SERVER_ROUTING] This return sends an HTTP 200 status and service name without querying the database.
      return sendJson(req, res, 200, { ok: true, service: 'nihaya-backend' });
    }

    // [SERVER_ROUTING] This loop passes the request to each registered route module in order until one handles it.
    for (const router of API_ROUTERS) {
      // [SERVER_ROUTING] This call runs the current route module and waits to see if it handled the request.
      const handled = await router(req, res, method, pathname, parsedUrl);
      // [SERVER_ROUTING] This check stops checking further modules once one module has sent a response.
      if (handled) return;
    }

    // [SERVER_ROUTING] This return sends a 404 JSON error when no route module matched the requested endpoint.
    return sendJson(req, res, 404, { message: 'Endpoint not found.' });
  } catch (err) {
    // [SERVER_ROUTING] This check detects intentional application errors that are safe to show to the user.
    if (err instanceof HttpError && err.expose) {
      // [SERVER_ROUTING] This return sends the application error's HTTP status code and readable message.
      return sendJson(req, res, err.status, { message: err.message });
    }
    // [SERVER_ROUTING] This log prints unexpected internal errors to the server terminal for debugging.
    console.error(`[NIHAYA API Internal Error] ${method} ${pathname}:`, err?.message || err);
    // [SERVER_ROUTING] This return sends a generic 500 error so internal server details are never exposed to browsers.
    return sendJson(req, res, 500, { message: 'An unexpected server error occurred. Please try again.' });
  }
}

// [SEARCH: SERVER-ENTRY] Main HTTP server handling /api/*, /uploads/*, /admin/*, and /customer/*.
// [SERVER_ROUTING] This feature receives every incoming HTTP request and directs it to the API, uploads, admin portal, or customer storefront.
const server = http.createServer((req, res) => {
  // [SERVER_ROUTING] This line parses the request URL using the Host header so the path and query string can be read separately.
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || `localhost:${PORT}`}`);
  // [SERVER_ROUTING] This line extracts the URL path without query parameters for prefix matching.
  const pathname = parsedUrl.pathname;

  // 1. REST API routes
  // [SERVER_ROUTING] This check sends any URL starting with /api to the JSON API dispatcher.
  if (pathname.startsWith('/api')) {
    // [SERVER_ROUTING] This call delegates the request and response to the API dispatcher.
    handleApiRequest(req, res, parsedUrl);
    // [SERVER_ROUTING] This return ends the outer handler because the API dispatcher now owns the response.
    return;
  }

  // 2. Public uploaded images (product photos, category pictures, QRPh image)
  //    Private customer payment receipts (proof-*) are NEVER served publicly here.
  // [SERVER_ROUTING] This check handles requests for public uploaded images under /uploads/.
  if (pathname.startsWith('/uploads/')) {
    // [SERVER_ROUTING] This line strips the /uploads/ prefix to get the relative filename inside the uploads folder.
    const rel = pathname.slice('/uploads/'.length);
    // [SERVER_ROUTING] This check blocks any filename starting with proof- so private payment receipts cannot be downloaded publicly.
    if (path.basename(rel).toLowerCase().startsWith('proof-')) {
      // [SERVER_ROUTING] This response sends a plain-text 404 status with security headers for blocked receipt filenames.
      res.writeHead(404, { ...buildSecurityHeaders(req), 'Content-Type': 'text/plain; charset=utf-8' });
      // [SERVER_ROUTING] This line finishes the blocked request with a Not found body.
      res.end('Not found');
      // [SERVER_ROUTING] This return stops execution before serving any file.
      return;
    }
    // [SERVER_ROUTING] This call streams the requested public image from the uploads folder with upload security headers.
    serveStaticFile(req, res, UPLOADS_DIR, rel, { isUpload: true });
    // [SERVER_ROUTING] This return exits after handing the response to the static file helper.
    return;
  }

  // 2.5 Browser favicon
  // [SERVER_ROUTING] This check matches browser requests for the site's favicon icon.
  if (pathname === '/favicon.ico') {
    // [SERVER_ROUTING] This call serves favicon.ico from the customer assets images folder.
    serveStaticFile(req, res, path.join(ROOT_DIR, 'customer', 'assets', 'images'), 'favicon.ico');
    // [SERVER_ROUTING] This return exits after delegating the icon file response.
    return;
  }

  // 3. Friendly root redirects
  // [SERVER_ROUTING] This check catches the root URL or short /customer URL to redirect visitors to the storefront homepage.
  if (pathname === '/' || pathname === '' || pathname === '/customer') {
    // [SERVER_ROUTING] This response sends a 302 redirect pointing the browser to /customer/index.html.
    res.writeHead(302, { ...buildSecurityHeaders(req), Location: '/customer/index.html' });
    // [SERVER_ROUTING] This line finishes the redirect response.
    res.end();
    // [SERVER_ROUTING] This return exits the request handler.
    return;
  }
  // [SERVER_ROUTING] This check catches the short /admin URL to redirect staff to the admin entry page.
  if (pathname === '/admin') {
    // [SERVER_ROUTING] This response sends a 302 redirect pointing the browser to /admin/index.html.
    res.writeHead(302, { ...buildSecurityHeaders(req), Location: '/admin/index.html' });
    // [SERVER_ROUTING] This line finishes the redirect response.
    res.end();
    // [SERVER_ROUTING] This return exits the request handler.
    return;
  }

  // 4. [SEARCH: ADMIN-GATE] Admin portal pages (redirects unauthenticated guests to login.html)
  // [ADMIN_LOGIN] This feature protects admin HTML pages by redirecting visitors without a valid login cookie to the login screen.
  if (pathname.startsWith('/admin/')) {
    // [ADMIN_LOGIN] This line strips the /admin/ prefix and defaults an empty path to index.html.
    const rel = pathname.slice('/admin/'.length) || 'index.html';
    // [ADMIN_LOGIN] This line extracts the lowercase filename to check against the protected admin pages list.
    const fileName = path.basename(rel).toLowerCase();

    // [ADMIN_LOGIN] This check blocks unauthenticated browsers from opening any protected admin HTML page.
    if (PROTECTED_ADMIN_HTML.has(fileName) && !authenticateAdmin(req)) {
      // [ADMIN_LOGIN] This line encodes the requested page and query string so the admin returns there after logging in.
      const next = encodeURIComponent(`./${fileName}${parsedUrl.search || ''}`);
      // [ADMIN_LOGIN] This response sends a 302 redirect to the login page and expires any stale session cookie.
      res.writeHead(302, {
        ...buildSecurityHeaders(req),
        Location: `/admin/login.html?next=${next}`,
        'Set-Cookie': buildClearSessionCookie(req),
      });
      // [ADMIN_LOGIN] This line finishes the redirect response.
      res.end();
      // [ADMIN_LOGIN] This return stops execution so no protected HTML is ever sent.
      return;
    }

    // [ADMIN_LOGIN] This call serves the requested admin page or asset after the session check passes.
    serveStaticFile(req, res, path.join(ROOT_DIR, 'admin'), rel);
    // [ADMIN_LOGIN] This return exits after delegating the static file response.
    return;
  }

  // 5. Customer storefront pages (also logs a unique daily visitor when opening an HTML page)
  // [VISIT_TRACKING] This feature serves customer storefront pages and logs a unique daily visit whenever a real HTML page is opened.
  if (pathname.startsWith('/customer/')) {
    // [VISIT_TRACKING] This line strips the /customer/ prefix and defaults an empty path to index.html.
    const rel = pathname.slice('/customer/'.length) || 'index.html';
    // [VISIT_TRACKING] This check limits visit counting to GET requests for HTML pages so images and scripts are skipped.
    if (req.method === 'GET' && rel.toLowerCase().endsWith('.html')) {
      // [VISIT_TRACKING] This line normalizes the relative path and strips leading parent-folder segments for safe checking.
      const safeRel = path.normalize(rel).replace(/^(\.\.[/\\])+/, '');
      // [VISIT_TRACKING] This line computes the absolute path to the customer folder.
      const customerDir = path.resolve(ROOT_DIR, 'customer');
      // [VISIT_TRACKING] This line resolves the full file path of the requested storefront page.
      const candidate = path.resolve(customerDir, safeRel);
      // [VISIT_TRACKING] This check verifies the file stays inside the customer folder and exists on disk before recording a visit.
      if (candidate.startsWith(customerDir + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        // [VISIT_TRACKING] This call records one unique visit for this browser today in SQLite.
        recordStorefrontVisit(req, `/customer/${rel}`);
      }
    }
    // [SERVER_ROUTING] This call serves the requested customer storefront HTML, CSS, JS, or image file.
    serveStaticFile(req, res, path.join(ROOT_DIR, 'customer'), rel);
    // [SERVER_ROUTING] This return exits after handing off the static file response.
    return;
  }

  // [SERVER_ROUTING] This response sends a plain-text 404 when the request path matches none of the known prefixes.
  res.writeHead(404, { ...buildSecurityHeaders(req), 'Content-Type': 'text/plain; charset=utf-8' });
  // [SERVER_ROUTING] This line finishes the 404 response with a Not found body.
  res.end('Not found');
});

// [SERVER_ROUTING] This feature starts the HTTP listener on the configured port and prints the active storefront, admin, API, and mail URLs.
function startServer(port = PORT, host = HOST) {
  // [SERVER_ROUTING] This callback runs once the server binds to a port and logs the live access URLs to the terminal.
  const onListen = () => {
    // [SERVER_ROUTING] This line reads the bound socket address from the running HTTP server.
    const addr = server.address();
    // [SERVER_ROUTING] This line picks the OS-assigned port when port 0 is used during automated tests.
    const activePort = typeof addr === 'object' && addr ? addr.port : port;
    // [SERVER_ROUTING] This line chooses the configured host or falls back to localhost for console output.
    const displayHost = host || 'localhost';
    // [SERVER_ROUTING] This line logs the base server URL to the terminal.
    console.log(`\nNIHAYA Server running at http://${displayHost}:${activePort}`);
    // [SERVER_ROUTING] This line logs the customer storefront URL to the terminal.
    console.log(`  Customer Website : http://${displayHost}:${activePort}/customer/`);
    // [SERVER_ROUTING] This line logs the admin portal URL to the terminal.
    console.log(`  Admin Dashboard  : http://${displayHost}:${activePort}/admin/`);
    // [SERVER_ROUTING] This line logs the shared REST API base URL to the terminal.
    console.log(`  Shared API       : http://${displayHost}:${activePort}/api`);
    // [SERVER_ROUTING] This line logs which email delivery transport is currently active.
    console.log(`  Mail Transport   : ${getMailStatusSummary()}\n`);
  };

  // [SERVER_ROUTING] This check binds the server to the specific host interface when one is configured.
  if (host) server.listen(port, host, onListen);
  // [SERVER_ROUTING] This fallback binds the server on all default interfaces when no host is set.
  else server.listen(port, onListen);
  // [SERVER_ROUTING] This return gives the running server instance back to callers such as the self-check script.
  return server;
}

// Start automatically when launched via `node backend/server.js`
// [SERVER_ROUTING] This check starts listening immediately only when server.js is run directly rather than imported by tests.
if (require.main === module) {
  // [SERVER_ROUTING] This call starts the HTTP server using the default configured port and host.
  startServer();
}

module.exports = { server, startServer };
