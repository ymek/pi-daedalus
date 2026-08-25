# Developer Board

The Developer Board is Pi Developer Packages’ in-terminal projection of durable message/task intent. It works with or without `/goal`. It does not replace native pi-subagents FleetView, run receipts, transcripts, steering, stop/resume, handoffs, leases, or supervisor authority. Missions remain disabled in the lean default profile.

## Open and inspect

Normal work uses Conductor; the remaining commands are compatibility/recovery surfaces:

```text
/conductor <task>
/conductor status|queued|pause|resume|clear|fleet
/conductor add --paths=<globs> <task>
/conductor idea --paths=<globs> <text>
/developer-board open|status|list|show|hide|toggle|focus|refresh
/developer-queue prompt|steer|follow-up|task|idea <summary>
```

Agents use the `developer_board` tool with `status`, `list`, `enqueue`, `attempt`, or `reconcile`. Enqueue requires a stable request ID; replaying identical intent is idempotent and conflicting reuse is rejected. `attempt` is restricted to `prompt`, `steer`, and `follow-up`; tasks, ideas, and control remain parent/native intent. `control` requires an explicit target and a real TUI/RPC user confirmation—the caller-supplied boolean is not trusted. Retrying delivery-uncertain work likewise opens confirmation with duplicate-risk copy.

## Six stable modes

| Stable ID | Friendly label | Meaning |
| --- | --- | --- |
| `prompt` | Ask now | Normal immediate user/agent intent. |
| `steer` | Guide current turn | Guidance intended for the current active turn boundary. |
| `follow-up` | After current work | Work held until current activity finishes. |
| `task` | Track as work | Required tracked work eligible for dependency readiness. |
| `idea` | Save for later | Non-immediate backlog intent. |
| `control` | Pause or stop | Explicit non-additive control intent; requires target and confirmation. |

Stable IDs persist. Friendly labels may evolve. Unknown future IDs must render as `Other message (<id>)` rather than being discarded or reinterpreted.

## Durable semantics

The canonical schema-v1 ledger is repository- and Pi-session-scoped under `.pi/developer/sessions/<session-key>/ledger.json`. Writes use a per-session lock, revisioned full-state validation, temporary-file write, and atomic rename. Unreadable/invalid ledger bytes are preserved; reads surface a blocked corruption record and mutations refuse to overwrite it.

Item states:

- `queued` — intent is durably persisted and may be eligible;
- `dispatching` — dispatch intent was persisted before the local Pi API call;
- `attempted` — the local Pi API accepted the attempt; recipient delivery/processing is not proven;
- `delivery-uncertain` — the process may have died during/after dispatch; retry may duplicate;
- `promoted` — a dependency-ready tracked task was atomically transferred into the canonical `/develop`/`/goal` directive and is no longer independently dispatchable;
- `acknowledged` — an explicit operator/local reconciliation note exists;
- `handled` — required work has explicit handled/proven disposition;
- `cancelled` — explicitly cancelled;
- `blocked` — corruption, dependency, authority, or policy prevents progress.

Pi cannot atomically commit local filesystem state with downstream message processing. Therefore the package provides **at-least-once dispatch attempts**, never exactly-once delivery. Automatic restart recovery maps every `dispatching` item to `delivery-uncertain`. Retry is explicit and carries a duplicate-risk reason.

Required simulated crash boundaries are: before intent persistence, after intent persistence, before dispatch, after dispatch/before local receipt, after receipt/before terminal transition, and restart recovery.

## Dependencies and progress

Task dependencies form an explicit DAG. `/develop queued` explicitly promotes all currently dependency-ready `task` items into one new canonical goal, preserving their stable queue IDs as required checklist IDs. Promotion is atomic and never auto-launches from a background scheduler; if a goal is already nonterminal, promotion refuses replacement. Goal achievement reconciles matching promoted receipts to `handled`. Missing references, self-dependencies, duplicate IDs/edges, and cycles are rejected. Only `queued` items whose dependencies are `acknowledged` or `handled` appear as **Ready now**. The scheduler computes readiness and blocker explanations only; the parent still launches work through native pi-subagents.

Outside a goal, durable task statuses and readiness remain visible but proof totals/percentages are unavailable; even `handled` ledger intent is not canonical implementation proof. A goal-backed view uses only current-revision `PROVEN` MUST checklist items. No required goal tasks means proof metrics are unavailable, never 100%. Even when all tasks are proven, validation, independent review, and final checking may remain. Canonical goal/controller terminal gates—not the percentage—decide completion.

## Responsive terminal UX

Only public APIs from installed `@earendil-works/pi-coding-agent@0.84.2` and `@earendil-works/pi-tui` are used.

On an interactive TUI at **120 or more columns and 20 or more rows**, session start creates exactly one persistent, opaque, approximately 26%-wide, full-height `right-center` overlay. It is non-capturing by default and deliberately **covers the transcript's rightmost cells**; Pi's public TUI API does not reserve or reflow a true split pane. This provides the requested tmux-like projection without spawning a terminal multiplexer, watcher, polling process, or second control plane.

The upper half is `MISSION CONTROL`: repository and branch identity, worktree count, dirty-file count, current-revision task percentage, goal phase/revisions, task rows, durable tracked steering/follow-up totals, quality gates, named agent ownership, and the last successful refresh time. Before the first durable read completes it renders one truthful `LOADING STATE` rather than also claiming no goal. At the minimum supported 120×20 size, the queue, quality, ownership, selected task, and an explicit hidden-detail count remain visible. Git metadata probes start concurrently through asynchronous child processes and never block the TUI event loop. The lower half is `AGENT COMMS`, with a centered `orchestrator ↔ subagent feed` subheader: each native subagent's explicitly labeled lifecycle percentage, execution/recovery/handoff state, Conductor↔subagent supervisor requests, native completion/handoff receipts, and bounded warning/error notifications. Percentages describe known lifecycle stages—not unverifiable semantic completion.

The panel uses centered section headers and key summaries, left-aligned operational status/tracker rows, theme-native accent/success/warning/error colors, Unicode rails and progress bars, and an event-stepped pulse animation. A returned native handoff is labeled 90%; only an explicitly accepted handoff is 100%. A retry-cap-exhausted terminal lane remains an error/attention item at 0% and is never presented as a returned handoff. Failed and retry-planned lanes must restart into a nonfailed running state before acceptance; they cannot jump directly to 100%. Lifecycle updates are reconciled by native run ID and event time; an older start/control event cannot regress a terminal result. Once the durable lane records an accepted or terminal state, matching transient progress and stale notices are retired. When the fleet exceeds the available rows, failed/attention agents are retained and rendered ahead of routine agents; a bounded “more agents” row then preserves space for the centered communication subheader and at least the highest-priority current failure, notification, or handoff ahead of routine lifecycle chatter. Priority retention is enforced both when the bounded activity set is built and when visible rows are selected, so a burst of routine starts cannot evict actionable communication. Out-of-order duplicate control notices are reconciled independently per native run, preserving simultaneous multi-agent communication. Animation advances only when real goal, queue, native-agent, or communication events arrive; there is no timer, filesystem watcher, polling loop, or model wakeup. Goal gates, durable queue mutations, and Conductor/native lane transitions publish UI-only refresh events.

`/developer-board show`, `hide`, `toggle`, `focus`, and `refresh` control only that persistent, read-only projection. `focus` enables its local `j/k`, `r`, and Escape controls; Escape **unfocuses** the persistent overlay rather than destroying it. These actions never launch, retry, stop, resume, release leases, repair state, or manage native runs. The existing `/developer-board open` remains the focused board with `↑/↓`/`j/k`, Enter, `n`, `o`, `r`, and Escape controls.

- **Wide TUI (≥120×20):** exactly one automatic persistent right dashboard plus the existing compact footer/widget.
- **Narrow TUI:** no persistent dashboard; `/developer-board open` retains the focused/compact behavior.
- **Focused/compact text board:** centered title, summary, group headers, and controls; left-aligned task/status rows; a live 90%-of-terminal height bound that keeps the selected row and optional details visible, with explicit above/below omission summaries. Unicode filter input is accepted and backspace removes one grapheme rather than corrupting multi-code-point text.
- **Very narrow (<36 columns), Print, JSON, and RPC:** bounded text or structured output only; zero width/height returns no rows, and persistent `custom()` UI is never invoked.

The portable keybinding profile maps `Enter` and `Ctrl+Shift+Enter` to `tui.input.submit`. While Pi is working, submission uses Pi's native steering queue and remains visible in Pi's built-in queued-message display. `Shift+Enter` and `Ctrl+J` insert a multiline newline. Mission Control separately reports the durable Developer Queue's tracked steering/follow-up items. Terminals must report modified Enter combinations distinctly (Kitty keyboard protocol or equivalent). The non-agent startup reconciler applies profile/keybinding changes with package installation disabled and preserves the active package-authority list exactly; if bytes change during reload, it explicitly requests one additional `/reload`.

Pi resolves an `overlayOptions` callback when it creates an overlay, rather than dynamically changing its anchor/layout later. The persistent dashboard therefore has a fixed right anchor; its public `visible(width,height)` policy responds to terminal dimensions. Filter text uses Pi TUI’s Kitty printable-key decoder as well as ordinary Unicode terminal input.

The dashboard reads the session-owned goal snapshot/checklist, persisted checklist lanes, the durable task ledger, Git branch/worktree metadata through inspection-only `rev-parse`, `branch`, `worktree list`, and `status` calls, bounded Conductor activity entries, and native pi-subagents lifecycle/control events. It performs no Git mutation or publication. It displays supervisor requests and notifications but never replies, launches, retries, or changes agent control from the passive panel. `/conductor <task or multi-task directive>` is the recommended entry point for executable work; it routes into the one canonical `/goal` state machine, not another loop. Snapshot and checklist reads are eventually consistent, so revisions and refresh time are displayed rather than claiming an atomic cross-store view. No owned goal, unavailable goal state, a canonical goal with `status: blocked`, and blocked/corrupt ledger state are labeled distinctly as `NO ACTIVE GOAL`, `STATE UNAVAILABLE`, `GOAL BLOCKED`, and `STATE BLOCKED`, respectively. Canonical goal blocks use a `Goal blocked` row; ledger/recovery blocks use a separate `Task state blocked` row. Corruption remains blocked for explicit recovery and is never repaired or reset by this UI. Every state has text labels and does not rely on color alone.

## Payload minimization

The board and task ledger use a versioned default-deny payload projection. Allowed bounded fields are summary, target, allowed paths, acceptance notes, provenance, and confirmation. Unknown fields are dropped. Common bearer/API-key/token patterns are redacted. Raw credentials, full history/prompts, provider response bodies, unrelated queue contents, and cross-lane payloads are excluded. Compact UI shows summary/reference data only.

Conductor shares this ledger when no canonical goal is owned and exposes queue list/enqueue/reconcile actions; with a goal it continues to project the canonical checklist. Agent-callable or retry-derived terminal events carrying a failure class emit error notifications, never successful-handoff activity, and failed/retry-exhausted terminal lanes cannot transition to accepted. Conductor derives attention counts from persisted failed/attention/terminal-failure lanes, binds native listeners on every session cycle, keys live runs by native run ID, and rejects mismatched delayed run events, so reload, recovery, and relaunch cannot leave stale transient counts or corrupt a replacement run. Both surfaces remain projections, not executors.

State, goal, and preference locks use complete ownership-token records staged under unique names and atomically hard-linked into the fixed lock path, so a crash during creation cannot expose an incomplete live lock. A recorded lock is reclaimed only when its lease is stale **and its process is no longer alive**; stale age alone never evicts a paused live owner. Dead-owner takeover uses an atomic rename to a unique tombstone, release verifies the current token before removal, and stale malformed ownerless lock directories are fenced and reclaimed.

See `policies/work-safe-payload.json`, `schemas/work-safe-payload.schema.json`, `schemas/task-manager.schema.json`, `extensions/shared/file-lock.ts`, and `test/task-manager.test.mts`.
