#!/bin/sh
# Файлы веба раздаются из тома /srv, а не из образа: обновление релиза подменяет их,
# не перезапуская Caddy (deploy/update.sh), — открытые вкладки и HTTPS не прерываются.
# Сначала ресурсы (у них в имени хеш, прежние нужны вкладкам, открытым до обновления),
# затем index.html одной атомарной заменой. Ресурсы прежних версий старше 30 дней удаляются.
set -eu
SRC=/opt/vols-web
DST=/srv
mkdir -p "$DST"
for f in "$SRC"/* "$SRC"/.[!.]*; do
  [ -e "$f" ] || continue
  name=$(basename "$f")
  [ "$name" = index.html ] && continue
  cp -R "$f" "$DST/"
done
cp "$SRC/index.html" "$DST/.index.html.new"
mv -f "$DST/.index.html.new" "$DST/index.html"
[ -d "$DST/assets" ] && find "$DST/assets" -type f -mtime +30 -delete
echo "Веб: файлы версии обновлены"
