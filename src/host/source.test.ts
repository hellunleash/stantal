import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fsJsonSource } from "../blast/repo.js";
import { baselinePath } from "./baseline.js";
import { saveSnapshots, snapshotHostContracts } from "./snapshot.js";
import { discoverRepoContracts, discoverSourceContracts, foreignSource } from "./source.js";

/**
 * Contracts written as code. Fixtures are generic and hand-written, each exercising
 * one behaviour. The tool shape is the Vercel AI SDK's, which is the one that was
 * reading as nothing.
 */

const TOOLS = `import { tool } from "ai";
import { z } from "zod";
export const makeTools = (vfs: Record<string, string>) => ({
  readFile: tool({
    description: "Read a file. Pass \`path\` relative to the project root.",
    inputSchema: z.object({ path: z.string() }),
    execute: async ({ path }: { path: string }) => vfs[path] ?? "",
  }),
  validate: tool({ description: "Check the file.", inputSchema: z.object({}) }),
});
`;

let root: string;

function write(files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "stantal-source-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("discoverSourceContracts", () => {
  it("reads tools out of TypeScript, without running it", () => {
    write({ "lib/agent/tools.ts": TOOLS });

    const found = discoverSourceContracts(root);

    expect(found.contracts.map((c) => [c.catalog, c.tools, c.withParams])).toEqual([["lib/agent/tools.ts", 2, 1]]);
    expect(found.notes).toEqual([]);
    const rendered = JSON.parse(found.rendered.get("lib/agent/tools.ts") ?? "{}") as {
      tools: Array<{ name: string; description: string; inputSchema: { required?: string[] } }>;
    };
    expect(rendered.tools.map((t) => t.name)).toEqual(["readFile", "validate"]);
    expect(rendered.tools[0]?.inputSchema.required).toEqual(["path"]);
  });

  it("reads JSX, and a tool written as const", () => {
    write({
      "app/tools.tsx": `import { tool } from "ai";
        import { z } from "zod";
        export const Panel = () => <div className="a">{1}</div>;
        export const tools = { search: tool({ description: "Search." as const, parameters: z.object({ q: z.string() }) }) };`,
    });
    expect(discoverSourceContracts(root).contracts.map((c) => c.tools)).toEqual([1]);
  });

  it("leaves tests and fixtures out, since they hand no real model anything", () => {
    write({
      "tests/agent.ts": TOOLS,
      "src/agent.test.ts": TOOLS,
      "src/__fixtures__/agent.ts": TOOLS,
      "src/types.d.ts": "export declare const tool: (x: unknown) => unknown;",
    });
    expect(discoverSourceContracts(root).contracts).toEqual([]);
  });

  it("does not read data that only looks like a tool", () => {
    // Each of these reached a real report before the reader learned to decline it.
    write({
      "lang/signatures.ts": `export const signatures = {
        arrayMap: { name: "arrayMap", parameters: [{ name: "f", type: "lambda" }], description: "Applies f." },
      };`,
      "ui/list.tsx": `export const normalize = (raw: { name: string; description: string; parameters: string }) => {
        const { name, description, parameters } = raw;
        return { name, description, parameters };
      };`,
    });
    const found = discoverSourceContracts(root);
    expect(found.contracts).toEqual([]);
    expect(found.notes).toEqual([]);
  });

  it("says so when a file uses the helper and no tool can be named", () => {
    write({
      "lib/dynamic.ts": `import { tool } from "ai";
        export const build = (config: unknown[]) => config.map((c) => tool(c as never));`,
    });
    const found = discoverSourceContracts(root);
    expect(found.contracts).toEqual([]);
    expect(found.notes[0]?.where).toBe("lib/dynamic.ts");
  });

  it("reports a part it could not read, rather than a tool that takes nothing", () => {
    write({
      "lib/tools.ts": `import { tool } from "ai";
        import { schema } from "@/schemas";
        export const tools = { search: tool({ description: "Search.", inputSchema: schema }) };`,
    });
    const found = discoverSourceContracts(root);
    expect(found.contracts.map((c) => c.tools)).toEqual([1]);
    expect(found.notes[0]?.detail).toContain("could not be read");
  });
});

describe("foreignSource", () => {
  it("counts the languages nobody opened", () => {
    write({ "server/a.rs": "fn main() {}", "server/b.rs": "fn b() {}", "api/c.go": "package main" });
    expect(foreignSource(root)).toEqual([
      { extension: ".rs", files: 2 },
      { extension: ".go", files: 1 },
    ]);
  });
});

describe("a baseline for a source contract", () => {
  async function snapshot() {
    return snapshotHostContracts({ root, repo: fsJsonSource(root) });
  }

  function save(): void {
    const documents = fsJsonSource(root);
    const { discovery, repo } = discoverRepoContracts(root, documents);
    const written = saveSnapshots(root, repo, discovery.contracts);
    expect(written.every((w) => w.error === null)).toBe(true);
  }

  it("has none to begin with, and says so", async () => {
    write({ "lib/tools.ts": TOOLS });
    const result = await snapshot();
    expect(result.entries.map((e) => [e.contract.catalog, e.baseline])).toEqual([["lib/tools.ts", null]]);
  });

  it("is stored as JSON, so it cannot break the repository's own type-check", () => {
    write({ "lib/tools.ts": TOOLS });
    save();
    const dir = join(root, baselinePath("lib/tools.ts").split("/").join("/"));
    const stored = readdirSync(dir).filter((name) => name !== "stantal.json");
    expect(stored).toEqual(["0-tools.ts.json"]);
    expect(() => JSON.parse(readFileSync(join(dir, "0-tools.ts.json"), "utf8")) as unknown).not.toThrow();
  });

  it("compares clean when only the code around a tool moved", async () => {
    write({ "lib/tools.ts": TOOLS });
    save();
    write({ "lib/tools.ts": `// a comment and a refactor\n${TOOLS.replace("makeTools", "createTools")}` });
    const result = await snapshot();
    expect(result.entries[0]?.report?.verdict).toBe("clean");
  });

  it("finds the sentence somebody deleted, which is the whole point", async () => {
    write({ "lib/tools.ts": TOOLS });
    save();
    write({ "lib/tools.ts": TOOLS.replace(" Pass `path` relative to the project root.", "") });
    const result = await snapshot();
    const rules = result.entries[0]?.report?.surfaces.flatMap((s) => s.prose.findings.map((f) => f.rule));
    expect(rules).toContain("guidance_removed");
  });

  it("finds a short sentence that names a parameter, which length alone would drop", async () => {
    const source = `import { tool } from "ai";
      import { z } from "zod";
      export const tools = { strReplace: tool({
        description: "Replace text in a file. oldStr must appear exactly once.",
        inputSchema: z.object({ oldStr: z.string(), newStr: z.string() }),
      }) };`;
    write({ "lib/tools.ts": source });
    save();
    write({ "lib/tools.ts": source.replace(" oldStr must appear exactly once.", "") });
    const result = await snapshot();
    const findings = result.entries[0]?.report?.surfaces.flatMap((s) => s.prose.findings) ?? [];
    expect(findings.map((f) => [f.rule, f.target])).toEqual([["guidance_removed", "strReplace.oldStr"]]);
  });

  it("finds that sentence when what remains looks like the whole", async () => {
    // The real description of lmnr's `strReplace`. Most of the words survive the
    // cut, so unless the two sentences are told apart nothing reads as deleted.
    const source = `import { tool } from "ai";
      import { z } from "zod";
      export const tools = { strReplace: tool({
        description: "Replace the first exact occurrence of oldStr with newStr in a file. oldStr must appear exactly once.",
        inputSchema: z.object({ path: z.string(), oldStr: z.string(), newStr: z.string() }),
      }) };`;
    write({ "lib/tools.ts": source });
    save();
    write({ "lib/tools.ts": source.replace(" oldStr must appear exactly once.", "") });
    const result = await snapshot();
    const findings = result.entries[0]?.report?.surfaces.flatMap((s) => s.prose.findings) ?? [];
    expect(findings.map((f) => f.evidence.quote)).toEqual(["oldStr must appear exactly once."]);
  });

  it("finds a removed tool", async () => {
    write({ "lib/tools.ts": TOOLS });
    save();
    write({ "lib/tools.ts": TOOLS.replace(/ {2}validate: tool\(.*\n/, "") });
    const result = await snapshot();
    expect(result.entries[0]?.report?.verdict).toBe("structurally-breaking");
  });
});
