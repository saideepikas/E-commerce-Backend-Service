import { randomUUID } from 'node:crypto';
import { withTransaction } from '../utils/transaction.js';
import { AppError } from '../utils/app-error.js';

export class CartCheckoutService {
  constructor({ pool, inventoryService }) {
    this.pool = pool;
    this.inventory = inventoryService;
  }
  async #cartId(userId) {
    const result = await this.pool.query(
      'INSERT INTO carts(id,user_id) VALUES($1,$2) ON CONFLICT(user_id) DO UPDATE SET updated_at=now() RETURNING id',
      [randomUUID(), userId],
    );
    return result.rows[0].id;
  }
  async getCart(userId) {
    const cartId = await this.#cartId(userId);
    const result = await this.pool.query(
      `SELECT ci.id AS cart_item_id,ci.quantity,v.id AS variant_id,v.sku,v.grade,v.package_weight_grams,v.package_label,v.price_paise,p.id AS product_id,p.name AS product_name,p.slug,(SELECT pi.url FROM product_images pi WHERE pi.product_id=p.id ORDER BY pi.sort_order LIMIT 1) AS image_url,COALESCE((SELECT SUM(b.remaining_quantity-b.reserved_quantity) FROM inventory_batches b WHERE b.variant_id=v.id AND b.status IN ('active','near_expiry') AND b.expires_at>=CURRENT_DATE AND b.remaining_quantity>b.reserved_quantity),0)::int AS available_packages,p.is_active AS product_active,v.is_active AS variant_active FROM cart_items ci JOIN product_variants v ON v.id=ci.variant_id JOIN products p ON p.id=v.product_id WHERE ci.cart_id=$1 ORDER BY ci.created_at`,
      [cartId],
    );
    const items = result.rows.map((r) => ({
      ...r,
      pricePaise: Number(r.price_paise),
      availablePackages: r.product_active && r.variant_active ? Number(r.available_packages) : 0,
      lineTotalPaise: Number(r.price_paise) * r.quantity,
      availability:
        r.product_active && r.variant_active && r.available_packages >= r.quantity
          ? 'available'
          : 'unavailable',
    }));
    return {
      items,
      subtotalPaise: items.reduce((s, i) => s + i.lineTotalPaise, 0),
      itemCount: items.reduce((s, i) => s + i.quantity, 0),
    };
  }
  async addItem(userId, { variantId, quantity }) {
    const v = await this.pool.query(
      'SELECT v.id FROM product_variants v JOIN products p ON p.id=v.product_id WHERE v.id=$1 AND v.is_active AND p.is_active',
      [variantId],
    );
    if (!v.rowCount)
      throw new AppError(404, 'PRODUCT_UNAVAILABLE', 'This product option is unavailable.');
    const cartId = await this.#cartId(userId);
    return withTransaction(this.pool, async (c) => {
      const current = await c.query(
        'SELECT quantity FROM cart_items WHERE cart_id=$1 AND variant_id=$2 FOR UPDATE',
        [cartId, variantId],
      );
      const next = quantity + (current.rows[0]?.quantity || 0);
      const up = await c.query(
        'INSERT INTO cart_items(id,cart_id,variant_id,quantity) VALUES($1,$2,$3,$4) ON CONFLICT(cart_id,variant_id) DO UPDATE SET quantity=EXCLUDED.quantity,updated_at=now() RETURNING id,quantity',
        [randomUUID(), cartId, variantId, next],
      );
      await c.query('UPDATE carts SET updated_at=now() WHERE id=$1', [cartId]);
      return up.rows[0];
    });
  }
  async setQuantity(userId, itemId, quantity) {
    const r = await this.pool.query(
      'UPDATE cart_items ci SET quantity=$3,updated_at=now() FROM carts c WHERE ci.cart_id=c.id AND c.user_id=$1 AND ci.id=$2 RETURNING ci.id,ci.quantity',
      [userId, itemId, quantity],
    );
    if (!r.rowCount) throw new AppError(404, 'CART_ITEM_NOT_FOUND', 'Cart item was not found.');
    return r.rows[0];
  }
  async removeItem(userId, itemId) {
    const r = await this.pool.query(
      'DELETE FROM cart_items ci USING carts c WHERE ci.cart_id=c.id AND c.user_id=$1 AND ci.id=$2 RETURNING ci.id',
      [userId, itemId],
    );
    if (!r.rowCount) throw new AppError(404, 'CART_ITEM_NOT_FOUND', 'Cart item was not found.');
  }
  async checkout(userId) {
    const cart = await this.getCart(userId);
    if (!cart.items.length) throw new AppError(409, 'CART_EMPTY', 'Add items before checkout.');
    const unavailable = cart.items.filter((i) => i.availability !== 'available');
    if (unavailable.length)
      throw new AppError(
        409,
        'CART_STOCK_CHANGED',
        'Some cart items are no longer available in the requested quantity.',
        {
          items: unavailable.map((i) => ({
            variantId: i.variant_id,
            availablePackages: i.availablePackages,
            requestedPackages: i.quantity,
          })),
        },
      );
    const address = (
      await this.pool.query('SELECT * FROM customer_addresses WHERE user_id=$1', [userId])
    ).rows[0];
    if (!address)
      throw new AppError(
        409,
        'DELIVERY_ADDRESS_REQUIRED',
        'Save a delivery address before checkout.',
      );
    const area = await this.pool.query(
      'SELECT state_code FROM delivery_service_areas WHERE state_code=$1 AND is_enabled=TRUE',
      [address.state_code],
    );
    if (!area.rowCount)
      throw new AppError(
        422,
        'DELIVERY_NOT_SERVICEABLE',
        'Delivery is not available to this state.',
      );
    const orderId = randomUUID();
    let order, items;
    await withTransaction(this.pool, async (c) => {
      const fresh = await c.query(
        `SELECT ci.quantity,v.id AS variant_id,v.price_paise,v.grade,v.sku,v.package_weight_grams,p.id AS product_id,p.name,p.is_active AS product_active,v.is_active AS variant_active,COALESCE((SELECT SUM(b.remaining_quantity-b.reserved_quantity) FROM inventory_batches b WHERE b.variant_id=v.id AND b.status IN ('active','near_expiry') AND b.expires_at>=CURRENT_DATE AND b.remaining_quantity>b.reserved_quantity),0)::int AS available FROM carts ca JOIN cart_items ci ON ci.cart_id=ca.id JOIN product_variants v ON v.id=ci.variant_id JOIN products p ON p.id=v.product_id WHERE ca.user_id=$1 ORDER BY v.id FOR UPDATE OF ci,v,p`,
        [userId],
      );
      if (
        fresh.rows.length !== cart.items.length ||
        fresh.rows.some((x) => !x.product_active || !x.variant_active || x.available < x.quantity)
      )
        throw new AppError(
          409,
          'CART_STOCK_CHANGED',
          'Stock or catalogue availability changed. Review your cart and try again.',
        );
      const subtotal = fresh.rows.reduce((s, x) => s + Number(x.price_paise) * x.quantity, 0);
      const shipping = subtotal > 100000 ? 0 : 10000;
      const saved = await c.query(
        `INSERT INTO orders(id,order_number,user_id,status,payment_status,subtotal_paise,shipping_paise,total_paise,recipient_name,delivery_phone,address_line1,address_line2,city,state_code,postal_code) VALUES($1,$2,$3,'pending_payment','pending',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [
          orderId,
          `MMO-${Date.now()}-${orderId.slice(0, 6).toUpperCase()}`,
          userId,
          subtotal,
          shipping,
          subtotal + shipping,
          address.recipient_name,
          address.phone,
          address.address_line1,
          address.address_line2,
          address.city,
          address.state_code,
          address.postal_code,
        ],
      );
      order = saved.rows[0];
      items = [];
      for (const row of fresh.rows) {
        const line = await c.query(
          `INSERT INTO order_items(id,order_id,product_id,variant_id,product_name,sku,grade,package_weight_grams,unit_price_paise,quantity,line_total_paise,image_url_snapshot) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,(SELECT url FROM product_images WHERE product_id=$3 ORDER BY sort_order LIMIT 1)) RETURNING *`,
          [
            randomUUID(),
            orderId,
            row.product_id,
            row.variant_id,
            row.name,
            row.sku,
            row.grade,
            row.package_weight_grams,
            row.price_paise,
            row.quantity,
            Number(row.price_paise) * row.quantity,
          ],
        );
        items.push(...line.rows);
      }
    });
    try {
      const reservation = await this.inventory.reserveForOrder({
        orderId,
        lines: items.map((i) => ({
          orderItemId: i.id,
          variantId: i.variant_id,
          quantity: i.quantity,
        })),
      });
      await this.pool.query(
        'DELETE FROM cart_items WHERE cart_id=(SELECT id FROM carts WHERE user_id=$1)',
        [userId],
      );
      return {
        order,
        reservation,
        items,
        shippingRule: { freeAbovePaise: 100000, deliveryFeePaise: 10000 },
      };
    } catch (error) {
      await this.pool.query('DELETE FROM order_items WHERE order_id=$1', [orderId]);
      await this.pool.query('DELETE FROM orders WHERE id=$1', [orderId]);
      throw error;
    }
  }
}
