import { parseDocument } from "./manifest.js";

/**
 * Tool schemas kept as a Python dict literal -> a JSON tool manifest.
 *
 * The case, found on a real host: a repository keeps its model-facing tool set
 * in a Python module, as `TOOL_SCHEMAS: dict[str, dict] = { "search_web": {...},
 * ... }`, and the JSON or YAML documents beside it only name the tools. Read by
 * the JSON and YAML readers alone, that module is nothing, so the contract reads
 * as "none found" about a repository that hands a model real tools.
 *
 * This reads the dict *statically*. It finds a top-level dict assigned to a
 * name, brace-matches the literal, and hands it to the YAML parser already in
 * the tree, which takes a Python dict of double-quoted keys and values as-is.
 * Nothing is imported and nothing runs, so the "never execute extracted code"
 * rule holds with no sandbox.
 *
 * Scoped to a dict literal on purpose. Tools declared by a decorator and a
 * docstring, the other common Python shape, are not read here and would need a
 * real parser.
 *
 * Returns a JSON manifest string `{"tools": <dict>}`, which `extractFromManifest`
 * reads as a name-keyed descriptor map, or null when the file holds no such
 * dict. Null is "no contract here", never an empty contract.
 */
export function extractPythonToolDict(text: string): string | null {
  for (const open of assignmentBraces(text)) {
    const close = matchBrace(text, open);
    if (close === -1) continue;
    const parsed = parseDocument(text.slice(open, close + 1));
    if (!looksLikeToolMap(parsed)) continue;
    return JSON.stringify({ tools: parsed });
  }
  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Is this parsed value a map of tool name to descriptor?
 *
 * Every value has to be an object, so an ordinary settings dict of strings is
 * not mistaken for a contract, and at least one has to carry prose or a schema,
 * the two things only a tool descriptor holds. The discovery layer tightens
 * this further, dropping a map whose entries have neither a description nor a
 * parameter, so a stray match here is caught again there.
 */
function looksLikeToolMap(parsed: unknown): boolean {
  if (!isObject(parsed)) return false;
  const values = Object.values(parsed);
  if (values.length === 0 || !values.every(isObject)) return false;
  const DESCRIPTOR_KEYS = ["description", "parameters", "inputSchema", "input_schema"];
  return values.some((value) => DESCRIPTOR_KEYS.some((key) => key in value));
}

/**
 * The index of each `{` that opens a dict assigned to a top-level name.
 *
 * `NAME = {` and `NAME: type = {` both count; the type annotation cannot hold a
 * `=` or a newline, so a simple character class spans it. Anchored to the start
 * of a line so an expression mid-statement is not mistaken for an assignment.
 */
function* assignmentBraces(text: string): Generator<number> {
  const re = /(?:^|\n)[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*(?::[^=\n]*)?=[ \t]*\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    yield match.index + match[0].length - 1;
  }
}

/**
 * The index of the `}` that closes the `{` at `open`, or -1.
 *
 * String- and comment-aware, so a brace, a quote or a `#` inside a Python
 * string or comment does not move the depth. A string is skipped whole the
 * moment its opening quote is seen, so a `#` is only ever read outside one.
 */
function matchBrace(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'") {
      i = skipString(text, i);
      if (i === -1) return -1;
      continue;
    }
    if (c === "#") {
      const newline = text.indexOf("\n", i);
      if (newline === -1) return -1;
      i = newline;
      continue;
    }
    if (c === "{") depth += 1;
    else if (c === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The index of the last character of the string that opens at `start`.
 *
 * Handles single, double and triple quotes, and a backslash escape inside the
 * non-triple forms. Returns -1 for an unterminated string, which fails the
 * brace match rather than guessing where it ends.
 */
function skipString(text: string, start: number): number {
  const quote = text[start];
  if (text[start + 1] === quote && text[start + 2] === quote) {
    const end = text.indexOf(`${quote}${quote}${quote}`, start + 3);
    return end === -1 ? -1 : end + 2;
  }
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === quote) return i;
  }
  return -1;
}
