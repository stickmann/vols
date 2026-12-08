#!/usr/bin/env bash
# Журналы контейнеров:  ./deploy/logs.sh [api|web|db] [--since 1h]  (по умолчанию — последние 200 строк API и веба)
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/release.sh
. deploy/release.sh
[ $# -gt 0 ] || set -- api web
vols_compose logs --tail "${TAIL:-200}" "$@"
