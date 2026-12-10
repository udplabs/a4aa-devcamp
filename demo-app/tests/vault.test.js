import { describe, it, expect, vi, beforeEach } from "vitest";
import { freshImport, fakeJwt, jsonResponse } from "./helpers.js";

let vault;
beforeEach(async () => {
  vault = await freshImport("../server/token-vault/vault.js");
});

// Shape of a real Tenant with no live federated connections.
const noTenantConfig = { deploymentData: {} };
const MCP_AUD = "https://mcp.example.com";
const AGENT_AUD = "https://agent.example.com";
const liveTenant = {
  domain: "t.us.auth0.com",
  mcpResource: MCP_AUD,
  agentAudience: AGENT_AUD,
  deploymentData: {
    vault_connections: { crm: "nexus-crm" },
    mcp_server_client_id: "mcp-cid",
    mcp_server_client_secret: "mcp-sec",
    m2m_client_id: "obo-cid",
    m2m_client_secret: "obo-sec",
  },
};

describe("simulated vault", () => {
  it("seeding stores a CRM token that getToken returns", async () => {
    await vault.seedVaultForUser("u1", noTenantConfig);
    const t = await vault.getToken("u1", "crm", noTenantConfig);
    expect(t.provider).toBe("crm");
    expect(t.token).toMatch(/^crm_access_u1_/);
  });

  it("tokens are per user", async () => {
    await vault.seedVaultForUser("u1", noTenantConfig);
    expect(await vault.getToken("u2", "crm", noTenantConfig)).toBeNull();
  });

  it("expired tokens are refreshed rather than returned stale", async () => {
    vi.useFakeTimers();
    try {
      vault.storeToken("u1", "crm", "old", "r", 10, []);
      vi.advanceTimersByTime(11_000);
      const t = await vault.getToken("u1", "crm", noTenantConfig);
      expect(t.token).toMatch(/^refreshed_crm_/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removeToken reports whether anything was removed and is reflected in the listing", async () => {
    vault.storeToken("u1", "crm", "a", "r", 60, ["s"]);
    expect(vault.listLinkedProviders("u1")).toMatchObject([{ provider: "crm", scopes: ["s"] }]);
    expect(vault.removeToken("u1", "crm")).toBe(true);
    expect(vault.removeToken("u1", "crm")).toBe(false);
    expect(vault.listLinkedProviders("u1")).toEqual([]);
  });

  it("listLinkedProviders does not match users by id prefix", () => {
    vault.storeToken("user1", "crm", "a", "r", 60, []);
    vault.storeToken("user10", "crm", "b", "r", 60, []);
    expect(vault.listLinkedProviders("user1")).toHaveLength(1);
  });

  it("never exposes access or refresh tokens through the listing", () => {
    vault.storeToken("u1", "crm", "SECRET", "REFRESH", 60, []);
    expect(JSON.stringify(vault.listLinkedProviders("u1"))).not.toMatch(/SECRET|REFRESH/);
  });

  it("seeding does not crash without a tenant", async () => {
    await expect(vault.seedVaultForUser("u1", undefined)).resolves.toBeUndefined();
  });
});

describe("live Token Vault exchange (Auth0 mocked)", () => {
  it("uses the MCP server's own client for tokens whose aud is the MCP resource", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ access_token: "fed", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);
    const subject = fakeJwt({ aud: MCP_AUD });

    const r = await vault.getToken("u1", "crm", liveTenant, subject);
    expect(r).toEqual({ token: "fed", provider: "crm" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://t.us.auth0.com/oauth/token");
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      grant_type: "urn:auth0:params:oauth:grant-type:token-exchange:federated-connection-access-token",
      subject_token: subject,
      connection: "nexus-crm",
      client_id: "mcp-cid",
      client_secret: "mcp-sec",
    });
  });

  it("uses the OBO client for tokens whose aud is the agent API (array aud, trailing slash)", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ access_token: "fed" }));
    vi.stubGlobal("fetch", fetchMock);
    await vault.getToken("u1", "crm", liveTenant, fakeJwt({ aud: [AGENT_AUD + "/", "https://t.us.auth0.com/userinfo"] }));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).client_id).toBe("obo-cid");
  });

  it("falls back to simulation (no network) when the token's audience matches nothing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await vault.seedVaultForUser("u1", noTenantConfig);
    const r = await vault.getToken("u1", "crm", liveTenant, fakeJwt({ aud: "https://other" }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(r.token).toMatch(/^crm_access_/);
  });

  it("caches the federated token per user+provider", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ access_token: "fed", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);
    const subject = fakeJwt({ aud: MCP_AUD });
    await vault.getToken("u1", "crm", liveTenant, subject);
    await vault.getToken("u1", "crm", liveTenant, subject);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("an Auth0 rejection is a hard deny -- it must NOT silently fall back to the simulated token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("access_denied", { status: 403 })));
    await vault.seedVaultForUser("u1", noTenantConfig); // a sim token exists that a buggy fallback would hand out
    await expect(vault.getToken("u1", "crm", liveTenant, fakeJwt({ aud: MCP_AUD }))).rejects.toBeInstanceOf(
      vault.TokenVaultAccessDeniedError
    );
  });

  it("network failure falls back to simulation instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ENOTFOUND")));
    await vault.seedVaultForUser("u1", noTenantConfig);
    expect((await vault.getToken("u1", "crm", liveTenant, fakeJwt({ aud: MCP_AUD }))).token).toMatch(/^crm_access_/);
  });

  it("live seeding is a no-op when a connection and user token exist", async () => {
    await vault.seedVaultForUser("u1", liveTenant, fakeJwt({ aud: MCP_AUD }));
    expect(vault.listLinkedProviders("u1")).toEqual([]);
  });
});
