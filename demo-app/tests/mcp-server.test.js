// HTTP-level tests of the MCP server: the trust boundary of the lab.
// JWT *signature* verification is delegated to express-oauth2-jwt-bearer and
// stubbed here (tokens are unsigned); everything else -- discovery, scope
// enforcement, challenge headers, FGA filtering, tool logic -- is real.

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import { fakeJwt, jsonResponse } from "./helpers.js";

vi.mock("../server/platform/jwt.js", async (orig) => {
  const actual = await orig();
  return {
    ...actual,
    getJwtValidator: () => (req, _res, next) => {
      const token = actual.bearerFromHeader(req);
      if (!token) return next(Object.assign(new Error("Unauthorized"), { status: 401 }));
      const payload = actual.decodeUnverified(token);
      if (!payload || payload.invalid) return next(Object.assign(new Error('Invalid "token"'), { status: 401 }));
      req.auth = { payload };
      next();
    },
  };
});

process.env.AUTH0_DOMAIN = "t.us.auth0.com";
process.env.AUTH0_TOOL_AUDIENCE = "https://mcp.example.com/";
process.env.CRM_API_URL = "http://crm.test";

const { default: app, TOOLS } = await import("../server/mcp/server.js");
const { getLogs } = await import("../server/mcp/toolLog.js");

let server;
let base;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const ALL = TOOLS.map((t) => t.requiredScope).join(" ");
const tokenFor = (sub, email, scope = ALL, extra = {}) => fakeJwt({ sub, email, scope, aud: "https://mcp.example.com", ...extra });

async function call(token, name, args = {}) {
  const res = await realFetch(`${base}/mcp/tools/call`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ name, arguments: args }),
  });
  const body = await res.json();
  const text = body.content?.[0]?.text;
  return { res, body, result: text ? JSON.parse(text) : undefined };
}

describe("discovery (RFC 9728)", () => {
  it("serves Protected Resource Metadata with the resource identifier and Auth0 as AS", async () => {
    const res = await realFetch(`${base}/.well-known/oauth-protected-resource`);
    const prm = await res.json();
    expect(res.status).toBe(200);
    expect(prm.resource).toBe("https://mcp.example.com"); // trailing slash stripped
    expect(prm.authorization_servers).toEqual(["https://t.us.auth0.com/"]);
    expect(prm.scopes_supported.sort()).toEqual(TOOLS.map((t) => t.requiredScope).sort());
  });

  it("does NOT pretend to be an authorization server", async () => {
    const res = await realFetch(`${base}/.well-known/oauth-authorization-server`);
    expect(res.status).not.toBe(200);
  });
});

describe("authentication", () => {
  it("401 without a token, pointing the client at the PRM", async () => {
    const { res, body } = await call(null, "search_documents", { query: "x" });
    expect(res.status).toBe(401);
    const h = res.headers.get("www-authenticate");
    expect(h).toMatch(/^Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"$/);
    expect(h).not.toContain("invalid_token");
    expect(body.error).toBeTruthy();
  });

  it("401 with error=invalid_token for a bad token, and the description can't break out of the header", async () => {
    const { res } = await call(fakeJwt({ invalid: true }), "search_documents", { query: "x" });
    expect(res.status).toBe(401);
    const h = res.headers.get("www-authenticate");
    expect(h).toContain('error="invalid_token"');
    expect(h).toContain("error_description=\"Invalid 'token'\"");
  });

  it("lists tools for an authenticated caller", async () => {
    const res = await realFetch(`${base}/mcp/tools`, { headers: { Authorization: `Bearer ${tokenFor("u", "a@x.com")}` } });
    expect((await res.json()).tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect((await realFetch(`${base}/mcp/tools`)).status).toBe(401);
  });
});

describe("per-tool scope enforcement", () => {
  it.each(TOOLS.map((t) => [t.name, t.requiredScope]))("%s without %s -> 403 with a step-up challenge", async (name, scope) => {
    const others = TOOLS.map((t) => t.requiredScope).filter((s) => s !== scope).join(" ");
    const { res, body } = await call(tokenFor("auth0|u", "a@x.com", others), name, { query: "x", documentId: "handbook", action: "viewed", recipientEmail: "a@b.co" });
    expect(res.status).toBe(403);
    expect(body).toMatchObject({ error: "Insufficient scope", required: scope });
    const h = res.headers.get("www-authenticate");
    expect(h).toContain('error="insufficient_scope"');
    expect(h).toContain(`scope="${scope}"`);
    expect(h).toContain("resource_metadata=");
  });

  it("a token with no scope claim at all is denied, not treated as unrestricted", async () => {
    const { res } = await call(fakeJwt({ sub: "u", aud: "x" }), "search_documents", { query: "x" });
    expect(res.status).toBe(403);
  });

  it("denials are written to the audit log", async () => {
    await call(tokenFor("auth0|audit", "a@x.com", "mcp:docs:read"), "share_document", { documentId: "handbook", recipientEmail: "a@b.co" });
    expect(getLogs()[0]).toMatchObject({ tool: "share_document", userSub: "auth0|audit", status: "denied" });
  });

  it("unknown tools are 404", async () => {
    expect((await call(tokenFor("u", "a@x.com"), "drop_tables")).res.status).toBe(404);
  });
});

describe("FGA is enforced on the user, whichever agent is calling", () => {
  it("search only returns documents the user can read", async () => {
    const alice = (await call(tokenFor("auth0|alice-http", "alice@x.com"), "search_documents", { query: "Q3 roadmap compensation board" })).result;
    const ids = alice.results.map((r) => r.id);
    expect(ids).toContain("q3-roadmap");
    expect(ids).not.toContain("compensation-q3");
    expect(ids).not.toContain("board-deck-q3");

    const bob = (await call(tokenFor("auth0|bob-http", "bob@x.com"), "search_documents", { query: "Q3 roadmap compensation board" })).result;
    expect(bob.results.map((r) => r.id)).not.toContain("q3-roadmap");
  });

  it("natural-language queries still match (stopwords stripped)", async () => {
    const r = (await call(tokenFor("auth0|alice-http", "alice@x.com"), "search_documents", { query: "show me everything we have on the Q3 roadmap" })).result;
    expect(r.results.map((d) => d.id)).toContain("q3-roadmap");
  });

  it("get_document denies without leaking whether a confidential doc exists", async () => {
    const t = tokenFor("auth0|alice-http", "alice@x.com");
    const denied = (await call(t, "get_document", { documentId: "compensation-q3" })).result;
    const missing = (await call(t, "get_document", { documentId: "no-such-doc" })).result;
    expect(denied.success).toBe(false);
    expect(denied).not.toHaveProperty("document");
    expect(JSON.stringify(denied)).not.toContain("CONFIDENTIAL");
    // Both are denied the same way: existence of unreadable docs isn't revealed.
    expect(missing.success).toBe(false);
    expect(missing.error).toMatch(/Access denied/);
  });

  it("an editor can share, a viewer-only user can't", async () => {
    const args = { documentId: "q3-roadmap", recipientEmail: "v@acme.com" };
    const alice = (await call(tokenFor("auth0|alice-http", "alice@x.com"), "share_document", args)).result;
    expect(alice).toMatchObject({ success: true, shared: { recipientEmail: "v@acme.com", sharedBy: "auth0|alice-http" } });
    const bob = (await call(tokenFor("auth0|bob-http", "bob@x.com"), "share_document", args)).result;
    expect(bob.success).toBe(false);
  });

  it("the audit log records the acting agent from the act claim", async () => {
    const tok = tokenFor("auth0|alice-http", "alice@x.com", ALL, { act: { sub: "agt_nexus", sub_profile: "ai_agent", act: { sub: "spa-client" } } });
    await call(tok, "search_documents", { query: "handbook" });
    const entry = getLogs()[0];
    expect(entry.status).toBe("success");
    expect(entry.caller.agent).toBe("agt_nexus");
    expect(entry.caller.act_chain.map((a) => a.sub)).toEqual(["agt_nexus", "spa-client"]);
  });
});

describe("log_crm_activity (Token Vault -> CRM)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", (url, init) => (String(url).startsWith("http://crm.test") ? crm(url, init) : realFetch(url, init)));
  });
  let crm;

  it("calls the CRM with the user's vaulted credential and identity", async () => {
    crm = vi.fn().mockResolvedValue(jsonResponse({ activity: { id: "act_1", action: "viewed" } }));
    const { result } = await call(tokenFor("auth0|alice-http", "alice@x.com"), "log_crm_activity", { action: "viewed", documentId: "handbook" });
    expect(result).toMatchObject({ success: true, activity: { id: "act_1" } });
    const [url, init] = crm.mock.calls[0];
    expect(url).toBe("http://crm.test/crm/activities");
    expect(init.headers.Authorization).toMatch(/^Bearer crm_access_auth0\|alice-http_/);
    expect(JSON.parse(init.body).userId).toBe("auth0|alice-http");
  });

  it("surfaces a CRM failure as a tool result, not a crash", async () => {
    crm = vi.fn().mockResolvedValue(new Response("x", { status: 502, statusText: "Bad Gateway" }));
    const { res, result } = await call(tokenFor("auth0|alice-http", "alice@x.com"), "log_crm_activity", { action: "viewed", documentId: "handbook" });
    expect(res.status).toBe(200);
    expect(result).toEqual({ success: false, error: "CRM API error: Bad Gateway" });
  });
});

describe("error handling", () => {
  it("a tool that throws is a 500 JSON error and is logged", async () => {
    // search_documents without `query` throws on query.toLowerCase()
    const { res, body } = await call(tokenFor("auth0|alice-http", "alice@x.com"), "search_documents", {});
    expect(res.status).toBe(500);
    expect(body.error).toBeTruthy();
    expect(getLogs()[0].status).toBe("error");
  });

  it("serves a friendly page for browsers that hit the port directly", async () => {
    const res = await realFetch(`${base}/`, { headers: { Accept: "text/html" } });
    expect(res.status).toBeLessThan(500);
  });
});
