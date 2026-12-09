import { describe, expect, it } from "vitest";
import { DEMO_ORG_ID } from "../src/demo-seed";
import type { TenantContext } from "../src/tenant";
import { WIDGET_URIS } from "../src/widgets";
import { sendAs } from "./helpers";

/**
 * The MCP Apps widgets (step 9), seen the way a host sees them: which tools
 * point to a screen, what the screen's resource holds, and that the tools
 * still answer in text for a host that shows no screens.
 */
const demo: TenantContext = { userId: "u_demo", orgId: DEMO_ORG_ID, role: "member", tier: "shared", requestId: "req_test" };

/** Tool name → the ui:// page it shows. */
const LINKS: Record<string, string> = {
  list_orders: WIDGET_URIS.ordersTable,
  get_sales_summary: WIDGET_URIS.salesChart,
  open_order_form: WIDGET_URIS.orderForm,
  // Step 14: the report's progress, then the report.
  generate_sales_report: WIDGET_URIS.taskStatus,
  get_report_status: WIDGET_URIS.taskStatus,
};

type Tool = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };

describe("tools point to their screens", () => {
  it("each widget tool names its ui:// resource, in the standard key and the older one", async () => {
    const { result } = await sendAs(demo, "tools/list", {});
    for (const [name, uri] of Object.entries(LINKS)) {
      const tool = result!.tools.find((t: Tool) => t.name === name) as Tool;
      expect(tool._meta?.ui?.resourceUri, name).toBe(uri);
      expect(tool._meta?.["ui/resourceUri"], name).toBe(uri);
    }
  });

  it("each description names its screen, so the model can pick table, chart or form", async () => {
    const { result } = await sendAs(demo, "tools/list", {});
    const describe = (name: string) => (result!.tools.find((t: Tool) => t.name === name) as { description: string }).description;
    expect(describe("list_orders")).toMatch(/interactive table/);
    expect(describe("get_sales_summary")).toMatch(/interactive bar chart/);
    expect(describe("open_order_form")).toMatch(/order-entry form/);
    // The word-only tool points to the screens, so "chart sales" doesn't end up there.
    expect(describe("answer_business_question")).toMatch(/get_sales_summary/);
  });

  it("no other tool claims a screen", async () => {
    const { result } = await sendAs(demo, "tools/list", {});
    const withScreens = result!.tools.filter((t: Tool) => t._meta?.ui?.resourceUri).map((t: Tool) => t.name);
    expect(withScreens.sort()).toEqual(Object.keys(LINKS).sort());
  });
});

describe("the screens are self-contained ui:// pages", () => {
  for (const uri of new Set(Object.values(LINKS))) {
    it(`${uri} is MCP Apps HTML with everything inlined`, async () => {
      const { result } = await sendAs(demo, "resources/read", { uri }, uri);
      const [page] = result!.contents;
      expect(page.mimeType).toBe("text/html;profile=mcp-app");
      expect(page.text).toMatch(/^<!doctype html>/);
      expect(page.text).toContain('<div id="root"></div>');
      // No script or stylesheet from another origin: the sandbox would block it,
      // and the page holds no data, so it is the same for every company.
      expect(page.text).not.toMatch(/<script[^>]+src=|<link[^>]+href=|https:\/\/(esm\.sh|unpkg|cdn)/);
      expect(page.text).not.toContain(DEMO_ORG_ID);
    });
  }

  it("are listed as resources", async () => {
    const { result } = await sendAs(demo, "resources/list", {});
    const uris = result!.resources.map((r: { uri: string }) => r.uri);
    for (const uri of Object.values(LINKS)) expect(uris).toContain(uri);
  });
});

describe("a host without MCP Apps still gets the answer", () => {
  it("list_orders returns its text summary and its data, as before", async () => {
    const { result } = await sendAs(demo, "tools/call", { name: "list_orders", arguments: { limit: 3 } }, "list_orders");
    expect(result!.isError).toBeFalsy();
    expect(result!.content[0].text).toMatch(/order/i);
    expect(result!.structuredContent.orders).toHaveLength(3);
  });
});

describe("open_order_form (the order form's data)", () => {
  const empty: TenantContext = { userId: "u_empty", orgId: `org_empty_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };

  it("lists the caller's own customers and products, with catalog prices and create_order's limits", async () => {
    const { result } = await sendAs(demo, "tools/call", { name: "open_order_form", arguments: {} }, "open_order_form");
    expect(result!.isError).toBeFalsy();
    const options = result!.structuredContent;
    expect(options.customers.length).toBeGreaterThan(0);
    expect(options.products.length).toBeGreaterThan(0);
    expect(options.products[0].list_price).toBeGreaterThan(0);
    expect(options).toMatchObject({ max_lines: 20, max_quantity: 1000, truncated: false });
    expect(result!.content[0].text).toMatch(/form/i);
  });

  it("shows another company nothing of the demo company's", async () => {
    const { result } = await sendAs(empty, "tools/call", { name: "open_order_form", arguments: {} }, "open_order_form");
    expect(result!.structuredContent).toMatchObject({ customers: [], products: [] });
  });

  it("takes no company id", async () => {
    const body = await sendAs(demo, "tools/call", { name: "open_order_form", arguments: { org_id: "org_other" } }, "open_order_form");
    const refused = body.error !== undefined || body.result?.isError === true;
    expect(refused).toBe(true);
  });
});

describe("the text answer follows what the client can show", () => {
  // A client that renders MCP Apps lists the UI extension in the capabilities
  // every 2026-07-28 request carries in its _meta.
  const withScreens = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": {} } } };

  it("list_orders: a short summary when the table is on screen, every row otherwise, the same data both times", async () => {
    const args = { name: "list_orders", arguments: { limit: 10 } };
    const plain = (await sendAs(demo, "tools/call", args, "list_orders")).result!;
    const screen = (await sendAs(demo, "tools/call", args, "list_orders", withScreens)).result!;
    expect(plain.content[0].text.split("\n").length).toBeGreaterThan(10);
    expect(screen.content[0].text).toMatch(/orders table is on screen/);
    expect(screen.content[0].text).toMatch(/Don't list the orders again/);
    expect(screen.content[0].text.split("\n").length).toBeLessThanOrEqual(3);
    expect(screen.structuredContent).toEqual(plain.structuredContent);
  });

  it("get_sales_summary: the totals and extremes when the chart is on screen", async () => {
    const args = { name: "get_sales_summary", arguments: { group_by: "month" } };
    const plain = (await sendAs(demo, "tools/call", args, "get_sales_summary")).result!;
    const screen = (await sendAs(demo, "tools/call", args, "get_sales_summary", withScreens)).result!;
    expect(screen.content[0].text).toMatch(/sales chart is on screen/);
    expect(screen.content[0].text).toMatch(/Highest: .+Lowest shown: /);
    expect(screen.content[0].text.length).toBeLessThan(plain.content[0].text.length);
    expect(screen.structuredContent).toEqual(plain.structuredContent);
  });
});

describe("look_up_ids (ids without a screen)", () => {
  const other: TenantContext = { userId: "u_other", orgId: `org_other_${crypto.randomUUID().slice(0, 8)}`, role: "admin", tier: "shared", requestId: "req_test" };
  const call = (who: TenantContext, args: Record<string, unknown>) => sendAs(who, "tools/call", { name: "look_up_ids", arguments: args }, "look_up_ids");

  it("finds a customer and a product by part of the name, and a product by its code", async () => {
    const { result } = await call(demo, { customer: "al-noor", product: "basmati" });
    expect(result!.structuredContent.customers.map((c: { name: string }) => c.name)).toContain("Al-Noor Mart");
    expect(result!.structuredContent.products[0]).toMatchObject({ name: "Basmati Rice 5kg", sku: "SR-1001", list_price: 1850 });
    expect(result!.content[0].text).toMatch(/customer_id \d+/);
    const byCode = (await call(demo, { product: "sr-1001" })).result!;
    expect(byCode.structuredContent.products.map((p: { name: string }) => p.name)).toEqual(["Basmati Rice 5kg"]);
  });

  it("treats % and _ as plain characters, not wildcards", async () => {
    const { result } = await call(demo, { customer: "%%", product: "__" });
    expect(result!.structuredContent).toEqual({ customers: [], products: [] });
  });

  it("needs a name, and finds nothing of the demo company for another company", async () => {
    expect((await call(demo, {})).result?.isError ?? (await call(demo, {})).error !== undefined).toBe(true);
    const { result } = await call(other, { customer: "Mart", product: "Rice" });
    expect(result!.structuredContent).toEqual({ customers: [], products: [] });
  });
});
