import { describe, it, expect, beforeEach } from "vitest";
import { freshImport } from "./helpers.js";

let fga;
beforeEach(async () => {
  fga = await freshImport("../server/fga/client.js");
});

const readable = async (user) => (await fga.listDocumentsForUser(user, undefined)).map((d) => d.id).sort();

describe("simulated FGA seeding", () => {
  it("alice (default user) reads all-company + engineering docs and can share engineering docs", async () => {
    await fga.seedTuplesForUser("alice", "alice@x.com");
    expect(await readable("alice")).toEqual(["handbook", "product-spec-v2", "q3-roadmap", "security-policy"]);
    expect(await fga.canShareDocument("alice", "q3-roadmap")).toBe(true);
    expect(await fga.canShareDocument("alice", "product-spec-v2")).toBe(true);
  });

  it("alice cannot share all-company docs (viewer only)", async () => {
    await fga.seedTuplesForUser("alice", "alice@x.com");
    expect(await fga.canShareDocument("alice", "handbook")).toBe(false);
  });

  it("bob (by email) only reads all-company docs and can't share anything", async () => {
    await fga.seedTuplesForUser("bob", "bob@x.com");
    expect(await readable("bob")).toEqual(["handbook", "security-policy"]);
    for (const d of fga.DOCUMENTS) expect(await fga.canShareDocument("bob", d.id)).toBe(false);
  });

  it("bob is recognised by user id when the token has no email claim", async () => {
    const tenant = { deploymentData: { demo_users: { alice: "auth0|a", bob: "auth0|b" } } };
    await fga.seedTuplesForUser("auth0|b", undefined, tenant);
    await fga.seedTuplesForUser("auth0|a", undefined, tenant);
    expect(await readable("auth0|b")).toEqual(["handbook", "security-policy"]);
    expect(await readable("auth0|a")).toContain("q3-roadmap");
  });

  it("confidential documents are never readable by seeded users (deny demo)", async () => {
    for (const [id, email] of [["alice", "alice@x.com"], ["bob", "bob@x.com"], ["carol", undefined]]) {
      await fga.seedTuplesForUser(id, email);
      expect(await fga.canReadDocument(id, "compensation-q3")).toBe(false);
      expect(await fga.canReadDocument(id, "board-deck-q3")).toBe(false);
    }
  });

  it("unseeded users and unknown documents are denied (fail closed)", async () => {
    expect(await fga.canReadDocument("stranger", "handbook")).toBe(false);
    await fga.seedTuplesForUser("alice", "alice@x.com");
    expect(await fga.canReadDocument("alice", "does-not-exist")).toBe(false);
  });

  it("one user's seeding never grants another user access", async () => {
    await fga.seedTuplesForUser("alice", "alice@x.com");
    expect(await fga.canReadDocument("bob", "q3-roadmap")).toBe(false);
  });

  it("re-seeding is idempotent (no duplicate tuples)", async () => {
    await fga.seedTuplesForUser("alice", "alice@x.com");
    const n = fga.listTuples().tuples.length;
    await fga.seedTuplesForUser("alice", "alice@x.com");
    expect(fga.listTuples().tuples.length).toBe(n);
  });

  it("re-seeding self-corrects when a user's computed identity changes (bob seeded as alice by mistake)", async () => {
    const tenantWithoutBob = { deploymentData: { demo_users: {} } };
    await fga.seedTuplesForUser("auth0|b", undefined, tenantWithoutBob); // treated as alice
    expect(await fga.canReadDocument("auth0|b", "q3-roadmap")).toBe(true);

    const tenantWithBob = { deploymentData: { demo_users: { bob: "auth0|b" } } };
    await fga.seedTuplesForUser("auth0|b", undefined, tenantWithBob);
    expect(await fga.canReadDocument("auth0|b", "q3-roadmap")).toBe(false);
    expect(await fga.canShareDocument("auth0|b", "q3-roadmap")).toBe(false);
  });
});

describe("tuples and lookups", () => {
  it("department membership grants read through department#viewer", async () => {
    await fga.writeTuple("department:eng", "viewer", "document:q3-roadmap");
    expect(await fga.canReadDocument("u", "q3-roadmap")).toBe(false);
    await fga.writeTuple("user:u", "member", "department:eng");
    expect(await fga.canReadDocument("u", "q3-roadmap")).toBe(true);
    expect(await fga.canShareDocument("u", "q3-roadmap")).toBe(false);
  });

  it("removeTuple revokes access; removing a missing tuple is a no-op", async () => {
    await fga.writeTuple("user:u", "editor", "document:handbook");
    expect(await fga.canShareDocument("u", "handbook")).toBe(true);
    await fga.removeTuple("user:u", "editor", "document:handbook");
    expect(await fga.canShareDocument("u", "handbook")).toBe(false);
    await expect(fga.removeTuple("user:u", "editor", "document:handbook")).resolves.toBeUndefined();
  });

  it("listTuples returns copies (callers can't mutate the store)", async () => {
    await fga.writeTuple("user:u", "viewer", "document:handbook");
    fga.listTuples().tuples[0].user = "user:attacker";
    expect(await fga.canReadDocument("u", "handbook")).toBe(true);
    expect(fga.listTuples().live).toBe(false);
  });

  it("getDocument returns null for unknown ids", () => {
    expect(fga.getDocument("handbook").title).toBe("Employee Handbook");
    expect(fga.getDocument("nope")).toBeNull();
  });
});
