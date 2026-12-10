# Контракт клиентских слотов

Что нужно знать, чтобы написать `client.js` не гадая. Все пути ниже — либо
относительные от корня установки (`dsh/node_modules/@deepseek-ai/…`), либо
файлы этого плагина. Проверено по коду установленной сборки и по живой странице
(`cordis_inspect`, `platform: "client"`, провайдер `Slots`). Где вывод сделан из
кода, а не исполнения, это помечено.

Пакеты `@deepseek-ai/*` не импортируются (см. `INTERNALS.md:13-16`). Всё нужное
приходит через `ctx` в `apply`, а компонент получает данные пропсами и
стандартными хуками.

## 1. Как вызывается keyed-слот `conversation.chat.node`

Владелец один — `ChatNodeSeat`, и он передаёт `entryKey`:

```ts
dsh-client-ui-chat/src/client/chat/ChatNodeSeat.tsx:166-176
  renderSlot('conversation.chat.node', routedOwner, {
    entryKey: routedNode.kind, hookContext, fallback: <JsonBlock … />,
  })
```

`routedOwner` собирается здесь:

```ts
dsh-client-ui-chat/src/client/chat/ChatNodeSeat.tsx:150
  const routedOwner = { ...owner, node: routedNode }
```

сам `owner` — семь полей (`ChatNodeSeat.tsx:132-145`), а его тип объявлен так:

```ts
dsh-client-ui-chat/src/client/contract/slots.ts:237-249
  export interface ChatNodeOwnerProps {
    groupPart?: string
    cwd?: string | undefined
    openFile: (path: string, options?: OpenFileOptions) => void
    inspectCall: ((callId: ToolCallId) => void) | undefined
    forkAt: (seq: number) => void
    loadImage: MessageImageLoader
    turnProcess?: TurnProcessOwnerProps | undefined
  }
```

Штатная регистрация `user` (образец, который нельзя заменить напрямую, см. §7):

```ts
dsh-client-ui-chat/src/client/chat/register-node-renderers.ts:43-46
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node',
    key: 'user',
    locale: NS,
    children: { 'conversation.chat.user.before': { kind: 'chain', scope: 'session' } },
  }, UserMessageNodeView))
```

### Что получает компонент в ячейке `key: 'user'`

- `node: ChatNode<'user'>` — `{ key, kind, id, target: 'chat', anchorSeq, location, visibility, groupTree?, data }`
  (`conversation-nodes/common.ts:52-74`).
- `node.data` для `user` — `{ kind: 'user', messageId?, seq, time, content, source, referenceLabels?, skillNames? }`
  (`conversation-nodes/message.ts:33-44`; базовый `UserMessageNode` —
  `dsh-client-ui-conversation/src/client/contract/records.ts:42-51`, где `seq` — это seq события `user/message`).
- семь owner-пропсов выше.
- стандартные хуки по таблице `dsh/docs/subsystems/slots.md:109-121`; для
  сессионного слота это 19 пропсов, подтверждённых живьём: `useRemoteAccess,
  useResource, useContextMenu, useWorkspaces, usePanelInfo, useSessionStatus,
  useSessions, useSessionRetainInfo, useSessionAccess, useWorkspaceAccess,
  useChat, useConversation, useInput, inputActions, useSession, sessionId,
  useProjection, useAccess, useTrajectory`.
- `t` из локали `chat` (`registerOptions.locale`, `scoped-slots.tsx:604-613`).
- `renderFactorySlot` всегда; `renderSlot`/`renderSlotChain` — только для
  объявленных `children` (`scoped-slots.tsx:591-642`); `SessionProvider` — если
  есть дочерняя область `session`/`session-maybe` (`:631-639`).

**Чего в этой ячейке нет:** `useChatNode`, `useChatNodeProcess`, `useTurnData`,
`useDisclosure`, `useGroupAction`. Все они — slot-level `inject` слота
`conversation.chat.flow` (`contract/slots.ts:215-221`, `slots.md:133`), а не
`chat.node`.

## 2. Аргументы `renderFactorySlot('conversation.chat.user.content', …)`

Сигнатура:

```ts
dsh-client-ui-renderer/src/client/scoped-slots.tsx:45-59
  function boundRenderFactorySlot(caller: FactoryRenderOwner): RenderFactorySlot {
    …
    render = ((name: string, props: object, options?: {
      slots?: Readonly<Record<string, FC<InjectedProps>>>
      fallback?: ReactNode
    }) => (
      <FactoryOutlet name={name} inputProps={props} slots={options?.slots}
        fallback={options?.fallback} caller={caller} />
    )) as RenderFactorySlot
```

То есть **три** параметра, третий — необязательные `options`. Штатный вызов
передаёт **два** аргумента и **четыре** поля пропсов:

```ts
dsh-client-ui-chat/src/client/chat/MessageItem.tsx:228-233
  renderFactorySlot('conversation.chat.user.content', {
    content: prepared, loadImage, facts, interactive,
  })
```

Форма входных данных:

```ts
dsh-client-ui-chat/src/client/contract/slots.ts:266-272
  export interface UserContentInput
    extends Pick<ChatNodeOwnerProps, 'loadImage'>,
            Pick<UserTextInput, 'interactive' | 'ellipsis'> {
    content: UserContentData
    facts: Readonly<Partial<UserTextFacts>>
  }

dsh-client-ui-chat/src/client/contract/slots.ts:251-264
  export type UserContentAttachment =
    | { readonly type: 'image'; readonly image: MessageImageSource }
    | { readonly type: 'file'; readonly file: FileAttachmentRef }
  export interface UserContentData {
    readonly text: string
    readonly attachments: readonly UserContentAttachment[]
    readonly extraBlocks: readonly unknown[]
    readonly referenceLabels?: readonly string[]
  }
```

Вывод для `client.js`:

- текста на верхнем уровне **нет**: он лежит в `props.content.text`;
- нужные в задаче имена распределены как `content.text`, `facts`,
  `interactive`, `loadImage` — все четыре верхнеуровневые, кроме текста;
- `loadImage` — это `MessageImageLoader` из `ChatNodeOwnerProps`.

### Ограничения фабрики

- Фабрика — **единственное определение** на имя; `registerFactory` второй раз
  падает (`slot factory "…" already has a definition`).
- Прямой вызов требует привязки к сессии: без неё
  `strict session factory '…' rendered without a scope binding`
  (`scoped-slots.tsx:952-954`).
- Неизвестное имя даёт `fallback ?? null` (`scoped-slots.tsx:1034`).
- Дочерний слот `conversation.chat.user.images` объявлен самой фабрикой
  (`ui-chat/src/client/apply.ts:196-199`) — переобъявить его нельзя.
- `assertNoPropOverlap` работает только на фабричном пути
  (`scoped-slots.tsx:998`, `:1000`): совпадение имени инъекции с owner-пропсом
  или со стандартным пропсом — ошибка сборки, а не «перекрытие».

Внутри фабрики текст рендерится ещё одной фабрикой:

```ts
dsh-client-ui-chat/src/client/chat/UserContent.tsx:47-52
  {showBubble && <UserMessageBubble …>
    {renderFactorySlot('conversation.user.text', { text, facts, interactive, ellipsis })}
```

## 3. `sessions`, `uiWorkspace`, `locale` из клиентского `ctx`

Правило Cordis: свойство `ctx.<name>` читается только если имя объявлено в
`inject`; иначе прокси бросает `cannot get property "…" without inject`
(`cordis/src/reflect.ts:176-206`). `ctx.get(name)` — чтение без объявления
(`:269-279`).

### Имена для `inject` (ключи сервисов, не пакеты)

Образец — хаб чата:

```ts
dsh-client-ui-chat/src/client/apply.ts:81-84
  export const inject = ['slots', 'sessions', 'uiWorkspace', 'uiSession', 'uiConversation',
    'locale', 'configForms', 'connection', 'remote', 'remote.session', 'sidebarRight', 'fileDrag']
```

- `sessions` → `ctx.sessions` (`ISessions`, `dsh-api-session-controller/src/client/contract/sessions.ts:67-187`).
- `uiWorkspace` → `ctx.uiWorkspace` (`navigation.ts:42-50`: `openSession(target)`).
- `locale` → `ctx.locale` (`dsh-client-locale/src/client/index.ts`).
- `slots` → `ctx.slots` (обязательно для регистрации, `slot-catalog.ts:73`).

### `ctx.get(...)` вместо инъекции

Оба варианта живые. Прецедент установленного пакета — `@local/dsh-mobile-access`:

```js
default-workspace/client.js:351-360
  function openChatSession(ctx, sessionId) {
    try {
      const workspace = ctx.get("uiWorkspace");
      if (workspace !== undefined && typeof workspace.openSession === "function") {
        workspace.openSession(sessionId);
      }
    } catch (error) {
      console.warn("[mobile-access] could not open the session:", error);
    }
  }
```

и его `inject` содержит только `['slots', 'locale']` (`client.js:969`).
Прецедент `ctx.sessions.binding(id)` без инъекции в `sessions`:
`ui-chat/src/client/apply.ts:249`. Живой прецедент `ctx.get('uiWorkspace')` —
`experimental-liveshare/src/client/index.ts:82-85`.

Вывод: для `client.js` rewind `inject = ['slots', 'sessions', 'locale']` —
`sessions` нужен, потому что промпт шлётся через
`sessions.using(sessionId, …)`, и `ctx.sessions` без объявления бросает
`cannot get property "sessions" without inject`. `uiWorkspace` не нужен:
окно не переключается.

### Отправка в ту же сессию

Отправку делает браузер через контроллер сессий, а не через хост-маршрут. Три
факта из кода, на которых держится вызов:

```ts
dsh-api-session-controller/src/client/sessions/service.ts
  using(target, options, fn)   // options.source: 'controllerOperation'
  // внутри fn: reference.binding.session.prompt(content, mode, signal?, requestId?)
```

- `prompt()` без `address` уходит в **ту самую** сессию: контроллер вызывает
  `remote.session.prompt({ requestId, sessionId, mode, content, clientTimeZone })`.
  Никакого форка и переключения окна не происходит, ответ приходит следующим
  ходом в тот же лог.
- Успех — это `result.ok !== false`: `prompt()` разрешается в `{accepted: true}`
  на удалённой сессии и в `{ok: true}` через контроллер. Ориентироваться на
  `accepted.ok` нельзя — такого поля у ответа хоста нет.
- `mode: 'queue'` ставит сообщение в очередь `next-turn`; ход получит следующий
  номер сам, поэтому переписанное сообщение всегда оказывается выше старых
  строк, а диапазон скрытия можно не пересчитывать.

`ctx.uiWorkspace.openSession` плагину больше не нужен: окно остаётся на текущей
сессии. `sessions.fork({ sessionId, atSeq, increaseTitle })` — рабочий API DSH
(им пользуется кнопка «ветка» в хвосте хода,
`ui-chat/src/client/apply.ts:321-331`), но этот плагин его не вызывает.

## 4. Локаль плагина

Регистрация словарей и привязка:

```ts
dsh-client-ui-chat/src/client/apply.ts:158-159
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-chat: dictionaries')
  ctx.locale.bind(NS)
```

`register` принимает либо типизированную форму «пространство → словари», либо
одиночную локаль (`dsh-client-locale/src/client/index.ts:386-430`); повторная
пара `(ns, locale)` бросает `locale namespace "…" already has locale "…"`
(`:419-423`). `bind(ns)` возвращает функцию перевода (`:452-468`).

`locale.addLanguage` для `ru` **не нужен**: базовые языки `ja, es, fr, de, ru, pt`
уже ставятся при загрузке пакета с фолбэком `en` (`:583-585`).

Готовый минимальный образец установленного пакета:

```js
default-workspace/client.js:976-977
  ctx.effect(() => ctx.locale.register(NS, { en, ru }), 'mobile-access: dictionaries')
  ctx.locale.bind(NS)
```

Важно: `locale/en.json` и `locale/ru.json` этого плагина содержат только блок
`meta` (заголовок/описание карточки плагина) и указывают `detail` на
`docs/DETAIL.md`, которого пока нет. Строки интерфейса нужны **внутри**
`client.js` — из этих JSON они не придут.

## 5. `dsh.client.inject` в `package.json`

Манифестный `dsh.client.inject` — это **имена пакетов**, а не ключи сервисов:
разбор в `dsh-client-modules/src/client/manifest.ts:182-202` (поле читается как
`optionalStringArray(pkgName, 'dsh.client.inject', decl.inject)`, `:191`),
потребление — порядок загрузки в `system.ts:250-277` (`row.inject`, `:272-275`).

Текущий список rewind (`package.json:33-45`) — семь пакетов:

```json
["@deepseek-ai/dsh-api-session-controller", "@deepseek-ai/dsh-client-locale",
 "@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-conversation",
 "@deepseek-ai/dsh-client-ui-chat", "@deepseek-ai/dsh-client-ui-session",
 "@deepseek-ai/dsh-client-ui-workspace"]
```

Все семь реально имеют блок `dsh.client` с `"platform": "web"` — список не
содержит мёртвых записей. Он покрывает: маршрут/сессии
(`api-session-controller`), локаль, `slots` (`ui-renderer`), композер
(`ui-conversation`), чат (`ui-chat`), стандартные хуки сессии (`ui-session`),
`uiWorkspace` (`ui-workspace`).

Добавлять пакет нужно, только если браузерная половина читает его сервис
напрямую. `@deepseek-ai/dsh-client-connection` понадобится лишь при обращении к
`ctx.connection` — для `api/rewind` он не нужен, там обычный `fetch`.

Владелец слота в списке не обязателен: `@local/dsh-mobile-access` регистрируется
в `shell.overlay` (слот `ui-layout`), инжектя только `dsh-client-locale` и
`dsh-client-ui-settings` (`package.json:46-53`, `client.js:1001-1008`) —
потому что `ctx.slots.inject` сам ждёт появления объявления.

## 6. Подписка на состояние сессии и черновика

Компонент не получает `ctx` (`slots.md:103`). Реактивность идёт стандартными
пропсами (`slots.md:105-123`):

- `useSession(selector)` — `SessionSnapshot` (`dsh-client-ui-session/src/client/index.ts:34-36`,
  поля в `api-session-controller/src/client/contract/snapshot.ts:69-93`: `running`,
  `blank`, `promptError`, `lastAgentError`, `loadingOlder`, …).
- `useChat(selector)` — `ChatSnapshot` (`ui-chat/src/client/contract/snapshot.ts:110-118`:
  `order, nodes, locations, navigation, timeline, legacy`). Полный список строк:
  `nodes.values()` (`:54`) — `readonly ChatConversationViewNode[]`.
- `useConversation(selector)`, `useInput(selector)`, `inputActions` — из
  `ui-conversation` (`slots.md:118`; контракт `contract/input.ts:277-339`).

Источники этих пропсов (что бывает в живом клиенте):

```ts
dsh-client-ui-chat/src/client/apply.ts:153-156
  ctx.uiSession.provide({ hooks: ['chat'], resolve: binding => ({ hooks: { chat: chatSource(binding) } }) })

dsh-client-ui-conversation/src/client/apply.ts:315-331
  ctx.uiSession.provide({
    hooks: ['conversation', 'input'],
    props: ['inputActions'],
    resolve: binding => ({ hooks: { conversation: …, input: … }, props: { inputActions: … } }),
  })
```

Черновик: чтение — `useInput(s => s.draft)`, запись — `inputActions.setDraft(text)`
(`contract/input.ts:295`, состояние `:321`).

### Доходят ли события сессии до браузера

Да, но **не** через Cordis-события клиента. Клиентских событий всего четыре:
`connection/reset`, `locale/change`, `slots/changed`, `theme/change`; событий
сессии среди них нет. Поток событий берут из привязки:

```ts
dsh-api-session-controller/src/client/contract/events.ts:108-117
  SessionEventWindow { entries, hasMore, revision, change }
  SessionEventSource = ObservableSnapshot<SessionEventWindow>   // getSnapshot + subscribe
```

Образец подписки — `chatSource(binding)` в `ui-chat/src/client/apply.ts:102-151`:
`ctx.sessions.retainInfo`, ожидание `retainedFacets.conversation > 0`,
`eventSource.subscribe(...)`, фильтр `change.kind !== 'append'`.

Перед заимствованием привязки нужен retain:
`ctx.sessions.retain(target, { source, connection?, facets?, signal? })`
(`contract/sessions.ts:36-50`, `:76`); `facets: { conversation: true }` держит
свёртку чата живой. `binding(id)` — заимствование без retain
(`sessions/service.ts:559-566`).

Внутри компонента проще не подписываться руками, а взять `useChat`/`useSession`.
Ручная подписка нужна только в `apply`-мире, вне React.

## 7. Куда садиться: безопасные и небезопасные места

### Безопасно: `conversation.chat.user.before`

Chain/`session`, `replaceRisk: 'none'`, требуется `select`. Объявление даёт
только штатная запись `key: 'user'`; вставка в неё — через `ctx.slots.inject`
(иначе «seat withheld», `slot-catalog.ts:73-74`). Живой образец целиком:

```ts
@deepseek-ai/dsh-experimental-liveshare/src/client/index.ts:71-75
  ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
    name: 'conversation.chat.user.before',
    locale: NS,
    select: owner => shareViewerAuthor(owner.source) ?? null,
  }, SharedSessionOrigin))
```

Что получает победитель: `{ ...ownerProps, matched }`
(`scoped-slots.tsx:1474-1476`), то есть `{ source, kind, matched }` плюс 19
стандартных пропсов. `kind` — `'user' | 'steering'`, `source` — долговечный
источник сообщения (`contract/slots.ts:223-235`).

Чтобы из декорации добраться до строки сообщения, нужен `useChat` и поиск по
`s.nodes.values()` до совпадения `node.data.source === source`: ссылка на
`source` сохраняется по идентичности от `conversation-nodes/message.ts:122,133`
через `chatNode` до `MessageItem.tsx:227`. Так доступны `data.seq` (seq события,
он же `eventSeq` для `preview`/`plan`), `data.content` и
`node.location.turn.turn` (номер хода). Это вывод из кода, не исполнение.

Ограничение площадки: строки steering и pending/echo **не** вызывают цепочку —
они идут через `UNDECORATED_ROW`/`NO_MESSAGE_SOURCE` (`MessageItem.tsx:173-177`),
поэтому декорация физически не может появиться над ними (так и написано в
документации слота, `contract/slots.ts:470-480`). Для rewind это скорее плюс:
перематывать имеет смысл только долговечные сообщения.

Риск перекрытия: `priority` в установленном пакете не передавать. Все штатные
записи стоят на `0`, а дубликат `(key, priority)` запрещён; цепочка же
сортируется по `priority` и при равенстве сохраняет порядок регистрации
(`slots.md:71`, живая валидация ядра).

### Небезопасно: перекрывать `key: 'user'`

Не рекомендую. Причина двойная:

1. Замена не может переобъявить `children: { 'conversation.chat.user.before': … }` —
   падает `slot "…" is already declared (by …)`.
2. Без этого объявления штатная запись остаётся с неотрендеренным объявлением,
   и `user.before` умирает **для всех** плагинов, включая liveshare.

Плюс в установленном пакете перекрытие требует явного другого `priority`
(`keyed slot "…" already has an entry for key "…" at priority 0 …`), тогда как
динамический фасад `cordis`-раннера сам выдаёт более низкий ранг
(`guard.ts:125-132`) и делает это незаметно. То есть код, отлаженный как
динамический плагин, при упаковке в пакет ведёт себя иначе.

### Прочие факты, влияющие на посадку

- `styles.insert(css)` — только динамический раннер
  (`evaluator.ts:89-90`, `providers.ts:63`). Установленный пакет вставляет CSS
  сам, как `ensureStyles()` в `default-workspace/client.js:208-225`.
- `shell.overlay` — list/`root`, `replaceRisk: 'none'`, обязательные `id` и
  опциональные `order`/`label` (живая проверка). В `root`-области **нет**
  `useChat`/`useSession`, и оверлею нужно самому включать pointer-events.
- `conversation.chat.turnTail` — list/`session`, `replaceRisk: 'none'`,
  обязательный `id`; owner `TurnTailOwnerProps = { turn: TurnLocation, seq, openFile }`
  (`contract/slots.ts:59-64`), где номер хода — это `turn.turn`, а `seq` —
  seq события `turn/end` (его же передают в `forkAt`, `TurnTailNodeView.tsx:70`).
  Годится для кнопки на хвосте хода, но не для декорации конкретного сообщения.
- `conversation.chat.user.content` — фабрика с единственным определением и
  дочерним `user.images`; подменить нельзя (§2).
- Портал технически доступен: `require('react-dom')` и
  `require('react-dom/client')` резолвятся из статической таблицы шелла, и сам
  шелл использует `createPortal`. Но штатное место для плавающих слоёв —
  `shell.overlay`.

## 8. Что проверено живьём, а что выведено из кода

Живая страница (`cordis_inspect`, `platform: "client"`):

- `conversation.chat.user.before`: chain/`session`, `available: true`,
  `replaceRisk: 'none'`, `select` обязателен, `occupants: []`,
  `declaredBy: an entry in "conversation.chat.node"`, 19 стандартных пропсов.
- `conversation.chat.node`: keyed/`session`, `replaceRisk: 'shadows-shipped-ui'`,
  занятые ключи перечислены доменом (20 штук, включая `user`, `steering`,
  `turn-tail`, `tool-call`, `unknown`), `hookContext: ChatNodeHookContext`.
- `conversation.chat.turnTail`: list/`session`, `replaceRisk: 'none'`, живые
  occupants — `client-ui-action-cards`, `client-ui-plan`, `client-ui-deliverables`,
  `schedule-created` (order 20).
- `factory:conversation.chat.user.content`: `available: true`, единственный
  регистрант, дочерний `conversation.chat.user.images` (single/`session`).
- `shell.overlay`: list/`root`, `replaceRisk: 'none'`.

Расхождение с документацией: статический каталог
(`dsh-cordis-client-runner/src/client/slot-catalog.ts:826-872`) указывает у
`user.before` занятого `experimental-liveshare SharedSessionOrigin`, а живая
страница показывает `occupants: []` — каталог описывает поставку, а не то, что
реально включено в профиле.

Выведено из кода, не исполнено: восстановление строки сообщения через
`useChat` + совпадение `data.source` по ссылке (§7); фактический состав
`localStorage`-диапазона скрытых ходов после перезагрузки страницы в живом
браузере не проверялся.
