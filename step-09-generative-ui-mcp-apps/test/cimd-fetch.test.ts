import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSafeMetadataUrl, fetchClientMetadataResource } from "../src/cimd-fetch";

/**
 * The CIMD fetcher fetches a URL that the client chooses (its client_id), so it
 * must refuse unsafe addresses and never follow a redirect, while still letting
 * a 304 Not Modified through for the plugin's cache revalidation.
 */

const DOC = "https://client.example.com/oauth/client.json";

function stubFetch(status: number, headers: Record<string, string> = {}) {
  const spy = vi.fn(async (_url: URL | RequestInfo, _init?: RequestInit) =>
    new Response(status === 304 ? null : "{}", { status, headers }),
  );
  vi.stubGlobal("fetch", spy);
  return spy;
}

afterEach(() => vi.unstubAllGlobals());

describe("CIMD fetcher: redirects", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect`, async () => {
      stubFetch(status, { location: "https://169.254.169.254/latest/meta-data" });
      await expect(fetchClientMetadataResource(DOC)).rejects.toThrow(`(${status})`);
    });
  }

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    stubFetch(304, { etag: '"v1"' });
    const response = await fetchClientMetadataResource(DOC, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
  });

  it("returns a 200 document and never asks the runtime to follow redirects", async () => {
    const spy = stubFetch(200, { "content-type": "application/json" });
    const response = await fetchClientMetadataResource(DOC);
    expect(response.status).toBe(200);
    expect(spy.mock.calls[0]![1]).toMatchObject({ redirect: "manual", method: "GET" });
  });
});

describe("CIMD fetcher: addresses", () => {
  for (const bad of [
    "http://client.example.com/c.json",
    "https://127.0.0.1/c.json",
    "https://[::1]/c.json",
    "https://localhost/c.json",
    "https://169.254.169.254/latest",
    "https://metadata.google.internal/c.json",
    "https://client.example.com:8443/c.json",
    "https://user:pass@client.example.com/c.json",
  ]) {
    it(`refuses ${bad}`, () => {
      expect(() => assertSafeMetadataUrl(bad)).toThrow();
    });
  }

  it("accepts the real Claude and ChatGPT metadata URLs", () => {
    expect(() => assertSafeMetadataUrl("https://claude.ai/oauth/mcp-oauth-client-metadata")).not.toThrow();
    expect(() => assertSafeMetadataUrl("https://chatgpt.com/oauth/client.json")).not.toThrow();
  });
});
