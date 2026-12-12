import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// The Cloudflare CLI (cf) builds the Worker with Vite and Cloudflare's Vite plugin 2.0,
// which reads cloudflare.config.ts. The widgets are bundled separately by
// scripts/build-widgets.ts (pnpm build:widgets) before every build.
export default defineConfig({
  plugins: [cloudflare()],
});
