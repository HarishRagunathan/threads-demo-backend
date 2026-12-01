import { z } from "zod";
import { number, text, method } from "./common.js";

export const docSchema = z.object({
  edit_id: number.int().positive().optional(),
  billing: z
    .object({
      bill_type: text.min(1),
      counter: text.min(1),
      cashier: text.min(1),
    })
    .optional(),
  kind: z.enum(["sale", "purchase"]),
  customer_id: number.int().positive().nullable().default(null),
  supplier_id: number.int().positive().nullable().default(null),
  reference: text.default(""),
  discount_percent: number.max(100).default(0),
  round_off: z.coerce.number().finite().min(-1000).max(1000).default(0),
  return_bill_number: text.default(""),
  bill_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  due_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .default(null),
  remarks: text.default(""),
  with_gst: z.boolean().default(true),
  idempotency_key: z.string().uuid(),
  items: z
    .array(
      z.object({
        product_id: number.int().positive(),
        quantity: number.int().positive().max(100000),
        price: number.optional(),
        discount: number.default(0),
        gst_rate: number.max(100).optional(),
      }),
    )
    .min(1)
    .max(200),
  payments: z
    .array(
      z.object({
        amount: number.positive(),
        method,
        reference: text.default(""),
      }),
    )
    .max(10)
    .default([]),
});
