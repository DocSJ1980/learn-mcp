import { getUiCapability, RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
// Built by scripts/build-widgets.ts from widgets/*.tsx (pnpm build:widgets).
import { ORDER_FORM_HTML, ORDERS_TABLE_HTML, SALES_CHART_HTML, TASK_STATUS_HTML } from "../dist/widgets/widgets.ts";

/**
 * The MCP Apps screens (book chapter 20): four fixed widgets, each a ui://
 * resource holding one self-contained HTML page. A tool points to its screen
 * with _meta.ui.resourceUri (registerAppTool in server.ts); a host that renders
 * MCP Apps fetches the page and shows it with the tool's result, and a host
 * that doesn't simply shows the tool's text answer, which every tool still
 * returns (lesson 20.9).
 *
 * The pages are the same for every company: they hold no data. The data comes
 * only from tool results, which the server scopes to the caller's company.
 * They declare no content-security-policy domains, so the host's default
 * (block every outside origin) stands: a widget reaches the server only by
 * calling a tool through the host.
 */

export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  taskStatus: "ui://stockroom/task-status.html",
} as const;

const WIDGETS = [
  {
    uri: WIDGET_URIS.ordersTable,
    name: "Orders table",
    description: "Orders table: one page of the company's orders (id, date, customer, city, items, units, total in PKR) with Previous and Next page buttons. Shown with list_orders when the user wants to see or browse orders.",
    html: ORDERS_TABLE_HTML,
  },
  {
    uri: WIDGET_URIS.salesChart,
    name: "Sales chart",
    description: "Sales chart: revenue as bars by month, product or customer, with buttons to switch the grouping and the totals for the range. Shown with get_sales_summary when the user wants a trend, comparison or chart.",
    html: SALES_CHART_HTML,
  },
  {
    uri: WIDGET_URIS.orderForm,
    name: "Order form",
    description: "Order form: pick a customer, products and quantities, then Record calls create_order. Shown with open_order_form when the user wants to enter an order themselves.",
    html: ORDER_FORM_HTML,
  },
  {
    uri: WIDGET_URIS.taskStatus,
    name: "Report task status",
    description: "Report task status: a sales report built in the background, with a progress bar, the step it is on and the pages read, then the finished report (revenue, orders, best month, top product and customer, revenue by month). Shown with generate_sales_report and get_report_status.",
    html: TASK_STATUS_HTML,
  },
];

/** Registers every widget page as a ui:// resource on this request's server. */
export function registerWidgets(server: McpServer) {
  for (const widget of WIDGETS) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}

/**
 * Whether the client that sent this request renders MCP Apps screens: a client
 * with MCP Apps lists the UI extension in its capabilities (getUiCapability
 * reads capabilities.extensions["io.modelcontextprotocol/ui"]). In the
 * 2026-07-28 protocol the capabilities come with every request, and the SDK
 * hands them to the server built for it. Unknown means no: the tool then
 * answers with its full text, which is always safe.
 */
export function clientShowsWidgets(server: McpServer): boolean {
  return getUiCapability(server.server.getClientCapabilities()) !== undefined;
}
