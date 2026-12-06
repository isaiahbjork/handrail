import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { lineKey, type OrderLine, type SampleData } from "./data.ts";
import type { Store } from "./store.ts";

/**
 * Read-only MCP server over the order history and the agent's records, so Claude Desktop (or
 * any MCP client) can answer "which of Acme's orders are late?". It opens the database
 * read-only and has no tool that writes.
 */
export function createOrdersServer(data: SampleData, store: Store, asOf: string): McpServer {
  const server = new McpServer({ name: "handrail-orders", version: "0.1.0" });
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  const isLate = (o: OrderLine) =>
    o.promised < asOf &&
    o.status !== "cancelled" &&
    (!o.received || o.received >= asOf) &&
    !(o.cancelled && o.cancelled < asOf);
  const statusAsOf = (o: OrderLine) =>
    o.cancelled && o.cancelled < asOf
      ? "cancelled"
      : o.received && o.received < asOf
        ? "received"
        : isLate(o)
          ? "late"
          : "open";
  const summary = (o: OrderLine) => ({
    line: lineKey(o),
    supplier: data.supplier(o.supplier_id).name,
    sku: o.sku,
    description: o.description,
    qty: `${o.qty} ${o.uom}`,
    customer: o.customer,
    sales_order: o.sales_order,
    promised: o.promised,
    status: statusAsOf(o),
    ...(isLate(o) ? { days_late: daysBetween(o.promised, asOf), supplier_update: store.describe(o) } : {}),
  });
  const json = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
  });

  server.registerTool(
    "orders_search",
    {
      title: "Search purchase-order lines",
      description: `Search purchase-order lines by text (PO, SKU, description), customer, supplier or status. Status is as of ${asOf}.`,
      inputSchema: {
        query: z.string().optional().describe("Matches PO number, SKU or description"),
        customer: z.string().optional(),
        supplier: z.string().optional(),
        status: z.enum(["open", "late", "received", "cancelled"]).optional(),
        limit: z.number().int().min(1).max(200).default(25),
      },
      annotations: readOnly,
    },
    async ({ query, customer, supplier, status, limit }) => {
      const q = query?.toLowerCase();
      const rows = data.orders.filter(
        (o) =>
          (!q || `${o.po} ${o.sku} ${o.description}`.toLowerCase().includes(q)) &&
          (!customer || o.customer.toLowerCase().includes(customer.toLowerCase())) &&
          (!supplier ||
            data.supplier(o.supplier_id).name.toLowerCase().includes(supplier.toLowerCase()) ||
            o.supplier_id === supplier.toUpperCase()) &&
          (!status || statusAsOf(o) === status),
      );
      return json({ as_of: asOf, total: rows.length, lines: rows.slice(0, limit).map(summary) });
    },
  );

  server.registerTool(
    "orders_late_for_customer",
    {
      title: "Late lines for a customer",
      description: `Purchase-order lines feeding a customer's orders that are past their promised date as of ${asOf}, with the latest supplier update.`,
      inputSchema: { customer: z.string().describe("Customer name or part of it, e.g. Acme") },
      annotations: readOnly,
    },
    async ({ customer }) => {
      const matches = [...new Set(data.orders.map((o) => o.customer))].filter((c) =>
        c.toLowerCase().includes(customer.toLowerCase()),
      );
      if (matches.length === 0)
        return { ...json({ error: `No customer matches "${customer}".` }), isError: true };
      const late = data.orders
        .filter((o) => matches.includes(o.customer) && isLate(o))
        .sort((a, b) => a.promised.localeCompare(b.promised));
      return json({ as_of: asOf, customers: matches, late_lines: late.map(summary) });
    },
  );

  server.registerTool(
    "orders_line_history",
    {
      title: "History of one PO line",
      description:
        "Everything known about one purchase-order line: dates, follow-ups sent, supplier replies recorded (with the quoted sentence) and flags.",
      inputSchema: {
        line: z
          .string()
          .regex(/^PO-\d+\/\d+$/)
          .describe("PO and line, e.g. PO-10412/2"),
      },
      annotations: readOnly,
    },
    async ({ line }) => {
      const [po, ln] = line.split("/") as [string, string];
      const order = data.orders.find((o) => o.po === po && o.line === Number(ln));
      if (!order) return { ...json({ error: `No line ${line} in the order history.` }), isError: true };
      const at = { po, line: Number(ln) };
      return json({
        as_of: asOf,
        line: summary(order),
        ordered: order.ordered,
        received: order.received || null,
        follow_ups: store
          .chases(at)
          .filter((c) => c.day <= asOf)
          .map((c) => ({ day: c.day, message_id: c.message_id })),
        supplier_updates: store
          .events(at)
          .filter((e) => e.day <= asOf)
          .map((e) => ({
            day: e.day,
            status: store.describeEvent(e),
            quote: e.quote,
            message_id: e.message_id,
          })),
        flags: store
          .flags()
          .filter((f) => f.po === po && f.line === Number(ln) && f.day <= asOf)
          .map((f) => ({ day: f.day, why: f.why })),
      });
    },
  );

  return server;
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}
