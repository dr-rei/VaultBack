#!/usr/bin/env bash
# Puts the client tools VaultBack expects under tools/ on a Linux x64 CI runner.
# VaultBack never uses the OS PATH for dump, restore or binlog clients; this script places them
# where the app looks (tools/<engine>/linux-x64/bin), so the tests exercise the production lookup.
#
#   mysql:   links the distribution's MySQL 8 client (mysql, mysqldump, mysqlbinlog) into
#            tools/mysql/linux-x64/bin, the folder an operator fills by hand for native MySQL tools.
#   mariadb: installs the official MariaDB client pack through the app's own tool installer
#            (scripts/install-client-tools.ts), the same path the GUI's automatic setup uses.
set -euo pipefail

engine="${1:-}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
platform="linux-x64"

case "$engine" in
  mysql)
    if ! command -v mysqldump >/dev/null 2>&1 || ! command -v mysql >/dev/null 2>&1; then
      sudo apt-get update -qq
      sudo apt-get install -y -qq mysql-client
    fi
    if ! command -v mysqlbinlog >/dev/null 2>&1; then
      # Ubuntu ships mysqlbinlog with the server core package, not the client.
      sudo apt-get install -y -qq mysql-server-core-8.0 || true
    fi
    bin="$root/tools/mysql/$platform/bin"
    mkdir -p "$bin"
    for tool in mysql mysqldump mysqlbinlog; do
      source_path="$(command -v "$tool" || true)"
      if [ -z "$source_path" ]; then
        echo "Required MySQL client tool not found: $tool" >&2
        exit 1
      fi
      ln -sf "$source_path" "$bin/$tool"
    done
    "$bin/mysqldump" --version
    "$bin/mysqlbinlog" --version
    ;;
  mariadb)
    if [ -x "$root/tools/mariadb/$platform/bin/mariadb-dump" ]; then
      echo "MariaDB client pack already present (cache hit)."
    else
      (cd "$root" && npx tsx scripts/install-client-tools.ts)
    fi
    "$root/tools/mariadb/$platform/bin/mariadb-dump" --version
    "$root/tools/mariadb/$platform/bin/mariadb-binlog" --version
    ;;
  *)
    echo "Usage: scripts/setup-ci-tools.sh mysql|mariadb" >&2
    exit 2
    ;;
esac
