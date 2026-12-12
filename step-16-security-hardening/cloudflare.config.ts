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
	accountId: "9cad0817f35f6b641a98a44121657c23",
	worker: {
		name: "learn-mcp-step-16",
		compatibilityDate: "2026-12-07",
		entrypoint: "src/index.ts",
		observability: {
			enabled: true,
		},
		triggers: [
			triggers.scheduled({
				schedule: "*/10 * * * *",
			}),
			triggers.queue({
				deadLetterQueue: "learn-mcp-step-16-order-imports-dlq",
				maxBatchSize: 5,
				maxBatchTimeout: 5,
				maxConcurrency: 2,
				maxRetries: 3,
				name: "learn-mcp-step-16-order-imports",
				retryDelay: 30,
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 3,
				name: "learn-mcp-step-16-order-imports-dlq",
				retryDelay: 60,
			}),
			triggers.queue({
				deadLetterQueue: "learn-mcp-step-16-events-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 1,
				maxConcurrency: 2,
				maxRetries: 3,
				name: "learn-mcp-step-16-events",
			}),
			triggers.queue({
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxConcurrency: 1,
				maxRetries: 3,
				name: "learn-mcp-step-16-events-dlq",
			}),
		],
		env: {
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-16.jennieaussie135-cad.workers.dev"),
			SSO_IDP_ORIGINS: bindings.text(""),
			DEMO_MODE: bindings.text("true"),
			EMBEDDINGS: bindings.text("workers-ai"),
			DB: bindings.d1({
				name: "learn-mcp-step-16-auth",
				id: "113eec26-e24d-4789-85f6-2eef65ada3be",
			}),
			HYPERDRIVE: bindings.hyperdrive({
				id: "323e60e1b9154e40bb685f8b745f7845",
			}),
			HYPERDRIVE_RETAILER: bindings.hyperdrive({
				id: "e49ba665898640cdb929f20c16650243",
			}),
			SETTINGS_CACHE: bindings.kv({
				id: "d823418c6e544365a15ef57fbd39f4cc",
			}),
			ORDER_IMPORTS: bindings.queue({
				name: "learn-mcp-step-16-order-imports",
			}),
			EVENTS: bindings.queue({
				name: "learn-mcp-step-16-events",
			}),
			USER_STATE: bindings.durableObject({
				worker: "learn-mcp-step-16",
				exportName: "UserState",
			}),
			SALES_REPORTS: bindings.workflow({
				name: "learn-mcp-step-16-sales-report",
				worker: "learn-mcp-step-16",
				exportName: "SalesReportWorkflow",
			}),
			AI: bindings.ai({}),
			// Step 16: at most 120 tool calls a minute per user (src/server.ts), on top of
			// the 20 writes a minute the UserState object counts exactly. The namespace is
			// any number unique in the account. Cloudflare counts per location, so it caps
			// abuse and cost rather than giving an exact count.
			CALL_LIMIT: bindings.rateLimit({
				namespace: "1016",
				simple: { limit: 120, period: 60 },
			}),
		},
		exports: {
			UserState: exports.durableObject({
				storage: "sqlite",
			}),
			SalesReportWorkflow: exports.workflow({
				name: "learn-mcp-step-16-sales-report",
			}),
		},
	},
});
