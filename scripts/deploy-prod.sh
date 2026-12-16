#!/usr/bin/env bash

set -Eeuo pipefail

readonly PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${DOCKER_ENV_FILE:-$PROJECT_DIR/.env.docker}"

if [[ "$ENV_FILE" != /* ]]; then
  ENV_FILE="$PROJECT_DIR/$ENV_FILE"
fi

usage() {
  cat <<'EOF'
Usage: ./scripts/deploy-prod.sh <command>

Commands:
  deploy   Update from Git, apply migrations, and build, start, and health-check the app.
  migrate  Apply Prisma migrations only.
  seed     Create or update the administrator defined by ADMIN_* variables.
  up       Build, start, and health-check the app without migrations.
  down     Stop and remove application containers (uploads volume is retained).
  restart  Restart the application and receipt check containers.
  logs     Follow application and receipt check logs.
  status   Show application container status.
EOF
}

fail() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

require_runtime() {
  command -v docker >/dev/null 2>&1 || fail "Docker is not installed or not available in PATH."
  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required."
  [[ -f "$ENV_FILE" ]] || fail "Production environment file was not found: $ENV_FILE"
}

compose() {
  DOCKER_ENV_FILE="$ENV_FILE" docker compose \
    --project-directory "$PROJECT_DIR" \
    --env-file "$ENV_FILE" \
    "$@"
}

update_source() {
  if [[ "${SKIP_GIT_PULL:-0}" == "1" ]]; then
    printf 'Skipping Git update because SKIP_GIT_PULL=1.\n'
    return
  fi

  git -C "$PROJECT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
    || fail "The project directory is not a Git repository: $PROJECT_DIR"
  git -C "$PROJECT_DIR" pull --ff-only
}

deploy() {
  update_source
  compose --profile migrate run --rm --build migrate
  compose up -d --build --wait app receipt-check
  compose ps
}

case "${1:-}" in
  deploy)
    require_runtime
    deploy
    ;;
  migrate)
    require_runtime
    compose --profile migrate run --rm --build migrate
    ;;
  seed)
    require_runtime
    compose --profile seed run --rm --build seed
    ;;
  up)
    require_runtime
    compose up -d --build --wait app receipt-check
    compose ps
    ;;
  down)
    require_runtime
    compose down
    ;;
  restart)
    require_runtime
    compose restart app receipt-check
    compose ps
    ;;
  logs)
    require_runtime
    compose logs --tail="${LOG_TAIL:-200}" --follow app receipt-check
    ;;
  status)
    require_runtime
    compose ps
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage >&2
    exit 2
    ;;
esac
