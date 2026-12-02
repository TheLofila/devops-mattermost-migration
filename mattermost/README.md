# Миграция Mattermost

Ветка `migration` переносит Mattermost 9.5.0 с MySQL 8.0 на PostgreSQL 15 и обновляет приложение до 12.0.1. Обе конфигурации используют один внешний том `romanov-pr4_mattermost_data` и одну bridge-сеть `romanov-pr4_mattermost_network` с меткой `romanov.practice=4`. HTTP опубликован на `127.0.0.1:8065`. Порты баз остаются внутри Docker.

## Подготовка учебного стенда

На выделенном раннере создайте защищённую внешнюю директорию `actions-runner-romanov/state/mattermost-practice04` в профиле пользователя. При необходимости укажите другую защищённую директорию в `MM_STATE_DIR`.

Скопируйте шаблон `.env.example` туда под именем `credentials.env` и заполните четыре переменные случайными 48-символьными значениями из `[a-f0-9]`. Введите те же значения в одноимённые GitHub Secrets. Смену паролей существующей базы выполняйте штатными средствами СУБД. Замена значений в Compose сама по себе пароль в базе не меняет.

```powershell
docker network create --driver bridge --label romanov.practice=4 romanov-pr4_mattermost_network
docker volume create --label romanov.practice=4 romanov-pr4_mattermost_data
docker compose --env-file "$env:MM_STATE_DIR/credentials.env" -f legacy/docker-compose.yml up -d --wait
node mattermost/seed.cjs
```

Файл `fixture.json` в защищённой директории связывает учебную учётную запись, команду, приватный канал, четыре сообщения и вложение с их реальными ID.

## Перенос

Workflow `Idempotent Mattermost Migration & Upgrade` запускается по `push` в `migration` и использует имеющийся раннер `romanov-windows`. После проверки базы и снимка данных повторный запуск пропускает резервное копирование и pgloader. Если workflow отсутствует в default branch, повторный запуск можно инициировать новым коммитом в `migration`.

Перенос проходит в схему, подготовленную штатной командой Mattermost `db migrate` версии 9.5.0. Основной pgloader выполняет перенос данных в готовую схему. `include drop` отдельно проверяется на намеренно частично заполненной одноразовой базе PostgreSQL. После переноса применяются схемы версий 9.11.0, 10.11.0 и 11.7.0. Итоговый контейнер 12.0.1 завершает обновление при запуске.

Маркер хранится в защищённой директории рядом с дампами и связан с идентификатором кластера PostgreSQL и контрольной суммой снимка. Маркер создаётся после проверки HTTP, SQL и содержимого исходного приватного канала. Старые контейнеры удаляются без флага удаления томов. Источник MySQL и копии пользовательских файлов доступны для восстановления из защищённого хранилища.

## После перезагрузки

Запустите Docker Desktop и существующий `Start-RomanovRunner.ps1`. При штатном запуске Docker использует уже созданные контейнеры. Для целевого развёртывания вручную из ветки `migration`:

```powershell
docker compose --env-file "$env:MM_STATE_DIR/credentials.env" -f docker-compose.prod.yml up -d --remove-orphans
curl.exe -fsS http://127.0.0.1:8065/api/v4/system/ping
```

Для остановки используйте `docker compose ... stop` с тем же файлом и проектом. Сохраните именованные тома, сеть, дампы, файлы состояния и источники.
