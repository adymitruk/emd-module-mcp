# mcp

Model Context Protocol (MCP) server and live browser bridge for Event Model Diagrams. This directory is its **own git repository** — clone it into the diagram maker's `modules/mcp/` (the parent repo ignores `modules/`).

## Features

- **Zero external dependencies** — runs directly on Node.js (`v20+`).
- **Optional module integrations**:
  - **Base** (no optional modules required): read/inspect tools (`get_ast`, `list_*`, `get_property_flow`, view preferences, hover locks, `compile_emd`, `export_ast`).
  - **+Edit** (`optionalDependencies: ["edit"]`): unlocks live `edit_*` tools (`edit_add_slice`, `edit_add_card`, `edit_update_card`, `edit_set_joins`, `edit_add_map`, etc.).
  - **+Analyzer** (`optionalDependencies: ["analyzer"]`): unlocks `analyze_board` for checking Information Correctness violations.
  - Emits `notifications/tools/list_changed` automatically when connected boards enable or disable modules.
- **Offline board inspection** — pass `filePath` to report tools (`get_ast`, `get_board_html`, `list_workflows`, `list_slices`, `list_users`, `list_services`, `list_cards`, `list_joins`, `get_property_flow`, `export_ast`, `analyze_board`) to inspect any `.emd` or `.emd.html` file on disk without opening a browser.
- **Live browser / Rust desktop bridge** — when enabled in Settings (**Modules → MCP Bridge**), HTML (`module.js`) or Rust (`emd-desktop`) connects to `ws://127.0.0.1:4789/ws` so Hermes, Antigravity, or other MCP clients drive the live board while you watch.

## One-Command Local Hermes Bridge (Easiest)

Run one command on the machine where Hermes is installed:

```bash
# Works from anywhere (no git clone, no npm account, uses Node or Hermes's bundled Node):
curl -fsSL https://eventmodeling.ai/hermes.sh | bash

# Direct GitHub mirror:
curl -fsSL https://raw.githubusercontent.com/adymitruk/emd-module-mcp/main/hermes.sh | bash

# Or directly from a local checkout:
node /abs/path/to/event-model-diagram-maker/modules/mcp/server.mjs hermes
```

This automatically:
1. Installs and enables the portable **Agent Plugins v1** `eventmodeling` plugin in `~/.hermes/plugins/eventmodeling/` (`plugin.json` + `mcp.json` → `http://127.0.0.1:4789/mcp` + `skills/event-modeling/SKILL.md`).
2. Starts the local loopback bridge (`ws://127.0.0.1:4789/ws`, `POST /mcp`, and OpenAI-compatible `POST /v1/chat/completions` relay to local Hermes — **no `~/.hermes/.env` or CORS edits needed**).
3. Open **`https://eventmodeling.ai`** and click **AI → Connect Hermes** (auto-connects when the bridge is running) and start typing prompts like *"Add workflows for my bike rental"*.

### Export as a Portable Agent Plugin (Hermes / OpenClaw / Codex)

This package ships valid Agent Plugins v1.0.0 files (`plugin.json`, `mcp.json`, `skills/event-modeling/SKILL.md`). To export a standalone portable plugin directory:

```bash
node modules/mcp/scripts/vendor-sync.mjs
node modules/mcp/server.mjs plugin-export ./eventmodeling-plugin
```

## Incorporate Hermes (Manual stdio Config)

1. Configure `~/.hermes/.env` to expose the local API server for the `ai` chat module:

```env
API_SERVER_ENABLED=true
API_SERVER_KEY=change-me-local-dev
# Allow HTML browser boards on your local server origin:
API_SERVER_CORS_ORIGINS=http://127.0.0.1:8123,http://localhost:8123
```

2. Add this MCP server under `mcp_servers` in `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  emd:
    command: "node"
    args:
      - "/abs/path/to/event-model-diagram-maker/modules/mcp/server.mjs"
```

3. Start Hermes (`hermes gateway`) and open your board (HTML with MCP Bridge enabled, or `emd-desktop`). Hermes now gets live read, optional `+Edit`, and optional `+Analyzer` tools.

## Incorporate Antigravity (MCP Client)

Add the server to your Antigravity `mcp_config.json`:

```json
{
  "mcpServers": {
    "emd": {
      "command": "node",
      "args": ["/abs/path/to/event-model-diagram-maker/modules/mcp/server.mjs"]
    }
  }
}
```

## Run (stdio MCP)

```bash
node modules/mcp/server.mjs
```

Example MCP client config:

```json
{
  "mcpServers": {
    "emd": {
      "command": "node",
      "args": ["/path/to/event-model-diagram-maker/modules/mcp/server.mjs"]
    }
  }
}
```

## Architecture: Per-EMD Processes (Work on Multiple EMDs Simultaneously)

Each running EMD project launches its own MCP process rather than a single global daemon:

- When default port `4789` is already in use by another project (e.g., Hermes or a second IDE session), `server.mjs` automatically falls back to a free ephemeral port (`port: 0`) and writes a session descriptor to `~/.config/emd/sessions/emd-<pid>.json` (`wsUrl`, `httpMcpUrl`, `project`), removing it on exit.
- Target a specific process from either client:
  - **HTML board**: append `?mcp=ws://127.0.0.1:<port>/ws` (and optional `&mcpToken=<secret>`) to the board URL.
  - **Rust desktop (`emd-desktop`)**: pass `--mcp-url ws://127.0.0.1:<port>/ws`.
- Inside one process, both an HTML browser tab and an `emd-desktop` window can connect simultaneously — use `list_boards` and `select_board` (or pass `boardId` to any live tool) to inspect or target a specific window.
- Every server also exposes **Streamable HTTP** at `POST http://127.0.0.1:<port>/mcp` (run standalone with `node modules/mcp/server.mjs --http --port 4789 --project <name> --token <secret>`).

## Authoring Workflow & Event Modeling Invariants

1. **Event Sourcing Only (Decision Log, Never Pub/Sub):**
   - Models built via MCP represent **strictly Event Sourced** systems. `EVT`s are entries in an append-only database transaction log capturing **new decisions / external facts ONLY** — never pub/sub notifications ("publishing information") or fat DTOs.
   - **Mandatory Event Vetting Gate (Deletion Test):** Before keeping any `EVT`, verify: (a) removing any property already recorded on an earlier `EVT` in that `SVC` (same entity or foreign entity ID), any implied status (`status`, `paid`, `completed`), or any calculated aggregate (`total`, `count`, `balance`) does not lose state (if removable, drop it via `evtProps` and compute/join in `RMO`); and (b) removing the whole `EVT` *would* make a difference (if everything in it is derivable from prior events, delete the `EVT`).
2. **Mandatory Event-Sourced Construction Log & History Scrubber:**
   - Every board created or edited with MCP (`create_board`, `open_board`, `add_*`, `edit_*`, `compile_emd`, `save_board`) records an **event-sourced build log** (`#emd-events` in `.emd.html` plus `viewerUrl` `#events-gz=` links) so you can always scrub history to inspect step-by-step how the EMD was constructed.
   - Call `create_board` (`{ filePath, title, users, services, workflows }`) to start an event-sourced board session (with optional `open_board` to load an existing file), and persist with `save_board`.
3. **Connect & build workflows / slices cleanly:**
   - Declare workflows upfront with `edit_add_workflow` (returns `wflIndex` and `appliedCursor`) or per workflow as you go; omitting `at` on `add_command_slice`, `add_read_model_slice`, and `add_processor_unit` automatically appends after the workflow's last slice without overlapping spans.
   - Out-of-range `wflIndex` throws loudly; passing `strict: true` rejects an already-occupied `at` unless `insert: true` is specified.
   - All authoring mutations return `appliedCursor`; pass `waitForCursor` to subsequent read calls when synchronizing across async live browser clients.
   - Pass separate `comProps` and minimal 3NF `evtProps` so COM inputs/calculations never pollute `EVT`s. Macros also accept `screenFields`, `screenAreas`, `wire`, `collections`, `maps`, `gwt`, and `proProps` (white-card data-introducing PRO with split gear below).
4. **Canonical joins (`EVT -> RMO`, `RMO -> SCR`, `ERR -> SCR` only):**
   - Joins must flow strictly left -> right (`from.slc < to.slc`). Within-slice connectors (`SCR->COM`, `COM->EVT`, `RMO->SCR`, `RMO->PRO`, `PRO->COM`) are implicit and rejected by `edit_add_join` / `edit_set_joins`.
   - RMOs may project EVTs from only **one** `SVC` lane; use `add_processor_unit` to cross services. Never add a same-service `PRO` that emits no new decision.
5. **Verify & Persist:**
   - Call `analyze_board` (`emd://skill/event-modeling`, `emd://rules/event-modeling`) to audit **both** Information Correctness (`unsourced-*-value`, `backward-join`, `multi-svc-rmo`, `dangling-join`) **and** Event Sourcing 3NF vetting (`redundant-evt-property`, `derivable-evt-property`, `redundant-derived-evt`) until `issueCount === 0`.
   - Call `save_board` (or `export_events`) to write the event stream and rendered board back to `.emd.html` with its shareable `#events-gz=` history-scrubber `viewerUrl`.

## Optional Module Capabilities

- **Base (always available)**: `list_boards`, `select_board`, `list_events`, `export_events`, `list_branches`, `get_ast`, `list_*`, `get_property_flow`, view preferences, hover locks, `create_board`, `save_board`, `compile_emd`, MCP Resources (`emd://rules/event-modeling`, `emd://board/current/*`), and Prompts.
- **`+Edit`** (`optionalDependencies: ["edit"]`): unlocks `edit_*` mutations (with optional `expectedCursor` optimistic concurrency guard), `seek_history`, `fork_branch`, `switch_branch`, `undo`, `redo`, and atomic domain macros (`add_command_slice`, `add_read_model_slice`, `add_processor_unit`).
- **`+Analyzer`** (`optionalDependencies: ["analyzer"]`): unlocks `analyze_board` for Information Correctness diagnostics.

CLI flags & environment variables:
- `--port <n>` / `EMD_MCP_PORT` — bind explicit port (default `4789` with automatic free-port fallback when unset)
- `--http` / `EMD_MCP_HTTP=1` — run foreground Streamable HTTP + WS bridge server
- `--project <name>` / `EMD_PROJECT` — project label in `/health` and session file
- `--token <secret>` / `EMD_MCP_TOKEN` — require `Authorization: Bearer <secret>` / `?token=<secret>`
- `--allow-origin <origins>` / `EMD_MCP_ALLOW_ORIGINS` — comma-separated web origins allowed (e.g. `https://eventmodeling.org`)
- `--no-bridge` / `EMD_MCP_NO_BRIDGE=1` — disable HTTP/WS bridge (stdio offline mode only)

## Test

```bash
node --test modules/mcp/test.mjs
```
