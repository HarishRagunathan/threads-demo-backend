import { pool } from "../db.js";

// Finalize each elapsed shop day once. Catch up after downtime without replacing reports.
export async function finalizeDailyReports() {
  await pool.query(`
    INSERT INTO daily_reports(day,summary)
    SELECT day, jsonb_build_object(
      'sales',COALESCE((SELECT sum(total) FROM documents WHERE kind='sale' AND status='completed' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=day),0),
      'bills',(SELECT count(*) FROM documents WHERE kind='sale' AND status='completed' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=day),
      'average_bill',COALESCE((SELECT avg(total) FROM documents WHERE kind='sale' AND status='completed' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=day),0),
      'profit',COALESCE((SELECT sum(i.taxable-i.cost*i.quantity) FROM documents d JOIN document_items i ON i.document_id=d.id WHERE d.kind='sale' AND d.status='completed' AND (d.created_at AT TIME ZONE 'Asia/Kolkata')::date=day),0)-COALESCE((SELECT sum(bill_discount-round_off) FROM documents WHERE kind='sale' AND status='completed' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=day),0),
      'customers',(SELECT count(DISTINCT customer_id)+count(*) FILTER(WHERE customer_id IS NULL) FROM documents WHERE kind='sale' AND status='completed' AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=day),
      'new_customers',(SELECT count(DISTINCT d.customer_id) FROM documents d WHERE d.kind='sale' AND d.status='completed' AND (d.created_at AT TIME ZONE 'Asia/Kolkata')::date=day AND NOT EXISTS(SELECT 1 FROM documents old WHERE old.kind='sale' AND old.status='completed' AND old.customer_id=d.customer_id AND (old.created_at AT TIME ZONE 'Asia/Kolkata')::date<day)),
      'returning_customers',(SELECT count(DISTINCT d.customer_id) FROM documents d WHERE d.kind='sale' AND d.status='completed' AND (d.created_at AT TIME ZONE 'Asia/Kolkata')::date=day AND EXISTS(SELECT 1 FROM documents old WHERE old.kind='sale' AND old.status='completed' AND old.customer_id=d.customer_id AND (old.created_at AT TIME ZONE 'Asia/Kolkata')::date<day)),
      'walk_ins',(SELECT count(*) FROM documents WHERE kind='sale' AND status='completed' AND customer_id IS NULL AND (created_at AT TIME ZONE 'Asia/Kolkata')::date=day)
    ) FROM (
      SELECT value::date AS day FROM generate_series(
        COALESCE((SELECT min((created_at AT TIME ZONE 'Asia/Kolkata')::date) FROM documents),(now() AT TIME ZONE 'Asia/Kolkata')::date),
        (now() AT TIME ZONE 'Asia/Kolkata')::date-1,interval '1 day') value
    ) days WHERE NOT EXISTS(SELECT 1 FROM daily_reports r WHERE r.day=days.day)
    ON CONFLICT(day) DO NOTHING
  `);
}
