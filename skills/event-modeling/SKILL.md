---
name: event-modeling
description: Author, inspect, analyze, and iterate on live Event Modeling diagrams on eventmodeling.ai or local EMD files via the emd MCP server using strict Event Sourcing 3NF and Information Correctness rules.
---

# Event Modeling & Event Sourcing Skill (`emd`)

Use this skill whenever the user asks to create, edit, review, or explain an Event Model Diagram (workflows, swim lanes, screens, commands, events, read models, processors, GWTs, or Information Correctness) on `eventmodeling.ai` or local `.emd` / `.emd.html` files.

## 1. Check the Connected Board First

1. Call `list_boards` and `list_workflows` / `get_ast` to see the live connected `eventmodeling.ai` canvas (or call `create_board` / `open_board` if working offline on a file).
2. Always work incrementally with the atomic MCP mutations so every change streams live onto the user's canvas and stays scrubbable in event-sourced history:
   - Board setup: `edit_set_board_title`, `edit_add_user`, `edit_add_service`, `edit_add_workflow`
   - Command (state change) slices: `add_command_slice`
   - Read Model (state view) slices: `add_read_model_slice`
   - Automation / cross-service processors: `add_processor_unit`
   - Cross-slice data flow: `edit_add_join` / `edit_set_joins`
   - Property mappings & specs: `edit_add_map`, `edit_add_gwt`
3. After edits, always call `analyze_board` and fix every reported issue until `issueCount === 0`.

## 2. Core Event Modeling & Event Sourcing Rules

1. **Event Sourcing ONLY (Database Transaction Log, Never Pub/Sub):**
   - `EVT`s are append-only transaction-log entries capturing **new decisions or external facts only** — never fat pub/sub DTOs that copy prior state.
2. **Mandatory Event Vetting Gate (Deletion Test):**
   - **Property Deletion Test:** Before placing a property on an `EVT`, check whether it is already recorded on an earlier `EVT` in that `SVC` (same entity or referenced foreign ID), is a calculated aggregate (`total`, `subtotal`, `count`, `balance`), or is an implied flag (`status`, `paid`, `completed`, `active`). If removable without losing state reconstruction, strip it from `evtProps` (keep `comProps` separate from `evtProps`). Keep only the join ID; compute and join in `RMO`s via `MAP`.
   - **Event Deletion Test:** If removing an entire `EVT` makes no difference to reconstructing complete state (for example deterministic derived outcomes like `Timer Expired` or `Threshold Reached`), do not emit that `EVT` — project it in an `RMO`.
3. **3NF Commands/Events vs. Denormalized Read Models:**
   - `COM -> EVT`: 1-to-1 within one slice (paired `ERR` only on domain validation rejection). Never leak secrets (like `password`) into `EVT`.
   - `RMO`: Denormalized for the view, projecting `EVT`s from **one `SVC` lane only** (`from.slc < to.slc`). Keep a lookup collection when joining foreign entity IDs.
   - `PRO`: Locked 2-slice automation unit (`RMO "TODO: <Name>"` -> split gear -> `COM -> EVT`). Never name a processor RMO `"Pending ..."`; always use `"TODO: <Name>"`. Use `PRO` to cross `SVC` lanes or call external systems (external failures like card declined are regular `EVT`s, not `ERR`s).
   - `SCR`: Show human-visible UX captions and values using `screenFields` / `wire`, never internal database IDs unless user-facing (e.g. invoice/PO number), and never put data in `card.props` on a `SCR`.
4. **Canonical Joins Only:**
   - Only cross-slice `EVT -> RMO`, `RMO -> SCR`, and `ERR -> SCR` flowing strictly left to right (`from.slc < to.slc`). Within-slice links (`SCR->COM`, `COM->EVT`, `RMO->SCR`, `RMO->PRO`, `PRO->COM`) are implicit and never passed to `edit_add_join`.

## 3. Incremental Workflow Rhythm

When a user builds a model step-by-step (e.g., *"add workflows for my bike rental"*, *"add the admin setup slices"*, *"add the first customer slices"*):
1. Start by adding the requested `USR` lanes, `SVC` lanes, and `WFL` workflow goals (`edit_add_workflow`).
2. Add slices into the requested `wflIndex` (omit `at` to append cleanly to that workflow).
3. Wire `EVT -> RMO` and `RMO -> SCR` joins (`edit_add_join`) as soon as source and target slices exist.
4. Run `analyze_board`, resolve any issues, and reply concisely summarizing what was added on the canvas.
