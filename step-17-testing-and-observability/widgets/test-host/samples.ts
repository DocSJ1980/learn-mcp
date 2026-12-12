// Sample tool results for the test host, in the shapes the real tools return
// (checked against src/sales-schemas.ts below). Names and prices are the demo
// company's, which is fictional. A hostile customer name is included on
// purpose: the widgets must show it as text (lesson 20.7).
import type { CallToolResult } from "@modelcontextprotocol/server";
import { CreatedOrder, OrderFormOptions, OrdersPage, SalesSummary } from "../../src/sales-schemas";

export type Scenario = "data" | "empty" | "error" | "loading" | "callback-error";

type Sample = {
  tool: string;
  first: (scenario: Scenario) => CallToolResult;
  callBack: (name: string, args: Record<string, unknown>, scenario: Scenario) => CallToolResult;
};

const ok = (text: string, structured: Record<string, unknown>): CallToolResult => ({ content: [{ type: "text", text }], structuredContent: structured });
const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const DB_DOWN = "The sales database did not respond (it may be waking up). Nothing was changed. Try the same call again in a few seconds.";

const CUSTOMERS = [
  { customer_id: 1, name: "Peshawar Traders", city: "Peshawar" },
  { customer_id: 11, name: "Sialkot Corner Shop", city: "Sialkot" },
  { customer_id: 7, name: "Al-Noor Mart", city: "Islamabad" },
  { customer_id: 6, name: "Multan Grocers", city: "Multan" },
  { customer_id: 4, name: "Karachi Foods", city: "Karachi" },
  { customer_id: 99, name: '<img src=x onerror="alert(1)"> Test Store', city: "Lahore" },
];
const PRODUCTS = [
  { product_id: 1, name: "Basmati Rice 5kg", list_price: 1850 },
  { product_id: 2, name: "Black Tea 950g", list_price: 1150 },
  { product_id: 3, name: "Chickpeas 1kg", list_price: 340 },
  { product_id: 4, name: "Cooking Oil 1L", list_price: 680 },
  { product_id: 5, name: "Desi Ghee 1kg", list_price: 2100 },
];

function ordersPage(start: number, cursor: string | null): OrdersPage {
  const orders = Array.from({ length: 5 }, (_, i) => {
    const n = start - i;
    const c = CUSTOMERS[n % CUSTOMERS.length]!;
    return { order_id: `SO-${n}`, order_date: `2025-12-${String(31 - (start - n) - (cursor ? 5 : 0)).padStart(2, "0")}`, customer_id: c.customer_id, customer: c.name, city: c.city, items: 1 + (n % 4), units: 3 + (n % 17), total: 4_500 + (n % 9) * 3_250 };
  });
  return OrdersPage.parse({ orders, total_matching: 10, next_cursor: cursor, filters: { from: null, to: null, customer_id: null, product_id: null } });
}

const MONTHS = ["2025-12", "2025-11", "2025-10", "2025-09", "2025-08", "2025-07"];
function summary(group: "month" | "product" | "customer"): SalesSummary {
  const labels = group === "month" ? MONTHS : group === "product" ? PRODUCTS.map((p) => p.name) : CUSTOMERS.slice(0, 5).map((c) => c.name);
  const rows = labels.map((label, i) => ({ label, id: group === "month" ? null : i + 1, orders: 40 - i * 3, units: 400 - i * 25, revenue: 920_000 - i * 95_000 + (i % 2) * 40_000 }));
  return SalesSummary.parse({ group_by: group, from: "2025-07-01", to: "2025-12-31", rows, others: group === "month" ? null : { groups: 7, units: 310, revenue: 640_000 }, total: { orders: 214, units: 2_150, revenue: 5_382_260 } });
}

/** A report being built: each call-back is one step further, until it is ready (step 14). */
let reportCalls = 0;
function report(stage: number): Record<string, unknown> {
  const months = Array.from({ length: 12 }, (_, i) => ({ year: 2025, month: i + 1, revenue: 300_000 + i * 35_000 + (i % 3) * 20_000, orders: 20 + i }));
  const base = { report_id: "rpt_0f3c9a1b2d4e5f60718293a4b5c6d7e8", year: 2025, period: { from: "2025-01", to: "2025-12" }, started_at: "2026-12-09T08:00:00.000Z", approved_at: null, published_at: null, reason: null, confirmation: null, next: "" };
  if (stage < 3) {
    return { ...base, status: "running", current_step: `read orders page ${stage + 1} of 3`, progress: { pages_done: stage + 1, pages_total: 3, orders_total: 456, percent: Math.round(((stage + 1) / 3) * 90) }, summary: null };
  }
  return {
    ...base,
    status: "awaiting_approval",
    current_step: "waiting for an admin to approve",
    progress: { pages_done: 3, pages_total: 3, orders_total: 456, percent: 100 },
    summary: {
      revenue: 5_382_260,
      orders: 304,
      best_month: months[11],
      top_product: { product_id: 5, name: "Desi Ghee 1kg", revenue: 1_150_000, quantity: 548 },
      top_customer: { customer_id: 1, name: "Peshawar Traders", revenue: 980_000, orders: 41 },
      months,
    },
  };
}

export const SAMPLES: Record<string, Sample> = {
  "task-status": {
    tool: "generate_sales_report",
    first: (scenario) => {
      reportCalls = 0;
      return scenario === "error" ? fail(DB_DOWN) : ok("Report started.", report(0));
    },
    callBack: (_name, _args, scenario) => (scenario === "callback-error" ? fail(DB_DOWN) : ok("Report status.", report(++reportCalls))),
  },
  "orders-table": {
    tool: "list_orders",
    first: (scenario) =>
      scenario === "error"
        ? fail(DB_DOWN)
        : scenario === "empty"
          ? ok("No orders match.", OrdersPage.parse({ orders: [], total_matching: 0, next_cursor: null, filters: { from: "2030-01-01", to: null, customer_id: null, product_id: null } }))
          : ok("10 orders; showing 5.", ordersPage(1299, "next-page-cursor")),
    callBack: (_name, _args, scenario) => (scenario === "callback-error" ? fail(DB_DOWN) : ok("Orders 6 to 10.", ordersPage(1294, null))),
  },
  "sales-chart": {
    tool: "get_sales_summary",
    first: (scenario) =>
      scenario === "error"
        ? fail(DB_DOWN)
        : scenario === "empty"
          ? ok("No sales.", SalesSummary.parse({ group_by: "month", from: "2030-01-01", to: null, rows: [], others: null, total: { orders: 0, units: 0, revenue: 0 } }))
          : ok("Sales by month.", summary("month")),
    callBack: (_name, args, scenario) => (scenario === "callback-error" ? fail(DB_DOWN) : ok(`Sales by ${String(args.group_by)}.`, summary(args.group_by as "month"))),
  },
  "order-form": {
    tool: "open_order_form",
    first: (scenario) =>
      scenario === "error"
        ? fail(DB_DOWN)
        : ok("The order form is open.", OrderFormOptions.parse({ customers: scenario === "empty" ? [] : CUSTOMERS, products: scenario === "empty" ? [] : PRODUCTS, truncated: false, max_lines: 20, max_quantity: 1000 })),
    callBack: (_name, args, scenario) => {
      if (scenario === "callback-error") return fail("No customer #99 in your company. Get customer ids from get_sales_summary (group_by customer).");
      const items = args.items as { product_id: number; quantity: number }[];
      const lines = items.map((item) => {
        const p = PRODUCTS.find((x) => x.product_id === item.product_id)!;
        return { product_id: p.product_id, product: p.name, quantity: item.quantity, unit_price: p.list_price, line_total: p.list_price * item.quantity };
      });
      const customer = CUSTOMERS.find((c) => c.customer_id === args.customer_id)!;
      return ok(
        "Recorded order SO-1300.",
        CreatedOrder.parse({ order_id: "SO-1300", order_date: "2026-12-07", customer_id: customer.customer_id, customer: customer.name, lines, units: lines.reduce((s, l) => s + l.quantity, 0), total: lines.reduce((s, l) => s + l.line_total, 0) }),
      );
    },
  },
};
