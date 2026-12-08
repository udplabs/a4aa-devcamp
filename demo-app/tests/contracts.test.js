// Cross-module contract tests.
//
// The same tool names, scopes, document ids and lab ids are hard-coded in
// several places (registry, MCP server, PRM metadata, provisioning,
// FGA model, lab guide). A typo in any one of them doesn't fail at
// import time -- it fails mid-lab as a 403 or a silent mismatch. These tests
// catch that drift before anyone runs the app.

import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { toolRegistry, getToolsForDisplay } from "../server/tools/registry.js";
import { TOOLS } from "../server/mcp/server.js";
import { MCP_SCOPES_SUPPORTED } from "../server/mcp/metadata.js";
import { MCP_SERVER_SCOPES, THIRD_PARTY_REVIEWED_SCOPES } from "../server/platform/provision.js";
import { ACME_REQUESTED_SCOPE } from "../server/acme/cimd.js";
import { FGA_MODEL, FGA_AUTH_MODEL, DOCUMENTS } from "../server/fga/model.js";
import { LABS } from "../server/routes/guide.js";

const sorted = (a) => [...a].sort();
const registryNames = Object.keys(toolRegistry);

describe("tool definitions agree across layers", () => {
  it("registry keys match each tool's own name", () => {
    for (const [key, tool] of Object.entries(toolRegistry)) expect(tool.name).toBe(key);
  });

  it("registry and MCP server expose the same tools", () => {
    expect(sorted(TOOLS.map((t) => t.name))).toEqual(sorted(registryNames));
  });

  it("UI listing covers every registry tool", () => {
    expect(sorted(getToolsForDisplay().map((t) => t.name))).toEqual(sorted(registryNames));
  });

  it("each tool needs exactly the scope the MCP server enforces for it", () => {
    for (const tool of TOOLS) {
      expect(toolRegistry[tool.name].requiredScopes, tool.name).toEqual([tool.requiredScope]);
    }
  });

  it("parameters and required flags match the MCP input schema", () => {
    for (const tool of TOOLS) {
      const reg = toolRegistry[tool.name].parameters;
      expect(sorted(Object.keys(tool.inputSchema.properties)), tool.name).toEqual(sorted(Object.keys(reg)));
      const regRequired = Object.entries(reg).filter(([, p]) => p.required).map(([k]) => k);
      expect(sorted(tool.inputSchema.required), tool.name).toEqual(sorted(regRequired));
    }
  });

  it("only high-risk tools require CIBA consent, and share_document does", () => {
    expect(toolRegistry.share_document.requiresConsent).toBe(true);
    for (const t of Object.values(toolRegistry)) {
      if (t.requiresConsent) expect(t.riskLevel).toBe("high");
    }
  });
});

describe("scopes agree across layers", () => {
  const registryScopes = Object.values(toolRegistry).flatMap((t) => t.requiredScopes);

  it("PRM scopes_supported == provisioned API scopes == scopes tools need", () => {
    expect(sorted(MCP_SCOPES_SUPPORTED)).toEqual(sorted(MCP_SERVER_SCOPES));
    expect(sorted(MCP_SCOPES_SUPPORTED)).toEqual(sorted(registryScopes));
  });

  it("scopes are unique per tool (otherwise per-tool scoping is meaningless)", () => {
    expect(new Set(registryScopes).size).toBe(registryScopes.length);
  });

  it("Acme requests every MCP scope, but is only granted a read-only subset", () => {
    expect(sorted(ACME_REQUESTED_SCOPE.split(" "))).toEqual(sorted(MCP_SERVER_SCOPES));
    for (const s of THIRD_PARTY_REVIEWED_SCOPES) expect(MCP_SERVER_SCOPES).toContain(s);
  });

  it("third-party agent is never granted share or CRM write scopes", () => {
    expect(THIRD_PARTY_REVIEWED_SCOPES).not.toContain("mcp:docs:share");
    expect(THIRD_PARTY_REVIEWED_SCOPES).not.toContain("mcp:crm:log");
  });
});

describe("FGA model", () => {
  it("simulated model and real OpenFGA model define the same types and relations", () => {
    const simulated = Object.fromEntries(
      FGA_MODEL.type_definitions.map((t) => [t.type, sorted(Object.keys(t.relations || {}))])
    );
    const real = Object.fromEntries(
      FGA_AUTH_MODEL.type_definitions.map((t) => [t.type, sorted(Object.keys(t.relations || {}))])
    );
    expect(real).toEqual(simulated);
  });

  it("every relation referenced by a computed userset exists on the type", () => {
    for (const type of FGA_AUTH_MODEL.type_definitions) {
      const defined = Object.keys(type.relations || {});
      for (const rel of Object.values(type.relations || {})) {
        for (const child of rel.union?.child || []) {
          expect(defined, `${type.type} -> ${child.computedUserset.relation}`).toContain(child.computedUserset.relation);
        }
      }
    }
  });

  it("every directly-assignable relation has type restrictions in metadata", () => {
    for (const type of FGA_AUTH_MODEL.type_definitions) {
      for (const [name, rel] of Object.entries(type.relations || {})) {
        if (rel.this) expect(type.metadata?.relations?.[name]?.directly_related_user_types, `${type.type}#${name}`).toBeTruthy();
      }
    }
  });
});

describe("document corpus", () => {
  it("ids are unique and every doc has the fields the tools return", () => {
    expect(new Set(DOCUMENTS.map((d) => d.id)).size).toBe(DOCUMENTS.length);
    for (const d of DOCUMENTS) {
      for (const f of ["id", "title", "department", "classification", "snippet", "content"]) {
        expect(d[f], `${d.id}.${f}`).toBeTruthy();
      }
      expect(["public", "internal", "confidential"]).toContain(d.classification);
    }
  });

  it("has at least one confidential doc so the FGA deny demo works", () => {
    expect(DOCUMENTS.some((d) => d.classification === "confidential")).toBe(true);
  });
});

describe("lab guide", () => {
  const guideDir = path.resolve(import.meta.dirname, "../../lab-guide");

  it("every LABS entry points at a markdown file that exists", () => {
    for (const lab of LABS) {
      expect(fs.existsSync(path.join(guideDir, `${lab.id}.md`)), `${lab.id}.md`).toBe(true);
    }
  });

  it("every markdown file in lab-guide is registered in LABS", () => {
    const files = fs.readdirSync(guideDir).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, ""));
    expect(sorted(LABS.map((l) => l.id))).toEqual(sorted(files));
  });

  it("module ids are unique and match the file's number prefix", () => {
    const modules = LABS.map((l) => l.module).filter(Boolean);
    expect(new Set(modules).size).toBe(modules.length);
    for (const lab of LABS.filter((l) => l.module)) expect(lab.id.startsWith(`${lab.module}-`)).toBe(true);
  });

  it("local image links in the guide resolve to real files", () => {
    const missing = [];
    for (const lab of LABS) {
      const md = fs.readFileSync(path.join(guideDir, `${lab.id}.md`), "utf-8");
      for (const m of md.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const target = m[1];
        if (/^(https?:|data:|\/)/.test(target)) continue;
        if (!fs.existsSync(path.resolve(guideDir, decodeURIComponent(target)))) missing.push(`${lab.id}: ${target}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
