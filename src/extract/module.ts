import type { AnyNode, Expression, ObjectExpression, Property } from "acorn";
import { toolFrom } from "../contract/from-json-schema.js";
import {
  fidelityOf,
  type ExtractionNote,
  type SurfaceAbsenceReason,
  type SurfaceResult,
} from "../contract/surface.js";
import {
  EXTRACTOR_VERSION,
  type Contract,
  type Ecosystem,
  type Param,
  type Surface,
  type Tool,
} from "../contract/types.js";
import { evaluate, isUnresolved, unwrapTypeScript } from "./js-literal.js";
import { ModuleGraph, type ParsedModule } from "./module-bindings.js";
import { resolveEntryPoint, type EntryCondition, type PackageSource } from "./package-source.js";
import { looksLikeZod, readZodSchema, zodNamespaces, type ZodContext } from "./zod-schema.js";

/**
 * Module-pack adapter.
 *
 * Reads the tool descriptors a package hands a host loop, out of the exact file
 * the host's entry point resolves to.
 *
 * Two rules shape this:
 *
 * 1. **Per surface, never per package.** A package can hand different tool sets
 *    to different doors, and prose present on one door can be absent from
 *    another. Searching the package for a sentence would find it wherever it
 *    lives and report no problem. So extraction is pinned to one entry point,
 *    plus the barrel files that entry point re-exports — nothing else.
 *
 * 2. **Read, never run.** The descriptors are folded out of the source text.
 *    Installing hundreds of versions of arbitrary packages and importing them is
 *    a supply-chain exposure, and a contract read from a running copy is not
 *    cheaper or truer than one read from the bytes.
 *
 * What that costs: a descriptor assembled at runtime cannot be read. Every such
 * gap becomes a note, and a surface with notes is `partial` — which stops later
 * layers from turning our blind spot into the package's missing guidance.
 */

/** Key names under which the ecosystems put a tool's JSON Schema. */
const SCHEMA_KEYS = ["inputSchema", "input_schema", "parameters", "schema", "input"] as const;

/**
 * The keys a *bare* object literal must carry to count as a descriptor.
 *
 * `input` is deliberately absent. It is a real schema key — `defineTool` uses
 * it — but only where a registration call vouches for the object. On its own,
 * `{ name, input }` describes a form field as readily as a tool.
 */
const LITERAL_SCHEMA_KEYS = SCHEMA_KEYS.filter((key) => key !== "input");

export type ModuleExtractOptions = {
  package: string;
  version: string;
  source: PackageSource;
  ecosystem?: Ecosystem;
  /** Which door this is. Recorded on the contract; two doors never compare as one. */
  surface?: Surface;
  /** Subpath a consumer would import, e.g. "." or "./ai-sdk". */
  subpath?: string;
  condition?: EntryCondition;
  conditions?: readonly string[];
};

type DescriptorSite = {
  /** The node the evidence points at. An object literal, or a class body. */
  node: AnyNode;
  module: ParsedModule;
  /**
   * A descriptor assembled from somewhere other than one object literal.
   *
   * Set for class-based tools, where the name is a static assignment after the
   * class and the description is set on `this` in the constructor. Nothing is
   * one object there, so the reader is handed the merged map instead.
   */
  properties?: Map<string, Expression>;
  /**
   * Set when the tool's name is a sibling argument rather than a key in the
   * descriptor — `server.registerTool(name, config, handler)`. The object alone
   * does not say what it is called.
   */
  nameNode?: Expression;
  /** Set when the description is a bare argument, as in the older `tool()` signature. */
  descriptionNode?: Expression;
  /**
   * Set when the tool's name is the key it is filed under rather than a field.
   *
   * `{ list_projects: { description, parameters } }` — the key is the identity
   * and the value never repeats it. Nothing in the value is an expression that
   * evaluates to the name, so the name arrives as a string.
   */
  nameLiteral?: string;
  /**
   * Set when the schema *is* an argument rather than a key inside a descriptor.
   *
   * `server.tool(name, description, schema, ...)` passes the shape directly.
   * Searching that object for an `inputSchema` key finds nothing, and the tool
   * gets reported as taking no parameters — a false claim about a real API.
   */
  schemaNode?: Expression;
};

/** The descriptor's keys, however they were assembled. */
function propertiesOf(site: DescriptorSite): Map<string, Expression> {
  if (site.properties !== undefined) return site.properties;
  return site.node.type === "ObjectExpression" ? propertyMap(site.node) : new Map();
}

/** `pack.js:412`, or just the file when the parser gave no location. */
function evidenceAt(site: DescriptorSite): string {
  const line = site.node.loc?.start.line;
  return line === undefined ? site.module.path : `${site.module.path}:${line}`;
}

// --- AST scanning -----------------------------------------------------------

function isNode(value: unknown): value is AnyNode {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

/**
 * Iterative walk. Dist files run to tens of thousands of lines, and a recursive
 * walk over one is a stack overflow waiting to happen during a backfill.
 */
function walk(root: AnyNode, visit: (node: AnyNode) => void): void {
  const stack: AnyNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    visit(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) stack.push(item);
      } else if (isNode(value)) {
        stack.push(value);
      }
    }
  }
}

/** Static key of a property, without evaluating anything. */
function staticKey(property: Property): string | null {
  if (property.kind !== "init" || property.computed) return null;
  if (property.key.type === "Identifier") return property.key.name;
  if (property.key.type === "Literal" && typeof property.key.value === "string") return property.key.value;
  return null;
}

function propertyMap(node: ObjectExpression): Map<string, Expression> {
  const out = new Map<string, Expression>();
  for (const property of node.properties) {
    if (property.type !== "Property") continue;
    const key = staticKey(property);
    if (key !== null) out.set(key, property.value as Expression);
  }
  return out;
}

/**
 * A tool descriptor is an object carrying a name and an argument schema.
 *
 * Deliberately shape-based rather than name-based: the same shape is what MCP,
 * the Anthropic API and every host pack put on the wire, so one rule covers all
 * of them and no per-vendor branch is ever needed.
 */
function isDescriptor(node: AnyNode): node is ObjectExpression {
  if (node.type !== "ObjectExpression") return false;
  const keys = propertyMap(node);
  if (!keys.has("name")) return false;
  if (isOpenApiParameter(keys) || hasListForParameters(keys)) return false;
  // The same structured-output format as `structuredOutputFormat`, in the form the
  // Responses API takes it, with the type sitting beside the name.
  const type = keys.get("type");
  if (type?.type === "Literal" && type.value === "json_schema") return false;
  // `{ name, schema }` with nothing else is how a database table or an enum is
  // described: `drizzle-orm` has it on 147 entry points. Prose is what says this one
  // is written for a caller. The other keys are tool vocabulary and stand alone.
  if (!keys.has("description") && !LITERAL_SCHEMA_KEYS.some((key) => key !== "schema" && keys.has(key))) return false;
  // The stricter set on purpose. A bare object literal has no registration call
  // vouching for it, and `{ name, input }` is an ordinary shape for things that
  // are not tools at all — a form field, a test case, a CLI argument.
  return LITERAL_SCHEMA_KEYS.some((key) => keys.has(key));
}

/**
 * The structured-output format, under the key every provider API gives it.
 *
 * ```js
 * response_format: { type: "json_schema", json_schema: { name, description, schema, strict } }
 * ```
 *
 * A name, prose and a schema, describing the shape of the model's answer. It is
 * never a tool. Every AI SDK provider sends it, so each of them read as declaring
 * a tool whose name could not be read.
 */
function structuredOutputFormat(node: AnyNode): AnyNode | null {
  if (node.type !== "Property" || node.computed) return null;
  const key = node.key.type === "Identifier" ? node.key.name : node.key.type === "Literal" ? node.key.value : null;
  return key === "json_schema" || key === "jsonSchema" ? (node.value as AnyNode) : null;
}

/** Where OpenAPI lets a parameter live. Its own vocabulary, and no tool format uses it. */
const OPENAPI_PARAMETER_LOCATIONS = new Set(["query", "path", "header", "cookie", "body", "formData"]);

/**
 * One parameter of an HTTP endpoint, documented in OpenAPI's own shape.
 *
 * ```js
 * { name: "id_token_hint", in: "query", description: "...", required: false, schema: { type: "string" } }
 * ```
 *
 * It has a name, prose and a schema, and it is not a tool. `better-auth` ships
 * these in the metadata of every endpoint, which read as 46 tools across 17 entry
 * points. Layer 2 then wrote requests against them and reported 26 `measured`
 * findings about models losing tools no model was ever given. So this is the
 * misread that does the most damage: the layers above it trust what they are
 * handed, and a model will happily confirm a contract that does not exist.
 *
 * `in` is the discriminator because it is required by the OpenAPI spec and means
 * nothing in any tool format.
 */
function isOpenApiParameter(keys: ReadonlyMap<string, Expression>): boolean {
  const location = keys.get("in");
  return (
    location !== undefined &&
    location.type === "Literal" &&
    typeof location.value === "string" &&
    OPENAPI_PARAMETER_LOCATIONS.has(location.value)
  );
}

/**
 * `parameters` written as a list, which is not a schema in any tool format.
 *
 * ```js
 * cli({ name: "watch", parameters: ["<script path>"], flags, help })
 * { name: "arrayMap", parameters: [{ name: "func", type: "lambda" }], returnType: "Array(T)" }
 * ```
 *
 * The first is a command in `tsx`. The second is a ClickHouse function signature
 * for an editor's autocomplete, 131 of them in `lmnr`, and an API reference has the
 * same shape. A tool's `parameters` is a JSON Schema, an object or an expression
 * that builds one. Reading a list as one also yields a tool with no parameters at
 * all, which is false even when the rest is right.
 */
function hasListForParameters(keys: ReadonlyMap<string, Expression>): boolean {
  return keys.get("parameters")?.type === "ArrayExpression";
}

/**
 * Registration calls that name a tool and describe it in separate arguments.
 *
 * The whole `McpServer` family registers this way, so a reader that only
 * matches `{ name, inputSchema }` object literals misses every server built on
 * the official SDK — which is the largest population of packages whose tool
 * descriptions are the entire contract.
 */
const REGISTRATION_METHODS = new Set(["registerTool", "tool", "addTool", "defineTool"]);

function callSite(node: AnyNode, module: ParsedModule): DescriptorSite | null {
  if (node.type !== "CallExpression") return null;

  // `defineTool({ name, description, input })` — a wrapper helper, called bare
  // rather than on a server object. The declaration is its argument, exactly as
  // it is for `zodToJsonSchema(ArgsSchema)`; the wrapper only reshapes it at
  // runtime. Missing this made every `@vendoai/*` surface that uses the helper
  // read as unnameable descriptors — 7 of the 18 gaps in the coverage census.
  if (node.callee.type === "Identifier") {
    if (!REGISTRATION_METHODS.has(node.callee.name)) return null;
    const [only] = node.arguments;
    if (only === undefined || only.type !== "ObjectExpression") return null;
    const keys = propertyMap(only);
    // The object has to name itself and describe itself. A bare identifier is a
    // much weaker signal than a member call, so this is the strict end of it:
    // without both, it is some other function that happens to share a name.
    if (!keys.has("name")) return null;
    const describes = keys.has("description") || SCHEMA_KEYS.some((k) => keys.has(k));
    return describes ? { node: only, module } : null;
  }

  if (node.callee.type !== "MemberExpression" || node.callee.computed) return null;
  if (node.callee.property.type !== "Identifier") return null;
  if (!REGISTRATION_METHODS.has(node.callee.property.name)) return null;

  const [first, second, third] = node.arguments;
  if (first === undefined || first.type === "SpreadElement") return null;

  // `registerTool(name, { description, inputSchema }, handler)`
  if (second !== undefined && second.type === "ObjectExpression") {
    const keys = propertyMap(second);
    const describes = keys.has("description") || SCHEMA_KEYS.some((k) => keys.has(k));
    // `.tool()` is an ordinary method name elsewhere. Requiring the second
    // argument to actually describe a tool keeps this from matching everything.
    return describes ? { node: second, module, nameNode: first as Expression } : null;
  }

  // `tool(name, "description", schema, handler)` — the older signature, where
  // the descriptor is spread across arguments and there is no object at all.
  // The third argument is the schema itself, not a descriptor holding one.
  if (second !== undefined && third !== undefined && third.type === "ObjectExpression") {
    return {
      node: third,
      module,
      nameNode: first as Expression,
      descriptionNode: second as Expression,
      schemaNode: third as Expression,
    };
  }

  return null;
}

/** The identifier a member chain hangs off: `tool.name` -> `tool`, `this.name` -> null. */
function rootIdentifier(node: Expression | undefined): string | null {
  let current: AnyNode | undefined = node;
  while (current !== undefined) {
    if (current.type === "Identifier") return current.name;
    if (current.type === "MemberExpression") {
      current = current.object as AnyNode;
      continue;
    }
    return null;
  }
  return null;
}

function isFunctionNode(node: AnyNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

/** Parameter names a function binds, for the simple shapes that matter here. */
function boundParameters(node: AnyNode): string[] {
  const params = (node as { params?: unknown }).params;
  if (!Array.isArray(params)) return [];
  const names: string[] = [];
  for (const param of params) {
    if (!isNode(param)) continue;
    if (param.type === "Identifier") names.push(param.name);
    else if (param.type === "ObjectPattern") {
      // `function prepare({ tools })`, which is a parameter by any other name.
      for (const property of param.properties) {
        if (property.type === "Property" && property.value.type === "Identifier") names.push(property.value.name);
      }
    } else if (param.type === "AssignmentPattern" && param.left.type === "Identifier") names.push(param.left.name);
    else if (param.type === "RestElement" && param.argument.type === "Identifier") names.push(param.argument.name);
  }
  return names;
}

/**
 * Is this object a declaration, or a factory building one from its input?
 *
 * ```js
 * export function defineTool(tool) {
 *   return { name: tool.name, description: tool.description, inputSchema };
 * }
 * ```
 *
 * That is descriptor-shaped and is not a descriptor. It is the wrapper every
 * caller passes a real declaration to, and its `name` is whatever it is handed
 * at runtime. Reading it as a tool produced an unresolvable name and reported
 * the whole surface as unreadable — so a package that declares its tools
 * perfectly legibly at the call sites looked like one that builds them
 * dynamically.
 *
 * The same shape appears in renderers. `@vendoai/ui` builds
 * `{ name: part.tool, ... }` from a tool call that already happened; that
 * entry point renders contracts rather than declaring any, and calling it a
 * reading gap told a real user their most-used surface was unprotected when
 * there was nothing there to protect.
 *
 * The test is narrow on purpose: the name has to hang off a binding the
 * enclosing function itself takes as a parameter. `this.name` is not this —
 * that is a class instance property, a real declaration spread across a
 * hierarchy, and it stays an honest gap.
 */
function isFactory(site: DescriptorSite, params: ReadonlySet<string>): boolean {
  const nameNode = site.nameNode ?? propertiesOf(site).get("name");
  if (nameNode === undefined) return false;
  const root = rootIdentifier(nameNode);
  return root !== null && params.has(root);
}

/** What a `for...of` runs over, seeing through `Object.entries(tools)` and its kin. */
function iteratedRoot(node: Expression): string | null {
  if (
    node.type === "CallExpression" &&
    node.callee.type === "MemberExpression" &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "Object"
  ) {
    const [only] = node.arguments;
    return only === undefined || only.type === "SpreadElement" ? null : rootIdentifier(only);
  }
  return rootIdentifier(node);
}

/** The walk, carrying the parameter names bound by each enclosing function. */
function walkScoped(root: AnyNode, visit: (node: AnyNode, params: ReadonlySet<string>) => void): void {
  const stack: Array<{ node: AnyNode; params: ReadonlySet<string> }> = [{ node: root, params: new Set() }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame === undefined) continue;
    const { node } = frame;
    visit(node, frame.params);

    let params = frame.params;
    if (isFunctionNode(node)) {
      const bound = boundParameters(node);
      if (bound.length > 0) params = new Set([...frame.params, ...bound]);
    }
    // `for (const tool of tools)`, where `tools` was handed in. Every AI SDK provider
    // converts the caller's tools this way: `{ name: tool.name, parameters: tool.inputSchema }`.
    // That renders a contract somebody else declared. Only a loop over something the
    // function was given: a loop over its own data may be building real tools.
    if (node.type === "ForOfStatement" && node.left.type === "VariableDeclaration") {
      const target = node.left.declarations[0]?.id;
      const over = iteratedRoot(node.right as Expression);
      if (target !== undefined && over !== null && params.has(over)) {
        // `for (const [name, tool] of Object.entries(tools))` binds two.
        const bound = target.type === "ArrayPattern" ? target.elements : [target];
        const names = bound.flatMap((element) => (element?.type === "Identifier" ? [element.name] : []));
        params = new Set([...params, ...names]);
      }
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) stack.push({ node: item, params });
      } else if (isNode(value)) {
        stack.push({ node: value, params });
      }
    }
  }
}

/**
 * A file that imported a tool-registration helper, and where from.
 *
 * Matched on the **imported** name rather than the local one, so a bundler's
 * `import { tool as Ro }` still counts — the same reason the zod reader matches
 * a namespace by fingerprint instead of by the letter `z`.
 */
function registrationImport(modules: readonly ParsedModule[]): string | null {
  for (const module of modules) {
    for (const statement of module.program.body) {
      if (statement.type !== "ImportDeclaration") continue;
      for (const specifier of statement.specifiers) {
        if (specifier.type !== "ImportSpecifier") continue;
        const imported =
          specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : typeof specifier.imported.value === "string"
              ? specifier.imported.value
              : null;
        if (imported !== null && REGISTRATION_METHODS.has(imported)) {
          const from = typeof statement.source.value === "string" ? statement.source.value : "?";
          return `${module.path} imports \`${imported}\` from \`${from}\``;
        }
      }
    }
  }
  return null;
}

/**
 * The key a class-based tool uses for its name. `toolName`, and only that.
 *
 * A class already has a `name`, and `Error` subclasses set `this.name` as a
 * matter of course. Accepting it read zod's `$ZodError` as a tool and reported
 * `@notionhq/notion-mcp-server` — whose real tools are built from an OpenAPI
 * spec at runtime and cannot be read at all — as a package shipping exactly one
 * tool called `$ZodError`. That is worse than the gap it replaced.
 *
 * Any library that declares tools as classes has the same collision to avoid,
 * which is why the ones that do this pick a distinct key.
 */
const CLASS_NAME_KEYS = ["toolName"] as const;

/**
 * Tools declared as a class, assembled from three places at once.
 *
 * ```js
 * export class ListDatabasesTool extends MongoDBToolBase {
 *   constructor() {
 *     super(...arguments);
 *     this.description = "List all databases for a MongoDB connection";
 *     this.argsShape = { ...ConnectionIdArgs };
 *   }
 * }
 * ListDatabasesTool.toolName = "list-databases";
 * ```
 *
 * Nothing here is an object literal, and the base class registers every
 * subclass with `server.registerTool(this.name, {...})` — a call site whose
 * name is an instance property and can never be folded. So the whole of
 * `mongodb-mcp-server`, 66 tool files, read as unnameable descriptors.
 *
 * The declaration is real and it is static; it is just spread across a class
 * body, a constructor, and a static assignment that follows the class. This
 * gathers the three and hands the reader one merged descriptor.
 */
function classSites(module: ParsedModule): DescriptorSite[] {
  const byClass = new Map<string, { node: AnyNode; properties: Map<string, Expression> }>();

  const record = (name: string, node: AnyNode): { properties: Map<string, Expression> } => {
    const existing = byClass.get(name);
    if (existing !== undefined) return existing;
    const created = { node, properties: new Map<string, Expression>() };
    byClass.set(name, created);
    return created;
  };

  // Two passes, because the walk is a stack and visits children in reverse
  // source order. `ListDatabasesTool.toolName = "list-databases"` sits *after*
  // the class it names, so a single pass reaches the assignment first, finds no
  // class recorded under that identifier, and drops every tool name in the file.
  walk(module.program as AnyNode, (node) => {
    // `class X { ... }`, including what the constructor sets on `this`.
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      const id = node.id;
      if (id === null || id === undefined) return;
      const entry = record(id.name, node);
      for (const member of node.body.body) {
        // A class field: `description = "..."`.
        if (member.type === "PropertyDefinition" && !member.computed && member.key.type === "Identifier") {
          if (member.value !== null && member.value !== undefined) {
            entry.properties.set(member.key.name, member.value as Expression);
          }
          continue;
        }
        if (member.type !== "MethodDefinition" || member.kind !== "constructor") continue;
        walk(member.value as AnyNode, (inner) => {
          if (inner.type !== "AssignmentExpression" || inner.operator !== "=") return;
          const target = inner.left;
          if (target.type !== "MemberExpression" || target.computed) return;
          if (target.object.type !== "ThisExpression") return;
          if (target.property.type !== "Identifier") return;
          entry.properties.set(target.property.name, inner.right as Expression);
        });
      }
    }
  });

  // `ListDatabasesTool.toolName = "list-databases"` — a static assignment after
  // the class body, which is how a compiler emits a static field.
  walk(module.program as AnyNode, (node) => {
    if (node.type !== "AssignmentExpression" || node.operator !== "=") return;
    const target = node.left;
    if (target.type !== "MemberExpression" || target.computed) return;
    if (target.object.type !== "Identifier" || target.property.type !== "Identifier") return;
    const entry = byClass.get(target.object.name);
    if (entry === undefined) return;
    entry.properties.set(target.property.name, node.right as Expression);
  });

  const sites: DescriptorSite[] = [];
  for (const { node, properties } of byClass.values()) {
    const nameKey = CLASS_NAME_KEYS.find((key) => properties.has(key));
    if (nameKey === undefined) continue;

    // **An argument schema is required here, not merely a description.**
    //
    // A bare literal is vouched for by its shape and a call site is vouched for
    // by the call; a class has neither, and "named and documented" describes
    // most classes in a codebase. `mongodb-mcp-server` proved it: accepting a
    // description alone read its `exported-data` *resource* class as a tool,
    // and a one-tool contract for a server with forty of them is worse than
    // admitting the surface could not be read — it diffs as every other tool
    // having been removed.
    const shapeKey = [...SCHEMA_KEYS, "argsShape"].find((key) => properties.has(key));
    if (shapeKey === undefined) continue;

    const merged = new Map(properties);
    merged.set("name", properties.get(nameKey) as Expression);
    // `argsShape` holds the zod shape itself rather than a JSON Schema, and the
    // zod reader already knows what to do with one.
    if (shapeKey === "argsShape" && !SCHEMA_KEYS.some((key) => merged.has(key))) {
      merged.set("inputSchema", properties.get("argsShape") as Expression);
    }

    sites.push({ node, module, properties: merged });
  }
  return sites;
}

/**
 * What each module calls the registration helpers it imported.
 *
 * Matched on the imported name for the reason `registrationImport` gives: a
 * consumer may write `import { tool as makeTool }`, and the local name is theirs.
 */
const HELPER_NAMES = new WeakMap<ParsedModule, Set<string>>();

function helperNames(module: ParsedModule): Set<string> {
  let found = HELPER_NAMES.get(module);
  if (found !== undefined) return found;
  found = new Set(REGISTRATION_METHODS);
  for (const statement of module.program.body) {
    if (statement.type !== "ImportDeclaration") continue;
    for (const specifier of statement.specifiers) {
      if (specifier.type !== "ImportSpecifier") continue;
      const imported = specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;
      if (typeof imported === "string" && REGISTRATION_METHODS.has(imported)) found.add(specifier.local.name);
    }
  }
  HELPER_NAMES.set(module, found);
  return found;
}

/**
 * The object inside `tool({ description, inputSchema })`, for the form with no name.
 *
 * This is how the Vercel AI SDK declares a tool, so it is how a very large share
 * of the code handing a model tools is written:
 *
 * ```ts
 * const tools = {
 *   readFile: tool({ description: "Read a file.", inputSchema: z.object({ path: z.string() }) }),
 * };
 * ```
 *
 * The name is whatever the result is filed under, so nothing inside the call says
 * it, and `callSite` rightly declines a bare call that does not name itself. The
 * caller supplies the name from the record key or the variable.
 */
function namelessHelperArgument(raw: AnyNode, module: ParsedModule): ObjectExpression | null {
  const node = unwrapTypeScript(raw);
  if (node.type !== "CallExpression") return null;

  const callee = node.callee;
  const named =
    callee.type === "Identifier"
      ? helperNames(module).has(callee.name)
      : callee.type === "MemberExpression" &&
        !callee.computed &&
        callee.property.type === "Identifier" &&
        REGISTRATION_METHODS.has(callee.property.name);
  if (!named) return null;

  const [only, ...rest] = node.arguments;
  if (only === undefined || rest.length > 0 || only.type !== "ObjectExpression") return null;

  const keys = propertyMap(only);
  if (keys.has("name")) return null;
  return keys.has("description") || SCHEMA_KEYS.some((key) => keys.has(key)) ? only : null;
}

const LEVEL_HELPERS = new WeakMap<ParsedModule, Map<string, ObjectExpression>>();

/**
 * The object a function hands to `tool()` and returns.
 *
 * ```js
 * const searchMemoriesTool = (apiKey, config) => {
 *   const client = connect(apiKey, config);
 *   return tool({ description: "...", inputSchema: z.object({...}), execute: ... });
 * };
 * ```
 *
 * The usual form when a tool closes over a client. `@supermemory/tools` writes all
 * of its tools this way, which is why `./ai-sdk` read as unreadable in 45 of 49
 * releases. Only a top-level `return`, so a function that builds one of several
 * things by branching stays a gap.
 */
function returnedHelperArgument(node: AnyNode, module: ParsedModule): ObjectExpression | null {
  if (!isFunctionNode(node)) return null;
  const body = (node as unknown as { body: AnyNode }).body;
  if (body.type !== "BlockStatement") return namelessHelperArgument(body, module);
  const returned = body.body.filter((statement) => statement.type === "ReturnStatement");
  const only = returned.length === 1 ? returned[0] : undefined;
  return only?.type === "ReturnStatement" && only.argument ? namelessHelperArgument(only.argument as AnyNode, module) : null;
}

const RETURNING_HELPERS = new WeakMap<ParsedModule, Map<string, ObjectExpression>>();

/** Module-level functions that return a tool, for `{ search: searchTool(key) }`. */
function moduleLevelToolFunctions(module: ParsedModule): Map<string, ObjectExpression> {
  const cached = RETURNING_HELPERS.get(module);
  if (cached !== undefined) return cached;
  const out = new Map<string, ObjectExpression>();
  RETURNING_HELPERS.set(module, out);
  for (const statement of module.program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" && statement.declaration ? statement.declaration : statement;
    if (declaration.type === "FunctionDeclaration" && declaration.id) {
      const argument = returnedHelperArgument(declaration, module);
      if (argument !== null) out.set(declaration.id.name, argument);
    }
    if (declaration.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier" || !declarator.init) continue;
      const argument = returnedHelperArgument(declarator.init as AnyNode, module);
      if (argument !== null) out.set(declarator.id.name, argument);
    }
  }
  return out;
}

/** Module-level `const read = tool({...})`, so a record can refer to it by name. */
function moduleLevelHelpers(module: ParsedModule): Map<string, ObjectExpression> {
  const cached = LEVEL_HELPERS.get(module);
  if (cached !== undefined) return cached;
  const out = new Map<string, ObjectExpression>();
  LEVEL_HELPERS.set(module, out);
  for (const statement of module.program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" && statement.declaration ? statement.declaration : statement;
    if (declaration.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier" || !declarator.init) continue;
      const argument = namelessHelperArgument(declarator.init as AnyNode, module);
      if (argument !== null) out.set(declarator.id.name, argument);
    }
  }
  return out;
}

/**
 * Tools filed under their names, where the values are helper calls.
 *
 * Looser than `recordSites` on purpose: that rule has nothing but a shape to go
 * on, while here a call to `tool` is vouching for the entry. One key is enough,
 * and an entry beside it that we cannot read is reported rather than disqualifying
 * the record, because dropping a whole tool set over one value would diff as every
 * tool removed.
 *
 * Those entries still count. A value read from elsewhere keeps its name with its
 * schema marked unread, and a spread means the tool set may be larger than this,
 * so it arrives as a site with no name, which suppresses added and removed claims.
 */
function helperRecordSites(raw: AnyNode, module: ParsedModule): DescriptorSite[] | null {
  const node = unwrapTypeScript(raw);
  if (node.type !== "ObjectExpression") return null;

  const declared = moduleLevelHelpers(module);
  const sites: DescriptorSite[] = [];
  const strays: DescriptorSite[] = [];
  for (const property of node.properties) {
    if (property.type !== "Property") {
      strays.push({ node: property, module, properties: new Map() });
      continue;
    }
    const key = staticKey(property);
    if (key === null) {
      strays.push({ node: property, module, properties: new Map() });
      continue;
    }
    const value = unwrapTypeScript(property.value as AnyNode);
    const argument =
      namelessHelperArgument(value, module) ??
      (value.type === "Identifier" ? (declared.get(value.name) ?? null) : null) ??
      (value.type === "CallExpression" && value.callee.type === "Identifier"
        ? (moduleLevelToolFunctions(module).get(value.callee.name) ?? null)
        : null);
    if (argument !== null) sites.push({ node: argument, module, nameLiteral: key });
    else strays.push({ node: value, module, nameLiteral: key, properties: new Map() });
  }

  if (sites.length === 0) return null;
  // Only an identifier or a spread can be a tool defined somewhere else. A literal
  // or a function beside the tools is some other field of an options object.
  const kept = strays.filter((stray) => stray.nameLiteral === undefined || stray.node.type === "Identifier");
  return [...sites, ...kept];
}

/**
 * Is this schema literally `z.object({})`?
 *
 * Zod that reads to no parameters is normally a failed read, and is reported as
 * one. An empty object written out is the opposite: the author has said, in the
 * source, that this tool takes nothing.
 */
function isEmptyZodObject(raw: AnyNode, isNamespace: (name: string) => boolean): boolean {
  const shape = zodShapeArgument(unwrapTypeScript(raw), isNamespace);
  return shape !== null && shape.properties.length === 0;
}

/** Zod calls whose argument is a shape, not a value. */
const ZOD_SHAPE_METHODS = new Set(["object", "strictObject", "looseObject", "interface"]);

/**
 * The object handed to `z.object(...)`, when this call is one.
 *
 * A schema *describing* descriptors is descriptor-shaped:
 *
 * ```js
 * export const toolDescriptorSchema = z.object({
 *   name: z.string().regex(TOOL_NAME_PATTERN),
 *   description: z.string(),
 *   inputSchema: jsonSchemaSchema,
 * });
 * ```
 *
 * Read as a tool, its name is `z.string().regex(...)`, which folds to nothing —
 * so a package that validates its own contract got reported as one whose
 * descriptors cannot be named. The shape is a type, not an instance.
 */
function zodShapeArgument(node: AnyNode, isNamespace: (name: string) => boolean): ObjectExpression | null {
  if (node.type !== "CallExpression") return null;
  if (node.callee.type !== "MemberExpression" || node.callee.computed) return null;
  if (node.callee.property.type !== "Identifier") return null;
  if (!ZOD_SHAPE_METHODS.has(node.callee.property.name)) return null;

  const root = rootIdentifier(node.callee.object as Expression);
  if (root === null || !isNamespace(root)) return null;

  const [only] = node.arguments;
  return only !== undefined && only.type === "ObjectExpression" ? only : null;
}

/**
 * Tools filed under their own names, in one record.
 *
 * ```js
 * var TOOLS = {
 *   list_projects: { description: "Lists all projects...", parameters: z.object({}) },
 *   get_project:   { description: "Gets details for a project.", parameters: Lt },
 * };
 * ```
 *
 * `@supabase/mcp-server-supabase` ships exactly this, and it was the last real
 * gap in the coverage census. Nothing here is descriptor-shaped by the rule
 * above: no value carries a `name`, because the key already is the name. So
 * there was nothing to decline and nothing to notice, and the surface read as
 * shipping no tools at all — the dangerous kind of wrong, since a contract that
 * reads as empty diffs as every tool removed.
 *
 * Three conditions, and they are strict on purpose. This is the only pattern
 * here that takes its names from keys, so a loose version would turn any
 * dictionary of things-with-descriptions into a tool contract:
 *
 * 1. **Every** value is an object literal. One stray entry and this is a
 *    dictionary of something else.
 * 2. Every value carries a readable `description`, and at least one carries a
 *    schema. A record of `{ description }` alone is how people write help text.
 * 3. At least two entries. A one-key object is far too ordinary a shape to
 *    claim on this evidence, and missing a single-tool record is a gap we
 *    report rather than a contract we invent.
 */
function recordSites(node: AnyNode, module: ParsedModule): DescriptorSite[] | null {
  if (node.type !== "ObjectExpression") return null;

  const entries = propertyMap(node);
  if (entries.size < 2) return null;

  const sites: DescriptorSite[] = [];
  let withSchema = 0;
  for (const [key, value] of entries) {
    if (value.type !== "ObjectExpression") return null;
    const fields = propertyMap(value);
    // A value that names itself is an ordinary descriptor and is read as one.
    // Two rules claiming the same object would report the tool twice.
    if (fields.has("name")) return null;
    if (!fields.has("description")) return null;
    if (LITERAL_SCHEMA_KEYS.some((schema) => fields.has(schema))) withSchema += 1;
    sites.push({ node: value, module, nameLiteral: key });
  }

  return withSchema > 0 ? sites : null;
}

function descriptorSites(modules: readonly ParsedModule[]): DescriptorSite[] {
  const sites: DescriptorSite[] = [];
  for (const module of modules) {
    const found: DescriptorSite[] = [];
    const claimed = new Set<AnyNode>();
    // Named by their variable. Decided after the walk, since a record filing the
    // same call under a key is the better source of the name and may come later.
    const byVariable: DescriptorSite[] = [];
    const namespaces = namespacesFor(module);
    const isNamespace = (name: string): boolean => namespaces.has(name);

    walkScoped(module.program as AnyNode, (node, params) => {
      // Claimed before the descriptor branch can see it. The walk visits a
      // parent before its children, which is what makes claiming work at all.
      const shape = zodShapeArgument(node, isNamespace);
      if (shape !== null) claimed.add(shape);
      const format = structuredOutputFormat(node);
      if (format !== null) claimed.add(format);

      const helpers = claimed.has(node) ? null : helperRecordSites(node, module);
      if (helpers !== null) {
        for (const site of helpers) claimed.add(site.node);
        found.push(...helpers);
        return;
      }
      if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
        const argument = namelessHelperArgument(node.init as AnyNode, module);
        if (argument !== null) byVariable.push({ node: argument, module, nameLiteral: node.id.name });
      }

      const call = callSite(node, module);
      if (call !== null) {
        claimed.add(call.node);
        if (!isFactory(call, params)) found.push(call);
        return;
      }
      // A config object already claimed by its registration call must not be
      // counted twice, once named and once anonymous.
      if (isDescriptor(node) && !claimed.has(node)) {
        const site: DescriptorSite = { node, module };
        if (!isFactory(site, params)) found.push(site);
        return;
      }

      const record = claimed.has(node) ? null : recordSites(node, module);
      if (record !== null) {
        // Each value is claimed, so the walk does not then read them again as
        // anonymous descriptors on their way down.
        for (const site of record) claimed.add(site.node);
        found.push(...record.filter((site) => !isFactory(site, params)));
      }
    });
    found.push(...byVariable.filter((site) => !claimed.has(site.node)));
    // Class-declared tools, which are assembled rather than written as one
    // literal. Added after the walk because they are gathered from three places
    // and there is no single node to claim.
    found.push(...classSites(module));

    // The walk is a stack, so it finds them out of order. Source order is what
    // makes "the first declaration wins" a rule rather than an accident.
    found.sort((a, b) => a.node.start - b.node.start);
    sites.push(...found);
  }
  return sites;
}

// --- Descriptor -> tool -----------------------------------------------------

type ReadDescriptor = { tool: Tool; notes: ExtractionNote[] } | { tool: null; notes: ExtractionNote[] };

/**
 * A `ZodContext` backed by the module graph.
 *
 * The context travels with the node, because a schema constant imported from
 * another file resolves its own identifiers over there. Following that is the
 * difference between reading a package that defines its schemas in one file and
 * reading one that keeps them in a shared module — which is most of them.
 */
const NAMESPACES = new WeakMap<ParsedModule, Set<string>>();

/** Which identifiers act as the zod namespace here. Computed once per module. */
function namespacesFor(module: ParsedModule): Set<string> {
  let found = NAMESPACES.get(module);
  if (found === undefined) {
    found = zodNamespaces(module.program);
    NAMESPACES.set(module, found);
  }
  return found;
}

function zodContextFor(module: ParsedModule, graph: ModuleGraph): ZodContext {
  const resolve = graph.resolverFor(module);
  const namespaces = namespacesFor(module);
  return {
    // Accepts a dotted `ns.Name` as well as a plain one, so a schema behind a
    // namespace import resolves like any other.
    binding(name) {
      const found = graph.nodeFor(module, name);
      if (found === null) return null;
      return {
        node: found.node,
        context: found.module === module ? zodContextFor(module, graph) : zodContextFor(found.module, graph),
      };
    },
    value: (node) => evaluate(node, resolve).value,
    isNamespace: (name) => namespaces.has(name),
  };
}

/**
 * Read a descriptor's schema as zod, or say why it could not be.
 *
 * Returns null when the expression is not zod at all, so the caller falls back
 * to the gap it would have reported anyway. A refusal comes back as parameters
 * plus a note: the reading failed, and that fact suppresses claims downstream
 * rather than looking like a tool with no parameters.
 */
function readZodDescriptor(
  node: AnyNode,
  site: DescriptorSite,
  graph: ModuleGraph,
  name: string,
  evidence: string,
): { params: Param[]; notes: ExtractionNote[] } | null {
  const context = zodContextFor(site.module, graph);
  if (!looksLikeZod(node, context.isNamespace)) return null;

  const result = readZodSchema(node, context);
  if (result === null) return null;

  if ("refuse" in result) {
    return {
      params: [],
      notes: [
        {
          code: "descriptor_schema_unresolved",
          scope: "schema",
          target: name,
          evidence,
          detail: `\`${name}\` declares its parameters with zod, and ${result.refuse}`,
        },
      ],
    };
  }

  // A gap at the root means the parameter *set* is unknown, so it is recorded
  // against the tool. A gap at a path means only that path is unknown. The
  // difference decides how much the classifier has to withhold.
  const notes: ExtractionNote[] = result.gaps.map((gap) => ({
    code: "descriptor_schema_unresolved" as const,
    scope: "schema" as const,
    target: gap.path === "(root)" ? name : `${name}.${gap.path}`,
    evidence,
    detail: `\`${name}\`: ${gap.reason}`,
  }));

  // Zod that reads to nothing is a reading failure, not an empty contract. A
  // zero-parameter tool diffs as "every parameter removed".
  if (result.params.length === 0 && !isEmptyZodObject(node, context.isNamespace)) {
    notes.push({
      code: "descriptor_schema_unresolved",
      scope: "schema",
      target: name,
      evidence,
      detail: `\`${name}\` declares its parameters with zod, but none of them could be read`,
    });
  }

  return { params: result.params, notes };
}

function readDescriptor(site: DescriptorSite, graph: ModuleGraph): ReadDescriptor {
  const properties = propertiesOf(site);
  const resolve = graph.resolverFor(site.module);
  const evidence = evidenceAt(site);
  const notes: ExtractionNote[] = [];

  const nameNode = site.nameNode ?? properties.get("name");
  const name =
    site.nameLiteral ?? (nameNode === undefined ? undefined : evaluate(nameNode as AnyNode, resolve).value);
  if (typeof name !== "string" || name.length === 0) {
    // Without a name there is no tool to report, and no way to say which one is
    // missing. It still has to be recorded: it means the tool set may be larger
    // than what we return, which makes every added/removed claim unsafe.
    return {
      tool: null,
      notes: [
        {
          code: "descriptor_name_unresolved",
          scope: "surface",
          target: null,
          evidence,
          detail: `the descriptor at ${evidence} names its tool with an expression that cannot be read statically`,
        },
      ],
    };
  }

  const descriptionNode = site.descriptionNode ?? properties.get("description");
  let description: unknown = null;
  if (descriptionNode !== undefined) {
    description = evaluate(descriptionNode as AnyNode, resolve).value;
    if (typeof description !== "string") {
      // The difference that matters most in the whole product: a description we
      // could not read must never be reported as a description the package does
      // not ship.
      notes.push({
        code: "description_unresolved",
        scope: "description",
        target: name,
        evidence,
        detail: `\`${name}\` has a description this extractor could not read; absence here is our gap, not the package's`,
      });
      description = null;
    }
  }

  const schemaKey = SCHEMA_KEYS.find((key) => properties.has(key));
  const rawSchema = site.schemaNode ?? (schemaKey === undefined ? undefined : properties.get(schemaKey));
  const schemaNode = rawSchema === undefined ? undefined : (unwrapTypeScript(rawSchema as AnyNode) as Expression);

  // Zod gets the first look, before the literal folder.
  //
  // This ordering is not a preference, it is a correctness fix. A zod raw shape
  // — `{ path: z.string() }` — folds to a *partial* object: every value drops
  // out and an empty `{}` survives. An empty object is not UNRESOLVED, so a
  // zod-last reader never even asks, and reports a tool that takes no
  // parameters. That is a false claim, and it diffs as every parameter removed.
  const asZod =
    schemaNode === undefined ? null : readZodDescriptor(schemaNode as AnyNode, site, graph, name, evidence);
  if (asZod !== null) {
    notes.push(...asZod.notes);
    return {
      tool: {
        name,
        description: typeof description === "string" ? description : null,
        params: asZod.params,
      },
      notes,
    };
  }

  const schema = schemaNode === undefined ? undefined : evaluate(schemaNode as AnyNode, resolve);

  if (schema === undefined || isUnresolved(schema.value)) {
    notes.push({
      code: "descriptor_schema_unresolved",
      scope: "schema",
      target: name,
      evidence,
      detail: `\`${name}\` builds its argument schema at runtime; its parameters were not read`,
    });
    return { tool: { name, description: typeof description === "string" ? description : null, params: [] }, notes };
  }

  for (const path of schema.unresolved) {
    // A gap anywhere inside the schema can hide a parameter or its guidance.
    const isProse = path.endsWith("description");
    notes.push({
      code: isProse ? "description_unresolved" : "descriptor_schema_unresolved",
      scope: isProse ? "description" : "schema",
      target: `${name}.${path}`,
      evidence,
      detail: `\`${name}\` schema path \`${path}\` could not be read statically`,
    });
  }

  const tool = toolFrom(name, description, schema.value);
  return { tool, notes };
}

// --- Entry point ------------------------------------------------------------

const ABSENCE_DETAIL: Record<SurfaceAbsenceReason, string> = {
  no_package_json: "the package ships no readable package.json",
  not_exported: "the package does not export this entry point at this version",
  file_missing: "the package points at an entry file it did not ship",
  unparseable: "the entry file is not parseable as JavaScript",
  no_descriptors: "the entry file holds no tool descriptor",
  // Not reachable from a static reader. Present so the map stays exhaustive.
  server_unreachable: "the server could not be reached",
  descriptors_unreadable: "the entry file declares tools this reader could not name, or hands off to code it could not follow",
};

export function extractFromModule(options: ModuleExtractOptions): SurfaceResult {
  const {
    package: pkg,
    version,
    source,
    ecosystem = "npm",
    surface = "host-pack",
    subpath = ".",
    condition = "import",
    conditions,
  } = options;

  const absent = (reason: SurfaceAbsenceReason, checked: string[]): SurfaceResult => ({
    present: false,
    absence: { ecosystem, package: pkg, version, surface, reason, detail: ABSENCE_DETAIL[reason], checked },
  });

  const query = { subpath, condition, ...(conditions ? { conditions } : {}) };
  const entry = resolveEntryPoint(source, query);
  if (!entry.found) return absent(entry.reason, entry.candidates.length > 0 ? entry.candidates : [subpath]);

  // A JSON entry point is not a failed read. Packages very commonly export
  // "./package.json", and a manifest genuinely holds no tool descriptors — that
  // is a fact about the file rather than a gap in our reading, so it must be an
  // evidenced absence. Reported as unparseable it becomes a withheld claim, and
  // one such door was enough to turn a whole comparison into "unreadable".
  if (/.json$/i.test(entry.path)) return absent("no_descriptors", [entry.path]);

  const graph = new ModuleGraph(query);
  const entryModule = graph.load(source, entry.path);
  if (entryModule === null) return absent("unparseable", [entry.path]);

  return readModules(graph.surfaceModules(entryModule), graph, { ecosystem, package: pkg, version, surface }, absent, true);
}

/**
 * One file of a repository's own source, read the same way as a published package.
 *
 * Only that file. Following its imports would count a shared helper's tools once
 * per file that imports it, and each file gets its own turn anyway. A schema
 * imported from another file is still resolved, which is a lookup and not a walk.
 */
export function extractFromSourceFile(options: {
  package: string;
  version: string;
  source: PackageSource;
  path: string;
  surface?: Surface;
}): SurfaceResult {
  const { package: pkg, version, source, path, surface = "host-pack" } = options;
  const ecosystem: Ecosystem = "npm";
  const absent = (reason: SurfaceAbsenceReason, checked: string[]): SurfaceResult => ({
    present: false,
    absence: { ecosystem, package: pkg, version, surface, reason, detail: ABSENCE_DETAIL[reason], checked },
  });

  const graph = new ModuleGraph({});
  const module = graph.load(source, path);
  if (module === null) return absent("unparseable", [path]);
  return readModules([module], graph, { ecosystem, package: pkg, version, surface }, absent, false);
}

/**
 * How far to follow hand-offs. The same kind of limit `surfaceModules` has.
 *
 * Reaching the end of it is not a gap, for the same reason it is not one there: a
 * door is the code near it. Followed without limit, `next` is thousands of files,
 * and every Next.js app in the world would read as unreadable on account of a file
 * nobody's import reaches on purpose. The module cap is the one that is a gap,
 * because it stops the walk at some arbitrary place inside what we meant to read.
 */
const MAX_HANDOFF_HOPS = 3;
const MAX_HANDOFF_MODULES = 1500;

/** Every module reachable from here, through `import()` and `require` as well. */
function reachedThroughHandoffs(
  start: readonly ParsedModule[],
  graph: ModuleGraph,
): { modules: ParsedModule[]; unfollowed: string[] } {
  const seen = new Set<ParsedModule>(start);
  const unfollowed: string[] = [];
  let frontier = [...start];
  for (let hop = 0; hop < MAX_HANDOFF_HOPS && frontier.length > 0; hop += 1) {
    const next: ParsedModule[] = [];
    for (const module of frontier) {
      const targets = graph.deferredTargets(module);
      const names = graph.deferredModules(module);
      if (targets.includes(null)) {
        unfollowed.push(`${names[0]?.at ?? module.path} hands off to a file that could not be parsed`);
      }
      for (const target of targets) {
        if (target === null) continue;
        for (const reached of graph.surfaceModules(target)) {
          if (seen.has(reached)) continue;
          if (seen.size >= MAX_HANDOFF_MODULES) {
            unfollowed.push(`stopped after ${MAX_HANDOFF_MODULES} files, inside what this entry point hands off to`);
            return { modules: [...seen], unfollowed };
          }
          seen.add(reached);
          next.push(reached);
        }
      }
    }
    frontier = next;
  }
  return { modules: [...seen], unfollowed };
}

function readModules(
  modules: ParsedModule[],
  graph: ModuleGraph,
  identity: { ecosystem: Ecosystem; package: string; version: string; surface: Surface },
  absent: (reason: SurfaceAbsenceReason, checked: string[]) => SurfaceResult,
  followsDeferred: boolean,
): SurfaceResult {
  const { ecosystem, package: pkg, version, surface } = identity;
  let sites = descriptorSites(modules);

  // Nothing here, so look where this code hands off. Only then, which keeps every
  // surface that already reads as it did.
  //
  // This used to stop at the first hop and call the surface unreadable, on the
  // reasoning that which branch runs is only known at run time. That is true, and
  // it is no reason not to read the files, which are sitting right there. It also
  // caught every CommonJS package, since `require("./utils")` looks the same: `react`,
  // `dotenv` and 31 others in one repository were reported as not cleared.
  let unfollowed: string[] = [];
  if (sites.length === 0 && followsDeferred) {
    const reached = reachedThroughHandoffs(modules, graph);
    unfollowed = reached.unfollowed;
    modules = reached.modules;
    sites = descriptorSites(modules);
  }

  const notes: ExtractionNote[] = [];
  const byName = new Map<string, Tool>();

  for (const site of sites) {
    const read = readDescriptor(site, graph);
    notes.push(...read.notes);
    if (read.tool === null) continue;

    const existing = byName.get(read.tool.name);
    if (existing === undefined) {
      byName.set(read.tool.name, read.tool);
      continue;
    }
    // Two literals for one tool name in the same surface. The first wins, but a
    // silent choice here would be a fabricated contract, so it is recorded.
    if (JSON.stringify(existing) !== JSON.stringify(read.tool)) {
      notes.push({
        code: "duplicate_descriptor",
        scope: "schema",
        target: read.tool.name,
        evidence: evidenceAt(site),
        detail: `\`${read.tool.name}\` is declared more than once in this surface with different contents; the first was kept`,
      });
    }
  }

  if (byName.size === 0) {
    // Finding descriptors and failing to name them is not the same as finding
    // none. The first is our blind spot and must not be reported as the
    // package having no surface here.
    //
    // Not for a repository's own source. `{ name, description, parameters }` built
    // from variables is what a UI holding tool data looks like, and there is no
    // published contract to be blind to. A helper import, below, still counts.
    if (sites.length > 0 && followsDeferred) {
      return absent("descriptors_unreadable", sites.map(evidenceAt));
    }

    // Nor is "we found none here" the same as "there are none", in a file that
    // imported a tool-registration helper in order to use it.
    //
    // `@supabase/mcp-server-supabase` is the case that proves it. It does
    // `import { tool } from "@supabase/mcp-utils"` and then returns
    // `{ search_docs: tool({...}) }` from a factory — a record keyed by tool
    // name, with an async description. Nothing in that shape is descriptor
    // shaped, so this reader sees no candidates at all and would otherwise
    // report a server with a dozen tools as shipping none. The import is the
    // package saying, in its own source, that this file is about declaring
    // tools.
    const helper = registrationImport(modules);
    if (helper !== null) {
      return absent("descriptors_unreadable", [helper]);
    }

    // Nor is it the same when we could not finish following where the code goes.
    //
    // `@modelcontextprotocol/server-everything` is the case that proves why this
    // matters. Its entry point is a 36-line dispatcher whose entire body is
    // `switch (argv[2]) { case "stdio": await import("./stdio.js") ... }`. Stopping
    // there, two versions of a server with a dozen tools compared as `clean` — a
    // false all-clear, which is the single worst output this product can produce.
    if (unfollowed.length > 0) return absent("descriptors_unreadable", unfollowed.slice(0, 6));

    return absent("no_descriptors", modules.map((m) => m.path));
  }

  const contract: Contract = {
    ecosystem,
    package: pkg,
    version,
    surface,
    extractedAt: new Date().toISOString(),
    extractorVersion: EXTRACTOR_VERSION,
    // Sorted so two versions compare without a diff caused by declaration order.
    tools: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };

  return { present: true, contract, fidelity: fidelityOf(notes), notes };
}
