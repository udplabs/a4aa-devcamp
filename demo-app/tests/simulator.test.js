import { describe, it, expect, vi, beforeEach } from "vitest";

// Replace only the network-touching executeTool; keep the real registry so
// authorization (consent gating) is exercised for real.
vi.mock("../server/tools/registry.js", async (orig) => ({
  ...(await orig()),
  executeTool: vi.fn(),
}));

import { processMessage } from "../server/simulator.js";
import { executeTool } from "../server/tools/registry.js";
import { recordConsent, hasUserConsented } from "../server/middleware/agent-auth.js";

const user = { sub: "auth0|alice", email: "alice@x.com", scope: ["chat:send"], accessToken: "tok" };
const ok = (extra) => ({ success: true, ...extra });

beforeEach(() => {
  executeTool.mockReset();
  executeTool.mockResolvedValue(ok({ results: [], total: 0, query: "q" }));
});

// Which tool does a message route to?
async function routedTool(message, u = user) {
  executeTool.mockClear();
  // Pre-consent so share_document reaches executeTool instead of CIBA.
  recordConsent(u.sub, "share_document");
  await processMessage(message, [], u);
  return executeTool.mock.calls[0]?.[0] ?? null;
}

describe("intent routing", () => {
  it.each([
    ["Find the Q3 roadmap docs", "search_documents"],
    ["search for security policy", "search_documents"],
    ["what docs do we have on compensation", "search_documents"],
    ["Get the employee handbook", "get_document"],
    ["read the Q3 roadmap", "get_document"],
    ["open document handbook", "get_document"],
    ["Share the security policy with vendor@acme.com", "share_document"],
    ["Log a CRM activity for the handbook", "log_crm_activity"],
  ])("%s -> %s", async (msg, tool) => {
    expect(await routedTool(msg)).toBe(tool);
  });

  it.each(["hello", "help", "thanks!", "tell me a joke"])("does not call any tool for chit-chat: %s", async (msg) => {
    expect(await routedTool(msg)).toBeNull();
    const r = await processMessage(msg, [], user);
    expect(typeof r.message).toBe("string");
    expect(r.toolCalls).toBeUndefined();
  });

  it("passes the user's access token (not just identity) through to the tool layer", async () => {
    await processMessage("find the handbook", [], user);
    expect(executeTool.mock.calls[0][2]).toBe("tok");
  });

  it("extracts recipient email and doc id for sharing", async () => {
    await routedTool("share the q3 roadmap with vendor@acme.com");
    expect(executeTool).toHaveBeenCalledWith(
      "share_document",
      expect.objectContaining({ documentId: "q3-roadmap", recipientEmail: "vendor@acme.com", documentTitle: "Q3 Product Roadmap" }),
      "tok"
    );
  });
});

describe("share_document is CIBA-gated", () => {
  it("without consent: returns a pending CIBA request and does NOT run the tool", async () => {
    const u = { ...user, sub: "auth0|fresh" };
    const r = await processMessage("share the handbook with a@b.com", [], u);
    expect(executeTool).not.toHaveBeenCalled();
    expect(r.pendingCIBA).toMatchObject({ toolName: "share_document", authReqId: expect.any(String) });
    expect(r.pendingCIBA.bindingMessage.length).toBeLessThanOrEqual(64);
  });

  it("consent is single-use: after a successful share it is revoked", async () => {
    const u = { ...user, sub: "auth0|single-use" };
    recordConsent(u.sub, "share_document");
    executeTool.mockResolvedValue(ok({ shared: { documentTitle: "Handbook", recipientEmail: "a@b.com", sharedAt: new Date().toISOString() } }));
    await processMessage("share the handbook with a@b.com", [], u);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(hasUserConsented(u.sub, "share_document")).toBe(false);

    const again = await processMessage("share the handbook with a@b.com", [], u);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(again.pendingCIBA).toBeTruthy();
  });
});

describe("result handling", () => {
  it("a business-logic denial from the MCP server is reported as denied, not success", async () => {
    executeTool.mockResolvedValue({ success: false, error: "Access denied: no read access" });
    const r = await processMessage("get the board deck", [], user);
    expect(r.toolCalls[0].status).toBe("denied");
    expect(r.message).toContain("Access denied");
  });

  it("a thrown error becomes status=error with a message, not an unhandled rejection", async () => {
    executeTool.mockRejectedValue(new Error("MCP down"));
    const r = await processMessage("find the handbook", [], user);
    expect(r.toolCalls[0].status).toBe("error");
    expect(r.message).toContain("MCP down");
  });

  it("formats a search result list", async () => {
    executeTool.mockResolvedValue(ok({ query: "handbook", total: 1, results: [{ id: "handbook", title: "Employee Handbook", classification: "public", snippet: "s" }] }));
    const r = await processMessage("search handbook", [], user);
    expect(r.message).toContain("Employee Handbook");
    expect(r.message).toContain("**1** document ");
    expect(r.toolCalls[0].status).toBe("success");
  });

  it("does not crash when a result is empty", async () => {
    executeTool.mockResolvedValue(ok({ query: "zzz", results: [], total: 0 }));
    const r = await processMessage("search zzz", [], user);
    expect(r.message).toContain("No documents found");
  });
});

// KNOWN BUGS -- these assert the *correct* behaviour and are marked `fails`
// so the suite stays green while documenting the defect. When you fix the
// bug, Vitest will report the test as unexpectedly passing: delete `.fails`.
describe("known intent-detection bugs", () => {
  it.fails('"onboarding" is mistaken for the board deck (extractDocumentId matches /board/)', async () => {
    expect(await routedTool("show me the onboarding steps")).not.toBe(null);
    expect(executeTool.mock.calls[0][1]).not.toEqual({ documentId: "board-deck-q3" });
  });

  it.fails('"catalog"/"login" trigger CRM logging because intent uses substring "log"', async () => {
    expect(await routedTool("find the product catalog")).toBe("search_documents");
  });

  it.fails('greetings match on substring: "this is a test" is treated as "hi"', async () => {
    const r = await processMessage("this is a test", [], user);
    expect(r.message).not.toMatch(/^Hello!/);
  });
});
