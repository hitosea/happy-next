#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
CLI_DIR="$ROOT_DIR/packages/happy-cli"

cd "$CLI_DIR"
rm -f happy-next-cli-*.tgz

npm run build

TARBALL="$(npm pack)"
trap 'rm -f "$CLI_DIR/$TARBALL"' EXIT

NPM_PREFIX="$(npm prefix -g)"
if [ -w "$NPM_PREFIX" ] || [ -w "$NPM_PREFIX/lib/node_modules" ]; then
  npm install -g "./$TARBALL"
else
  sudo npm install -g "./$TARBALL"
fi

happy daemon stop && happy daemon start
