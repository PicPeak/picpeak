#!/bin/sh
set -eu

cmd="${1:-}"
if [ -n "$cmd" ]; then
  shift
fi

case "$cmd" in
  doctor)
    # Mirror wait-for-db.sh: load auto-generated machine secrets when unset in
    # the environment so `docker exec ... picpeak doctor` authenticates against
    # Postgres and Redis on default Compose installs.
    for _pair in JWT_SECRET:jwt_secret DB_PASSWORD:db_password REDIS_PASSWORD:redis_password; do
      _var="${_pair%%:*}"
      _file="/run/secrets/${_pair##*:}"
      eval "_cur=\${$_var:-}"
      if [ -z "$_cur" ] && [ -s "$_file" ]; then
        export "$_var=$(cat "$_file")"
      fi
    done
    unset _pair _var _file _cur

    # Drop root privileges to nodejs (UID 1001) when available so storage write
    # probes test real runtime permissions and SQLite never creates root-owned
    # -wal/-shm files.
    if [ "$(id -u)" = "0" ] && command -v su-exec >/dev/null 2>&1 && id nodejs >/dev/null 2>&1; then
      exec su-exec nodejs node /app/scripts/doctor.js "$@"
    fi
    exec node /app/scripts/doctor.js "$@"
    ;;
  -h|--help|"")
    cat <<'EOF'
Usage: picpeak <command> [options]

Commands:
  doctor    Run deployment health diagnostics (see: picpeak doctor --help)
EOF
    exit 0
    ;;
  *)
    echo "Unknown picpeak command: $cmd" >&2
    echo "Run 'picpeak --help' for usage." >&2
    exit 1
    ;;
esac
