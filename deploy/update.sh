#!/usr/bin/env bash
# Переход на другой релиз GitHub без остановки сайта: резервная копия, новый код, сборка образов,
# миграции, затем API и веб переключаются на новую версию, не прерывая работу. Данные сохраняются.
#   ./deploy/update.sh            — на последний релиз
#   ./deploy/update.sh v0.2.0     — на конкретный релиз (в том числе откат на прежний)
#   ./deploy/update.sh main       — на текущий main (неопубликованный код, для проверки)
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=deploy/release.sh
. deploy/release.sh

if [ -z "${VOLS_RELEASE_READY:-}" ]; then
  FROM=$(current_release)
  say "Сейчас развёрнуто: $FROM"

  if vols_compose ps --status running --services 2>/dev/null | grep -qx db; then
    say "Резервная копия базы перед обновлением"
    ./deploy/backup.sh --local
  fi

  TO=$(switch_release "${1:-}")
  if is_release "$FROM" && is_release "$TO" && is_older "$TO" "$FROM"; then
    warn "Откат с $FROM на $TO. Миграции базы не откатываются: если более новая версия меняла схему,"
    warn "старый код может с ней не работать. Тогда восстановите копию, сделанную выше (см. deploy/DOCKER.md)."
    if ! confirm "Продолжить откат?"; then
      git -c advice.detachedHead=false checkout --quiet "${FROM%@*}" 2>/dev/null || true
      exit 1
    fi
  fi
  say "Переход на $TO"
  # Остальное выполняет скрипт из нового релиза.
  VOLS_RELEASE_READY=1 VOLS_PREV_RELEASE="$FROM" exec ./deploy/update.sh
fi

set_env VOLS_VERSION "$(app_version)"
ensure_public_url
# С версии со входом по паролю: общий пароль сайта (basic auth) убран, поэтому режим выбора
# оператора заголовком выключается до пересборки — иначе API на минуту был бы открыт без входа.
set_env ALLOW_TENANT_HEADER "false"

say "Сборка образов (сайт пока работает на прежней версии)"
vols_compose build

# База пересоздаётся, только если изменились её настройки или образ.
vols_compose up -d --wait db

# Миграции — до переключения: прежняя версия API в это время продолжает работать,
# поэтому миграции совместимы с предыдущим релизом (см. README, «Миграции»).
say "Миграции базы данных"
vols_compose run --rm --no-deps api node dist/migrate.js

say "Переключение API на новую версию без остановки"
if ! roll_api; then
  warn "Обновление остановлено: сайт работает на прежней версии, но код на сервере уже новый."
  [ -z "${VOLS_PREV_RELEASE:-}" ] || warn "Вернуть код к прежнему релизу: ./deploy/update.sh ${VOLS_PREV_RELEASE%@*}"
  exit 1
fi

say "Обновление веба"
roll_web

ensure_admin

# Расписание копий и мониторинга — у установок, где его ещё нет, и с новыми задачами.
./deploy/setup-cron.sh

# Старые образы после пересборки больше не нужны.
docker image prune -f >/dev/null

vols_compose ps
say "Готово: версия $(app_version)"
