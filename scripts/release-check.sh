#!/usr/bin/env bash
# Validate the optional MCP package; never publish or change global installations.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
npm test
npm run typecheck
npm run typecheck --prefix desktop
npm run build
node scripts/smoke-mcp.mjs
PACKAGE_CHECK_DIR="$(mktemp -d -t pith-package-check.XXXXXX)"
trap 'rm -rf "$PACKAGE_CHECK_DIR"' EXIT
PACKAGE_TARBALL="$(npm pack --silent --pack-destination "$PACKAGE_CHECK_DIR")"
mkdir "$PACKAGE_CHECK_DIR/install"
cd "$PACKAGE_CHECK_DIR/install"
npm init -y >/dev/null
npm install --omit=dev --ignore-scripts --no-audit --no-fund "$PACKAGE_CHECK_DIR/$PACKAGE_TARBALL" >/dev/null
node "$REPO_ROOT/scripts/smoke-mcp.mjs" "$PACKAGE_CHECK_DIR/install/node_modules/pith-wiki"
printf '%s\n' 'Optional MCP package validated. Nothing published.'
