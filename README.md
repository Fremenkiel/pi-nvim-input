# Inline Neovim input for Pi

A Pi extension that replaces only the input beneath the transcript with a real,
embedded Neovim buffer. Pi still owns the terminal, transcript, agent, sessions,
model selection, and prompt submission. There is no CLI fork or second agent.

## Your existing Neovim setup is not used or changed

The child runs with `--embed -u NONE -i NONE --noplugin -n`, with its own bundled
Lua initialization. Its config, data, state, and cache paths are placed in a
private temporary directory. Swap, persistent undo, shada, backup files,
modelines, and local exrc loading are disabled. Those temporary paths are removed
on orderly shutdown.

The extension does **not** edit `~/.config/nvim`, its symlink target, plugins,
lockfile, shell configuration, or your normal Neovim data directories. It does
not load your normal mappings or plugins. Named registers and undo are native
Neovim but are not persisted between Pi processes.

## Enable

The local source lives at:

```text
~/pi-nvim-input/
```

A small auto-discovered loader can enable it globally:

```ts
// ~/.pi/agent/extensions/nvim-input.ts
export { default } from "/Users/kevinwagner/pi-nvim-input/src/index.ts";
```

Run `/reload` in an existing Pi session, or start a new `pi` process. Submit that
initial `/reload` using your current editor's normal Enter key; once this
extension is active, Enter inserts a newline and Ctrl+S sends.

To try it without a persistent loader:

```sh
pi -e ~/pi-nvim-input/src/index.ts
```

Do not load both a manually specified copy and an auto-discovered copy.

## Interaction

The editor starts in **normal mode**, like Neovim. Each new prompt after sending
also starts in normal mode. Press `i`, `a`, or another native insert command to
begin typing. Restoring/replacing a draft preserves the current editing mode.
Entering insert mode clears the visible Neovim error/message line while retaining
`:messages` history for diagnostics. Use real Neovim editing: motions, counts,
operators, text objects, visual selections, registers, macros, search, undo, redo,
and multiline text.

| Key | Action |
| --- | --- |
| `i` / `a` / `o` | Enter insert mode using native Neovim behavior |
| Enter, in insert mode | Newline |
| Escape | Normal mode; never aborts the agent |
| `:w` then Enter, in normal mode | Send complete prompt; no file is written |
| Ctrl+S | Send complete prompt through Pi's normal submission path |
| Alt+Enter | Send as Pi follow-up; while idle this behaves like normal send |
| Ctrl+Alt+C | Abort agent without treating Escape as an application key |
| Ctrl+Alt+V | Pi's clipboard/file/image paste action |
| Alt+Up / Alt+Down | Previous/next prompt; preserves an unsent draft |
| Tab, in insert mode | Ask Pi's completion provider for commands/paths; insert Tab if no suggestions |
| Tab / Shift+Tab or arrows, with completion open | Choose suggestion |
| Enter, with completion open | Apply suggestion, not send |
| Escape, with completion open | Close suggestions |
| Ctrl+G | Pi's existing external-editor action (optional; not required for this extension) |

Normal Pi application shortcuts for model selection, model cycling, thinking,
tool expansion, copying the last message, and suspension remain available.
Those shortcuts take priority over conflicting native Neovim bindings. In
particular Ctrl+P, Ctrl+O, Ctrl+T, Ctrl+X, Ctrl+G and Ctrl+L retain their Pi
application meanings. Ctrl+R, Ctrl+V, Ctrl+W, Ctrl+C and Ctrl+D go to Neovim.
Use `/quit` followed by Ctrl+S to exit Pi rather than relying on Ctrl+D.

Type Pi slash commands in **insert mode**, then send with Ctrl+S. `/` in normal
mode is a native Neovim search. In normal-mode Neovim's `:` command line, the
extension also provides `:PiSend`, `:PiFollowUp`, and `:PiAbort`. The exact
interactive command `:w` is a buffer-local alias for `:PiSend`: it sends rather
than writing a file, and the next prompt starts in normal mode. This alias does
not change your regular Neovim commands or configuration.

If Ctrl+S is intercepted by terminal flow control, configure another modified
send key. The extension does not alter your terminal or shell flow-control
settings.

### Commands

```text
/nvim-input status
/nvim-input enable
/nvim-input disable
/nvim-input restart
/nvim-input abort
```

Disabling returns the synchronized draft to Pi's standard editor. Enabling or
restarting reads the package's configuration again. Restarting loses native undo
and register state, but retains the synchronized text.

The managed prompt is a single buffer/window. `:q!` or an unexpected Neovim exit
causes safe fallback to Pi's standard editor. Opening arbitrary buffers,
terminals, or windows inside this managed instance is not a supported workflow.
Use your normal Neovim separately for that.

## Configuration

Optional `~/pi-nvim-input/config.json` (separate from all Neovim configuration):

```json
{
  "executable": "nvim",
  "minRows": 4,
  "maxRows": 12,
  "timeoutMs": 5000,
  "keys": {
    "submit": "ctrl+s",
    "followUp": "alt+enter",
    "abort": "ctrl+alt+c",
    "pasteImage": "ctrl+alt+v",
    "historyPrevious": "alt+up",
    "historyNext": "alt+down"
  }
}
```

All fields are optional. `executable` is an executable path/name, **not** a shell
command with arguments. Unknown settings, invalid dimensions, and duplicate
extension bindings are rejected. The viewport includes Neovim's command line;
it grows with the draft and is capped to preserve transcript space.

Only this package-local file is read. No project-local config or custom Lua
files are automatically executed. Full user-config loading is intentionally not
implemented in this release.

## Failure handling and limitations

- Startup failures, process crashes, or synchronization timeouts restore Pi's
  normal editor and preserve the latest synchronized draft. Unsynchronized
  keystrokes can be lost in a hard crash.
- Drafts are not written to a persistent recovery file; this avoids creating
  additional copies of potentially sensitive prompts on disk.
- Finish or cancel pending Vim motions/literal-character input before invoking
  application actions. A blocking command or incomplete key sequence that
  prevents the input barrier from running causes a timeout and safe fallback,
  never submission of an unconfirmed draft.
- Finish/cancel Neovim's command line or search before pressing send. Enter there
  accepts the Neovim command/search, not a prompt.
- Completion is explicit on Tab rather than automatic on every character.
- Prompt history is bounded to 200 entries and 2 MiB of UTF-8 payload in the active
  extension instance; it is not separately persisted or reconstructed from saved sessions.
- Running/waiting operation queues and deferred input each allow at most 2 MiB
  of UTF-8 payload and 4,096 operations/events. Programmatic replacements and
  pastes obey the same admission policy. These are payload budgets, not exact
  process-heap limits; native Neovim edits can grow the draft independently.
- Temporary input-buffer saturation is retried without discarding the unsent
  suffix. Persistent saturation times out and restores the standard editor.
  Some Neovim builds (including the tested 0.12.4 build) can leave a drained
  input buffer unable to accept further input after a very large raw-key burst.
  The extension does not patch Neovim or inject editing keys to recover it.
  Use bracketed paste for bulk text; it uses the native paste API instead.
- Image/file clipboard handling delegates to Pi's existing application handler;
  no custom image renderer is provided. Real clipboard contents were not changed
  by the automated tests.
- Mouse editing is not implemented. Terminal IME support uses Pi's cursor marker;
  actual language-specific IMEs need manual platform testing.
- Grid RGB highlights are supported. The minimal Neovim config uses a transparent
  default background. Loading arbitrary colorschemes/plugins is not supported.
- Other extensions that replace the main editor cannot be active at the same
  time; this extension refuses to silently replace another custom editor.
- Supports TUI mode only. RPC, JSON, and print modes do not spawn Neovim.
- Requires Neovim 0.10+ by API check. Tested here with Neovim 0.12.4, Pi 1.10.0,
  Node 24.15.0 on macOS. Older versions and other platforms are not yet CI-tested.

### Emergency bypass

```sh
PI_NVIM_INPUT_DISABLE=1 pi
```

Or remove/rename only `~/.pi/agent/extensions/nvim-input.ts` and run `/reload`.
No Neovim configuration needs to be restored.

## Development

Runtime dependency: `@msgpack/msgpack`. The extension uses host-provided Pi
packages and Node built-ins. Neovim uses only the bundled Lua configuration;
no plugins, language providers, or plugin manager are required.

```sh
cd ~/pi-nvim-input
npm ci --ignore-scripts --legacy-peer-deps
npm run link-host
npm run check
npm run format:check
npm test
npm run test:pty
npm run bench
```

`link-host` creates development-only symlinks inside this project's
`node_modules` to the current managed Pi install. It does not modify that install.
Run it again after updating Pi. The `PI_MANAGED_INSTALL_ROOT` environment variable
can override the default managed install location. Development test runner `tsx`
is optional-esbuild accelerated; the installation does not require lifecycle
scripts.

The Node.js PTY smoke tests run the installed CLI in both regular/fullscreen modes.
They use the system `script`, `stty`, `sh`, and `cat` utilities on macOS/Linux,
without a native npm PTY dependency. Their test-only extension intercepts every
ordinary prompt, so they never make model requests. They cover inline rendering,
native Vim edits, multiline submission, transcript updates, resizing,
enable/disable, reload, and exit. Other operating systems are not supported by
this smoke-test runner.

`npm run bench` reports p50/p95 confirmed edit/redraw/render time, cached-render
time during simulated transcript updates, event-loop delay, and heap delta for
small prompts, a 256 KiB line, and 10,000 lines. Set `PI_NVIM_BENCH_SAMPLES` to
change the default 10 samples per workload. Results are informational, not flaky
wall-clock assertions in the test suite. Heap deltas include GC noise and are
not peak-memory measurements.

### Dependency maintenance

Direct dependencies are pinned to exact tested versions, with the full resolved
installation recorded in `package-lock.json`:

| Package | Tested version | Policy |
| --- | --- | --- |
| `@msgpack/msgpack` | 3.1.3 | Latest stable runtime codec |
| `typescript` | 7.1.2 | Latest stable compiler; includes its platform-specific native compiler package |
| `prettier` | 3.10.3 | Latest stable formatter |
| `tsx` | 4.23.16 | Latest stable test runner |
| `@types/node` | 24.19.5 | Latest Node 24 definitions, matching the development runtime |

`npm outdated` may report newer **Node 26** definitions; that is an intentional
runtime-version boundary, not a pending compatible Node 24 update. Transitive
packages stay within their parent's supported ranges; for example, the Node 24
definitions constrain `undici-types`. Do not force a newer incompatible major
with an override just to remove an outdated warning.

Pi's packages remain host-provided peer dependencies, not privately installed
copies. The supported peer range is Pi 1.10.x, tested with 1.10.0; widen it only
after running the integration and PTY tests against the new host version. Update
the Pi host through its own updater, then rerun `npm run link-host` and these tests. Do not
modify dependencies inside Pi's managed installation from this project.

For upgrades, query stable registry versions, update the exact pins and lockfile,
then run the complete verification sequence above. A clean `npm ci` must pass
with dependency lifecycle scripts disabled.

### Code map

| File | Responsibility |
| --- | --- |
| `src/index.ts` | Pi registration, ownership, commands, lifecycle and fallback |
| `src/editor.ts` | CustomEditor contract, app routing, completion, history, rendering |
| `src/engine.ts` | Ordered editor operations, synchronous text mirror and generations |
| `src/queue.ts` | Shared byte/count admission limits and serial operation scheduling |
| `src/protocol.ts` | Typed actions and validated cross-process notification contracts |
| `src/text.ts` | Cached draft metadata and UTF-8/UTF-16 cursor conversion |
| `src/history.ts` | Byte- and count-bounded session history |
| `src/rpc.ts` | Bounded MessagePack-RPC transport and child-process ownership |
| `src/grid.ts` | Single-grid redraw model, highlights and safe terminal rendering |
| `src/input.ts` | Terminal key conversion and bracketed paste |
| `src/config.ts` | Package-local configuration validation |
| `nvim/init.lua` | Isolated buffer setup, input-loop barriers and native editor operations |

### Correctness invariant

A successful `nvim_input` RPC response only acknowledges queued input. Submission
and programmatic mutations use a reserved mapped sentinel, processed by Neovim's
actual input loop **after** earlier keys. The sentinel snapshots/updates the
buffer and notifies the adapter. Ordinary keystrokes do not use that barrier, so
split motions such as `d` followed by `w` retain native behavior.

All transport mutations are serialized. Generation tags prevent old buffer
notifications from overwriting newer Pi-originated replacements. Submission
clears the native buffer atomically before notifying Pi. The adapter defers new
terminal input during application actions and suppresses redundant synchronous
Pi clears, so the first keystrokes of the next draft are not erased.

Pi remains the sole terminal renderer. Neovim redraws become immutable frames on
`flush`; unchanged rows and highlight maps are shared using copy-on-write, and
rendered rows/styles are cached with weak references. Draft line counts are
cached outside rendering, so unchanged transcript-driven renders do not scan
the prompt. Line notifications are coalesced in Neovim's input loop and flushed
before snapshots, generation changes, and submission; bulk input does not send
an ever-growing full line once per character. The adapter renders only completed
frames. Prompt text is never interpolated into Lua source or shell commands, and
grid text is sanitized before terminal output.
