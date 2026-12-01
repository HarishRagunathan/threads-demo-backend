import { z } from "zod";
import { permitted } from "../middleware/permissions.js";
import { pool } from "../db.js";

export function register(app) {
  app.get("/api/dashboard", async (req, res) => {
    const day = z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .parse(
        req.query.date ||
          new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
      );
    const admin = req.user.role === "admin" || permitted(req.user, "reports");
    const summary = (
      await pool.query(
        "SELECT COALESCE(sum(total) FILTER(WHERE kind='sale'),0) sales,count(*) FILTER(WHERE kind='sale') bills,COALESCE(sum(total) FILTER(WHERE kind='purchase'),0) purchases FROM documents WHERE status='completed' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=$1 AND ($2 OR user_id=$3)",
        [day, admin, req.user.id],
      )
    ).rows[0];
    const performance = (
      await pool.query(
        `
      WITH daily AS (
        SELECT * FROM documents WHERE kind='sale' AND status='completed'
        AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=$1 AND ($2 OR user_id=$3)
      ), visitors AS (
        SELECT DISTINCT customer_id FROM daily WHERE customer_id IS NOT NULL
      ) SELECT
        COALESCE((SELECT sum(i.taxable-i.cost*i.quantity) FROM daily d JOIN document_items i ON i.document_id=d.id),0)-COALESCE((SELECT sum(bill_discount-round_off) FROM daily),0) profit,
        COALESCE((SELECT avg(total) FROM daily),0) average_bill,
        (SELECT count(*) FROM visitors) + (SELECT count(*) FROM daily WHERE customer_id IS NULL) customers,
        (SELECT count(*) FROM visitors v WHERE NOT EXISTS(SELECT 1 FROM documents d WHERE d.customer_id=v.customer_id AND d.kind='sale' AND d.status='completed' AND (d.created_at AT TIME ZONE 'Asia/Kolkata')::date<$1)) new_customers,
        (SELECT count(*) FROM visitors v WHERE EXISTS(SELECT 1 FROM documents d WHERE d.customer_id=v.customer_id AND d.kind='sale' AND d.status='completed' AND (d.created_at AT TIME ZONE 'Asia/Kolkata')::date<$1)) returning_customers,
        (SELECT count(*) FROM daily WHERE customer_id IS NULL) walk_ins
    `,
        [day, admin, req.user.id],
      )
    ).rows[0];
    Object.assign(summary, performance);
    const low = (
      await pool.query(
        "SELECT id,name,code,stock,min_stock FROM products WHERE active AND stock<=min_stock ORDER BY stock LIMIT 10",
      )
    ).rows;
    const recent = (
      await pool.query(
        "SELECT d.id,d.number,d.kind,d.total,d.status,d.created_at,COALESCE(c.name,s.name,'Walk-in customer') party FROM documents d LEFT JOIN customers c ON c.id=d.customer_id LEFT JOIN suppliers s ON s.id=d.supplier_id WHERE ($1 OR d.user_id=$2) ORDER BY d.id DESC LIMIT 7",
        [admin, req.user.id],
      )
    ).rows;
    const chart = (
      await pool.query(
        "SELECT days.date_value::date AS \"day\",COALESCE(sum(d.total),0) total FROM generate_series($1::date-6,$1::date,interval '1 day') days(date_value) LEFT JOIN documents d ON (d.created_at AT TIME ZONE 'Asia/Kolkata')::date=days.date_value::date AND d.kind='sale' AND d.status='completed' AND ($2 OR d.user_id=$3) GROUP BY days.date_value ORDER BY days.date_value",
        [day, admin, req.user.id],
      )
    ).rows;
    if (admin) {
      summary.expenses = (
        await pool.query(
          "SELECT COALESCE(sum(amount),0) total FROM expenses WHERE date=$1",
          [day],
        )
      ).rows[0].total;
      summary.stock_value = (
        await pool.query(
          "SELECT COALESCE(sum(stock*purchase_price),0) total FROM products",
        )
      ).rows[0].total;
    } else delete summary.purchases;
    const final =
      req.user.role === "admin"
        ? (
            await pool.query(
              "SELECT summary,finalized_at FROM daily_reports WHERE day=$1",
              [day],
            )
          ).rows[0]
        : null;
    res.json({
      summary: final ? { ...summary, ...final.summary } : summary,
      finalized_at: final?.finalized_at || null,
      low,
      recent,
      chart,
    });
  });
}
