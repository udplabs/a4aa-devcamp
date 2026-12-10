import { describe, it, expect, vi, beforeEach } from "vitest";
import { freshImport, jsonResponse } from "./helpers.js";

let ciba;
beforeEach(async () => {
  ciba = await freshImport("../server/middleware/ciba.js");
});

const liveTenant = {
  domain: "t.us.auth0.com",
  issuer: "https://t.us.auth0.com/",
  deploymentData: { ciba_client_id: "cid", ciba_client_secret: "sec" },
};

describe("buildDocShareBindingMessage", () => {
  // Auth0 rejects binding messages with anything but alphanumerics, whitespace and +-_.,:#
  const ALLOWED = /^[a-zA-Z0-9\s+\-_.,:#]*$/;

  it("produces a message Auth0 will accept for typical input", () => {
    const m = ciba.buildDocShareBindingMessage({ documentTitle: "Q3 Product Roadmap", recipientEmail: "vendor@acme.com" });
    expect(m).toBe("Approve: share Q3 Product Roadmap to vendor at acme.com");
    expect(m).toMatch(ALLOWED);
  });

  it.each([
    ["quotes & symbols", { documentTitle: `Bob's "Plan" (v2) <draft> & more!`, recipientEmail: "a@b.co" }],
    ["unicode", { documentTitle: "Zoë’s Résumé ✓", recipientEmail: "zoë@b.co" }],
    ["emails with plus", { documentTitle: "Doc", recipientEmail: "a+tag@b.co" }],
  ])("only emits Auth0-legal characters (%s)", (_n, params) => {
    expect(ciba.buildDocShareBindingMessage(params)).toMatch(ALLOWED);
  });

  it("never exceeds Auth0's 64 character limit", () => {
    const m = ciba.buildDocShareBindingMessage({ documentTitle: "x".repeat(200), recipientEmail: "someone@example.com" });
    expect(m.length).toBeLessThanOrEqual(64);
    expect(m.endsWith("...")).toBe(true);
  });

  it("falls back to documentId / generic text when fields are missing", () => {
    expect(ciba.buildDocShareBindingMessage({ documentId: "handbook" })).toContain("handbook");
    expect(ciba.buildDocShareBindingMessage({})).toBe("Approve: share document to external recipient");
  });
});

describe("simulated CIBA flow", () => {
  it("pending -> approved, and the approval is single-use", async () => {
    const { authReqId, bindingMessage } = await ciba.initiateCIBA("u1", "u1@x.com", "share_document", "mcp:docs:share", "Approve: share it");
    expect(bindingMessage).toBe("Approve: share it");
    expect((await ciba.checkCIBAStatus(authReqId)).status).toBe("pending");

    expect(ciba.approveCIBA(authReqId)).toBe(true);
    const approved = await ciba.checkCIBAStatus(authReqId);
    expect(approved).toMatchObject({ status: "approved", userId: "u1", toolName: "share_document" });
    expect(approved.token).toBeTruthy();

    // Request consumed: replaying the same id must not approve again.
    expect((await ciba.checkCIBAStatus(authReqId)).status).toBe("denied");
  });

  it("denied requests report denied", async () => {
    const { authReqId } = await ciba.initiateCIBA("u1", "", "share_document", "s");
    expect(ciba.denyCIBA(authReqId)).toBe(true);
    expect((await ciba.checkCIBAStatus(authReqId)).status).toBe("denied");
  });

  it("unknown ids are denied, not pending (fail closed)", async () => {
    expect((await ciba.checkCIBAStatus("nope")).status).toBe("denied");
    expect(ciba.approveCIBA("nope")).toBe(false);
    expect(ciba.denyCIBA("nope")).toBe(false);
  });

  it("cannot flip a decision once made", async () => {
    const { authReqId } = await ciba.initiateCIBA("u1", "", "t", "s");
    expect(ciba.denyCIBA(authReqId)).toBe(true);
    expect(ciba.approveCIBA(authReqId)).toBe(false);
  });

  it("requests expire after 5 minutes", async () => {
    vi.useFakeTimers();
    try {
      const { authReqId } = await ciba.initiateCIBA("u1", "", "t", "s");
      ciba.approveCIBA(authReqId);
      vi.advanceTimersByTime(300_001);
      expect((await ciba.checkCIBAStatus(authReqId)).status).toBe("denied");
    } finally {
      vi.useRealTimers();
    }
  });

  it("listPendingCIBA only lists pending requests and never leaks tokens", async () => {
    const a = await ciba.initiateCIBA("u1", "", "t", "s");
    const b = await ciba.initiateCIBA("u2", "", "t", "s");
    ciba.approveCIBA(b.authReqId);
    const pending = ciba.listPendingCIBA();
    expect(pending.map((p) => p.authReqId)).toEqual([a.authReqId]);
    expect(Object.keys(pending[0]).sort()).toEqual(["authReqId", "bindingMessage", "createdAt", "toolName", "userId"]);
  });

  it("uses a default binding message when none is given", async () => {
    const r = await ciba.initiateCIBA("u1", "", "share_document", "s");
    expect(r.bindingMessage).toBe("Approve use of share_document");
  });
});

describe("live CIBA flow (Auth0 mocked)", () => {
  it("posts to /bc-authorize with an iss_sub login_hint and the openid scope", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ auth_req_id: "abc", expires_in: 120, interval: 2 }));
    vi.stubGlobal("fetch", fetchMock);

    const r = await ciba.initiateCIBA("auth0|u1", "u@x.com", "share_document", "mcp:docs:share", "Approve: share", liveTenant);
    expect(r).toEqual({ authReqId: "abc", expiresIn: 120, interval: 2, bindingMessage: "Approve: share" });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://t.us.auth0.com/bc-authorize");
    const body = new URLSearchParams(init.body);
    expect(body.get("client_id")).toBe("cid");
    expect(body.get("client_secret")).toBe("sec");
    expect(body.get("scope")).toBe("openid mcp:docs:share");
    expect(JSON.parse(body.get("login_hint"))).toEqual({ format: "iss_sub", iss: "https://t.us.auth0.com/", sub: "auth0|u1" });
  });

  it("surfaces /bc-authorize failures instead of silently approving", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("nope", { status: 400 })));
    await expect(ciba.initiateCIBA("u", "", "t", "s", "m", liveTenant)).rejects.toThrow(/bc-authorize failed: 400/);
  });

  async function startLive() {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(jsonResponse({ auth_req_id: "live1" })));
    await ciba.initiateCIBA("u1", "", "share_document", "s", "m", liveTenant);
  }

  it("maps authorization_pending / slow_down to pending", async () => {
    await startLive();
    for (const error of ["authorization_pending", "slow_down"]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ error }, { status: 400 })));
      expect((await ciba.checkCIBAStatus("live1")).status).toBe("pending");
    }
  });

  it("maps a token response to approved and consumes the request", async () => {
    await startLive();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ access_token: "at" })));
    expect(await ciba.checkCIBAStatus("live1")).toMatchObject({ status: "approved", token: "at", userId: "u1", toolName: "share_document" });
    expect((await ciba.checkCIBAStatus("live1")).status).toBe("denied");
  });

  it.each(["access_denied", "expired_token", "invalid_request"])("treats %s as terminal denial", async (error) => {
    await startLive();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ error }, { status: 400 })));
    expect((await ciba.checkCIBAStatus("live1")).status).toBe("denied");
    expect((await ciba.checkCIBAStatus("live1")).status).toBe("denied");
  });

  it("keeps polling (pending) on a network error rather than denying", async () => {
    await startLive();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNRESET")));
    expect((await ciba.checkCIBAStatus("live1")).status).toBe("pending");
  });

  it("live requests can't be approved through the simulation endpoints", async () => {
    await startLive();
    expect(ciba.approveCIBA("live1")).toBe(false);
    expect(ciba.denyCIBA("live1")).toBe(false);
  });
});
