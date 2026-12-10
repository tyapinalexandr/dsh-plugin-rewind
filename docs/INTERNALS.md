# Модульные контракты

Плагин состоит из четырёх файлов JS. Владельцы разные, поэтому подписи
экспортов зафиксированы здесь и не меняются без правки этого файла.

```
turns.js     чистые функции над логом сессии (без ctx, без IO)
snapshots.js git-снапшоты рабочей копии (IO, subprocess)
index.js     host-половина: маршрут api/rewind + подписки на события
client.js    браузерная половина: слоты чата, редактор, превью
```

Правило импорта: `index.js` может импортировать `turns.js` и `snapshots.js`,
`client.js` не импортирует ничего из них. Пакеты `@deepseek-ai/*` не
импортируются нигде: в профиле их нет, всё нужное либо приходит через `ctx`,
либо реализуется локально.

## turns.js

```js
export function foldTurns(events): Turn[]
export function planEdit(events, { eventSeq, blockIndex, text }): Plan
export function planRetry(events, { turn }): Plan
export function userText(event): string
export function textBlockIndex(content): number
export function replaceTextBlock(content, blockIndex, text): Part[]
export function promptParts(blocks): { text: Part[], attachments: AttachmentRef[], ignored: number }
export function assemblePrompt(text, receipts): PromptContentPart[]
export function turnPaths(events, turn, toTurn = Infinity): { paths: string[], exact: boolean } | null
export function openTurnAfter(events, startSeq): number | null
export class TurnPlanError extends Error { code }
```

```ts
type Turn = {
  turn: number,            // 1-based позиция среди turn/start (не data.turn)
  logTurn: number,         // номер хода, записанный в логе (data.turn)
  startSeq: number,        // seq события turn/start
  endSeq: number | null,   // seq turn/end, null пока ход открыт
  userSeq: number,         // seq user/message с source.kind==='user'
  userEvent: object,       // само событие
  prompt: object[],        // content исходного сообщения
}

type Plan = {
  turn: number,            // номер хода в логе (data.turn), не позиция
  content: object[],       // durable-блоки, ещё не PromptContentPart[]
  userSeq: number,
  text: string,
}
```

`Plan.content` — по-прежнему блоки из лога (`replaceTextBlock` над
`target.prompt`); в части для `prompt()` их переводит `promptParts`, потому
что `turns.js` не знает про транспорт.

Порядок в логе проверяется один раз: `userSeq > startSeq`. Сообщение,
оказавшееся раньше собственного `turn/start`, означает, что лог не говорит,
к какому ходу относится текст, — это `turn-open`, а не отказ по политике.

Две нумерации сосуществуют осознанно: у `foldTurns` есть `turn` — позиция
среди всех `turn/start` — и `logTurn` — `data.turn` этого события. Маршрут
адресует ходы `logTurn`, лейблы снапшотов пишутся тем же номером, а позиция
нужна только для сравнения «позже/раньше». Если событие `turn/start` номера не
несёт, `logTurn` равен позиции.

### Сообщение → `prompt()`

```js
promptParts(blocks): { text, attachments, ignored }
assemblePrompt(text, receipts): PromptContentPart[]
```

Две формы не совпадают: в логе вложение — durable-ссылка
(`{type:'image',attachment}`, `{type:'file',attachment}`), а
`SessionPromptRequest.content` принимает только `{type:'text'}` и
`{type:'image',mediaType,data,name?}`, `{type:'file',receiptId}` — то есть
свежие байты или `receiptId`, выданный Host'ом. Ссылку нельзя превратить
обратно в receipt, но её можно **переставить**: `Host` читает байты из
`ctx.attachments` и заново прогоняет их через `ctx.fileUploads`, получая свежие
приёмы. Этим занимается маршрут; `turns.js` лишь разделяет блоки:

- `text` — текстовые блоки в исходном порядке (их и правит `replaceTextBlock`);
- `attachments` — `{ kind, attachment }` для блоков `image`/`file`, в порядке
  лога; по `attachmentId` клиент показывает их в редакторе и говорит, какие
  оставил;
- `ignored` — блоки, которых функция не знает: они не переносятся и не считаются
  вложениями (в отличие от потерянных вложений, они не дают предупреждения).

`assemblePrompt(text, receipts)` склеивает промпт в порядке композера:
`[...receipts, ...text]`. Так переотправленное сообщение читается моделью так же,
как только что набранное, а не наследует порядок блоков из лога.

Порядок и адресация оставшихся вложений — в `attachmentPlan` (маршрут):
браузер присылает `{id}` или `{receiptId}` в порядке чипов, каждый `id`
расходуется один раз (одно и то же вложение, приложенное дважды, остаётся
двумя), неизвестный `id` попадает в `droppedAttachments`, а `receiptId`
проходит как есть — он уже загружен браузером.

### Атрибуция правок заменяемого диапазона

```js
turnPaths(events, turn, toTurn = Infinity): { paths, exact } | null   // null — такого хода нет
```

Отвечает на вопрос «какие файлы точно правил этот диапазон ходов», чтобы откат
не забрал незакоммиченную работу пользователя. Диапазон, а не один ход: правка
хода N заменяет в ленте ход N и все последующие, поэтому и рабочая копия должна
вернуться к состоянию до N — вместе с правками последующих ходов, иначе агент
начнёт с будущего, которого в ленте уже нет. По умолчанию диапазон доходит до
конца лога: у хода без пользовательского сообщения нет строки для правки, но
его записи всё равно заменяются вместе с остальными. Ответ строится только по
логу:

- берутся события `tool/call`, попавшие в окно любого хода из `[turn, toTurn]`
  (номер хода сверяется с `data.turn`, а не с позицией в массиве);
- вызов связывается с результатом по `data.message.toolCallId`; успешный
  `tool/result` — тот, у которого нет `data.error` и `message.isError` не
  `true`;
- `paths` — объединение `meta.path` и `meta.diffs[].path` успешного
  результата, а если результат путей не назвал — путь из аргументов вызова
  (`file_path`, затем `path`, затем вложенные `arguments.file_path`/
  `arguments.path`: так лежат старые вызовы).

`exact: false` — набор заведомо неполный, и тогда работой диапазона считается
весь остальной diff. Два случая: имя инструмента вне `READ_ONLY_TOOLS` (`bash` и
всё незнакомое: такой вызов мог писать что угодно) либо `edit`/`write` без
успешного результата (запись могла не состояться, а могла и состояться).

Осторожность здесь односторонняя и осознанная: лишнее имя в
`READ_ONLY_TOOLS` стоит пользователю его файлов, а забытое — только
неточного предпросмотра.

`read` тоже возвращает `meta.path`, поэтому путь берётся лишь у результата,
чей `toolCallId` принадлежит вызову записи. Неудачная запись не добавляет
путь: файл после неё не менялся. Пути вне корня репозитория отбрасываются
вызывающим.

### Работающий ход после правимого

```js
openTurnAfter(events, startSeq): number | null
```

Откат доходит до конца лога, поэтому не должен начинаться, пока там пишутся
файлы. `foldTurns` на этот вопрос ответить не может: он пропускает ходы без
пользовательского сообщения (задача по расписанию, пересланное сообщение,
вставка рантайма), а работающим может быть именно такой ход. Скан идёт по
`scanWindows`, то есть видит все окна.

Считается только последнее окно лога. Окно без `turn/end`, перекрытое следующим
`turn/start` (падение приложения, убитый ход), работающим не считается: иначе
правка любого раннего сообщения блокировалась бы навсегда.

### Форма событий (проверено по живому логу)

```jsonc
{ "type": "turn/start", "seq": 5, "time": 1795604056430, "data": { "turn": 1 } }

// сообщение лежит ПРЯМО в data, поля data.message НЕТ
{ "type": "user/message", "seq": 9, "time": …, "surfaceOp": "append",
  "data": { "id": "b913…", "role": "user",
            "content": [{ "type": "text", "text": "…" }],
            "source": { "kind": "user" } } }
```

`surfaceOp` / `sourceEventSeqs` лежат на корне события, не в `data`.

Ход открывает только сообщение с `source.kind === 'user'`. В одном ходу
рядом лежат вставки рантайма (`time-context`, `agent-instructions`,
`runtime-context`, `skill-catalog`, `compact-checkpoint`, `agent-message`,
`working-directory`) и продолжения `retry` — их редактировать нельзя.

Коды `TurnPlanError`: `'not-user-message'`, `'not-text-block'`,
`'no-such-turn'`, `'turn-open'`, `'no-such-event'`.

## snapshots.js

```js
export function createSnapshots(options): Snapshots
export class SnapshotError extends Error { code }
export function staleMark(mark, logTurn): boolean
export function baselineOnBoundary(mark, logTurn): boolean
```

```ts
createSnapshots({ directory, limits? })
// directory — абсолютный путь durable-каталога
// limits — только { timeoutMs?, maxFiles? }: таймаут одной git-команды
//          (по умолчанию 30 000 мс) и предел числа файлов в снапшоте
//          (50 000). Других полей код не читает.

interface Snapshots {
  attach(sessionId, cwd): Promise<boolean>   // false: cwd не git-репозиторий
  detach(sessionId): Promise<void>
  snapshot(sessionId, label, meta?): Promise<string | null>
  // meta = { turn? } — наибольший завершённый ход в логе на момент съёмки
  tree(sessionId, label): string | null      // свои и архивные лейблы
  local(sessionId, label): string | null     // только свои, без архива
  mark(sessionId, label): { turn, at } | null
  ready(): Promise<void>                     // дождаться чтения index.json
  changes(sessionId, label): Promise<FileChange[]>
  restore(sessionId, label, only?: Iterable<string>): Promise<FileChange[]>
  rootOf(sessionId): Promise<string | null>  // корень рабочей копии
  flush(): Promise<void>
  close(): Promise<void>
}

type FileChange = { path: string, status: 'added' | 'modified' | 'deleted' }
```

`changes`/`restore` считают разницу между текущим рабочим деревом и
снапшотом `label`; `status` описан со стороны снапшота: `added` — файл
появился после снапшота, `deleted` — исчез. Оба возвращают `[]`, когда
лейбла нет или сессия больше не привязана к репозиторию (каталог удалили
или перестал быть репозиторием): «откатывать нечего» — не ошибка.

`only` — необязательный набор путей относительно корня репозитория: с ним
`restore` трогает только их, а прочие отличия от снапшота остаются в рабочей
копии. Без аргумента откат полный, как раньше: третий параметр добавлялся
так, чтобы все существующие вызовы продолжали работать. В частичном режиме
запасной ход `checkout-index -a` (для пути длиннее argv-лимита) запрещён —
он вернул бы и те файлы, которые вызывающий оставил.

`rootOf` — корень рабочей копии для сопоставления абсолютных путей из лога
с путями diff и для отсечения всего, что лежит вне репозитория.

`attach` не только кэширует привязку в памяти: он же через `bindRepo` пишет
`root`/`gitDir` в запись сессии и переносит лейблы в архив при смене корня
(см. «Привязка и архив»). Повторный вызов с тем же `cwd` и живым `gitDir`
ничего не делает; мёртвый `gitDir` (каталог `.git` удалили) заставляет
искать репозиторий заново.
`snapshot` возвращает `null`, если сессия так и не привязалась к репозиторию.
`tree` — единственный синхронный метод: он отвечает только из уже
загруженного `index.json`, поэтому состояние читается при создании
хранилища, а не по запросу.

### Коды `SnapshotError`

```
git-missing      git нет в PATH
not-a-repository каталог не git-репозиторий (discover или сам git)
timeout          git-команда не уложилась в limits.timeoutMs
too-many-files   файлов больше limits.maxFiles (или вывод не влез в буфер)
snapshot-foreign лейбл снят в другом репозитории
snapshot-corrupt объекты снапшота больше не читаются
git-failed       прочие сбои git и самого хранилища
```

`snapshot-foreign` возникает, когда сессия перешла в другой репозиторий:
`tree()` такой лейбл из архива всё равно отдаёт (иначе маршрут счёл бы его
отсутствующим), а `changes`/`restore` отказывают до любых действий с рабочей
копией — иначе `restore` удалил бы файлы текущего репозитория под видом
«появившихся после снапшота». В сообщении — оба корня.

`snapshot-corrupt` — проверка целостности `assertIntact` перед каждым
`changes`/`restore`: `git rev-list --objects --missing=print --no-object-names
<tree>`; строка, начинающаяся с `?`, означает утерянный объект (после
`commit --amend` и `gc --prune=now` старое дерево может исчезнуть целиком).
Падение самого `rev-list` с `git-failed` тоже переводится
в `snapshot-corrupt`. Проверка идёт до изменения файлов, чтобы откат либо
состоялся, либо не начинался; буфер вывода у неё тот же (`maxFiles`), поэтому
проверка не стоит дороже самого снапшота.

### Привязка и архив

В записи сессии кроме `cwd` и `snapshots` есть `root` и `gitDir` — корень
репозитория и его `.git`, к которым привязаны действующие лейблы. Их пишет
`bindRepo` при каждом `attach`/`snapshot`:

```ts
{ cwd, root, gitDir, snapshots: { [label]: tree }, archive: ArchivedRepo[] }
type ArchivedRepo = { root: string, gitDir: string | null, snapshots: { [label]: tree } }
```

`cwd` остаётся в записи потому, что именно из него `resolveRepo` заново
ищет репозиторий после перезапуска хоста; `bindRepo` пишет туда `info.root`.

Если корень сменился и прежние лейблы есть, они уезжают в `archive`, а не
остаются молча валидными; глубина архива — `ARCHIVE_LIMIT = 8` записей,
старые выбрасываются (`shift`). Возврат в репозиторий, где лейблы уже
снимались, забирает их из архива обратно. Записи хранилища прежней версии
знали только `cwd` — он читается как `root`, поэтому старые снапшоты
остаются рабочими.

`assertBound` — та же проверка корня, но бросающая `snapshot-foreign` в
момент работы с рабочей копией.

### Какие команды пишут в настоящий индекс

Снапшот и `changes` работают с копией индекса: `capture` копирует
`.git/index` в `scratch/<random>/index` вместе с mtime (иначе git считает
записи свежими, а снапшот молча остаётся старым) и подменяет
`GIT_INDEX_FILE`.

`git add --all --ignore-errors`, вернувший код 1, фатален: дерево без
нечитаемого файла (права, битая ссылка) сделало бы последующий откат
удалением этого файла. Поэтому `capture` не глотает код 1, а отдаёт
`git-failed` с хвостом stderr, где git перечислил все такие файлы;
`--ignore-errors` нужен только чтобы получить их списком за один проход.

Единственное место, где пишется настоящий `.git/index`, — `syncIndex`
после `restore`: `git add -A --ignore-errors` для восстановленных путей и
`git rm --cached -q -f --ignore-unmatch` для удалённых, оба с
`GIT_LITERAL_PATHSPECS=1`. Без этого `git status` показывал бы откаченные
правки как staged, а CRLF-файлы как изменённые. Ошибки `syncIndex`
подавляются: файлы уже восстановлены, расходится только `git status`.
Настоящий индекс не трогают `detach` (только забывает привязку в памяти и
дожидается очереди) и `close`/`flush` (только ждут начатые работы и запись
`index.json`).

### Чего откат не делает

- Подмодули (gitlink `160000`) в снапшот не входят и в `changes` не
  попадают: у них своё содержимое, и `restore` их не трогает.
- Пустые каталоги не восстанавливаются — git их не хранит. Зато каталоги,
  опустевшие после удаления файлов, убираются, чтобы на месте файла снова
  мог появиться файл.
- Если на месте восстанавливаемого файла сейчас непустой каталог с файлами,
  которых нет в снапшоте (игнорируемые файлы, содержимое вложенного
  репозитория), `restore` отказывает целиком с `git-failed` и перечислением
  конфликтов: лучше не откатить, чем молча удалить чужой файл.
- Игнорируемые пути решают правила git — они не попадают в снапшот.

Лейблы, которыми пользуется `index.js`:

```
baseline          состояние при первом наблюдении сессии
turn:<n>:after    состояние после хода n
safety:<iso>      страховочный снапшот перед откатом
```

«Состояние до хода n» — это `turn:<n-1>:after`, а для первого хода `baseline`.

Рядом с лейблами лежит карта `marks`: `лейбл → { turn, at }`, где `turn` —
наибольший номер уже завершённого хода в логе в момент съёмки. Карта —
необязательная добавка: `snapshots` остаётся «лейбл → id дерева», и
`STATE_VERSION` из-за неё не меняется.

Маршрут сверяет метку с номером редактируемого хода: `mark.turn >= logTurn`
означает `stale-snapshot`. Так выглядит `baseline`, снятый при установке
посреди разговора — он уже содержит работу завершённых ходов, и откат к нему
удалил бы ровно те правки, которые заменяются.

У записи прежней версии меток нет. `mark()` возвращает `turn: null` для
неизвестного момента съёмки, и такой лейбл тоже считается `stale-snapshot`:
первый `baseline` этого плагина — как раз запись без метки, снятая после хода
3, и доверять ей нельзя. Исключение — сам лейбл `turn:<n>:after`: он называет
свой ход, поэтому метка выводится из имени и старые записи остаются рабочими.

`baseline` снимается один раз на сессию (`snapshots.local`): повторная съёмка
после перезапуска затёрла бы единственную точку «до первого хода». Метки
переезжают в архив привязок вместе с лейблами.

Сессия, чей лог плагин увидел уже с готовыми ходами, лейблов этих ходов не
имеет. Но её `baseline` снят при первом обращении, и метка записала, сколько
ходов тогда уже было, то есть ровно «после хода `logTurn - 1`». Поэтому при
отсутствии `turn:<n>:after` маршрут берёт `baseline`, если
`baselineOnBoundary` подтверждает точное совпадение границы: снимок с другой
границы вернул бы рабочую копию не туда.

`tree()`, `local()` и `mark()` синхронны и читают только память, а `index.json`
читается в фоне при создании хранилища. Поэтому маршрут вызывает `ready()`
перед первым вопросом о лейбле: иначе запрос, пришедший сразу после старта
Хоста, получил бы `no-snapshot` на существующий снапшот.

## index.js

```js
export const name = 'rewind'
export const inject = ['connection', 'sessions', 'sessionQuery']
export function apply(ctx): void
```

Один маршрут `api/rewind` (POST, JSON, тело не больше 256 КБ). Формат тел —
`docs/PROTOCOL.md`. Отправки в host-половине нет: промпт шлёт браузер через
`sessions.using(sessionId, …).binding.session.prompt(...)` в той же сессии.

`apply` держит три вещи:

- хранилище `createSnapshots({ directory })`, где `directory` —
  `dshPath('data', 'rewind')` с запасным вариантом `$DSH_HOME/data/rewind`
  (или `~/.dsh/data/rewind`);
- карту обещанных базовых снапшотов (`baselines`), чтобы `baseline` снимался
  ровно один раз на сессию;
- маршрут на `ctx.connection.fetch`.

Снапщоты берутся только для сессий, владеющих своей рабочей копией:
`eligible` отсеивает `header.origin === 'subagent'` и
`delegationDepth > 0` — они делят `cwd` с родителем.

Две чистые функции из `turns.js` разделяют durable-сообщение на части
запроса (см. «Сообщение → `prompt()`»): `preview` отдаёт вложения сообщения
как `attachments` в любом ответе, а `plan` пересобирает оставшиеся вложения
через `stageAttachments` и склеивает `PromptContentPart[]` в `assemblePrompt`.
Неудачные вложения считаются в `droppedAttachments`. Пустой `content` Host
отверг бы, поэтому такой `plan` — `400`.

Хуки:

```
session/event          → попытка ensureBaseline (fire-and-forget)
tools/pre-execute      → await ensureBaseline, prepend: до первого изменения файлов
agent/turn-stopping    → await ensureBaseline, затем snapshot('turn:<n>:after', { turn })
session/disposed       → забыть baseline и detach
```

Обе съёмки передают номер хода: `baseline` — `finishedTurnWatermark(events)`
(наибольший уже завершённый ход), `turn:<n>:after` — номер из самого хука.
Это то, что делает `stale-snapshot` возможным. `ensureBaseline` дополнительно
проверяет `snapshots.local(id, 'baseline')`: обещание в `baselines` живёт
только до перезапуска, а `index.json` — дольше, и без проверки возобновлённая
сессия перезаписала бы `baseline` состоянием с работой всех прошедших ходов.

Номера ходов надо согласовывать: лейбл `turn:<n>:after` пишется с номером из
хука `agent/turn-stopping`, а маршрут ищет тот же лейбл через `labelBefore`
(обе функции — `snapshots.js`) по `logTurn` из `foldTurns` — `data.turn` события `turn/start`, с откатом на
позицию, если события его лишены. В дочерней сессии `data.turn`
продолжает нумерацию родителя, поэтому браузер адресует ходы именно им
(`preview.turn`). Машина хода этот хук ждёт, но ошибку снапшота он
проглатывает: она только пишется в лог, ход не блокируется, а `preview`
ответит `restorable: false` с `reasonCode: 'no-snapshot'`.

## client.js

```js
export const inject = ['slots', 'sessions', 'locale', 'uiWorkspace']
export function apply(ctx): void
```

`apply` регистрирует словари `en`/`ru`, один раз вставляет стили и
подменяет рендерер `conversation.chat.node` с ключом `user` при
`priority: -1`. Запись не объявляет `children`: имя слота объявляет
ровно одна запись, а `conversation.chat.user.before` уже занят штатным
`user`, поэтому повторное объявление дало бы
`slot "…" is already declared` и отменило регистрацию целиком.
Столкновение с чужим плагином ловится и только пишет `console.error`,
не роняя таблицу клиентских модулей.

Формат модуля — как у остальных client-бандлов:

```js
window.__ModuleLoader__.load({ id: '@local/dsh-plugin-rewind', factory: (require) => {
  /* … */
  exports.apply = apply
  exports.inject = inject
  return module.exports
}})
```
