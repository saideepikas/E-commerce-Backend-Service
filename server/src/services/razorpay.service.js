import crypto from 'node:crypto';
import Razorpay from 'razorpay';
import { randomUUID } from 'node:crypto';
import { AppError } from '../utils/app-error.js';
import { withTransaction } from '../utils/transaction.js';

function equalHex(a, b) {
  if (
    typeof a !== 'string' ||
    typeof b !== 'string' ||
    !/^[a-f\d]{64}$/i.test(a) ||
    !/^[a-f\d]{64}$/i.test(b)
  )
    return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}
export class RazorpayService {
  constructor({ pool, inventoryService, config, client }) {
    this.pool = pool;
    this.inventory = inventoryService;
    this.config = config;
    this.client =
      client ||
      (config.razorpayKeyId && config.razorpayKeySecret
        ? new Razorpay({ key_id: config.razorpayKeyId, key_secret: config.razorpayKeySecret })
        : null);
  }
  publicConfig() {
    if (!this.config.razorpayKeyId)
      throw new AppError(
        503,
        'PAYMENT_NOT_CONFIGURED',
        'Online payment is temporarily unavailable.',
      );
    return {
      provider: 'razorpay',
      keyId: this.config.razorpayKeyId,
      methods: ['upi'],
      currency: 'INR',
    };
  }
  async createOrderPayment(checkout) {
    if (!this.client)
      throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not configured.');
    const order = checkout.order;
    const existing = await this.pool.query(
      "SELECT * FROM payments WHERE order_id=$1 AND status IN ('created','pending','authorized') ORDER BY attempt_number DESC LIMIT 1",
      [order.id],
    );
    if (existing.rowCount && existing.rows[0].razorpay_order_id)
      return this.#publicPayment(existing.rows[0]);
    let payment = existing.rows[0];
    if (!payment) {
      const n = await this.pool.query(
        'SELECT COALESCE(MAX(attempt_number),0)+1 AS n FROM payments WHERE order_id=$1',
        [order.id],
      );
      const r = await this.pool.query(
        "INSERT INTO payments(id,order_id,attempt_number,amount_paise,currency,status,method) VALUES($1,$2,$3,$4,'INR','created','upi') RETURNING *",
        [randomUUID(), order.id, n.rows[0].n, order.total_paise],
      );
      payment = r.rows[0];
    }
    try {
      const remote = await this.client.orders.create({
        amount: Number(order.total_paise),
        currency: 'INR',
        receipt: String(order.order_number).slice(0, 40),
        notes: { platformOrderId: order.id, paymentId: payment.id },
      });
      const saved = await this.pool.query(
        "UPDATE payments SET razorpay_order_id=$2,status='pending',updated_at=now() WHERE id=$1 RETURNING *",
        [payment.id, remote.id],
      );
      return this.#publicPayment(saved.rows[0]);
    } catch (error) {
      await this.pool.query(
        "UPDATE payments SET status='failed',provider_error_description=$2,updated_at=now() WHERE id=$1",
        [payment.id, String(error.message || 'Razorpay order failure').slice(0, 400)],
      );
      await this.pool.query(
        "UPDATE orders SET status='cancelled',payment_status='failed',cancelled_at=now(),updated_at=now() WHERE id=$1",
        [order.id],
      );
      await this.inventory.releaseReservation(checkout.reservation.reservationId);
      throw new AppError(
        502,
        'RAZORPAY_ORDER_CREATE_FAILED',
        'Payment could not be started. Stock was released.',
      );
    }
  }
  #publicPayment(p) {
    return {
      paymentId: p.id,
      razorpayOrderId: p.razorpay_order_id,
      amountPaise: Number(p.amount_paise),
      currency: p.currency,
      keyId: this.config.razorpayKeyId,
      method: 'upi',
    };
  }
  async verifyCheckout(
    userId,
    paymentId,
    { razorpay_order_id, razorpay_payment_id, razorpay_signature },
  ) {
    if (!this.client)
      throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not configured.');
    const q = await this.pool.query(
      'SELECT p.*,o.user_id,o.status AS order_status FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.id=$1 AND p.razorpay_order_id=$2',
      [paymentId, razorpay_order_id],
    );
    const p = q.rows[0];
    if (!p) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'Payment attempt was not found.');
    if (p.user_id !== userId)
      throw new AppError(403, 'PAYMENT_NOT_OWNED', 'Payment does not belong to this customer.');
    const expected = crypto
      .createHmac('sha256', this.config.razorpayKeySecret)
      .update(`${p.razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    if (!equalHex(expected, razorpay_signature))
      throw new AppError(422, 'SIGNATURE_INVALID', 'Payment signature could not be verified.');
    const remote = await this.client.payments.fetch(razorpay_payment_id);
    if (
      remote.order_id !== p.razorpay_order_id ||
      Number(remote.amount) !== Number(p.amount_paise) ||
      remote.currency !== 'INR'
    )
      throw new AppError(422, 'PAYMENT_MISMATCH', 'Payment details do not match this order.');
    if (remote.status === 'captured') return this.#capture(p, remote);
    if (remote.status === 'failed') return this.#fail(p, remote);
    return { paymentStatus: 'pending', orderStatus: p.order_status, reconciliation: 'pending' };
  }
  async #capture(p, remote) {
    const currentOrder = (
      await this.pool.query('SELECT status,payment_status FROM orders WHERE id=$1', [p.order_id])
    ).rows[0];
    if (p.status === 'captured')
      return {
        paymentStatus: 'paid',
        orderStatus: currentOrder?.status || p.order_status,
        reconciliation: 'confirmed',
        idempotent: true,
      };
    if (currentOrder?.status === 'cancelled') {
      const explicitCancellation = await this.pool.query(
        "SELECT 1 FROM admin_audit_logs WHERE entity_type='order' AND entity_id=$1 AND action IN ('order.admin_cancelled','order.customer_cancelled') LIMIT 1",
        [p.order_id],
      );
      if (explicitCancellation.rowCount) {
        await withTransaction(this.pool, async (c) => {
          await c.query(
            "UPDATE payments SET status='captured',razorpay_payment_id=$2,signature_verified=true,signature_verified_at=now(),paid_at=now(),updated_at=now() WHERE id=$1 AND status<>'captured'",
            [p.id, remote.id],
          );
          await c.query(
            "UPDATE orders SET payment_status='paid',updated_at=now() WHERE id=$1 AND status='cancelled'",
            [p.order_id],
          );
        });
        return {
          paymentStatus: 'paid',
          orderStatus: 'cancelled',
          reconciliation: 'manual_refund_required',
        };
      }
    }
    let reservation = (
      await this.pool.query(
        'SELECT id,status FROM inventory_reservations WHERE order_id=$1 ORDER BY created_at DESC LIMIT 1',
        [p.order_id],
      )
    ).rows[0];
    if (!reservation)
      throw new AppError(409, 'RESERVATION_MISSING', 'Inventory reservation was not found.');
    if (reservation.status !== 'active') {
      try {
        reservation = await this.inventory.reserveForOrder({
          orderId: p.order_id,
          lines: (
            await this.pool.query(
              'SELECT id,variant_id,quantity FROM order_items WHERE order_id=$1',
              [p.order_id],
            )
          ).rows.map((i) => ({ orderItemId: i.id, variantId: i.variant_id, quantity: i.quantity })),
        });
      } catch {
        await this.pool.query(
          "UPDATE payments SET status='exception',razorpay_payment_id=$2,updated_at=now() WHERE id=$1",
          [p.id, remote.id],
        );
        await this.pool.query(
          "UPDATE orders SET status='payment_exception',payment_status='exception',updated_at=now() WHERE id=$1",
          [p.order_id],
        );
        return {
          paymentStatus: 'exception',
          orderStatus: 'payment_exception',
          reconciliation: 'exception',
        };
      }
    }
    await this.inventory.consumeReservation(reservation.reservationId || reservation.id);
    await withTransaction(this.pool, async (c) => {
      await c.query(
        "UPDATE payments SET status='captured',razorpay_payment_id=$2,signature_verified=true,signature_verified_at=now(),paid_at=now(),updated_at=now() WHERE id=$1 AND status<>'captured'",
        [p.id, remote.id],
      );
      await c.query(
        "UPDATE orders SET status='placed',payment_status='paid',placed_at=COALESCE(placed_at,now()),cancelled_at=NULL,updated_at=now() WHERE id=$1 AND status IN ('pending_payment','cancelled')",
        [p.order_id],
      );
    });
    return { paymentStatus: 'paid', orderStatus: 'placed', reconciliation: 'confirmed' };
  }
  async #fail(p, remote) {
    if (p.status === 'captured')
      return { paymentStatus: 'paid', orderStatus: 'placed', reconciliation: 'confirmed' };
    await this.pool.query(
      "UPDATE payments SET status='failed',razorpay_payment_id=COALESCE(razorpay_payment_id,$2),provider_error_code=$3,provider_error_description=$4,updated_at=now() WHERE id=$1 AND status NOT IN ('captured','failed')",
      [p.id, remote.id, remote.error_code || null, remote.error_description || null],
    );
    const r = (
      await this.pool.query(
        "SELECT id FROM inventory_reservations WHERE order_id=$1 AND status='active'",
        [p.order_id],
      )
    ).rows[0];
    if (r) await this.inventory.releaseReservation(r.id);
    await this.pool.query(
      "UPDATE orders SET status='cancelled',payment_status='failed',cancelled_at=COALESCE(cancelled_at,now()),updated_at=now() WHERE id=$1 AND status='pending_payment'",
      [p.order_id],
    );
    return { paymentStatus: 'failed', orderStatus: 'cancelled', reconciliation: 'confirmed' };
  }
  verifyWebhook(raw, signature) {
    if (!this.config.razorpayWebhookSecret)
      throw new AppError(503, 'WEBHOOK_NOT_CONFIGURED', 'Payment webhook is not configured.');
    const digest = crypto
      .createHmac('sha256', this.config.razorpayWebhookSecret)
      .update(raw)
      .digest('hex');
    return equalHex(digest, signature);
  }
  async handleWebhook({ rawBody, signature, eventId }) {
    if (!this.verifyWebhook(rawBody, signature))
      throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature is invalid.');
    let event;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_WEBHOOK', 'Webhook body is invalid JSON.');
    }
    if (!eventId || !event.event)
      throw new AppError(400, 'INVALID_WEBHOOK', 'Webhook event ID and type are required.');
    const candidateId = randomUUID(),
      hash = crypto.createHash('sha256').update(rawBody).digest('hex');
    const inserted = await this.pool.query(
      'INSERT INTO payment_webhook_events(id,provider_event_id,event_type,signature_valid,payload_hash) VALUES($1,$2,$3,true,$4) ON CONFLICT(provider_event_id) DO NOTHING RETURNING id',
      [candidateId, eventId, event.event, hash],
    );
    let eventDbId = inserted.rows[0]?.id;
    if (!eventDbId) {
      const retry = await this.pool.query(
        "UPDATE payment_webhook_events SET processing_status='received',safe_error_summary=NULL,payload_hash=$2 WHERE provider_event_id=$1 AND processing_status='failed' RETURNING id",
        [eventId, hash],
      );
      if (!retry.rowCount) return { received: true, duplicate: true };
      eventDbId = retry.rows[0].id;
    }
    const id = eventDbId;
    try {
      const entity = event.payload?.payment?.entity;
      if (entity) {
        const q = await this.pool.query('SELECT * FROM payments WHERE razorpay_order_id=$1', [
          entity.order_id,
        ]);
        const p = q.rows[0];
        if (p) {
          await this.pool.query(
            'UPDATE payment_webhook_events SET payment_id=$2,order_id=$3 WHERE id=$1',
            [id, p.id, p.order_id],
          );
          if (Number(entity.amount) !== Number(p.amount_paise) || entity.currency !== 'INR')
            throw new AppError(
              422,
              'PAYMENT_MISMATCH',
              'Webhook payment amount/currency does not match.',
            );
          if (event.event === 'payment.captured') await this.#capture(p, entity);
          else if (event.event === 'payment.failed') await this.#fail(p, entity);
        }
      }
      await this.pool.query(
        "UPDATE payment_webhook_events SET processing_status='processed',processed_at=now() WHERE id=$1",
        [id],
      );
      return { received: true };
    } catch (error) {
      await this.pool.query(
        "UPDATE payment_webhook_events SET processing_status='failed',safe_error_summary=$2 WHERE id=$1",
        [id, String(error.message).slice(0, 180)],
      );
      throw error;
    }
  }
  async recordManualRefund(orderId, { amountPaise, status }, adminId) {
    return withTransaction(this.pool, async (c) => {
      const r = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      if (!r.rowCount) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order was not found.');
      const o = r.rows[0];
      if (!['paid', 'partially_refunded', 'refund_pending', 'refunded'].includes(o.payment_status))
        throw new AppError(409, 'ORDER_NOT_PAID', 'Only a paid order can have a refund recorded.');
      if (amountPaise > Number(o.total_paise))
        throw new AppError(400, 'INVALID_REFUND_AMOUNT', 'Refund cannot exceed the order amount.');
      await c.query(
        'UPDATE orders SET status=$2,refund_status=$3,refund_amount_paise=$4,payment_status=$5,updated_at=now() WHERE id=$1',
        [
          orderId,
          status,
          status === 'refund_initiated' ? 'initiated' : 'processed',
          amountPaise,
          status === 'refund_initiated'
            ? 'refund_pending'
            : amountPaise === Number(o.total_paise)
              ? 'refunded'
              : 'partially_refunded',
        ],
      );
      await c.query(
        "INSERT INTO admin_audit_logs(id,actor_user_id,action,entity_type,entity_id,after_data) VALUES($1,$2,'payment.manual_refund_recorded','order',$3,$4)",
        [randomUUID(), adminId, orderId, JSON.stringify({ amountPaise, status })],
      );
      return { orderId, amountPaise, status };
    });
  }
}
