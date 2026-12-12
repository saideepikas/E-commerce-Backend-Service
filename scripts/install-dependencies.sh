#!/usr/bin/env bash
set -Eeuo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js is required. Install Node.js 20.19+ or 22.12+ and retry." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm is required but was not found on PATH." >&2
  exit 1
fi

node --input-type=commonjs -e '
  const [major, minor] = process.versions.node.split(".").map(Number);
  const supported = major > 22 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19);
  if (!supported) {
    console.error(`Unsupported Node.js ${process.versions.node}. Use 20.19+ or 22.12+.`);
    process.exit(1);
  }
'

cd "${PROJECT_ROOT}"
echo "Project: ${PROJECT_ROOT}"
echo "Node.js: $(node --version)"
echo "npm: $(npm --version)"

if [[ -f package-lock.json ]]; then
  echo "Installing locked dependencies with npm ci..."
  npm ci
else
  echo "No package-lock.json found; resolving and installing workspace dependencies with npm install..."
  npm install
fi

echo "Dependency installation completed."
