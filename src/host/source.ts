import { present } from "../behaviour/caller.js";
import { fsCodeSource, fsForeignSource, gitIgnored, type RepoSource } from "../blast/repo.js";
import { isPresent } from "../contract/surface.js";
import { extractFromSourceFile } from "../extract/module.js";
import { fsPackageSource } from "../extract/package-source.js";
import {
  discoverHostContracts,
  type Discovery,
  type DiscoveryNote,
  type DiscoveryOptions,
  type HostContract,
} from "./discover.js";

/**
 * Contracts a repository writes as code, not as a data file.
 *
 * `discover.ts` was written against a host that generated `.vendo/tools.json`, so
 * it opens documents and nothing else. The more common way to hand a model tools
 * is to write them:
 *
 * ```ts
 * readFile: tool({ description: "Read a file.", inputSchema: z.object({ path: z.string() }) }),
 * ```
 *
 * On `lmnr` that meant "125 document(s) read, none found" about a repository whose
 * agent has four tools, and the audit then told the agent to say nothing about it.
 *
 * **Read, never run**, by the same reader a published package gets.
 *
 * **Stored as a document.** A contract in source has no file to copy, so it is
 * rendered to the JSON a model would be shown, and that is what goes in a baseline
 * and gets compared. So every layer downstream sees an ordinary manifest, and the
 * baseline diffs as tool descriptions instead of as somebody's refactor. Moving a
 * tool definition around changes nothing a model reads, so it changes nothing here.
 */

/** Where code is kept that hands no real model anything. Skipped, like a lockfile. */
const NOT_THE_CONTRACT = /(^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|fixtures?|e2e|examples?|stories|mocks?)\//i;
const NOT_THE_CONTRACT_FILE = /\.(?:test|spec|stories|d)\.[cm]?[jt]sx?$/i;

/** Cheap gate before a parse, for the same reason `discover.ts` has one. */
const MENTIONS_A_TOOL = /\b(?:tool|registerTool|addTool|defineTool)\s*\(|\binputSchema\b|\binput_schema\b|\bparameters\s*:/;

/** Languages in the tree that this reader does not open, and how many files of each. */
export type NotOpened = { extension: string; files: number };

export type RepoDiscovery = Discovery & { notOpened: NotOpened[] };

export type SourceDiscovery = {
  contracts: HostContract[];
  notes: DiscoveryNote[];
  scanned: number;
  /** The document each source contract reads as, by path. */
  rendered: Map<string, string>;
};

export function discoverSourceContracts(root: string): SourceDiscovery {
  const code = fsCodeSource(root);
  const candidates = code.files().filter((path) => !NOT_THE_CONTRACT.test(`/${path}`) && !NOT_THE_CONTRACT_FILE.test(path));
  const ignored = gitIgnored(root, candidates);
  const packageSource = fsPackageSource(root);

  const contracts: HostContract[] = [];
  const notes: DiscoveryNote[] = [];
  const rendered = new Map<string, string>();
  let scanned = 0;

  for (const path of candidates) {
    if (ignored.has(path)) continue;
    scanned += 1;

    const text = code.read(path);
    if (text === null || !MENTIONS_A_TOOL.test(text)) continue;

    const result = extractFromSourceFile({ package: path, version: "source", source: packageSource, path });
    if (!isPresent(result)) {
      // Only the two that are gaps. `no_descriptors` is us reading the file and
      // finding it holds none, which is most files that mention `parameters:`.
      if (result.absence.reason === "descriptors_unreadable") {
        notes.push({ where: path, detail: `declares tools this reader could not name: ${result.absence.checked[0] ?? path}` });
      } else if (result.absence.reason === "unparseable") {
        notes.push({ where: path, detail: "mentions tools and could not be parsed" });
      }
      continue;
    }

    // The test `discover.ts` applies to a data file, and for the same reason: a
    // list of things with names is not a list of tools.
    const tools = result.contract.tools;
    const described = tools.filter((tool) => (tool.description ?? "").length > 0).length;
    const withParams = tools.filter((tool) => tool.params.length > 0).length;
    if (described === 0 && withParams === 0) continue;

    if (result.notes.length > 0) {
      const first = result.notes[0];
      notes.push({
        where: path,
        detail: `${result.notes.length} part(s) of this contract could not be read, so nothing is claimed about them. First: ${first?.detail ?? "unknown"}`,
      });
    }

    contracts.push({
      catalog: path,
      sources: [path],
      tools: tools.length,
      withParams,
      why: "defined in source code, read without running it",
    });
    rendered.set(path, `${JSON.stringify({ tools: present(result.contract) }, null, 2)}\n`);
  }

  return { contracts, notes, scanned, rendered };
}

/** Languages present that nobody here opened. A gap in us, reported by count. */
export function foreignSource(root: string): NotOpened[] {
  const counts = new Map<string, number>();
  for (const path of fsForeignSource(root).files()) {
    const extension = path.slice(path.lastIndexOf("."));
    counts.set(extension, (counts.get(extension) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([extension, files]) => ({ extension, files }))
    .sort((a, b) => b.files - a.files || a.extension.localeCompare(b.extension));
}

/** The same repository, answering a source contract's path with its rendered document. */
function withRendered(repo: RepoSource, rendered: ReadonlyMap<string, string>): RepoSource {
  return {
    files: () => repo.files(),
    read: (path) => rendered.get(path) ?? repo.read(path),
    packageJson: () => repo.packageJson(),
  };
}

/**
 * Every contract this repository writes, in a document or in code.
 *
 * Returns the repository to read them through, since a source contract's document
 * only exists here. Handing callers the original would make `snapshot` compare the
 * rendered baseline against a TypeScript file.
 */
export function discoverRepoContracts(
  root: string,
  documents: RepoSource,
  options: Omit<DiscoveryOptions, "ignored"> = {},
): { discovery: RepoDiscovery; repo: RepoSource } {
  const fromDocuments = discoverHostContracts(documents, {
    ...options,
    ignored: gitIgnored(root, documents.files()),
  });
  const fromSource = discoverSourceContracts(root);

  return {
    discovery: {
      contracts: [...fromDocuments.contracts, ...fromSource.contracts].sort((a, b) => a.catalog.localeCompare(b.catalog)),
      notes: [...fromDocuments.notes, ...fromSource.notes],
      ignored: fromDocuments.ignored,
      scanned: fromDocuments.scanned + fromSource.scanned,
      notOpened: foreignSource(root),
    },
    repo: withRendered(documents, fromSource.rendered),
  };
}
