# mcp

Model Context Protocol (MCP) server and live browser bridge for Event Model Diagrams. This directory is its **own git repository** — clone it into the diagram maker's `modules/mcp/` (the parent repo ignores `modules/`).

## Features

- **Zero external dependencies** — runs directly on Node.js (`v20+`).
- **Offline board inspection** — pass `filePath` to report tools (`get_ast`, `get_board_html`, `list_workflows`, `list_slices`, `list_users`, `list_services`, `list_cards`, `list_joins`, `get_property_flow`, `export_ast`) to inspect any `.emd` or `.emd.html` file on disk without opening a browser.
- **Live browser / Electron bridge** — when enabled in Settings (**Modules → MCP Bridge**), `module.js` connects to `ws://127.0.0.1:4789/ws` so MCP clients can drive view preferences, hover locks, RMO history replayer, connector reveal scrolling, and `modules/edit` mutations live (`edit_add_slice` supports 2-slice split-gear `pro` units; `edit_set_joins` enforces single-SVC EVTs per RMO).
- **EMD.md compiler** — `compile_emd` compiles `EMD.md` markdown into standalone `.emd.html` via `../../diagram/compile.js`.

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
