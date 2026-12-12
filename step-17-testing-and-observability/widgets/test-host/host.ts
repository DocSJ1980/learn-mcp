// A minimal MCP Apps host for testing the widgets on their own, before Claude
// or ChatGPT (MCP Apps field guide F1, "Testing a page"). It does what a real
// host does with standard ext-apps APIs: put the widget in a sandboxed iframe,
// connect an AppBridge over postMessage, send the theme and a tool result, and
// answer the widget's tool calls. Here the answers are sample results from
// samples.ts, not the real server, so every state (data, empty, error, a
// call-back, a failed call-back) can be checked in a normal browser tab.
//
// Served by scripts/widget-host.ts: pnpm widgets:host, then open the address it prints.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import { SAMPLES, type Scenario } from "./samples";

const params = new URLSearchParams(location.search);
const widget = params.get("widget") ?? "orders-table";
const scenario = (params.get("scenario") ?? "data") as Scenario;
const theme = params.get("theme") === "dark" ? "dark" : "light";

const log = document.getElementById("log")!;
const note = (line: string) => {
  log.textContent += `${new Date().toLocaleTimeString()}  ${line}\n`;
};

document.documentElement.dataset.theme = theme;
const frame = document.createElement("iframe");
// The same sandbox a host uses: scripts, but no same-origin access, popups or navigation.
frame.setAttribute("sandbox", "allow-scripts allow-forms");
frame.title = `${widget} widget`;
document.getElementById("stage")!.append(frame);

const html = await (await fetch(`/widget/${widget}`)).text();
const sample = SAMPLES[widget];
if (!sample) throw new Error(`No samples for ${widget}`);

const bridge = new AppBridge(null, { name: "stockroom-test-host", version: "0.9.0" }, { serverTools: {}, updateModelContext: { text: {} }, message: { text: {} } });
bridge.oninitialized = async () => {
  note("widget connected");
  bridge.setHostContext({ theme, displayMode: "inline" });
  if (scenario === "loading") return note("no tool result sent (loading state)");
  await bridge.sendToolResult(sample.first(scenario));
  note(`sent the ${sample.tool} result (${scenario})`);
};
bridge.oncalltool = async (call) => {
  note(`widget called ${call.name} ${JSON.stringify(call.arguments)}`);
  return sample.callBack(call.name, (call.arguments ?? {}) as Record<string, unknown>, scenario);
};
bridge.onupdatemodelcontext = async (update) => {
  note(`model context updated: ${JSON.stringify(update.content).slice(0, 160)}`);
  return {};
};
bridge.onmessage = async (message) => {
  note(`widget sent a chat message: ${JSON.stringify(message.content).slice(0, 160)}`);
  return {};
};
bridge.onsizechange = ({ height }) => {
  if (height) frame.style.height = `${height}px`;
};

frame.srcdoc = html;
await new Promise((resolve) => frame.addEventListener("load", resolve, { once: true }));
await bridge.connect(new PostMessageTransport(frame.contentWindow!, frame.contentWindow!));
