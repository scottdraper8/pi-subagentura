---
title: "Sub-agent Layouts"
keywords:
  [
    layouts,
    presets,
    panes,
    tmux,
    multiplexer,
    supervisor,
    viewers,
    subagent-layout,
  ]
---

# Sub-agent layouts

A sub-agent layout arranges the panes of interactive sub-agents around the
pane Pi runs in. When agents start, the layout gives them free slots. Agents
beyond the visible cap are parked out of view, and the layout refills slots as
agents settle or close. When the work ends, the layout restores the original
arrangement. You can choose which agents are visible with
`/subagent-layout` or from the `/subagents` overlay.

Layouts are **off by default**. With the layout off, launches, tool
descriptions, status output, and files are the same as without the feature:
no layout controller is created, the layout state file is not written, and
`subagent_interactive` creates panes exactly as before.

Only the root Pi session manages a layout, and only the region of its own host
pane. Child Pi sessions and in-process sub-agent sessions never manage one,
and panes created by managed children are never moved.

## Turn a layout on

For the current session:

```text
/subagent-layout use main-stack
```

For one run, with the launch flag:

```bash
pi --subagentura-layout grid
```

Persistently, in `~/.pi/agent/settings-extensions.json`:

```json
{
  "pi-subagentura": {
    "layout": "main-stack"
  }
}
```

`/subagent-layout use off` turns the layout off again. Pi must run inside a
supported multiplexer pane; see [Backend support](#backend-support).

## Built-in presets

| Preset         | Arrangement                                         | Maximum visible agents |
| -------------- | --------------------------------------------------- | ---------------------: |
| `main-stack`   | Pi on the left (60%), agents stacked on the right   |                      3 |
| `grid`         | Pi on the left (50%), agents in a grid on the right |                      4 |
| `focus`        | Pi on the left (50%), one agent on the right        |                      1 |
| `bottom-strip` | Pi on top (65%), agents in a row below              |                      3 |

Every built-in preset parks overflow agents and uses a minimum agent cell of
30 columns by 6 rows. When the host pane is too small for the preset's
slots, the layout uses fewer slots.

## Settings

| Setting                  | Values                         | Default        | Scope                                       |
| ------------------------ | ------------------------------ | -------------- | ------------------------------------------- |
| `layout`                 | `off` or a preset id           | `off`          | Project and global                          |
| `layout-max-visible`     | `1`-`12`; empty means unset    | Preset maximum | Project and global                          |
| `layout-placement`       | `newest`, `oldest`             | `newest`       | Project and global                          |
| `layout-restore`         | `on-idle`, `on-close`, `never` | `on-idle`      | Project and global                          |
| `layout-workflow-agents` | `off`, `live`, `viewer`        | `off`          | Project and global; `viewer` is global-only |
| `layout-viewers`         | `off`, `in-process`, `all`     | `off`          | Global only                                 |
| `layout-focus`           | `keep`, `follow`               | `keep`         | Global only                                 |

- `layout-max-visible` caps the visible agents. The effective cap is the
  smallest of this setting, the preset's maximum, and the number of cells that
  fit the host pane. Viewers count against the cap.
- `layout-placement` breaks priority ties: `newest` prefers recently started
  agents, `oldest` prefers earlier ones.
- `layout-restore` chooses when the original arrangement returns; see
  [Restore](#restore).
- `layout-workflow-agents` controls process-backed workflow agents: `off`
  leaves them unmanaged, `live` places their panes in the layout below every
  standalone agent, and `viewer` opens read-only viewers for them.
- `layout-viewers` allows read-only viewer panes for work that has no pane;
  see [Read-only viewers](#read-only-viewers).
- `layout-focus=follow` moves focus to an agent when you promote it
  explicitly. The layout never moves focus on its own.

The settings live in the same files as the other pi-subagentura settings:
`~/.pi/agent/settings-extensions.json` (global) and
`<session-cwd>/.pi/settings-extensions.json` (project). A project value for a
global-only setting, or `layout-workflow-agents: "viewer"` in a project file,
is reported and ignored, so a checked-out repository cannot open viewer panes
or move focus. An empty value counts as unset in every scope. Invalid values
are skipped and logged to the debug log without their contents. When a root
session starts with a `layout` flag or value other than `off`, each ignored
value is also shown once as a TUI warning; later re-reads only log.

Precedence, highest first:

1. the `--subagentura-layout <id|off>` launch flag (`layout` only);
2. runtime overrides set by `/subagent-layout` or the overlay;
3. the project file;
4. the global file;
5. the default.

A flag value that is neither `off` nor preset-id syntax, or an id that names
no known preset, turns layouts off for the run instead of falling back to a
persisted preset; the reason is shown as one TUI warning when the root session
starts, and written to the debug log. Runtime overrides
apply to the current session. They
survive reload and resume, and are cleared on startup, `new`, and `fork`.
Settings are read again on every poller tick, so edits to the settings files
take effect without restarting Pi.

## Custom presets

Preset files are read from `<agentDir>/subagentura-layouts.json` (global;
normally `~/.pi/agent/subagentura-layouts.json`) and
`<session-cwd>/.pi/subagentura-layouts.json` (project):

```json
{
  "schemaVersion": 1,
  "presets": [
    {
      "id": "wide-review",
      "label": "Wide review",
      "main": { "position": "left", "size": 55 },
      "agents": {
        "arrangement": "grid",
        "maxVisible": 4,
        "minCols": 40,
        "minRows": 8
      },
      "overflow": "park",
      "focus": { "zoomPromoted": false }
    }
  ]
}
```

| Field                | Rules                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `id`                 | Required. `^[a-z][a-z0-9-]{0,47}$`. The built-in ids and `off` are reserved.                                  |
| `label`              | Optional; defaults to the id. Up to 64 characters, no control, zero-width, or bidirectional characters.       |
| `main.position`      | Required. `left`, `right`, `top`, or `bottom`: where the Pi pane sits.                                        |
| `main.size`          | Required. Integer percentage of the region for the Pi pane, 20-85.                                            |
| `agents.arrangement` | Required. `stack` (one column), `row` (one row), `grid`, or `single` (one agent).                             |
| `agents.maxVisible`  | Required. Integer 1-12.                                                                                       |
| `agents.minCols`     | Optional, default 30. Integer 10-200: the narrowest agent cell before the layout uses fewer slots.            |
| `agents.minRows`     | Optional, default 6. Integer 3-100.                                                                           |
| `overflow`           | Optional. Only `park` is accepted.                                                                            |
| `focus.zoomPromoted` | Optional, default `false`. Zoom an agent when you promote it, on backends that support zoom.                  |
| `native`             | Optional. Up to 16 entries mapping a backend name to that backend's own layout name (at most 128 characters). |

Unknown properties are rejected. No current backend applies `native` hints:
tmux applies the compiled geometry directly, and the other backends advertise
no native layouts.

Limits and file checks:

- A file larger than 64 KiB, or with more than 32 presets, is skipped.
- A file that is a symbolic link, not a regular file, not owned by the current
  user, or writable by other users is skipped. A preset file managed through
  a symlink (for example by a dotfiles manager) is therefore not read; copy
  it instead.
- A file whose top level is not exactly `schemaVersion: 1` plus a `presets`
  array is skipped. Within a valid file, each invalid preset, and each
  repeated id, is skipped on its own.
- Problems are written to the debug log and shown by
  `/subagent-layout reload-presets`. Reports name the scope, the preset's
  position, and closed validation codes such as `out-of-range at main.size`;
  they never include file contents.

When the same id is defined more than once, the first definition wins in
this order: built-ins, project file, global file, registered presets. Built-in
ids cannot be redefined. `/subagent-layout presets` lists every preset with its
source. Preset files are read whenever settings are resolved;
`/subagent-layout reload-presets` re-reads them immediately and reports
problems.

### Registering presets from another extension

`registerSubagentLayoutPreset(definition)`, exported from the package root,
validates a preset with the same rules and returns a function that removes
it. An invalid or reserved definition throws `LayoutPresetRegistrationError`,
also exported from the package root; its message and its `errors` array
(`{ code, field }` entries) carry validation codes and field names only. Up to 128 presets can be
registered in one process.

```ts
import { registerSubagentLayoutPreset } from "pi-subagentura";

const unregister = registerSubagentLayoutPreset({
  id: "review-pair",
  main: { position: "left", size: 50 },
  agents: { arrangement: "stack", maxVisible: 2 },
});
```

An extension that should not import the package can use Pi's event bus
instead. Emit on `pi-subagentura:layout-preset`:

- `{ preset }` or `{ action: "register", preset }` registers a preset;
- `{ action: "unregister", id }` removes a preset that the same bus
  registered.

Add `reply: (result) => ...` to receive `{ ok: true, id }` or
`{ ok: false, errors }`. Each bus holds one registration per id; emitting a
different definition for the same id replaces it. After pi-subagentura
attaches its listener it emits `pi-subagentura:layout-preset-ready`, so an
extension that loaded earlier can emit its presets again.

## `/subagent-layout`

`/subagent-layout` with no arguments shows the status. Subcommands:

| Subcommand                                            | Effect                                                                                                    |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `status`                                              | Preset, cap, mode, degradations, the source of each setting, up to 12 agents with badges, recent notices  |
| `presets`                                             | List presets with their source and maximum; `*` marks the active one                                      |
| `reload-presets`                                      | Re-read the preset files and report problems                                                              |
| `use <preset\|off> [--save global\|project]`          | Set the layout for this session; `off` turns it off                                                       |
| `cap <1-12\|default> [--save global\|project]`        | Set the visible cap; `default` clears it so the preset's maximum applies                                  |
| `placement <newest\|oldest> [--save global\|project]` | Set the tie-break order                                                                                   |
| `promote <agent> [slot]`                              | Show an agent, optionally in slot 1-12; the lowest-priority unpinned agent is parked when the cap is full |
| `swap <agent> <agent>`                                | Swap two visible agents, or show a parked agent in a visible agent's slot                                 |
| `pin <agent>` / `unpin <agent>`                       | Keep an agent visible; pins cannot exceed the cap                                                         |
| `park <agent>`                                        | Hide an agent; it stays hidden until you show it again                                                    |
| `restore`                                             | Park every visible agent and restore the original arrangement, even after manual changes                  |
| `resume`                                              | Manage the layout again after manual changes or suspension                                                |

Setting subcommands apply a runtime override for the current session.
`--save global` or `--save project` also writes the value to that settings
file. `--save` refuses to write a settings file it cannot read or parse, and
warns when a project value will win over a value saved globally. `cap default --save` writes an
empty value, which every scope reads as unset. When the launch flag is set,
`use` stores the override but reports that the flag wins for this run.

`use off` makes one final attempt to park the managed agents and restore the
original arrangement. It skips the restore, with a notice, when you changed
the arrangement by hand.

Agents are addressed by their exact id, an 8- or 16-character hex id prefix,
or their exact name. Put names that contain spaces in double quotes. A token
that matches several agents is refused with the matches listed. Viewers are
addressed by their key: `viewer-ip-<job id>` (in-process job),
`viewer-wf-<workflow id>` (workflow), and `viewer-ar-<agent id>` (agent
artifacts). Argument completion offers subcommands, preset ids, cap values,
and agent names, id prefixes, and viewer keys.

The command is registered only in root sessions. There is no LLM tool for
layouts.

## Supervisor overlay

While a layout is active, the `/subagents` overlay (`Ctrl+Alt+A`) adds these
keys. In child sessions and while layouts are off, the keys do nothing.

| Key        | Action                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------- |
| `p`        | Promote the selected agent; on an in-process job or workflow row, open its viewer (see below) |
| `z`        | Park the selected agent                                                                       |
| `i`        | Pin or unpin the selected agent                                                               |
| `w`        | Mark the selected row for a swap; `w` on a second row swaps them, on the same row clears      |
| `L`        | Switch to the next preset (built-ins first, then others by id)                                |
| `+` or `=` | Raise the cap by one, up to the preset maximum and what fits the host pane                    |
| `-`        | Lower the cap by one                                                                          |

Rows show `[slot N]`, `[parked]`, `[pinned]`, and `[viewer]` badges, and
`[swap]` on a row marked with `w`. The footer shows the preset, cap, mode, and
any degradations, plus up to three distinct notices from the last 60 seconds.

On an in-process job or workflow row that is not in the layout, `p` opens a
read-only viewer for it when viewers are allowed. A new viewer that does not
fit under the cap is parked; press `p` again to promote it. Preset and cap
changes made from the overlay are session overrides, like the command's.

## How the layout adapts

### Priority and the cap

When there are more agents than visible slots, agents are ranked:

1. pinned agents;
2. the agent pane you are working in (tmux: the active pane of the active
   window in an attached session);
3. agents you promoted;
4. agents launched with `background: false`;
5. running standalone agents, then settled standalone agents;
6. running process-backed workflow agents (with `layout-workflow-agents=live`),
   then settled ones;
7. viewers.

Ties go to visible agents first, then by `layout-placement`. A running agent
that is waiting for a slot replaces a settled agent that is neither pinned nor
promoted. Overflow agents are parked, never closed. An agent stays visible for
at least 5 seconds before the layout parks it automatically, and status
changes count after 200 ms.

An agent launched with `background: true` starts parked, and only you can
promote it. With `background` omitted, the layout decides. While a layout is
active, the `subagent_interactive` tool description tells the model this.

### Restore

The layout snapshots the original arrangement before its first change in an
episode. The episode ends, and the arrangement is restored, according to
`layout-restore`:

- `on-idle` (default): when every managed agent has been idle or exited for
  60 seconds (pinned agents and the pane you are in keep the episode open),
  or when none remain. Settled agents are parked, not closed, and you can
  promote them again.
- `on-close`: when no managed agent remains.
- `never`: the arrangement is left as it is.

On tmux, while there is no recent snapshot, a new agent starts hidden and
moves into its slot once the snapshot is taken.

### Manual changes

The layout compares the panes it observes with what it last applied.
Differences caused by its own operations, including partially failed ones,
are not counted as user changes. Changes you make are respected:

- Resizing panes switches the host to `manual-geometry`: agents are still
  shown and parked, but sizes are no longer changed.
- Adding an unrelated pane to the region, moving the Pi pane, or zooming
  switches it to `manual`: only explicit commands change the layout, and new
  agents start hidden with a `hidden-manual` notice.
- Moving a managed pane out of the region parks it; moving a parked pane back
  in promotes it.

After a manual change, the automatic restore is skipped with a
`restore-skipped-manual` notice. `/subagent-layout restore` still restores,
and `/subagent-layout resume` returns to normal management. Automatic changes
never move the pane you are working in.

### Failures

A failed backend operation stops its batch, the layout re-reads the panes,
and a `layout-error` notice is shown once per run of failures. After three
consecutive failures the host is suspended and retried with exponential
backoff from 1 second to 60 seconds; `resume` retries immediately. If the
backend refuses the restore, the episode ends with a `restore-unavailable`
notice. Each backend call has a 5-second timeout, and one reconcile applies at
most 32 operations. A launch never fails because of the layout: if a placed
pane cannot be created, the launch retries once without placement.

## Which agents appear

| Agent kind                                 | In the layout                                                        |
| ------------------------------------------ | -------------------------------------------------------------------- |
| Standalone `subagent_interactive` agents   | Live panes                                                           |
| Rehydrated interactive agents              | Live panes, re-adopted from saved layout state                       |
| Process-backed workflow agents             | Unmanaged (`off`), live panes (`live`), or viewers (`viewer`)        |
| In-process async jobs                      | Viewers opened with `p`, when `layout-viewers` allows                |
| Background workflow jobs                   | Progress viewers opened with `p`, when `layout-viewers` allows       |
| Synchronous in-process calls               | Never                                                                |
| Children of managed agents (descendants)   | Never moved; artifact viewers opened with `p` (`layout-viewers=all`) |
| Agents launched from in-process sub-agents | Never managed                                                        |

When the root session manages a child, that child's own interactive children
start hidden unless they are launched with `background: false`. This is
decided at launch and does not change later.

## Backend support

Capabilities are negotiated with the backend; anything a backend does not
support is skipped, and the status shows it as a degradation.

| Backend    | Default support                                                                                                                                                                                                                                                      | Restore    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| tmux       | Full: placement in every direction with sizes, hidden creation in a shared `subagents` window, park, unpark, swap, exact geometry, zoom, focus. Requires a tmux 3.2 server; floating panes (3.7) are handled, and the managed region is the Pi pane's original cell. | Exact      |
| WezTerm    | Placement beside the Pi pane (negotiated directions and size) and observation (geometry when `cli list` reports pane sizes). Parking is implemented but off by default; no hidden creation, unpark, swap, or resize.                                                 | Structural |
| Zellij     | Placement beside the focused pane (right or down, no size) and membership observation when `list-panes` reports pane extents (otherwise no observation or restore). Everything else needs focus changes and is off.                                                  | Structural |
| Herdr      | Placement beside the Pi pane (right or down), hidden creation as unfocused tabs, and membership observation. Parking is implemented but off by default.                                                                                                              | None       |
| cmux       | Placement beside the Pi pane only when the server advertises `surface.split` and `surface.split_off`; after a split that moves focus, focus is returned and placement stays off for that server. Hidden creation as unfocused tabs and membership observation.       | None       |
| Rex        | Placement beside the Pi pane (negotiated sides and ratio); membership observation when the server reports block windows. No hidden creation or other operations.                                                                                                     | None       |
| Herdr Core | None: each child is an independent terminal.                                                                                                                                                                                                                         | None       |
| kitty      | None: kitty places each child with its own current layout.                                                                                                                                                                                                           | None       |

Restore modes:

- **Exact**: the original layout is re-applied, guarded so it runs only when
  the region's panes and their order still match the snapshot.
- **Structural**: the backend gives a closed pane's space back by itself; the
  layout only verifies the region and sends nothing.
- **None**: the backend applies no geometry, so there is nothing to restore
  once the managed panes are gone.

tmux is the only backend whose layout operations are verified against a real
server in this repository's tests; the others are tested against their CLI or
socket contracts. There is no kitty backend; a new backend needs a layout
adapter entry, at minimum one with no capabilities.

## Persistence and session lifecycle

Layout state is stored in `<session-cwd>/.pi/subagentura-layout.json`,
separately from `subagentura-state.json`. The file holds one entry per parent
session with that session's layout state and runtime overrides. Writes take a
project lock and are atomic with mode 0600, and each session changes only its
own entry. The file is capped at 1 MiB and 32 sessions; the least recently
updated other entries are evicted first. A file that is malformed, unreadable,
or written with a different schema version is never overwritten.

- `quit`, `reload`, and `resume` keep the arrangement and the file. The next
  start re-adopts the agents whose panes still exist. On tmux the saved state
  is used only on the same server instance, so a new server that reuses the
  socket and pane ids is not changed.
- `new` and `fork` kill the session's panes first, then restore the original
  arrangement (within 2 seconds) and delete the session's entry. A restore
  that cannot run yet is finished at a later session start, once the work
  that blocked it has settled.
- In-process sub-agent sessions never touch the parent's layout.

## Read-only viewers

A viewer is a layout pane that shows the progress of work without a pane of
its own. Viewers need an active layout and `layout-viewers`:

- `in-process` allows viewers for in-process async jobs (live output, then the
  result) and background workflow jobs (phase, agent records, last message);
- `all` also allows agent artifact viewers (the last 40 lifecycle events and
  the tail of `output.md`) for process-backed workflow agents and
  descendants.

`layout-workflow-agents=viewer` opens an artifact viewer for each
process-backed workflow agent of the session, even without `layout-viewers`.
A session can have at most 8 viewers.

Viewers rank below every live agent, count against the cap, and are never
written to `subagentura-state.json`. There is no command to close a viewer;
close its pane, or let it close by itself. A viewer closes when:

- its pane is killed or the viewer exits;
- its source settles and 60 seconds pass, or the source disappears;
- it never connects within 20 seconds;
- its source cannot be read 5 times in a row;
- the artifact directory is gone or is no longer a directory owned by you;
- an artifact viewer's content stays unchanged for 10 minutes while its agent
  reports running;
- it stops reading its feed for 30 seconds;
- the settings no longer allow it;
- its session ends for any reason, including reload.

A viewer redraws its frame in place, so it does not fill the pane's
scrollback, and it ignores keyboard input.

### Viewer security

In-process output and workflow progress stay in memory. Each session that
opens a viewer gets a feed server on a Unix socket in a new private directory
(mode 0700, owned by you); the socket is mode 0600. Each viewer receives a
one-use 256-bit token through a mode-0600 bootstrap file, which the viewer
deletes after reading it, and is started through a one-use launch wrapper. The
token never appears in arguments, the environment, or shell history. Tokens
are compared in constant time and accepted once. At most 32 connections may
wait to authenticate, and every buffer and frame is bounded.

Text is redacted for secrets before it is cut to size, and a partial word left
at a cut is dropped. Terminal escape sequences, zero-width and bidirectional
formatting characters, and control characters are removed in the parent and
again in the viewer. Redaction is pattern-based and cannot recognize every
secret.

## Limits

- Layouts manage one region per root session and never manage child sessions.
- Only tmux supports parking, swapping, and exact restore by default.
- Viewers and layout operations are verified against a real server only on
  tmux.
- Telemetry records only that `/subagent-layout` ran; preset ids and other
  arguments are never sent. See [telemetry.md](./telemetry.md).

## Testing

`npm run test:tmux` includes the layout adapter, layout launch, and viewer
suites. Each starts tmux servers on generated private `-L` sockets and removes
them afterwards; the viewer suite needs `/bin/sh`. `npm test` covers the
engine, reconciler, presets, configuration, command, and each backend adapter
against simulators and a shared adapter contract kit. `npm run test:property`
includes the layout property suites.
