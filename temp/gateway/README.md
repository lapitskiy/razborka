# LLM Gateway (mock + реестр реальных провайдеров)

OpenAI-совместимый endpoint для Theia AI. Модели `mock-*` отвечают
синтетически (цель для тестов). Любой другой `model`, найденный в реестре,
проксируется к реальному OpenAI-совместимому провайдеру (OpenRouter,
Yandex AI Studio, RouterAI и т. п.) с SSE pass-through и отменой.

## Пополнение через ЮKassa

Для включения задайте `YOOKASSA_SECRET_KEY` в защищённом
`~/.config/medoed/gateway.env`, а `MEDOED_PUBLIC_URL` — как публичный HTTPS origin.
Shop ID и переключатель приёма сохраняются через вкладку Finance админки
в `billing.payments`; переменная `YOOKASSA_SHOP_ID` больше не используется. Смена магазина разрешена, только когда незавершённых
заказов нет: иначе сверка потеряет связь с магазином. Заказы, созданные до
появления этой колонки, остаются без магазина, не отправляются в API и требуют
ручной проверки. Отключение приёма блокирует лишь новые платежи: сверка и
уведомления по уже созданным заказам продолжают работать. Нужны PostgreSQL ledger
и ключ gateway admin. В кабинете ЮKassa настройте
уведомления `payment.succeeded` и `payment.canceled` на
`https://<домен>/auth/api/payments/yookassa/webhook`. Публичный URL нужно передать
через переменную окружения `MEDOED_PUBLIC_URL` при запуске Compose; его значение
из `gateway.env` переопределяется настройкой Compose. В Finance админки задайте
ставку НДС, признак предмета и способ расчёта для чека; значения должен определить
бухгалтер с учётом вида услуги, налогового режима и 54-ФЗ. Без них новые заказы не
создаются. На странице Finance покупатель указывает email для получения чека. Email и
реквизиты чека сохраняются в заказе для неизменного повторного запроса при сбое и не
показываются в истории. Старые незавершённые заказы без чека переводятся на ручную
проверку, если ещё не привязаны к платежу ЮKassa. Для предоплаты уточните у бухгалтера
и ЮKassa необходимость закрывающего чека: его формирование здесь не реализовано.
Проверьте настройки кассы и сценарий в тестовом магазине до боевых платежей.

Курс USD/RUB загружается с официального сайта ЦБ РФ при запуске gateway и затем
каждый час. Последний успешный курс и время обновления сохраняются в настройках
биллинга; при ошибке остаётся прежнее значение. В `/admin` видно время обновления,
а курс можно изменить вручную до следующей успешной загрузки. Курс фиксируется
в заказе. Платёж
перепроверяется через API; зачисление и отметка об оплате атомарны. Незавершённые
платежи сверяются автоматически. Если создание не удалось подтвердить за 23 часа,
заказ переводится на ручную проверку: не создавайте новый платёж до сверки в
кабинете. Возвраты не обрабатываются автоматически: возврат оформляется вручную,
после чего администратор обязан внести соответствующую корректировку баланса и
проверить историю операций. При частичном возврате сумма корректировки USD
пропорциональна возвращённой сумме RUB и исходной паре сумм платежа; при полном
возврате списывается вся зачисленная сумма USD. Решение об округлении фиксируйте
в комментарии. Средства, уже потраченные пользователем, могут привести к
отрицательному балансу и блокировке AI-доступа.

## Реестр провайдеров и админ-API

Разделение: **секреты** — в файле `~/.config/medoed/gateway.env` (0600, вне
репозитория, создаётся `theia-app/tools/create-gateway-env.py`), **остальное** —
в `/data/config.json` (named volume `medoed-gateway-data`), правится через
админ-API или страницу `https://ide.medoedai.ru/admin` (видна только
администратору, остальным — как несуществующий путь).

```json
{"version":1,
 "providers":{"openrouter":{"baseUrl":"https://openrouter.ai/api/v1",
   "keyEnv":"OPENROUTER_API_KEY","authScheme":"Bearer","headers":{}}},
 "models":[{"id":"medoed-default","provider":"openrouter","upstream":"openai/gpt-4o-mini"}]}
```

- `keyEnv` — имя переменной в `gateway.env` (`*_KEY`/`*_TOKEN`, не `GATEWAY_*`);
  значение в конфиг и в ответы админ-API не попадает (только «задан/нет»).
- `authScheme`: `Bearer` или `Api-Key` (Yandex AI Studio); `headers` — до 8
  дополнительных (например `OpenAI-Project` с folder id).
- `baseUrl` — только `https` (http лишь при `GATEWAY_ALLOW_INSECURE_UPSTREAM=1`).
- Смена ключа в `gateway.env` требует пересоздания контейнера `llm-gateway`.
- `freeModels` — отдельный список; в чате доступен пункт Medoed Free, использующий первую активную модель.
  `tokenLimit` и `resetHours` задают лимит входных и выходных токенов для каждой пары пользователь/модель; кэшированные входные токены в лимит не входят
  (по умолчанию 1 000 000 за 24 часа). Окно начинается с первого запроса и проверяется при следующем запросе,
  отдельный cron не нужен. При отсутствии данных от провайдера расход оценивается. Бесплатный режим требует
  настроенного PostgreSQL для учёта и подписанной личности пользователя; баланс за него не списывается.

Админ-API (только при `GATEWAY_ADMIN_KEY` длиной ≥ 24, иначе `/admin/*` → 404 `admin_disabled`;
`Authorization: Bearer <ключ>`): `GET/PUT /admin/config`, `POST /admin/test`,
`POST /admin/classify`, `POST /admin/check`.

Ошибки провайдера нормализуются: 401/403 → 502 `upstream_auth_failed`,
429 → 429 `upstream_rate_limited` (+`Retry-After`), 5xx → 502, недоступен →
502, таймаут → 504, нет ключа → 503 `provider_key_missing`.

### Reasoning effort модели

У модели реестра есть необязательное поле `reasoningEffort`: `""` (по умолчанию,
ничего не добавляется), `none`, `low`, `medium`, `high`. Непустое значение
gateway добавляет в тело запроса к провайдеру как `reasoning_effort` (стрим и
не-стрим одинаково), в том числе в запросах кнопок Test и Check everything.
Если клиент сам прислал `reasoning_effort` (или объект `reasoning`), его запрос
главнее сохранённого значения. Для `cls://`-модели непустое значение
отклоняется (400). Старый `config.json` без поля загружается как `""`.

Зачем: у Yandex DeepSeek V4.1 reasoning включён по умолчанию, `none` его
выключает, и платные выходные токены не тратятся на размышления. IDE сама
`reasoning_effort` не шлёт (`customOpenAiModels` содержит только `id` и
`model`), поэтому переключатель живёт здесь: страница `/admin`, строка модели,
поле «Reasoning effort». Провайдер, не знающий поле, может ответить 400:
проверять кнопкой Test после сохранения. Для OpenRouter формат может быть
`reasoning: {effort}`: это не подтверждено, поэтому по умолчанию поле пустое.

Переменные: `GATEWAY_ADMIN_KEY`, `GATEWAY_CONFIG_FILE`,
`GATEWAY_ALLOW_INSECURE_UPSTREAM`, `GATEWAY_UPSTREAM_TIMEOUT_MS` (60000),
`GATEWAY_MAX_BODY_BYTES` (8 MiB). При `GATEWAY_REQUIRE_AUTH=1` без
`GATEWAY_API_KEY` не пропускается ничего (fail-closed).

## Зачем

Штатный AI Chat Theia (`@theia/ai-chat` + `@theia/ai-chat-ui`) не содержит
провайдера моделей. Провайдер `@theia/ai-openai` умеет работать с произвольным
OpenAI-совместимым endpoint через `ai-features.openAiCustom.customOpenAiModels`,
поэтому Gateway реализует ровно тот контракт, который ожидает этот провайдер:
`POST {url}/chat/completions` и `GET {url}/models`.

## Endpoints

| Метод | Путь | Назначение |
|---|---|---|
| `GET` | `/healthz` | readiness, список mock-моделей |
| `GET` | `/v1/models` | OpenAI-совместимый список моделей |
| `POST` | `/v1/chat/completions` | ответ, SSE-стрим, tool call, ошибки |
| `GET` | `/__stats` | счётчики для тестов: запросы, стримы, отмены, ошибки |

Конфигурация — только через переменные окружения: `GATEWAY_HOST`,
`GATEWAY_PORT`, `GATEWAY_REQUIRE_AUTH`, `GATEWAY_API_KEY`,
`GATEWAY_LOG_REQUESTS`. Ключ читается только из окружения и никогда не
попадает в репозиторий.

## Поведение моделей

| `model` | Поведение |
|---|---|
| `mock-fast` | детерминированный текст, стрим с задержкой 15 мс |
| `mock-slow` | то же, но 400 мс на фрейм — для проверки отмены |
| `mock-tool` | всегда возвращает `tool_calls` для `get_workspace_info` |
| любой + `tools` в запросе | `finish_reason: "tool_calls"` в первом ходе, обычный текст после `role: "tool"` |
| `mock-error` | `500` с OpenAI-совместимым `error.code = mock_provider_failure` |

Отмена: клиентский abort определяется по `res.writableFinished === false` на
событии `close`, стрим останавливается, счётчик `aborts` растёт.

## Запуск

```bash
cd theia-app
docker compose up -d llm-gateway
curl -s http://127.0.0.1:13002/healthz
```

## Диагностика ошибок провайдера

Трассировка чата включена по умолчанию в IDE backend проекта. Её можно отключить
переменной `MEDOED_CHAT_TRACE=0` в окружении этого backend. Запросы, ответы модели,
вызовы инструментов и ошибки провайдера записываются в `.medoed/.tmp/chats/<session>/<request>/`
в папке проекта: `upstream-errors.jsonl` (ошибки провайдера со структурой отправленных
сообщений, без текста), `pipeline.jsonl` (события маршрута и инструментов) и файлы промптов.
Файлы промптов содержат текст чата и кода: храните их в защищённом месте и удаляйте после
диагностики. Для текстовых частей `textType: missing` или значение не `string` указывает на
некорректный `text`; если все части корректны, источник ошибки может быть у провайдера.
Трассировка не исправляет саму ошибку.

## Тесты

```bash
cd theia-app
docker compose build llm-gateway
docker run --rm medoed-llm-gateway:0.1.0 npm test
```

Покрыто 70 проверок (`test/gateway.test.mjs` — mock, авторизация, fail-closed;
`test/upstream.test.mjs` — админ-API, валидация реестра, pass-through JSON/SSE
через фейковый провайдер, маппинг ошибок, abort, таймаут, персистентность,
отсутствие ключей и промптов в логах, классификатор обоих видов;
`test/check.test.mjs` — «Проверить всё»). Запуск без пересборки:
`docker run --rm -v "$PWD":/app:ro -w /app node:24-bookworm-slim node --test test/gateway.test.mjs test/upstream.test.mjs test/check.test.mjs`.
Реальные провайдеры автотестами **не** проверялись.

## Как Theia AI попадает в Gateway

`@theia/ai-openai@1.76.0` + предпочтение в `theia-app/package.json`:

```json
"ai-features.openAiCustom.customOpenAiModels": [
  {
    "id": "medoed-default",
    "model": "medoed-default",
    "url": "http://llm-gateway:8080/v1",
    "apiKey": "mock-no-auth"
  }
]
```

`apiKey` — заглушка: Gateway запущен с `GATEWAY_REQUIRE_AUTH=0` и реального
секрета не получает. Провайдер дописывает к `url` путь `/chat/completions`.

## Осознанные ограничения

- Текст ответа детерминированный и синтетический — качество модели не проверяется.
- Нет аутентификации клиентов по пользователям, лимитов и учёта расходов;
  реестр — JSON-файл, не PostgreSQL.
- Local/Remote runtime на машине пользователя не достигают `llm-gateway:8080`:
  нужен публичный маршрут `/ai/v1` с пользовательским токеном (не сделано).
- Пока `GATEWAY_REQUIRE_AUTH=0`, любой, кто достучится до порта `13002` на
  хосте, может тратить оплаченные ключи.
- Эмулируется только Chat Completions; Responses API, embeddings, vision,
  structured output и reasoning не реализованы.
- Проверка на mock не подтверждает совместимость с OpenRouter, Yandex AI Studio,
  RouterAI или OpenAI: у них другой набор моделей, ошибок, лимитов и полей.
- Порт `13002` опубликован только на `127.0.0.1` и нужен лишь для ручных проверок.

## Классификатор (AI Router, `yandex-cls`)

Модель с `upstream` вида `cls://<folder>/<model>` получает транспорт `yandex-cls`
(выводится из upstream, отдельно не хранится). Для неё вызывается REST Yandex
классификации, а не `/chat/completions`; ключ и схема авторизации берутся у
провайдера. Ответ — `predictions[{label, confidence}]`. Вид запроса зависит от
модели:

- **дообученный классификатор** (`taskDescription` пуст):
  `POST <origin baseUrl>/foundationModels/v1/textClassification`, тело `{modelUri, text}`;
- **промптовый классификатор YandexGPT** (`taskDescription` задан):
  `POST <origin baseUrl>/foundationModels/v1/fewShotTextClassification`, тело
  `{modelUri, text, taskDescription, labels}`, где `labels` — ключи `classifier.labels`.
  Нужен хотя бы один label, иначе 503 `classifier_no_labels` без обращения к провайдеру.

Если эндпоинт на другом хосте или нужен свой путь, у провайдера задаётся `clsUrl`
(полный URL, он главнее выводимого; его путь должен соответствовать режиму, админ-страница
предупреждает о несовпадении). Несовпадение проверяет и сам gateway: если путь `clsUrl`
оканчивается на `/textClassification`, а `taskDescription` задан, или оканчивается на
`/fewShotTextClassification`, а `taskDescription` пуст, то сохранение отклоняется (400
`invalid_config`) с причиной, а уже сохранённый такой конфиг по-прежнему загружается, но
классификатор (`auto`, `/admin/classify`, кнопка Test) отвечает 503 `classifier_misconfigured`
с той же причиной, ничего не отправляя провайдеру, а «Check everything» показывает
`misconfigured`. Пустой `clsUrl` и свой путь, не оканчивающийся ни на одно из двух имён,
не проверяются. Починка: заполнить Task description и labels, либо привести путь `clsUrl`
к режиму, либо очистить его. У ключа Yandex нужен scope `yc.ai.foundationModels.execute`,
у сервисного аккаунта — роль `ai.languageModels.user`. Подходит ли конкретная модель
(например `yandexgpt-5-lite`) для классификации, по документации не подтверждено.

`classifier: {provider, upstream, model, taskDescription, labels, minConfidence}` в реестре.
`taskDescription` — необязательный текст до 1000 символов без управляющих символов (допустимы
перевод строки и табуляция); пустой не сохраняется. Классификатор
не модель: его задают напрямую провайдером и URI (`provider` — имя провайдера из реестра,
`upstream` — `cls://<folder>/<model>`), в Models и в `/v1/models` он не попадает. Пустой
`upstream` = выключен; `provider` без `upstream`, `upstream` не `cls://`, неизвестный
провайдер — ошибка 400 `invalid_config`. `model` — прежняя форма (id зарегистрированной
`cls://`-модели), по-прежнему читается, но вместе с `upstream` задавать нельзя.
`labels` — метка -> id генеративной модели (единственные разрешённые маршруты),
`minConfidence` по умолчанию 0.5. Старый конфиг без новых полей грузится с пустыми значениями.
Запрос с `model: "auto"` классифицирует последнее сообщение пользователя; любой
явный id модели классификатор не вызывает. Ошибки: `classifier_not_configured` 503,
`classifier_misconfigured` 503,
`classifier_no_text` 400, `classifier_label_unknown` / `classifier_low_confidence` 422,
`classifier_invalid_response` 502, `upstream_timeout` 504, ошибки API как у остальных
провайдеров. Подмены на другую модель нет. Текст запроса не логируется.
Админ: `POST /admin/classify {text}` (по сохранённой конфигурации), "Test" для
`cls://`-модели вызывает классификацию, а не chat.

## Проверить всё (`POST /admin/check`)

Кнопка «Check everything» на `/admin` (в Theia — `POST /admin/api/check`, только админ).
Проверяет **сохранённую** конфигурацию, поэтому сначала Save. Тело `{text}` — необязательный
пример текста для классификатора (по умолчанию `ping`). Ответ:
`{checkedAt, ms, ok, total, passed, failed, items}`; в `items` — по строке на каждый хост
провайдера, каждую зарегистрированную модель и классификатор:

- хост провайдера: GET корня origin без ключа (DNS, TLS, доступность) и «задана ли переменная
  ключа»; для `clsUrl` на другом хосте — вторая строка с `role: "classification"`;
- модель: один реальный `POST <baseUrl>/chat/completions` с `max_tokens: 16`;
- классификатор: один реальный запрос того вида, что описан выше (`textClassification` или
  `fewShotTextClassification`), своя строка со `scope: "classifier"`.

У строки: `ok`, `code`, `status`, `ms`, `endpoint`, `keyEnv`, `keyPresent`, `message`, при ошибке
`detail` (фрагмент ответа провайдера до 300 символов, ключ вырезан) и `requestId`, если провайдер
его вернул. Коды: `ok`, `key_missing`, `dns`, `refused`, `reset`, `unreachable`, `timeout`, `tls`,
`redirect`, `network`, `auth` (401/403), `not_found` (404), `rate_limited` (429), `server_error`
(5xx), `rejected` (прочие 4xx), `unexpected_status`, `bad_response` (200, но не та форма ответа),
`misconfigured` (промптовому классификатору не на что выбирать или `clsUrl` не того режима), `host_unreachable` (запрос
пропущен: хост из строки провайдера недоступен), `not_run` (вышел общий лимит), `check_failed`.

Ограничения: параллельность 4; на один запрос не больше `min(GATEWAY_UPSTREAM_TIMEOUT_MS, 30000)`,
на весь прогон около 75 с (Nginx для `ide.medoedai.ru` держит 3600 с); повторный клик во время
прогона присоединяется к идущему. В ответ не попадают ключи, промпты и тела ответов целиком.
Проверка отправляет реальные (минимальные по размеру) запросы, провайдер их учитывает. Результат «все OK» подтверждает путь, ключ
и форму ответа, но не качество моделей и не маршрутизацию `auto` на реальных данных.
