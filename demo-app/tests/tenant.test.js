import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { freshImport, jsonResponse } from "./helpers.js";

describe("Tenant", () => {
  let Tenant;
  beforeEach(async () => {
    ({ Tenant } = await freshImport("../server/platform/tenant.js"));
  });
  const ENV = ["AUTH0_DOMAIN", "AUTH0_AUDIENCE", "AUTH0_TOOL_AUDIENCE", "VAULT_CONN_CRM", "DEMO_USER_BOB_ID"];
  afterEach(() => {
    vi.useRealTimers();
    for (const k of ENV) delete process.env[k];
  });

  it("builds issuer/domain from the platform bootstrap, normalising the trailing slash", () => {
    const t = new Tenant("demo1", {
      oidc_configuration: { issuer: "https://dev-x.us.auth0.com", client_id: "spa", client_secret: "s" },
      deploymentData: { mcp_audience: "agent-aud", backend_audience: "mcp-aud" },
    });
    expect(t.issuer).toBe("https://dev-x.us.auth0.com/");
    expect(t.domain).toBe("dev-x.us.auth0.com");
    expect(t.agentAudience).toBe("agent-aud");
    expect(t.mcpResource).toBe("mcp-aud");
  });

  it("falls back to env vars in single-tenant local mode", () => {
    process.env.AUTH0_DOMAIN = "local.us.auth0.com";
    process.env.AUTH0_AUDIENCE = "env-agent";
    process.env.AUTH0_TOOL_AUDIENCE = "env-mcp";
    process.env.VAULT_CONN_CRM = "crm-conn";
    process.env.DEMO_USER_BOB_ID = "auth0|bob";
    const t = new Tenant("__default__");
    expect(t.issuer).toBe("https://local.us.auth0.com/");
    expect(t.idpType).toBe("default");
    expect(t.agentAudience).toBe("env-agent");
    expect(t.mcpResource).toBe("env-mcp");
    expect(t.deploymentData.vault_connections).toEqual({ crm: "crm-conn" });
    expect(t.deploymentData.demo_users.bob).toBe("auth0|bob");
  });

  it("has an empty issuer (not 'https://undefined/') when no domain is configured", () => {
    const t = new Tenant("__default__");
    expect(t.issuer).toBe("");
  });

  it("expires after the TTL", () => {
    vi.useFakeTimers();
    const t = new Tenant("d");
    expect(t.isExpired()).toBe(false);
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    expect(t.isExpired()).toBe(true);
  });
});

describe("TenantResolver", () => {
  async function load(env = {}) {
    Object.assign(process.env, env);
    const mod = await freshImport("../server/platform/tenantResolver.js");
    return mod.tenantResolver;
  }
  afterEach(() => {
    for (const k of ["BASE_URI", "DEMO_API_APP_ID", "DEMO_API_CLIENT_ID", "DEMO_API_CLIENT_SECRET"]) delete process.env[k];
  });

  describe("extractDemoName", () => {
    it.each([
      [undefined, null],
      ["localhost:3000", null],
      ["127.0.0.1:3000", null],
    ])("%s -> %s", async (host, expected) => {
      expect((await load()).extractDemoName(host)).toBe(expected);
    });

    it("takes the label left of BASE_URI's host", async () => {
      const r = await load({ BASE_URI: "https://demo.example.com" });
      expect(r.extractDemoName("acme-demo.demo.example.com")).toBe("acme-demo");
      expect(r.extractDemoName("acme-demo.demo.example.com:443")).toBe("acme-demo");
    });

    it("treats a subdomain of localhost as a demo name", async () => {
      expect((await load()).extractDemoName("myapp.localhost:3000")).toBe("myapp");
    });

    // KNOWN BUG: hitting the base host itself (no demo subdomain) is parsed as
    // demo "demo" via the generic >2-labels fallback, which would trigger a
    // pointless bootstrap call for a demo that doesn't exist.
    it.fails("returns null for the bare base host", async () => {
      const r = await load({ BASE_URI: "https://demo.example.com" });
      expect(r.extractDemoName("demo.example.com")).toBeNull();
    });
  });

  it("local mode: resolves the env-default tenant and caches it", async () => {
    const r = await load();
    expect(r.platformEnabled).toBe(false);
    const a = await r.resolve(null);
    expect(await r.resolve(null)).toBe(a);
  });

  it("platform mode: bootstraps, caches the service token, and indexes by issuer domain", async () => {
    const r = await load({ DEMO_API_APP_ID: "app", DEMO_API_CLIENT_ID: "c", DEMO_API_CLIENT_SECRET: "s" });
    const fetchMock = vi.fn(async (url) =>
      String(url).endsWith("/oauth/token")
        ? jsonResponse({ access_token: "svc", expires_in: 3600 })
        : jsonResponse({ oidc_configuration: { issuer: "https://dev-x.us.auth0.com/", client_id: "spa" }, deploymentData: {} })
    );
    vi.stubGlobal("fetch", fetchMock);

    const t = await r.resolve("demo1");
    expect(t.domain).toBe("dev-x.us.auth0.com");
    expect(r.getByDomain("dev-x.us.auth0.com")).toBe(t);

    const bootstrapCall = fetchMock.mock.calls.find(([u]) => String(u).includes("/bootstrap/"));
    expect(bootstrapCall[0]).toBe("https://api.demo.okta.com/bootstrap/app/demo1");
    expect(bootstrapCall[1].headers.Authorization).toBe("Bearer svc");

    r.remove("demo1");
    expect(r.getByDomain("dev-x.us.auth0.com")).toBeUndefined();
  });

  it("middleware answers 502 with a reason when bootstrap fails (instead of hanging or crashing)", async () => {
    const r = await load({ DEMO_API_APP_ID: "app", DEMO_API_CLIENT_ID: "c", DEMO_API_CLIENT_SECRET: "s" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("boom", { status: 500 })));
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    const next = vi.fn();
    await r.middleware()({ headers: { host: "demo1.localhost" } }, res, next);
    // demo1.localhost has 2 labels -> no demo; use a 3-label host to force a bootstrap
    await r.middleware()({ headers: { host: "a.b.example.com" } }, res, next);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: "Unable to bootstrap demo" }));
  });
});
