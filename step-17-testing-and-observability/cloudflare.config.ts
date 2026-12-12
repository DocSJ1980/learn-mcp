import { bindings, defineConfig, exports, triggers } from "cf/config";

// Step 16's Worker, configured for the Cloudflare CLI (cf 1.0), converted from
// step 15's wrangler.jsonc with `cf migrate`. cf builds it with Vite and the
// Cloudflare Vite plugin 2.0 (vite.config.ts).
//
// - D1 migrations live in migrations/ and are applied with
//   `cf d1 migrations apply <database id> --dir migrations --local` (then without --local).
// - The skill's SKILL.md is imported with Vite's `?raw` suffix (src/skills.ts),
//   which replaces Wrangler's "Text" rule for *.md files.
// - compatibilityDate is the newest date the pinned runtime (workerd 1.20261207.1)
//   accepts; today's UTC date is rejected until the runtime catches up.

export default defineConfig({
	accountId: "ff5951fda4b631ff0027099f30c22e42",
	worker: {
		name: "learn-mcp-step-17",
		compatibilityDate: "2026-12-12",
		entrypoint: "src/index.ts",
		// Step 17: Workers Logs (every console.log line, JSON fields indexed) and
		// traces (automatic spans for fetch and bindings, plus the custom spans in
		// src/observability.ts), both kept by Cloudflare so they can be queried
		// with `cf o11y telemetry query` and in the dashboard. Sampling is 100%:
		// at this traffic it costs nothing and every call can be found.
		observability: {
			enabled: true,
			logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
			traces: { enabled: true, headSamplingRate: 1 },
		},
		triggers: [
			triggers.scheduled({
				schedule: "*/10 * * * *",
			}),
			triggers.queue({
				deadLetterQueue: "learn-mcp-step-17-order-imports-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: "learn-mcp-step-17-order-imports",
				retryDelay: 30,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 3,
				name: "learn-mcp-step-17-order-imports-dlq",
				retryDelay: 60,
			}),
			triggers.queue({
				deadLetterQueue: "learn-mcp-step-17-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 1,
				maxConcurrency: 2,
				maxRetries: 3,
				name: "learn-mcp-step-17-events",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 3,
				name: "learn-mcp-step-17-events-dlq",
			}),
		],
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-17.reddotsesports.workers.dev"),
			SSO_IDP_ORIGINS: bindings.text(""),
			DEMO_MODE: bindings.text("true"),
			EMBEDDINGS: bindings.text("workers-ai"),
			DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "ee152a77-6b02-4c1b-aad2-166fa9cabe02",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "314eb67a12a44bb485d06d9e7e70d016",
			}),
			HYPERDRIVE_RETAILER: bindings.hyperdrive({
				id: "d22cc894788c479ebe156750788c63fb",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "06f3f1f243d8465eb73d9ab179196e74",
			}),
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-17-order-imports",
			}),
			EVENTS: bindings.queue({
				name: "learn-mcp-step-17-events",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-17",
				exportName: "UserState",
			}),
			SALES_REPORTS: bindings.workflow({
				name: "learn-mcp-step-17-sales-report",
				worker: "learn-mcp-step-17",
				exportName: "SalesReportWorkflow",
			}),
			AI: bindings.ai({}),
			// Step 16: at most 120 tool calls a minute per user (src/server.ts), on top of
			// the 20 writes a minute the UserState object counts exactly. The namespace is
			// any number unique in the account. Cloudflare counts per location, so it caps
			// abuse and cost rather than giving an exact count.
			CALL_LIMIT: bindings.rateLimit({
				namespace: "1017",
				simple: { limit: 120, period: 60 },
			}),
		},
		exports: {
			UserState: exports.durableObject({
				storage: "sqlite",
			}),
			SalesReportWorkflow: exports.workflow({
				name: "learn-mcp-step-17-sales-report",
			}),
		},
	},
});
