# SpiraTestCaseImporter

LLM-assisted artifact importer for Spira — uses heuristic pre-analysis and LLMs to map arbitrary Excel spreadsheets to Spira's data model. Also supports direct import from Zephyr Scale JSON bundles (no LLM needed).

---

## Quick Start for non-developers (web UI)

If you just want to import your test cases (an **Excel file** or a **Zephyr Scale bundle**) through a web page — no command line beyond a couple of steps — follow this.

**1. Install Node.js (one time).**
Download the **LTS** version from [nodejs.org](https://nodejs.org) and run the installer with the default options. This repo needs **Node 20.6 or newer** (the LTS build is fine).

**2. Get this project onto your computer.**
Either clone it with Git, or on the GitHub page click **Code → Download ZIP** and unzip it somewhere you can find.

**3. Open a terminal in the project folder.**
- Windows: open the unzipped folder in File Explorer, click the address bar, type `powershell`, and press Enter.
- macOS: right-click the folder → Services → **New Terminal at Folder**.

**4. Start the app:**

```bash
npm install
npm start
```

The first run installs dependencies and builds the app (this takes a minute). When it's ready you'll see a line like:

```
  Spira Importer UI → http://localhost:4321
```

**5. Open that address in your web browser.** Enter your Spira details on the **Settings** tab (and click *Test Connection*), then go to the **Import** tab to upload a source and import it.

On later runs you only need `npm start`.

> The web UI handles **both** Excel files and Zephyr bundles. The command line (below) does too — it's the same engine, just a different front end.

---

## Quick Start (developers / CLI)

**Prerequisite:** Node.js **20.6+** (22 LTS recommended). The tool uses `--env-file`, native `fetch`, and `import.meta.dirname`, all of which require a recent Node. The `--use-system-ca` flag in the commands below (trusts your OS certificate store, needed behind corporate HTTPS inspection) requires **Node 22+**; on Node 20 drop that flag.

### 1. Install

```bash
npm install
npm run build
```

### 2. Configure

Create a `.env` file (see `.env.example`):

```env
SPIRA_URL=https://your-instance.spiraservice.net
SPIRA_USERNAME=your-username
SPIRA_API_KEY={YOUR-API-KEY-GUID}
SPIRA_PROJECT_ID=1

LLM_PROVIDER=bedrock
LLM_MODEL=amazon.nova-lite-v1:0
AWS_REGION=us-east-1
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...

SOURCE_PATH=./your-spreadsheet.xlsx
```

Supported LLM providers: `bedrock` (AWS), `openai`, `anthropic`.

> **Note:** `SOURCE_PATH` replaces the older `SOURCE_FILE` variable. Both are accepted for backward compatibility, but `SOURCE_PATH` is preferred since the value can be a file or a directory.

### 3. Run (dry-run first)

```bash
node --use-system-ca --env-file=.env dist/cli.js --dry-run
```

For multi-sheet workbooks, specify the sheet:

```bash
node --use-system-ca --env-file=.env dist/cli.js --sheet "Test Cases" --dry-run
```

### Troubleshooting: "Network error connecting to Spira"

The message now ends with the underlying reason (for example `fetch failed (ECONNRESET: read ECONNRESET)`) and, when the code is recognised, a hint. The same detail is written to the `import-log-<timestamp>.json` file, which is created in the folder you ran the command from (or the path given with `--log-file`). Look for the `Network error` entry and its `code` and `detail` fields. The first log line also records the Node version.

- **ENOTFOUND / EAI_AGAIN:** the host name can't be resolved. Check `SPIRA_URL`, DNS, or whether a proxy is required.
- **ECONNRESET, ECONNREFUSED, ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT, EHOSTUNREACH, ENETUNREACH:** the connection was blocked or dropped, often by a corporate proxy or firewall. Node ignores the Windows proxy settings. On Node 24+ set `NODE_USE_ENV_PROXY=1` and `HTTPS_PROXY=http://host:port` (PowerShell: `$env:NODE_USE_ENV_PROXY=1; $env:HTTPS_PROXY='http://host:port'`).
- **Certificate errors (UNABLE_TO_GET_ISSUER_CERT_LOCALLY, UNABLE_TO_VERIFY_LEAF_SIGNATURE, SELF_SIGNED_CERT_IN_CHAIN, DEPTH_ZERO_SELF_SIGNED_CERT, CERT_HAS_EXPIRED, ERR_TLS_CERT_ALTNAME_INVALID):** HTTPS is being inspected or the certificate isn't trusted. Run node with `--use-system-ca`.
### 4. What happens

The tool auto-detects the source format based on what you point it at:

#### Excel (.xlsx) — Heuristic + LLM Pipeline

1. Authenticates against your Spira instance
2. Fetches template metadata (priorities, statuses, types, custom properties, users, components)
3. Parses your Excel file
4. **Heuristic pre-analysis** — deterministically resolves column mappings, values, and structure
5. **LLM mapping** (only for columns the heuristics couldn't resolve)
6. Presents the proposed mapping for your review
7. Transforms and validates the data
8. Shows a validation report for go/no-go approval
9. Imports (or dry-runs) into Spira

#### Zephyr Scale Bundle (directory) — Direct Structural Mapping

> **Web UI vs CLI.** Both can provision the template: the web UI with "Apply to Spira now", the CLI with `--provision` (see [CLI provisioning](#cli-provisioning)). The web UI is the only place with the **Import as** dropdowns, the priority/status dropdowns and the link-plan screen; the CLI chooses field types with `--field-type` and leaves unmatched priority/status values blank. Without `--provision` the CLI **stops** when the template is missing custom fields, list values or components the bundle uses (add `--allow-gaps` to import anyway, leaving those values out), and it **skips test cases that already exist** in the product.

1. Authenticates against your Spira instance
2. Fetches template metadata and **refuses to continue if the template has a broken custom field** (see [Template health](#template-health))
3. Parses the bundle's test cases and test cycles
4. **CLI: checks the template for missing fields, list values and components.** With `--provision` it creates them first; otherwise it stops if there are any (unless `--allow-gaps`). Priority/status mismatches never stop the import; they are reported and left blank
5. Resolves Zephyr values (priority, status, component, custom fields) to Spira IDs
6. Reads the product's existing test cases and test sets and **skips the ones already imported** (matched by the `[Source: KEY]` tag)
7. Validates and shows a summary for approval
8. Imports test cases, test steps, and folders
9. Uploads inline image attachments
10. Creates one **Test Set** per test cycle (unless one with the same name exists), with members in their original execution order. Members skipped as duplicates are linked to the existing test case
11. Links Test Set members that belong to another project once that project has been imported (see [Link plan](#link-plan))

No heuristics or LLM needed — the Zephyr JSON is already structured.

```bash
# Point at a Zephyr bundle directory (for a multi-project export, one project folder)
node --use-system-ca --env-file=.env dist/cli.js --source-file ./input/my-zephyr-bundle
```

**Bundle layouts.** Two layouts are recognised:
- *Flat* (single project): `testcases/*.json`, optional `testcycle/*.json` and `attachments/`.
- *Nested / multi-project*: one folder per project, each with `raw/testcases/` and `raw/testruns/`. Each project folder is a separate import. The web UI lists them individually.

Execution history (test runs/results) is **not** imported.

##### Value resolution

- **Priority, status, component** are matched by name: exact, then "target contains source" (`High` → `2 - High`), then suffix stripping.
- **Custom field names** are matched the same way (`Country Code` → `Country`).
- **List values** are matched strictly: only case and spacing are ignored (`ME21n` = `ME21N`, `FB03/ VL03N` = `FB03/VL03N`), plus a numeric prefix like `2 - `. So `VL02N` never matches `VL02`. Spellings that differ only that way are merged into one list entry when provisioning, and near-duplicates already in a Spira list are reported.
- **Multi-values**: only commas split a value into several (`DE, HU`). Slashes are kept because SAP transaction codes like `/SCWM/MON` contain them.
- **Empty values** are skipped, so the field stays unset in Spira.
- **Unmatched priority or status** (e.g. `Must Have` when the template only has `1 - Critical` … `4 - Low`): the web UI shows a dropdown per value to pick a Spira value or leave it blank. The CLI leaves it blank and warns. The importer can't create priorities or statuses; an admin adds them to the template, then you parse again.

##### Custom field types ("Import as")

The web UI lists every Zephyr custom field with an **Import as** choice: *Free text*, *Select* or *Multi-select*.

- **Field not in Spira yet**: *Auto* picks a type from the data; you can override it.
- **Field exists with a different type**: Spira can't change a field's type, so choosing another type creates a **replacement field** named `<name> (Text|Select|Multi-Select)` next to the existing one. The UI warns that the product will then have two similar fields. The choice is saved per product in `data/field-redirects/` and used by later parses and CLI runs. If the choice changes after you parse, the import is refused until you parse again.

##### Provisioning ("Apply to Spira now")

When the bundle needs things the template lacks, the web UI can add them directly:

| Template change | Done by the tool? |
|---|---|
| Missing values in an existing list | Yes |
| New custom list (or reuse of an existing list with the same name) | Yes |
| New **text** custom field | Yes — created in a free field slot (1–30), then checked with a fresh read and deleted again if Spira stored it wrong |
| New **Select / Multi-select** field | **No — manual step.** Spira's API accepts a list binding but doesn't store it, which leaves a broken field. The tool creates the list and tells you which field to create in *Administration → Custom Properties*, with a link |
| Missing components | Yes |
| Missing priorities / statuses | No — see above |

If other products share the template, Apply stops and lists them; it only continues if you confirm. Alternatively, **Download structure file** exports the changes as a SpiraProvisioner file to apply yourself.

##### CLI provisioning

The web UI is slow on very large bundles, so the CLI can provision too. It uses the same code as "Apply to Spira now". Select / Multi-select fields are the one thing it cannot finish by itself (see the table above), so a first run on a new template normally takes two passes.

**Typical first run** (PowerShell, from the repo folder):

```powershell
# 1. See what would be set up. Reads Spira, writes nothing.
node --use-system-ca --env-file=.env dist/cli.js --source-file ".\input\my-zephyr-bundle" --dry-run --provision

# 2. Set it up and import. Choose types for the fields you care about; the rest is inferred (auto).
node --use-system-ca --env-file=.env dist/cli.js --source-file ".\input\my-zephyr-bundle" --provision `
  --field-type "Transaction Code=select" --field-type "Country Code=multiselect" --field-type "Notes=text"
```

What `--provision` does, in order: checks the template, then creates missing text fields, custom lists, list values and components, prints what it created or reused, checks the template again, re-reads the template and carries on with the import. If there is nothing to provision it says so and imports.

**When the CLI stops for a Select / Multi-select field.** Spira's API cannot attach a list to a field. The CLI creates (or reuses) the list with all values, then stops with a non-zero exit code and imports nothing. For each field it prints the field name, type, the list to select (name and id) and the admin link (`{baseUrl}/pt/{templateId}/Administration/CustomProperties.aspx?artifactTypeId=2`). An admin creates each field on that page, with that name and type, and picks that list. Then run **exactly the same command again**: lists are matched by name, existing fields are reused, text fields are not created twice, and the import continues.

**Shared templates.** Fields and lists belong to the template. If other products use the same template, the CLI lists them and refuses. Add ``--confirm-shared`` once you accept that those products get the changes too.

**Field types.** ``--field-type "<Zephyr field name>=<text|select|multiselect|auto>"`` can be repeated; names are matched ignoring case, and an unknown name lists the valid ones. As in the web UI, choosing a different type for a field that already exists in Spira creates a **replacement field** (`Country Code (Select)`) next to the original, and the choice is remembered per product in `data/field-redirects/`. The product then has two similar fields. Give the same ``--field-type`` choices again on a re-run.

**Errors.** If Spira rejects a step, the CLI names it, stops before any test case is imported and exits non-zero. Nothing is rolled back beyond what Apply already does (a text field Spira stored wrongly is read back and deleted). Fix the cause and run again; what exists is reused.

**Not covered.** Priority/status mismatches stay informational in the CLI (left blank, with a warning); use the web UI to map them.

##### Template health

A custom field with a slot outside 1–30, or a Select/Multi-select field with no list attached, makes Spira unable to open *any* test case in the product. Imports (web and CLI) and Apply check for this first and refuse to run, naming the broken fields.

##### Link plan

A test cycle can include test cases from another project (e.g. project B's cycle uses some of project A's cases). Those members are saved to `data/link-plans/product-<id>.json` and linked automatically, by the `[Source: KEY]` tag in each test case's description, after a later import brings those test cases in. Import the projects in any order; the plan resolves as soon as both sides exist.

##### Known limitations

- **Duplicate detection matches on the `[Source: KEY]` tag** the importer writes into each test case description. Test cases created without that tag, or whose description was edited so the tag is gone, are not detected and are imported again. Test Sets are matched by name only. Excel imports have no tag and are never checked.
- CLI provisioning cannot create Select / Multi-select fields (an admin does, see [CLI provisioning](#cli-provisioning)).
- The CLI has no priority/status dropdown (unmatched values are left blank).
- No API rate limiting; very large exports may need to be split.

### 5. CLI Options

All options can be set via environment variables (see above) or CLI flags:

| Flag | Env Var | Description |
|------|---------|-------------|
| `--source-file` | `SOURCE_PATH` | Path to Excel file or Zephyr bundle directory |
| `--provider` | `LLM_PROVIDER` | `openai`, `anthropic`, or `bedrock` |
| `--model` | `LLM_MODEL` | Model name (e.g., `amazon.nova-lite-v1:0`) |
| `--spira-url` | `SPIRA_URL` | Spira instance URL |
| `--username` | `SPIRA_USERNAME` | Spira username |
| `--api-key` | `SPIRA_API_KEY` | Spira API key |
| `--project-id` | `SPIRA_PROJECT_ID` | Target project ID |
| `--region` | `AWS_REGION` | AWS region (Bedrock only) |
| `--sheet` | — | Worksheet name (skips selection prompt) |
| `--root-folder` | `ROOT_FOLDER` | Root folder path for all imported items |
| `--dry-run` | — | Validate without importing. For Zephyr it also reports what is missing from the template and how many test cases would be skipped as already imported |
| `--allow-gaps` | — | Zephyr only. Import even when the template lacks custom fields, list values or components (those values are left out). Without it (and without `--provision`) the CLI stops before importing |
| `--provision` | — | Zephyr only. Create the missing text fields, lists, list values and components in Spira, then import. Stops (exit 1, nothing imported) when an admin must create Select / Multi-select fields; re-run afterwards. With `--dry-run` it prints the plan and writes nothing |
| `--field-type` | — | Zephyr, with `--provision`. `<Zephyr field name>=<text\|select\|multiselect\|auto>`, repeatable. Default `auto`. A different type for an existing field creates a replacement field |
| `--confirm-shared` | — | Zephyr, with `--provision`. Allow changing a template that other products also use (they are listed and the CLI refuses without this) |
| `--artifact-type` | — | `test-case` (default), future: `requirement` |

> The **Import as** dropdowns, the priority/status dropdowns and the link-plan UI are web UI only. Provisioning works in both (CLI: `--provision`).

> LLM settings (`--provider`, `--model`, `--region`, `--llm-api-key`) are only required for Excel imports. Zephyr bundle imports skip the LLM entirely.

## Supported Source Formats

| Format | Detection | LLM Required | Entry Points |
|--------|-----------|--------------|--------------|
| Excel (.xlsx / .xls) | File with a spreadsheet extension | Yes | CLI, Web UI |
| Zephyr Scale Bundle | Directory containing `testcases/*.json` | No | CLI, Web UI |

## Web UI

A browser-based front end supports both **Zephyr bundle** and **Excel** imports.

```bash
npm start          # builds if needed, then serves http://localhost:4321
```

`npm start` is the easiest entry point — it checks your Node version, builds the app if it hasn't been built (or if the source changed), and launches the server. If you prefer the explicit steps:

```bash
npm run build
npm run web        # serves http://localhost:4321
```

The UI covers:

- **Settings** — Spira connection + LLM provider, saved locally to `data/settings.json` (gitignored; treat it like a `.env`). Includes a "Test Connection" button.
- **Import (Zephyr bundle)** — pick or upload a bundle (each project of a multi-project export is listed separately), parse and validate, and review the plan: test cases, one ordered Test Set per cycle, how each Zephyr field maps, and any priority/status values to choose. Choose how each custom field is imported (**Import as**), then **Apply to Spira now** to add missing fields, lists, values and components, or download a **SpiraProvisioner** file instead. Then dry-run or import with a live progress stream. See the [Zephyr section](#zephyr-scale-bundle-directory--direct-structural-mapping) for what each step does.
- **Import (Excel)** — pick or upload an `.xlsx`, choose the worksheet, review the heuristic/LLM mapping (with editable value dropdowns and an "adjust with feedback" option). When columns or values aren't in the template yet, export a **SpiraProvisioner** structure file to add them. Accept the mapping, review the validation plan, then dry-run or import. After a dry-run, "Import to Spira" is offered as the next step.

The server is a thin layer over the same pipeline modules the CLI uses — the Excel mapping stage in particular is shared with the CLI via `src/core/excel-mapping.ts`, so the two never diverge. Set `WEB_PORT` to change the port (default `4321`).

The server listens on 127.0.0.1 only by default, and rejects cross-origin requests and non-local Host headers. Set WEB_HOST (for example WEB_HOST=0.0.0.0) to listen on other interfaces. **Warning:** the web UI has no login, so anyone who can reach the port can read your settings and run imports. Only set WEB_HOST on a network you trust.

The server loads a local `.env` on startup (for AWS keys etc.) and is launched with Node's `--use-system-ca` so it trusts your OS certificate store — needed behind TLS-intercepting antivirus or corporate proxies (otherwise Bedrock LLM calls fail certificate verification and Excel mapping silently falls back to heuristics-only). Requires Node 22+ for `--use-system-ca`.

If port 4321 is already in use (often an older copy of the server still running), the server exits with a message saying so instead of starting. Stop the old one first, otherwise the browser keeps talking to the old build.

**Local data files** (all gitignored, under `data/`):

| File | Contents |
|---|---|
| `settings.json` | Spira connection and LLM settings from the Settings tab |
| `field-redirects/product-<id>.json` | Your "Import as" choices that created replacement fields |
| `link-plans/product-<id>.json` | Test Set members waiting for another project's test cases |

> For a quick dev loop without a build step: `npm run web:dev` (runs the TypeScript entry directly via `tsx`).

## Documentation

- [Heuristic Pre-Analysis](docs/heuristics.md) — How deterministic matching works
- [LLM Mapping Strategy](docs/llm-mapping.md) — When and how the LLM is invoked
- [Spira Metadata](docs/spira-metadata.md) — What data is fetched and how it's normalised
- [Extending: New Artifact Types](docs/extending-artifacts.md) — Adding support for Requirements, Incidents, etc.

## Architecture

Two entry points (CLI and Web UI) drive a set of shared, headless modules. There are two import paths that converge on the same import engine:

- **Excel path** — heuristic pre-analysis, then LLM mapping, then transform/validate. Parameterized by an **ArtifactStrategy** for extensibility to other artifact types.
- **Zephyr path** — direct structural mapping with fuzzy value resolution (no heuristics or LLM), plus Test Set creation.

```mermaid
flowchart TD
    CLI["CLI<br/>src/cli.ts"]
    WEB["Web UI<br/>src/web/server.ts"]

    CLI --> EXCEL["Excel pipeline<br/>src/pipeline.ts"]
    CLI --> ZEPHYR["Zephyr pipeline<br/>src/pipeline-zephyr.ts"]
    WEB --> EXCEL
    WEB --> ZEPHYR

    subgraph excelflow ["Excel path"]
        EXCEL --> HEUR["Heuristic Pre-Analysis"]
        HEUR --> MAP["LLM Mapping<br/>(only unresolved columns)"]
        MAP --> XT["Transform + Validate"]
    end

    subgraph zephyrflow ["Zephyr path"]
        ZEPHYR --> ZP["Parse bundle<br/>testcases + testcycle"]
        ZP --> ZR["Fuzzy resolve<br/>priority/status/CP values"]
        ZR --> ZV["Validate"]
    end

    XT --> IMPORT["Import Engine"]
    ZV --> IMPORT
    IMPORT --> TS["Test Set creation<br/>(Zephyr: ordered members)"]

    subgraph shared ["Shared Infrastructure"]
        SpiraClient["Spira API Client"]
        FolderResolver["Folder / Test-Set-Folder Resolvers"]
        Logger["Logger"]
        LLM["LLM Provider<br/>(OpenAI / Anthropic / Bedrock)"]
    end

    MAP --> LLM
    IMPORT --> FolderResolver
    IMPORT --> SpiraClient
    TS --> SpiraClient

    style zephyrflow fill:#e8f5e9
    style excelflow fill:#eef5f6
```

The Excel pipeline is parameterized by an **ArtifactStrategy** (see below), making it extensible to requirements, incidents, and other artifact types. The Zephyr pipeline targets test cases + test sets specifically.

### How the Strategy Plugs In

Each pipeline component accepts an optional strategy configuration. When provided, artifact-specific behavior is delegated to the strategy. When absent, the built-in test case logic runs (backward compatible).

| Component | Strategy Hook | What It Controls |
|-----------|--------------|-----------------|
| Transformer | `fieldDefinitions` | Which target fields are standard vs custom properties |
| Validator | `externalRules` | Artifact-specific validation (required fields, valid lookups) |
| Importer | `strategy` | Request building, API creation, sub-item creation |
| Prompt Builder | `StrategyPromptConfig` | LLM prompt field tables, lookup values, sub-item instructions |
| Pipeline | `PipelineOptions.strategy` | Metadata fetching, wiring all of the above |

### Adding a New Artifact Type

```bash
spira-import --artifact-type requirement --source-file data.xlsx --provider openai --model gpt-4o
```

1. Create `src/strategies/requirement.strategy.ts` implementing `ArtifactStrategy`
2. Register it in `src/strategies/index.ts`
3. Done — the pipeline handles the rest
