# shellcheck shell=bash
# Выбор релиза для развёртывания. Подключается из install.sh и update.sh.
# Релиз — опубликованный релиз GitHub, то есть тег на коммите в main (v1.2, v0.42, 1.0 — любой номер).

say() { printf '\n\033[1;34m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!! %s\033[0m\n' "$*"; }
confirm() { read -rp "$1 [y/N] " a; [[ "$a" =~ ^[YyДд] ]]; }

# Теги релизов, от новых к старым — по дате коммита, на который указывает тег (релизы
# выпускаются из main по очереди). Номер не важен: v0.42 и v0.5, 0.2 и v1.0 — что
# выпущено позже, то и новее. При одинаковой дате — по номеру.
release_tags() {
  git for-each-ref --sort=-v:refname --sort=-committerdate --format='%(refname:short)' 'refs/tags/v[0-9]*' 'refs/tags/[0-9]*'
}

# Последний стабильный релиз (теги с суффиксом вроде 1.2.0-rc1 пропускаются).
latest_release() { release_tags | grep -v -- '-' | head -1; }

# is_older A B — релиз A выпущен раньше B: его коммит — предок коммита B.
is_older() {
  [ "$(git rev-parse "$1^{commit}")" != "$(git rev-parse "$2^{commit}")" ] &&
    git merge-base --is-ancestor "$1^{commit}" "$2^{commit}"
}

# Это тег релиза (а не ветка@коммит)?
is_release() { [[ "$1" =~ ^v?[0-9] ]]; }

# Что развёрнуто сейчас: тег релиза или ветка@коммит.
current_release() { git describe --tags --exact-match 2>/dev/null || echo "$(git rev-parse --abbrev-ref HEAD)@$(git rev-parse --short HEAD)"; }

# Версия для показа в интерфейсе и /health: v1.2.0, либо v1.2.0-3-gabc123 для промежуточных сборок.
app_version() { git describe --tags --always; }

# switch_release [версия] — получает релизы с GitHub и переключает рабочую копию.
# Без аргумента — последний релиз. Можно указать ветку (main) для проверки неопубликованного кода.
# Печатает выбранную версию.
switch_release() {
  local want="${1:-}"
  git fetch --quiet --tags --force origin >&2
  if [ -z "$want" ]; then
    want=$(latest_release)
    if [ -z "$want" ]; then
      echo "В репозитории ещё нет релизов. Опубликуйте релиз на GitHub (тег вида 0.1.0 или v0.1.0)" >&2
      echo "или укажите ветку явно, например main." >&2
      return 1
    fi
  fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "В файлах на сервере есть локальные правки, переключение отменено:" >&2
    git status --short --untracked-files=no >&2
    return 1
  fi
  if git rev-parse -q --verify "refs/tags/$want^{commit}" >/dev/null; then
    git -c advice.detachedHead=false checkout --quiet "refs/tags/$want" >&2
  elif git rev-parse -q --verify "refs/remotes/origin/$want" >/dev/null; then
    git checkout --quiet -B "$want" "origin/$want" >&2
  else
    echo "Нет релиза или ветки «$want». Последние релизы:" >&2
    release_tags | head -10 >&2
    return 1
  fi
  echo "$want"
}

# set_env КЛЮЧ ЗНАЧЕНИЕ — записывает значение в .env.prod (значение без одинарных кавычек).
set_env() {
  if grep -q "^$1=" .env.prod; then
    sed -i "s|^$1=.*|$1='$2'|" .env.prod
  else
    printf "%s='%s'\n" "$1" "$2" >> .env.prod
  fi
}

# env_value КЛЮЧ — значение из .env.prod (пусто, если нет файла или ключа).
env_value() {
  # Файла ещё нет при первой установке: это не ошибка (иначе set -e молча завершит скрипт).
  [ -f .env.prod ] || return 0
  sed -n "s/^$1='\{0,1\}\([^']*\)'\{0,1\}\$/\1/p" .env.prod | tail -1
}

# vols_compose … — docker compose с файлами и настройками стенда.
# Если ВОЛС стоит за чужим веб-сервером (EDGE_NETWORK), подключается docker-compose.edge.yml.
vols_compose() {
  local files=(-f docker-compose.prod.yml)
  [ -n "$(env_value EDGE_NETWORK)" ] && files+=(-f docker-compose.edge.yml)
  docker compose --env-file .env.prod "${files[@]}" "$@"
}

# ensure_admin — если на установке ещё нет ни одного пользователя с паролем, спросить данные
# первого администратора и создать его (владелец всех операторов установки).
ensure_admin() {
  if vols_compose run --rm -T api node dist/create-admin.js --check >/dev/null 2>&1; then return 0; fi
  say "Первый администратор"
  echo "Вход на сайт — по e-mail и паролю. Остальных сотрудников администратор пригласит из раздела «Пользователи»."
  local email name pass pass2
  while true; do
    read -rp "E-mail администратора: " email
    [[ "$email" == *@* ]] && break
    echo "Нужен e-mail."
  done
  read -rp "Имя и фамилия: " name
  [ -n "$name" ] || name="Администратор"
  while true; do
    read -rsp "Пароль (не короче 8 символов): " pass; echo
    read -rsp "Пароль ещё раз: " pass2; echo
    [ "${#pass}" -ge 8 ] && [ "$pass" = "$pass2" ] && break
    echo "Пароль короче 8 символов или не совпадает, ещё раз."
  done
  # Пароль — через stdin, чтобы его не было в списке процессов и истории команд.
  printf '%s' "$pass" | vols_compose run --rm -T api node dist/create-admin.js --email "$email" --name "$name"
}

# Адрес сайта для ссылок в письмах: https://<домен>, если сайт открыт по домену и адрес ещё не задан.
ensure_public_url() {
  [ -n "$(env_value PUBLIC_URL)" ] && return 0
  local host
  host=$(env_value PUBLIC_DOMAIN)
  [ -n "$host" ] || host=$(env_value SITE_ADDRESS)
  case "$host" in
    "" | :* | *[!a-zA-Z0-9.-]* | [0-9]*.[0-9]*.[0-9]*.[0-9]*) return 0 ;; # по IP или порту — ссылки не построить
  esac
  set_env PUBLIC_URL "https://$host"
}

# ---------------------------------------------------------------- оповещения

# Имя установки в оповещениях: домен сайта или имя сервера.
instance_name() {
  local n
  n=$(env_value PUBLIC_DOMAIN)
  [ -n "$n" ] || n=$(env_value SITE_ADDRESS)
  case "$n" in "" | :*) n=$(hostname) ;; esac
  echo "$n"
}

json_string() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/}
  s=${s//$'\t'/ }
  printf '"%s"' "$s"
}

# notify "текст" — оповещение в Telegram и/или на вебхук (настройки ALERT_* в .env.prod).
# Без настроек текст только печатается: его увидит тот, кто читает журнал cron.
notify() {
  local text token chat hook
  text="ВОЛС $(instance_name): $1"
  echo "$text" >&2
  token=$(env_value ALERT_TELEGRAM_BOT_TOKEN)
  chat=$(env_value ALERT_TELEGRAM_CHAT_ID)
  hook=$(env_value ALERT_WEBHOOK_URL)
  if [ -n "$token" ] && [ -n "$chat" ]; then
    # Адрес с токеном — через stdin, чтобы токена не было в списке процессов.
    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$token" |
      curl -fsS -m 20 -o /dev/null -K - --data-urlencode "chat_id=$chat" --data-urlencode "text=$text" ||
      warn "Не удалось отправить оповещение в Telegram"
  fi
  if [ -n "$hook" ]; then
    curl -fsS -m 20 -o /dev/null -H 'Content-Type: application/json' \
      --data "{\"text\":$(json_string "$text"),\"instance\":$(json_string "$(instance_name)")}" "$hook" ||
      warn "Не удалось отправить оповещение на вебхук"
  fi
  return 0
}

# ---------------------------------------------------------------- внешнее хранилище копий (S3)

s3_enabled() { [ -n "$(env_value BACKUP_S3_BUCKET)" ]; }

# Путь к копиям в хранилище: s3:бакет/префикс/
s3_path() {
  local prefix
  prefix=$(env_value BACKUP_S3_PREFIX)
  [ -z "$prefix" ] || prefix="${prefix%/}/"
  echo "s3:$(env_value BACKUP_S3_BUCKET)/$prefix"
}

# vols_rclone … — rclone в контейнере, каталог backups смонтирован как /backups.
# Ключи передаются через окружение docker, а не в командной строке.
vols_rclone() {
  RCLONE_CONFIG_S3_TYPE=s3 \
    RCLONE_CONFIG_S3_PROVIDER=Other \
    RCLONE_CONFIG_S3_ENDPOINT="$(env_value BACKUP_S3_ENDPOINT)" \
    RCLONE_CONFIG_S3_REGION="$(env_value BACKUP_S3_REGION)" \
    RCLONE_CONFIG_S3_ACCESS_KEY_ID="$(env_value BACKUP_S3_ACCESS_KEY)" \
    RCLONE_CONFIG_S3_SECRET_ACCESS_KEY="$(env_value BACKUP_S3_SECRET_KEY)" \
    docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/backups:/backups" \
    -e RCLONE_CONFIG_S3_TYPE -e RCLONE_CONFIG_S3_PROVIDER -e RCLONE_CONFIG_S3_ENDPOINT -e RCLONE_CONFIG_S3_REGION \
    -e RCLONE_CONFIG_S3_ACCESS_KEY_ID -e RCLONE_CONFIG_S3_SECRET_ACCESS_KEY \
    -e RCLONE_S3_NO_CHECK_BUCKET=true -e RCLONE_CONFIG=/dev/null \
    "${RCLONE_IMAGE:-rclone/rclone:1.68}" "$@"
}

# Шифрование копий для внешнего хранилища: AES-256, ключ из пароля BACKUP_PASSPHRASE.
backup_encrypt() { VOLS_BACKUP_PASS="$(env_value BACKUP_PASSPHRASE)" openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:VOLS_BACKUP_PASS -in "$1" -out "$2"; }
backup_decrypt() { VOLS_BACKUP_PASS="$(env_value BACKUP_PASSPHRASE)" openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:VOLS_BACKUP_PASS -in "$1" -out "$2"; }

# ---------------------------------------------------------------- обновление без остановки

# wait_healthy КОНТЕЙНЕР [секунд] — ждёт, пока проверка здоровья контейнера не станет healthy.
wait_healthy() {
  local id=$1 limit=${2:-120} status i
  for ((i = 0; i < limit; i++)); do
    status=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo gone)
    case "$status" in
      healthy) return 0 ;;
      unhealthy | exited | dead | gone) return 1 ;;
    esac
    sleep 1
  done
  return 1
}

# roll_api — API новой версии запускается рядом с прежним; когда новый здоров, прежний
# останавливается (дорабатывает начатые запросы). Caddy отправляет запросы на все живые экземпляры.
# Если новая версия не поднялась, прежняя продолжает работать.
roll_api() {
  local old new id
  old=$(vols_compose ps -q api)
  if [ -z "$old" ]; then
    vols_compose up -d --no-deps api
    wait_healthy "$(vols_compose ps -q api | head -1)" || { warn "API не запустился"; vols_compose logs --tail 50 api; return 1; }
    return 0
  fi
  vols_compose up -d --no-deps --no-recreate --scale api=$(($(wc -l <<<"$old") + 1)) api
  new=$(vols_compose ps -q api | grep -vxF "$old" || true)
  if [ -z "$new" ] || ! wait_healthy "$new"; then
    warn "API новой версии не запустился — продолжает работать прежняя версия. Журнал нового экземпляра:"
    [ -z "$new" ] || { docker logs --tail 50 "$new" 2>&1 || true; docker rm -f "$new" >/dev/null; }
    return 1
  fi
  for id in $old; do
    docker stop -t 30 "$id" >/dev/null
    docker rm "$id" >/dev/null
  done
  vols_compose up -d --no-deps --no-recreate --scale api=1 api
  # Пока Caddy не забыл адрес прежнего экземпляра, не трогаем его конфигурацию (roll_web):
  # перезагрузка оборвала бы запросы, которые как раз переходят на новый экземпляр.
  sleep 5
}

# roll_web — веб обновляется без перезапуска Caddy: новые файлы кладутся в том, который он раздаёт,
# а изменённая конфигурация перечитывается на ходу (caddy reload), не разрывая соединений.
# Контейнер пересоздаётся (несколько секунд), только если сменилась версия самого Caddy
# или контейнер ещё прежнего устройства (файлы в образе).
roll_web() {
  local cur
  cur=$(vols_compose ps -q web | head -1)
  if [ -n "$cur" ] && docker exec "$cur" test -x /usr/local/bin/vols-web-sync 2>/dev/null &&
    [ "$(docker exec "$cur" caddy version)" = "$(vols_compose run --rm --no-deps -T --entrypoint caddy web version)" ]; then
    vols_compose run --rm --no-deps -T --entrypoint cat web /etc/caddy/Caddyfile |
      docker exec -i "$cur" sh -c 'set -e; cat >/etc/caddy/Caddyfile.new
        if ! caddy reload --config /etc/caddy/Caddyfile.new --adapter caddyfile >/tmp/reload.log 2>&1; then
          cat /tmp/reload.log; rm -f /etc/caddy/Caddyfile.new; exit 1
        fi
        mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile'
    vols_compose run --rm --no-deps -T --entrypoint /usr/local/bin/vols-web-sync web
    return 0
  fi
  [ -z "$cur" ] || warn "Обновился сам веб-сервер — он перезапустится на несколько секунд"
  vols_compose up -d --no-deps web
}
