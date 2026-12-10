import { vi } from "vitest";

// Fresh copy of a module (and its module-level state: tuple stores, vaults...).
export async function freshImport(path) {
  vi.resetModules();
  return import(path);
}

const b64url = (obj) =>
  Buffer.from(JSON.stringify(obj)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Unsigned JWT-shaped string. Fine for code that only decodes claims.
export function fakeJwt(payload) {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url(payload)}.sig`;
}

export function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}
