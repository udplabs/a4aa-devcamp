import { describe, it, expect } from "vitest";
import { createHash } from "crypto";
import { generatePkcePair } from "../server/acme/pkce.js";

describe("generatePkcePair (RFC 7636)", () => {
  it("challenge is BASE64URL(SHA256(verifier))", () => {
    const { verifier, challenge } = generatePkcePair();
    const expected = createHash("sha256").update(verifier).digest("base64url");
    expect(challenge).toBe(expected);
  });

  it("verifier length is within the 43-128 char range the RFC allows", () => {
    const { verifier } = generatePkcePair();
    expect(verifier.length).toBeGreaterThanOrEqual(43);
    expect(verifier.length).toBeLessThanOrEqual(128);
  });

  it("only emits URL-safe characters (no + / =)", () => {
    for (let i = 0; i < 50; i++) {
      const { verifier, challenge, state } = generatePkcePair();
      for (const v of [verifier, challenge, state]) expect(v).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it("never repeats values between calls", () => {
    const a = generatePkcePair();
    const b = generatePkcePair();
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.state).not.toBe(b.state);
  });
});
