import { z } from "zod";
import { pool, transaction, audit } from "../db.js";
import { requirePermission, requireAdmin } from "../middleware/permissions.js";
import { fail } from "../lib/errors.js";
import { docSchema } from "../validation/documents.js";
export function register(app) {
  app.get(
    "/api/products/:id/history",
    requirePermission("products"),
    async (req, res) => {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const purchases = (
        await pool.query(
          `SELECT i.*,d.number,d.created_at,d.bill_date,s.name supplier,s.mobile,s.id supplier_id,s.profile FROM document_items i JOIN documents d ON d.id=i.document_id LEFT JOIN suppliers s ON s.id=d.supplier_id WHERE i.product_id=$1 AND d.kind='purchase' AND d.status='completed' ORDER BY d.created_at DESC`,
          [id],
        )
      ).rows;
      const movements = (
        await pool.query(
          "SELECT * FROM stock_movements WHERE product_id=$1 ORDER BY id DESC",
          [id],
        )
      ).rows;
      res.json({ purchases, movements });
    },
  );
  app.get(
    "/api/purchase-drafts",
    requirePermission("purchases"),
    async (req, res) =>
      res.json(
        (
          await pool.query(
            "SELECT * FROM purchase_drafts WHERE user_id=$1 ORDER BY id DESC",
            [req.user.id],
          )
        ).rows,
      ),
  );
  app.post(
    "/api/purchase-drafts",
    requirePermission("purchases"),
    async (req, res) => {
      const data = z
        .object({
          items: docSchema.shape.items,
          idempotency_key: z.string().uuid().optional(),
          due_date: z.string().default(""),
          payments: docSchema.shape.payments,
          discount_percent: z.coerce.number().min(0).max(100).default(0),
          round_off: z.coerce.number().min(-1000).max(1000).default(0),
          supplier_id: z.union([z.string(), z.number()]),
          reference: z.string().max(500),
          bill_date: z.string(),
          with_gst: z.boolean(),
          remarks: z.string().max(500),
        })
        .parse(req.body);
      res.json(
        (
          await pool.query(
            "INSERT INTO purchase_drafts(user_id,data) VALUES($1,$2) RETURNING *",
            [req.user.id, data],
          )
        ).rows[0],
      );
    },
  );
  app.delete(
    "/api/purchase-drafts/:id",
    requirePermission("purchases"),
    async (req, res) => {
      await pool.query(
        "DELETE FROM purchase_drafts WHERE id=$1 AND user_id=$2",
        [req.params.id, req.user.id],
      );
      res.json({ ok: true });
    },
  );
  app.get(
    "/api/suppliers/:id/profile",
    requirePermission("purchases"),
    async (req, res) => {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const supplier = (
        await pool.query("SELECT * FROM suppliers WHERE id=$1", [id])
      ).rows[0];
      if (!supplier) fail("Supplier not found", 404);
      const purchases = (
        await pool.query(
          `SELECT d.*,COALESCE((SELECT sum(quantity) FROM document_items WHERE document_id=d.id),0) quantity,COALESCE((SELECT sum(amount) FROM returns WHERE document_id=d.id),0) returned FROM documents d WHERE supplier_id=$1 AND status='completed' ORDER BY created_at`,
          [id],
        )
      ).rows;
      const payments = (
        await pool.query(
          `SELECT p.*,d.number FROM payments p JOIN documents d ON d.id=p.document_id WHERE d.supplier_id=$1 AND d.status='completed' ORDER BY p.created_at`,
          [id],
        )
      ).rows;
      const entries = (
        await pool.query(
          "SELECT * FROM supplier_entries WHERE supplier_id=$1 ORDER BY date,id",
          [id],
        )
      ).rows;
      const files = (
        await pool.query(
          "SELECT id,name,type,filename,size,created_at FROM supplier_files WHERE supplier_id=$1 ORDER BY id DESC",
          [id],
        )
      ).rows;
      const returns = (
        await pool.query(
          "SELECT r.*,d.number FROM returns r JOIN documents d ON d.id=r.document_id WHERE d.supplier_id=$1 AND d.status='completed' ORDER BY r.created_at",
          [id],
        )
      ).rows;
      res.json({ supplier, purchases, payments, entries, files, returns });
    },
  );
  app.post("/api/suppliers/:id/entries", requireAdmin, async (req, res) => {
    const b = z
      .object({
        kind: z.enum(["payment", "adjustment"]),
        amount: z.coerce
          .number()
          .finite()
          .refine((v) => v !== 0 && Math.abs(v) <= 10000000),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        method: z
          .enum(["Cash", "UPI", "Card", "Bank Transfer", "GPay", "NEFT"])
          .default("Cash"),
        reference: z.string().max(500).default(""),
        remarks: z.string().trim().min(3).max(500),
        idempotency_key: z.string().uuid(),
      })
      .parse(req.body);
    if (b.kind === "payment" && b.amount < 0) fail("Payment must be positive");
    res.json(
      await transaction(async (db) => {
        await db.query("SELECT id FROM suppliers WHERE id=$1 FOR UPDATE", [
          req.params.id,
        ]);
        const r = await db.query(
          "INSERT INTO supplier_entries(supplier_id,kind,amount,date,method,reference,remarks,user_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(idempotency_key) DO NOTHING RETURNING *",
          [
            req.params.id,
            b.kind,
            b.amount,
            b.date,
            b.method,
            b.reference,
            b.remarks,
            req.user.id,
            b.idempotency_key,
          ],
        );
        if (r.rowCount)
          await audit(
            db,
            req.user,
            b.kind,
            "supplier_entries",
            r.rows[0].id,
            b,
          );
        return { ok: true };
      }),
    );
  });
  app.post("/api/suppliers/:id/files", requireAdmin, async (req, res) => {
    const b = z
      .object({
        name: z.string().trim().min(1).max(200),
        type: z.enum(["GST", "PAN", "Bank", "Business", "Other"]),
        filename: z.string().min(1).max(200),
        data: z.string().max(14000000),
      })
      .parse(req.body);
    const bytes = Buffer.from(b.data, "base64");
    if (!bytes.length || bytes.length > 10485760)
      fail("Maximum file size is 10 MB");
    let mime =
      bytes.subarray(0, 5).toString() === "%PDF-"
        ? "application/pdf"
        : bytes
              .subarray(0, 8)
              .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
          ? "image/png"
          : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
            ? "image/jpeg"
            : null;
    if (!mime) fail("Only PDF, JPG and PNG are supported");
    res.json(
      await transaction(async (db) => {
        const r = (
          await db.query(
            "INSERT INTO supplier_files(supplier_id,name,type,filename,mime,content,size) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",
            [
              req.params.id,
              b.name,
              b.type,
              b.filename,
              mime,
              bytes,
              bytes.length,
            ],
          )
        ).rows[0];
        await audit(db, req.user, "upload", "supplier_files", r.id, {
          name: b.name,
        });
        return r;
      }),
    );
  });
  app.get("/api/suppliers/:id/files/:file", requireAdmin, async (req, res) => {
    const file = (
      await pool.query(
        "SELECT * FROM supplier_files WHERE id=$1 AND supplier_id=$2",
        [req.params.file, req.params.id],
      )
    ).rows[0];
    if (!file) fail("Document not found", 404);
    res.set("Content-Type", file.mime);
    res.set("Content-Security-Policy", "sandbox; default-src 'none'");
    res.set(
      "Content-Disposition",
      `${req.query.download ? "attachment" : "inline"}; filename="${file.filename.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
    );
    res.send(file.content);
  });
  app.delete(
    "/api/suppliers/:id/files/:file",
    requireAdmin,
    async (req, res) => {
      await transaction(async (db) => {
        await db.query(
          "DELETE FROM supplier_files WHERE id=$1 AND supplier_id=$2",
          [req.params.file, req.params.id],
        );
        await audit(db, req.user, "delete", "supplier_files", req.params.file);
      });
      res.json({ ok: true });
    },
  );
}
