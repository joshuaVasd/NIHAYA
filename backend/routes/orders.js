// ============================================================================
// FILE: backend/routes/orders.js
// WHAT IT DOES:
//   Handles all Admin Order Management endpoints:
//   - GET   /api/orders                   -> Paginated orders list + search/filters/KPIs
//   - GET   /api/orders/export            -> Download filtered orders as CSV
//   - PATCH /api/orders/:id/tracking      -> Save LBC tracking number (delivery orders)
//   - PATCH /api/orders/:id/status        -> Update order status + restore/deduct stock on cancel
//   - PATCH /api/orders/:id/payment-status-> Verify payment as Paid (or set Payment Pending)
//   - GET   /api/orders/:id/proof         -> View private receipt file (admin-only!)
//   - GET   /api/orders/:id               -> Single order details for the Order Modal
//
// SEARCH TAGS:
//   [SEARCH: ADMIN-ORDERS]   [SEARCH: ORDER-STATUS]   [SEARCH: ORDER-PAYMENT]
//   [SEARCH: ORDER-TRACKING] [SEARCH: ORDER-PROOF]    [SEARCH: ORDERS-CSV]
// ============================================================================

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  db,
  UPLOADS_DIR,
  PRIVATE_UPLOADS_DIR,
  HttpError,
  safeJsonParse,
  runInTransaction,
  serializeOrder,
} = require('../db');
const {
  ALLOWED_DELIVERY_STATUSES,
  ALLOWED_PICKUP_STATUSES,
  ALLOWED_ORDER_STATUSES,
  ALLOWED_PAYMENT_STATUSES,
  getLocalDateKey,
  buildOrderTrackingUrl,
  requireAdmin,
  sendJson,
  readJsonBody,
  sendCsv,
  serveStaticFile,
  cleanText,
  parsePagination,
  runPaginatedQuery,
} = require('../helpers');
const { sendPaymentVerifiedEmail, sendOrderStatusUpdateEmail } = require('../mailer');

// [ADMIN_ORDERS] Builds the SQL filter clause and query parameters shared by the admin orders list and CSV export.
function buildOrderFilterSql(searchParams) {
  // [ADMIN_ORDERS] Reads and normalizes the optional search keyword from the query string up to 120 characters.
  const q = (searchParams.get('q') || searchParams.get('search') || '').trim().toLowerCase().slice(0, 120);
  // [ADMIN_ORDERS] Reads and trims the optional order status filter from the query string.
  const status = (searchParams.get('status') || '').trim();
  // [ADMIN_ORDERS] Reads and trims the optional payment status filter from the query string.
  const paymentStatus = (searchParams.get('paymentStatus') || '').trim();

  // [ADMIN_ORDERS] Initializes the list of SQL WHERE conditions to apply.
  const where = [];
  // [ADMIN_ORDERS] Initializes the bound SQL parameter values matching each condition.
  const params = [];

  // [ADMIN_ORDERS] Adds a case-insensitive search filter across order ID, customer name, email, and items when a keyword is provided.
  if (q) {
    // [ADMIN_ORDERS] Wraps the search keyword in SQL wildcard characters for partial matching.
    const like = `%${q}%`;
    // [ADMIN_ORDERS] Appends the multi-column LIKE condition to the WHERE clause list.
    where.push('(LOWER(id) LIKE ? OR LOWER(customer_name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(items_json) LIKE ?)');
    // [ADMIN_ORDERS] Binds the wildcard search pattern to all four searchable columns.
    params.push(like, like, like, like);
  }
  // [ADMIN_ORDERS] Adds an exact order status filter when the admin selects a valid status other than All.
  if (status && status !== 'All' && ALLOWED_ORDER_STATUSES.has(status)) {
    // [ADMIN_ORDERS] Appends the order status equality check to the WHERE conditions.
    where.push('status = ?');
    // [ADMIN_ORDERS] Binds the chosen order status value to the query parameters.
    params.push(status);
  }
  // [ADMIN_ORDERS] Adds a payment status filter when the admin selects a valid payment status other than All.
  if (paymentStatus && paymentStatus !== 'All' && ALLOWED_PAYMENT_STATUSES.has(paymentStatus)) {
    // [ADMIN_ORDERS] Appends the payment status equality check to the WHERE conditions.
    where.push('payment_status = ?');
    // [ADMIN_ORDERS] Binds the chosen payment status value to the query parameters.
    params.push(paymentStatus);
    // [ADMIN_ORDERS] Excludes cancelled orders when filtering for pending payments unless Cancelled is explicitly selected.
    if (paymentStatus === 'Payment Pending' && status !== 'Cancelled') {
      // [ADMIN_ORDERS] Appends the condition that filters out cancelled orders from pending payment results.
      where.push("status != 'Cancelled'");
    }
  }

  // [ADMIN_ORDERS] Returns the assembled SQL WHERE clause string along with its bound parameter array.
  return {
    whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
    params,
  };
}

// [ADMIN_ORDERS] Restores or re-deducts product inventory and updates the customer summary whenever an admin cancels or reactivates an order.
function syncStockAndCustomerForCancelToggle(existingOrder, cancelling, now) {
  // [ADMIN_ORDERS] Safely parses the stored order items JSON into an array of line items.
  const parsedItems = safeJsonParse(existingOrder.items_json || '[]', []);
  // [ADMIN_ORDERS] Creates a map to accumulate the total quantity purchased for each product ID.
  const qtyByProdId = new Map();

  // [ADMIN_ORDERS] Loops through every item in the order to aggregate quantities per product.
  for (const item of parsedItems) {
    // [ADMIN_ORDERS] Extracts and trims the product identifier from the current order line item.
    const prodId = String(item?.productId || item?.id || '').trim();
    // [ADMIN_ORDERS] Converts the item quantity into a safe non-negative whole number.
    const qty = Math.max(0, Math.floor(Number(item?.qty ?? item?.quantity) || 0));
    // [ADMIN_ORDERS] Checks that the item has both a valid product ID and a positive quantity.
    if (prodId && qty > 0) {
      // [ADMIN_ORDERS] Adds the item quantity to the running total for that product in the map.
      qtyByProdId.set(prodId, (qtyByProdId.get(prodId) || 0) + qty);
    }
  }

  // [ADMIN_ORDERS] Extracts the order total as a safe non-negative number for updating customer spend.
  const orderTotal = Math.max(0, Number(existingOrder.total) || 0);

  // [ADMIN_ORDERS] Handles the cancellation path by returning stock to inventory and reducing customer order totals.
  if (cancelling) {
    // [ADMIN_ORDERS] Iterates over each ordered product to return its cancelled quantity back to stock.
    for (const [prodId, qty] of qtyByProdId.entries()) {
      // [ADMIN_ORDERS] Increases product stock, decreases sales count, and republishes out-of-stock products when stock becomes positive again.
      db.prepare(
        `UPDATE products
         SET stock = stock + ?,
             sales = MAX(0, sales - ?),
             visibility_status = CASE
               WHEN visibility_status = 'Out of Stock' AND show_on_website = 1 AND stock + ? > 0
                 THEN 'Published'
               ELSE visibility_status
             END,
             updated_at = ?
         WHERE id = ?`
      ).run(qty, qty, qty, now, prodId);
    }

    // [ADMIN_ORDERS] Checks whether the cancelled order is linked to a customer email so customer stats can be adjusted.
    if (existingOrder.email) {
      // [ADMIN_ORDERS] Decrements the customer's order count and total spent, marking the customer inactive if no orders remain.
      db.prepare(
        `UPDATE customers
         SET orders_count = MAX(0, orders_count - 1),
             total_spent = MAX(0, total_spent - ?),
             status = CASE WHEN orders_count - 1 <= 0 THEN 'Inactive' ELSE status END,
             updated_at = ?
         WHERE LOWER(email) = LOWER(?)`
      ).run(orderTotal, now, existingOrder.email);
    }
    // [ADMIN_ORDERS] Stops execution here after completing stock restoration and customer metric rollback for cancellation.
    return;
  }

  // [ADMIN_ORDERS] Iterates over each ordered product to verify availability and re-deduct stock when reactivating a cancelled order.
  for (const [prodId, qty] of qtyByProdId.entries()) {
    // [ADMIN_ORDERS] Looks up the current product name and available stock in the database.
    const prodRow = db.prepare('SELECT id, name, stock FROM products WHERE id = ?').get(prodId);
    // [ADMIN_ORDERS] Skips products that no longer exist in the catalog.
    if (!prodRow) continue;
    // [ADMIN_ORDERS] Atomically deducts stock, increments sales, and marks the product out of stock if the remaining count reaches zero.
    const decRes = db
      .prepare(
        `UPDATE products
         SET stock = stock - ?,
             sales = sales + ?,
             visibility_status = CASE WHEN stock - ? <= 0 THEN 'Out of Stock' ELSE visibility_status END,
             updated_at = ?
         WHERE id = ? AND stock >= ?`
      )
      .run(qty, qty, qty, now, prodId, qty);

    // [ADMIN_ORDERS] Checks whether the conditional stock deduction failed because available inventory was too low.
    if (!decRes || decRes.changes !== 1) {
      // [ADMIN_ORDERS] Throws a 409 conflict error telling the admin that there is not enough stock to reactivate the order.
      throw new HttpError(
        409,
        `Insufficient stock for "${prodRow.name}" to reactivate this cancelled order (only ${prodRow.stock} available).`
      );
    }
  }

  // [ADMIN_ORDERS] Checks whether the reactivated order has a customer email so customer totals can be restored.
  if (existingOrder.email) {
    // [ADMIN_ORDERS] Re-increments the customer's order count and total spent and updates their status to Active or New.
    db.prepare(
      `UPDATE customers
       SET orders_count = orders_count + 1,
           total_spent = total_spent + ?,
           status = CASE WHEN orders_count + 1 > 1 THEN 'Active' ELSE 'New' END,
           updated_at = ?
       WHERE LOWER(email) = LOWER(?)`
    ).run(orderTotal, now, existingOrder.email);
  }
}

// [SERVER_ROUTING] Routes all incoming admin order management API requests to their matching handlers.
async function handleOrderRoutes(req, res, method, pathname, parsedUrl) {
  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-ORDERS] GET /api/orders
  // --------------------------------------------------------------------------
  // [ADMIN_ORDERS] Returns a paginated, searchable, sortable list of orders along with status summary counts for the admin dashboard.
  if (method === 'GET' && pathname === '/api/orders') {
    // [ADMIN_ORDERS] Verifies that the request comes from an authenticated admin session.
    const auth = requireAdmin(req, res);
    // [ADMIN_ORDERS] Stops handling the request when admin authentication fails because the error response was already sent.
    if (!auth) return true;

    // [ADMIN_ORDERS] Reads the URL query parameters for pagination, filtering, and sorting.
    const sp = parsedUrl.searchParams;
    // [ADMIN_ORDERS] Parses the requested page number and page size with a default limit of ten orders.
    const paged = parsePagination(sp, { defaultLimit: 10 });
    // [ADMIN_ORDERS] Builds the SQL filter clause and parameter list from the search and status query parameters.
    const { whereSql, params } = buildOrderFilterSql(sp);
    // [ADMIN_ORDERS] Reads and normalizes the requested sort field, defaulting to the order date.
    const sortParam = (sp.get('sort') || 'date').trim().toLowerCase();
    // [ADMIN_ORDERS] Determines the SQL sort direction as ascending or descending based on the query parameter.
    const dir = String(sp.get('dir') || 'desc').trim().toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    // [ADMIN_ORDERS] Maps allowed frontend sort keys to safe SQLite column expressions to prevent SQL injection.
    const sortColumns = {
      id: 'LOWER(id)',
      customer: 'LOWER(customer_name)',
      total: 'total',
      status: 'status',
      payment: 'payment_status',
      date: 'datetime(created_at)',
    };

    // [ADMIN_ORDERS] Executes the paginated orders query and serializes each matching database row for the frontend.
    const { items, pagination } = runPaginatedQuery({
      table: 'orders',
      whereSql,
      params,
      orderCol: sortColumns[sortParam] || 'datetime(created_at)',
      dir,
      paged,
      serialize: serializeOrder,
    });

    // [ADMIN_ORDERS] Queries aggregate counts across all orders for the admin order summary cards.
    const summaryRow = db
      .prepare(
        `SELECT
           COUNT(*) AS totalOrders,
           SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pendingCount,
           SUM(CASE WHEN status = 'Processing' THEN 1 ELSE 0 END) AS processingCount,
           SUM(CASE WHEN status IN ('Delivered', 'Completed') THEN 1 ELSE 0 END) AS deliveredCount,
           SUM(CASE WHEN payment_status = 'Paid' THEN 1 ELSE 0 END) AS paidCount,
           SUM(CASE WHEN payment_status = 'Payment Pending' AND status != 'Cancelled' THEN 1 ELSE 0 END) AS paymentPendingCount
         FROM orders`
      )
      .get();

    // [ADMIN_ORDERS] Sends the paginated orders, numeric summary counts, and pagination metadata as a 200 JSON response.
    sendJson(req, res, 200, {
      items,
      summary: {
        totalOrders: Number(summaryRow?.totalOrders) || 0,
        pendingCount: Number(summaryRow?.pendingCount) || 0,
        processingCount: Number(summaryRow?.processingCount) || 0,
        deliveredCount: Number(summaryRow?.deliveredCount) || 0,
        paidCount: Number(summaryRow?.paidCount) || 0,
        paymentPendingCount: Number(summaryRow?.paymentPendingCount) || 0,
      },
      pagination,
    });
    // [ADMIN_ORDERS] Signals to the main router that this order listing request has been fully handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ORDERS-CSV] GET /api/orders/export
  // --------------------------------------------------------------------------
  // [ADMIN_ORDERS] Exports all orders matching the active admin filters as a downloadable CSV spreadsheet.
  if (method === 'GET' && pathname === '/api/orders/export') {
    // [ADMIN_ORDERS] Ensures only an authenticated admin can export customer order records.
    const auth = requireAdmin(req, res);
    // [ADMIN_ORDERS] Exits early if the admin authentication check rejected the request.
    if (!auth) return true;

    // [ADMIN_ORDERS] Reuses the shared filter builder so the CSV export matches the admin's current search and filters.
    const { whereSql, params } = buildOrderFilterSql(parsedUrl.searchParams);
    // [ADMIN_ORDERS] Fetches all matching orders from newest to oldest and formats them into serialized order objects.
    const rows = db
      .prepare(`SELECT * FROM orders ${whereSql} ORDER BY datetime(created_at) DESC`)
      .all(...params)
      .map(serializeOrder);

    // [ADMIN_ORDERS] Formats the filtered order rows into CSV columns and streams the dated file download to the admin.
    sendCsv(
      req,
      res,
      `nihaya-orders-${getLocalDateKey()}.csv`,
      [
        'Order ID', 'Date', 'Customer', 'Email', 'Mobile', 'Fulfillment', 'Courier',
        'Tracking Number', 'Address / Location', 'Items', 'Subtotal (PHP)',
        'Promo Code', 'Discount (PHP)', 'Shipping (PHP)', 'Total (PHP)',
        'Payment Status', 'Order Status', 'Notes',
      ],
      rows.map((o) => {
        const isPickup = String(o.deliveryMethod || '').toLowerCase().includes('pickup');
        return [
          o.id, o.date, o.customerName, o.email, o.phone, o.deliveryMethod,
          isPickup ? 'Store Pickup' : 'LBC',
          isPickup ? '' : o.trackingNumber,
          o.address,
          o.items.map((i) => `${i.name}${i.color ? ` (${i.color})` : ''} x ${i.qty}`).join('; '),
          o.subtotal, o.promoCode, o.discount, o.shipping, o.total,
          o.paymentStatus, o.status, o.notes,
        ];
      })
    );
    // [ADMIN_ORDERS] Signals to the main router that the order CSV export request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ORDER-TRACKING] PATCH /api/orders/:id/tracking
  // --------------------------------------------------------------------------
  // [ORDER_TRACKING] Matches the request path against the order tracking update URL pattern and extracts the order ID.
  const trackingMatch = pathname.match(/^\/api\/orders\/([^/]+)\/tracking$/);
  // [ORDER_TRACKING] Saves or updates the LBC courier tracking number for an existing delivery order.
  if (method === 'PATCH' && trackingMatch) {
    // [ORDER_TRACKING] Verifies that the request is from an authenticated admin with a valid CSRF token.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [ORDER_TRACKING] Stops processing if the admin or CSRF check already sent an unauthorized response.
    if (!auth) return true;

    // [ORDER_TRACKING] Decodes and truncates the order ID captured from the URL path.
    const id = decodeURIComponent(trackingMatch[1]).slice(0, 64);
    // [ORDER_TRACKING] Loads the target order record from the database to confirm it exists.
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    // [ORDER_TRACKING] Returns a 404 error if no order matches the requested ID.
    if (!existing) throw new HttpError(404, 'Order not found.');

    // [ORDER_TRACKING] Checks whether the order uses store pickup because pickup orders do not have courier tracking numbers.
    if (String(existing.delivery_method || '').toLowerCase().includes('pickup')) {
      // [ORDER_TRACKING] Rejects the request with a 400 error explaining that store pickup orders do not need LBC tracking.
      throw new HttpError(400, 'Store pickup orders do not require an LBC tracking number.');
    }

    // [ORDER_TRACKING] Parses the incoming JSON request body containing the tracking number.
    const body = await readJsonBody(req);
    // [ORDER_TRACKING] Sanitizes and validates the submitted LBC tracking number up to 80 characters.
    const trackingNumber = cleanText(body.trackingNumber, 80, 'LBC tracking number');

    // [ORDER_TRACKING] Updates the order's courier to LBC, stores the tracking number, and records the update timestamp.
    db.prepare("UPDATE orders SET courier = 'LBC', tracking_number = ?, updated_at = ? WHERE id = ?").run(
      trackingNumber,
      new Date().toISOString(),
      id
    );
    // [ORDER_TRACKING] Reloads and returns the updated order record as a 200 JSON response.
    sendJson(req, res, 200, serializeOrder(db.prepare('SELECT * FROM orders WHERE id = ?').get(id)));
    // [ORDER_TRACKING] Signals to the main router that the tracking number update request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ORDER-STATUS] PATCH /api/orders/:id/status
  // --------------------------------------------------------------------------
  // [ADMIN_ORDERS] Matches the request path against the order status update URL pattern and extracts the order ID.
  const statusMatch = pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
  // [ADMIN_ORDERS] Updates an order's fulfillment status, adjusts inventory on cancellation changes, and emails the customer.
  if (method === 'PATCH' && statusMatch) {
    // [ADMIN_ORDERS] Verifies that an authenticated admin with a valid CSRF token is changing the order status.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [ADMIN_ORDERS] Stops processing if the admin authentication or CSRF check failed.
    if (!auth) return true;

    // [ADMIN_ORDERS] Decodes and limits the order ID extracted from the request path.
    const id = decodeURIComponent(statusMatch[1]).slice(0, 64);
    // [ADMIN_ORDERS] Fetches the existing order record from SQLite before making any status changes.
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    // [ADMIN_ORDERS] Throws a 404 error if the specified order does not exist.
    if (!existing) throw new HttpError(404, 'Order not found.');

    // [ADMIN_ORDERS] Reads the JSON request body containing the new status and optional tracking number.
    const body = await readJsonBody(req);
    // [ADMIN_ORDERS] Extracts and trims the requested order status string from the body.
    const status = String(body.status || '').trim();
    // [ADMIN_ORDERS] Checks whether the order is a store pickup order rather than a courier delivery.
    const isPickup = String(existing.delivery_method || '').toLowerCase().includes('pickup');
    // [ADMIN_ORDERS] Selects the valid status workflow list based on whether the order is pickup or delivery.
    const allowedStatuses = isPickup ? ALLOWED_PICKUP_STATUSES : ALLOWED_DELIVERY_STATUSES;

    // [ADMIN_ORDERS] Validates that the requested status is recognized and permitted for this order's fulfillment method.
    if (!ALLOWED_ORDER_STATUSES.has(status) || (status !== existing.status && !allowedStatuses.has(status))) {
      // [ADMIN_ORDERS] Throws a 400 error listing the statuses allowed for pickup or delivery orders.
      throw new HttpError(
        400,
        isPickup
          ? 'Store pickup orders only allow Pending, Processing, Ready to Pickup, Completed, or Cancelled.'
          : 'Delivery orders only allow Pending, Processing, Shipped, Delivered, or Cancelled.'
      );
    }

    // [ADMIN_ORDERS] Clears the courier for store pickup orders or sets it to LBC for delivery orders.
    const nextCourier = isPickup ? '' : 'LBC';
    // [ADMIN_ORDERS] Clears tracking for pickup orders, sanitizes a newly provided tracking number, or keeps the existing one.
    const nextTracking = isPickup
      ? ''
      : body.trackingNumber !== undefined
        ? cleanText(body.trackingNumber, 80, 'LBC tracking number')
        : existing.tracking_number || '';

    // [ADMIN_ORDERS] Records whether the order was already cancelled prior to this update.
    const wasCancelled = existing.status === 'Cancelled';
    // [ADMIN_ORDERS] Records whether the new status transitions the order into Cancelled.
    const willBeCancelled = status === 'Cancelled';
    // [ADMIN_ORDERS] Captures the current ISO timestamp to keep order, stock, and customer updates consistent.
    const now = new Date().toISOString();

    // [ADMIN_ORDERS] Runs stock synchronization and the order status update together inside one atomic database transaction.
    const updatedRow = runInTransaction(() => {
      // [ADMIN_ORDERS] Checks whether the order is entering or leaving the Cancelled state so stock and customer metrics stay accurate.
      if (wasCancelled !== willBeCancelled) {
        // [ADMIN_ORDERS] Restores or re-deducts product inventory and updates the customer's spend totals.
        syncStockAndCustomerForCancelToggle(existing, willBeCancelled, now);
      }
      // [ADMIN_ORDERS] Saves the new order status, courier, tracking number, and timestamp to the orders table.
      db.prepare('UPDATE orders SET status = ?, courier = ?, tracking_number = ?, updated_at = ? WHERE id = ?').run(
        status,
        nextCourier,
        nextTracking,
        now,
        id
      );
      // [ADMIN_ORDERS] Queries and returns the freshly updated order row from the database.
      return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    });

    // [ADMIN_ORDERS] Formats the updated database row into the API order response structure.
    const updatedOrder = serializeOrder(updatedRow);
    // [ADMIN_ORDERS] Checks whether the status actually changed to a non-pending state so the customer should be notified.
    if (status !== existing.status && status !== 'Pending') {
      // [ADMIN_ORDERS] Sends a status update email with the tracking link asynchronously and logs any mail error without failing the request.
      sendOrderStatusUpdateEmail({
        order: updatedOrder,
        trackingUrl: buildOrderTrackingUrl(req, updatedRow),
      }).catch((err) => console.error('[NIHAYA Mail] Order status email failed:', err?.message || err));
    }

    // [ADMIN_ORDERS] Returns the updated order object to the admin panel with a 200 status.
    sendJson(req, res, 200, updatedOrder);
    // [ADMIN_ORDERS] Signals to the main router that the order status update request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ORDER-PAYMENT] PATCH /api/orders/:id/payment-status
  // --------------------------------------------------------------------------
  // [ADMIN_ORDERS] Matches the request path against the payment status update URL pattern and extracts the order ID.
  const payMatch = pathname.match(/^\/api\/orders\/([^/]+)\/payment-status$/);
  // [ADMIN_ORDERS] Updates an order's payment verification status and emails the customer when payment is marked as Paid.
  if (method === 'PATCH' && payMatch) {
    // [ADMIN_ORDERS] Verifies that an authenticated admin with a valid CSRF token is updating payment status.
    const auth = requireAdmin(req, res, { requireCsrf: true });
    // [ADMIN_ORDERS] Stops execution if the admin or CSRF validation already returned an error.
    if (!auth) return true;

    // [ADMIN_ORDERS] Decodes and truncates the order ID captured from the URL path.
    const id = decodeURIComponent(payMatch[1]).slice(0, 64);
    // [ADMIN_ORDERS] Looks up the existing order in the database before updating its payment status.
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    // [ADMIN_ORDERS] Throws a 404 error if no order exists for the given ID.
    if (!existing) throw new HttpError(404, 'Order not found.');

    // [ADMIN_ORDERS] Parses the JSON request body containing the new payment status.
    const body = await readJsonBody(req);
    // [ADMIN_ORDERS] Extracts and trims the requested payment status string.
    const paymentStatus = String(body.paymentStatus || '').trim();
    // [ADMIN_ORDERS] Validates that the submitted payment status is one of the allowed values.
    if (!ALLOWED_PAYMENT_STATUSES.has(paymentStatus)) {
      // [ADMIN_ORDERS] Rejects unrecognized payment statuses with a 400 error.
      throw new HttpError(400, 'Invalid payment status.');
    }

    // [ADMIN_ORDERS] Captures the current ISO timestamp for the update and verification fields.
    const now = new Date().toISOString();
    // [ADMIN_ORDERS] Records the verification timestamp when marking the order Paid, or clears it otherwise.
    const verifiedAt = paymentStatus === 'Paid' ? now : null;
    // [ADMIN_ORDERS] Persists the new payment status, verification timestamp, and last-updated timestamp in the database.
    db.prepare('UPDATE orders SET payment_status = ?, payment_verified_at = ?, updated_at = ? WHERE id = ?').run(
      paymentStatus,
      verifiedAt,
      now,
      id
    );

    // [ADMIN_ORDERS] Reloads the updated order row from the database.
    const updatedRow = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    // [ADMIN_ORDERS] Converts the updated order row into the serialized API response format.
    const updatedOrder = serializeOrder(updatedRow);
    // [ADMIN_ORDERS] Checks whether the order just transitioned to Paid so a payment confirmation email is sent once.
    if (paymentStatus === 'Paid' && existing.payment_status !== 'Paid') {
      // [ADMIN_ORDERS] Sends the payment verified email with the tracking URL asynchronously and logs any delivery failure.
      sendPaymentVerifiedEmail({
        order: updatedOrder,
        trackingUrl: buildOrderTrackingUrl(req, updatedRow),
      }).catch((err) => console.error('[NIHAYA Mail] Payment verified email failed:', err?.message || err));
    }

    // [ADMIN_ORDERS] Sends the updated order details back to the admin client as JSON.
    sendJson(req, res, 200, updatedOrder);
    // [ADMIN_ORDERS] Signals to the main router that the payment status update has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ORDER-PROOF] GET /api/orders/:id/proof (Private Admin-Only Receipt)
  // --------------------------------------------------------------------------
  // [ADMIN_ORDERS] Matches the request path against the private payment receipt URL pattern and extracts the order ID.
  const proofMatch = pathname.match(/^\/api\/orders\/([^/]+)\/proof$/);
  // [ADMIN_ORDERS] Securely serves a customer's uploaded proof-of-payment receipt exclusively to authenticated admins.
  if (method === 'GET' && proofMatch) {
    // [ADMIN_ORDERS] Verifies that the requester has a valid admin session before exposing private receipts.
    const auth = requireAdmin(req, res);
    // [ADMIN_ORDERS] Stops handling the request if admin authentication failed.
    if (!auth) return true;

    // [ADMIN_ORDERS] Decodes and truncates the order ID captured from the URL path.
    const id = decodeURIComponent(proofMatch[1]).slice(0, 64);
    // [ADMIN_ORDERS] Queries only the stored proof-of-payment filename for the requested order.
    const existing = db.prepare('SELECT proof_of_payment FROM orders WHERE id = ?').get(id);
    // [ADMIN_ORDERS] Checks whether the order exists and actually has an attached proof-of-payment file.
    if (!existing || !existing.proof_of_payment) {
      // [ADMIN_ORDERS] Returns a 404 JSON response when no payment proof is recorded for the order.
      sendJson(req, res, 404, { message: 'Proof of payment not found.' });
      // [ADMIN_ORDERS] Marks the request as handled after sending the not-found response.
      return true;
    }

    // [ADMIN_ORDERS] Extracts only the base filename to strip any directory traversal path segments.
    const fileName = path.basename(String(existing.proof_of_payment).trim());
    // [ADMIN_ORDERS] Validates that the receipt filename matches the strict safe character and file extension allowlist.
    if (!/^[a-z0-9_-]+\.(png|jpg|webp|gif|pdf)$/i.test(fileName)) {
      // [ADMIN_ORDERS] Rejects invalid or unsafe filenames with a 404 JSON response.
      sendJson(req, res, 404, { message: 'Proof of payment not found.' });
      // [ADMIN_ORDERS] Marks the request as handled after rejecting the unsafe filename.
      return true;
    }

    // [ADMIN_ORDERS] Builds the full file path inside the private uploads folder where payment proofs are stored.
    const privatePath = path.join(PRIVATE_UPLOADS_DIR, fileName);
    // [ADMIN_ORDERS] Checks whether the receipt file exists as a regular file inside the private uploads directory.
    if (fs.existsSync(privatePath) && fs.statSync(privatePath).isFile()) {
      // [ADMIN_ORDERS] Streams the private receipt file to the admin with private upload headers.
      serveStaticFile(req, res, PRIVATE_UPLOADS_DIR, fileName, { isUpload: true, isPrivate: true });
      // [ADMIN_ORDERS] Marks the request as handled after serving the private receipt.
      return true;
    }

    // [ADMIN_ORDERS] Builds the fallback file path in the legacy uploads directory for older orders.
    const legacyPath = path.join(UPLOADS_DIR, fileName);
    // [ADMIN_ORDERS] Checks whether the receipt exists in the legacy uploads directory.
    if (fs.existsSync(legacyPath) && fs.statSync(legacyPath).isFile()) {
      // [ADMIN_ORDERS] Streams the legacy receipt file to the admin with private upload headers.
      serveStaticFile(req, res, UPLOADS_DIR, fileName, { isUpload: true, isPrivate: true });
      // [ADMIN_ORDERS] Marks the request as handled after serving the legacy receipt.
      return true;
    }

    // [ADMIN_ORDERS] Sends a 404 response if the receipt filename was recorded in the database but the file is missing on disk.
    sendJson(req, res, 404, { message: 'Proof of payment file is missing.' });
    // [ADMIN_ORDERS] Signals to the main router that the proof-of-payment request has been handled.
    return true;
  }

  // --------------------------------------------------------------------------
  // [SEARCH: ADMIN-ORDERS] GET /api/orders/:id
  // --------------------------------------------------------------------------
  // [ADMIN_ORDERS] Matches the request path against the single-order lookup URL pattern and extracts the order ID.
  const idMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
  // [ADMIN_ORDERS] Retrieves the full details of a single order for the admin order inspection modal.
  if (method === 'GET' && idMatch) {
    // [ADMIN_ORDERS] Ensures only an authenticated admin can inspect individual order details.
    const auth = requireAdmin(req, res);
    // [ADMIN_ORDERS] Exits early if admin authentication failed.
    if (!auth) return true;

    // [ADMIN_ORDERS] Decodes and limits the order ID from the URL path.
    const id = decodeURIComponent(idMatch[1]).slice(0, 64);
    // [ADMIN_ORDERS] Queries the database for the order matching the requested ID.
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    // [ADMIN_ORDERS] Throws a 404 error if no order exists with that ID.
    if (!existing) throw new HttpError(404, 'Order not found.');
    // [ADMIN_ORDERS] Serializes the order record and returns it as a 200 JSON response.
    sendJson(req, res, 200, serializeOrder(existing));
    // [ADMIN_ORDERS] Signals to the main router that the single-order lookup has been handled.
    return true;
  }

  // [SERVER_ROUTING] Returns false when no order route matched so the server can try the next route module.
  return false;
}

module.exports = { handleOrderRoutes };
