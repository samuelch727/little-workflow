import { z } from "zod";

const lineSchema = z.object({ description: z.string(), quantity: z.number(), amount: z.number() });
export const invoiceSchema = z.object({
  supplier: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: z.string(),
  currency: z.string(),
  net: z.number(),
  tax: z.number(),
  total: z.number(),
  poNumber: z.string(),
  lines: z.array(lineSchema),
});
export const resultSchema = z.object({
  record: invoiceSchema,
  status: z.enum(["booked", "needs_review"]),
  reasons: z.array(z.string()),
});
export type Invoice = z.infer<typeof invoiceSchema>;
export type IntakeResult = z.infer<typeof resultSchema>;
export type Supplier = { name: string; country: string };
export type PurchaseOrder = { number: string; supplier: string; currency: string; open: boolean; remaining: number };
export type LedgerEntry = Pick<Invoice, "invoiceNumber" | "poNumber" | "total">;
export type Accounts = { suppliers: Supplier[]; orders: PurchaseOrder[]; ledger: LedgerEntry[] };

export function cents(value: number): number {
  const scaled = value * 100;
  const rounded = Math.round(scaled);
  return value >= 0 && Number.isSafeInteger(rounded) && Math.abs(scaled - rounded) < 1e-6 ? rounded : NaN;
}

export function day(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return NaN;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(value + "T")
    ? instant.getTime()
    : NaN;
}

export function validate(record: Invoice, { suppliers, orders, ledger }: Accounts): IntakeResult {
  const reasons: string[] = [];
  const order = orders.find(row => row.number === record.poNumber);
  if (!suppliers.some(row => row.name === record.supplier)) reasons.push("unknown_supplier");
  if (!order) reasons.push("unknown_purchase_order");
  if (order && !order.open) reasons.push("closed_purchase_order");
  if (order && order.supplier !== record.supplier) reasons.push("purchase_order_supplier");
  if (order && order.currency !== record.currency) reasons.push("purchase_order_currency");
  if (!record.invoiceNumber.trim()) reasons.push("missing_invoice_number");
  if (!Number.isFinite(day(record.invoiceDate))) reasons.push("invalid_invoice_date");
  const lineTotal = record.lines.reduce((sum, line) => sum + cents(line.amount), 0);
  if (!record.lines.length || record.lines.some(line => !line.description.trim() || !Number.isSafeInteger(line.quantity) || line.quantity <= 0)) {
    reasons.push("invalid_invoice_lines");
  }
  if (lineTotal !== cents(record.net)) reasons.push("lines_do_not_match_net");
  const total = cents(record.total);
  if (cents(record.net) + cents(record.tax) !== total) reasons.push("net_and_tax_do_not_match_total");
  const used = ledger.filter(row => row.poNumber === record.poNumber).reduce((sum, row) => sum + cents(row.total), 0);
  if (order && total > cents(order.remaining) - used) reasons.push("purchase_order_budget");
  if (ledger.some(row => row.invoiceNumber === record.invoiceNumber)) reasons.push("duplicate_invoice");
  return { record, status: reasons.length ? "needs_review" : "booked", reasons };
}
