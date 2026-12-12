// Serves the widget test host (widgets/test-host/) on this machine only.
//
//   pnpm widgets:host        # builds the widgets first, then prints the address
//
// Open http://127.0.0.1:8790/?widget=orders-table (or sales-chart, order-form, task-status),
// adding &theme=dark and &scenario=empty|error|loading|callback-error to check
// each state. The log under the widget shows every message the widget sends.
import { createServer } from "node:http";
import path from "node:path";
import { build } from "esbuild";

const ROOT = path.join(import.meta.dirname, "..");
const PORT = Number(process.env.WIDGET_HOST_PORT ?? 8790);
// The built pages, as string constants (pnpm build:widgets).
const pages: Record<string, string> = await import(path.join(ROOT, "dist", "widgets", "widgets.ts"));

const host = await build({
  entryPoints: [path.join(ROOT, "widgets", "test-host", "host.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "browser",
  target: "es2022",
  logLevel: "warning",
});
const hostJs = host.outputFiles[0]!.text;

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Stockroom widget test host</title>
<style>
  :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
  body { max-width: 760px; margin: 2rem auto; padding: 0 1rem; }
  :root[data-theme="dark"] body { background: #111113; color: #eee; }
  iframe { width: 100%; height: 320px; border: 1px solid #8884; border-radius: 12px; background: transparent; }
  #log { white-space: pre-wrap; font: 12px ui-monospace, monospace; opacity: 0.8; }
  nav a { margin-right: 0.8rem; }
</style></head>
<body>
<nav>
  <a href="?widget=orders-table">Orders table</a><a href="?widget=sales-chart">Sales chart</a><a href="?widget=order-form">Order form</a><a href="?widget=task-status">Report task</a>
  · <a href="?widget=orders-table&theme=dark">dark</a><a href="?widget=sales-chart&scenario=error">error</a><a href="?widget=orders-table&scenario=empty">empty</a>
</nav>
<h1>Widget test host</h1>
<div id="stage"></div>
<h2>Messages from the widget</h2>
<pre id="log"></pre>
<script type="module">${hostJs}</script>
</body></html>`;

createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const match = url.pathname.match(/^\/widget\/([a-z-]+)$/);
  if (match) {
    const html = pages[`${match[1]!.replaceAll("-", "_").toUpperCase()}_HTML`];
    res.writeHead(html ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    return res.end(html ?? "no such widget");
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(PAGE);
}).listen(PORT, "127.0.0.1", () => console.log(`Widget test host: http://127.0.0.1:${PORT}/?widget=orders-table`));
