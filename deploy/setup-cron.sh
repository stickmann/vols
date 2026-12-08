#!/usr/bin/env bash
# Расписание обслуживания в crontab пользователя (повторный запуск ничего не дублирует):
#   каждые 5 минут  — мониторинг (deploy/monitor.sh);
#   ежедневно 03:15 — резервная копия (deploy/backup.sh), на сервере и в S3, если настроено;
#   по воскресеньям 05:30 — проверка восстановления последней копии (deploy/backup-check.sh).
#   ./deploy/setup-cron.sh           — поставить или обновить
#   ./deploy/setup-cron.sh --remove  — убрать
# Журналы — в /var/log/vols-*.log (ротация — через logrotate, ставится здесь же, если есть права).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/release.sh
. deploy/release.sh

if ! command -v crontab >/dev/null 2>&1; then
  warn "Нет cron (команды crontab): копии и мониторинг по расписанию не поставлены. Установите cron (apt install cron) и запустите ./deploy/setup-cron.sh"
  exit 0
fi

DIR=$PWD
BEGIN="# >>> ВОЛС $DIR (deploy/setup-cron.sh)"
END="# <<< ВОЛС $DIR"

# Текущий crontab без нашего блока и без строк, которые раньше добавляли вручную по README.
CURRENT=$(crontab -l 2>/dev/null | sed "\|^$BEGIN\$|,\|^$END\$|d" | grep -vF "$DIR/deploy/" | grep -vF "cd $DIR && ./deploy/" || true)

if [ "${1:-}" = "--remove" ]; then
  printf '%s\n' "$CURRENT" | sed '/^$/d' | crontab -
  say "Расписание ВОЛС убрано"
  exit 0
fi

LOG=/var/log
[ -w "$LOG" ] || LOG="$DIR/.vols"
mkdir -p .vols
{
  [ -z "$CURRENT" ] || printf '%s\n' "$CURRENT"
  echo "$BEGIN"
  echo "*/5 * * * * $DIR/deploy/monitor.sh >> $LOG/vols-monitor.log 2>&1"
  echo "15 3 * * * $DIR/deploy/backup.sh >> $LOG/vols-backup.log 2>&1"
  echo "30 5 * * 0 $DIR/deploy/backup-check.sh >> $LOG/vols-backup.log 2>&1"
  echo "$END"
} | crontab -
[ -f .vols/cron-installed ] || date +%s >.vols/cron-installed

if [ -d /etc/logrotate.d ] && [ -w /etc/logrotate.d ]; then
  cat >/etc/logrotate.d/vols <<CONF
$LOG/vols-monitor.log $LOG/vols-backup.log {
  weekly
  rotate 8
  compress
  missingok
  notifempty
}
CONF
fi

say "Расписание обслуживания поставлено"
echo "  мониторинг — каждые 5 минут, журнал $LOG/vols-monitor.log"
echo "  резервная копия — ежедневно в 03:15$(s3_enabled && echo ", в том числе в хранилище $(s3_path)" || true), журнал $LOG/vols-backup.log"
echo "  проверка восстановления — по воскресеньям в 05:30"
if [ -z "$(env_value ALERT_TELEGRAM_BOT_TOKEN)$(env_value ALERT_WEBHOOK_URL)" ]; then
  warn "Оповещения не настроены: о проблемах будет только запись в журнале. Как подключить Telegram — deploy/README.md, «Оповещения»."
fi
if ! s3_enabled; then
  warn "Копии хранятся только на этом сервере. Хранилище S3 для копий вне сервера — deploy/README.md, «Резервные копии»."
fi
