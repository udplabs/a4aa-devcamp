import { describe, it, expect, vi } from "vitest";
import { deploymentDataToEnvVars, safe } from "../server/platform/provision.js";
import { fgaSettingsFromEnvOrRecord } from "../server/platform/fgaProvision.js";
import { Tenant } from "../server/platform/tenant.js";

describe("deploymentDataToEnvVars", () => {
  const full = {
    spa_client_id: "spa",
    mcp_audience: "agent",
    backend_audience: "mcp",
    mcp_server_client_id: "mc",
    mcp_server_client_secret: "ms",
    m2m_client_id: "oc",
    m2m_client_secret: "os",
    ciba_client_id: "cc",
    ciba_client_secret: "cs",
    vault_connections: { crm: "nexus-crm" },
    fga_store_id: "st",
    fga_model_id: "md",
    demo_users: { alice: "a", bob: "b" },
  };

  it("emits only defined values (never the string 'undefined')", () => {
    const vars = deploymentDataToEnvVars({ spa_client_id: "spa" });
    expect(vars).toEqual({ VITE_AUTH0_CLIENT_ID: "spa" });
  });

  it("round-trips: the env vars it writes are exactly what Tenant's local fallback reads", () => {
    const vars = deploymentDataToEnvVars({ ...full });
    Object.assign(process.env, vars, { AUTH0_DOMAIN: "x.us.auth0.com" });
    const t = new Tenant("__default__");
    expect(t.clientId).toBe("spa");
    expect(t.agentAudience).toBe("agent");
    expect(t.mcpResource).toBe("mcp");
    expect(t.deploymentData).toMatchObject({
      m2m_client_id: "oc",
      m2m_client_secret: "os",
      mcp_server_client_id: "mc",
      mcp_server_client_secret: "ms",
      ciba_client_id: "cc",
      ciba_client_secret: "cs",
      vault_connections: { crm: "nexus-crm" },
      demo_users: { alice: "a", bob: "b" },
    });
  });
});

describe("fgaSettingsFromEnvOrRecord", () => {
  const rec = { FGA_API_URL: "u", FGA_API_TOKEN_ISSUER: "i", FGA_API_AUDIENCE: "a", FGA_CLIENT_ID: "c", FGA_CLIENT_SECRET: "s" };

  it("returns null unless ALL five settings are present", () => {
    expect(fgaSettingsFromEnvOrRecord({})).toBeNull();
    for (const k of Object.keys(rec)) {
      const partial = { ...rec };
      delete partial[k];
      expect(fgaSettingsFromEnvOrRecord(partial), `missing ${k}`).toBeNull();
    }
  });

  it("maps record keys to client settings", () => {
    expect(fgaSettingsFromEnvOrRecord(rec)).toEqual({
      apiUrl: "u", apiTokenIssuer: "i", apiAudience: "a", clientId: "c", clientSecret: "s",
    });
  });

  it("falls back to env vars", () => {
    for (const [k, v] of Object.entries(rec)) process.env[k] = v;
    try {
      expect(fgaSettingsFromEnvOrRecord()).not.toBeNull();
    } finally {
      for (const k of Object.keys(rec)) delete process.env[k];
    }
  });
});

describe("safe", () => {
  it("returns the value on success", async () => {
    expect(await safe("ok", async () => 42)).toBe(42);
  });
  it("swallows errors (teardown must continue past a failed step) and returns null", async () => {
    expect(await safe("bad", async () => { throw new Error("x"); })).toBeNull();
  });
});
