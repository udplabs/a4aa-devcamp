import { describe, it, expect, beforeEach } from "vitest";
import { freshImport } from "./helpers.js";

let auth;
beforeEach(async () => {
  auth = await freshImport("../server/middleware/agent-auth.js");
});

describe("checkToolAuthorization", () => {
  it("rejects unknown tools", () => {
    expect(auth.checkToolAuthorization("u", [], "rm_rf")).toMatchObject({ authorized: false, reason: expect.stringContaining("Unknown tool") });
  });

  it("authorizes low-risk tools without consent", () => {
    expect(auth.checkToolAuthorization("u", [], "search_documents").authorized).toBe(true);
  });

  it("gates share_document behind consent and describes what's being consented to", () => {
    const r = auth.checkToolAuthorization("u", [], "share_document");
    expect(r.authorized).toBe(false);
    expect(r.requiresConsent).toBe(true);
    expect(r.consentDetails).toMatchObject({ toolName: "share_document", riskLevel: "high", requiredScopes: ["mcp:docs:share"] });
  });

  it("recorded consent unlocks the tool for that user only", () => {
    auth.recordConsent("alice", "share_document");
    expect(auth.checkToolAuthorization("alice", [], "share_document").authorized).toBe(true);
    expect(auth.checkToolAuthorization("bob", [], "share_document").authorized).toBe(false);
  });

  it("revoked consent locks it again", () => {
    auth.recordConsent("alice", "share_document");
    auth.revokeConsent("alice", "share_document");
    expect(auth.hasUserConsented("alice", "share_document")).toBe(false);
  });

  it("revoking consent that was never granted doesn't throw", () => {
    expect(() => auth.revokeConsent("ghost", "share_document")).not.toThrow();
  });

  it("consent for one tool doesn't leak to another", () => {
    auth.recordConsent("alice", "search_documents");
    expect(auth.hasUserConsented("alice", "share_document")).toBe(false);
  });
});
