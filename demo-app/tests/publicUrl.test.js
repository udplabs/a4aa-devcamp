import { describe, it, expect, afterEach } from "vitest";
import { requestOrigin, originForPort, mcpPort, acmePort, acmeCimdUrl } from "../server/utils/publicUrl.js";
import { acmeOrigin, acmeClientId, acmeRedirectUri, getClientMetadata, ACME_REQUESTED_SCOPE } from "../server/acme/cimd.js";

const req = (headers = {}, protocol = "http") => ({ headers: { host: "localhost:3003", ...headers }, protocol });

afterEach(() => {
  delete process.env.ACME_CIMD_URL;
  delete process.env.MCP_SERVER_PORT;
  delete process.env.ACME_SERVER_PORT;
});

describe("requestOrigin", () => {
  it("uses the Host header and request protocol", () => {
    expect(requestOrigin(req())).toBe("http://localhost:3003");
  });
  it("prefers X-Forwarded-* (Codespaces / reverse proxies)", () => {
    const r = req({ "x-forwarded-proto": "https", "x-forwarded-host": "cs-3003.app.github.dev" });
    expect(requestOrigin(r)).toBe("https://cs-3003.app.github.dev");
  });
});

describe("originForPort", () => {
  it("rewrites the port segment of a Codespaces origin", () => {
    expect(originForPort("https://my-cs-3000.app.github.dev", 3003)).toBe("https://my-cs-3003.app.github.dev");
  });
  it("ignores a trailing slash", () => {
    expect(originForPort("https://my-cs-3000.app.github.dev/", 3001)).toBe("https://my-cs-3001.app.github.dev");
  });
  it("falls back to localhost for any non-Codespaces origin", () => {
    expect(originForPort("http://localhost:3000", 3001)).toBe("http://localhost:3001");
    expect(originForPort(undefined, 3001)).toBe("http://localhost:3001");
  });
});

describe("ports", () => {
  it("has sane defaults", () => {
    expect(mcpPort()).toBe(3001);
    expect(acmePort()).toBe(3003);
  });
  it("honours env overrides as numbers", () => {
    process.env.MCP_SERVER_PORT = "4001";
    process.env.ACME_SERVER_PORT = "4003";
    expect(mcpPort()).toBe(4001);
    expect(acmePort()).toBe(4003);
  });
});

describe("Acme CIMD", () => {
  it("client_id is the CIMD URL and the document says so (Auth0 requires an exact match)", () => {
    const r = req();
    const meta = getClientMetadata(r);
    expect(meta.client_id).toBe(acmeClientId(r));
    expect(meta.client_id).toBe("http://localhost:3003/.well-known/client-metadata");
  });

  it("is a public client: no secret, PKCE-only auth_code flow", () => {
    const meta = getClientMetadata(req());
    expect(meta.token_endpoint_auth_method).toBe("none");
    expect(meta.grant_types).toEqual(["authorization_code"]);
    expect(meta).not.toHaveProperty("client_secret");
    expect(meta).not.toHaveProperty("client_secret_expires_at");
  });

  it("redirect URI is on the same origin as the CIMD URL", () => {
    const r = req({ "x-forwarded-proto": "https", "x-forwarded-host": "cs-3003.app.github.dev" });
    expect(acmeRedirectUri(r)).toBe("https://cs-3003.app.github.dev/callback");
    expect(getClientMetadata(r).redirect_uris).toEqual([acmeRedirectUri(r)]);
  });

  it("ACME_CIMD_URL overrides both client_id and origin", () => {
    process.env.ACME_CIMD_URL = "https://acme.example.com/.well-known/client-metadata";
    expect(acmeCimdUrl("http://localhost:3000")).toBe(process.env.ACME_CIMD_URL);
    expect(acmeOrigin(req())).toBe("https://acme.example.com");
    expect(acmeRedirectUri(req())).toBe("https://acme.example.com/callback");
  });

  it("stays within Auth0's CIMD URL limit (<= 120 bytes) for a long Codespace name", () => {
    const origin = "https://" + "a".repeat(60) + "-3000.app.github.dev";
    expect(acmeCimdUrl(origin).length).toBeLessThanOrEqual(120);
  });

  it("requests only scopes that exist on the MCP server", async () => {
    const { MCP_SCOPES_SUPPORTED } = await import("../server/mcp/metadata.js");
    for (const s of ACME_REQUESTED_SCOPE.split(" ")) expect(MCP_SCOPES_SUPPORTED).toContain(s);
  });
});
