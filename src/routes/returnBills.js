import { z } from "zod";
import { randomUUID } from "node:crypto";
import { pool, transaction, audit } from "../db.js";
import { requirePermission, permitted } from "../middleware/permissions.js";
import { fail } from "../lib/errors.js";
import { cents, money, calculateLine } from "../money.js";
import { balance, allowedDocument } from "../services/documents.js";

export function register(app) {
  app.post(
    "/api/return-bill-reservation",
    requirePermission("returns"),
    async (req, res) => {
      const key = z.string().uuid().parse(req.body.idempotency_key);
      res.json(
        await transaction(async (db) => {
          await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
          const old = (
            await db.query(
              "SELECT * FROM bill_reservations WHERE idempotency_key=$1 AND user_id=$2",
              [key, req.user.id],
            )
          ).rows[0];
          if (old) return old;
          const seq = (await db.query("SELECT nextval('return_bill_seq') n"))
            .rows[0].n;
          return (
            await db.query(
              "INSERT INTO bill_reservations(idempotency_key,number,user_id) VALUES($1,$2,$3) RETURNING *",
              [key, `RET-${String(seq).padStart(6, "0")}`, req.user.id],
            )
          ).rows[0];
        }),
      );
    },
  );
  app.get("/api/return-bills", requirePermission("sales"), async (req, res) => {
    res.json(
      (
        await pool.query(
          `SELECT * FROM return_bills WHERE ($1 OR user_id=$2) ORDER BY id DESC`,
          [req.user.role === "admin", req.user.id],
        )
      ).rows,
    );
  });
  app.get(
    "/api/return-credit",
    requirePermission("sales"),
    async (req, res) => {
      const bill = (
        await pool.query(
          "SELECT number,remaining,customer_id FROM return_bills WHERE number=$1",
          [String(req.query.number || "")],
        )
      ).rows[0];
      if (!bill) fail("Return bill not found", 404);
      res.json(bill);
    },
  );
  app.post(
    "/api/return-bills",
    requirePermission("returns"),
    async (req, res) => {
      const b = z
        .object({
          document_id: z.number().int().positive().nullable(),
          customer_id: z.number().int().positive().nullable(),
          items: z
            .array(
              z.object({
                id: z.number().int().positive(),
                quantity: z.coerce.number().int().positive().max(100000),
              }),
            )
            .min(1)
            .max(200),
          reason: z.string().trim().min(3).max(500),
          round_off: z.coerce.number().min(-1000).max(1000).default(0),
          idempotency_key: z.string().uuid(),
        })
        .parse(req.body);
      res.json(
        await transaction(async (db) => {
          await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
            b.idempotency_key,
          ]);
          const old = (
            await db.query(
              "SELECT * FROM return_bills WHERE idempotency_key=$1",
              [b.idempotency_key],
            )
          ).rows[0];
          if (old) return old;
          if (new Set(b.items.map((i) => i.id)).size !== b.items.length)
            fail("Duplicate return products");
          let doc;
          if (b.document_id) {
            doc = await allowedDocument(db, b.document_id, req.user);
            doc = (
              await db.query("SELECT * FROM documents WHERE id=$1 FOR UPDATE", [
                doc.id,
              ])
            ).rows[0];
            if (doc.kind !== "sale" || doc.status !== "completed")
              fail("A completed sales invoice is required");
            if (b.customer_id !== doc.customer_id)
              fail("Customer must match original invoice");
          } else if (!permitted(req.user, "refunds"))
            fail(
              "Refund permission required for a return without original bill",
              403,
            );
          const settings = (
            await db.query("SELECT data FROM settings WHERE id=1")
          ).rows[0].data;
          const items = [];
          const createdReturnIds = [];
          for (const selected of [...b.items].sort((a, b) => a.id - b.id)) {
            let item;
            if (doc) {
              item = (
                await db.query(
                  "SELECT * FROM document_items WHERE id=$1 AND document_id=$2",
                  [selected.id, doc.id],
                )
              ).rows[0];
              if (!item || item.returned + selected.quantity > item.quantity)
                fail("Return quantity exceeds remaining purchased quantity");
            } else {
              const p = (
                await db.query(
                  "SELECT * FROM products WHERE id=$1 AND active FOR UPDATE",
                  [selected.id],
                )
              ).rows[0];
              if (!p) fail("Product not found");
              item = {
                ...p,
                product_id: p.id,
                product_name: p.name,
                product_code: p.code,
                price: p.selling_price,
                quantity: 1,
                returned: 0,
                gst_rate: settings.gst_enabled ? p.gst_rate : 0,
                ...calculateLine(
                  p.selling_price,
                  1,
                  (Number(p.selling_price) * Number(p.discount_percent)) / 100,
                  settings.gst_enabled ? p.gst_rate : 0,
                ),
              };
            }
            const fraction = doc
              ? Number(doc.total) /
                (Number(doc.subtotal) + Number(doc.tax) || 1)
              : 1;
            const prorate = (v) =>
              money(
                Math.round(
                  (cents(v) * fraction * (item.returned + selected.quantity)) /
                    item.quantity,
                ) -
                  Math.round(
                    (cents(v) * fraction * item.returned) / item.quantity,
                  ),
              );
            const amount =
                doc && item.return_total != null
                  ? money(
                      Math.round(
                        (cents(item.return_total) *
                          (item.returned + selected.quantity)) /
                          item.quantity,
                      ) -
                        Math.round(
                          (cents(item.return_total) * item.returned) /
                            item.quantity,
                        ),
                    )
                  : prorate(item.total),
              tax = prorate(item.tax);
            items.push({
              ...item,
              quantity: selected.quantity,
              total: amount,
              tax,
              taxable: money(cents(amount) - cents(tax)),
            });
            if (doc) {
              await db.query(
                "UPDATE document_items SET returned=returned+$1 WHERE id=$2",
                [selected.quantity, item.id],
              );
              const createdReturn = await db.query(
                "INSERT INTO returns(document_id,item_id,quantity,amount,reason,condition,user_id,idempotency_key) VALUES($1,$2,$3,$4,$5,'sellable',$6,$7) RETURNING id",
                [
                  doc.id,
                  item.id,
                  selected.quantity,
                  amount,
                  b.reason,
                  req.user.id,
                  randomUUID(),
                ],
              );
              createdReturnIds.push(createdReturn.rows[0].id);
            }
            await db.query("UPDATE products SET stock=stock+$1 WHERE id=$2", [
              selected.quantity,
              item.product_id,
            ]);
            await db.query(
              "INSERT INTO stock_movements(product_id,quantity,reason,document_id,user_id) VALUES($1,$2,$3,$4,$5)",
              [
                item.product_id,
                selected.quantity,
                "Sales return: " + b.reason,
                doc?.id || null,
                req.user.id,
              ],
            );
          }
          const amount = items.reduce((s, i) => s + cents(i.total), 0);
          // Original-invoice return value is immutable; arbitrary round-off cannot create extra credit.
          if (doc && b.round_off > 0)
            fail(
              "Round off cannot increase a return above its original paid value",
            );
          const total = money(amount + cents(b.round_off));
          if (total < 0) fail("Invalid return total");
          if (b.round_off) {
            let accumulated = 0,
              allocated = 0;
            for (const [index, item] of items.entries()) {
              accumulated += cents(item.total);
              const cumulative = amount
                ? Math.round((cents(total) * accumulated) / amount)
                : index === items.length - 1
                  ? cents(total)
                  : 0;
              const next = cumulative - allocated;
              item.tax = money(
                cents(item.total)
                  ? Math.round((cents(item.tax) * next) / cents(item.total))
                  : 0,
              );
              item.total = money(next);
              item.taxable = money(next - cents(item.tax));
              allocated = cumulative;
              if (doc)
                await db.query("UPDATE returns SET amount=$1 WHERE id=$2", [
                  item.total,
                  createdReturnIds[index],
                ]);
            }
          }
          let available = total;
          if (doc) {
            const bal = await balance(db, doc.id);
            available = money(Math.max(0, cents(bal.paid) - cents(bal.net)));
            if (available)
              await db.query(
                "INSERT INTO payments(document_id,amount,method,reference,is_refund,idempotency_key,user_id) VALUES($1,$2,'Store credit','Return bill credit',true,$3,$4)",
                [doc.id, available, randomUUID(), req.user.id],
              );
          }
          const customer = b.customer_id
            ? (
                await db.query("SELECT * FROM customers WHERE id=$1", [
                  b.customer_id,
                ])
              ).rows[0]
            : { name: "Walk-in customer" };
          const seq = (await db.query("SELECT nextval('return_bill_seq') n"))
            .rows[0].n;
          const reservation = (
            await db.query(
              "SELECT * FROM bill_reservations WHERE idempotency_key=$1 AND user_id=$2",
              [b.idempotency_key, req.user.id],
            )
          ).rows[0];
          if (
            reservation &&
            new Date(reservation.created_at).toLocaleDateString("en-CA", {
              timeZone: "Asia/Kolkata",
            }) !==
              new Date().toLocaleDateString("en-CA", {
                timeZone: "Asia/Kolkata",
              })
          )
            fail(
              "The date changed. Close this return preview and generate it again.",
            );
          const bill = (
            await db.query(
              "INSERT INTO return_bills(number,document_id,customer_id,customer_snapshot,items,subtotal,tax,total,remaining,round_off,reason,user_id,idempotency_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *",
              [
                reservation?.number || `RET-${String(seq).padStart(6, "0")}`,
                doc?.id || null,
                b.customer_id,
                customer,
                JSON.stringify(items),
                money(items.reduce((s, i) => s + cents(i.taxable), 0)),
                money(items.reduce((s, i) => s + cents(i.tax), 0)),
                total,
                available,
                b.round_off,
                b.reason,
                req.user.id,
                b.idempotency_key,
              ],
            )
          ).rows[0];
          if (reservation) {
            await db.query(
              "UPDATE return_bills SET created_at=$1 WHERE id=$2",
              [reservation.created_at, bill.id],
            );
            bill.created_at = reservation.created_at;
          }
          await audit(db, req.user, "create", "return_bills", bill.id, {
            total,
            available,
          });
          return bill;
        }),
      );
    },
  );
}
