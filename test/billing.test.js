import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { pool } from "../src/db.js";
import { register } from "../src/routes/documents.js";
const handlers = {};
register({
  get() {},
  post(path, ...callbacks) {
    handlers[path] = callbacks.at(-1);
  },
});
const billing = { bill_type: "Retail", counter: "01", cashier: "Priya" };
const settings = {
  billing_options: {
    bill_types: ["Retail"],
    counters: ["01"],
    cashiers: ["Priya"],
  },
  gst_enabled: true,
  credit_sales: true,
  invoice_prefix: "TEST",
};
const body = () => ({
  kind: "sale",
  customer_id: 1,
  billing,
  idempotency_key: randomUUID(),
  items: [{ product_id: 1, quantity: 2 }],
  payments: [],
  bill_date: "2026-12-01",
});
async function execute(
  t,
  input,
  { paid = 100, returns = false, retry = false } = {},
) {
  const calls = [];
  const original = pool.connect;
  const doc = {
    id: 12,
    kind: "sale",
    status: "completed",
    user_id: 1,
    number: "TEST-001",
    return_credit: 0,
    total: 105,
  };
  pool.connect = async () => ({
    release() {},
    async query(sql, args = []) {
      calls.push({ sql, args });
      let rows = [];
      if (sql.includes("SELECT data FROM settings"))
        rows = [{ data: settings }];
      else if (sql.includes("SELECT entity_id FROM audit_logs") && retry)
        rows = [{ entity_id: "12" }];
      else if (sql.includes("SELECT * FROM documents WHERE id=")) rows = [doc];
      else if (sql.includes("SELECT d.*,")) rows = [doc];
      else if (sql.includes("SELECT id FROM returns") && returns)
        rows = [{ id: 1 }];
      else if (sql.includes("SELECT * FROM document_items"))
        rows = [{ product_id: 1, quantity: 1 }];
      else if (sql.includes("SELECT * FROM products"))
        rows = [
          {
            id: 1,
            name: "Fabric",
            active: true,
            stock: 20,
            selling_price: 100,
            purchase_price: 50,
            gst_rate: 5,
          },
        ];
      else if (sql.includes("SELECT id FROM customers")) rows = [{ id: 1 }];
      else if (sql.includes("SELECT * FROM customers"))
        rows = [{ id: 1, name: "Asha" }];
      else if (sql.includes("SELECT d.total")) rows = [{ net: 210, paid }];
      else if (sql.includes("nextval")) rows = [{ n: 2 }];
      return { rows, rowCount: rows.length };
    },
  });
  t.after(() => {
    pool.connect = original;
  });
  let result, error;
  try {
    await handlers["/api/documents"](
      { body: input, user: { id: 1, role: "admin" } },
      {
        json(value) {
          result = value;
        },
      },
    );
  } catch (e) {
    error = e;
  }
  return { calls, result, error };
}
test("new sales reject missing customers before stock changes", async (t) => {
  const r = await execute(t, { ...body(), customer_id: null });
  assert.match(r.error.message, /select a customer/);
  assert.ok(r.calls.some((c) => c.sql === "ROLLBACK"));
  assert.ok(!r.calls.some((c) => c.sql.startsWith("UPDATE products")));
});
test("new sales reject billing options not configured by admin", async (t) => {
  const r = await execute(t, {
    ...body(),
    billing: { ...billing, counter: "unknown" },
  });
  assert.match(r.error.message, /valid bill type/);
});
test("bill edits preserve number and payments and reverse stock before replacing lines", async (t) => {
  const r = await execute(t, { ...body(), edit_id: 12 });
  assert.ifError(r.error);
  assert.equal(r.result.number, "TEST-001");
  assert.ok(
    r.calls.some(
      (c) =>
        c.sql.startsWith("UPDATE products SET stock=stock+$1") &&
        c.args[0] === 1,
    ),
  );
  assert.ok(
    r.calls.some(
      (c) =>
        c.sql.startsWith("UPDATE products SET stock=stock-$1") &&
        c.args[0] === 2,
    ),
  );
  assert.ok(
    !r.calls.some(
      (c) =>
        c.sql.startsWith("INSERT INTO payments") ||
        c.sql.startsWith("DELETE FROM payments") ||
        c.sql.startsWith("INSERT INTO documents("),
    ),
  );
  assert.ok(r.calls.some((c) => c.sql === "COMMIT"));
});
test("edits below payments roll back all stock and line changes", async (t) => {
  const r = await execute(t, { ...body(), edit_id: 12 }, { paid: 300 });
  assert.match(r.error.message, /exceed|below payments/i);
  assert.ok(r.calls.some((c) => c.sql === "ROLLBACK"));
  assert.ok(!r.calls.some((c) => c.sql === "COMMIT"));
});
test("bills with returns cannot be edited", async (t) => {
  const r = await execute(t, { ...body(), edit_id: 12 }, { returns: true });
  assert.match(r.error.message, /returns/);
  assert.ok(!r.calls.some((c) => c.sql.startsWith("UPDATE products")));
});
test("retrying a saved edit does not move stock again", async (t) => {
  const r = await execute(t, { ...body(), edit_id: 12 }, { retry: true });
  assert.ifError(r.error);
  assert.equal(r.result.id, 12);
  assert.ok(!r.calls.some((c) => c.sql.startsWith("UPDATE products")));
});
