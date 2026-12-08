#!/usr/bin/env bash
# Проверка восстановления: последняя копия разворачивается во временном контейнере PostgreSQL
# и сверяется с рабочей базой. Рабочая база не меняется.
#   ./deploy/backup-check.sh          — последняя копия из хранилища S3 (если настроено), иначе с сервера
#   ./deploy/backup-check.sh ФАЙЛ     — конкретная копия (.sql.gz или зашифрованная .sql.gz.enc)
# Еженедельный запуск ставит ./deploy/setup-cron.sh; итог приходит оповещением.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/release.sh
. deploy/release.sh

mkdir -p backups/check .vols
NAME_CHECK="vols-backup-check-$$"
finish() {
  local rc=$?
  docker rm -f "$NAME_CHECK" >/dev/null 2>&1 || true
  rm -rf backups/check
  [ "$rc" -eq 0 ] || notify "проверка восстановления копии НЕ пройдена (код $rc). Журнал: /var/log/vols-backup.log"
}
trap finish EXIT

# 1. Какая копия.
SRC="${1:-}"
if [ -z "$SRC" ] && s3_enabled; then
  LATEST=$(vols_rclone lsf --files-only --include 'vols-*.sql.gz.enc' "$(s3_path)" | sort | tail -1)
  [ -n "$LATEST" ] || { echo "В хранилище $(s3_path) нет копий" >&2; exit 1; }
  echo "Скачиваю из хранилища: $LATEST"
  vols_rclone copyto "$(s3_path)$LATEST" "/backups/check/$LATEST"
  SRC="backups/check/$LATEST"
elif [ -z "$SRC" ]; then
  # Имена с датой — последняя по имени и есть самая свежая.
  SRC=$(find backups -maxdepth 1 -name 'vols-*.sql.gz' | sort | tail -1)
  [ -n "$SRC" ] || { echo "На сервере нет копий в backups/" >&2; exit 1; }
fi
[ -f "$SRC" ] || { echo "Нет файла $SRC" >&2; exit 1; }
DUMP="$SRC"
if [[ "$SRC" == *.enc ]]; then
  DUMP="backups/check/$(basename "${SRC%.enc}")"
  backup_decrypt "$SRC" "$DUMP" || { echo "Не удалось расшифровать — проверьте BACKUP_PASSPHRASE" >&2; exit 1; }
fi
gzip -t "$DUMP"

# Возраст копии — по имени vols-ГГГГММДД-ЧЧММ.
STAMP=$(basename "$DUMP" | sed -n 's/^vols-\([0-9]\{8\}\)-\([0-9]\{2\}\)\([0-9]\{2\}\).*/\1 \2:\3/p')
AGE_H=""
[ -z "$STAMP" ] || AGE_H=$((($(date +%s) - $(date -d "$STAMP" +%s)) / 3600))

# 2. Временный PostgreSQL того же образа, что и рабочая база.
DB_ID=$(vols_compose ps -q db | head -1)
IMAGE=$( [ -n "$DB_ID" ] && docker inspect -f '{{.Config.Image}}' "$DB_ID" || echo postgis/postgis:16-3.5)
echo "Разворачиваю $(basename "$DUMP") в $IMAGE"
docker run -d --rm --name "$NAME_CHECK" -e POSTGRES_PASSWORD=check "$IMAGE" >/dev/null
for ((i = 0; i < 90; i++)); do
  # По TCP: на время начальной настройки образа сервер слушает только сокет.
  docker exec "$NAME_CHECK" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1 && break
  sleep 1
done
docker exec "$NAME_CHECK" pg_isready -h 127.0.0.1 -U postgres >/dev/null
docker exec "$NAME_CHECK" psql -q -U postgres -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE vols NOLOGIN" -c "CREATE ROLE vols_app NOLOGIN" -c "CREATE DATABASE vols OWNER vols" >/dev/null
gunzip -c "$DUMP" | docker exec -i "$NAME_CHECK" psql -q -U postgres -d vols -v ON_ERROR_STOP=1 >/dev/null

# 3. Сверка с рабочей базой.
COUNTS="SELECT (SELECT count(*) FROM tenants), (SELECT count(*) FROM users), (SELECT count(*) FROM sites),
  (SELECT count(*) FROM cables), (SELECT count(*) FROM connections),
  (SELECT max(created_at) FROM drizzle.__drizzle_migrations)"
RESTORED=$(docker exec "$NAME_CHECK" psql -U postgres -d vols -tA -F ' ' -c "$COUNTS")
LIVE=$(vols_compose exec -T db psql -U vols -d vols -tA -F ' ' -c "$COUNTS" 2>/dev/null || echo "")
read -r R_TEN R_USR R_SITE R_CAB R_CONN R_MIG <<<"$RESTORED"
read -r L_TEN L_USR L_SITE L_CAB L_CONN L_MIG <<<"${LIVE:-- - - - - -}"
echo "В копии / в рабочей базе:"
printf '  %s: %s / %s\n' "операторов" "$R_TEN" "$L_TEN" "пользователей" "$R_USR" "$L_USR" "мест" "$R_SITE" "$L_SITE" \
  "кабелей" "$R_CAB" "$L_CAB" "соединений" "$R_CONN" "$L_CONN"

PROBLEMS=()
[ "$R_TEN" -gt 0 ] || PROBLEMS+=("в копии нет ни одного оператора")
[ -z "$AGE_H" ] || [ "$AGE_H" -le 48 ] || PROBLEMS+=("последней копии ${AGE_H} ч")
if [ ${#PROBLEMS[@]} -gt 0 ]; then
  printf '%s\n' "${PROBLEMS[@]}" >&2
  exit 1
fi

NOTE=""
# Не ошибка: после обновления версии копия до него остаётся со старой схемой до следующей ночной копии.
[ -z "$LIVE" ] || [ "$R_MIG" = "$L_MIG" ] || NOTE=" Схема базы в копии старее рабочей — копия сделана до обновления."
date +%s >.vols/last-backup-check
notify "проверка восстановления пройдена: копия $(basename "$DUMP")${AGE_H:+ (${AGE_H} ч назад)} разворачивается, операторов $R_TEN, мест $R_SITE, кабелей $R_CAB, соединений $R_CONN.$NOTE"
