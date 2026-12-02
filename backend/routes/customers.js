// ============================================================================
// FILE: backend/routes/customers.js
// WHAT IT DOES:
//   Handles Admin Dashboard analytics, Sidebar Badges, Customers, and Inquiries:
//   - GET    /api/dashboard/overview   -> 30-day revenue, weekly orders chart, visitors, alerts
//   - GET    /api/notifications/counts -> Unread inquiries & pending order badges for sidebar
//   - GET    /api/customers            -> Paginated customer directory + KPI summary
//   - GET    /api/customers/:id        -> One customer's profile + order history
//   - GET    /api/inquiries            -> Paginated Contact Us messages
//   - POST   /api/inquiries/:id/reply  -> Emails an admin reply back to the customer
//   - PATCH  /api/inquiries/:id/status -> Marks inquiry Unread / Read / Resolved
//   - DELETE /api/inquiries/:id        -> Deletes a customer inquiry
//
// SEARCH TAGS:
//   [SEARCH: ADMIN-DASHBOARD]  [SEARCH: SIDEBAR-BADGES]
//   [SEARCH: ADMIN-CUSTOMERS]  [SEARCH: ADMIN-INQUIRIES]
// ============================================================================

'use strict';

const {
  db,
  HttpError,
  serializeProduct,
  serializeOrder,
  serializeCustomer,
  serializeInquiry,
} = require('../db');
const {
  ALLOWED_INQUIRY_STATUSES,
  EMAIL_RE,
  checkRateLimit,
  getLocalDateKey,
  requireAdmin,
  sendJson,
  readJsonBody,
  cleanText,
  parsePagination,
  runPaginatedQuery,
} = require('../helpers');
const { sendInquiryReplyEmail } = require('../mailer');

// [SERVER_ROUTING] Routes incoming admin dashboard, notification badge, customer directory, and inquiry API requests to their handlers.
async function handleCustomerAndDashboardRoutes(req, res, method, pathname, parsedUrl) {
  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-DASHBOARD] GET /api/dashboard/overview
  // Computes 30-day revenue, average order, visitor counts, conversion rate,
  // 7-day order bar chart, best sellers, stock watch, and pending alerts.
  // --------------------------------------------------------------------------
  // [ADMIN_DASHBOARD] Computes and returns 30-day sales metrics, visitor statistics, 7-day order trends, product lists, and store alerts for the admin overview.
  if (method === 'GET' && pathname === '/api/dashboard/overview') {
    // [ADMIN_DASHBOARD] Verifies that the requester is an authenticated admin.
    const auth = requireAdmin(req, res);
    // [ADMIN_DASHBOARD] Exits early if admin authentication failed and already sent an error response.
    if (!auth) return true;

    // [ADMIN_DASHBOARD] Loads and serializes all products to compute best sellers and low-stock watch lists.
    const products = db.prepare('SELECT * FROM products').all().map(serializeProduct);
    // [ADMIN_DASHBOARD] Loads and serializes all orders sorted from newest to oldest for revenue and activity metrics.
    const orders = db.prepare('SELECT * FROM orders ORDER BY datetime(created_at) DESC').all().map(serializeOrder);
    // [ADMIN_DASHBOARD] Filters out cancelled orders so revenue, alerts, and order charts reflect only active orders.
    const activeOrders = orders.filter((o) => o.status !== 'Cancelled');

    // [ADMIN_DASHBOARD] Captures the current date to anchor the daily, weekly, and 30-day reporting windows.
    const today = new Date();
    // [ADMIN_DASHBOARD] Formats today's local calendar date key for matching same-day visits.
    const todayKey = getLocalDateKey(today);
    // [ADMIN_DASHBOARD] Clones today's date to calculate the start of the 7-day window.
    const weekAgo = new Date(today);
    // [ADMIN_DASHBOARD] Shifts the weekly boundary back six days so the window covers seven calendar days including today.
    weekAgo.setDate(weekAgo.getDate() - 6);
    // [ADMIN_DASHBOARD] Formats the 7-day start date as a local date key for visitor queries.
    const weekStartKey = getLocalDateKey(weekAgo);
    // [ADMIN_DASHBOARD] Clones today's date to calculate the start of the 30-day window.
    const monthAgo = new Date(today);
    // [ADMIN_DASHBOARD] Shifts the monthly boundary back twenty-nine days so the window covers thirty calendar days including today.
    monthAgo.setDate(monthAgo.getDate() - 29);
    // [ADMIN_DASHBOARD] Formats the 30-day start date as a local date key for filtering orders and visits.
    const monthStartKey = getLocalDateKey(monthAgo);

    // [ADMIN_DASHBOARD] Filters active orders down to those placed within the last 30 calendar days.
    const activeOrders30d = activeOrders.filter((o) => {
      if (!o.createdAt) return false;
      const d = new Date(o.createdAt);
      return !Number.isNaN(d.getTime()) && getLocalDateKey(d) >= monthStartKey;
    });

    // [ADMIN_DASHBOARD] Selects only paid orders from the last 30 days to compute realized revenue.
    const paidOrders30d = activeOrders30d.filter((o) => o.paymentStatus === 'Paid');
    // [ADMIN_DASHBOARD] Sums the total amounts of all paid orders over the last 30 days.
    const totalRevenue = paidOrders30d.reduce((sum, o) => sum + o.total, 0);
    // [ADMIN_DASHBOARD] Counts the total number of active orders placed during the last 30 days.
    const totalOrders = activeOrders30d.length;
    // [ADMIN_DASHBOARD] Calculates the rounded average value per paid order, defaulting to zero when none exist.
    const avgOrder = paidOrders30d.length > 0 ? Math.round(totalRevenue / paidOrders30d.length) : 0;

    // [ADMIN_DASHBOARD] Initializes a map to count active orders per local calendar day for the 7-day chart.
    const orderCountByDay = new Map();
    // [ADMIN_DASHBOARD] Loops through all active orders to tally how many were placed on each calendar date.
    for (const o of activeOrders) {
      // [ADMIN_DASHBOARD] Skips any order record that is missing a creation timestamp.
      if (!o.createdAt) continue;
      // [ADMIN_DASHBOARD] Parses the order's creation timestamp into a Date object.
      const d = new Date(o.createdAt);
      // [ADMIN_DASHBOARD] Skips orders whose timestamp cannot be parsed into a valid date.
      if (Number.isNaN(d.getTime())) continue;
      // [ADMIN_DASHBOARD] Converts the order date into a local YYYY-MM-DD key.
      const key = getLocalDateKey(d);
      // [ADMIN_DASHBOARD] Increments the order count stored for that calendar date.
      orderCountByDay.set(key, (orderCountByDay.get(key) || 0) + 1);
    }

    // [ADMIN_DASHBOARD] Defines short weekday labels for the 7-day bar chart axis.
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    // [ADMIN_DASHBOARD] Initializes the array that will hold each day's label, date, and order count.
    const weeklyOrders = [];
    // [ADMIN_DASHBOARD] Walks chronologically from six days ago through today to build all seven chart points.
    for (let offset = 6; offset >= 0; offset--) {
      // [ADMIN_DASHBOARD] Creates a date copy for the current day offset.
      const d = new Date(today);
      // [ADMIN_DASHBOARD] Moves the date back by the current offset to target that specific day.
      d.setDate(d.getDate() - offset);
      // [ADMIN_DASHBOARD] Formats the target day as a local date key to look up its order count.
      const key = getLocalDateKey(d);
      // [ADMIN_DASHBOARD] Appends the weekday label, date key, and daily order count to the chart series.
      weeklyOrders.push({ day: dayNames[d.getDay()], date: key, count: orderCountByDay.get(key) || 0 });
    }

    // [ADMIN_DASHBOARD] Counts distinct storefront visitors recorded for today from the site_visits table.
    const perDayVisitors =
      Number(db.prepare('SELECT COUNT(DISTINCT visitor_hash) AS count FROM site_visits WHERE visit_date = ?').get(todayKey)?.count) || 0;
    // [ADMIN_DASHBOARD] Counts distinct storefront visitors recorded over the last 7 days.
    const perWeekVisitors =
      Number(db.prepare('SELECT COUNT(DISTINCT visitor_hash) AS count FROM site_visits WHERE visit_date >= ?').get(weekStartKey)?.count) || 0;
    // [ADMIN_DASHBOARD] Counts distinct storefront visitors recorded over the last 30 days.
    const perMonthVisitors =
      Number(db.prepare('SELECT COUNT(DISTINCT visitor_hash) AS count FROM site_visits WHERE visit_date >= ?').get(monthStartKey)?.count) || 0;

    // [ADMIN_DASHBOARD] Calculates the 30-day order-to-visitor conversion percentage capped at 100 percent.
    const rawConv = perMonthVisitors > 0 ? Math.min(100, (totalOrders / perMonthVisitors) * 100) : 0;
    // [ADMIN_DASHBOARD] Formats the conversion rate as a clean percentage string with at most one decimal place.
    const conversionRate =
      rawConv === 0 ? '0%' : Number.isInteger(rawConv) ? `${rawConv}%` : `${rawConv.toFixed(1)}%`;

    // [ADMIN_DASHBOARD] Sends the complete dashboard analytics payload, product lists, and operational alerts as JSON.
    sendJson(req, res, 200, {
      account: auth.admin,
      totalRevenue,
      totalOrders,
      avgOrder,
      conversionRate,
      revenueGrowthLabel: 'Paid orders over the last 30 days',
      visitors: { perDay: perDayVisitors, perWeek: perWeekVisitors, perMonth: perMonthVisitors },
      weeklyOrders,
      recentOrders: orders.slice(0, 4),
      bestSellers: [...products].sort((a, b) => b.sales - a.sales).slice(0, 4),
      stockWatch: [...products].sort((a, b) => a.stock - b.stock).slice(0, 7),
      alerts: {
        lowStockCount: products.filter((p) => p.stock > 0 && p.stock <= 9).length,
        pendingPaymentsCount: activeOrders.filter((o) => o.paymentStatus === 'Payment Pending').length,
        pendingOrdersCount: orders.filter((o) => o.status === 'Pending').length,
      },
    });
    // [ADMIN_DASHBOARD] Signals to the main router that the dashboard overview request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: SIDEBAR-BADGES] GET /api/notifications/counts
  // --------------------------------------------------------------------------
  // [ADMIN_DASHBOARD] Returns live unread inquiry, pending order, pending payment, and low-stock badge counts for the admin sidebar.
  if (method === 'GET' && pathname === '/api/notifications/counts') {
    // [ADMIN_DASHBOARD] Verifies that the requester is an authenticated admin before returning notification counts.
    const auth = requireAdmin(req, res);
    // [ADMIN_DASHBOARD] Exits early when admin authentication fails.
    if (!auth) return true;

    // [ADMIN_DASHBOARD] Counts how many customer inquiries currently have the Unread status.
    const unreadInquiries = Number(db.prepare("SELECT COUNT(*) AS c FROM inquiries WHERE status = 'Unread'").get()?.c) || 0;
    // [ADMIN_DASHBOARD] Counts how many orders are still waiting in Pending status.
    const pendingOrders = Number(db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status = 'Pending'").get()?.c) || 0;
    // [ADMIN_DASHBOARD] Counts active non-cancelled orders whose payment has not yet been marked Paid.
    const pendingPayments = Number(
      db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status != 'Cancelled' AND payment_status != 'Paid'").get()?.c
    ) || 0;
    // [ADMIN_DASHBOARD] Counts products with remaining stock between one and nine units.
    const lowStock = Number(db.prepare('SELECT COUNT(*) AS c FROM products WHERE stock > 0 AND stock <= 9').get()?.c) || 0;

    // [ADMIN_DASHBOARD] Sends all four notification badge counts to the admin sidebar as JSON.
    sendJson(req, res, 200, { unreadInquiries, pendingOrders, pendingPayments, lowStock });
    // [ADMIN_DASHBOARD] Signals to the main router that the notification counts request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-CUSTOMERS] GET /api/customers & GET /api/customers/:id
  // --------------------------------------------------------------------------
  // [ADMIN_CUSTOMERS] Returns a paginated, searchable, sortable customer directory along with summary KPI counts for the admin panel.
  if (method === 'GET' && pathname === '/api/customers') {
    // [ADMIN_CUSTOMERS] Verifies that an authenticated admin is requesting the customer directory.
    const auth = requireAdmin(req, res);
    // [ADMIN_CUSTOMERS] Stops handling the request if admin authentication failed.
    if (!auth) return true;

    // [ADMIN_CUSTOMERS] Reads the query parameters used for paging, filtering, and sorting customers.
    const sp = parsedUrl.searchParams;
    // [ADMIN_CUSTOMERS] Parses the requested page and limit with a default of ten customers per page.
    const paged = parsePagination(sp, { defaultLimit: 10 });
    // [ADMIN_CUSTOMERS] Reads and normalizes the optional customer search keyword up to 120 characters.
    const q = (sp.get('q') || sp.get('search') || '').trim().toLowerCase().slice(0, 120);
    // [ADMIN_CUSTOMERS] Reads and trims the optional customer status filter from the query string.
    const status = (sp.get('status') || '').trim();
    // [ADMIN_CUSTOMERS] Reads and normalizes the sort column name, defaulting to join date.
    const sortParam = (sp.get('sort') || 'joined').trim().toLowerCase();
    // [ADMIN_CUSTOMERS] Resolves the SQL sort direction to ascending or descending.
    const dir = String(sp.get('dir') || 'desc').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // [ADMIN_CUSTOMERS] Initializes the list of SQL WHERE conditions for filtering customers.
    const where = [];
    // [ADMIN_CUSTOMERS] Initializes the bound SQL parameter array for the filter conditions.
    const params = [];
    // [ADMIN_CUSTOMERS] Adds a case-insensitive search filter across name, email, and phone when a keyword is supplied.
    if (q) {
      // [ADMIN_CUSTOMERS] Wraps the search keyword in SQL wildcard characters for partial matches.
      const like = `%${q}%`;
      // [ADMIN_CUSTOMERS] Appends the multi-column customer LIKE condition to the WHERE list.
      where.push('(LOWER(name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(phone) LIKE ?)');
      // [ADMIN_CUSTOMERS] Binds the wildcard pattern to the name, email, and phone placeholders.
      params.push(like, like, like);
    }
    // [ADMIN_CUSTOMERS] Adds a customer status filter when the admin picks Active, New, or Inactive.
    if (status && status !== 'All' && ['Active', 'New', 'Inactive'].includes(status)) {
      // [ADMIN_CUSTOMERS] Appends the exact status comparison to the WHERE conditions.
      where.push('status = ?');
      // [ADMIN_CUSTOMERS] Binds the selected customer status to the SQL parameters.
      params.push(status);
    }

    // [ADMIN_CUSTOMERS] Maps allowed UI sort keys to safe SQLite column expressions.
    const sortColumns = {
      name: 'LOWER(name)',
      email: 'LOWER(email)',
      orders: 'orders_count',
      spent: 'total_spent',
      status: 'status',
      joined: 'datetime(created_at)',
    };

    // [ADMIN_CUSTOMERS] Runs the paginated customer query and serializes each row for the admin table.
    const { items, pagination } = runPaginatedQuery({
      table: 'customers',
      whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
      params,
      orderCol: sortColumns[sortParam] || 'datetime(created_at)',
      dir,
      paged,
      serialize: serializeCustomer,
    });

    // [ADMIN_CUSTOMERS] Builds a YYYY-MM wildcard prefix to match customers who joined during the current month.
    const monthPrefix = `${getLocalDateKey().slice(0, 7)}%`;
    // [ADMIN_CUSTOMERS] Aggregates total customers, new customers this month, and repeat buyers across the customers table.
    const summaryRow = db
      .prepare(
        `SELECT
           COUNT(*) AS totalCustomers,
           SUM(CASE WHEN created_at LIKE ? THEN 1 ELSE 0 END) AS newThisMonth,
           SUM(CASE WHEN orders_count >= 2 THEN 1 ELSE 0 END) AS repeatCustomers
         FROM customers`
      )
      .get(monthPrefix);

    // [ADMIN_CUSTOMERS] Returns the paginated customer records, KPI summary counts, and pagination details as JSON.
    sendJson(req, res, 200, {
      items,
      summary: {
        totalCustomers: Number(summaryRow?.totalCustomers) || 0,
        newThisMonth: Number(summaryRow?.newThisMonth) || 0,
        repeatCustomers: Number(summaryRow?.repeatCustomers) || 0,
      },
      pagination,
    });
    // [ADMIN_CUSTOMERS] Signals to the main router that the customer directory request has been handled.
    return true;
  }

  // [ADMIN_CUSTOMERS] Matches the request path against the single-customer profile URL pattern and extracts the customer ID.
  const custIdMatch = pathname.match(/^\/api\/customers\/([^/]+)$/);
  // [ADMIN_CUSTOMERS] Fetches a single customer's profile details together with their complete order history for the admin drawer.
  if (method === 'GET' && custIdMatch) {
    // [ADMIN_CUSTOMERS] Verifies that an authenticated admin is accessing the customer profile.
    const auth = requireAdmin(req, res);
    // [ADMIN_CUSTOMERS] Exits early if admin authentication failed.
    if (!auth) return true;

    // [ADMIN_CUSTOMERS] Decodes and truncates the customer ID from the URL path.
    const id = decodeURIComponent(custIdMatch[1]).slice(0, 64);
    // [ADMIN_CUSTOMERS] Looks up the customer record by ID in the database.
    const cust = db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
    // [ADMIN_CUSTOMERS] Throws a 404 error if no customer exists with the requested ID.
    if (!cust) throw new HttpError(404, 'Customer not found.');

    // [ADMIN_CUSTOMERS] Loads and serializes all orders matching the customer's email address from newest to oldest.
    const orders = db
      .prepare('SELECT * FROM orders WHERE LOWER(email) = LOWER(?) ORDER BY datetime(created_at) DESC')
      .all(cust.email)
      .map(serializeOrder);

    // [ADMIN_CUSTOMERS] Returns the serialized customer profile and their order history as a 200 JSON response.
    sendJson(req, res, 200, { customer: serializeCustomer(cust), orders });
    // [ADMIN_CUSTOMERS] Signals to the main router that the customer profile request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-INQUIRIES] GET /api/inquiries
  // --------------------------------------------------------------------------
  // [CUSTOMER_INQUIRIES] Returns a paginated, searchable list of customer Contact Us messages and inbox counts for the admin panel.
  if (method === 'GET' && pathname === '/api/inquiries') {
    // [CUSTOMER_INQUIRIES] Ensures only an authenticated admin can read customer inquiries.
    const auth = requireAdmin(req, res);
    // [CUSTOMER_INQUIRIES] Stops handling the request if admin authentication failed.
    if (!auth) return true;

    // [CUSTOMER_INQUIRIES] Reads the query parameters for pagination, search, status filtering, and sorting.
    const sp = parsedUrl.searchParams;
    // [CUSTOMER_INQUIRIES] Parses the requested page and page size with a default of ten inquiries.
    const paged = parsePagination(sp, { defaultLimit: 10 });
    // [CUSTOMER_INQUIRIES] Reads and normalizes the optional search keyword up to 120 characters.
    const q = (sp.get('q') || sp.get('search') || '').trim().toLowerCase().slice(0, 120);
    // [CUSTOMER_INQUIRIES] Reads and trims the optional inquiry status filter.
    const status = (sp.get('status') || '').trim();
    // [CUSTOMER_INQUIRIES] Reads and normalizes the sort key, defaulting to submission date.
    const sortParam = (sp.get('sort') || 'date').trim().toLowerCase();
    // [CUSTOMER_INQUIRIES] Determines whether results are sorted in ascending or descending order.
    const dir = String(sp.get('dir') || 'desc').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // [CUSTOMER_INQUIRIES] Initializes the list of SQL WHERE conditions for filtering inquiries.
    const where = [];
    // [CUSTOMER_INQUIRIES] Initializes the bound SQL parameter array for the filter query.
    const params = [];
    // [CUSTOMER_INQUIRIES] Adds a case-insensitive search across sender name, email, and message text when a keyword is entered.
    if (q) {
      // [CUSTOMER_INQUIRIES] Wraps the search keyword in SQL wildcard characters for substring matching.
      const like = `%${q}%`;
      // [CUSTOMER_INQUIRIES] Appends the multi-column inquiry LIKE condition to the WHERE clause.
      where.push('(LOWER(name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(message) LIKE ?)');
      // [CUSTOMER_INQUIRIES] Binds the wildcard search pattern to the name, email, and message placeholders.
      params.push(like, like, like);
    }
    // [CUSTOMER_INQUIRIES] Adds a status filter when the admin chooses a valid status other than All.
    if (status && status !== 'All' && ALLOWED_INQUIRY_STATUSES.has(status)) {
      // [CUSTOMER_INQUIRIES] Appends the exact inquiry status check to the WHERE clause.
      where.push('status = ?');
      // [CUSTOMER_INQUIRIES] Binds the chosen inquiry status value to the SQL parameters.
      params.push(status);
    }

    // [CUSTOMER_INQUIRIES] Maps allowed sort parameter names to safe SQLite column expressions.
    const sortColumns = {
      name: 'LOWER(name)',
      email: 'LOWER(email)',
      status: 'status',
      date: 'datetime(created_at)',
    };

    // [CUSTOMER_INQUIRIES] Executes the paginated inquiries query and serializes each row for the frontend.
    const { items, pagination } = runPaginatedQuery({
      table: 'inquiries',
      whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
      params,
      orderCol: sortColumns[sortParam] || 'datetime(created_at)',
      dir,
      paged,
      serialize: serializeInquiry,
    });

    // [CUSTOMER_INQUIRIES] Queries total, unread, and resolved inquiry counts for the inbox summary cards.
    const summaryRow = db
      .prepare(
        `SELECT
           COUNT(*) AS totalInquiries,
           SUM(CASE WHEN status = 'Unread' THEN 1 ELSE 0 END) AS unreadCount,
           SUM(CASE WHEN status = 'Resolved' THEN 1 ELSE 0 END) AS resolvedCount
         FROM inquiries`
      )
      .get();

    // [CUSTOMER_INQUIRIES] Sends the paginated inquiries, summary counts, and pagination metadata as JSON.
    sendJson(req, res, 200, {
      items,
      summary: {
        totalInquiries: Number(summaryRow?.totalInquiries) || 0,
        unreadCount: Number(summaryRow?.unreadCount) || 0,
        resolvedCount: Number(summaryRow?.resolvedCount) || 0,
      },
      pagination,
    });
    // [CUSTOMER_INQUIRIES] Signals to the main router that the inquiries listing request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-INQUIRIES] POST /api/inquiries/:id/reply
  // --------------------------------------------------------------------------
  // [CUSTOMER_INQUIRIES] Matches the request path against the inquiry reply URL pattern and extracts the inquiry ID.
  const replyMatch = pathname.match(/^\/api\/inquiries\/([^/]+)\/reply$/);
  // [CUSTOMER_INQUIRIES] Sends an email reply from the admin to the customer who submitted an inquiry and updates its status.
  if (method === 'POST' && replyMatch) {
    // [CUSTOMER_INQUIRIES] Verifies that an authenticated admin with a valid CSRF token is sending the reply.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [CUSTOMER_INQUIRIES] Exits early if admin authentication or CSRF validation failed.
    if (!auth) return true;

    // [CUSTOMER_INQUIRIES] Enforces a rate limit of 20 inquiry reply emails per admin within a 10-minute window.
    const limit = checkRateLimit(`inquiry-reply:${auth.admin.id}`, 20, 10 * 60 * 1000);
    // [CUSTOMER_INQUIRIES] Checks whether the admin has exceeded the reply email rate limit.
    if (!limit.allowed) {
      // [CUSTOMER_INQUIRIES] Returns a 429 Too Many Requests response with a Retry-After header when rate-limited.
      sendJson(
        req,
        res,
        429,
        { message: 'Too many reply emails sent. Please wait a few minutes before sending another.' },
        { 'Retry-After': String(limit.retryAfterSec) }
      );
      // [CUSTOMER_INQUIRIES] Marks the request as handled after rejecting it for rate limiting.
      return true;
    }

    // [CUSTOMER_INQUIRIES] Decodes and truncates the inquiry ID captured from the URL path.
    const id = decodeURIComponent(replyMatch[1]).slice(0, 64);
    // [CUSTOMER_INQUIRIES] Fetches the target inquiry record from the database.
    const existing = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id);
    // [CUSTOMER_INQUIRIES] Throws a 404 error if no inquiry matches the requested ID.
    if (!existing) throw new HttpError(404, 'Inquiry not found.');
    // [CUSTOMER_INQUIRIES] Verifies that the inquiry contains a valid customer email address before attempting delivery.
    if (!existing.email || !EMAIL_RE.test(String(existing.email).trim())) {
      // [CUSTOMER_INQUIRIES] Throws a 400 error if the stored recipient email address is missing or malformed.
      throw new HttpError(400, 'This inquiry does not have a valid recipient email address.');
    }

    // [CUSTOMER_INQUIRIES] Parses the JSON request body containing the reply subject, message, and resolve flag.
    const body = await readJsonBody(req);
    // [CUSTOMER_INQUIRIES] Sanitizes and validates the reply email subject, falling back to a default NIHAYA subject line.
    const subject = cleanText(body.subject || `Re: Your inquiry to NIHAYA (#${existing.id})`, 180, 'Subject', {
      required: true,
      minLen: 2,
    });
    // [CUSTOMER_INQUIRIES] Sanitizes and validates the required reply body text between 2 and 4000 characters.
    const replyMessage = cleanText(body.message, 4000, 'Reply message', { required: true, minLen: 2 });
    // [CUSTOMER_INQUIRIES] Determines whether the inquiry should be marked Resolved after sending, defaulting to true.
    const markResolved = body.markResolved !== false;

    // [CUSTOMER_INQUIRIES] Selects the best Reply-To address from environment settings or the admin's non-local email.
    const replyTo =
      (process.env.ADMIN_NOTIFY_EMAIL || '').trim() ||
      (process.env.SMTP_USER || '').trim() ||
      (auth.admin.email && !auth.admin.email.endsWith('.local') ? auth.admin.email : '');

    // [CUSTOMER_INQUIRIES] Declares a variable to capture the delivery status returned by the mailer.
    let mailResult;
    // [CUSTOMER_INQUIRIES] Attempts to send the inquiry reply email and handles any mail server failures cleanly.
    try {
      // [CUSTOMER_INQUIRIES] Dispatches the formatted reply email to the customer using the configured mail service.
      mailResult = await sendInquiryReplyEmail({
        inquiry: serializeInquiry(existing),
        subject,
        replyMessage,
        adminName: auth.admin.fullName || 'NIHAYA Admin',
        replyTo,
      });
    } catch (mailErr) {
      // [CUSTOMER_INQUIRIES] Extracts a readable error message from the caught mail server failure.
      const detail = mailErr?.message || String(mailErr);
      // [CUSTOMER_INQUIRIES] Logs the inquiry ID and delivery error details on the server for troubleshooting.
      console.error(`[NIHAYA Mail] Inquiry #${id} reply failed:`, detail);
      // [CUSTOMER_INQUIRIES] Returns a 502 Bad Gateway response telling the admin that the mail server failed to send the reply.
      sendJson(req, res, 502, { message: `Failed to send email reply via mail server: ${detail}` });
      // [CUSTOMER_INQUIRIES] Stops handling the request after reporting the mail delivery failure.
      return true;
    }

    // [CUSTOMER_INQUIRIES] Chooses the updated inquiry status, marking it Resolved or promoting Unread inquiries to Read.
    const nextStatus = markResolved ? 'Resolved' : existing.status === 'Unread' ? 'Read' : existing.status;
    // [CUSTOMER_INQUIRIES] Saves the updated inquiry status and timestamp to the database.
    db.prepare('UPDATE inquiries SET status = ?, updated_at = ? WHERE id = ?').run(
      nextStatus,
      new Date().toISOString(),
      id
    );

    // [CUSTOMER_INQUIRIES] Returns the delivery metadata and refreshed inquiry record to the admin panel.
    sendJson(req, res, 200, {
      sent: true,
      delivered: Boolean(mailResult?.delivered),
      mode: mailResult?.mode || 'unknown',
      to: existing.email,
      inquiry: serializeInquiry(db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id)),
    });
    // [CUSTOMER_INQUIRIES] Signals to the main router that the inquiry reply request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-INQUIRIES] PATCH /api/inquiries/:id/status & DELETE /:id
  // --------------------------------------------------------------------------
  // [CUSTOMER_INQUIRIES] Matches the request path against the inquiry status update URL pattern and extracts the inquiry ID.
  const statusMatch = pathname.match(/^\/api\/inquiries\/([^/]+)\/status$/);
  // [CUSTOMER_INQUIRIES] Updates a customer inquiry's status between Unread, Read, and Resolved.
  if (method === 'PATCH' && statusMatch) {
    // [CUSTOMER_INQUIRIES] Verifies that an authenticated admin with a valid CSRF token is changing the inquiry status.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [CUSTOMER_INQUIRIES] Exits early if admin authentication or CSRF validation failed.
    if (!auth) return true;

    // [CUSTOMER_INQUIRIES] Decodes and truncates the inquiry ID from the URL path.
    const id = decodeURIComponent(statusMatch[1]).slice(0, 64);
    // [CUSTOMER_INQUIRIES] Queries the database to confirm the target inquiry exists.
    const existing = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id);
    // [CUSTOMER_INQUIRIES] Throws a 404 error when no inquiry matches the requested ID.
    if (!existing) throw new HttpError(404, 'Inquiry not found.');

    // [CUSTOMER_INQUIRIES] Reads the JSON request body containing the desired inquiry status.
    const body = await readJsonBody(req);
    // [CUSTOMER_INQUIRIES] Extracts and trims the submitted inquiry status string.
    const status = String(body.status || '').trim();
    // [CUSTOMER_INQUIRIES] Rejects invalid status values with a 400 error if they are not in the allowed list.
    if (!ALLOWED_INQUIRY_STATUSES.has(status)) throw new HttpError(400, 'Invalid inquiry status.');

    // [CUSTOMER_INQUIRIES] Updates the inquiry's status and modification timestamp in the database.
    db.prepare('UPDATE inquiries SET status = ?, updated_at = ? WHERE id = ?').run(
      status,
      new Date().toISOString(),
      id
    );
    // [CUSTOMER_INQUIRIES] Reloads and returns the updated inquiry record as a 200 JSON response.
    sendJson(req, res, 200, serializeInquiry(db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id)));
    // [CUSTOMER_INQUIRIES] Signals to the main router that the inquiry status update has been handled.
    return true;
  }

  // [CUSTOMER_INQUIRIES] Matches the request path against the inquiry deletion URL pattern and extracts the inquiry ID.
  const delMatch = pathname.match(/^\/api\/inquiries\/([^/]+)$/);
  // [CUSTOMER_INQUIRIES] Permanently deletes a selected customer inquiry from the admin inbox.
  if (method === 'DELETE' && delMatch) {
    // [CUSTOMER_INQUIRIES] Verifies that an authenticated admin with a valid CSRF token is deleting the inquiry.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [CUSTOMER_INQUIRIES] Exits early if admin authentication or CSRF validation failed.
    if (!auth) return true;

    // [CUSTOMER_INQUIRIES] Decodes and truncates the inquiry ID from the URL path.
    const id = decodeURIComponent(delMatch[1]).slice(0, 64);
    // [CUSTOMER_INQUIRIES] Looks up the inquiry in the database to confirm it exists before deleting.
    const existing = db.prepare('SELECT * FROM inquiries WHERE id = ?').get(id);
    // [CUSTOMER_INQUIRIES] Throws a 404 error if the requested inquiry is not found.
    if (!existing) throw new HttpError(404, 'Inquiry not found.');

    // [CUSTOMER_INQUIRIES] Removes the inquiry row from the inquiries table in SQLite.
    db.prepare('DELETE FROM inquiries WHERE id = ?').run(id);
    // [CUSTOMER_INQUIRIES] Sends a 200 confirmation response containing the deleted inquiry ID.
    sendJson(req, res, 200, { deleted: true, id });
    // [CUSTOMER_INQUIRIES] Signals to the main router that the inquiry deletion request has been handled.
    return true;
  }

  // [SERVER_ROUTING] Returns false when no dashboard, customer, or inquiry route matched so the server tries the next handler.
  return false;
}

module.exports = { handleCustomerAndDashboardRoutes };
