import { describe, it, expect } from "vitest";
import { decodeUnverified, bearerFromHeader, getJwtValidator } from "../server/platform/jwt.js";
import { extractUser } from "../server/middleware/auth.js";
import { fakeJwt } from "./helpers.js";

describe("decodeUnverified", () => {
  it("returns the payload claims", () => {
    const tok = fakeJwt({ sub: "auth0|1", iss: "https://t.us.auth0.com/", aud: ["a", "b"] });
    expect(decodeUnverified(tok)).toEqual({ sub: "auth0|1", iss: "https://t.us.auth0.com/", aud: ["a", "b"] });
  });
  it("handles base64url characters and unicode", () => {
    const payload = { name: "Zoë ✓", x: "???>>>" };
    expect(decodeUnverified(fakeJwt(payload))).toEqual(payload);
  });
  it.each([["", "empty"], ["abc", "no dots"], ["a.%%%.c", "garbage payload"], ["a.e30x.c", "bad json"]])(
    "returns null instead of throwing for malformed input (%s)",
    (tok) => {
      expect(decodeUnverified(tok)).toBeNull();
    }
  );
  it("returns null for undefined/null tokens", () => {
    expect(decodeUnverified(undefined)).toBeNull();
    expect(decodeUnverified(null)).toBeNull();
  });
});

describe("bearerFromHeader", () => {
  it("extracts the token", () => {
    expect(bearerFromHeader({ headers: { authorization: "Bearer abc.def" } })).toBe("abc.def");
  });
  it("returns null when absent or not Bearer", () => {
    expect(bearerFromHeader({ headers: {} })).toBeNull();
    expect(bearerFromHeader({})).toBeNull();
    expect(bearerFromHeader({ headers: { authorization: "Basic abc" } })).toBeNull();
  });
});

describe("getJwtValidator", () => {
  it("caches one validator per (issuer, audience), ignoring a trailing slash", () => {
    const a = getJwtValidator("https://t1.us.auth0.com/", "aud1");
    const b = getJwtValidator("https://t1.us.auth0.com", "aud1");
    const c = getJwtValidator("https://t1.us.auth0.com/", "aud2");
    const d = getJwtValidator("https://t2.us.auth0.com/", "aud1");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).not.toBe(d);
  });
});

describe("extractUser", () => {
  it("pulls sub, email, scopes and the raw bearer token", () => {
    const user = extractUser({
      headers: { authorization: "Bearer tok123" },
      auth: { payload: { sub: "auth0|alice", email: "alice@x.com", scope: "chat:send openid" } },
    });
    expect(user).toEqual({
      sub: "auth0|alice",
      email: "alice@x.com",
      scope: ["chat:send", "openid"],
      accessToken: "tok123",
    });
  });
  it("does not crash on an unauthenticated request", () => {
    expect(extractUser({ headers: {} })).toEqual({ sub: undefined, scope: [], email: undefined, accessToken: "" });
  });
});
