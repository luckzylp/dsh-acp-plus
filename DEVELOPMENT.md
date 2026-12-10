# Development

Contributor notes for `dsh-acp-plus`. The user-facing documentation lives in
[README.md](./README.md); the milestone and decision record lives in
[PLAN.md](./PLAN.md) (Chinese).

## What this is

ACP is not an implementable seam in DeepSeek Harness — there is no `ctx.acp`
interface. The bridge is a *protocol driver*: it consumes core services
(`ctx.agents`, `ctx.sessions`, `ctx.sessionPersistence`, `ctx.llm`, …) and owns
only the wire. Nothing in the harness core is modified; the project mounts as a
profile patch layer on top of `@deepseek-ai/dsh-base`.

The baseline is ported file-by-file from the native
`packages/acp/acp/src/` implementation and then extended, so the two can be
diffed section by section. Read the native counterpart before changing a ported
module.

## Repository layout

```
.
├── package.json                  # bundle manifest (dsh.bundle.patch) + plugin entry exports
├── cordis.patch.yml              # standalone profile layer (base + this bundle)
├── overlay-on-native-acp.yml     # overlay for the shipped acp profile
├── scripts/
│   ├── check.mjs                 # tsc, project files only
│   ├── release-check.mjs         # lib/manifest/profile/peer checks
│   ├── run-tests.mjs             # esbuild-bundled tests -> node --test (keyless)
│   ├── tck.mjs                   # build the conformance fixture, run acp-tck
│   └── smoke-client.mjs          # end-to-end ACP client against a real dsh
├── src/
│   ├── index.ts                  # bridge plugin entry: wire, handlers, teardown
│   ├── app.ts                    # startup provider: parseCmdline + stdin EOF
│   ├── config.ts                 # Config schema + explicit resolveSpec()
│   ├── sessions.ts               # per-session module: admission / settlement / close
│   ├── codec.ts                  # turn ending -> StopReason (pure)
│   ├── content.ts                # prompt admission + assistant block -> ACP content
│   ├── mcp.ts                    # standard mcpServers -> agent-scoped MCP clients
│   ├── model-control.ts          # ctx.llm catalog -> ACP config options (agent-owned selection)
│   ├── providers.ts              # import another profile's llm-pi-ai routes + default model
│   ├── provider-profiles.ts      # pure readers for those profile patches
│   ├── updates.ts                # session/event -> session/update projection
│   ├── v2/
│   │   ├── bridge.ts             # ACP v2 (Preview) app: session states, replay, idempotency
│   │   └── updates.ts            # v1 projection -> v2 update vocabulary
│   └── features/                 # one module per gap closed vs native
└── tests/                        # test strategy in tests/README.md
```

## Hard constraints

Breaking one of these breaks the bridge in ways that are hard to diagnose.

1. **No standalone executable entry.** The harness only launches applications
   through `dsh --profile`; the server is one row in a profile.
2. **stdout is protocol-only.** Every log goes through `ctx.logger` (stderr),
   including `ctx.effect` logs.
3. **Function plugins use named exports; never `export default`.** The loader
   prefers `.default` and drops `inject` / `Config`.
4. **HMR stays off.** Hot reload over a stdio connection breaks the protocol
   stream; `cordis.patch.yml` disables it.
5. **Peer versions.** Every `@deepseek-ai/dsh-*` peer must match the running
   harness version (currently `^0.2.2-rc.1`, locked by
   `tests/packaging.test.ts`). A mismatched row is disabled by the plugin
   preflight and needs an explicit `dsh plugin allow-version` exemption.
6. **Agent presets are opt-in.** Without `DSH_ACP_AGENT_PRESET`, `session/new`
   mounts no preset and keeps the host composition. With it, the bridge records
   `meta.agentPreset` and calls `agentPresets.mount` in setup; `load`/`resume`
   re-mount the preset persisted in the session header. The environment is read
   once at startup, so changing it needs a new ACP process/session.

## Native parity

| This project | Native (`packages/acp/acp/src/`) |
| --- | --- |
| `src/index.ts` | `index.ts` — handler set, approval waterfall, quiesce, keyset cursor |
| `src/sessions.ts` | `session.ts` — admission / settlement / teardown (including `resume`) |
| `src/codec.ts` | `codec.ts` — turn ending to `StopReason` |
| `src/content.ts` | `content.ts` — admission, image validation/re-read, resource-link text |
| `src/mcp.ts` | `mcp.ts` — stdio / streamable-HTTP validation and mounting |
| `src/model-control.ts` | `model-control.ts` — catalog to config options over `agent.model` |
| `src/updates.ts` | `updates.ts` — committed block to `session/update` (with usage) |
| `src/app.ts` | `packages/bundle/acp-app/src/index.ts` |
| `src/features/session-load.ts` | Increment: native has no `session/load` replay |
| `src/features/additional-directories.ts` | Increment: native rejects `additionalDirectories` |
| `src/features/workspace-roots.ts` | Increment: multi-root prompt section + `@alias/` expansion |
| `src/features/agent-presets.ts` | Increment: `DSH_ACP_AGENT_PRESET` preset binding |
| `src/features/commands.ts`, `modes.ts`, `elicitation.ts` | Increment: commands, modes, elicitation |
| `src/features/steering.ts` | Increment: `_session/steering` mid-turn injection |
| `src/v2/bridge.ts`, `src/v2/updates.ts` | Increment: ACP v2 Preview surface (no native counterpart) |

`tests/parity.test.ts` drives both bridges over the same scripted input and
compares the committed `session/update` sequences.

## Status

Milestones and decisions are tracked in [PLAN.md](./PLAN.md). Current state:

- M0–M1 — native parity (content admission, MCP, route pinning, stop reasons,
  cursors) locked by the parity suite.
- M2 — `session/load` replay plus `session/resume`, locked across simulated
  process restarts.
- M3 — `additionalDirectories` authorization and containment-checked
  pre-approval, reusing the existing escalation mechanism.
- M4 — client terminals deliberately unsupported (one-shot exec cannot carry
  persistent PTY semantics).
- M5 — commands, plan mode, form elicitation.
- M6 — release/packaging; `lib/` is committed so git installs need no build
  step; peers pinned and checked.
- M7 — `_session/steering` mid-turn injection.
- M8 — SDK 2.13 (stable ACP v1 app API) plus ACP TCK conformance: the pinned
  v1 suite reports CONFORMANT, run in CI against the deterministic fixture.
  Session lifecycle errors now use `-32002` + `data.sessionId`, and
  `session/load` / `session/resume` / `session/close` are idempotent, matching
  Claude Code's ACP adapter.
- M9 — ACP v2 (Preview) served alongside v1 through the SDK protocol router.
  v2 reuses the same durable sessions; `src/v2/updates.ts` translates the v1
  projections, while `src/v2/bridge.ts` owns the v2 turn contract:
  insertion-acknowledged prompts, `state_update` snapshots, replay via
  `session/resume` + `replay_complete`, held prompts, and `idempotencyKey`
  records. CI runs both TCK suites in a matrix.
- M10 — automatic session titles: the base profile's first-prompt title
  provider is enabled for `acp-plus` and `overlay-on-native-acp.yml`,
  `AcpPlusSession.publishSessionInfo` projects `session/title` events as
  `session_info_update` (v1 and v2), and resume/load republish the stored
  title. Covered by `tests/bridge.test.ts`.
- M12 — streaming reasoning: `AcpPlusSession.observeReasoning` wraps each main
  agent-loop `llm/stream` and forwards reasoning deltas as
  `agent_thought_chunk` (batched ~35 ms), skipping the committed reasoning
  block so the thought appears once. Replay keeps the committed projection.
  Covered by `tests/bridge.test.ts`.
- M11 — plan projection: `todo/write` snapshots become ACP
  `plan_update`/`plan_removed` (plan id `plan`) for clients that advertise
  `clientCapabilities.plan`, and the legacy single `plan` update otherwise;
  `session/load` and v2 replay include the latest list. `turn/start` clears it
  (the harness's todo projection resets per turn), so an abandoned checklist
  does not stay on screen. v2 installs its own `session/event`,
  `agent/inbox/claimed`, `agent/error`, command, and route listeners over its
  session map, so live projections and turn settlement work there too. Tested
  in `tests/bridge.test.ts`.

## Development commands

```sh
# Dev dependencies (esbuild, TypeScript, zod). Peer packages come from the
# running dsh, not from here; if pnpm fails on unpublished workspace peers:
npm install --ignore-scripts --legacy-peer-deps

npm run check          # tsc, project files only (paths resolve to ../deepseek-harness)
npm test               # keyless: esbuild-bundled tests -> node --test
npm run tck            # ACP v1 Test Compatibility Kit against the deterministic fixture
npm run tck:v2         # ACP v2 (Preview) conformance suite
npm run build          # esbuild -> lib/ (@deepseek-ai/* stay external)
npm run release:check  # build + lib/manifest/profile/peer checks

# Install into a profile and inspect the composition
dsh plugin --profile acp-plus add .
dsh --profile acp-plus --dump-config | grep -A3 'dsh-acp-plus'
dsh --profile acp-plus --dump-config-schema

# End-to-end smoke against a real dsh (DSH_BIN can point at a source checkout)
node scripts/smoke-client.mjs                     # handshake + session lifecycle
node scripts/smoke-client.mjs --prompt "say hi"   # one real model turn
DSH_BIN="pnpm dsh" node scripts/smoke-client.mjs
```

The TypeScript `paths` map points at the sibling `../deepseek-harness` checkout,
so `npm run check`, `npm test`, and the conformance fixture bundle typecheck and
bundle against harness source. The harness declares `node >=24.9`, so use Node 24
for development even though the published bundle targets Node 22. CI checks out
that sibling at `dsh-v0.2.2-rc.1` (the peer range's floor) before installing
anything.

### Conformance fixture

`tests/tck/fixture-agent.ts` is a standalone stdio agent: it mounts the same
bridge, Agent loop, and JSONL persistence as production, registers a scripted
`LlmAdapter` under the `mock` route, and answers every prompt deterministically.
Prompts containing `TCK_CANCEL_MARKER` stream until the turn is cancelled, which
is what makes the cancel requirements observable. `scripts/tck.mjs` bundles it
to `.test-build/tck-agent.mjs` and runs `acp-tck` against it, forwarding any
arguments to the TCK. The fixture deliberately mounts no Web, workspace, MCP
stub, or approval UI, and it exercises the real MCP client for `session/new`
server declarations.
Runtime never uses those paths; a profile resolves the peers from its own dsh
installation.

## Distribution

`lib/` is committed. Any source change must be followed by `npm run build` and a
commit of the rebuilt `lib/`, or git installs will run stale code. `npm run
release:check` rebuilds before validating, so run it before pushing.

`private: true` keeps the package off npm for now. If it is published later,
pick a scope and keep the committed build output in `files`.
