import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { exportedSubpaths, fsPackageSource } from "./extract/package-source.js";
import { extractFromModule } from "./extract/module.js";
import { packageDirectory } from "./testkit.js";
import { testFileName } from "./emit/vitest.js";
import { hostReadiness, type HostReadiness } from "./emit/host.js";
import {
  buildReport,
  countFindings,
  CONTRACT_UNCHANGED,
  type BehaviourOptions,
  type Report,
  type VerdictLevel,
} from "./report.js";
import type { Registry } from "./registry/npm.js";
import type { Judge } from "./prose/judge.js";
import type { UsageProfile } from "./usage/otel.js";
import { fsJsonSource, type RepoSource } from "./blast/repo.js";
import type { DiscoveryNote, HostContract } from "./host/discover.js";
import { baselinePath, loadBaseline } from "./host/baseline.js";
import { discoverRepoContracts, type NotOpened } from "./host/source.js";

/**
 * The whole product with no arguments.
 *
 *     npx stantal
 *
 * Every other command in this CLI asks the user to already know something: a
 * package name, two versions, which door to read. Almost nobody knows those
 * before they have a problem, and by then it is not a warning, it is an
 * incident. This command asks for nothing and answers the question anyone
 * standing in a repository actually has — is any of this about to move under
 * me, and what should I do about it.
 *
 * **It reads and it ranks. It never writes.** Writing contract tests is a real
 * change to somebody's repository, and a no-argument command that edits files
 * on first run is how a tool gets uninstalled. The plan ends by naming the
 * command that writes, and that command runs because it was asked for.
 */

/** One contract-bearing dependency, and what it is about to do to you. */
export type AuditEntry = {
  package: string;
  /** The version resolved in node_modules right now. */
  installed: string;
  /** What a fresh install would give you today, or null when the registry could not say. */
  latest: string | null;
  /** The subpaths that actually ship tools. Not every door of the package. */
  subpaths: string[];
  tools: number;
  /** Subpaths that already have contract tests on disk. */
  pinnedSubpaths: string[];
  /**
   * The verdict on installed -> latest, or null when there was none to reach.
   *
   * Null is never a pass. `note` says which kind of null it is, because "you
   * are already on the newest release" and "we could not fetch it" are
   * opposite claims and only one of them lets you stop reading.
   */
  report: Report | null;
  note: string | null;
};

/**
 * A contract this repository writes itself, and whether it is being watched.
 *
 * Dependencies are only half of what hands a model tools. On a real application
 * this audit covered **1 of 35** of them, because the rest of its model-facing
 * contract was generated in the repo: no version, no registry, no range, and so
 * invisible to every check above. Naming them costs one offline walk.
 */
export type AuthoredContract = HostContract & {
  /** Where its baseline is stored, or null when nothing has been recorded yet. */
  baseline: string | null;
};

export type AuditResult = {
  directory: string;
  /** Every dependency declared in the manifest, contract-bearing or not. */
  declared: number;
  /** Contract-bearing dependencies, worst first. */
  entries: AuditEntry[];
  /**
   * Contracts written in this repository rather than installed into it.
   *
   * Listed, never compared. A comparison needs a baseline, and saving one is a
   * write — the one thing this command does not do.
   */
  authored: AuthoredContract[];
  /** Documents discovery could not read. A gap, never a finding. */
  authoredNotes: DiscoveryNote[];
  /** Languages in this tree that no reader here opens, with a file count for each. */
  authoredNotOpened: NotOpened[];
  /**
   * Dependencies with an entry point we could not read and none we could.
   *
   * They are not in `entries`, because nothing says they hand a model tools. They
   * are not cleared either, because we could not look.
   */
  unread: UnreadDependency[];
  /**
   * Manifests further down, when this directory has none of its own.
   *
   * A monorepo's root declares nothing, so reading it alone reports "nothing to
   * check" about a repository that may depend on anything.
   */
  otherManifests: string[];
  /** Whether anything here could run the tests `pin` would write. */
  readiness: HostReadiness;
  /** Whether each layer that calls a model ran, and if not, why not. */
  ai: AiLayers;
  generatedAt: string;
};

/**
 * What happened to one of the two layers that call a model.
 *
 * Both are optional, and that is why this exists. A run without them still gives
 * a full answer from the other layers, so nothing looks wrong, and a person reads
 * "unconfirmed" or an empty behaviour section as the tool having looked. It had
 * not. So the run says which layers ran, and how to turn on the ones that did not.
 */
export type AiLayerStatus = "ran" | "no_key" | "not_requested" | "nothing_to_do" | "failed";

export type AiLayer = {
  status: AiLayerStatus;
  /** The model that ran it, or would have. Null when there is none. */
  model: string | null;
  detail: string;
};

export type AiLayers = { judge: AiLayer; behaviour: AiLayer };

/** What to tell somebody who wants the AI layers on. Their key, and their bill. */
export const ENABLE_AI_LAYERS =
  "add ANTHROPIC_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY to .env.local or .env in this project, " +
  "keep that file out of git, and run the audit again. The calls use your key and are billed to you.";

export type UnreadDependency = { package: string; version: string; subpaths: string[] };

export type AuditOptions = {
  directory: string;
  registry: Registry;
  judge?: Judge | null;
  /** Distinguish an explicit opt-out from a missing key in the audit report. */
  judgeDisabled?: boolean;
  /** Layer 3. The audit runs inside a repository by definition, so this is normally set. */
  repo?: RepoSource;
  /**
   * Traces of what this project's agent actually called.
   *
   * Additive: it turns a finding on a tool that is genuinely in use into an
   * observed reach, and never clears one. Left unset, every answer here is
   * exactly what it was.
   */
  usage?: UsageProfile;
  cacheRoot?: string;
  /** Where contract tests live, for the already-pinned check. */
  testDir?: string;
  concurrency?: number;
  onProgress?: (done: number, total: number, pkg: string) => void;
  /**
   * Whoever ran this asked for Layer 2. Read only when `behaviour` is unset, to
   * tell "asked, and there was no key" apart from "never asked".
   */
  behaviourRequested?: boolean;
  /**
   * Layer 2, per pair. Left unset it does not run and no model is ever called.
   *
   * Never on by default, so the command somebody types casually cannot turn into
   * k calls per request per side per dependency. Typing `--behaviour` is not
   * casual, and it used to be dropped here without a word: the run reported
   * `behavioural: 0` having never asked a model anything.
   */
  behaviour?: BehaviourOptions;
};

/**
 * Which installed dependencies ship a contract a model reads.
 *
 * Offline and quick, because it is the first question and a slow first question
 * does not get asked twice.
 *
 * Lives here rather than beside the MCP server so the default CLI path does not
 * pull the MCP SDK in behind it. The server is a front end for this function,
 * not its owner.
 */
export function contractDependencies(directory: string): Array<{
  package: string;
  version: string;
  subpaths: string[];
  tools: number;
}> {
  return scanDependencies(directory).contracts;
}

function scanDependencies(directory: string): {
  contracts: Array<{ package: string; version: string; subpaths: string[]; tools: number }>;
  unread: UnreadDependency[];
} {
  const manifest = readManifest(directory);
  if (manifest === null) return { contracts: [], unread: [] };

  const out: Array<{ package: string; version: string; subpaths: string[]; tools: number }> = [];
  const unread: UnreadDependency[] = [];
  for (const name of declaredDependencies(manifest)) {
    // Stantal's own server is not a contract this project depends on. Listing it
    // has every project asked to pin contract tests for the tool asking.
    if (name === "stantal") continue;
    const dir = packageDirectory(name, directory);
    if (dir === null) continue;
    const source = fsPackageSource(dir);
    const own = source.packageJson();
    if (own === null) continue;
    const version = typeof own["version"] === "string" ? own["version"] : "unknown";

    const withTools: string[] = [];
    const notRead: string[] = [];
    let tools = 0;
    for (const subpath of exportedSubpaths(own)) {
      const result = extractFromModule({ package: name, version, subpath, source });
      if (result.present && result.contract.tools.length > 0) {
        withTools.push(subpath);
        tools += result.contract.tools.length;
      } else if (!result.present && result.absence.reason === "descriptors_unreadable") {
        notRead.push(subpath);
      }
    }
    // Only packages that actually hand a model a tool set. Listing every
    // dependency would bury the handful that matter under a hundred that
    // cannot be affected by any of this.
    if (withTools.length > 0) out.push({ package: name, version, subpaths: withTools, tools });
    else if (notRead.length > 0) unread.push({ package: name, version, subpaths: notRead });
  }
  return { contracts: out, unread };
}

/** Manifests one or two levels down, for a directory that has none of its own. */
function nestedManifests(directory: string): string[] {
  const found: string[] = [];
  const skip = new Set(["node_modules", "dist", "build", "vendor", "target"]);
  const walk = (relative: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(join(directory, relative), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".") || skip.has(entry.name)) continue;
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (existsSync(join(directory, child, "package.json"))) found.push(`${child}/package.json`);
      if (depth > 1) walk(child, depth - 1);
    }
  };
  walk("", 2);
  return found.sort();
}

function readManifest(directory: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Every dependency named in the manifest, deduplicated and sorted. */
export function declaredDependencies(manifest: Record<string, unknown>): string[] {
  const named = new Set<string>();
  for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const block = manifest[field];
    if (block !== null && typeof block === "object") {
      for (const name of Object.keys(block as Record<string, unknown>)) named.add(name);
    }
  }
  return [...named].sort();
}

/**
 * Rank, worst first — the same order `report.ts` folds surfaces in, for the
 * same reason. `unreadable` outranks `clean` because a run that read nothing
 * must never present as a run that found nothing.
 *
 * An entry with no report at all sorts last, whatever the reason. It is either
 * already current or it could not be reached, and neither is an action.
 */
const RANK: Record<VerdictLevel, number> = {
  "behaviour-breaking": 0,
  "structurally-breaking": 1,
  "prose-risk": 2,
  unreadable: 3,
  clean: 4,
};

function rankOf(entry: AuditEntry): number {
  return entry.report === null ? 5 : RANK[entry.report.verdict];
}

/** How many places in this repository an entry's findings touch. */
export function reachCount(entry: AuditEntry): number {
  return entry.report?.blast?.reaches.length ?? 0;
}

/** True when the installed version is already the newest published one. */
export function isCurrent(entry: AuditEntry): boolean {
  return entry.latest !== null && entry.latest === entry.installed;
}

/**
 * A dependency the audit failed to reach, as distinct from one it read and
 * cleared. Only the second lets a caller stop reading.
 */
export function isUnreachable(entry: AuditEntry): boolean {
  return entry.report === null && !isCurrent(entry);
}

/**
 * The findings are real, and the range this project declares already excludes
 * every version carrying them.
 *
 * Worth its own answer because the advice is the opposite of the general case.
 * Telling somebody to hold a package their own manifest already holds is noise,
 * and noise in a list of four things to do is how the list stops being read.
 * What they need to know is narrower: this one is handled until you widen the
 * range, so do not widen it yet.
 *
 * Read off the `kind`, never the sentence. The wording is for people.
 */
export function heldByRange(entry: AuditEntry): boolean {
  return rangeHolds(entry.report);
}

/**
 * The same question, asked of a report rather than an audit row.
 *
 * One implementation, because `doctor` asks it about a single package and the
 * audit asks it about every one. Two copies would eventually disagree, and the
 * direction they would disagree in is the dangerous one: this is the predicate
 * that decides whether somebody is told to do nothing.
 */
export function rangeHolds(report: Report | null): boolean {
  const blast = report?.blast;
  if (blast === undefined || blast === null) return false;
  if (blast.reaches.length > 0 || blast.notes.length > 0) return false;
  return blast.filtered.length > 0 && blast.filtered.every((f) => f.kind === "range_excludes");
}

async function pooled<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await fn(item, index);
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * installed -> latest, not installed -> whatever your range allows.
 *
 * The range question belongs to Layer 3, and it is asked about a finding that
 * already exists. This one is about the upgrade sitting in front of you right
 * now: the one an agent is about to take, or a bot is about to open a PR for.
 * Resolving the `latest` dist-tag is exactly what `npm install <pkg>` does, so
 * the pair compared is the pair a person would actually end up with.
 */
export async function auditProject(options: AuditOptions): Promise<AuditResult> {
  const { directory, registry } = options;
  const testDir = options.testDir ?? "stantal";
  const manifest = readManifest(directory);
  const { contracts: deps, unread } = scanDependencies(directory);
  let done = 0;

  const entries = await pooled(deps, options.concurrency ?? 4, async (dep) => {
    const pinnedSubpaths = dep.subpaths.filter((subpath) =>
      existsSync(join(directory, testDir, testFileName(dep.package, subpath))),
    );

    const base: AuditEntry = {
      package: dep.package,
      installed: dep.version,
      latest: null,
      subpaths: dep.subpaths,
      tools: dep.tools,
      pinnedSubpaths,
      report: null,
      note: null,
    };

    const finish = (entry: AuditEntry): AuditEntry => {
      options.onProgress?.(++done, deps.length, dep.package);
      return entry;
    };

    let latest: string;
    try {
      latest = (await registry.manifest(dep.package, "latest")).version;
    } catch (error) {
      // A registry we could not reach is a gap in our reading, never a clean
      // result. Said out loud, with the reason, so nobody reads silence here
      // as "this one is fine".
      return finish({ ...base, note: `could not reach the registry — ${message(error)}` });
    }

    if (latest === dep.version) {
      return finish({ ...base, latest, note: "already on the newest release" });
    }

    try {
      const report = await buildReport({
        package: dep.package,
        from: dep.version,
        to: latest,
        registry,
        // Every entry point, not only the ones with tools today. Narrowing here is
        // what let this say `clean` where `stantal <pkg> <from> <to>` said
        // `unreadable` about the same pair, and it hid an entry point that gains
        // its first tool in the newer release.
        ...(options.judge === undefined ? {} : { judge: options.judge }),
        ...(options.behaviour === undefined ? {} : { behaviour: options.behaviour }),
        ...(options.repo === undefined ? {} : { repo: options.repo }),
        ...(options.usage === undefined ? {} : { usage: options.usage }),
        ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
      });
      return finish({ ...base, latest, report });
    } catch (error) {
      return finish({ ...base, latest, note: `could not compare — ${message(error)}` });
    }
  });

  entries.sort((a, b) => {
    const byRank = rankOf(a) - rankOf(b);
    if (byRank !== 0) return byRank;
    // Within a verdict, the one that touches more of this repository first.
    const byReach = reachCount(b) - reachCount(a);
    if (byReach !== 0) return byReach;
    // Then the ones the consumer's own range already excludes, last. The
    // finding is real, but there is nothing here to do about it today.
    const byHeld = Number(heldByRange(a)) - Number(heldByRange(b));
    if (byHeld !== 0) return byHeld;
    return a.package.localeCompare(b.package);
  });

  // Offline, and it stays offline: a walk over the repo's own documents and code,
  // parsed and never run. Nothing is fetched, so this costs nothing on the run a
  // first-time user makes.
  const { discovery } = discoverRepoContracts(directory, fsJsonSource(directory));
  const authored: AuthoredContract[] = discovery.contracts.map((contract) => {
    let baseline: string | null = null;
    try {
      baseline = loadBaseline(directory, contract.catalog) === null ? null : baselinePath(contract.catalog);
    } catch {
      // A broken baseline is not a saved one. `stantal snapshot` says what is
      // wrong with it; here it is enough that nothing is being watched.
      baseline = null;
    }
    return { ...contract, baseline };
  });

  return {
    directory,
    declared: manifest === null ? 0 : declaredDependencies(manifest).length,
    entries,
    authored,
    authoredNotes: discovery.notes,
    authoredNotOpened: discovery.notOpened,
    unread,
    otherManifests: manifest === null ? nestedManifests(directory) : [],
    readiness: hostReadiness(directory),
    ai: aiLayers(options, entries),
    generatedAt: new Date().toISOString(),
  };
}

/** Read off the reports, so it says what happened rather than what was configured. */
function aiLayers(options: AuditOptions, entries: readonly AuditEntry[]): AiLayers {
  const surfaces = entries.flatMap((entry) => entry.report?.surfaces ?? []);
  const noKey = "no model key was found";

  let judge: AiLayer;
  const judgeId = options.judge?.id ?? null;
  if (judgeId === null) {
    judge = options.judgeDisabled === true
      ? { status: "not_requested", model: null, detail: "Judge was disabled with --no-judge" }
      : { status: "no_key", model: null, detail: noKey };
  } else {
    const failed = surfaces.map((s) => s.prose.judgeError).find((e) => e !== undefined);
    const asked = surfaces.reduce((n, s) => n + (s.prose.asked ?? 0), 0);
    judge =
      failed !== undefined
        ? { status: "failed", model: judgeId, detail: failed }
        : asked > 0
          ? { status: "ran", model: judgeId, detail: `answered ${asked} question(s)` }
          : { status: "nothing_to_do", model: judgeId, detail: "no finding needed a judgement call" };
  }

  let behaviour: AiLayer;
  const caller = options.behaviour?.caller ?? null;
  if (options.behaviour === undefined || caller === null) {
    behaviour =
      options.behaviourRequested === true
        ? { status: "no_key", model: null, detail: noKey }
        : { status: "not_requested", model: null, detail: "Layer 2 was not asked for. Run with --behaviour, or behaviour: true" };
  } else {
    const runs = surfaces.flatMap((s) => (s.behaviour === null ? [] : [s.behaviour]));
    const measured = runs.filter((run) => run.corpus > 0);
    const calls = measured.reduce((n, run) => n + run.stats.hits + run.stats.misses, 0);
    const problem = runs.flatMap((run) => run.skipped).find((skip) => skip.reason !== CONTRACT_UNCHANGED);
    behaviour =
      measured.length > 0
        ? { status: "ran", model: caller.id, detail: `${calls} model call(s) across ${measured.length} entry point(s)` }
        : problem !== undefined
          ? { status: "failed", model: caller.id, detail: problem.reason }
          : {
              status: "nothing_to_do",
              model: caller.id,
              detail: "no upgrade here changes a contract a model is shown, so there was nothing to compare",
            };
  }

  return { judge, behaviour };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The one line at the top, and what the exit code is derived from.
 *
 * Folded the way a single report folds its surfaces: worst wins, and
 * `unreadable` is not a pass. A dependency the audit could not reach leaves it
 * unable to say clean, exactly as an unreadable surface does inside one report
 * — because a CI step that goes green after failing to look is the precise
 * false claim this tool exists to avoid.
 */
/**
 * The audit, shaped for whoever has to act on it.
 *
 * A full report per dependency is tens of kilobytes of nested detail, and
 * burying the one line that matters inside it is the same failure this project
 * exists to find. Every field here is one an agent is told to branch on.
 *
 * **One shape, two doors.** The `audit_project` tool and `stantal --json`
 * return this, because `AGENTS.md` documents these names and then names
 * `stantal --json` as the fallback for exactly the case where the MCP server
 * has not started yet. Two shapes meant the fallback path was the one path
 * where nothing an agent had been told to look for existed, and its own rule
 * is to say nothing about a condition it cannot see. Found in a real install.
 */
export function auditForAgent(result: AuditResult): Record<string, unknown> {
  return {
      verdict: auditVerdict(result),
      verdict_scope: "dependency_upgrades",
      authored_contracts_without_baseline: result.authored.filter((contract) => contract.baseline === null).length,
      // These statuses describe the model calls the dependency audit made.
      ai_layers: {
        judge: result.ai.judge,
        behaviour: result.ai.behaviour,
        ...(result.ai.judge.status === "no_key" || result.ai.behaviour.status === "no_key"
          ? { how_to_enable: ENABLE_AI_LAYERS }
          : {}),
      },
      declared_dependencies: result.declared,
      contract_dependencies: result.entries.length,
      can_run_tests: result.readiness.hasRunner,
      missing_for_tests: result.readiness.missing,
      // A test command that exists and cannot run Vitest suites. Without this an
      // agent tells a project with a working test suite that it has none.
      other_test_runner: result.readiness.otherRunner,
      // This directory declares nothing and these do. Not "nothing to check".
      other_manifests: result.otherManifests,
      // No tools read, and an entry point we could not read. Not cleared.
      unread_dependencies: result.unread,
      // Contracts written here rather than installed. On a real application
      // the dependency list covered 1 of 35, because the rest of what a model
      // reads was generated in the repo. An agent that only ever saw the
      // dependencies would confidently report a repo as covered when most of
      // its contract was never looked at.
      authored_contracts: result.authored.map((contract) => ({
        catalog: contract.catalog,
        documents: contract.sources,
        tools: contract.tools,
        // False means nothing is watching it: there is no saved copy, so a
        // regeneration cannot be compared against anything.
        has_baseline: contract.baseline !== null,
      })),
      authored_unreadable: result.authoredNotes.map((n) => ({ where: n.where, detail: n.detail })),
      authored_not_opened: result.authoredNotOpened,
      dependencies: result.entries.map((entry) => ({
        package: entry.package,
        installed: entry.installed,
        latest: entry.latest,
        upgrade_available: entry.latest !== null && !isCurrent(entry),
        tools: entry.tools,
        subpaths: entry.subpaths,
        pinned: entry.pinnedSubpaths.length === entry.subpaths.length,
        unpinned_subpaths: entry.subpaths.filter((s) => !entry.pinnedSubpaths.includes(s)),
        verdict: entry.report?.verdict ?? null,
        headline: entry.report?.headline ?? null,
        findings: entry.report === null ? null : countFindings(entry.report),
        reaches:
          entry.report?.blast?.reaches.slice(0, 8).map((r) => ({
            kind: r.kind,
            target: r.target,
            evidence: r.evidence,
          })) ?? null,
        // The findings are real and this project's declared range admits
        // none of the versions carrying them. Different advice from both
        // "nothing reaches you" and "hold it", so it travels separately.
        held_by_declared_range: heldByRange(entry),
        // Kept, never collapsed into the verdict. "We could not read this"
        // and "we read it and it is fine" are opposite claims.
        unreachable: isUnreachable(entry),
        note: entry.note,
      })),
  };
}

export function auditVerdict(result: AuditResult): VerdictLevel | "nothing-to-check" {
  const verdicts = result.entries
    .map((e) => e.report?.verdict)
    .filter((v): v is VerdictLevel => v !== undefined);
  const unreachable = result.entries.some(isUnreachable);

  if (verdicts.length === 0) {
    if (unreachable || result.otherManifests.length > 0) return "unreadable";
    return result.entries.length === 0 ? "nothing-to-check" : "clean";
  }

  const worst = verdicts.reduce((a, b) => (RANK[a] <= RANK[b] ? a : b));
  return unreachable && RANK[worst] > RANK.unreadable ? "unreadable" : worst;
}
