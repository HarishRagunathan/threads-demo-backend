import { definitions } from "../config/records.js";
import { permitted, requirePermission } from "../middleware/permissions.js";
import { fail } from "../lib/errors.js";
import { pool, transaction, audit } from "../db.js";
import { randomUUID } from "node:crypto";

export function register(app) {
  for (const [table, def] of Object.entries(definitions)) {
    app.get("/api/" + table, async (req, res) => {
      if (
        !["categories", "brands"].includes(table) &&
        !permitted(req.user, def.permission)
      )
        fail("Permission denied", 403);
      if (table === "suppliers") {
        res.json(
          (
            await pool.query(
              "SELECT s.*,COALESCE((SELECT sum(CASE WHEN kind='payment' THEN -amount ELSE amount END) FROM supplier_entries WHERE supplier_id=s.id),0) entry_balance FROM suppliers s ORDER BY id DESC",
            )
          ).rows,
        );
        return;
      }
      if (table === "customers") {
        res.json(
          (
            await pool.query(
              `SELECT c.*,COALESCE(t.visit_count,0) visit_count,COALESCE(t.total_purchase,0) total_purchase,t.last_visit FROM customers c LEFT JOIN LATERAL(SELECT count(*) visit_count,sum(total) total_purchase,max(created_at) last_visit FROM documents WHERE customer_id=c.id AND kind='sale' AND status='completed') t ON true ORDER BY c.id DESC`,
            )
          ).rows,
        );
        return;
      }
      res.json(
        (await pool.query(`SELECT * FROM ${table} ORDER BY id DESC`)).rows,
      );
    });
    const save = async (req, res) => {
      const b = def.schema.parse(req.body);
      if (table === "customers" && !b.customer_code && !req.params.id)
        b.customer_code = "CUS-" + randomUUID().slice(0, 12).toUpperCase();
      if (table === "suppliers") {
        if (!b.mobile.trim() || !b.address.trim())
          fail("Supplier mobile and address are required");
        if (
          b.profile.gst_type === "With GST" &&
          !/^[0-9]{2}[A-Z0-9]{13}$/.test(b.gstin)
        )
          fail("A valid GST number is required");
        for (const k of ["whatsapp", "city", "state", "pincode"])
          if (!String(b.profile[k] || "").trim())
            fail("Supplier " + k + " is required");
      }
      if (table === "expenses") b.user_id = req.user.id;
      const keys = Object.keys(b),
        values = Object.values(b);
      const result = await transaction(async (db) => {
        if (table === "customers") {
          await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
            b.mobile,
          ]);
          const duplicate = await db.query(
            "SELECT id FROM customers WHERE right(regexp_replace(mobile,'[^0-9]','','g'),10)=$1 AND id<>$2",
            [b.mobile, req.params.id || 0],
          );
          if (duplicate.rowCount)
            fail("A customer with this mobile number already exists");
        }
        const q = req.params.id
          ? `UPDATE ${table} SET ${keys.map((k, i) => `${k}=$${i + 1}`).join(",")} WHERE id=$${keys.length + 1} RETURNING *`
          : `INSERT INTO ${table}(${keys}) VALUES(${keys.map((_, i) => "$" + (i + 1))}) RETURNING *`;
        const r = await db.query(
          q,
          req.params.id ? [...values, req.params.id] : values,
        );
        if (!r.rowCount) fail("Record not found", 404);
        await audit(
          db,
          req.user,
          req.params.id ? "update" : "create",
          table,
          r.rows[0].id,
          b,
        );
        return r.rows[0];
      });
      res.json(result);
    };
    app.post("/api/" + table, requirePermission(def.permission), save);
    app.put("/api/" + table + "/:id", requirePermission(def.permission), save);
    app.delete(
      "/api/" + table + "/:id",
      requirePermission(def.permission),
      async (req, res) => {
        await transaction(async (db) => {
          const previous = (
            await db.query(`SELECT * FROM ${table} WHERE id=$1`, [
              req.params.id,
            ])
          ).rows[0];
          if (!previous) fail("Record not found", 404);
          await db.query(
            table === "expenses"
              ? `DELETE FROM ${table} WHERE id=$1`
              : `UPDATE ${table} SET active=false WHERE id=$1`,
            [req.params.id],
          );
          await audit(
            db,
            req.user,
            table === "expenses" ? "delete" : "deactivate",
            table,
            req.params.id,
            previous,
          );
        });
        res.json({ ok: true });
      },
    );
  }
}
