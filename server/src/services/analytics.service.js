const successfulPaymentSql =
  "o.payment_status IN ('paid','partially_refunded','refund_pending','refunded')";

export class AnalyticsService {
  constructor({ pool }) {
    this.pool = pool;
  }

  async dashboard({ from, to, interval }) {
    const params = [from, to];
    const where = `o.created_at >= $1::date AT TIME ZONE 'Asia/Kolkata' AND o.created_at < ($2::date + interval '1 day') AT TIME ZONE 'Asia/Kolkata'`;
    const [overview, varieties, packageSizes, trends] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(*)::int AS total_orders,
          COUNT(*) FILTER (WHERE ${successfulPaymentSql})::int AS successful_orders,
          COUNT(*) FILTER (WHERE o.status='pending_payment' OR o.payment_status='pending')::int AS pending_orders,
          COUNT(*) FILTER (WHERE o.status='dispatched')::int AS dispatched_orders,
          COUNT(*) FILTER (WHERE o.status='delivered')::int AS completed_orders,
          COUNT(*) FILTER (WHERE o.status='cancelled')::int AS cancelled_orders,
          COALESCE(SUM(o.total_paise),0)::bigint AS gross_order_value_paise,
          COALESCE(SUM(o.total_paise) FILTER (WHERE ${successfulPaymentSql}),0)::bigint AS successful_payment_value_paise,
          COALESCE(SUM(o.refund_amount_paise) FILTER (WHERE o.refund_status IS NOT NULL),0)::bigint AS refund_value_paise,
          (COALESCE(SUM(o.total_paise) FILTER (WHERE ${successfulPaymentSql}),0)-COALESCE(SUM(o.refund_amount_paise) FILTER (WHERE o.refund_status IS NOT NULL),0))::bigint AS net_sales_paise
         FROM orders o WHERE ${where}`,
        params,
      ),
      this.pool.query(
        `SELECT COALESCE(p.name,'Removed mango variety') AS product_name,
          COALESCE(SUM(oi.quantity),0)::int AS quantity_sold,
          COALESCE(SUM(oi.line_total_paise),0)::bigint AS sales_value_paise
         FROM order_items oi JOIN orders o ON o.id=oi.order_id LEFT JOIN products p ON p.id=oi.product_id
         WHERE ${where} AND ${successfulPaymentSql}
         GROUP BY COALESCE(p.name,'Removed mango variety') ORDER BY sales_value_paise DESC,product_name`,
        params,
      ),
      this.pool.query(
        `SELECT oi.package_weight_grams,
          COALESCE(SUM(oi.quantity),0)::int AS quantity_sold,
          COALESCE(SUM(oi.line_total_paise),0)::bigint AS sales_value_paise
         FROM order_items oi JOIN orders o ON o.id=oi.order_id
         WHERE ${where} AND ${successfulPaymentSql}
         GROUP BY oi.package_weight_grams ORDER BY oi.package_weight_grams`,
        params,
      ),
      this.pool.query(
        `SELECT CASE $3
            WHEN 'daily' THEN date_trunc('day',timezone('Asia/Kolkata',o.created_at))::date
            WHEN 'weekly' THEN date_trunc('week',timezone('Asia/Kolkata',o.created_at))::date
            ELSE date_trunc('month',timezone('Asia/Kolkata',o.created_at))::date END AS period_start,
          COUNT(*)::int AS orders,
          COUNT(*) FILTER (WHERE ${successfulPaymentSql})::int AS successful_orders,
          COALESCE(SUM(o.total_paise) FILTER (WHERE ${successfulPaymentSql}),0)::bigint AS sales_paise,
          COALESCE(SUM(o.refund_amount_paise) FILTER (WHERE o.refund_status IS NOT NULL),0)::bigint AS refunds_paise
         FROM orders o WHERE ${where}
         GROUP BY period_start ORDER BY period_start`,
        [...params, interval],
      ),
    ]);
    const num = (row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [
          k,
          typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v,
        ]),
      );
    return {
      range: { from, to, timezone: 'Asia/Kolkata', interval },
      overview: num(overview.rows[0]),
      products: varieties.rows.map(num),
      packageSizes: packageSizes.rows.map(num),
      trends: trends.rows.map(num),
    };
  }
}
