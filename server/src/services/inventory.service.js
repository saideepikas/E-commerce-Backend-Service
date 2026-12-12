import { randomUUID } from 'node:crypto';
import { withTransaction } from '../utils/transaction.js';
import { AppError } from '../utils/app-error.js';

const batchSort = Object.freeze({
  expiry_asc: 'b.expires_at ASC, b.stocked_in_at ASC, b.id ASC',
  expiry_desc: 'b.expires_at DESC, b.stocked_in_at ASC, b.id ASC',
  stocked_asc: 'b.stocked_in_at ASC, b.expires_at ASC, b.id ASC',
  stocked_desc: 'b.stocked_in_at DESC, b.expires_at ASC, b.id ASC',
});
const availableExpr = `(b.status IN ('active','near_expiry') AND b.expires_at >= CURRENT_DATE AND b.remaining_quantity > b.reserved_quantity)`;

function ensureRealDate(value) {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value)
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Date must be a valid calendar date in YYYY-MM-DD format.',
    );
  return value;
}

export class InventoryService {
  constructor({ pool, reservationMinutes = 15 }) {
    this.pool = pool;
    this.reservationMinutes = reservationMinutes;
  }

  async listBatches(query) {
    const values = [];
    const where = [];
    const add = (value) => {
      values.push(value);
      return `$${values.length}`;
    };
    if (query.variantId) where.push(`b.variant_id = ${add(query.variantId)}`);
    if (query.status) where.push(`b.status = ${add(query.status)}`);
    for (const key of ['expiresBefore', 'expiresAfter', 'stockedFrom', 'stockedTo'])
      if (query[key]) {
        const column = key.startsWith('expires') ? 'b.expires_at' : 'b.stocked_in_at';
        where.push(
          `${column} ${key.endsWith('Before') || key.endsWith('To') ? '<=' : '>='} ${add(ensureRealDate(query[key]))}`,
        );
      }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const count = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM inventory_batches b ${clause}`,
      values,
    );
    const offset = (query.page - 1) * query.limit;
    const rows = await this.pool.query(
      `SELECT b.*, v.sku, v.grade, v.package_weight_grams, v.package_label, v.price_paise, p.id AS product_id, p.name AS product_name, p.slug AS product_slug, GREATEST(b.remaining_quantity - b.reserved_quantity,0)::int AS available_packages, CASE WHEN b.expires_at < CURRENT_DATE OR b.status IN ('expired','removed','depleted') THEN 0 ELSE GREATEST(b.remaining_quantity - b.reserved_quantity,0)::int END AS sellable_packages FROM inventory_batches b JOIN product_variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id ${clause} ORDER BY ${batchSort[query.sort]} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, query.limit, offset],
    );
    return {
      data: rows.rows,
      meta: {
        page: query.page,
        limit: query.limit,
        total: count.rows[0].total,
        pages: Math.ceil(count.rows[0].total / query.limit),
      },
    };
  }

  async receiveBatch(input, actorId) {
    const stockedInAt = ensureRealDate(input.stockedInAt || new Date().toISOString().slice(0, 10));
    const expiresAt = ensureRealDate(input.expiresAt);
    if (expiresAt < stockedInAt)
      throw new AppError(
        422,
        'INVALID_EXPIRY_DATE',
        'Expiry date cannot be before the stocked-in date.',
      );
    return withTransaction(this.pool, async (client) => {
      const variant = await client.query(
        'SELECT v.id,v.is_active,p.is_active AS product_active FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=$1 FOR UPDATE OF v,p',
        [input.variantId],
      );
      if (!variant.rowCount)
        throw new AppError(404, 'VARIANT_NOT_FOUND', 'Product variant was not found.');
      if (!variant.rows[0].is_active || !variant.rows[0].product_active)
        throw new AppError(
          409,
          'VARIANT_INACTIVE',
          'Stock cannot be received for an inactive product variant.',
        );
      const batchId = randomUUID();
      const batchNumber = `B-${stockedInAt.replaceAll('-', '')}-${batchId.slice(0, 8).toUpperCase()}`;
      const result = await client.query(
        `INSERT INTO inventory_batches (id,variant_id,batch_number,received_quantity,remaining_quantity,stocked_in_at,expires_at,status) VALUES ($1,$2,$3,$4,$4,$5,$6,CASE WHEN $6 < CURRENT_DATE THEN 'expired' WHEN $6 < CURRENT_DATE + 2 THEN 'near_expiry' ELSE 'active' END) RETURNING *`,
        [batchId, input.variantId, batchNumber, input.quantityPackages, stockedInAt, expiresAt],
      );
      await this.#movement(client, {
        batchId,
        type: 'receipt',
        quantity: input.quantityPackages,
        onHand: input.quantityPackages,
        reason: 'Stock received',
        actorId,
        referenceType: 'inventory_batch',
        referenceId: batchId,
      });
      await this.#audit(
        client,
        actorId,
        'inventory.batch_received',
        'inventory_batch',
        batchId,
        null,
        result.rows[0],
      );
      return result.rows[0];
    });
  }

  async adjustBatch(batchId, input, actorId) {
    return withTransaction(this.pool, async (client) => {
      const result = await client.query('SELECT * FROM inventory_batches WHERE id=$1 FOR UPDATE', [
        batchId,
      ]);
      if (!result.rowCount)
        throw new AppError(404, 'BATCH_NOT_FOUND', 'Inventory batch was not found.');
      const batch = result.rows[0];
      const amount = input.quantityPackages;
      if (
        input.direction === 'remove' &&
        batch.remaining_quantity - amount < batch.reserved_quantity
      )
        throw new AppError(
          409,
          'INSUFFICIENT_UNRESERVED_STOCK',
          'Removal cannot reduce stock below reserved packages.',
        );
      if (
        input.direction === 'add' &&
        (batch.status === 'expired' || batch.expires_at < new Date().toISOString().slice(0, 10))
      )
        throw new AppError(
          422,
          'EXPIRED_BATCH_ADJUSTMENT',
          'Expired stock cannot be made sellable by an adjustment.',
        );
      const incoming = input.direction === 'add';
      const delta = incoming ? amount : -amount;
      const updated = await client.query(
        `UPDATE inventory_batches SET remaining_quantity=remaining_quantity+$2,received_quantity=received_quantity+$3, status=CASE WHEN remaining_quantity+$2=0 THEN 'depleted' WHEN status='depleted' THEN 'active' ELSE status END,updated_at=now() WHERE id=$1 RETURNING *`,
        [batchId, delta, incoming ? amount : 0],
      );
      await this.#movement(client, {
        batchId,
        type: incoming ? 'adjustment_in' : 'adjustment_out',
        quantity: delta,
        onHand: delta,
        reason: input.reason,
        actorId,
        referenceType: 'inventory_adjustment',
        referenceId: randomUUID(),
      });
      await this.#audit(
        client,
        actorId,
        'inventory.batch_adjusted',
        'inventory_batch',
        batchId,
        batch,
        updated.rows[0],
      );
      return updated.rows[0];
    });
  }

  async listMovements(query) {
    const values = [];
    const where = [];
    const add = (v) => {
      values.push(v);
      return `$${values.length}`;
    };
    if (query.batchId) where.push(`t.batch_id=${add(query.batchId)}`);
    if (query.variantId) where.push(`b.variant_id=${add(query.variantId)}`);
    if (query.type) where.push(`t.transaction_type=${add(query.type)}`);
    if (query.from) where.push(`t.created_at >= ${add(ensureRealDate(query.from))}::date`);
    if (query.to)
      where.push(`t.created_at < (${add(ensureRealDate(query.to))}::date + interval '1 day')`);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const count = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM inventory_transactions t JOIN inventory_batches b ON b.id=t.batch_id ${clause}`,
      values,
    );
    const offset = (query.page - 1) * query.limit;
    const rows = await this.pool.query(
      `SELECT t.*,b.batch_number,b.variant_id,v.sku,v.grade,v.package_weight_grams,p.name AS product_name FROM inventory_transactions t JOIN inventory_batches b ON b.id=t.batch_id JOIN product_variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id ${clause} ORDER BY t.created_at ${query.sort === 'oldest' ? 'ASC' : 'DESC'},t.id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, query.limit, offset],
    );
    return {
      data: rows.rows,
      meta: {
        page: query.page,
        limit: query.limit,
        total: count.rows[0].total,
        pages: Math.ceil(count.rows[0].total / query.limit),
      },
    };
  }

  async listAlerts(query) {
    const values = [query.dismissed === 'true'];
    const where = [
      '( ($1::boolean AND a.dismissed_at IS NOT NULL) OR (NOT $1::boolean AND a.dismissed_at IS NULL) )',
    ];
    if (query.type) {
      values.push(query.type);
      where.push(`a.alert_type=$${values.length}`);
    }
    const clause = `WHERE ${where.join(' AND ')}`;
    const count = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM admin_alerts a ${clause}`,
      values,
    );
    const offset = (query.page - 1) * query.limit;
    const rows = await this.pool.query(
      `SELECT a.*,p.name AS product_name,v.sku,v.grade,v.package_weight_grams,b.batch_number,b.expires_at,b.remaining_quantity,b.reserved_quantity FROM admin_alerts a LEFT JOIN products p ON p.id=a.product_id LEFT JOIN product_variants v ON v.id=a.variant_id LEFT JOIN inventory_batches b ON b.id=a.batch_id ${clause} ORDER BY a.created_at DESC,a.id LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, query.limit, offset],
    );
    return {
      data: rows.rows,
      meta: {
        page: query.page,
        limit: query.limit,
        total: count.rows[0].total,
        pages: Math.ceil(count.rows[0].total / query.limit),
      },
    };
  }

  async dismissAlert(alertId, actorId) {
    const result = await this.pool.query(
      'UPDATE admin_alerts SET dismissed_at=now(),dismissed_by=$2 WHERE id=$1 AND dismissed_at IS NULL RETURNING *',
      [alertId, actorId],
    );
    if (!result.rowCount)
      throw new AppError(404, 'ALERT_NOT_FOUND', 'Active inventory alert was not found.');
    return result.rows[0];
  }

  async runExpiryChecks() {
    return withTransaction(this.pool, async (client) => {
      await client.query(
        "UPDATE inventory_batches SET status='near_expiry',updated_at=now() WHERE status='active' AND expires_at>=CURRENT_DATE AND expires_at<CURRENT_DATE+2",
      );
      const expired = await client.query(
        "UPDATE inventory_batches SET status='expired',updated_at=now() WHERE status IN ('active','near_expiry') AND expires_at<CURRENT_DATE RETURNING id,variant_id,remaining_quantity",
      );
      for (const batch of expired.rows) {
        if (batch.remaining_quantity > 0)
          await this.#movement(client, {
            batchId: batch.id,
            type: 'expiry',
            quantity: -batch.remaining_quantity,
            onHand: -batch.remaining_quantity,
            reason: 'Batch expired',
            actorId: null,
            referenceType: 'system_expiry',
            referenceId: batch.id,
          });
        await client.query(
          'UPDATE inventory_batches SET remaining_quantity=reserved_quantity WHERE id=$1',
          [batch.id],
        );
        await this.#upsertAlert(client, {
          type: 'expired_stock',
          batchId: batch.id,
          variantId: batch.variant_id,
          title: 'Inventory batch expired',
          details: { batchId: batch.id },
        });
      }
      const near = await client.query(
        "SELECT b.id,b.variant_id,b.expires_at FROM inventory_batches b WHERE b.status='near_expiry' AND b.expires_at>=CURRENT_DATE AND b.expires_at<CURRENT_DATE+2",
      );
      for (const batch of near.rows)
        await this.#upsertAlert(client, {
          type: 'near_expiry',
          batchId: batch.id,
          variantId: batch.variant_id,
          title: 'Inventory batch nearing expiry',
          details: { expiresAt: batch.expires_at },
        });
      const low = await client.query(
        `SELECT v.id AS variant_id,p.id AS product_id,p.name,v.sku,COALESCE(SUM(CASE WHEN ${availableExpr} THEN b.remaining_quantity-b.reserved_quantity ELSE 0 END),0)::int AS quantity FROM product_variants v JOIN products p ON p.id=v.product_id LEFT JOIN inventory_batches b ON b.variant_id=v.id WHERE p.is_active AND v.is_active GROUP BY v.id,p.id HAVING COALESCE(SUM(CASE WHEN ${availableExpr} THEN b.remaining_quantity-b.reserved_quantity ELSE 0 END),0)<2`,
      );
      for (const item of low.rows)
        await this.#upsertAlert(client, {
          type: 'low_stock',
          variantId: item.variant_id,
          productId: item.product_id,
          title: 'Low stock',
          details: { availablePackages: item.quantity, sku: item.sku },
        });
      return {
        expiredBatches: expired.rowCount,
        nearExpiryBatches: near.rowCount,
        lowStockVariants: low.rowCount,
      };
    });
  }

  async #upsertAlert(
    client,
    { type, productId = null, variantId = null, batchId = null, title, details },
  ) {
    const exists = await client.query(
      'SELECT id FROM admin_alerts WHERE alert_type=$1 AND batch_id IS NOT DISTINCT FROM $2::uuid AND variant_id IS NOT DISTINCT FROM $3::uuid LIMIT 1',
      [type, batchId, variantId],
    );
    if (!exists.rowCount)
      await client.query(
        'INSERT INTO admin_alerts(id,alert_type,product_id,variant_id,batch_id,title,details) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [randomUUID(), type, productId, variantId, batchId, title, JSON.stringify(details)],
      );
  }
  async #movement(
    client,
    {
      batchId,
      type,
      quantity,
      onHand = 0,
      reserved = 0,
      reason,
      actorId,
      referenceType,
      referenceId,
    },
  ) {
    await client.query(
      'INSERT INTO inventory_transactions(id,batch_id,transaction_type,quantity_delta,on_hand_delta,reserved_delta,reason,actor_user_id,reference_type,reference_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
      [
        randomUUID(),
        batchId,
        type,
        quantity,
        onHand,
        reserved,
        reason,
        actorId,
        referenceType,
        referenceId,
      ],
    );
  }
  async #audit(client, actor, action, entity, id, before, after) {
    await client.query(
      'INSERT INTO admin_audit_logs(id,actor_user_id,action,entity_type,entity_id,before_data,after_data) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        randomUUID(),
        actor,
        action,
        entity,
        id,
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null,
      ],
    );
  }

  async reserveForOrder({ orderId, lines }) {
    return withTransaction(this.pool, async (client) => {
      await client.query('SELECT id FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
      const existing = await client.query(
        "SELECT id,status FROM inventory_reservations WHERE order_id=$1 AND status='active' FOR UPDATE",
        [orderId],
      );
      if (existing.rowCount)
        return { reservationId: existing.rows[0].id, status: 'active', idempotent: true };
      const reservationId = randomUUID();
      await client.query(
        "INSERT INTO inventory_reservations(id,order_id,status,expires_at) VALUES($1,$2,'active',now()+($3::text||' minutes')::interval)",
        [reservationId, orderId, this.reservationMinutes],
      );
      for (const line of [...lines].sort((a, b) => a.variantId.localeCompare(b.variantId))) {
        let left = line.quantity;
        const batches = await client.query(
          "SELECT b.* FROM inventory_batches b JOIN product_variants v ON v.id=b.variant_id JOIN products p ON p.id=v.product_id WHERE b.variant_id=$1 AND b.status IN ('active','near_expiry') AND b.expires_at>=CURRENT_DATE AND v.is_active AND p.is_active AND b.remaining_quantity>b.reserved_quantity ORDER BY b.expires_at,b.stocked_in_at,b.id FOR UPDATE OF b",
          [line.variantId],
        );
        for (const batch of batches.rows) {
          if (!left) break;
          const taken = Math.min(left, batch.remaining_quantity - batch.reserved_quantity);
          await client.query(
            'UPDATE inventory_batches SET reserved_quantity=reserved_quantity+$2,updated_at=now() WHERE id=$1 AND remaining_quantity-reserved_quantity >= $2',
            [batch.id, taken],
          );
          await client.query(
            'INSERT INTO reservation_allocations(id,reservation_id,batch_id,order_item_id,quantity) VALUES($1,$2,$3,$4,$5)',
            [randomUUID(), reservationId, batch.id, line.orderItemId, taken],
          );
          await this.#movement(client, {
            batchId: batch.id,
            type: 'reserve',
            quantity: taken,
            reserved: taken,
            reason: 'Order stock reserved',
            actorId: null,
            referenceType: 'inventory_reservation',
            referenceId: reservationId,
          });
          left -= taken;
        }
        if (left)
          throw new AppError(
            409,
            'INSUFFICIENT_STOCK',
            'Not enough eligible inventory is available.',
          );
      }
      return { reservationId, status: 'active', expiresInMinutes: this.reservationMinutes };
    });
  }

  async releaseReservation(reservationId, status = 'released') {
    return withTransaction(this.pool, async (client) => {
      const res = await client.query(
        'SELECT * FROM inventory_reservations WHERE id=$1 FOR UPDATE',
        [reservationId],
      );
      if (!res.rowCount)
        throw new AppError(404, 'RESERVATION_NOT_FOUND', 'Reservation was not found.');
      if (res.rows[0].status !== 'active') return { status: res.rows[0].status, idempotent: true };
      const alloc = await client.query(
        'SELECT * FROM reservation_allocations WHERE reservation_id=$1',
        [reservationId],
      );
      for (const a of alloc.rows) {
        await client.query(
          'UPDATE inventory_batches SET reserved_quantity=reserved_quantity-$2,updated_at=now() WHERE id=$1 AND reserved_quantity >= $2',
          [a.batch_id, a.quantity],
        );
        await this.#movement(client, {
          batchId: a.batch_id,
          type: 'release',
          quantity: a.quantity,
          reserved: -a.quantity,
          reason: 'Payment failed, cancelled, or timed out',
          actorId: null,
          referenceType: 'inventory_reservation',
          referenceId: reservationId,
        });
      }
      await client.query(
        'UPDATE inventory_reservations SET status=$2,released_at=now() WHERE id=$1',
        [reservationId, status],
      );
      return { status };
    });
  }

  async consumeReservation(reservationId) {
    return withTransaction(this.pool, async (client) => {
      const res = await client.query(
        'SELECT * FROM inventory_reservations WHERE id=$1 FOR UPDATE',
        [reservationId],
      );
      if (!res.rowCount)
        throw new AppError(404, 'RESERVATION_NOT_FOUND', 'Reservation was not found.');
      if (res.rows[0].status === 'consumed') return { status: 'consumed', idempotent: true };
      if (res.rows[0].status !== 'active')
        throw new AppError(
          409,
          'RESERVATION_NOT_ACTIVE',
          'Only active reservations may be consumed.',
        );
      const alloc = await client.query(
        'SELECT * FROM reservation_allocations WHERE reservation_id=$1 ORDER BY batch_id FOR UPDATE',
        [reservationId],
      );
      for (const a of alloc.rows) {
        const updated = await client.query(
          "UPDATE inventory_batches SET remaining_quantity=remaining_quantity-$2,reserved_quantity=reserved_quantity-$2,status=CASE WHEN remaining_quantity-$2=0 THEN 'depleted' ELSE status END,updated_at=now() WHERE id=$1 AND remaining_quantity >= $2 AND reserved_quantity >= $2 RETURNING id",
          [a.batch_id, a.quantity],
        );
        if (!updated.rowCount)
          throw new AppError(
            409,
            'INVENTORY_INTEGRITY_ERROR',
            'Reserved inventory could not be consumed safely.',
          );
        await this.#movement(client, {
          batchId: a.batch_id,
          type: 'sale',
          quantity: -a.quantity,
          onHand: -a.quantity,
          reserved: -a.quantity,
          reason: 'Verified payment captured',
          actorId: null,
          referenceType: 'inventory_reservation',
          referenceId: reservationId,
        });
      }
      await client.query(
        "UPDATE inventory_reservations SET status='consumed',consumed_at=now() WHERE id=$1",
        [reservationId],
      );
      return { status: 'consumed' };
    });
  }

  async expireReservations() {
    const due = await this.pool.query(
      "SELECT id FROM inventory_reservations WHERE status='active' AND expires_at<=now() ORDER BY expires_at LIMIT 200",
    );
    let released = 0;
    for (const row of due.rows) {
      const result = await this.releaseReservation(row.id, 'expired');
      if (result.status === 'expired') {
        released += 1;
        await this.pool.query(
          "UPDATE payments SET status='abandoned',updated_at=now() WHERE order_id=(SELECT order_id FROM inventory_reservations WHERE id=$1) AND status IN ('created','pending','authorized')",
          [row.id],
        );
        await this.pool.query(
          "UPDATE orders SET status='cancelled',payment_status='failed',cancelled_at=COALESCE(cancelled_at,now()),updated_at=now() WHERE id=(SELECT order_id FROM inventory_reservations WHERE id=$1) AND status='pending_payment'",
          [row.id],
        );
      }
    }
    return { released };
  }
}
