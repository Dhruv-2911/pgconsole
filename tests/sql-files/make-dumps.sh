#!/usr/bin/env bash
# Makes tests/sql-files/pg_dump-<major>.sql for each installed PostgreSQL 16-19: objects.sql
# loaded into a scratch cluster by a non-superuser that owns the database, then a plain dump by
# that version's pg_dump with its default options. Run once by hand; the dumps are committed.
# Each cluster is made in a temporary folder, listens only on a socket there, and is removed.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
port=55480 # the socket's name; nothing listens on TCP

for major in 16 17 18 19; do
  bin="/usr/lib/postgresql/$major/bin"
  if [ ! -x "$bin/initdb" ]; then
    echo "PostgreSQL $major isn't installed: skipped"
    continue
  fi
  dir="$(mktemp -d)"
  trap '"$bin/pg_ctl" -D "$dir/data" -m immediate -w stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
  "$bin/initdb" -D "$dir/data" -U postgres --auth=trust -E UTF8 --no-locale >/dev/null
  "$bin/pg_ctl" -D "$dir/data" -l "$dir/server.log" -w -o "-p $port -k $dir -c listen_addresses=''" start >/dev/null
  psql=("$bin/psql" -X -q -v ON_ERROR_STOP=1 -h "$dir" -p "$port")
  "${psql[@]}" -U postgres -d postgres -c 'CREATE ROLE app LOGIN' -c 'CREATE DATABASE src OWNER app'
  "${psql[@]}" -U app -d src -f "$here/objects.sql" >/dev/null
  "$bin/pg_dump" -h "$dir" -p "$port" -U app -d src -f "$here/pg_dump-$major.sql"
  "$bin/pg_ctl" -D "$dir/data" -m fast -w stop >/dev/null
  rm -rf "$dir"
  trap - EXIT
  echo "pg_dump-$major.sql: $("$bin/pg_dump" --version)"
done
