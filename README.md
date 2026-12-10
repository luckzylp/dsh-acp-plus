# dsh-acp-plus

An extended [Agent Client Protocol](https://agentclientprotocol.com) (ACP) server
for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`),
packaged as an out-of-tree Cordis plugin and profile bundle.

It serves the standard ACP v1 surface and adds the capabilities the shipped
automation-only `@deepseek-ai/dsh-acp` bridge deliberately omits — transcript
replay, extra workspace roots (soft multi-root support), slash commands, plan
mode, form elicitation, and mid-turn steering — without changing the harness
core.

```sh
dsh --profile acp-plus
```

## Features

- **Standard ACP v1** — sessions (`new` / `list` / `resume` / `close`), prompts
  and cancellation, model and reasoning-effort config options, MCP servers
  (stdio and streamable HTTP), images, permissions, usage, and tool updates.
- **ACP v2 (Preview)** — a client that requests protocol version 2 at
  `initialize` is served the draft v2 surface on the same connection:
  insertion-acknowledged prompts, `state_update` turn snapshots, history
  replay through `session/resume` + `replay_complete`, `idempotencyKey`
  retries, and the v2 `capabilities.session` shape. v1 clients are unaffected.
- **`session/load`** — reopen a persisted session, replay its transcript, and
  continue prompting across process restarts.
- **Additional directories** — declare extra workspace roots on a session;
  verified single-target writes inside them are pre-approved through the
  harness's existing sandbox escalation, while everything else still asks the
  client.
- **Multi-root workspace (soft support)** — until DSH grows a native
  multi-root policy, declared roots reach the model as one ordered
  system-prompt section with a root map, write boundaries, and optional
  `@alias/` routing (`@web/src/App.tsx` → `/repos/frontend/src/App.tsx`). The
  bridge expands the prefix in path-bearing tool arguments and reuses the same
  expansion for approval containment, so routing never widens the grant. See
  [Multi-root workspace](#multi-root-workspace-soft-support).
- **Agent presets** — select a DSH agent composition with
  `DSH_ACP_AGENT_PRESET`; the choice is recorded in the session and restored by
  `session/load` / `session/resume`.
- **Commands, modes, and permission presets** — publish the harness command
  list, execute `/name` without a model turn, and advertise `default` / `plan`
  modes. Plan mode and the mounted permission presets are also projected as
  ACP config options, because Zed 1.24.x ignores `modes` whenever config
  options are present.
- **Elicitation** — bridge `ask_user_question` to the standard ACP
  `elicitation/create` form when the client declares support.
- **Steering** — the `_session/steering` extension injects text into a live
  turn at its next step, and hands the text back when the turn already ended.
- **Default-model fallback** — with no provider/model in its own config, the
  bridge follows the `agent-default-model` imported from its provider-import
  source profile (the same default the dsh Web Models page writes), then this
  composition's own `agent-default-model`.
- **Desktop provider routes** — import the `llm-pi-ai` providers from the
  desktop profile at startup, so third-party models configured in the desktop
  Models page appear as grouped choices in the ACP model picker instead of only
  offering the DeepSeek route. The same import reads that profile's
  `agent-default-model` row, so the ACP default route follows it.
- **Streaming reasoning** — the model's thinking is forwarded as
  `agent_thought_chunk` while it is generated, not only when the step
  commits. This matches the harness UIs and keeps thoughts visible for
  providers whose committed reasoning text is empty. The matching committed
  block is skipped, and replay still uses the durable transcript.
- **Plan / to-do list** — the harness's standing `todo/write` list is
  projected as ACP plan updates: `plan_update`/`plan_removed` with a stable
  plan id when the client advertises `clientCapabilities.plan`, and ACP v1's
  legacy `plan` update otherwise. Zed shows the same checklist the Web UI
  renders. The list is cleared when a new turn starts, exactly like the Web
  projection (an abandoned checklist from an earlier turn does not linger),
  and replayed sessions include their current list.
- **Automatic session titles** — the base profile's first-prompt title
  provider names each session from its first user message, and the bridge
  publishes it as the standard `session_info_update` (Zed thread name, IDE
  session list). A resumed session republishes its stored title. The provider
  is a cheap auxiliary completion on the session's own route; a provider
  failure leaves the harness's local fallback title in place.
- **Skills as slash commands** — user-invocable skills are published in the
  client's `/` command list under `/skills:<name>`, keeping them distinct from
  agent commands. Selecting one sends the prefixed name; the bridge injects the
  skill instructions into that model turn. Bare `/name` remains a fallback.

## Multi-root workspace (soft support)

ACP models a multi-root workspace through the client-declared
`additionalDirectories` field. This bridge advertises and accepts that
capability, but **DSH does not yet provide a native multi-root workspace**: its
sandbox policy still has one `workspace-write` root (the session `cwd`). Until
upstream adds native multi-root support, this project supplies a **soft
support layer** instead of pretending the sandbox itself became multi-root:

1. **Protocol declaration** — the ACP client declares extra absolute roots on
   `session/new`, `session/load`, or `session/resume`; the bridge authorizes
   them with the same physical-identity rules as `cwd`.
2. **Sandbox authorization** — the standing sandbox mode is unchanged. Under
   `workspace-write`, a verified single-target `write` / `edit` under a
   declared root is pre-approved through the existing escalation; everything
   else still asks the client.
3. **Prompt routing** — one per-agent system-prompt section lists the roots,
   their write boundaries, and the `@alias/` convention, so the model can treat
   the roots as one logical workspace instead of only seeing the primary cwd.

This is deliberately **not** a native multi-root sandbox. In particular:

- Under `workspace-write`, declaring a root does not make it a persistent write
  allow-list; each `write` / `edit` remains a containment-checked, one-shot
  escalation.
- Under `workspace-write`, bash writes and paths outside every declared root
  still ask the client; a `read-only` session asks for every write.
- Root declarations are not persisted. `session/load` and `session/resume`
  must re-declare them and re-run authorization; a dropped root only narrows
  what is auto-approved.
- `@alias/` is a bridge convention, not an ACP standard. It is expanded only
  for the shipped file tools' top-level path arguments and `bash`'s `workdir`;
  bash command strings are not rewritten.
- This layer becomes unnecessary if DSH later exposes a native multi-root
  policy. The ACP capability and prompt section can then shrink to a thin
  description of the native behavior.

`additionalDirectoriesPrompt` controls the prompt half: `routing` (default)
lists roots and enables `@alias/`, `map` lists roots only and expects absolute
paths, and `off` injects nothing.

## Requirements

- Node.js >= 22
- DeepSeek Harness (`dsh`) with a model route configured. The plugin's
  `@deepseek-ai/dsh-*` peers are pinned to the running harness version
  (`^0.2.2-rc.1`).

## Install

From GitHub:

```sh
dsh plugin --profile acp-plus add github:luckzylp/dsh-acp-plus
```

From a local checkout, choose **link** or **copy**.

Link — development mode; `node_modules/dsh-acp-plus` points at the checkout:

```sh
dsh plugin --profile acp-plus add .
```

Copy — an independent snapshot in the profile (recommended for a stable local
install):

```sh
dsh plugin --profile acp-plus remove dsh-acp-plus
dsh plugin --profile acp-plus add file:/absolute/path/to/dsh-acp-plus
```

`dsh plugin` forwards to pnpm in the profile directory. `add .` records a
`link:` dependency, while `file:` records a `file:` dependency; because the
profile uses `nodeLinker: hoisted`, pnpm installs the package contents as a
real directory rather than a symlink to the checkout. Check what is installed:

```sh
cat ~/.dsh/profiles/acp-plus/package.json
ls -ld ~/.dsh/profiles/acp-plus/node_modules/dsh-acp-plus
readlink -f ~/.dsh/profiles/acp-plus/node_modules/dsh-acp-plus
```

For a copy, `readlink -f` prints the profile path itself; for a link it prints
the checkout path.

The build output (`lib/`) is committed, so neither route runs a build script.
After changing source, run `npm run build` and commit `lib/` with the change.
For a **copy** install, refresh the profile snapshot after building:

```sh
dsh plugin --profile acp-plus remove dsh-acp-plus
dsh plugin --profile acp-plus add file:/absolute/path/to/dsh-acp-plus
```

For a fully self-contained artifact, pack a tarball and install that instead:

```sh
mkdir -p ~/.dsh/profiles/acp-plus/vendor
npm pack --pack-destination ~/.dsh/profiles/acp-plus/vendor
dsh plugin --profile acp-plus remove dsh-acp-plus
dsh plugin --profile acp-plus add file:./vendor/dsh-acp-plus-0.1.3.tgz
```

To replace the native bridge inside the shipped `acp` profile instead:

```sh
dsh --profile acp --patch ./overlay-on-native-acp.yml
```

## Usage

```sh
dsh --profile acp-plus
```

stdout carries only ACP JSON-RPC; diagnostics go to stderr. Connect any ACP
client to the process.

### Zed

Zed starts external agents through `agent_servers`. In a remote project the
agent runs on the remote Zed server, so the setting belongs in the remote
server settings (`zed: open server settings`, i.e. the remote
`~/.config/zed/settings.json`):

```json
{
  "agent_servers": {
    "dsh-acp-plus": {
      "type": "custom",
      "command": "/bin/sh",
      "args": ["-lc", "exec dsh --profile acp-plus"],
      "env": { "DSH_ACP_AGENT_PRESET": "standard" }
    }
  }
}
```

`sh -lc` picks up the login shell's PATH; an absolute `dsh` path works too.
`DSH_ACP_AGENT_PRESET` selects the Agent preset; omit it to keep the profile's
host composition. Reconnect the remote project and select `dsh-acp-plus` in the
agent picker.
The agent panel shows **Model**, **Reasoning effort**, **Mode**, and
**Permission** when the corresponding services are mounted. The bridge returns
them in the toolbar order **Permission → Mode → Reasoning effort → Model**.
`Mode` drives the same plan state as `session/set_mode`, and `Permission`
drives the same preset as the `/permission` command. Slash commands,
`session/load` replay, and `ask_user_question` (when the client declares form
elicitation) are available; client terminals are intentionally unsupported. Logs:
`~/.local/share/zed/logs/server-preview-*.log`.

Zed 1.24.x gives `configOptions` precedence over ACP `modes`: when an agent
returns both, the mode selector backed by `modes` is discarded. That is why the
bridge projects plan mode and permission presets into `configOptions` as well.

## Configuration

The profile patch configures the bridge row:

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `provider` | string | `agent-default-model` | Provider route for new agents (e.g. `deepseek-official`). |
| `model` | string | `agent-default-model` | Exact model id (e.g. `deepseek-v4-flash`). |
| `sessionListPageSize` | integer >= 1 | `100` | Maximum sessions returned by one `session/list` page. |
| `enableSessionLoad` | boolean | `false` | Advertise and serve `session/load` transcript replay. |
| `enableAdditionalDirectories` | boolean | `false` | Accept `additionalDirectories` with containment-checked pre-approval. |
| `additionalDirectoriesPrompt` | `routing` / `map` / `off` | `routing` | `routing` lists roots and expands `@alias/` paths; `map` lists roots only (absolute paths); `off` injects nothing. |
| `workspaceAttach` | boolean | `true` | Attach each ACP session to the Workspace owning its cwd. Set `false` when the Web profile runs `dsh-session-adopt` (recommended). |

The bridge also reads one environment variable:

| Variable | Default | Description |
| --- | --- | --- |
| `DSH_ACP_AGENT_PRESET` | unset | Agent preset for new ACP sessions; read once at startup and restored by `load` / `resume`. |

The shipped profile enables both `enableSessionLoad` and
`enableAdditionalDirectories`.

`additionalDirectoriesPrompt` only matters when roots are actually declared.
`routing` is not a write grant: it changes path spelling, and every `write` /
`edit` still goes through the containment-checked escalation described above.
Use `map` when you want the root map without any tool-layer path rewriting, or
`off` to leave the session's prompt and tools untouched.

`workspaceAttach` exists because DSH's Workspace registry is a single-writer
JSON unit: the Web host keeps the authoritative in-memory registry, so an ACP
process that attaches a session cannot notify it, and the next Web-side write
republishes a snapshot without that session. The supported arrangement is to
let the **Web profile** own grouping and set `workspaceAttach: false` on the
ACP side.

### Session titles

The `acp-plus` profile keeps the base composition's
`session-title-first-prompt-llm` row enabled. It asks the session's own model
for a short title from the first user message (one auxiliary completion,
logged as `session/title`), falls back to a local deterministic title on
failure, and the bridge forwards every accepted title as
`session_info_update`. `session/resume` and `session/load` republish the
stored title.

Tune the provider in the profile patch (the same keys dsh-base documents):

```yaml
- id: session-title-llm
  config:
    targetWords: 5
    targetCjkCharacters: 10
    maxInputBytes: 4096
    maxOutputTokens: 4096
    timeoutMs: 60000
```

Set `disabled: true` on that row to opt out; the bridge then simply publishes
no title updates.

### Workspace grouping with the Web profile

1. Install the adopter as a dependency of the **web** profile:

   ```sh
   dsh plugin --profile web add https://github.com/FrozMN/dsh-session-adopt
   ```

   Then enable the `dsh-session-adopt` bundle (the Plugins page offers it after
   the package is added). The Web profile ends up with the dependency and the
   bundle selection, for example:

   ```json
   {
     "dsh": {
       "profile": {
         "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-session-adopt"]
       }
     },
     "dependencies": { "dsh-session-adopt": "github:FrozMN/dsh-session-adopt" }
   }
   ```

   The adopter scans durable sessions in the Web process, matches each header's
   canonical `cwd` to a Workspace, and attaches it there, so the sidebar
   updates without restarting the Host. It also adds a **Sync sessions** action
   to the sidebar footer.

2. Set `workspaceAttach: false` in the **acp-plus** profile patch. A patch
   replaces the whole `config` of the target row, so restate every key:

   ```yaml
   # ~/.dsh/profiles/acp-plus/cordis.patch.yml
   - id: acp-plus
     config:
       sessionListPageSize: 100
       enableSessionLoad: true
       enableAdditionalDirectories: true
       additionalDirectoriesPrompt: routing
       workspaceAttach: false
   ```

3. Reload the Web page once (to load the adopter's client module and its
   **Sync sessions** action), and restart the ACP client so it spawns a bridge
   with the new config. New ACP sessions are then adopted by the Web process;
   click **Sync sessions** for sessions that already exist.

Adopter behavior worth knowing:

- Matching is an exact canonical `cwd` match, not a parent-directory match.
- A manual sync (the button) may create a missing Workspace for older
  sessions; startup and periodic scans only attach to Workspaces that already
  exist.
- Without an adopter (a standalone ACP deployment with no Web host), keep
  `workspaceAttach: true`; the bridge then groups sessions itself.

Inspect the composed configuration and its schema:

```sh
dsh --profile acp-plus --dump-config
dsh --profile acp-plus --dump-config-schema
```

### Agent presets (`DSH_ACP_AGENT_PRESET`)

ACP has no standard agent-preset field, and Zed does not send one. The bridge
reads `DSH_ACP_AGENT_PRESET` once when the process starts and binds that preset
to every new ACP session. Pass it through Zed's `agent_servers.env`:

```json
{
  "agent_servers": {
    "dsh-acp-plus": {
      "type": "custom",
      "command": "/bin/sh",
      "args": ["-lc", "exec dsh --profile acp-plus"],
      "env": { "DSH_ACP_AGENT_PRESET": "standard" }
    }
  }
}
```

The same value works on the command line:

```sh
DSH_ACP_AGENT_PRESET=standard dsh --profile acp-plus
```

The shipped profile defines a `standard` preset whose `plugins` list is empty,
so it inherits the host composition. Add more
`@deepseek-ai/dsh-agent-preset` rows to the profile patch to define other
presets:

```yaml
- insert:
    - id: preset-review
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: review
        name: Review
        plugins:
          - name: '@deepseek-ai/dsh-tool-todo'
```

Preset choice is creation-time data: it is recorded in the session header, and
`session/load` / `session/resume` re-mount that persisted preset instead of
re-reading the environment. A live session cannot switch presets. With the
variable unset, ACP sessions keep the host composition and mount no preset.
The variable is read at startup, so restart the agent connection or start a new
chat after changing it.

### Models and credentials

`provider` / `model` are optional. When unset, the bridge follows the route the
provider import read from its source profile (`agent-default-model`, written by
that profile's Models page) and otherwise this composition's own
`agent-default-model` — so a deployment configures its model once and every
entry point follows. An explicit `provider` / `model` on the bridge row still
wins over both.

Provider routes are **composition state**, not session state. A dsh profile
starts from its own bundle set and its own `cordis.patch.yml`, so a route added
through the desktop app's Models page belongs to the desktop profile and is not
inherited by `acp-plus`. The bridge can only list routes registered in the
running profile; it does not invent providers.

The shipped profile therefore mounts `acp-plus-providers`, which reads the
`llm-pi-ai` block and the `agent-default-model` row from
`$DSH_HOME/profiles/desktop/cordis.patch.yml` at startup and applies those
routes and that default to the running adapter. The desktop Models page remains
the source of truth: add or edit providers or the default model there, then
restart the ACP agent (the import runs once per process). Nothing is copied into
the ACP profile patch and no secret is read by the importer; `apiKeyEnv` still
resolves through the shared credential store per request.

```yaml
- insert:
    - id: acp-plus-providers
      name: 'dsh-acp-plus/providers'
      config:
        from: [web]
```

`from` accepts profile names (resolved under
`$DSH_HOME/profiles/<name>/cordis.patch.yml`), absolute or relative YAML/JSON
files, or a list of either; later sources override earlier providers with the
same route id, and the last source that configures `agent-default-model`
supplies the default. The shipped row reads `desktop` only. Point it at `web`
(`from: [web]`) to follow a standalone `dsh web` profile's models; that profile
is a separate composition and does not share the desktop app's patch. Inline
`providers` on the same row override imported keys.

You can also declare routes directly in
`$DSH_HOME/profiles/acp-plus/cordis.patch.yml` with a normal `llm-pi-ai` block,
or put them in the home-level `$DSH_HOME/cordis.patch.yml` so every profile
shares one list. The home patch is applied last, so it replaces, rather than
merges with, a profile's `llm-pi-ai` config; include every route you want
there. A DSH patch also replaces the whole `config` object of the row it
targets: overriding the `acp-plus` row requires restating
`sessionListPageSize`, `enableSessionLoad`, and `enableAdditionalDirectories`.
Configuring only the model does not touch that row.

The ACP `model` option is a grouped select: one group per registered provider,
labelled with that provider's display name, and one option per model. Zed
renders those group names as separators in its model picker. The selected route
is validated with `resolveCallConfig` before it is published.

API keys are home-level and shared by every profile
(`$DSH_HOME/.credentials.yaml`, written by the Web Models page or supplied
through the launch environment). `llm-pi-ai` resolves each route's `apiKeyEnv`
while listing models; a missing or unusable credential makes that route return
an empty catalog, so its group is omitted from the picker even though the route
is registered. If a provider you configured is missing, check the credential
reference and that the process running the ACP agent can read
`$DSH_HOME/.credentials.yaml`.

### Skills and slash commands

The ACP command list is also the skill picker. At session start, and whenever
the command or skill registry changes, the bridge publishes
`available_commands_update` with two sources:

1. commands registered on `ctx.commands` (executed by the bridge without a
   model turn), and
2. every skill whose invocation policy has `userInvocable: true`, under the
   `skills:<name>` namespace.

Skills are discovered by the mounted `dsh-skill-filesystem` provider from the
usual roots — `<project>/.dsh/skills`, `<project>/.agents/skills`,
`~/.dsh/skills`, and `~/.agents/skills` — so a skill with the default policy
appears in Zed's `/` menu as `/skills:<name>`. Agent commands keep their bare
names, so `/compact` and `/skills:code-review` are visibly different. The
namespace also removes the old same-name collision: a skill named `echo`
becomes `/skills:echo`, while the command `/echo` still executes locally.

Selecting the prefixed entry sends `/skills:<name> [args]` as an ordinary
prompt. The bridge does **not** execute it as a command; a pre-step listener
loads the skill through `ctx.skills.get()` and appends the canonical
`<skill_content>` context (`source: skill-invocation`) to that step, leaving
the original user text in the transcript. The bare `/name` form continues to
work as a shorthand for direct typing, but is not advertised in the menu. A
skill whose name is taken by an agent command still works only through its
`/skills:` entry.

Skills with `user-invocable: false` are not advertised; `disable-model-
invocation: true` keeps a skill out of the model catalog but still allows this
explicit user path.

### Context usage

The bridge publishes an ACP `usage_update` whenever context occupancy can
change: after an assistant message that carries provider usage, after every
turn ends, and after a command such as `/compact` settles. `used` is the
token-meter measurement of the durable session, so a compaction replacement is
reflected immediately; `size` is the current route's context window. Identical
consecutive readings are suppressed, and `session/load` publishes one final
reading after replay.

## ACP conformance (acp-tck)

The [ACP Test Compatibility Kit](https://github.com/agentclientprotocol/acp-tck)
drives an agent over stdio and reports which protocol requirements pass. The
repository ships a deterministic fixture agent for that run: it mounts this
bridge, the real Agent loop, and real session persistence, but answers model
turns with a scripted adapter, so conformance needs no provider credentials.

```sh
npm run tck                                      # full v1 suite
npm run tck:v2                                   # full v2 (Preview) suite
npm run tck -- -k initialize                     # a pytest selection
npm run tck -- --report-json acp-tck-report.json # machine-readable report
```

The run pins `acp-tck` to `v0.5.0` (override with `ACP_TCK_REF`) and needs
[uv](https://docs.astral.sh/uv/) on `PATH` (override with `UVX`). Both the
unit-test bundle and the fixture bundle resolve `@deepseek-ai/*` through the
sibling `../deepseek-harness` checkout, so keep it next to this repository.
The pinned `v0.5.0` v1 suite currently reports **CONFORMANT**: all mandatory
requirements pass, with later-suite features the bridge does not advertise
(`session/delete`, `session/archive`, `session/options`, `systemPrompt`,
subagents, auth) correctly skipped. The v2 suite currently reports
**CONFORMANT** as well (0 mandatory, capability, or advisory failures), with
rows for v2 features this bridge does not advertise correctly skipped. v2 is
a draft, so its rows track a moving target.

The TCK is experimental and a passing run is not an official ACP conformance
statement. CI runs both suites on every push and pull request
(`.github/workflows/ci.yml`) and uploads each JSON report.

### Claude Code protocol parity

Wire behaviour follows the same choices as Claude Code's ACP adapter
(`claude-agent-acp`) where the protocol leaves room:

- `initialize` reports a machine `name`, a human `title`, and the standard
  capability object; features are advertised only when the deployment actually
  serves them.
- Session-scoped requests naming an unknown or closed session fail with ACP
  `-32002` and `data.sessionId` (not `-32602`), so clients can tell "gone"
  from "malformed".
- `session/load` and `session/resume` are idempotent for a session that is
  already live on the connection: they return its current config state instead
  of replaying history into a client that already has it.
- `session/close` is idempotent: closing a closed or unknown session resolves
  with `{}`.
- Tool calls carry ACP `kind` (execute / read / edit / search / fetch / other)
  plus a human title, config options are ordered for the client toolbar
  (permission, mode, effort, model), and context usage is published as
  `usage_update`.

Deliberate differences are capability-level, not wire-level: this bridge does
not offer durable permission grants or client-hosted terminals, and it does
not advertise `session/delete`, `session/archive`, or `session/options`
because the harness has no backing store for them yet.

## Relationship to the native bridge

The shipped `@deepseek-ai/dsh-acp` is automation-only by design. This project
keeps its protocol semantics and extends them:

| Capability | `@deepseek-ai/dsh-acp` | `dsh-acp-plus` |
| --- | --- | --- |
| Sessions, prompts, cancel, MCP, images, config options | yes | yes (parity) |
| `session/resume`, `session/list`, `session/close` | yes | yes |
| `session/load` transcript replay | no | yes |
| `additionalDirectories` | no | yes |
| Commands, modes, permission presets | no | yes |
| Agent preset selection | no | yes (`DSH_ACP_AGENT_PRESET`) |
| Form elicitation | no | yes |
| `_session/steering` | no | yes |

## Compatibility

- Built on `@agentclientprotocol/sdk` 2.13.2: the stable v1 app API for the
  v1 surface and `experimental/v2` behind the SDK's protocol router, which
  negotiates one version per connection at `initialize`.
- Standard ACP v1 plus the advertised session capabilities and the
  `_session/steering` extension; clients that do not know an extension ignore
  it.
- ACP v2 is Preview. The served surface is the session baseline (new / list /
  resume / close / prompt / cancel / set_config_option), history replay, and
  state snapshots. v2-only features the harness has no backing for — fork,
  delete, archive, status, `session/options`, providers, subagents,
  client-hosted terminals, and `systemPrompt` — are not advertised. Elicitation
  is v1-only for now.
- All `@deepseek-ai/dsh-*` peers are pinned to `^0.2.2-rc.1` and checked by
  dsh's plugin preflight. On a different harness version, grant the
  exact-version exemption the diagnostic describes
  (`dsh plugin allow-version <name>@<version>`).

## Development

```sh
npm run build          # esbuild -> lib/ (rebuild and commit after source changes)
npm run check          # tsc, project files only
npm test               # keyless: esbuild-bundled tests -> node --test
npm run release:check  # build + manifest, profile, and peer checks
```

See [DEVELOPMENT.md](./DEVELOPMENT.md) for the repository layout, hard
constraints, and how the bridge tracks the native implementation.

## License

MIT. Portions are derived from
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness),
Copyright (c) 2026 DeepSeek, used under the MIT License.
