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

## Incorporate Hermes (Local Machine)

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

Environment variables:
- `EMD_MCP_PORT` — WebSocket bridge port (default `4789`)
- `EMD_MCP_NO_BRIDGE=1` — disable the WebSocket bridge (stdio offline mode only)

## Test

```bash
node --test modules/mcp/test.mjs
```
