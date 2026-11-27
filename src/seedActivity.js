import { randomUUID } from 'node:crypto';
import { pool, transaction, audit } from './db.js';
import { calculateLine } from './money.js';

// Adds fictional activity without resetting users, catalogue, or existing transactions.
try {
 const result = await transaction(async db => {
  await db.query('SELECT pg_advisory_xact_lock(917420)');
  const users = (await db.query("SELECT id,role FROM users WHERE active ORDER BY id")).rows;
  const admin = users.find(u => u.role === 'admin');
  const products = (await db.query('SELECT * FROM products WHERE active AND purchase_price>0 AND selling_price>0 ORDER BY id FOR UPDATE')).rows;
  const customers = (await db.query('SELECT id FROM customers WHERE active ORDER BY id')).rows;
  const suppliers = (await db.query('SELECT id FROM suppliers WHERE active ORDER BY id')).rows;
  const settings = (await db.query('SELECT data FROM settings WHERE id=1')).rows[0]?.data;
  if (!admin || products.length < 3 || !customers.length || !suppliers.length || !settings) throw new Error('Run npm run db:setup first; active catalogue, customers, suppliers, and an administrator are required.');
  const days = (await db.query("SELECT to_char(d,'YYYY-MM-DD') AS \"day\" FROM generate_series((now() AT TIME ZONE 'Asia/Kolkata')::date-6,(now() AT TIME ZONE 'Asia/Kolkata')::date,interval '1 day') d")).rows;
  let documents = 0, expenses = 0, skipped = 0;
  async function document(kind, product, quantity, day, hour, user, index) {
   const price = Number(kind === 'sale' ? product.selling_price : product.purchase_price);
   const rate = settings.gst_enabled ? Number(product.gst_rate) : 0;
   const line = calculateLine(price, quantity, 0, rate);
   const stamp = `${day}T${hour}:00:00+05:30`;
   const seq = (await db.query("SELECT nextval('invoice_seq') n")).rows[0].n;
   const doc = (await db.query(`INSERT INTO documents(number,kind,customer_id,supplier_id,user_id,subtotal,tax,total,tax_mode,reference,idempotency_key,created_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`, [
    `${settings.invoice_prefix || 'TL'}-${kind === 'sale' ? 'S' : 'P'}-${String(seq).padStart(5,'0')}`, kind,
    kind === 'sale' ? customers[index % customers.length].id : null,
    kind === 'purchase' ? suppliers[index % suppliers.length].id : null,
    user.id, line.taxable, line.tax, line.total, settings.tax_mode || 'intra', 'Fictional demo activity seed', randomUUID(), stamp
   ])).rows[0];
   await db.query(`INSERT INTO document_items(document_id,product_id,product_name,product_code,hsn,quantity,price,cost,gst_rate,taxable,tax,total)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [doc.id,product.id,product.name,product.code,product.hsn,quantity,price,product.purchase_price,rate,line.taxable,line.tax,line.total]);
   const delta = kind === 'sale' ? -quantity : quantity;
   await db.query('UPDATE products SET stock=stock+$1 WHERE id=$2',[delta,product.id]);
   await db.query('INSERT INTO stock_movements(product_id,quantity,reason,document_id,user_id,created_at) VALUES($1,$2,$3,$4,$5,$6)',[product.id,delta,`Demo seed ${kind}`,doc.id,user.id,stamp]);
   await db.query('INSERT INTO payments(document_id,amount,method,reference,idempotency_key,user_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[doc.id,line.total,['Cash','UPI','Card'][index%3],'Fictional seed payment',randomUUID(),user.id,stamp]);
   await audit(db,user,'demo seeded', 'documents',doc.id,{day,kind});
   documents++;
  }
  for (let i=0; i<days.length; i++) {
   const day=days[i].day;
   const marker=`demo-activity-v1:${day}`;
   if ((await db.query("SELECT 1 FROM audit_logs WHERE action='demo activity seeded' AND entity_id=$1",[marker])).rowCount) { skipped++; continue; }
   for (let j=0; j<3; j++) {
    const product=products[(i+j)%products.length];
    const qty=2+(i+j)%4;
    await document('purchase',product,qty+2,day,'09',admin,j);
    await document('sale',product,qty,day,String(11+j),users[j%users.length],j);
   }
   await db.query('INSERT INTO expenses(category,description,amount,date,method,notes,user_id) VALUES($1,$2,$3,$4,$5,$6,$7)',[
    ['Transport','Packaging','Utilities'][i%3], 'Fictional daily shop expense', 180+i*45,day,'Cash',marker,admin.id
   ]);
   expenses++;
   await audit(db,admin,'demo activity seeded','seed',marker,{day,documents:6,expenses:1});
  }
  return {documents,expenses,daysAlreadySeeded:skipped};
 });
 console.log('Demo activity committed:', JSON.stringify(result));
} catch (error) {
 console.error('Seed failed; changes rolled back:',error.message);
 process.exitCode=1;
} finally { await pool.end(); }
