#!/usr/bin/env node
/**
 * Run the ACP Test Compatibility Kit against a deterministic agent fixture.
 *
 * The fixture bundles this repository's bridge with a scripted model adapter,
 * so the run needs no provider credentials and is reproducible in CI. Any
 * arguments are forwarded to `acp-tck` (for example `-k initialize`).
 *
 * Environment:
 *   ACP_TCK_REF   git ref of agentclientprotocol/acp-tck (default: v0.5.0)
 *   UVX           uvx executable (default: uvx on PATH)
 */

import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, '.test-build')
const bundle = join(outDir, 'tck-agent.mjs')

await mkdir(outDir, { recursive: true })
await build({
  entryPoints: [join(root, 'tests', 'tck', 'fixture-agent.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: 'inline',
  absWorkingDir: root,
  tsconfig: join(root, 'tsconfig.json'),
  nodePaths: [join(root, 'node_modules')],
  // The harness's dependency graph reaches CommonJS packages (cross-spawn,
  // …) whose dynamic `require` needs a real loader in the ESM bundle.
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
  },
  logLevel: 'warning',
  alias: {
    '@deepseek-ai/node-addon-system/flock': join(root, 'tests', 'stubs', 'flock.ts'),
    'koffi': join(root, 'tests', 'stubs', 'empty.ts'),
    'undici': join(root, 'tests', 'stubs', 'empty.ts'),
  },
})

const ref = process.env.ACP_TCK_REF ?? 'v0.5.0'
const uvx = process.env.UVX ?? 'uvx'
const forwarded = process.argv.slice(2)
const args = [
  '--from', `git+https://github.com/agentclientprotocol/acp-tck@${ref}`,
  'acp-tck',
  '--timeout', '60',
  '--startup-timeout', '60',
  '--test-timeout', '180',
  '--cancel-prompt', 'TCK_CANCEL_MARKER Please keep working on this task until cancelled.',
  ...forwarded,
  '--',
  process.execPath,
  bundle,
]

const child = spawn(uvx, args, { stdio: 'inherit', cwd: root })
child.on('error', (error) => {
  console.error(`tck: cannot start ${uvx}: ${error.message}`)
  console.error('tck: install uv (https://docs.astral.sh/uv/) or set UVX=/path/to/uvx')
  process.exit(127)
})
child.on('exit', (code, signal) => {
  if (signal !== null) process.kill(process.pid, signal)
  process.exit(code ?? 1)
})
