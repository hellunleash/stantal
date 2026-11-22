import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, describe, expect, test } from "vitest";
import { scriptedCaller, type CallRequest, type ToolChoice } from "./behaviour/caller.js";
import type { Intent } from "./behaviour/intent.js";
import { memoryRepoSource, type RepoSource } from "./blast/repo.js";
import { RegistryError, type Registry } from "./registry/npm.js";
import { buildManifestReport, buildReport, exitCodeFor, type BehaviourOptions } from "./report.js";

/** Offline: the fake registry writes the files a real unpack would. */
function registryOf(packages: Record<string, Record<string, string>>): Registry {
  return {
    async versions() {
      return [];
    },
    async manifest(name, spec) {
      const exact = spec.replace(/^[\^~]/, "");
      if (packages[`${name}@${exact}`] === undefined) throw new RegistryError(`no ${name}@${spec}`);
      return { version: exact, dependencies: {} };
    },
    async extract(name, version, destination) {
      const files = packages[`${name}@${version}`];
      if (files === undefined) throw new RegistryError(`no ${name}@${version}`);
      for (const [path, contents] of Object.entries(files)) {
        const full = join(destination, path);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, contents, "utf8");
      }
    },
  };
}

function cacheRoot(): string {
  return mkdtempSync(join(tmpdir(), "stantal-report-"));
}

const manifest = (exports: Record<string, string>) =>
  JSON.stringify({ name: "@example/tools", version: "0.0.0", exports });

function pack(tools: string): string {
  return `export const tools = ${tools};`;
}

const DESCRIBED = pack(`[{
  name: "build",
  description: "Build a screen. Pass \\\`slot\\\` only when the request names a place for it to land.",
  inputSchema: { type: "object", properties: { request: { type: "string" }, slot: { type: "string" } }, required: ["request"] },
}]`);

const BARE = pack(`[{
  name: "build",
  description: "Build a screen. Pass \\\`slot\\\` only when the request names a place for it to land.",
  inputSchema: { type: "object", properties: { request: { type: "string" }, slot: { type: "string" }, target: { type: "string" } }, required: ["request"] },
}]`);

/** Same tool, reworded: the sentence explaining `slot` is gone. */
const REWORDED = pack(`[{
  name: "build",
  description: "Build a screen.",
  inputSchema: { type: "object", properties: { request: { type: "string" }, slot: { type: "string" }, target: { type: "string" } }, required: ["request"] },
}]`);

const packFiles = (contents: string) => ({ "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": contents });

type Extra = { subpaths?: string[]; behaviour?: BehaviourOptions; repo?: RepoSource };

async function report(from: Record<string, string>, to: Record<string, string>, extra: Extra = {}) {
  return buildReport({
    package: "@example/tools",
    from: "1.0.0",
    to: "2.0.0",
    registry: registryOf({ "@example/tools@1.0.0": from, "@example/tools@2.0.0": to }),
    cacheRoot: cacheRoot(),
    ...(extra.subpaths ? { subpaths: extra.subpaths } : {}),
    ...(extra.behaviour ? { behaviour: extra.behaviour } : {}),
    ...(extra.repo ? { repo: extra.repo } : {}),
  });
}

const INTENTS: Intent[] = [
  { id: "i1", text: "make me a roles screen", slice: ["build"], expectsNoCall: false },
];

/**
 * A model that fills a field as soon as one is declared for it.
 *
 * Scripted rather than real, per `docs/how-to-move-fast.md`: a model in the
 * loop is slow, priced, and disagrees with itself, which makes a failing test
 * unreadable. It reads the schema it was handed so that "behaves differently on
 * version B" is expressible at all — a script that ignores its tools cannot say
 * anything about a contract.
 */
function fieldFillingCaller() {
  return scriptedCaller("test:model", (request: CallRequest): ToolChoice => {
    const tool = request.tools[0];

    // Seeding asks through the same caller, so the corpus request has to be
    // answered here too or the seeded path cannot be tested offline.
    if (tool?.name === "propose_intents") {
      return {
        kind: "tool_call",
        tool: "propose_intents",
        arguments: { intents: [{ text: "make me a roles screen", tools: ["build"], expectsNoCall: false }] },
      };
    }

    // A field the model was not shown is one it cannot fill. Filling it anyway
    // would be an invalid call, which is a different rule.
    const declared = tool !== undefined && "target" in tool.inputSchema.properties;
    return {
      kind: "tool_call",
      tool: "build",
      arguments: declared ? { request: "a roles screen", target: "Roles" } : { request: "a roles screen" },
    };
  });
}

describe("buildReport", () => {
  test("an unchanged contract is clean", async () => {
    const files = { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": DESCRIBED };
    const result = await report(files, files);
    expect(result.verdict).toBe("clean");
    expect(exitCodeFor(result.verdict)).toBe(0);
  });

  test("a new undocumented optional parameter is prose-risk", async () => {
    const result = await report(
      { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": DESCRIBED },
      { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": BARE },
    );
    expect(result.verdict).toBe("prose-risk");
    expect(result.surfaces[0]?.prose.findings.map((f) => f.target)).toEqual(["build.target"]);
    expect(exitCodeFor(result.verdict)).toBe(1);
  });

  test("reads every door the package declares, without being told", async () => {
    const files = {
      "package.json": manifest({ ".": "./index.js", "./pack": "./pack.js", "./other": "./other.js" }),
      "index.js": "export const version = 1;",
      "pack.js": DESCRIBED,
      "other.js": DESCRIBED,
    };
    const result = await report(files, files);
    // A package with three entry points has three contracts, and each is read
    // on its own. Two doors of one version routinely disagree.
    expect(result.surfaces.map((s) => s.subpath).sort()).toEqual([".", "./other", "./pack"]);
  });

  test("never reports clean when it could not read the package", async () => {
    const broken = { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": "export const = ;;;" };
    const result = await report(broken, broken, { subpaths: ["./pack"] });
    // Silence from a failed read is not evidence of no change.
    expect(result.verdict).toBe("unreadable");
    expect(exitCodeFor(result.verdict)).toBe(2);
  });

  test("a surface that did not exist before is not a pile of changes", async () => {
    const result = await report(
      { "package.json": manifest({ ".": "./index.js" }), "index.js": "export const v = 1;" },
      { "package.json": manifest({ ".": "./index.js", "./pack": "./pack.js" }), "index.js": "export const v = 2;", "pack.js": DESCRIBED },
    );
    const introduced = result.surfaces.find((s) => s.subpath === "./pack");
    expect(introduced?.comparison.kind).toBe("surface_introduced");
    expect(introduced?.comparison.diff).toBeNull();
  });

  test("a withdrawn entry point is breaking", async () => {
    const result = await report(
      { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": DESCRIBED },
      { "package.json": manifest({ ".": "./index.js" }), "index.js": "export const v = 2;" },
    );
    expect(result.verdict).toBe("structurally-breaking");
    expect(result.headline).toContain("./pack");
  });

  test("records that no judge ran, so an unconfirmed finding reads as one", async () => {
    const result = await report(
      { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": DESCRIBED },
      { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": BARE },
    );
    expect(result.judge).toBe("none");
    expect(result.surfaces[0]?.prose.findings[0]?.confidence).toBe("unconfirmed");
  });

});

describe("Layer 2 in the verdict", () => {
  test("a model seen doing something else is behaviour-breaking", async () => {
    const caller = fieldFillingCaller();
    const result = await report(packFiles(DESCRIBED), packFiles(BARE), {
      behaviour: { caller, intents: INTENTS },
    });

    expect(result.verdict).toBe("behaviour-breaking");
    expect(exitCodeFor(result.verdict)).toBe(1);
    expect(result.caller).toBe("test:model");
    expect(result.surfaces[0]?.behaviour?.findings.map((f) => f.rule)).toEqual(["new_field_used"]);
    expect(result.surfaces[0]?.behaviour?.findings[0]?.target).toBe("build.target");
    // The same pair also raises a prose finding. Behaviour outranks it, because
    // "a model did this" is a stronger claim than "a model might read this".
    expect(result.surfaces[0]?.prose.findings.map((f) => f.target)).toEqual(["build.target"]);
    expect(result.headline).toContain("`target`");
  });

  test("a model that cannot propose a corpus is reported, never silent", async () => {
    // A model that answers the corpus request with prose instead of calling
    // `propose_intents` leaves nothing to measure. Before this, Layer 2 simply
    // vanished and the report said `caller: none`, which reads as "no model was
    // configured". Those are opposite claims.
    const caller = scriptedCaller("test:refuses", () => ({ kind: "no_call", text: "which tools do you mean?" }));
    const result = await report(packFiles(DESCRIBED), packFiles(BARE), { behaviour: { caller } });

    expect(result.caller).toBe("test:refuses");
    expect(result.surfaces[0]?.behaviour?.findings).toEqual([]);
    expect(result.surfaces[0]?.behaviour?.skipped[0]?.reason).toContain("did not propose a corpus");
    // Nothing was measured, so nothing may be claimed from it.
    expect(result.verdict).toBe("prose-risk");
  });

  test("a provider that refuses the request degrades the run, never the report", async () => {
    // Found in a real install. One malformed outbound payload ended the whole
    // command with the provider's raw 400 and nothing else — no report, no
    // partial result, nothing naming it as ours. A user reads a provider error
    // and goes to check their credentials.
    const caller = scriptedCaller("test:400", () => {
      throw new Error("400 Bad Request: parameters.properties[choices].items: missing field.");
    });
    const result = await report(packFiles(DESCRIBED), packFiles(BARE), {
      behaviour: { caller, intents: INTENTS },
    });

    // Layers 0 and 1 already ran and are kept.
    expect(result.verdict).toBe("prose-risk");
    expect(result.surfaces[0]?.behaviour?.findings).toEqual([]);
    const reason = result.surfaces[0]?.behaviour?.skipped[0]?.reason ?? "";
    expect(reason).toContain("test:400 refused the request");
    // The provider's own words, so the reader can tell whose problem it is.
    expect(reason).toContain("items: missing field");
  });

  test("a provider that refuses the corpus request is reported the same way", async () => {
    const caller = scriptedCaller("test:seed400", () => {
      throw new Error("401 Unauthorized");
    });
    const result = await report(packFiles(DESCRIBED), packFiles(BARE), { behaviour: { caller } });

    expect(result.surfaces[0]?.behaviour?.skipped[0]?.reason).toContain(
      "could not be asked for a corpus: 401 Unauthorized",
    );
  });

  test("no caller is a normal run, not an error", async () => {
    const result = await report(packFiles(DESCRIBED), packFiles(BARE), { behaviour: { caller: null } });

    // The stated guarantee: a first run with no account and no key still gets a
    // full document and a clean exit, minus only the section a model fills in.
    expect(result.verdict).toBe("prose-risk");
    expect(exitCodeFor(result.verdict)).toBe(1);
    expect(result.caller).toBe("none");
    expect(result.surfaces[0]?.behaviour).toBeNull();
    expect(result.surfaces[0]?.prose.findings).toHaveLength(1);
  });

  test("stays off unless it is asked for, even with a caller in hand", async () => {
    const caller = fieldFillingCaller();
    const result = await report(packFiles(DESCRIBED), packFiles(BARE));

    // k calls per intent per side is real money, so having a model available is
    // never on its own a reason to spend it.
    expect(caller.calls).toHaveLength(0);
    expect(result.surfaces[0]?.behaviour).toBeNull();
    expect(result.caller).toBe("none");
    expect(result.verdict).toBe("prose-risk");
  });

  test("does not put a model in front of a contract that did not change", async () => {
    const caller = fieldFillingCaller();
    const result = await report(packFiles(DESCRIBED), packFiles(DESCRIBED), {
      behaviour: { caller, intents: INTENTS },
    });

    // Two rates measured off the same contract can differ by chance alone, so
    // running this would only ever manufacture a finding.
    expect(caller.calls).toHaveLength(0);
    // Said rather than silent, since `null` means nobody asked for this layer.
    expect(result.surfaces[0]?.behaviour?.skipped[0]?.reason).toContain("identical on both sides");
    expect(result.surfaces[0]?.behaviour?.findings).toEqual([]);
    expect(result.verdict).toBe("clean");
  });

  test("does not name a caller when no door actually ran Layer 2", async () => {
    // A configured caller is not a consulted one. Reporting the id here would
    // say a model looked and found nothing, when nothing was measured at all —
    // opposite claims, and the distinction the nullable field exists to keep.
    const caller = fieldFillingCaller();
    const result = await report(packFiles(DESCRIBED), packFiles(DESCRIBED), {
      behaviour: { caller, intents: INTENTS },
    });

    expect(result.caller).toBe("none");
  });

  test("seeds its corpus from the older side when none is supplied", async () => {
    const caller = fieldFillingCaller();
    const result = await report(packFiles(DESCRIBED), packFiles(REWORDED), {
      behaviour: { caller, seedCacheDir: cacheRoot() },
    });

    const seeded = caller.calls[0];
    expect(seeded?.tools[0]?.name).toBe("propose_intents");
    // The request describes the *older* contract. Seeding from the newer one
    // would write the intent against the prose under test, and the measurement
    // would be circular.
    expect(seeded?.intent).toContain("Pass `slot` only when");
    expect(result.surfaces[0]?.behaviour?.corpus).toBe(1);
    expect(result.verdict).toBe("behaviour-breaking");
  });

  test("skips a door where one side could not be read", async () => {
    const caller = fieldFillingCaller();
    const result = await report(
      { "package.json": manifest({ "./pack": "./pack.js" }), "pack.js": "export const = ;;;" },
      packFiles(BARE),
      { behaviour: { caller, intents: INTENTS }, subpaths: ["./pack"] },
    );

    // An unreadable side is not a model behaving differently, it is nothing to
    // show the model. Claiming otherwise would report our blind spot as theirs.
    expect(caller.calls).toHaveLength(0);
    expect(result.surfaces[0]?.behaviour).toBeNull();
    expect(result.verdict).not.toBe("behaviour-breaking");
  });
});

describe("exitCodeFor", () => {
  test("three values a CI step can branch on without parsing", () => {
    expect(exitCodeFor("clean")).toBe(0);
    expect(exitCodeFor("prose-risk")).toBe(1);
    expect(exitCodeFor("structurally-breaking")).toBe(1);
    expect(exitCodeFor("behaviour-breaking")).toBe(1);
    expect(exitCodeFor("unreadable")).toBe(2);
  });
});

describe("a withheld claim is not a clean bill", () => {
  const side = (tools: unknown[]) => ({ text: JSON.stringify({ tools }), origin: "t.json" });

  test("a suppressed structural claim blocks `clean`", async () => {
    // The failure this guards: a run withheld `tool_removed` because it could
    // not read the whole contract, then reported `clean`. The tool may well be
    // gone; the only reason nothing was said is that reading stopped short, and
    // a consumer acting on `clean` there has been actively misled.
    //
    // Prose gaps already blocked `clean` through `skipped`. Structural gaps did
    // not, so the two kinds of silence meant different things.
    const report = await buildManifestReport({
      package: "example",
      from: { version: "1", sources: [side([{ name: "alpha" }, { name: "beta" }])] },
      // `beta` is gone and one entry has no readable name, so the tool set is
      // unknown and the removal cannot be claimed.
      to: { version: "2", sources: [side([{ name: "alpha" }, { description: "nameless" }])] },
      judge: null,
    });

    const surface = report.surfaces[0]!;
    expect(surface.comparison.suppressed.length).toBeGreaterThan(0);
    expect(surface.comparison.diff?.changes ?? []).toEqual([]);
    expect(report.verdict).toBe("unreadable");
    expect(exitCodeFor(report.verdict)).toBe(2);
  });

  test("nothing withheld and nothing found really is clean", async () => {
    const report = await buildManifestReport({
      package: "example",
      from: { version: "1", sources: [side([{ name: "alpha" }])] },
      to: { version: "2", sources: [side([{ name: "alpha" }])] },
      judge: null,
    });

    expect(report.surfaces[0]!.comparison.suppressed).toEqual([]);
    expect(report.verdict).toBe("clean");
    expect(exitCodeFor(report.verdict)).toBe(0);
  });
});


describe("where a break meets the consumer's own code", () => {
  /** The older side ships `build`; the newer one renamed it and dropped it. */
  const RENAMED = pack(`[{
    name: "assemble",
    description: "Build a screen.",
    inputSchema: { type: "object", properties: { request: { type: "string" } }, required: ["request"] },
  }]`);

  const consumer = (source: string) =>
    memoryRepoSource({
      "package.json": JSON.stringify({ name: "app", dependencies: { "@example/tools": "^2.0.0" } }),
      "src/agent.ts": source,
    });

  test("joins a removed tool to the line that names it", async () => {
    // The whole point. Layer 0 knew `build` was removed and Layer 3 knew the
    // repo names it, and until these were joined a consumer with dead call
    // sites read exactly like one with none.
    const result = await report(packFiles(DESCRIBED), packFiles(RENAMED), {
      subpaths: ["./pack"],
      repo: consumer('const SYSTEM = "always call build first";\nexport const which = "build";\n'),
    });

    expect(result.verdict).toBe("structurally-breaking");
    expect(result.breaks.length).toBeGreaterThan(0);
    const first = result.breaks[0];
    expect(first?.rule).toBe("tool_removed");
    expect(first?.target).toBe("build");
    expect(first?.evidence.startsWith("src/agent.ts:")).toBe(true);
    expect(first?.detail).toContain("this line names it");
  });

  test("says nothing when the same break lands on nobody", async () => {
    // A repository that never names the tool. The change is just as breaking
    // and this section must stay empty, or it stops meaning anything.
    const result = await report(packFiles(DESCRIBED), packFiles(RENAMED), {
      subpaths: ["./pack"],
      repo: consumer("export const unrelated = 1;\n"),
    });

    expect(result.verdict).toBe("structurally-breaking");
    expect(result.breaks).toEqual([]);
  });

  test("a dependency reach is not a line that breaks", async () => {
    // Depending on the package is not the same as using the thing that went
    // away. Counting it here would make the section true of everybody.
    const result = await report(packFiles(DESCRIBED), packFiles(RENAMED), {
      subpaths: ["./pack"],
      repo: consumer("export const unrelated = 1;\n"),
    });
    expect(result.blast?.reaches.some((r) => r.kind === "dependency")).toBe(true);
    expect(result.breaks).toEqual([]);
  });

  test("is empty when no repository was read", async () => {
    // Null blast means nobody looked. An empty list here has to mean "we looked
    // and it lands on nothing", never "we did not look".
    const result = await report(packFiles(DESCRIBED), packFiles(RENAMED), { subpaths: ["./pack"] });
    expect(result.blast).toBeNull();
    expect(result.breaks).toEqual([]);
  });

  test("a prose finding nobody quotes stays out of this list", async () => {
    // A deleted sentence on its own is a claim about how a model reads. It
    // earns a place here only when the consumer's own files still contain it,
    // and this repository does not.
    const result = await report(packFiles(DESCRIBED), packFiles(REWORDED), {
      subpaths: ["./pack"],
      repo: consumer('const SYSTEM = "always call build first";\n'),
    });

    expect(result.surfaces[0]?.prose.findings.length).toBeGreaterThan(0);
    expect(result.breaks).toEqual([]);
  });

  /**
   * The deepest case on the whole page, and the one no other tool can see.
   *
   * The consumer copied a sentence of the tool description into their system
   * prompt. The provider rewrote the description and dropped it. Semver, the
   * type-checker, every contract test and the HTTP wire all pass, and the
   * prompt now instructs a model about behaviour the contract no longer
   * describes.
   */
  test("joins a deleted sentence to the prompt that still quotes it", async () => {
    const result = await report(packFiles(DESCRIBED), packFiles(REWORDED), {
      subpaths: ["./pack"],
      repo: memoryRepoSource({
        "package.json": JSON.stringify({ name: "app", dependencies: { "@example/tools": "^2.0.0" } }),
        "src/agent.ts": "export const which = 1;\n",
        // Copied out of the docs, backticks and all, which is what a person
        // does. Nothing in this file imports the package or names the tool.
        "prompts/system.md":
          "You are a builder.\n\nPass `slot` only when the request names a place for it to land.\n",
      }),
    });

    const stale = result.breaks.filter((b) => b.reach === "stale_quote");
    expect(stale.length).toBeGreaterThan(0);
    // "Pass `slot` only when…" is a mode switch, which is the sharpest kind of
    // guidance to lose and the exact shape of the anchoring case.
    expect(stale[0]?.rule).toBe("mode_switch_changed");
    expect(stale[0]?.evidence).toBe("prompts/system.md:3");
    expect(stale[0]?.detail).toContain("quotes a sentence the newer version deleted");
  });
});

/**
 * The RFS's own example, reduced to a fixture.
 *
 * An HTTP API has no package, no version to bump and no type-checker. Its
 * operations are identified by `operationId` in the contract and by a path or
 * an SDK resource in the consumer's code, and until those were joined Layer 3
 * returned nothing on every API — the one case where nothing else is looking
 * either.
 */
describe("an API change, met by the code that calls it", () => {
  const spec = (required: string[]) => ({
    name: "spec.json",
    text: JSON.stringify({
      openapi: "3.1.0",
      paths: {
        "/v1/account_sessions": {
          post: {
            operationId: "PostAccountSessions",
            summary: "Create an Account Session",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { account: { type: "string" }, components: { type: "string" } },
                    required,
                  },
                },
              },
            },
          },
        },
      },
    }),
  });

  const apiReport = (repo: RepoSource) =>
    buildManifestReport({
      package: "example-api",
      from: { version: "before", sources: [spec(["account"])] },
      to: { version: "after", sources: [spec(["account", "components"])] },
      judge: null,
      repo,
    });

  test("joins a new required parameter to an SDK call site", async () => {
    const report = await apiReport(
      memoryRepoSource({
        "package.json": JSON.stringify({ name: "shop" }),
        "src/billing.ts": "await client.accountSessions.create({ account });\n",
      }),
    );

    expect(report.verdict).toBe("structurally-breaking");
    const hit = report.breaks.find((b) => b.reach === "endpoint_reference");
    expect(hit?.evidence).toBe("src/billing.ts:1");
    // Named as a resource match, because that is what it is: the consumer's
    // code contains the resource, never the operationId.
    expect(hit?.detail).toContain("resource this operation belongs to");
  });

  test("joins it to a raw HTTP call by the exact path", async () => {
    const report = await apiReport(
      memoryRepoSource({
        "package.json": JSON.stringify({ name: "shop" }),
        "src/billing.ts": 'await fetch("https://api.example.com/v1/account_sessions", { method: "POST" });\n',
      }),
    );

    const hit = report.breaks.find((b) => b.reach === "endpoint_reference");
    expect(hit?.detail).toContain("names `/v1/account_sessions`");
  });

  test("stays silent about a repository that calls something else", async () => {
    // The section is only worth anything if it can be empty.
    const report = await apiReport(
      memoryRepoSource({
        "package.json": JSON.stringify({ name: "shop" }),
        "src/billing.ts": "await client.invoices.list();\n",
      }),
    );

    expect(report.verdict).toBe("structurally-breaking");
    expect(report.breaks).toEqual([]);
  });
});

describe("a headline about an entry point", () => {
  const MANIFEST = JSON.stringify({ name: "@example/pack", version: "1.0.0", exports: { "./pack": "./pack.js" } });
  const TOOLS = 'export const tools = [{ name: "search", description: "Search.", inputSchema: { type: "object" } }];';

  it("does not call an entry point gone when only its tools left", async () => {
    const result = await report(
      { "package.json": MANIFEST, "pack.js": TOOLS },
      { "package.json": MANIFEST, "pack.js": "export const nothing = 1;" },
    );
    expect(result.headline).toContain("still exists");
    expect(result.headline).not.toContain("no longer exists");
  });

  it("does when the package stopped exporting it", async () => {
    const empty = JSON.stringify({ name: "@example/pack", version: "1.0.0", exports: { "./other": "./other.js" } });
    const result = await report(
      { "package.json": MANIFEST, "pack.js": TOOLS },
      { "package.json": empty, "other.js": "export const nothing = 1;" },
    );
    expect(result.headline).toContain("no longer exists");
  });
});
