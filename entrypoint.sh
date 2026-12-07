#!/bin/sh
# Starts as root only long enough to make the data folder writable, then runs the app
# as the unprivileged "app" user. This lets bind mounts work (e.g. ZimaOS/CasaOS
# /DATA/AppData/...), which are created owned by root.
set -e
DATA_DIR="$(dirname "${DB_PATH:-/data/reservations.db}")"
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  chown -R app:app "$DATA_DIR" 2>/dev/null || echo "warning: could not change owner of $DATA_DIR" >&2
  exec setpriv --reuid=app --regid=app --init-groups "$@"
fi
exec "$@"
