#!/usr/bin/env bash
# Мониторинг установки — запускается cron каждые 5 минут (./deploy/setup-cron.sh).
# Проверяет: сайт и база отвечают, контейнеры работают, место на диске, свежесть копий,
# срок HTTPS-сертификата и ошибки сервера в журнале API.
# О новой проблеме — оповещение сразу, о длящейся — раз в 6 часов, о решённой — «восстановлено».
#   ./deploy/monitor.sh          — проверить и оповестить
#   ./deploy/monitor.sh --print  — только показать результат, без оповещений
# Пороги в .env.prod: MONITOR_DISK_PERCENT (90), MONITOR_BACKUP_HOURS (26), MONITOR_CERT_DAYS (14).
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
# shellcheck source=deploy/release.sh
. deploy/release.sh

PRINT=""
[ "${1:-}" = "--print" ] && PRINT=1
mkdir -p .vols
STATE=.vols/monitor-state
NOW=$(date +%s)
num() { local v; v=$(env_value "$1"); [[ "$v" =~ ^[0-9]+$ ]] && echo "$v" || echo "$2"; }

declare -A PROBLEM=()
problem() { PROBLEM[$1]=$2; }

# 1. Сайт и база: /health отвечает {"ok":true}. Сначала по адресу сайта (DNS, HTTPS, веб-сервер), затем локально.
URL=$(env_value PUBLIC_URL)
if [ -z "$URL" ]; then
  BIND=$(env_value WEB_HTTP_BIND)
  URL="http://127.0.0.1:${BIND##*:}"
  [ -n "$BIND" ] || URL="http://127.0.0.1"
fi
BODY=$(curl -sS -m 15 "$URL/health" 2>&1)
if [[ "$BODY" != *'"ok":true'* ]]; then
  case "$BODY" in
    *'"db":"error"'*) problem health "база данных не отвечает ($URL/health)" ;;
    *) problem health "сайт не отвечает: $URL/health — ${BODY:0:200}" ;;
  esac
fi

# 2. Контейнеры.
for svc in db api web; do
  state=$(vols_compose ps -a --format '{{.State}} {{.Health}}' "$svc" 2>/dev/null | head -1)
  state=${state% }
  case "$state" in
    "running healthy" | running) ;;
    "running starting") ;;
    "") problem "container-$svc" "контейнер $svc не создан" ;;
    *) problem "container-$svc" "контейнер $svc: $state" ;;
  esac
done

# 3. Место на диске: корень и каталог Docker.
LIMIT=$(num MONITOR_DISK_PERCENT 90)
while read -r use mount; do
  use=${use%\%}
  [[ "$use" =~ ^[0-9]+$ ]] && [ "$use" -ge "$LIMIT" ] && problem "disk-$mount" "диск $mount заполнен на $use%"
done < <(df -P / "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /)" 2>/dev/null | awk 'NR>1 {print $5, $6}' | sort -u)

# 4. Копии: если ежедневная копия включена — последняя удачная не старше порога.
if grep -qF "$PWD/deploy/backup.sh" <<<"$(crontab -l 2>/dev/null)"; then
  HOURS=$(num MONITOR_BACKUP_HOURS 26)
  LAST=$(cut -f1 .vols/last-backup 2>/dev/null || echo 0)
  if [ "$LAST" = 0 ]; then
    SET_AT=$(cat .vols/cron-installed 2>/dev/null || echo "$NOW")
    [ "$SET_AT" -lt $((NOW - HOURS * 3600)) ] && problem backup "ещё ни одной удачной резервной копии"
  elif [ $((NOW - LAST)) -gt $((HOURS * 3600)) ]; then
    problem backup "последняя удачная резервная копия $(((NOW - LAST) / 3600)) ч назад"
  fi
fi

# 5. HTTPS-сертификат: Caddy продлевает его за 30 дней; если осталось меньше порога — продление не работает.
if [[ "$URL" == https://* ]]; then
  HOST=${URL#https://}
  HOST=${HOST%%/*}
  END=$(echo | timeout 15 openssl s_client -servername "${HOST%%:*}" -connect "$HOST$([[ "$HOST" == *:* ]] || echo :443)" 2>/dev/null |
    openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  if [ -n "$END" ]; then
    DAYS=$((($(date -d "$END" +%s) - NOW) / 86400))
    [ "$DAYS" -ge "$(num MONITOR_CERT_DAYS 14)" ] || problem cert "HTTPS-сертификат истекает через $DAYS дн. — продление не работает, см. журнал web"
  fi
fi

# 6. Ошибки сервера в журнале API с прошлой проверки (событие, а не состояние).
SINCE=$(cat .vols/monitor-last-run 2>/dev/null || echo $((NOW - 300)))
ERRORS=$(vols_compose logs --no-log-prefix --since "$(date -u -d "@$SINCE" +%Y-%m-%dT%H:%M:%SZ)" api 2>/dev/null |
  grep -E '"level":(50|60)' || true)
[ -n "$PRINT" ] || echo "$NOW" >.vols/monitor-last-run

# ---------------------------------------------------------------- итог

if [ -n "$PRINT" ]; then
  if [ ${#PROBLEM[@]} -eq 0 ]; then echo "Всё в порядке ($URL)"; else printf '%s\n' "${PROBLEM[@]}"; fi
  [ -z "$ERRORS" ] || echo "Ошибок сервера в журнале API за 5 минут: $(wc -l <<<"$ERRORS")"
  exit 0
fi

# Об ошибках — не чаще раза в 30 минут; пока сайт или база недоступны, они и так понятны.
if [ -n "$ERRORS" ] && [ -z "${PROBLEM[health]:-}" ]; then
  LAST_ERR=$(cat .vols/monitor-errors-notified 2>/dev/null || echo 0)
  COUNT=$(($(cat .vols/monitor-errors-pending 2>/dev/null || echo 0) + $(wc -l <<<"$ERRORS")))
  if [ $((NOW - LAST_ERR)) -ge 1800 ]; then
    MSG=$(tail -1 <<<"$ERRORS" | sed -n 's/.*"msg":"\([^"]\{0,200\}\).*/\1/p')
    notify "ошибок сервера в журнале API: $COUNT${MSG:+, последняя: $MSG}. Подробно: ./deploy/logs.sh api"
    echo "$NOW" >.vols/monitor-errors-notified
    COUNT=0
  fi
  echo "$COUNT" >.vols/monitor-errors-pending
fi

# Состояние: ключ, с какого времени, когда последний раз оповещали, текст.
declare -A SINCE_AT=() NOTIFIED=() TEXT=()
if [ -f "$STATE" ]; then
  while IFS=$'\t' read -r key since notified text; do
    [ -n "$key" ] || continue
    SINCE_AT[$key]=$since
    NOTIFIED[$key]=$notified
    TEXT[$key]=$text
  done <"$STATE"
fi
TMP=$(mktemp)
for key in "${!PROBLEM[@]}"; do
  since=${SINCE_AT[$key]:-$NOW}
  notified=${NOTIFIED[$key]:-0}
  if [ "$notified" = 0 ]; then
    notify "⚠ ${PROBLEM[$key]}"
    notified=$NOW
  elif [ $((NOW - notified)) -ge 21600 ]; then
    notify "⚠ всё ещё: ${PROBLEM[$key]} (с $(date -d "@$since" '+%d.%m %H:%M'))"
    notified=$NOW
  fi
  printf '%s\t%s\t%s\t%s\n' "$key" "$since" "$notified" "${PROBLEM[$key]//$'\t'/ }" >>"$TMP"
done
for key in "${!SINCE_AT[@]}"; do
  [ -n "${PROBLEM[$key]:-}" ] || notify "✅ снова в порядке: «${TEXT[$key]:-$key}» (было с $(date -d "@${SINCE_AT[$key]}" '+%d.%m %H:%M'))"
done
mv "$TMP" "$STATE"
