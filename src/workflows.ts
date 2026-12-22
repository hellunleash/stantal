import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseDocument } from "./extract/manifest.js";
import { openApiWorkflowInputs } from "./extract/openapi.js";
import type { Report, SurfaceReport } from "./report.js";
import { citationHtml, citationText, codeCitation, definitionCitations, escapeHtml, type Citation } from "./verdict/citations.js";

const Mapping = z.object({
  workflows: z.array(z.object({
    name: z.string().trim().min(1),
    operations: z.array(z.string().trim().min(1)).nonempty(),
    // npm needs a shell on Windows. Permit script names only, including colons.
    script: z.string().regex(/^[a-z0-9][a-z0-9:._-]*$/i),
  }).strict()).nonempty(),
}).strict();

export type WorkflowCheck = {
  name: string;
  script: string;
  changed: string[];
  missing: string[];
  status: "unchanged" | "selected" | "passed" | "failed" | "unverified";
  detail?: string;
  evidence: { operation: string; definitions: Citation[]; references: Citation[] }[];
  testOutput?: Citation;
};

export function checkWorkflows(options: {
  mapping: string;
  directory: string;
  report: Report;
  surface: SurfaceReport;
  before: { path: string; text: string };
  after: { path: string; text: string };
  run: boolean;
}): WorkflowCheck[] {
  const { mapping, directory, report, surface, before, after, run } = options;
  const { workflows } = Mapping.parse(JSON.parse(readFileSync(mapping, "utf8")));
  if (new Set(workflows.map(({ name }) => name)).size !== workflows.length) {
    throw new Error(`${mapping} contains duplicate workflow names`);
  }
  if (surface.comparison.kind === "not_comparable") {
    throw new Error(`cannot select workflow tests: ${surface.comparison.note}`);
  }

  if (run) {
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
      scripts?: Record<string, unknown>;
    };
    for (const { script } of workflows) {
      if (!Object.hasOwn(manifest.scripts ?? {}, script) || typeof manifest.scripts?.[script] !== "string") {
        throw new Error(`workflow script ${script} is missing from package.json in ${directory}`);
      }
    }
  }

  const names = new Set(workflows.flatMap(({ operations }) => operations));
  const beforeHttp = openApiWorkflowInputs(parseDocument(before.text), names);
  const afterHttp = openApiWorkflowInputs(parseDocument(after.text), names);
  const prior = new Map(surface.from.present ? surface.from.contract.tools.map((tool) => [tool.name, tool]) : []);
  const next = new Map(surface.to.present ? surface.to.contract.tools.map((tool) => [tool.name, tool]) : []);
  const changed = new Set([...names].filter((name) =>
    !isDeepStrictEqual(prior.get(name), next.get(name)) ||
    !isDeepStrictEqual(beforeHttp.get(name), afterHttp.get(name)),
  ));

  const runs = new Map<string, ReturnType<typeof spawnSync>>();
  return workflows.map(({ name, script, operations }): WorkflowCheck => {
    const ids = [...new Set(operations)];
    const affected = ids.filter((id) => changed.has(id));
    const check = {
      name, script,
      changed: affected,
      missing: ids.filter((id) => !prior.has(id) && !next.has(id)),
      evidence: affected.map((operation) => ({
        operation,
        definitions: definitionCitations(report, surface, operation),
        references: [...new Set(report.blast?.reaches.filter((reach) => reach.target === operation &&
          (reach.kind === "tool_reference" || reach.endpointMatch === "exact"),
        ).map((reach) => reach.evidence))].map((reference) => codeCitation(reference, report.citations?.repository)),
      })),
    };
    if (check.missing.length > 0) return { ...check, status: "unverified" };
    if (check.changed.length === 0) return { ...check, status: "unchanged" };
    if (!run) return { ...check, status: "selected" };
    const output = report.citations?.testOutput;
    const executed = output === undefined ? check : { ...check, testOutput: output };

    let result = runs.get(script);
    if (result === undefined) {
      process.stderr.write(`\nStantal workflow: ${name} (npm run ${script})\n`);
      const windows = process.platform === "win32";
      // On Windows npm is a .cmd shim. The validated script name is one shell word.
      result = spawnSync(windows ? `npm run ${script}` : "npm", windows ? [] : ["run", script], {
        cwd: directory,
        shell: windows,
        stdio: ["ignore", 2, 2],
        windowsHide: true,
        env: {
          ...process.env,
          STANTAL_BEFORE_CONTRACT: resolve(before.path),
          STANTAL_AFTER_CONTRACT: resolve(after.path),
        },
      });
      runs.set(script, result);
    }
    if (result.error || result.status === null) {
      const detail = result.error?.message ?? `test process stopped (${result.signal ?? "unknown reason"})`;
      return { ...executed, status: "unverified", detail };
    }
    if (result.status === 0) return { ...executed, status: "passed" };
    return { ...executed, status: "failed", detail: `test exited ${result.status}` };
  });
}

export function renderWorkflowChecks(checks: readonly WorkflowCheck[], format: "text" | "markdown" | "html" = "text"): string {
  const html = format === "html";
  const plain = format === "text" ? (value: string) => value.replace(/[\r\n]/g, " ") : escapeHtml;
  const inline = format === "text" ? plain : (value: string) => `<code>${escapeHtml(value)}</code>`;
  const cite = format === "text" ? citationText : citationHtml;
  const lines = [html ? "<section><h2>Workflow checks</h2><ul>" : format === "markdown" ? "## Stantal workflow checks" : "Workflow checks", ""];
  for (const check of checks) {
    const evidence = [
      ...check.changed.map((name) => `changed ${inline(name)}`),
      ...check.missing.map((name) => `could not find ${inline(name)} in either contract`),
      ...(check.detail === undefined ? [] : [plain(check.detail)]),
    ];
    const outcome = evidence.length > 0 ? ` · ${evidence.join(" · ")}` : " · no mapped change";
    const status = html ? `<strong>${check.status}</strong>` : format === "markdown" ? `**${check.status}**` : check.status;
    const row = `${status} · ${plain(check.name)} · ${inline(`npm run ${check.script}`)}${outcome}`;
    const sources = check.evidence.flatMap(({ operation, definitions, references }) => [
      `${inline(operation)} · ${definitions.map(cite).join(" → ")}`,
      ...references.map((reference) => `Code reference for ${inline(operation)} · ${cite(reference)}`),
    ]);
    if (check.testOutput !== undefined) sources.push(cite(check.testOutput));
    if (html) {
      const citations = sources.length === 0 ? "" : `<ul>${sources.map((source) => `<li>${source}</li>`).join("")}</ul>`;
      lines.push(`<li>${row}${citations}</li>`);
    } else {
      lines.push(`- ${row}`, ...sources.map((source) => `  - ${source}`));
    }
  }
  if (html) lines.push("</ul></section>");
  return `${lines.join("\n")}\n`;
}
