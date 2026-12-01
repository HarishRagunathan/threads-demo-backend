import { requirePermission } from "../middleware/permissions.js";
import { pool } from "../db.js";
import { z } from "zod";
import { text, number } from "../validation/common.js";
import { docSchema } from "../validation/documents.js";

export function register(app) {
  app.get("/api/held", requirePermission("sales"), async (req, res) =>
    res.json(
      (
        await pool.query(
          "SELECT * FROM held_bills WHERE user_id=$1 ORDER BY id DESC",
          [req.user.id],
        )
      ).rows,
    ),
  );

  app.post("/api/held", requirePermission("sales"), async (req, res) => {
    const b = z
      .object({
        label: text.min(1),
        data: z.object({
          items: docSchema.shape.items,
          idempotency_key: z.string().uuid().optional(),
          customer_id: number.nullable().optional(),
          payments: docSchema.shape.payments,
          automaticPayment: z.boolean().default(true),
          cash: z.union([z.string(), z.number()]).default(""),
          reference: text.default(""),
          discount_percent: number.max(100).default(0),
          round_off: z.coerce.number().min(-1000).max(1000).default(0),
          total: number.default(0),
          return_bill_number: text.default(""),
        }),
      })
      .parse(req.body);
    res.json(
      (
        await pool.query(
          "INSERT INTO held_bills(user_id,label,data) VALUES($1,$2,$3) RETURNING *",
          [req.user.id, b.label, b.data],
        )
      ).rows[0],
    );
  });

  app.delete("/api/held/:id", requirePermission("sales"), async (req, res) => {
    await pool.query("DELETE FROM held_bills WHERE id=$1 AND user_id=$2", [
      req.params.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  });
}
