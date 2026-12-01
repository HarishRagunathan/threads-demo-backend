import "dotenv/config";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
let cookie = "",
  checks = 0;
async function call(path, method = "GET", body, status = 200) {
  const r = await fetch("http://127.0.0.1:4000/api" + path, {
    method,
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json();
  assert.equal(r.status, status, `${method} ${path}: ${JSON.stringify(d)}`);
  checks++;
  return { d, r };
}
const login = await call("/auth/login", "POST", {
  username: process.env.DEMO_ADMIN_USERNAME || "admin",
  password: process.env.DEMO_ADMIN_PASSWORD,
});
cookie = login.r.headers.get("set-cookie").split(";")[0];
const suffix = randomUUID().slice(0, 8),
  categories = (await call("/categories")).d;
const p = (
  await call("/products", "POST", {
    name: "Requirements QA " + suffix,
    code: "QA-" + suffix,
    barcode: "QA-" + suffix,
    category_id: categories[0].id,
    purchase_price: 50,
    selling_price: 100,
    gst_rate: 5,
    opening_stock: 2,
  })
).d;
const settings = (await call("/settings")).d,
  unit = settings.gst_enabled ? 105 : 100,
  gross = unit * 2,
  total = Math.round(gross * 90) / 100 - 0.5;
const key = randomUUID(),
  reservation = (
    await call("/bill-reservation", "POST", { idempotency_key: key })
  ).d;
const saleBody = {
  kind: "sale",
  idempotency_key: key,
  items: [{ product_id: p.id, quantity: 2, discount: 0 }],
  discount_percent: 10,
  round_off: -0.5,
  payments: [{ amount: total, method: "Cash" }],
};
const sale = (await call("/documents", "POST", saleBody)).d;
assert.equal(sale.number, reservation.number);
assert.equal(Number(sale.total), total);
assert.equal((await call("/documents", "POST", saleBody)).d.id, sale.id);
const detail = (await call("/documents/" + sale.id)).d;
assert.ok(detail.shop_snapshot);
assert.equal(Number(detail.items[0].return_total), total);
const rb = {
  document_id: sale.id,
  customer_id: null,
  items: [{ id: detail.items[0].id, quantity: 1 }],
  reason: "Requirements QA partial return",
  round_off: -0.25,
  idempotency_key: randomUUID(),
};
const returnReservation=(await call("/return-bill-reservation","POST",{idempotency_key:rb.idempotency_key})).d;
const first = (await call("/return-bills", "POST", rb)).d;
assert.equal(first.number,returnReservation.number);
assert.equal(Number(first.total), total / 2 - 0.25);
assert.equal(Number(first.remaining), total / 2 - 0.25);
assert.equal((await call("/return-bills", "POST", rb)).d.id, first.id);
await call(
  "/return-bills",
  "POST",
  {
    ...rb,
    idempotency_key: randomUUID(),
    items: [{ id: detail.items[0].id, quantity: 2 }],
  },
  400,
);
const useBody = {
  kind: "sale",
  items: [{ product_id: p.id, quantity: 1, discount: 0 }],
  return_bill_number: first.number,
  payments: [
    {
      method: "Cash",
      amount: Math.round((unit - Number(first.remaining)) * 100) / 100,
    },
  ],
};
const attempts = await Promise.all(
  [1, 2].map(async () => {
    const r = await fetch("http://127.0.0.1:4000/api/documents", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...useBody, idempotency_key: randomUUID() }),
    });
    return { status: r.status, d: await r.json() };
  }),
);
assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 400]);
const used = attempts.find((r) => r.status === 200).d;
assert.equal(
  Number((await call("/return-credit?number=" + first.number)).d.remaining),
  0,
);
await call("/documents/" + used.id + "/cancel", "POST", {
  reason: "Requirements QA stock restored",
  method: "Cash",
});
assert.equal(
  Number((await call("/return-credit?number=" + first.number)).d.remaining),
  total / 2 - 0.25,
);
const second = (
  await call("/return-bills", "POST", { ...rb, idempotency_key: randomUUID() })
).d;
assert.equal(Number(first.total) + Number(second.total), total - 0.5);
assert.equal((await call("/products")).d.find((x) => x.id === p.id).stock, 2);
await call("/products/" + p.id, "PUT", { ...p, active: false });
const supplier = (
  await call("/suppliers", "POST", {
    name: "Requirements QA supplier " + suffix,
    mobile: "9876543210",
    address: "Demo address",
    profile: {
      gst_type: "Without GST",
      whatsapp: "9876543210",
      city: "Chennai",
      state: "Tamil Nadu",
      pincode: "600001",
      opening_balance: 0,
    },
  })
).d;
const adjustment = {
  kind: "adjustment",
  amount: 100,
  date: new Date().toISOString().slice(0, 10),
  remarks: "QA balance adjustment",
  idempotency_key: randomUUID(),
};
await call("/suppliers/" + supplier.id + "/entries", "POST", adjustment);
await call("/suppliers/" + supplier.id + "/entries", "POST", adjustment);
const profile = (await call("/suppliers/" + supplier.id + "/profile")).d;
assert.equal(profile.entries.length, 1);
await call(
  "/suppliers/" + supplier.id + "/files",
  "POST",
  {
    name: "Unsupported file",
    type: "Other",
    filename: "test.txt",
    data: Buffer.from("not a PDF").toString("base64"),
  },
  400,
);
await call("/suppliers/" + supplier.id, "DELETE");
const dash = (await call("/dashboard")).d;
for (const k of [
  "profit",
  "average_bill",
  "customers",
  "new_customers",
  "returning_customers",
])
  assert.ok(k in dash.summary);
console.log(
  `${checks} API checks passed, including discounted returns, idempotency, concurrent credit use, cancellation credit restoration, supplier balance and document validation. QA records retained; dedicated QA product stock restored and deactivated.`,
);
