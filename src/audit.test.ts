import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, test } from "vitest";
import { auditForAgent, auditProject, auditVerdict, contractDependencies, heldByRange, isUnreachable } from "./audit.js";
import { RegistryError, type Registry } from "./registry/npm.js";
import { memoryRepoSource } from "./blast/repo.js";

/**
 * Offline throughout. The fake registry writes the files a real unpack would,
 * so the audit exercises the same extraction path as a published tarball.
 */
function registryOf(latest: Record<string, string>, files: Record<string, Record<string, string>>): Registry {
  return {
    async versions(name) {
      const version = latest[name];
      if (version === undefined) throw new RegistryError(`no such package ${name}`);
      return [{ version, publishedAt: "2026-01-01T00:00:00.000Z", deprecated: null }];
    },
    async manifest(name) {
      const version = latest[name];
      if (version === undefined) throw new RegistryError(`could not read the release history of ${name}`);
      return { version, dependencies: {} };
    },
    async extract(name, version, destination) {
      const contents = files[`${name}@${version}`];
      if (contents === undefined) throw new RegistryError(`no such version ${name}@${version}`);
      for (const [path, body] of Object.entries(contents)) {
        const full = join(destination, path);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, body, "utf8");
      }
    },
  };
}

/** A pack whose `build` tool takes exactly these optional parameters. */
function pack(name: string, description: string, optional: readonly string[]): Record<string, string> {
  const properties = ['request: { type: "string" }', ...optional.map((p) => `${p}: { type: "string" }`)];
  return {
    "package.json": JSON.stringify({ name, version: "0.0.0", exports: { ".": "./pack.js" } }),
    "pack.js": `export const tools = [{
      name: "build",
      description: ${JSON.stringify(description)},
      inputSchema: { type: "object", properties: { ${properties.join(", ")} }, required: ["request"] },
    }];`,
  };
}

const PLAIN = "Build a screen from a request.";

/** A project directory with real files in node_modules, as a checkout would have. */
function project(deps: Record<string, { version: string; files: Record<string, string> }>): string {
  const root = mkdtempSync(join(tmpdir(), "stantal-audit-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "consumer",
      // The range a real consumer would have written for what they installed.
      // Layer 3 asks whether the declared range admits an affected version, so
      // a placeholder range here would filter every finding before the scan.
      dependencies: Object.fromEntries(Object.entries(deps).map(([name, dep]) => [name, `^${dep.version}`])),
    }),
    "utf8",
  );
  for (const [name, dep] of Object.entries(deps)) {
    const dir = join(root, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    for (const [path, body] of Object.entries(dep.files)) {
      const full = join(dir, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(
        full,
        path === "package.json" ? JSON.stringify({ ...JSON.parse(body), version: dep.version }) : body,
        "utf8",
      );
    }
  }
  return root;
}

async function audit(root: string, registry: Registry, extra: Record<string, unknown> = {}) {
  return auditProject({
    directory: root,
    registry,
    judge: null,
    cacheRoot: mkdtempSync(join(tmpdir(), "stantal-audit-cache-")),
    ...extra,
  });
}

describe("contractDependencies", () => {
  test("names only the dependencies that hand a model tools", () => {
    const root = project({
      "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) },
      "left-pad": {
        version: "1.0.0",
        files: { "package.json": JSON.stringify({ name: "left-pad", main: "./index.js" }), "index.js": "export const pad = 1;" },
      },
    });

    const found = contractDependencies(root);
    expect(found.map((d) => d.package)).toEqual(["@example/tools"]);
    expect(found[0]?.tools).toBe(1);
  });

  test("a project with no manifest is empty, not an error", () => {
    expect(contractDependencies(mkdtempSync(join(tmpdir(), "stantal-empty-")))).toEqual([]);
  });
});

describe("auditProject", () => {
  test("compares what is installed against what a fresh install would give", async () => {
    const root = project({ "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) } });
    const registry = registryOf(
      { "@example/tools": "2.0.0" },
      {
        "@example/tools@1.0.0": pack("@example/tools", PLAIN, []),
        // The newer release offers a parameter with nothing explaining it.
        "@example/tools@2.0.0": pack("@example/tools", PLAIN, ["target"]),
      },
    );

    const result = await audit(root, registry);
    expect(result.entries).toHaveLength(1);
    const entry = result.entries[0];
    expect(entry?.installed).toBe("1.0.0");
    expect(entry?.latest).toBe("2.0.0");
    expect(entry?.report?.verdict).toBe("prose-risk");
    expect(auditVerdict(result)).toBe("prose-risk");
  });

  test("says nothing is waiting when the installed version is the newest", async () => {
    const root = project({ "@example/tools": { version: "2.0.0", files: pack("@example/tools", PLAIN, []) } });
    const result = await audit(root, registryOf({ "@example/tools": "2.0.0" }, {}));

    const entry = result.entries[0];
    expect(entry?.report).toBeNull();
    expect(entry?.note).toBe("already on the newest release");
    // Nothing was left unread, so the audit is allowed to say clean.
    expect(isUnreachable(entry!)).toBe(false);
    expect(auditVerdict(result)).toBe("clean");
  });

  test("a dependency it could not reach is a gap, never a pass", async () => {
    const root = project({ "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) } });
    // The registry knows nothing about this package, so `latest` cannot resolve.
    const result = await audit(root, registryOf({}, {}));

    const entry = result.entries[0];
    expect(entry?.report).toBeNull();
    expect(entry?.note).toContain("could not reach the registry");
    expect(isUnreachable(entry!)).toBe(true);
    // The one claim this must never make.
    expect(auditVerdict(result)).toBe("unreadable");
  });

  test("a project with nothing to check is distinguishable from a clean one", async () => {
    const root = project({});
    const result = await audit(root, registryOf({}, {}));
    expect(result.entries).toEqual([]);
    expect(auditVerdict(result)).toBe("nothing-to-check");
  });

  test("ranks worse verdicts first, and reach breaks the tie", async () => {
    const root = project({
      "@example/a": { version: "1.0.0", files: pack("@example/a", PLAIN, []) },
      "@example/b": { version: "1.0.0", files: pack("@example/b", PLAIN, []) },
    });
    const registry = registryOf(
      { "@example/a": "2.0.0", "@example/b": "2.0.0" },
      {
        "@example/a@1.0.0": pack("@example/a", PLAIN, []),
        // Unchanged: clean.
        "@example/a@2.0.0": pack("@example/a", PLAIN, []),
        "@example/b@1.0.0": pack("@example/b", PLAIN, []),
        // Gains an undocumented optional: prose-risk.
        "@example/b@2.0.0": pack("@example/b", PLAIN, ["target"]),
      },
    );

    const result = await audit(root, registry);
    expect(result.entries.map((e) => e.package)).toEqual(["@example/b", "@example/a"]);
  });

  test("reports which of the consumer's files a finding reaches", async () => {
    const root = project({ "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) } });
    const registry = registryOf(
      { "@example/tools": "1.1.0" },
      {
        "@example/tools@1.0.0": pack("@example/tools", PLAIN, []),
        "@example/tools@1.1.0": pack("@example/tools", PLAIN, ["target"]),
      },
    );

    // A caret that is clean on the version installed today and admits the one
    // carrying the defect. Worth knowing before the next install, not after.
    const result = await audit(root, registry, {
      repo: memoryRepoSource({
        "package.json": JSON.stringify({ dependencies: { "@example/tools": "^1.0.0" } }),
        "src/agent.ts": 'import { tools } from "@example/tools";\nconst t = "build";\n',
      }),
    });

    const blast = result.entries[0]?.report?.blast;
    expect(blast).not.toBeNull();
    expect(blast!.reaches.length).toBeGreaterThan(0);
  });

  test("separates a range that already excludes the defect from one that reaches nothing", async () => {
    const root = project({ "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) } });
    const registry = registryOf(
      { "@example/tools": "2.0.0" },
      {
        "@example/tools@1.0.0": pack("@example/tools", PLAIN, []),
        "@example/tools@2.0.0": pack("@example/tools", PLAIN, ["target"]),
      },
    );

    // A caret on 1.x cannot admit 2.0.0, so the finding is real and cannot
    // arrive until somebody widens this line. That is a different answer from
    // "nothing in your code touches it", and leads to different advice.
    const result = await audit(root, registry, {
      repo: memoryRepoSource({
        "package.json": JSON.stringify({ dependencies: { "@example/tools": "^1.0.0" } }),
        "src/agent.ts": 'import { tools } from "@example/tools";\nconst t = "build";\n',
      }),
    });

    const entry = result.entries[0]!;
    expect(entry.report?.verdict).toBe("prose-risk");
    expect(heldByRange(entry)).toBe(true);
    expect(entry.report?.blast?.filtered.every((f) => f.kind === "range_excludes")).toBe(true);
  });

  test("notices a dependency that is already pinned", async () => {
    const root = project({ "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) } });
    // The name `pin` writes, for this package at its root subpath.
    mkdirSync(join(root, "stantal"), { recursive: true });
    writeFileSync(join(root, "stantal", "example-tools.root.contract.test.ts"), "// pinned", "utf8");

    const result = await audit(root, registryOf({ "@example/tools": "1.0.0" }, {}));
    expect(result.entries[0]?.pinnedSubpaths).toEqual(["."]);
  });
});

describe("contracts the repository writes itself", () => {
  test("names them, and says which are not being watched", async () => {
    // The argument for looking at all: on a real application this audit covered
    // 1 of 35 dependencies, because the rest of what a model reads there was
    // generated in the repo, where there is no version and no registry.
    const root = project({});
    mkdirSync(join(root, ".agent"), { recursive: true });
    writeFileSync(
      join(root, ".agent", "tools.json"),
      JSON.stringify({
        tools: [
          {
            name: "host_get_record",
            description: "GET /api/candidates/{id}",
            inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
          },
        ],
      }),
      "utf8",
    );

    const result = await audit(root, registryOf({}, {}), {
      judge: { id: "test:judge", ask: async () => { throw new Error("authored discovery should not ask the judge"); } },
    });
    expect(result.entries).toEqual([]);
    expect(result.authored.map((c) => c.catalog)).toEqual([".agent/tools.json"]);
    expect(result.ai.judge.status).toBe("nothing_to_do");
    // Null baseline is the useful half: the file is there and nothing records
    // what it said last time, so a regeneration changes it silently.
    expect(result.authored[0]?.baseline).toBeNull();
    expect(result.authored[0]?.tools).toBe(1);
    expect(auditForAgent(result)).toMatchObject({
      verdict: "nothing-to-check",
      verdict_scope: "dependency_upgrades",
      authored_contracts_without_baseline: 1,
    });
  });

  test("a repo that writes none says so without a network call", async () => {
    const result = await audit(project({}), registryOf({}, {}));
    expect(result.authored).toEqual([]);
    expect(result.authoredNotes).toEqual([]);
  });
});

describe("what the audit does not get to look at", () => {
  function project(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), "stantal-gaps-"));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  }

  const registry = { manifest: async () => ({ version: "1.0.0" }) } as unknown as Registry;

  it("never lists stantal as a contract this project depends on", () => {
    const root = project({
      "package.json": JSON.stringify({ devDependencies: { stantal: "1.0.0" } }),
      "node_modules/stantal/package.json": JSON.stringify({ name: "stantal", version: "1.0.0", main: "index.js" }),
      "node_modules/stantal/index.js": 'export const tools = [{ name: "audit_project", description: "Audit.", inputSchema: { type: "object" } }];',
    });
    expect(contractDependencies(root)).toEqual([]);
  });

  it("does not report nothing to check about a monorepo root", async () => {
    const root = project({ "frontend/package.json": "{}", "packages/api/package.json": "{}" });
    const result = await auditProject({ directory: root, registry });
    expect(result.otherManifests).toEqual(["frontend/package.json", "packages/api/package.json"]);
    expect(auditVerdict(result)).toBe("unreadable");
  });

  it("finds the tools a repository writes in its own code", async () => {
    const root = project({
      "package.json": "{}",
      "lib/tools.ts": `import { tool } from "ai";
        import { z } from "zod";
        export const tools = { search: tool({ description: "Search.", inputSchema: z.object({ q: z.string() }) }) };`,
    });
    const result = await auditProject({ directory: root, registry });
    expect(result.authored.map((c) => [c.catalog, c.tools, c.baseline])).toEqual([["lib/tools.ts", 1, null]]);
  });

  it("counts a language it did not open", async () => {
    const root = project({ "package.json": "{}", "server/a.rs": "fn main() {}" });
    const result = await auditProject({ directory: root, registry });
    expect(result.authoredNotOpened).toEqual([{ extension: ".rs", files: 1 }]);
  });
});

describe("whether the AI layers ran", () => {
  // A judge that answers every question it is given, so a run can be told apart
  // from a judge that was available and asked nothing.
  const judge = {
    id: "test:judge",
    ask: async (questions: Array<{ id: string }>) => questions.map((q) => ({ id: q.id, verdict: "no" as const, quote: null })),
  };

  function upgrade() {
    const root = project({ "@example/tools": { version: "1.0.0", files: pack("@example/tools", PLAIN, []) } });
    const registry = registryOf(
      { "@example/tools": "2.0.0" },
      {
        "@example/tools@1.0.0": pack("@example/tools", PLAIN, []),
        "@example/tools@2.0.0": pack("@example/tools", PLAIN, ["target"]),
      },
    );
    return { root, registry };
  }

  it("says neither ran when there is no key, and how to turn them on", async () => {
    const { root, registry } = upgrade();
    const result = await audit(root, registry, { behaviourRequested: true });
    expect(result.ai.judge.status).toBe("no_key");
    expect(result.ai.behaviour.status).toBe("no_key");
    const agent = auditForAgent(result) as { ai_layers: { how_to_enable?: string } };
    expect(agent.ai_layers.how_to_enable).toContain("GEMINI_API_KEY");
  });

  it("tells a run that skipped Layer 2 apart from one that had no key for it", async () => {
    const { root, registry } = upgrade();
    const result = await audit(root, registry);
    expect(result.ai.behaviour.status).toBe("not_requested");
  });

  it("says the judge ran, and how much it answered", async () => {
    const { root, registry } = upgrade();
    const result = await audit(root, registry, { judge });
    expect(result.ai.judge).toEqual({ status: "ran", model: "test:judge", detail: "answered 1 question(s)" });
    const agent = auditForAgent(result) as { ai_layers: { how_to_enable?: string } };
    expect(agent.ai_layers.how_to_enable).toBeUndefined();
  });

  it("says a judge that was ready had nothing to decide, which is not the same as running", async () => {
    const root = project({ "@example/tools": { version: "2.0.0", files: pack("@example/tools", PLAIN, []) } });
    const result = await audit(root, registryOf({ "@example/tools": "2.0.0" }, {}), { judge });
    expect(result.ai.judge.status).toBe("nothing_to_do");
  });

  it("says a judge that failed, with its reason", async () => {
    const { root, registry } = upgrade();
    const failing = { id: "test:judge", ask: async () => { throw new Error("returned 429"); } };
    const result = await audit(root, registry, { judge: failing });
    expect(result.ai.judge.status).toBe("failed");
    expect(result.ai.judge.detail).toContain("429");
  });
});
