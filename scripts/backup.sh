#!/bin/sh
# Usage: backup.sh <host> <user> <database> <dir> [keep]   (PGPASSWORD must be set)
set -eu
HOST=$1; USER=$2; DB=$3; DIR=$4; KEEP=${5:-14}
mkdir -p "$DIR"
FILE="$DIR/${DB}-$(date +%Y%m%d-%H%M%S).sql.gz"
pg_dump -h "$HOST" -U "$USER" "$DB" | gzip > "$FILE"
echo "Backup written: $FILE"
ls -1t "$DIR"/${DB}-*.sql.gz | tail -n +$((KEEP + 1)) | xargs -r rm --
# Restore: gunzip -c backups/FILE.sql.gz | psql -h HOST -U USER DB
