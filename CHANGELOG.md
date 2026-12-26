# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the major version is `0`, the **minor** is the breaking one — `^0.1.0`
does not match `0.2.0`. Stantal applies that same rule when deciding whether an
upgrade needs a full re-run.

## [Unreleased]

## [0.9.1] - 2026-12-26

### Changed

- Updated the README for the API workflow check. CLI behavior is unchanged.

## [0.9.0] - 2026-12-22

Stantal can run a release check for the customer workflows that depend on
changed API operations. The check runs in your CI and can gate deployment.

### Added

- `stantal manifest --workflows <file> --run-workflows` maps OpenAPI operations
  or MCP tool names to existing npm test scripts. It selects tests for changed
  operations, including OpenAPI response changes, and reports which checks
  passed, failed, were unchanged, or could not be verified. Omit
  `--run-workflows` to preview the selection.
- GitHub Actions templates for checking an API release and monitoring an
  upstream API. The README shows how to run the same check in other CI systems.
- Manifest reports cite the compared specs, operation JSON Pointers, exact code
  references, and a test output link when supplied. CI can save HTML or JSON or
  append a Markdown workflow summary.
- Contract discovery reads more tools declared in JavaScript and TypeScript
  source and in Python dictionary literals.

### Fixed

- API scans distinguish exact endpoint matches from resource-name mentions.
  A resource-name mention alone no longer backs a confirmed break.
- Dependency audits report whether the two AI layers ran and why they were
  skipped or failed. They distinguish an explicitly disabled judge from a
  missing model key and count authored contracts that lack a baseline.
- The CLI resolves correctly through npm and pnpm bin links. Repository root
  discovery also handles symlinked and Windows short-form paths.

## [0.8.0] - 2026-10-11

The first half came out of a field report from a real install of 0.7.0 into a
Next.js host running a third-party agent. Every claim in it was checked against
the source before anything was changed, and two were checked by running.

**Read four items under Fixed before upgrading:** the first two, the array item
and the `stantal --json` item. Each can change a verdict you have already seen,
and the last changes the shape of `stantal --json`.

The second half came from running the published CLI on other people's public
repositories the way their owners would: an API provider's spec history, its
tool package, and a repository of agents defined in config. It found real
changes, and it found six places where our own output claimed more than it had
read. Those six are the items marked **false claim** below.

### Fixed

- **False claim: a rewritten description was "guidance removed", `certain`.**
  Six tool descriptions in one release had been made about four times longer
  and clearer, and each was reported as guidance removed, because the old
  sentence was no longer there. A removal is now a text fact only when it is a
  cut. When a description loses a sentence and gains at least as much new text,
  or the sentence survives in a shortened form, the finding carries a question
  for the judge and reads `unconfirmed` until it is answered. Its headline says
  the sentence "has no counterpart in the rewritten description" and never "was
  removed". A judge that says the guidance survived has to quote the sentence
  that now carries it, or nothing is retired. **This can lower the confidence of
  findings you have already seen.** A patch is never offered for one.

- **False claim: a union read as `unknown`, and `unknown` compared as a type.**
  A request body written as `anyOf` of two objects read as having no fields. The
  next release wrote the same body plainly and every field in it was reported as
  added, one as a new required parameter, breaking. A nullable union and a union
  of objects are now read through. Where a schema is still `unknown` on one side
  only, the type change, the bounds and any fields beneath it are withheld and
  listed under `suppressed`, and a change in required-ness is still claimed. On
  the pair this was found on, three breaking changes had been reported and two
  were false. Three are reported now, all true, one of which the old reading
  had hidden. `EXTRACTOR_VERSION` is `3`.

- **A YAML spec is read.** `stantal manifest` took JSON only, so a spec kept as
  `openapi.yaml` came back `unparseable` and the comparison was refused. More
  than one SDK generator writes nothing but YAML. The parser is loaded only
  after `JSON.parse` has failed. Plain prose is still not a document, though
  YAML would accept it.

- **`stantal snapshot` and the audit find a YAML spec too.** Discovery listed
  `.json` only, so a repository whose contract is `openapi.yaml` wrote "none
  found".

- **False claim: `manifest` reported the spec reaching itself.** Run from the
  folder holding the two specs, it listed five places the change "reaches you",
  every one a line of the file being compared. The documents handed to a
  comparison are now left out of the repository scan.

- **False claim: "none found" about a repository full of agents.** Each agent
  was a config file listing tool names, with the descriptions and schemas
  defined in source code. Every document was read, nothing could be extracted,
  and the report said the repository writes no contract. It now says "none could
  be read" and names the tools that are listed and described nowhere. Reading
  tool definitions out of source code in other languages is not built.

- **False claim: `stantal history` advised "stay, 1.0.1 is already clean"** to
  somebody walking a package they publish. With no `--current` there is no hop
  to recommend, and it now says that.

- **An array of strings was not a contract.** `Param` had no way to say what an
  array holds, so `string[]` and `number[]` normalized to the same parameter and
  a change between them reported **zero** structural changes. Measured, not
  argued: `diffStructural` on that pair returned `{ changes: [] }`. It now
  reports `param_type_changed` on `tool.xs[]`, breaking. `Param` gains `items`,
  the element declaration, filled by both the JSON Schema and zod readers.
  `EXTRACTOR_VERSION` is `2`, so cached contracts are re-read.

  The same gap left the wire form with no `items` on an array, which Gemini
  refuses outright. Layer 2 sends the whole surface on every call, so one scalar
  array anywhere in a contract ended the run. An element we genuinely could not
  read now drops `type` rather than inventing one, which is what the `unknown`
  branch beside it already did. Both halves checked against the live Gemini API:
  a property with no `type` is accepted, and an array with no `items` is refused
  with the exact error the field report quoted.

- **`stantal --json` returns what `AGENTS.md` documents.** It emitted the raw
  audit result, in different names from the `audit_project` tool the briefing
  describes — and `AGENTS.md` names this command as the fallback for exactly the
  case where the MCP server has not started yet. So the fallback path was the one
  path where none of the documented fields existed, and an agent following the
  briefing correctly said nothing. Both doors now return `auditForAgent`.
  **Breaking** for anything parsing the old shape.

- **A provider refusing a request no longer takes the report with it.** Layer 2
  let the error out of the command: no report, no partial result, and nothing
  naming it as ours, so a user reads a provider's raw 400 and goes to check
  credentials that were fine. It is now a skip carrying the provider's own words,
  which is the rule the rest of the tool already followed. Layers 0 and 1 keep
  their findings.

  Reported as a skip and never as a finding. A refusal is evidence about the
  request, and the request is ours as much as the contract's — the first real
  instance was our own missing `items`, where calling it a finding would have
  blamed the package for our bug.

- **`snapshot --save` no longer offers a baseline for files git ignores.** It
  recorded three baselines for a tool's own scratch output under a directory
  ignored with `*`, and told the user to commit them. Their filenames encode a
  batch index rather than an identity, so a rerun that batches differently
  reports drift describing nothing. Discovery now skips them and says how many,
  asking git rather than matching ignore rules here.

- **`.env.local` is read.** Only `.env` was, so a repo with a working key in
  `.env.local` — where Next.js, Vite and Create React App all put it — was told
  to set one, ran with no judge, and reported `unconfirmed`. `.env.local` loads
  first, and a real environment variable still wins over both. When an env file
  is present and holds none of the key names, the hint now says so.

- **A call is only faulted against what the model was shown.** `invalidArguments`
  type-checked a parameter whose wire form carries no type, which would have
  manufactured `arguments_invalid` on an array we never described.

### Added

- `AGENTS.md` says which `.stantal/` directories to commit. It holds four
  different things and a blanket ignore rule gets three of them wrong.
- A third judge question, `is_guidance_preserved`. Existing recordings are
  untouched: a recording is keyed on the question's text, and no earlier
  question changed.
- `yaml` as a dependency. It has none of its own.

## [0.7.0] - 2026-09-08

An HTTP API has no package, no version to bump and no type-checker. Until this
release, pointing Stantal at one produced a full report about the API and
**nothing at all** about the code calling it, because the contract and the code
never use the same name for an operation.

**Read the first item under Fixed before upgrading.** A comparison of two API
specs against a repository can now report breaks where it previously reported
none. That is the release being right where it was silently wrong, and it can
still turn a green CI job red.

### Added

- **Operations now carry the names your code actually uses.** `Tool` gains an
  optional `aliases`, and the OpenAPI reader fills it with the path, the
  `METHOD /path` pair, and the resource identifiers from the path. Stripe calls
  one operation `PostAccountSessions`; no consumer contains that string. They
  write `/v1/account_sessions`, or `stripe.accountSessions.create`. Without the
  other names there was nothing to match on.

  The distinctiveness rule was measured against Stripe's real specification and
  its real generated SDK rather than assumed. A **multi-word** segment
  camel-cases into something no prose contains, so `account_sessions` becomes
  `accountSessions` and is emitted bare. A **single-word** segment is an
  ordinary English word — `charges` matched a comment reading "this charges the
  customer" — so it is emitted only as `.charges`, which is a property access.
  With that rule a control comment matches none of Stripe's 594 operations.
- **`endpoint_reference`, a sixth kind of reach.** Your file names the endpoint,
  or the resource it belongs to. **The two are not equally strong and the reach
  says which it found**: a path match identifies one operation, while a resource
  match means somebody who calls one charges endpoint matches every charges
  endpoint. The second is weaker and still worth reporting, because it is the
  line you have to open and there is no better one.
- Aliases are read from a serialized manifest too, so a host that writes its own
  tool list can supply them.

### Fixed

- **An API finding is no longer filtered out before the scan runs.** Layer 3
  opened by asking whether the manifest declares the package, and answering "no"
  ended the scan with every finding marked `not_a_dependency`. That is right for
  a package and wrong for an HTTP API: nobody declares Stripe's API in a
  `package.json`. The result was a confident "nothing reaches you" about a
  repository that was never read — the one claim this layer must never make.

  `blastRadius` now takes the ecosystem and skips the dependency question
  entirely for an `http` contract. Not as a gap, because there is no manifest
  entry that could have existed, so its absence narrows nothing.

  Found by pointing the reader at a real Stripe consumer. An earlier run had
  passed only because the fixture happened to depend on a package with the same
  name as the label being compared.
- **A break on an endpoint no longer claims your line names the operation.**
  `breaks` phrased every entry as "and this line names it", which is false for a
  resource match. It now carries the reach's own wording, so the section keeps
  the property that every entry survives being opened.
- **The reach list is grouped by line.** One call to a resource can belong to
  every changed operation on it, and a reach is stored per finding, so a repo
  calling `client.invoices.list()` printed sixteen identical sentences against
  one line of source. Every line was true and the section was unreadable.
  `place(s)` now counts distinct lines rather than findings, which is what the
  word already claimed. The stored reaches are unchanged, because the join in
  `breaks` needs one per finding; only the rendering folds.

### Changed

- `ReachKind` gains `endpoint_reference`. It is an exported type, so an
  exhaustive switch over it needs a new case.
- `Tool` gains an optional `aliases`. **Never defaulted to `[]`**, because
  `JSON.stringify` drops an undefined property but keeps an empty array, and an
  empty array would change the bytes of every contract already recorded in a
  cassette.
- `blastRadius` accepts an optional `ecosystem`, defaulting to `npm`, so an
  existing caller keeps the behaviour it had.

### Notes

Measured on Stripe's public specification, API version `2026-07-29.dahlia`
against `2026-08-26.dahlia`, 8 MB per side: **594 operations read on each side
in 0.9 seconds**, 44 optional parameters added, **5 new endpoints**, **3
required parameters added**, 2 enums widened. The npm backfill headline is
unchanged at 168 findings, 145 silent.


## [0.6.0] - 2026-09-08

Two halves. One is the provider side: the check a package author can put inside
their own CLI, so it runs on real consumer code without anyone sending them
their repository. The other is a reader that speaks the protocol instead of
reading files, and the first thing it did was catch this tool reporting `clean`
on a package it had not read.

**Read the first item under Fixed before upgrading.** A comparison that used to
exit `0` can now exit `2`. That is the release being right where it was
previously wrong, and it can still turn a green CI job red.

### Added

- **`stantal doctor <package>`** — one package, in the repository that installed
  it. Every other command needs something you already know: a package name and
  two versions. Nobody knows those before something has broken. A **provider**
  knows exactly one thing, their own name, so this takes that, works out the
  pair itself, and reads the repository it is standing in. It is a narrowing and
  not a second implementation: the pair goes through the same `buildReport` the
  three-argument form uses, so the two cannot disagree. `--against <version>`
  judges a named release instead of the newest.

  The work is in the four ways it finds nothing to say, because a provider's CLI
  runs in repositories that have nothing to do with them. `not-a-dependency`,
  `not-installed` and `no-contract` report `not-applicable` and **exit 0** —
  none of them is the user's fault, and a postinstall must not fail the installs
  of people who are not affected. `unreachable` is `unreadable` and exits 2.
  **None of the four is ever `clean`**: a provider must not be able to count a
  repository they never measured.
- **`doctor --summary` and `doctor --send <url>`** — the bounded payload a
  provider's own tool sends home, and the disclosure printed before it goes.
  `--publish` answers what may leave when *you* forward a verdict you have read.
  This is a narrower question, because the person running it ran somebody else's
  CLI and may not have read anything.

  > The provider's own names may go, because they are already public. Nothing
  > read out of your files may go, ever.

  Tool names, parameter names, rule names and versions all sit in a tarball
  anyone can `npm pack`. A file path, a line number or a line of your source
  exists only on your machine. The payload is **rebuilt field by field**, so a
  field added to the report next year is private until somebody puts it there on
  purpose, and the disclosure is rendered from the payload itself so the two
  cannot drift. **No default address and no environment variable**: a provider
  embeds this with the URL written into their own command, where you can read it.
- **`stale_quote`, a sixth kind of reach** — your own prompt still quotes a
  sentence the newer contract deleted. Someone copies a line out of a tool
  description into a system prompt; the provider rewrites the description and
  drops it; the prompt now instructs a model about behaviour the contract no
  longer describes. Both halves of the mismatch are prose, so nothing else in a
  toolchain can see it. It is a **verbatim** match on a normalised sentence, with
  a floor of 40 characters and 6 words — under that a match is an accident being
  reported as evidence. `.md`, `.mdx`, `.txt`, `.mdc` and `.prompt` files are now
  read, **for quotes only**: a README naming a tool is documentation, not a line
  that stops working.
- **`stantal exposure <package>`** — a release-history walk crossed with npm's
  public per-version download counts. How much of an installed base is sitting on
  a release that carries a finding, with no access to any user and nothing of
  ours in the path. Every install is counted whether or not anyone ran anything,
  so it is a census rather than a survey, and the caveat prints every time. A
  version the walk did not cover counts as **neither**, and no installs gives no
  share rather than a zero.
- **`stantal live <server> [<server>]`** — the contract a running MCP server
  actually hands out. stdio for a command, Streamable HTTP for a URL, SSE as the
  fallback. It reaches the two things no static reader ever will: a server that
  builds its tools at run time, and a server that is not a package at all. Two
  targets compares them; one target with `--emit <file>` writes what that server
  offers today, so a baseline is an ordinary committed file and the next
  comparison is `stantal manifest`.

  **It only ever contacts what you name.** Nothing turns a package name into
  `npx -y name@version`, which is why this is its own command rather than a flag
  on the audit or the history walk — there, one flag would start a hundred
  strangers' servers on your machine.
- **`check_release` and `compare_manifests` on the MCP server**, which now
  registers seven tools. The first five were all consumer-side, so a provider who
  connected was briefed about the half of the product they care about least.
  `AGENTS.md` gained a provider section, and the trigger is read rather than
  asked: the same extractor a consumer would use is pointed at this project's own
  build, and both a public name and a readable tool set are required.
- **`Report.breaks` now has a prose half.** It joined a breaking structural
  change to a line that names it. It now also joins a deleted sentence to a file
  that still contains it. Structural severity is not the gate for the second: a
  `guidance_removed` finding breaks no client, and your own copy of the deleted
  sentence is exactly why it belongs at the top anyway.
- **A release gate workflow for providers**, `templates/stantal-release-gate.yml`.
  On every pull request it reads the build in the tree against your last
  published release and fails on a structural break. Prose risk is reported and
  does not block: it is a real finding and a judgement call about wording, which
  is yours. A run that could not read enough warns rather than blocking, because
  an extraction gap is our problem and not a reason to stop somebody shipping.
- **The workflow templates now ship in the package**, at
  `node_modules/stantal/templates/`. They were only in the repository, so the
  one step that makes any of this run without somebody remembering to run it
  was the one step you had to go and find. `AGENTS.md` gained a section naming
  both, where they are, and which applies — and telling an agent to **ask**
  first, because a scheduled workflow spends Actions minutes and can open pull
  requests.
- The library surface gains the provider path — `doctorPackage`,
  `doctorSummary`, `readLiveServer`, `exposureOf`, `buildSurfacePairReport` and
  their types. Embedding is the point of `doctor`, and a provider who has to
  parse our stdout is one release away from us breaking them.

### Fixed

- **A package whose entry point defers to another file no longer reports
  `clean`.** Found by pointing the new live reader and the static reader at the
  same package and noticing they disagreed: `@modelcontextprotocol/server-everything`
  returned ten tools live, and two of its versions compared as **`clean`** with
  nothing read on either side.

  Its entry point is a 36-line dispatcher whose whole body is
  `switch (argv[2]) { case "stdio": await import("./stdio.js") ... }`. No static
  imports, so no descriptors were found, so the reader recorded `no_descriptors`
  — an *evidenced* absence, meaning "we looked and there are none". Both sides
  absent compares as no surface, and no surface on both sides is clean.

  **An entry that hands off to a local file we did not read is not evidence of
  absence.** That pair now reports `unreadable`, naming the line it stopped at.
  Narrow on purpose: same-package relative specifiers only, only ones that
  resolve to a file the package actually ships, and only where nothing at all was
  found. The published backfill number did not move — 168 findings, 145 silent,
  unchanged.
- **A server that does not advertise the `tools` capability is read as having no
  tools, rather than as unreachable.** It said so during the handshake, which is
  an answer and not a failure to get one.

### Changed

- `SurfaceAbsenceReason` gains `server_unreachable`, which is **unevidenced**. A
  live read fails for reasons that have nothing to do with the contract — a
  missing key, a cold download, a URL that moved — and an empty contract compares
  as every tool removed. `ReachKind` gains `stale_quote`. Both are exported
  types, so an exhaustive switch over either needs a new case.
- `--publish` still has no built-in address, and now there is one to pass:
  [stantal.cloud](https://stantal.cloud) runs a host that renders the report
  rather than accepting a page, so the only thing it can serve is a verdict.
  Pass it, or set `STANTAL_VERDICT_HOST`.
- The verdict host under `service/` also accepts the doctor summary at `POST /s`.
  It **rebuilds** the payload field by field rather than filtering it, so a field
  a newer client adds is dropped rather than stored — the same rule the CLI
  builds it with, applied again at the other end, because a boundary only one end
  enforces is enforced by whichever end has the bug. A leak is refused and an
  unknown field is dropped, which is a deliberate difference: a path in a named
  field means the sender has a bug, and quietly cleaning up after it hides that.

### Known limitations

- **The summary endpoint is unauthenticated.** Submissions are content-addressed,
  so the same machine sending the same answer twice writes one record rather than
  two, but that does not make an opted-in sample representative. Nothing counted
  there may be presented as a measurement of an installed base. `stantal exposure`
  is the number that can be, and the two must never be multiplied together.
- A `bin:` surface still gets no mount, so no `model_consumer` reach. An MCP
  server is started by client configuration rather than by an import.


## [0.5.0] - 2026-08-29

Every command used to need something you already knew: a package name, two
versions, which entry point. Almost nobody knows those before something has
broken, and by then it is not a warning, it is an incident.

**Upgrade if you are on 0.4.0.** That release writes its unpacked-tarball cache
into your repository — see the first item under Fixed.

### Added

- **`npx stantal`, with nothing after it.** In any repository: it finds which
  dependencies hand a model tools, compares each against the release waiting for
  it, works out which of your own files that reaches, and prints a short ranked
  list of what to do. It reads and ranks; it never writes. A repository with no
  contract-bearing dependency exits `0` — there is genuinely nothing there to go
  wrong, and a non-zero exit teaches people to stop running it.
- **`stantal pin --all`** pins every contract-bearing dependency at once. It
  **never overwrites a suite that already exists**: a package pinned at 1.0 and
  upgraded to 1.1 would be re-recorded against 1.1, erasing the assertions that
  were about to fail and reporting it as success.
- **`stantal watch`**, plus a copy-paste workflow in `templates/`. On a schedule
  it reads your contracts and, when one moves, comments the verdict on an
  existing Renovate or Dependabot bump — or opens one pull request of its own
  when there is none. It ships the proof, not the fix: the tests it writes pass
  on your current versions and fail the day an upgrade takes any of the contract
  away. The branch name is derived from the finding, never the date, so a second
  run updates the open pull request instead of filing another.
- **`audit_project`**, one MCP tool that returns the whole ranked plan. The
  server used to hand an agent four tools and leave it to sequence them, which
  meant holding our mental model of the problem. The other four remain, for
  going deeper on a package this has already named.
- **`connect` writes an `AGENTS.md` section** — a decision procedure rather than
  a script. Every question in it is conditional on a field the audit returned, so
  in a repository with nothing to report the agent says so and stops. Merged into
  an existing file, never replacing it, and carrying a version stamp.

### Changed

- **`--repo` now defaults to `.`**, with `--repo none` to turn it off. It was
  opt-in because Layer 3 is the only layer that reads private code — but the
  caution belongs on sending something out, not on reading something in, and
  nothing leaves the machine. The GitHub Action has defaulted it to `.` since it
  shipped, so the automated path was answering a stronger question than the one a
  person types.
- **The `.mcp.json` entry prefers the installed binary** when the project has
  one, spawned as `node <entry> mcp`. Measured on a cleared cache, a cold
  `npx -y stantal@<version> mcp` takes **50.7s** to first byte and MCP clients
  allow 30 — so the first attach after `connect` timed out and the server never
  appeared. Warm it is 3.5s, which is why the failure looked intermittent. Where
  no local copy exists, `npx` remains the fallback and the version pin still
  holds.
- The setup prompt is now one line pointing at `AGENTS.md`, instead of four fixed
  steps that said the same thing in a repository with one contract dependency and
  in one with twelve.

### Fixed

- **The unpacked-tarball cache no longer lands in your repository.** It defaulted
  to `.stantal/npm` inside the project. Measured on a real install: 60MB, no
  `.gitignore`, and the first `git add -A` staged an unpacked copy of every
  dependency. Worse, those tarballs carry the packages' own test files, so a bare
  `vitest run` after following this tool's own advice collected **153 test files
  instead of 7** and failed on an unrelated suite. It now defaults outside the
  project — `%LOCALAPPDATA%\stantal\npm` on Windows, `$XDG_CACHE_HOME` or
  `~/.cache/stantal/npm` elsewhere — and writes a self-ignoring `.gitignore` into
  whatever root is used, because `--cache` can still point it back inside.
  The other `.stantal/` directories are unchanged and stay in the project: the
  judge, behaviour and intent caches are recordings, and `--replay` exists so
  they can be committed.
- **`AGENTS.md` no longer opens by mandating a tool that cannot exist yet.**
  `connect` writes that file and the server's config in the same run, and the
  server does not load until the agent restarts — so the first read of the file
  was exactly when `audit_project` was most likely to be missing, and the
  fallback was forbidden two lines above. It now says so and names the CLI as the
  same audit.
- **Layer 3 no longer counts our own generated suite as your call sites.** A
  suite that pins a contract names every tool in it by construction; in a
  two-file project that turned 3 real reaches into 37. Generated files are
  matched on their header, so it survives `--out`.
- **The plan no longer tells you to hold a package your own range already
  holds.** `Filtered` carries a machine-readable `kind`, so
  "your declared range admits no affected version" is distinguishable from
  "nothing in your code touches it" — the advice is opposite.
- **`pin` no longer claims the tests pass when nothing can resolve their
  imports.** It printed "They pass against …" two lines above the note explaining
  that `vitest` and `stantal` were missing.
- **`watch` reports test paths repo-relative**, with forward slashes. They go
  into a pull request body other people read, where an absolute path is
  meaningless and publishes the layout of whatever machine the runner was.

## [0.4.0] - 2026-08-27

Three things a real install found, all in `pin`.

### Fixed

- **`pin` no longer breaks the host project silently.** The files it writes
  import `vitest` and `stantal/testkit`. Written into a project that has
  neither — and whose tsconfig globs the tree — its type-check went from
  passing to ten unresolved-import errors, in a command that has nothing to do
  with testing. It now checks what the project can resolve, prints the exact
  install command, and says where the failure will appear.
- **`pin` says when nothing will ever run the tests.** App repos often gate on
  a type-check and have no runner at all. A suite nobody runs cannot fail when
  an upgrade removes something, which is the entire reason it exists. It is now
  detected and named, with the two commands that fix it. Where a runner does
  exist, it just says how to run them.
- **`pin` distinguishes “ships no tools” from “we could not read it”.** Both
  were reported in one list, so an entry point the reader had genuinely failed
  on looked the same as one that was simply empty. The unreadable ones are now
  reported separately, with the reason and a `file.js:line`, and stated to be
  a gap in our reading rather than proof the package ships nothing.


## [0.3.0] - 2026-08-27

### Added

- **`--publish <url>`** sends a verdict to a host and prints a link to it. Layer
  3’s result is removed first and the removal is printed: it carries paths and
  line numbers out of your own repository, and a verdict is meant to be
  forwarded to the package’s author. There is no built-in address — pass one or
  set `STANTAL_VERDICT_HOST`.
- A verdict host for Cloud Run under `service/`. It accepts a report and renders
  it; it never accepts HTML, which would make it free hosting for whatever
  anyone uploads. Pages are content-addressed, so publishing the same verdict
  twice returns the same link and no database is needed.
- **`stantal connect`** registers the tool with a coding agent by writing an MCP
  entry into a config file in the repository — never the home directory, so a
  mistake cannot reach another project, and the file is committable so one
  person connecting connects the team. Existing servers in that file are
  preserved and reported; a config that cannot be parsed is an error rather
  than something to overwrite. Claude Code, Cursor and VS Code.
- **`stantal mcp`** is the server itself, over stdio. Four tools:
  `list_contract_dependencies`, `check_upgrade`, `pin_contract`, `find_onset`.
  Every optional parameter is documented both on the parameter and in the tool
  description — this project would flag its own server otherwise.
- Detection prefers evidence in the repository over a binary on PATH. Several
  agents installed is not several agents used here, and where nothing in the
  project says which, the choice is handed back rather than guessed.
- The MCP entry pins an exact version, never `latest`. A release we publish must
  not change somebody’s verdict without them taking an upgrade.

## [0.2.0] - 2026-08-27

### Added

- **`--html <file>`** writes the verdict as one self-contained page. No script,
  no stylesheet, no font and no image is fetched when it is opened, because a
  verdict gets forwarded into places with no network and read by people who are
  right not to run what a stranger sends them. Every finding prints the quote it
  rests on, and withheld claims are shown rather than dropped.
- **The verdict lands on the pull request.** The Action now posts it as a
  comment and edits that same comment on every push, rather than adding a new
  one. It runs even when the check failed the job, which is the case where
  somebody actually needs to read it. A comment that cannot be posted warns and
  leaves the verdict alone. New inputs: `comment`, `github-token`,
  `emit-tests`, `out`.
- **`stantal patch <package> <from>`** puts deleted prose back into the copy of
  a dependency you actually run. This is Layer 4's `patch` remedy made real:
  when every published release carries the defect there is nowhere to upgrade
  to, and the calling code was never wrong.
  - Only prose is restored — never a schema, a type or a required flag. A
    description cannot break a caller, because no caller branches on one.
  - The text is located by exact match and must appear exactly once in the
    whole package. Zero occurrences and more than one are both refused with the
    reason, because choosing between two would be a guess that rewrites
    somebody's dependency.
  - Both string encodings are searched, so a multi-line description whose
    literal is escaped is found rather than silently missed, and the
    replacement is re-encoded to match what it replaces.
  - Nothing is written without `--apply`, and applying re-checks the bytes
    first, so a stale plan skips rather than corrupts.
- **Contract tests you keep.** `stantal pin <package>` reads the version you
  have installed and writes a Vitest suite that records what the package offers
  today. It passes now and fails the day an upgrade takes any of it away. The
  suite reads the contract statically out of `node_modules`, so it never
  reaches the network and never executes the package it is checking.
- `--emit-tests` on a version comparison writes the same kind of suite from
  what the comparison found, pinning the older side so the tests fail on the
  upgrade rather than passing quietly.
- `--out <dir>` sets where emitted tests go. Default `stantal/`, kept apart
  from hand-written tests so a regenerate never overwrites someone's edits.
- `stantal/testkit`, the runtime the generated tests import: `loadContract`,
  `findTool`, `findParam`, `documentsParam`.
- A library entry point. `Report`, `Contract`, the taxonomies and the layer
  functions are importable from `stantal`; everything else stays internal.

### Notes

- An assertion is verified against the contract it pins before it is written.
  A finding proposes a test and the contract confirms it — a generated test that
  fails on a version where nothing is wrong is deleted unread, and it takes the
  real findings in the same file with it.
- Only findings whose meaning has been checked earn a test. An unconfirmed
  finding is a line in a report and never a file in someone's repository.
- A door whose schema could not be read gets no parameter assertions, and a door
  with nothing to pin is skipped rather than written empty.

## [0.1.0] - 2026-08-26

The first release with a stable interface worth using. `0.0.0` and `0.0.1` were
name reservations. This completes the five layers, and adds the two entry points
that make the tool usable by the side of the ecosystem that ships contracts
rather than consumes them.

### Added

- **Layer 3 — blast radius.** `--repo <dir>` answers the only question a
  particular consumer has: does any of this reach me. Four kinds of reach, each
  carrying a `file:line` so the claim can be checked.
  - `dependency` matches on the declared **range**, not the version installed
    today. A caret that resolves clean now picks the defect up on the next
    install, and that is worth knowing before it happens.
  - `surface_import` is the sharpest filter: one package routinely exposes
    several doors carrying different contracts, and a finding on a door you never
    open cannot reach you however true it is.
  - A parameter only counts inside a file that already names its tool. `app`,
    `context` and `limit` are ordinary words; matched across a repository they
    return every file and mean nothing.
  - Findings that cannot reach you are reported **with the reason**, never
    dropped. "We looked and it does not touch you" and "we never looked" are
    opposite claims.
  - Reads the directory you name and nothing else. It never writes, and it never
    calls out.
- **Layer 4 — remedy.** `stantal history <pkg> --current <version>` says what to
  do, not just what changed.
  - The **nearest** clean release, never simply the latest, printed beside the
    latest so the gap is visible. Someone twenty releases back is not taking one
    change, they are taking the accumulated delta of twenty.
  - "There is no clean version" is a real answer. A search that cannot come back
    empty invents a version number, and a fabricated one is checkable, fails, and
    takes the rest of the report with it.
  - A release that could not be read is not a clean release. Those are skipped
    and reported as `unverifiable`, because a hop declined for that reason is a
    different answer from one that was never seen.
  - A pin is a hold, not a remedy. The reason is recorded as a predicate rather
    than a comment, so a later walk re-checks it and the hold lifts itself.
- **`stantal check <dir> --against <version>`** — the provider's gate. Reads the
  build in your working tree, fetches the release you name, and compares. Neither
  other entry point could serve this: comparing two published versions is too
  late, and the manifest form needs a contract already serialized to JSON. The
  package name comes from the build's own manifest, so the two cannot disagree.
- **`stantal manifest <before...> <after...>`** — a contract that never reached a
  registry. Nothing is fetched and no version is resolved, so it reads an
  unpublished release, or a host that writes its own tool set to disk.
  - Format-agnostic: an MCP `tools/list` reply, that reply inside a JSON-RPC
    envelope, a bare array, and a map keyed by tool name all read the same way.
  - Each side takes several documents, catalog first, because a contract is
    often split — schemas generated from routes, prose kept where a person edits
    it. What a model receives is the merge, and reading only the first document
    is wrong in both directions.
  - `--fields-at` names the wrapper a producer nests editable fields under, and
    `--exclude-when` states which tools the runtime withholds. Both are supplied
    rather than guessed: a description read off the wrong object is exactly the
    false finding this tool exists to catch.
- **A GitHub Action**, so the check runs on the pull request that proposes the
  upgrade rather than after someone takes it. Writes a summary and exposes
  `verdict`, `findings`, `reaches` and `report` as outputs. `fail-on: unreadable`
  is the setting to adopt with — a check that blocks every pull request on day
  one gets switched off by the end of the week.

### Changed

- **Layer 2 runs calls concurrently.** They were awaited one at a time, both
  sides included, which made a 55-intent corpus at `k=3` take most of an hour.
  Nobody waits that long for a verdict. The calls were always independent — a
  recording is keyed on the caller, the request and the run index, and no call
  reads another's result. Measured on 330 live calls: 1m3s where the same work
  serial was about fifty minutes. `--concurrency` sets the ceiling, and now means
  the same thing on a history walk and on Layer 2.
- **Results are indexed rather than collected on completion**, so the samples a
  Wilson interval is computed over do not depend on which call returned first.

### Fixed

- **A rate limit no longer ends a run.** Concurrency made a 429 likely rather
  than rare, and one used to leave every remaining intent unmeasured. Retried
  with exponential backoff and jitter, honouring `Retry-After`. A 4xx that is not
  429 is not retried: the request is wrong, and asking again spends the budget
  for the same answer.
- **A judge that cannot answer no longer destroys the verdict.** A rate-limited
  or expired key produced exit 2 and no report, discarding a complete structural
  verdict that had already been computed. The judge is optional everywhere in
  this tool, so the failure now degrades the result to what it would have been
  with no key at all, and the reason is recorded — a run the judge filtered
  nothing out of and a run the judge never answered give the same findings for
  opposite reasons.
- **A withheld structural claim no longer reports as `clean`.** If extraction
  could not read the whole contract and a `tool_removed` claim was suppressed,
  the tool may well be gone; the only reason nothing was said is that reading
  stopped short. Prose gaps already blocked `clean` and structural gaps did not,
  so the two kinds of silence meant different things. Now `unreadable`, exit 2.
- **Vertex AI resolves its token on Windows.** `execFileSync("gcloud")` cannot
  work there in either spelling — the extensionless name is not resolved through
  `PATHEXT`, and Node refuses to spawn `gcloud.cmd` directly as its fix for
  CVE-2024-27980. Both surfaced as "install the gcloud CLI" on a machine where it
  was installed, authenticated and on `PATH`.
- **`--k` and `--concurrency` are validated before anything branches on them**,
  so an argument means the same thing on every path, and neither accepts a value
  `parseInt` would silently truncate.

### Contract guarantees

Added to the list in `0.0.0`; breaking one is a bug:

- **"We did not find it" is not "it is not there."** A repository that could not
  be read properly never presents as one nothing reaches, and
  `canClaimUnaffected()` is the single function that decides it.
- **A release nobody could read is not a clean release.** Recommending an upgrade
  into a version whose contract could not be read would be the worst output this
  tool could produce, so the search skips it and says so.
- **The first run works with no account and no key**, and that is enforced in CI
  rather than asserted here: a job runs the whole tool with every provider
  variable emptied and fails unless a real verdict comes out.

### Privacy

- With no key set, nothing leaves the machine. Extraction, Layers 0, 3 and 4 are
  entirely local, and `--replay` cannot make a network call at all.
- With a key set, a judge question carries a tool name, a parameter name, and
  that tool's description **as shipped in the package** — not your source, your
  file names or your credentials, because it is never given them.
- Private registries need no configuration. Fetching is `pacote`, which is what
  npm itself uses, so `.npmrc`, auth tokens and proxies already work.
### Also in this release (previously unreleased)

### Added

- **Layer 2 — behavioural comparison.** A model is shown each version's contract
  and the tool call it makes is recorded. Nothing is executed: no credentials, no
  side effects, no network beyond the model provider.
  - Seed requests are generated from an **anchor** version, never from the pair
    under test. Generating them from the newer contract would mean the request
    was written against the prose being evaluated, and every number it produced
    would be circular.
  - A single differing run is not a finding. Each side runs `k` times and a rule
    fires only when two Wilson score intervals fail to overlap.
  - `k = 5` separates a complete change of behaviour. A partial shift needs
    `k = 8`, so partial shifts are reported and labelled `underpowered` rather
    than dropped.
  - Native tool-calling adapters for Anthropic, OpenAI and Gemini. Temperature is
    left at the provider default on purpose — pinning it to zero makes the `k`
    runs identical, which is a sample of size one wearing a `k`-shaped label.
- `STANTAL_SERVICE_TIER` (OpenAI only), to request cheaper, slower processing
  from the API. Opt-in and **unverified**: nobody has confirmed against the
  live API that it changes anything, so it stays off unless you set it
  yourself.

### Changed

- **OpenAI's default model moves off `gpt-4o`** — it was two generations
  stale. Layer 2's caller now defaults to `gpt-5.4`; Layer 1's judge now
  defaults to `gpt-5.4-mini`. A live probe against the OpenAI API confirmed
  both call tools normally, alongside `gpt-5.5`; `gpt-5-mini` declined to
  call a tool at all, and the `gpt-5.6` family rejects function tools on the
  chat-completions endpoint outright, so neither was a candidate. Override
  either default independently with `STANTAL_CALLER_MODEL` /
  `STANTAL_JUDGE_MODEL`.
- **The judge's gemini model stays at `gemini-3.6-flash`, deliberately.**
  Every judge cassette recorded so far — including the ones behind this
  project's reported findings — is keyed to it, and they replay offline with
  no key and no network call. A newer `gemini-3.7-flash` exists and works,
  but moving the pin would strand every recording on disk for no benefit, so
  it did not move.

- **Prior turns in Layer 2.** A request may carry the conversation it
  continues, so failures that only appear mid-session are reachable. They are
  invisible to a first-turn-only harness: on turn one there is nothing to fill
  an optional field with, so leaving it out is correct and the run comes back
  clean. History is held identical on both sides, exactly like the request
  text, so it cannot be what moved the result.
- **`new_field_used`.** Reports a field the older version never declared and
  the model now fills. A field nothing declares cannot be passed, so the older
  side is not a sample that could have gone the other way — one observation is
  proof it can happen, which is also its limit, so it reports `underpowered`
  unless the two rates separate.

### Known limitations

- **A Layer 2 finding describes one model on one pair.** It is not a claim
  about models in general, and the report names the model that produced it.

## [0.0.1] - 2026-08-26

No code change.

### Added

- `repository`, `homepage`, `bugs` and `keywords` in the manifest. `0.0.0` was
  published without them, so the registry page carried no link back to the
  source and no terms to be found by. npm serves these from the latest version,
  so republishing was enough.
- `CHANGELOG.md` now ships in the published tarball. npm includes `README` and
  `LICENSE` on its own but not this.

## [0.0.0] - 2026-08-26

Name reservation on npm. The code below is present and runs, but nothing about
the CLI's interface is stable yet.

### Added

- **Normalized contract schema.** One shape for every source of tool
  descriptors, so extraction and comparison never need to know where a contract
  came from.
- **Extraction without execution.** Contracts are parsed out of published files.
  The package under test is never imported, called or run.
  - MCP servers, over the official SDK client in a sealed environment.
  - Host tool packs and framework shims, read statically from the entry point
    the manifest resolves to. Literals are folded and constants are followed
    across files and into dependencies, but no function is ever called and no
    branch is ever taken.
  - `bin`-only packages, where the command *is* the interface and there is no
    `exports` or `main` to resolve.
  - Zod schemas, read as declarations rather than evaluated. `z.string()
    .optional().describe("…")` is a sentence about a parameter, and its meaning
    is in the shape of the chain rather than in what the chain returns.
  - Zod namespaces identified by fingerprint, because bundlers rename `z`. An
    identifier counts only after three distinct zod constructors have been
    called on it — one or two would let an unrelated utility object through and
    start inventing parameters.
- **Layer 0 — structural comparison.** Tools, parameters, types and required-ness.
- **Layer 1 — prose comparison.** A fixed taxonomy of rules over tool and
  parameter descriptions, with severity, basis and confidence on every finding.
- **The judge.** Findings that turn on meaning rather than text are marked
  `unconfirmed` until a model settles them. Three guards, all tested:
  - It never chooses a target. Candidates arrive with the target already fixed.
  - Its answer is `yes` / `no` / `unclear`, never prose.
  - It must quote, and the quote is verified against the source. A fabricated
    justification is discarded, leaving the finding `unconfirmed` rather than
    flipping it off.
- **Judge cache.** Answers are recorded once and replayed forever, keyed on the
  text of the question rather than its id — a walk over 40 releases asks about
  an unchanged parameter 40 times, and those are one question. Replay mode
  cannot reach the network, so it cannot spend.
- **Registry access** behind an interface: version history, and unpacking a
  version plus its dependencies into a permanent cache.
- **Release-history walk.** Onset detection for a finding across a package's
  whole published history — first bad version, last clean version, and whether
  it is still present.
- **CLI.** `npx stantal <package> <from> <to>`. No account, no key, no setup.
  Exit `0` clean, `1` something to look at, `2` could not read enough to say.

### Contract guarantees

These are properties of the tool, not features, and breaking one is a bug:

- **Absent is not empty.** A version with no such surface reports an absence. A
  zero-tool contract would diff as "every tool removed".
- **"Could not read it" is not "it is not there."** Unevidenced absences are
  marked as such, and comparison refuses to run against one rather than
  reporting a withdrawal that was never made.
- **Gaps suppress claims.** Every unreadable descriptor emits a note with a
  scope and a `file.js:line`. Claims that depended on it are withheld and
  returned in `suppressed` — listed, never silently dropped.
- **A nullable parameter stays required.** It still has to be passed. Calling it
  optional would invent a finding about a required parameter.
- **Schema operations that change which fields exist are refused**, not guessed.
  `.omit()`, `.partial()` and `.extend()` produce a note carrying a path instead
  of a contract nobody can trust.

[Unreleased]: https://github.com/hellunleash/stantal/compare/v0.9.1...HEAD
[0.9.1]: https://github.com/hellunleash/stantal/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/hellunleash/stantal/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/hellunleash/stantal/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/hellunleash/stantal/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/hellunleash/stantal/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hellunleash/stantal/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hellunleash/stantal/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/hellunleash/stantal/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hellunleash/stantal/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/hellunleash/stantal/compare/v0.0.1...v0.1.0
[0.0.1]: https://github.com/hellunleash/stantal/compare/v0.0.0...v0.0.1
[0.0.0]: https://github.com/hellunleash/stantal/releases/tag/v0.0.0
