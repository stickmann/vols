#!/usr/bin/env bash
# Резервная копия базы: в ./backups на сервере и, если настроено, во внешнее хранилище S3 — зашифрованной.
#   ./deploy/backup.sh           — копия на сервере и в хранилище
#   ./deploy/backup.sh --local   — только на сервере (так делает update.sh перед обновлением)
# Ежедневный запуск и проверку восстановления ставит ./deploy/setup-cron.sh.
# Если копия не получилась — оповещение (ALERT_* в .env.prod, см. deploy/README.md).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/release.sh
. deploy/release.sh

LOCAL_ONLY=""
[ "${1:-}" = "--local" ] && LOCAL_ONLY=1

mkdir -p backups .vols
chmod 700 backups
NAME="vols-$(date +%Y%m%d-%H%M).sql.gz"
FILE="backups/$NAME"

finish() {
  local rc=$?
  rm -f "$FILE.part" "$FILE.enc"
  [ "$rc" -eq 0 ] || notify "резервная копия не сделана (код $rc). Журнал: /var/log/vols-backup.log"
}
trap finish EXIT

vols_compose exec -T db pg_dump -U vols -d vols | gzip >"$FILE.part"
gzip -t "$FILE.part"
mv "$FILE.part" "$FILE"
find backups -maxdepth 1 -name 'vols-*.sql.gz' -mtime +"$(env_value BACKUP_KEEP_DAYS | grep -E '^[0-9]+$' || echo 14)" -delete
echo "Копия на сервере: $FILE ($(du -h "$FILE" | cut -f1))"

S3="не настроено"
if [ -z "$LOCAL_ONLY" ] && s3_enabled; then
  [ -n "$(env_value BACKUP_PASSPHRASE)" ] || {
    echo "Для копий во внешнем хранилище задайте BACKUP_PASSPHRASE в .env.prod" >&2
    exit 1
  }
  backup_encrypt "$FILE" "$FILE.enc"
  vols_rclone copyto "/backups/$NAME.enc" "$(s3_path)$NAME.enc"
  KEEP=$(env_value BACKUP_S3_KEEP_DAYS | grep -E '^[0-9]+$' || echo 30)
  vols_rclone delete --min-age "${KEEP}d" --include 'vols-*.sql.gz.enc' "$(s3_path)"
  S3="$(s3_path)$NAME.enc"
  echo "Копия в хранилище: $S3"
fi

# Для мониторинга: когда была последняя удачная копия.
printf '%s\t%s\t%s\n' "$(date +%s)" "$FILE" "$S3" >.vols/last-backup
