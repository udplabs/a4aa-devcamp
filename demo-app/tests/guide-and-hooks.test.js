import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";

vi.mock("../server/platform/tenantResolver.js", () => ({
  tenantResolver: { remove: vi.fn(), getServiceToken: vi.fn() },
}));
vi.mock("../server/platform/provision.js", async (orig) => ({ ...(await orig()), runProvision: vi.fn() }));
vi.mock("../server/platform/auth0Management.js", async (orig) => ({
  ...(await orig()),
  getManagementToken: vi.fn(),
  deleteClient: vi.fn(),
  deleteConnectionByName: vi.fn(),
  deleteResourceServerByIdentifier: vi.fn(),
  deleteResourceServerByName: vi.fn(),
}));

const { default: guide, LABS } = await import("../server/routes/guide.js");
const { default: hooks } = await import("../server/platform/hooks.js");
const { tenantResolver } = await import("../server/platform/tenantResolver.js");
const { runProvision } = await import("../server/platform/provision.js");
const mgmt = await import("../server/platform/auth0Management.js");

let server, base;
const realFetch = globalThis.fetch;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(guide);
  app.use(hooks);
  await new Promise((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

// vitest's `restoreMocks` resets implementations between tests, so re-arm here.
beforeEach(() => {
  mgmt.getManagementToken.mockResolvedValue({ token: "mgmt" });
  tenantResolver.getServiceToken.mockResolvedValue("svc");
});

const post = (path, body) =>
  realFetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const tick = () => new Promise((r) => setTimeout(r, 25));

describe("/api/guide", () => {
  it("lists every lab", async () => {
    const { labs } = await (await realFetch(`${base}/api/guide`)).json();
    expect(labs).toEqual(LABS);
  });

  it("serves the markdown for every registered lab", async () => {
    for (const lab of LABS) {
      const res = await realFetch(`${base}/api/guide/${lab.id}`);
      expect(res.status, lab.id).toBe(200);
      expect((await res.json()).content.length, lab.id).toBeGreaterThan(100);
    }
  });

  it("404s unknown labs", async () => {
    expect((await realFetch(`${base}/api/guide/nope`)).status).toBe(404);
  });

  it.each(["..%2Fdemo-app%2Fpackage", "..%2F..%2Fetc%2Fpasswd", "%2e%2e%2fREADME"])("rejects path traversal (%s)", async (id) => {
    const res = await realFetch(`${base}/api/guide/${id}`);
    expect(res.status).toBe(404);
  });
});

describe("platform lifecycle hooks", () => {
  it("request/update acknowledge immediately; update drops the cached tenant", async () => {
    expect((await post("/hooks/request", {})).status).toBe(200);
    expect((await post("/hooks/update", { demonstration: { name: "d1" } })).status).toBe(200);
    expect(tenantResolver.remove).toHaveBeenCalledWith("d1");
  });

  it("create responds 200 right away, then provisions and reports 'finish' to the callback", async () => {
    runProvision.mockResolvedValue({ spa_client_id: "spa" });
    const callbackCalls = [];
    vi.stubGlobal("fetch", async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
      callbackCalls.push({ url, init });
      return new Response("{}", { status: 200 });
    });

    const res = await post("/hooks/create", {
      demonstration: { name: "d1" },
      idp: { type: "auth0", management_credentials: {} },
      application: { oidc_configuration: { issuer: "https://t.us.auth0.com/", client_id: "spa" } },
      event: { callback: "https://platform.test/cb" },
    });
    expect(res.status).toBe(200);
    await tick();

    expect(callbackCalls).toHaveLength(1);
    expect(callbackCalls[0].url).toBe("https://platform.test/cb");
    expect(callbackCalls[0].init.method).toBe("PATCH");
    expect(JSON.parse(callbackCalls[0].init.body)).toEqual({ state: "finish", deploymentData: { spa_client_id: "spa", idp_type: "auth0" } });
  });

  it("create reports 'fail' (instead of hanging the platform) when provisioning throws", async () => {
    runProvision.mockRejectedValue(new Error("auth0 exploded"));
    const bodies = [];
    vi.stubGlobal("fetch", async (url, init) => {
      if (String(url).startsWith("http://127.0.0.1")) return realFetch(url, init);
      bodies.push(JSON.parse(init.body));
      return new Response("{}", { status: 200 });
    });
    await post("/hooks/create", { demonstration: { name: "d2" }, event: { callback: "https://platform.test/cb" } });
    await tick();
    expect(bodies).toEqual([{ state: "fail" }]);
  });

  it("destroy keeps going when individual cleanup steps fail", async () => {
    mgmt.deleteClient.mockRejectedValue(new Error("404"));
    await post("/hooks/destroy", {
      demonstration: { name: "d3" },
      deploymentData: { m2m_client_id: "m", mcp_server_client_id: "s", ciba_client_id: "c", vault_connections: { crm: "conn" } },
    });
    await tick();
    expect(mgmt.deleteClient).toHaveBeenCalledTimes(3);
    expect(mgmt.deleteConnectionByName).toHaveBeenCalledWith({ token: "mgmt" }, "conn");
    expect(mgmt.deleteResourceServerByIdentifier).toHaveBeenCalledTimes(2);
    expect(tenantResolver.remove).toHaveBeenCalledWith("d3");
  });
});
