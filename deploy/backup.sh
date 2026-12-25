#!/usr/bin/env bash
# The nightly database backup on the production server: dump, compress, encrypt, upload to the private R2 bucket,
# keep 30 days. Only Docker, openssl and gzip are needed; pg_dump and the AWS CLI run in containers.
#
#   bash deploy/backup.sh run      make a backup now (cron runs this every night)
#   bash deploy/backup.sh list     show the backups in the bucket
#   bash deploy/backup.sh verify   restore the newest backup into a throwaway database and count rows.
#                                  The live database is not touched.
#
# Reads the database address and the R2 key from /etc/msbd/backend.env and BACKUP_PASSPHRASE from
# /etc/msbd/backup.env. Without the passphrase a backup cannot be opened: keep a copy away from this server.
# No secret is printed, and none is passed as a command argument.
set -euo pipefail
umask 077

ENV_FILE="${MSBD_ENV_FILE:-/etc/msbd/backend.env}"
BACKUP_ENV_FILE="${MSBD_BACKUP_ENV_FILE:-/etc/msbd/backup.env}"
CA_FILE="${MSBD_CA_FILE:-/etc/msbd/db-ca.crt}"
PG_IMAGE=postgres:16
AWS_IMAGE=amazon/aws-cli:latest
KEEP_DAYS=30
KEEP_AT_LEAST=7

say() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }
fail() { say "BACKUP FAILED: $*" >&2; exit 1; }

# The last value of a name in an env file, without surrounding quotes.
value() {
  local line
  line="$(grep -E "^$2=" "$1" | tail -n 1 | tr -d '\r')" || fail "$2 is not set in $1"
  line="${line#*=}"
  case "$line" in \"*\") line="${line#\"}"; line="${line%\"}" ;; \'*\') line="${line#\'}"; line="${line%\'}" ;; esac
  [ -n "$line" ] || fail "$2 is empty in $1"
  printf '%s' "$line"
}

[ -r "$ENV_FILE" ] || fail "cannot read $ENV_FILE"
[ -r "$BACKUP_ENV_FILE" ] || fail "cannot read $BACKUP_ENV_FILE"
BACKUP_PASSPHRASE="$(value "$BACKUP_ENV_FILE" BACKUP_PASSPHRASE)"
BACKUP_BUCKET="$(value "$BACKUP_ENV_FILE" BACKUP_BUCKET)"
AWS_ACCESS_KEY_ID="$(value "$ENV_FILE" S3_ACCESS_KEY_ID)"
AWS_SECRET_ACCESS_KEY="$(value "$ENV_FILE" S3_SECRET_ACCESS_KEY)"
AWS_ENDPOINT_URL="$(value "$ENV_FILE" S3_ENDPOINT)"
AWS_DEFAULT_REGION=auto
[ "${#BACKUP_PASSPHRASE}" -ge 24 ] || fail "BACKUP_PASSPHRASE is shorter than 24 characters"
export BACKUP_PASSPHRASE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_ENDPOINT_URL AWS_DEFAULT_REGION

work="$(mktemp -d)"
scratch=""
clean() {
  [ -z "$scratch" ] || docker rm -f -v "$scratch" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap clean EXIT

aws() {
  docker run --rm -i -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_ENDPOINT_URL -e AWS_DEFAULT_REGION \
    "$AWS_IMAGE" "$@"
}

# "size name" of every backup, oldest first (the names sort by time).
backups() {
  local listing
  # An empty bucket makes `s3 ls` exit 1 without a message; the caller decides whether that is a problem.
  listing="$(aws s3 ls "s3://$BACKUP_BUCKET/" 2>"$work/ls.err")" || [ ! -s "$work/ls.err" ] \
    || fail "cannot list the bucket: $(tail -n 1 "$work/ls.err")"
  printf '%s\n' "$listing" | awk '$4 ~ /^matrimony-[0-9]+T[0-9]+Z\.sql\.gz\.enc$/ {print $3, $4}' | sort -k2
}

run() {
  local name size stored cutoff all old
  exec 9>"/tmp/msbd-backup-$(id -u).lock"
  flock -n 9 || fail "another backup is running"
  name="matrimony-$(date -u +%Y%m%dT%H%M%SZ).sql.gz.enc"
  say "backup start"

  PGDATABASE_URL="$(value "$ENV_FILE" MIGRATION_DATABASE_URL)"
  PGSSLMODE="${MSBD_SSLMODE:-verify-full}"
  PGSSLROOTCERT=/ca.crt
  export PGDATABASE_URL PGSSLMODE PGSSLROOTCERT
  # The owner role is needed: row-level security stops the runtime role (pg_dump then fails, it never skips rows).
  docker run --rm -e PGDATABASE_URL -e PGSSLMODE -e PGSSLROOTCERT -v "$CA_FILE:/ca.crt:ro" "$PG_IMAGE" \
    sh -c 'exec pg_dump --dbname="$PGDATABASE_URL" --no-owner --no-privileges' \
    | gzip -9 > "$work/dump.gz" || fail "the database could not be read"
  # pg_dump writes this line last, so its presence means the dump is whole.
  gunzip -c "$work/dump.gz" | tail -n 20 | grep -q 'PostgreSQL database dump complete' || fail "the dump is not complete"
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE \
    -in "$work/dump.gz" -out "$work/$name" || fail "encryption"

  size="$(wc -c < "$work/$name" | tr -d ' ')"
  aws s3 cp - "s3://$BACKUP_BUCKET/$name" --only-show-errors < "$work/$name" || fail "upload"
  all="$(backups)"
  stored="$(printf '%s\n' "$all" | awk -v n="$name" '$2 == n {print $1}')"
  if [ "$stored" != "$size" ]; then
    # A cut-off file must not stay as the newest backup.
    [ -z "$stored" ] || aws s3 rm "s3://$BACKUP_BUCKET/$name" --only-show-errors < /dev/null || true
    fail "the uploaded file has ${stored:-no} bytes, expected $size"
  fi
  say "uploaded $name ($size bytes)"

  # Only after a good upload: drop files older than KEEP_DAYS, but never the newest KEEP_AT_LEAST.
  cutoff="matrimony-$(date -u -d "$KEEP_DAYS days ago" +%Y%m%dT%H%M%SZ)"
  while read -r old; do
    [ -n "$old" ] && [[ "$old" < "$cutoff" ]] || continue
    aws s3 rm "s3://$BACKUP_BUCKET/$old" --only-show-errors < /dev/null || fail "removing $old"
    say "removed $old"
  done < <(printf '%s\n' "$all" | awk '{print $2}' | head -n -"$KEEP_AT_LEAST")
  say "BACKUP OK"
}

verify() {
  local newest ready=""
  newest="$(backups | tail -n 1 | awk '{print $2}')"
  [ -n "$newest" ] || fail "there is no backup in the bucket"
  say "testing $newest"
  aws s3 cp "s3://$BACKUP_BUCKET/$newest" - --only-show-errors < /dev/null > "$work/file.enc" || fail "download"
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE \
    -in "$work/file.enc" -out "$work/dump.gz" || fail "wrong passphrase or damaged file"
  gunzip -t "$work/dump.gz" || fail "damaged file"

  # No port and no network: nothing outside can reach this copy, and it is gone when the script ends.
  scratch="msbd-backup-verify-$$"
  docker run -d --name "$scratch" --network none --memory 512m -e POSTGRES_HOST_AUTH_METHOD=trust "$PG_IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    # Over TCP: the first start of the image answers only on its socket, then restarts.
    if docker exec "$scratch" pg_isready -q -h 127.0.0.1 -U postgres; then ready=1; break; fi
    sleep 1
  done
  [ -n "$ready" ] || fail "the test database did not start"
  gunzip -c "$work/dump.gz" \
    | docker exec -i "$scratch" psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 --quiet >/dev/null || fail "restore"
  docker exec "$scratch" psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 -At -F ': ' -c "
    select 'agencies', count(*) from matrimony.agencies
    union all select 'accounts', count(*) from matrimony.accounts
    union all select 'member_profiles', count(*) from matrimony.member_profiles
    union all select 'event_outbox', count(*) from matrimony.event_outbox" || fail "counting rows"
  say "RESTORE OK: $newest opens and restores"
}

case "${1:-}" in
  run) run ;;
  list) backups | awk '{printf "%s  %.1f MB\n", $2, $1 / 1048576}' ;;
  verify) verify ;;
  *) echo "usage: backup.sh run | list | verify" >&2; exit 2 ;;
esac
