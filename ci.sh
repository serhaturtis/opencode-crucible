#!/usr/bin/env bash
# Everything a release needs, checked locally: dependencies as locked, strict typecheck, tests,
# the published build, every entry point a consumer loads, and that the package ships every file
# the TUI imports.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OPENCODE_BIN="${OPENCODE_BIN:-$(command -v opencode || echo "$HOME/.opencode/bin/opencode")}"

bun() { BUN_BE_BUN=1 "$OPENCODE_BIN" "$@"; }

# `bun run <script>` spawns a bare `bun`; give the embedded runtime a PATH shim.
BUN_SHIM="$(mktemp -d)"
trap 'rm -rf "$BUN_SHIM"' EXIT
printf '#!/usr/bin/env bash\nexec env BUN_BE_BUN=1 "%s" "$@"\n' "$OPENCODE_BIN" > "$BUN_SHIM/bun"
chmod +x "$BUN_SHIM/bun"
export PATH="$BUN_SHIM:$PATH"

cd "$REPO"

echo "==> install (locked)"
bun install --frozen-lockfile >/dev/null

echo "==> typecheck"
bun run typecheck

echo "==> test"
bun test

echo "==> build"
bun run build >/dev/null
test -s dist/server.js

echo "==> entries"
# Load every entry point the way a consumer does: the local-directory plugin (the root shims),
# the npm package (dist, through package.json "exports"), and the TUI from source. A broken shim
# or a wrong exports path otherwise fails only for whoever installs or registers the plugin.
bun -e '
  const { resolve } = require("node:path")
  const pkg = await Bun.file("package.json").json()
  const targets = ["./server.ts", "./tui.ts", ...Object.values(pkg.exports).map((e) => e.import)]
  const bad = []
  for (const target of new Set(targets)) {
    try {
      const mod = await import(resolve(target))
      if (!mod.default || typeof mod.default.setup !== "function") bad.push(`${target}: no plugin as the default export`)
    } catch (error) {
      bad.push(`${target}: ${error.message}`)
    }
  }
  if (bad.length) {
    console.error(`an entry point does not load:\n  ${bad.join("\n  ")}`)
    process.exit(1)
  }
  console.log(`all ${new Set(targets).size} entry points load`)
'

echo "==> package"
# The TUI is shipped as source and loads its imports from the installed package, so a file left out
# of `files` fails only for someone installing from npm. Walk the TUI's imports and check each.
bun -e '
  const { join, dirname } = require("node:path").posix
  const shipped = new Set((await Bun.file("package.json").json()).files)
  const seen = new Set()
  const missing = []
  const queue = ["src/tui.ts"]
  while (queue.length) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    if (!shipped.has(file)) missing.push(file)
    for (const [, spec] of (await Bun.file(file).text()).matchAll(/from "(\.\.?\/[^"]+)"/g)) queue.push(join(dirname(file), spec))
  }
  if (missing.length) {
    console.error(`not in package.json "files": ${missing.join(", ")}`)
    process.exit(1)
  }
  console.log(`the package ships the ${seen.size} files the TUI loads`)
'

echo "ok"
