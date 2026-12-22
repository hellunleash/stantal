import { valid } from "semver";
import { openApiOperationLocations, type OperationLocation } from "../extract/openapi.js";
import { parseDocument } from "../extract/manifest.js";
import type { Report, SurfaceReport } from "../report.js";

export type Citation = { label: string; location?: string; url?: string };

type ContractSource = {
  files: Citation[];
  operations: Record<string, OperationLocation>;
};

export type ManifestCitations = {
  before: ContractSource;
  after: ContractSource;
  repository?: string;
  testOutput?: Citation;
};

export function httpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
  return undefined;
}

export function contractSource(
  sources: readonly { text: string; origin?: string }[],
  firstUrl?: string,
): ContractSource {
  const first = sources[0];
  return {
    files: sources.map((source, index) => ({
      label: source.origin ?? `manifest ${index + 1}`,
      ...(index === 0 && firstUrl !== undefined ? { url: firstUrl } : {}),
    })),
    operations: first === undefined ? {} : openApiOperationLocations(parseDocument(first.text)),
  };
}

/** Locate the older and newer definitions of one normalized tool or operation. */
export function definitionCitations(report: Report, surface: SurfaceReport, name: string): Citation[] {
  return (["before", "after"] as const).flatMap((side): Citation[] => {
    const source = report.citations?.[side];
    const extracted = side === "before" ? surface.from : surface.to;
    const version = side === "before" ? report.subject.from : report.subject.to;
    const found = extracted.present && extracted.contract.tools.some((tool) => tool.name === name);
    const absent = !found && extracted.present && extracted.fidelity === "complete";
    const state = found ? "" : absent ? ` · ${name} absent` : ` · ${name} not located`;

    if (source !== undefined) {
      const operation = Object.hasOwn(source.operations, name) ? source.operations[name] : undefined;
      return source.files.map((file, index) => ({
        ...file,
        label: `${side === "before" ? "Before" : "After"} · ${file.label}${index === 0 && operation !== undefined
          ? ` · ${operation.method} ${operation.path}` : state || ` · ${name}`}`,
        ...(index === 0 && operation !== undefined ? { location: operation.pointer } : {}),
      }));
    }

    // A versioned package page is useful even when extraction could not name a
    // particular definition file. A local build label must stay a local label.
    const packageName = report.subject.package.split("/").map(encodeURIComponent).join("/");
    const url = report.subject.ecosystem === "npm" && valid(version) !== null
      ? `https://www.npmjs.com/package/${packageName}/v/${encodeURIComponent(version)}`
      : undefined;
    return [{
      label: `${side === "before" ? "Before" : "After"} · ${version}${state || ` · ${name}`}`,
      ...(url === undefined ? {} : { url }),
    }];
  });
}

export function codeCitation(reference: string, repository?: string): Citation {
  const match = /^([^:]+):(\d+)$/.exec(reference);
  const path = match?.[1];
  const base = repository === undefined ? undefined : httpUrl(repository);
  if (path === undefined || base === undefined || path.startsWith("/") || path.split("/").includes("..")) {
    return { label: reference };
  }
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${path.split("/").map(encodeURIComponent).join("/")}`;
  url.hash = `L${match?.[2]}`;
  return { label: reference, url: url.href };
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

export function citationText(source: Citation): string {
  return [source.label, source.location, source.url].filter((part) => part !== undefined).join(" · ");
}

export function citationHtml(source: Citation): string {
  const label = escapeHtml(source.label);
  const url = source.url === undefined ? undefined : httpUrl(source.url);
  const link = url === undefined ? label : `<a href="${escapeHtml(url)}">${label}</a>`;
  return source.location === undefined ? link : `${link} · <code>${escapeHtml(source.location)}</code>`;
}
