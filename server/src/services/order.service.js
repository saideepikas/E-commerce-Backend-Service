import { randomUUID } from 'node:crypto';
import { withTransaction } from '../utils/transaction.js';
import { AppError } from '../utils/app-error.js';

const sorts = {
  newest: 'o.created_at DESC,o.id DESC',
  oldest: 'o.created_at ASC,o.id ASC',
  amount_desc: 'o.total_paise DESC,o.created_at DESC',
  amount_asc: 'o.total_paise ASC,o.created_at DESC',
};
const finalOrderStates = ['cancelled', 'refund_initiated', 'refund_processed'];

export class OrderService {
  constructor({ pool }) {
    this.pool = pool;
  }

  async list({ userId, admin = false, query }) {
    const values = [];
    const where = [];
    const add = (value) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (!admin) where.push(`o.user_id=${add(userId)}`);
    if (query.status) where.push(`o.status=${add(query.status)}`);
    if (query.paymentStatus) where.push(`o.payment_status=${add(query.paymentStatus)}`);
    if (query.customerId && admin) where.push(`o.user_id=${add(query.customerId)}`);
    if (query.customerEmail && admin) where.push(`u.email ILIKE ${add(query.customerEmail)}`);
    if (query.from) where.push(`o.created_at >= ${add(query.from)}::date`);
    if (query.to) where.push(`o.created_at < (${add(query.to)}::date + interval '1 day')`);
    if (query.q && admin) {
      const term = add(`%${query.q}%`);
      where.push(
        `(o.order_number ILIKE ${term} OR o.recipient_name ILIKE ${term} OR u.email ILIKE ${term})`,
      );
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const count = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM orders o JOIN users u ON u.id=o.user_id ${clause}`,
      values,
    );
    const offset = (query.page - 1) * query.limit;
    const rows = await this.pool.query(
      `SELECT o.id,o.order_number,o.status,o.payment_status,o.subtotal_paise,o.shipping_paise,o.total_paise,o.created_at,o.placed_at,o.dispatched_at,o.delivered_at,o.cancelled_at,o.refund_amount_paise,o.refund_status,o.parcel_order_id,o.tracking_url,o.recipient_name,u.email AS customer_email FROM orders o JOIN users u ON u.id=o.user_id ${clause} ORDER BY ${sorts[query.sort]} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, query.limit, offset],
    );
    return {
      data: rows.rows.map((row) => this.#numbers(row)),
      meta: {
        page: query.page,
        limit: query.limit,
        total: count.rows[0].total,
        pages: Math.ceil(count.rows[0].total / query.limit),
      },
    };
  }

  async get(orderId, { userId, admin = false }) {
    const found = await this.pool.query(
      `SELECT o.*,u.email AS customer_email,u.phone AS customer_phone FROM orders o JOIN users u ON u.id=o.user_id WHERE o.id=$1 ${admin ? '' : 'AND o.user_id=$2'}`,
      admin ? [orderId] : [orderId, userId],
    );
    if (!found.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
    const order = found.rows[0];
    const [items, payments] = await Promise.all([
      this.pool.query(
        'SELECT id,product_id,variant_id,product_name,sku,grade,package_weight_grams,unit_price_paise,quantity,line_total_paise,image_url_snapshot FROM order_items WHERE order_id=$1 ORDER BY created_at,id',
        [orderId],
      ),
      this.pool.query(
        'SELECT id,attempt_number,provider,razorpay_order_id,razorpay_payment_id,amount_paise,currency,method,status,signature_verified,paid_at,created_at,updated_at FROM payments WHERE order_id=$1 ORDER BY attempt_number',
        [orderId],
      ),
    ]);
    return {
      ...this.#numbers(order),
      items: items.rows.map((item) => this.#numbers(item)),
      payments: payments.rows.map((payment) => this.#numbers(payment)),
      deliveryAddress: {
        recipientName: order.recipient_name,
        phone: order.delivery_phone,
        addressLine1: order.address_line1,
        addressLine2: order.address_line2,
        city: order.city,
        stateCode: order.state_code,
        postalCode: order.postal_code,
      },
    };
  }

  async cancel(orderId, { actorId, admin = false, reason }) {
    let released = [];
    const result = await withTransaction(this.pool, async (client) => {
      const found = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!found.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
      const order = found.rows[0];
      if (finalOrderStates.includes(order.status))
        throw new AppError(409, 'ORDER_ALREADY_CANCELLED', 'This order is already cancelled.');
      if (!admin && ['dispatched', 'delivered'].includes(order.status))
        throw new AppError(
          409,
          'ORDER_NOT_CANCELLABLE',
          'Orders cannot be cancelled after dispatch.',
        );
      const unsettled = await client.query(
        "SELECT id FROM payments WHERE order_id=$1 AND status IN ('created','pending','authorized') FOR UPDATE",
        [orderId],
      );
      if (!admin && unsettled.rowCount)
        throw new AppError(
          409,
          'PAYMENT_RECONCILIATION_PENDING',
          'Payment is still pending. Check its status before cancelling.',
        );
      const reservations = await client.query(
        "SELECT id FROM inventory_reservations WHERE order_id=$1 AND status='active' FOR UPDATE",
        [orderId],
      );
      for (const reservation of reservations.rows) {
        const allocations = await client.query(
          'SELECT batch_id,quantity FROM reservation_allocations WHERE reservation_id=$1 FOR UPDATE',
          [reservation.id],
        );
        for (const allocation of allocations.rows) {
          const update = await client.query(
            'UPDATE inventory_batches SET reserved_quantity=reserved_quantity-$2,updated_at=now() WHERE id=$1 AND reserved_quantity >= $2 RETURNING id',
            [allocation.batch_id, allocation.quantity],
          );
          if (!update.rowCount)
            throw new AppError(
              409,
              'INVENTORY_INTEGRITY_ERROR',
              'Reserved stock could not be released safely.',
            );
          await client.query(
            "INSERT INTO inventory_transactions(id,batch_id,transaction_type,quantity_delta,on_hand_delta,reserved_delta,reference_type,reference_id,reason,actor_user_id) VALUES($1,$2,'release',$3,0,$3,'inventory_reservation',$4,$5,$6)",
            [
              randomUUID(),
              allocation.batch_id,
              allocation.quantity,
              reservation.id,
              reason || 'Order cancelled',
              actorId,
            ],
          );
        }
        await client.query(
          "UPDATE inventory_reservations SET status='released',released_at=now() WHERE id=$1",
          [reservation.id],
        );
        released.push(reservation.id);
      }
      await client.query(
        "UPDATE orders SET status='cancelled',cancelled_at=now(),updated_at=now() WHERE id=$1",
        [orderId],
      );
      await client.query(
        "INSERT INTO admin_audit_logs(id,actor_user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,$3,'order',$4,$5,$6)",
        [
          randomUUID(),
          actorId,
          admin ? 'order.admin_cancelled' : 'order.customer_cancelled',
          orderId,
          JSON.stringify({ status: order.status, paymentStatus: order.payment_status }),
          JSON.stringify({
            status: 'cancelled',
            reason: reason || null,
            releasedReservations: released,
          }),
        ],
      );
      return {
        orderId,
        status: 'cancelled',
        paymentStatus: order.payment_status,
        refundMessage: ['paid', 'partially_refunded', 'refund_pending'].includes(
          order.payment_status,
        )
          ? 'Your refund will be initiated shortly.'
          : null,
        manualRefundRequired:
          admin &&
          ['dispatched', 'delivered'].includes(order.status) &&
          order.payment_status === 'paid',
      };
    });
    return result;
  }

  async setStatus(orderId, { status, actorId, note }) {
    return withTransaction(this.pool, async (client) => {
      const r = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!r.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
      const order = r.rows[0];
      const valid =
        (order.status === 'placed' && status === 'packed') ||
        (order.status === 'dispatched' && status === 'delivered');
      if (!valid)
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          `Cannot move order from ${order.status} to ${status}.`,
        );
      if (
        !['paid', 'partially_refunded', 'refund_pending', 'refunded'].includes(order.payment_status)
      )
        throw new AppError(
          422,
          'PAYMENT_NOT_CONFIRMED',
          'Order must have a confirmed payment before fulfilment.',
        );
      const deliveredTimestamp = status === 'delivered' ? 'delivered_at=now(),' : '';
      const updated = await client.query(
        `UPDATE orders SET status=$2,${deliveredTimestamp}updated_at=now() WHERE id=$1 RETURNING *`,
        [orderId, status],
      );
      await this.#audit(client, actorId, 'order.status_changed', orderId, order, { status, note });
      return this.#numbers(updated.rows[0]);
    });
  }

  async dispatch(orderId, { parcelOrderId, trackingUrl, note }, actorId) {
    let parsed;
    try {
      parsed = new URL(trackingUrl);
    } catch {
      throw new AppError(400, 'VALIDATION_ERROR', 'Tracking URL is invalid.');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
      throw new AppError(400, 'VALIDATION_ERROR', 'Tracking URL must use HTTPS.');
    return withTransaction(this.pool, async (client) => {
      const r = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!r.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
      const order = r.rows[0];
      if (order.status !== 'packed')
        throw new AppError(
          409,
          'INVALID_STATE_TRANSITION',
          'Only packed orders may be dispatched.',
        );
      if (
        !['paid', 'partially_refunded', 'refund_pending', 'refunded'].includes(order.payment_status)
      )
        throw new AppError(
          422,
          'PAYMENT_NOT_CONFIRMED',
          'Order must have a confirmed payment before dispatch.',
        );
      const updated = await client.query(
        "UPDATE orders SET status='dispatched',parcel_order_id=$2,tracking_url=$3,dispatched_at=now(),updated_at=now() WHERE id=$1 RETURNING *",
        [orderId, parcelOrderId, parsed.toString()],
      );
      await this.#audit(client, actorId, 'order.dispatched', orderId, order, {
        status: 'dispatched',
        parcelOrderId,
        trackingUrl: parsed.toString(),
        note,
      });
      return this.#numbers(updated.rows[0]);
    });
  }

  async recordRefund(orderId, { status, amountPaise, note }, actorId) {
    return withTransaction(this.pool, async (client) => {
      const r = await client.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!r.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
      const order = r.rows[0];
      const previous = order.status;
      if (status === 'refund_initiated' && order.status !== 'cancelled')
        throw new AppError(
          409,
          'REFUND_STATE_CONFLICT',
          'Refund can be initiated only for a cancelled order.',
        );
      if (status === 'refund_processed' && order.status !== 'refund_initiated')
        throw new AppError(
          409,
          'REFUND_STATE_CONFLICT',
          'Refund must be initiated before it can be processed.',
        );
      if (!['paid', 'refund_pending', 'partially_refunded'].includes(order.payment_status))
        throw new AppError(409, 'ORDER_NOT_PAID', 'Only a paid order can have a refund recorded.');
      if (amountPaise > Number(order.total_paise))
        throw new AppError(
          422,
          'REFUND_AMOUNT_INVALID',
          'Refund cannot exceed the paid order total.',
        );
      const paymentStatus =
        status === 'refund_initiated'
          ? 'refund_pending'
          : amountPaise === Number(order.total_paise)
            ? 'refunded'
            : 'partially_refunded';
      const updated = await client.query(
        'UPDATE orders SET status=$2,refund_status=$3,refund_amount_paise=$4,payment_status=$5,updated_at=now() WHERE id=$1 RETURNING *',
        [
          orderId,
          status,
          status === 'refund_initiated' ? 'initiated' : 'processed',
          amountPaise,
          paymentStatus,
        ],
      );
      await this.#audit(client, actorId, 'order.refund_recorded', orderId, order, {
        status,
        amountPaise,
        note,
      });
      return { ...this.#numbers(updated.rows[0]), previousStatus: previous };
    });
  }

  async #audit(client, actorId, action, orderId, before, after) {
    await client.query(
      "INSERT INTO admin_audit_logs(id,actor_user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,$3,'order',$4,$5,$6)",
      [
        randomUUID(),
        actorId,
        action,
        orderId,
        JSON.stringify({ status: before.status, paymentStatus: before.payment_status }),
        JSON.stringify(after),
      ],
    );
  }

  #numbers(row) {
    const result = { ...row };
    for (const key of [
      'subtotal_paise',
      'shipping_paise',
      'total_paise',
      'refund_amount_paise',
      'unit_price_paise',
      'line_total_paise',
      'amount_paise',
    ]) {
      if (result[key] !== undefined && result[key] !== null) result[key] = Number(result[key]);
    }
    return result;
  }
}
