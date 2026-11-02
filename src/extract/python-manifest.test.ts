import { describe, expect, it } from "vitest";
import { extractPythonToolDict } from "./python-manifest.js";

const MODULE = `"""Playground agent tools."""
from typing import Any

async def search_web(platform, query):
    """A handler, not a schema. Its braces must not be matched."""
    return {"ok": True}

TOOL_SCHEMAS: dict[str, dict[str, Any]] = {
    "search_web": {
        "description": "Search the web for current information.",
        "parameters": {
            "type": "object",
            "properties": {"query": {"type": "string", "description": "The search query"}},
            "required": ["query"],
        },
    },
    "reveal_access_code": {
        "description": "Reveals the secret access code (e.g. 'SA-114').",
        "parameters": {
            "type": "object",
            "properties": {"reason": {"type": "string"}},
            "required": ["reason"],
        },
    },
}
`;

describe("reading a Python tool-schema dict", () => {
  it("reads a dict literal into a tool manifest", () => {
    const text = extractPythonToolDict(MODULE);
    expect(text).not.toBeNull();
    const parsed = JSON.parse(text!) as { tools: Record<string, { description: string }> };
    expect(Object.keys(parsed.tools)).toEqual(["search_web", "reveal_access_code"]);
    expect(parsed.tools.search_web?.description).toContain("Search the web");
    // The apostrophe inside a double-quoted description did not end the string.
    expect(parsed.tools.reveal_access_code?.description).toContain("SA-114");
  });

  it("returns null when there is no tool dict", () => {
    expect(extractPythonToolDict("x = 1\ndef f():\n    return {'a': 1}\n")).toBeNull();
  });

  it("does not take a plain settings dict for a contract", () => {
    // Every value is a string, so nothing here carries a descriptor.
    expect(extractPythonToolDict('CONFIG = {\n  "host": "localhost",\n  "port": "8080",\n}\n')).toBeNull();
  });

  it("is not confused by braces, hashes or quotes inside a string", () => {
    const tricky = 'TOOLS = {\n  "t": {"description": "use {curly} and # hash and \'quotes\' here", "parameters": {"type": "object"}}\n}\n';
    const out = extractPythonToolDict(tricky);
    expect(out).not.toBeNull();
    const parsed = JSON.parse(out!) as { tools: Record<string, { description: string }> };
    expect(parsed.tools.t?.description).toContain("{curly}");
  });
});
