/**
 * Tests for the Host half as the browser uses it: the registered Fetch route
 * (`preview`, `plan`, `restore`) driven through a stand-in `ctx` on a real git
 * repository, with the real hooks feeding the snapshot store.
 *
 * Nothing here mocks the store or the folds. `apply()` installs the turn hooks
 * exactly as the Host would, the test fires them the way the agent loop does,
 * and then asks the route what it would answer.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply } from '../index.js'

/** Окружение, при котором git не зависит от конфигурации машины. */
const GIT_ENV = {
  GIT_CONFIG_COUNT: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'rewind test',
  GIT_AUTHOR_EMAIL: 'rewind@test',
  GIT_COMMITTER_NAME: 'rewind test',
  GIT_COMMITTER_EMAIL: 'rewind@test',
}

/** Выполнить git в каталоге и вернуть stdout. */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' })
}

/** Временный репозиторий с одним коммитом. */
async function makeRepo(t, files) {
  const repo = await mkdtemp(join(tmpdir(), 'rewind-route-repo-'))
  t.after(() => rm(repo, { recursive: true, force: true }))
  git(repo, 'init', '-q', '.')
  for (const [path, body] of Object.entries(files)) {
    const absolute = join(repo, path)
    await mkdir(join(absolute, '..'), { recursive: true })
    await writeFile(absolute, body)
  }
  git(repo, 'add', '--all')
  git(repo, 'commit', '-qm', 'init')
  return repo
}

/** Записать файл рабочей копии. */
async function write(repo, path, body) {
  await writeFile(join(repo, path), body)
}

/** Прочитать файл рабочей копии. */
async function read(repo, path) {
  return readFile(join(repo, path), 'utf8')
}

let nextMessage = 0

const prompt = (text) => ({
  type: 'user/message',
  data: { id: `message-${++nextMessage}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})

const start = (turn) => ({ type: 'turn/start', data: { turn } })

const end = (turn) => ({ type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })

/** Расставить `seq` по порядку лога, как это делает хранилище сессий. */
function withSeq(entries) {
  let seq = 0
  return entries.map((entry) => ({ ...entry, seq: seq++, time: 1_795_000_000_000 + seq }))
}

/** Лог из двух завершённых ходов; у первого сообщения seq 2, у второго — 5. */
function twoTurns() {
  return withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    end(1),
    start(2),
    prompt('second question'),
    end(2),
  ])
}

let nextCall = 0

/**
 * Пара `tool/call` + `tool/result`, как их пишет живой ход.
 *
 * Аргументы в логе лежат JSON-строкой, а путь Host возвращает в `meta`
 * успешного результата — именно по этим двум событиям плагин и понимает,
 * какие файлы ход действительно правил.
 * @param {number} turn - номер хода, которым вызван инструмент.
 * @param {string} name - имя инструмента.
 * @param {string|null} path - путь, который называет инструмент, либо null.
 * @returns {object[]} события вызова и его результата.
 */
function toolEvents(turn, name, path) {
  const callId = `call-${++nextCall}`
  const call = {
    type: 'tool/call',
    data: {
      turn,
      step: 1,
      callId,
      name,
      arguments: JSON.stringify(path === null
        ? { command: 'touch a.txt', description: 'make a file' }
        : { file_path: path, old_string: 'x', new_string: 'y' }),
    },
  }
  if (path === null) {
    // `bash` не отчитывается о пути: так выглядит ход, чьи правки нельзя
    // приписать ни одному названному файлу.
    return [call, { type: 'tool/result', data: { turn, step: 1, message: { toolCallId: callId, isError: false } } }]
  }
  const result = {
    type: 'tool/result',
    data: {
      turn,
      step: 1,
      message: { toolCallId: callId, isError: false },
      meta: { operation: 'update', path, diffs: [{ path }] },
    },
  }
  return [call, result]
}

/** Два завершённых хода, каждый из которых правит `a.txt` через `edit`. */
function twoTurnsWithEdits(repo) {
  const path = join(repo, 'a.txt')
  return withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    ...toolEvents(1, 'edit', path),
    end(1),
    start(2),
    prompt('second question'),
    ...toolEvents(2, 'edit', path),
    end(2),
  ])
}

/**
 * Поднять Host-половину на поддельном `ctx`.
 *
 * Заменяется ровно то, что `apply()` читает у окружения: путь хранилища,
 * логгер, живые сессии, холодное чтение лога и регистрация Fetch-маршрута.
 * Хуки отдаются тесту, чтобы он мог вызвать их так же, как это делает
 * агентный цикл.
 *
 * `store` позволяет поднять второй Host на том же хранилище — так проверяется
 * перезапуск; в этом случае каталог удаляет владелец. `cold` прячет сессию из
 * `ctx.sessions`, и лог приходит только холодным чтением, как после
 * перезапуска.
 *
 * `services` подставляет сервисы вложений (`attachments`, `fileUploads`,
 * `agents`, `llm`): без них маршрут честно сообщает, что перенести
 * вложения нечем.
 * @param t - тестовый контекст.
 * @param repo - рабочий каталог сессии.
 * @param options - `{ store, cold, events, services }`.
 */
async function makeHost(t, repo, options = {}) {
  const owned = options.store === undefined
  const store = owned ? await mkdtemp(join(tmpdir(), 'rewind-route-store-')) : options.store
  const cold = options.cold === true
  const handlers = new Map()
  const disposers = []
  const routes = []
  const session = {
    id: 'session-route',
    header: { cwd: repo, delegationDepth: 0 },
    events: options.events ?? [],
    snapshotEvents() {
      return this.events
    },
  }
  const services = options.services ?? {}
  const ctx = {
    logger: { info() {}, warn() {} },
    get(name) {
      if (name === 'dshPath') return () => store
      return services[name]
    },
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    effect(factory) {
      const disposer = factory()
      if (typeof disposer === 'function') disposers.push(disposer)
      return () => {}
    },
    sessions: { get: (id) => (!cold && id === session.id ? session : undefined) },
    sessionQuery: {
      async readSession(id) {
        if (cold && id === session.id) return { events: session.events, session: session.header }
        throw new Error('no such session')
      },
    },
    connection: {
      fetch: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
    },
  }
  /** Выполнить освобождение сейчас — так тест изображает остановку Host. */
  async function closeHost() {
    for (const dispose of disposers.splice(0)) {
      try {
        await dispose()
      } catch {
        // Освобождение не должно ронять тест: он проверяет маршрут, не уборку.
      }
    }
  }
  t.after(async () => {
    await closeHost()
    if (owned) await rm(store, { recursive: true, force: true })
  })
  apply(ctx)
  assert.equal(routes.length, 1, 'apply зарегистрировал ровно один маршрут')
  assert.equal(routes[0].path, '/api/rewind')
  return {
    session,
    store,
    close: closeHost,
    /** Лейблы снапшотов сессии, как они лежат в `index.json`. */
    async labels() {
      const parsed = JSON.parse(await readFile(join(store, 'index.json'), 'utf8'))
      return Object.keys(parsed.sessions[session.id].snapshots).sort()
    },
    /** Отправить POST в маршрут и вернуть разобранный ответ. */
    async post(payload) {
      const request = new Request('http://127.0.0.1/api/rewind', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const response = await routes[0].fetch(request)
      return { status: response.status, body: await response.json() }
    },
    /** Снять baseline так, как это делает первый вызов инструмента. */
    async baseline() {
      await handlers.get('tools/pre-execute')({ agent: { session } }, async () => {})
    },
    /** Закрыть ход и получить его снимок `turn:<n>:after`. */
    async stopTurn(turn) {
      await handlers.get('agent/turn-stopping')({ agent: { session }, turn })
    },
  }
}

const pairs = (files) => files.map((file) => `${file.path}:${file.status}`).sort()

/** Номер события по предикату: тест не должен зависеть от ручного счёта seq. */
function seqOfEvent(events, predicate) {
  const found = events.find(predicate)
  assert.ok(found !== undefined, 'test fixture lost an event')
  return found.seq
}

/** Номер сообщения пользователя с заданным текстом. */
function promptSeq(events, text) {
  return seqOfEvent(events, (event) => event.type === 'user/message' && event.data.content[0].text === text)
}

test('сессия с готовыми ходами откатывается к своему baseline', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  // Так выглядит сессия, которую плагин впервые увидел уже с двумя
  // завершёнными ходами: лейблов `turn:1:after` / `turn:2:after` у неё нет, есть
  // только `baseline`, снятый при первом живом событии, когда в логе уже было
  // два завершённых хода.
  const path = join(repo, 'a.txt')
  const log = [
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    ...toolEvents(1, 'edit', path),
    end(1),
    start(2),
    prompt('second question'),
    ...toolEvents(2, 'edit', path),
    end(2),
    start(3),
    prompt('third question'),
    ...toolEvents(3, 'edit', path),
  ]
  host.session.events = withSeq(log)
  // Рабочая копия на момент первого наблюдения: результат ходов 1–2.
  await write(repo, 'a.txt', 'two\n')
  await host.baseline()
  // Третий ход прошёл и что-то поменял.
  await write(repo, 'a.txt', 'three\n')
  // Префикс тот же, поэтому `seq` сообщения и его граница не сдвинулись.
  host.session.events = withSeq([...log, end(3)])
  await host.stopTurn(3)

  const thirdSeq = promptSeq(host.session.events, 'third question')
  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: thirdSeq })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.turn, 3)
  assert.equal(previewed.body.restorable, true)
  assert.deepEqual(pairs(previewed.body.files), ['a.txt:modified'])
  assert.equal(previewed.body.attributable, true)
  assert.deepEqual(previewed.body.foreign, [])

  const restored = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: thirdSeq })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.restored, true)
  assert.equal(await read(repo, 'a.txt'), 'two\n')

  // Сессия не может откатиться дальше своего начала: её baseline снят на
  // границе хода 3, и для хода 2 (чей лейбл — `turn:1:after`, а его у сессии
  // нет) он не годится.
  const secondSeq = promptSeq(host.session.events, 'second question')
  const tooEarly = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: secondSeq })
  assert.equal(tooEarly.body.restorable, false)
  assert.equal(tooEarly.body.reasonCode, 'no-snapshot')
})

test('каталог без git: preview и restore деградируют мягко', async (t) => {
  const plain = await mkdtemp(join(tmpdir(), 'rewind-route-plain-'))
  t.after(() => rm(plain, { recursive: true, force: true }))
  await writeFile(join(plain, 'a.txt'), 'one\n')
  const host = await makeHost(t, plain)
  host.session.events = twoTurns()
  await host.baseline()

  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.restorable, false)
  assert.equal(previewed.body.reasonCode, 'no-snapshot')

  const restored = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.restored, false)
  assert.deepEqual(restored.body.files, [])
  assert.equal(await readFile(join(plain, 'a.txt'), 'utf8'), 'one\n')
})

test('preview сравнивает рабочую копию со снимком предыдущего хода', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  const events = twoTurnsWithEdits(repo)
  // Ход 1 ещё открыт, ни один ход не закончен: это и есть состояние до хода 1.
  host.session.events = events.slice(0, 2)
  await host.baseline()
  // Работа хода 1, затем его снимок.
  await write(repo, 'a.txt', 'two\n')
  host.session.events = events
  await host.stopTurn(1)
  // Работа хода 2 — уже после снимка `turn:1:after`.
  await write(repo, 'a.txt', 'three\n')

  const second = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: promptSeq(events, 'second question') })
  assert.equal(second.status, 200)
  assert.equal(second.body.turn, 2)
  assert.equal(second.body.restorable, true)
  assert.deepEqual(pairs(second.body.files), ['a.txt:modified'])
  assert.deepEqual(second.body.attachments, [])

  // Первый ход сравнивается с baseline, а не с turn:0:after.
  const first = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: promptSeq(events, 'first question') })
  assert.equal(first.status, 200)
  assert.equal(first.body.restorable, true)
  assert.deepEqual(pairs(first.body.files), ['a.txt:modified'])
})

test('preview не приписывает ходу файлы, которых он не трогал', async (t) => {
  // Главный дефект плагина: правки пользователя в рабочей копии выглядели как
  // правки хода. Лог хода говорит, что правился только `a.txt`, поэтому `b.txt`
  // остаётся вне отката.
  const repo = await makeRepo(t, { 'a.txt': 'one\n', 'b.txt': 'b-one\n' })
  const host = await makeHost(t, repo)
  const events = twoTurnsWithEdits(repo)
  host.session.events = events.slice(0, 2)
  await host.baseline()
  await write(repo, 'a.txt', 'two\n')
  host.session.events = events
  await host.stopTurn(1)
  // Пользовательская правка, не имеющая отношения ко второму ходу, но сделанная
  // уже после снимка `turn:1:after` — ровно так она и попадает в diff.
  await write(repo, 'b.txt', 'b-user\n')
  await write(repo, 'a.txt', 'three\n')

  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: promptSeq(events, 'second question') })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.attributable, true)
  assert.deepEqual(pairs(previewed.body.files), ['a.txt:modified'])
  assert.deepEqual(pairs(previewed.body.foreign), ['b.txt:modified'])

  // Откат трогает только файл хода: чужая правка остаётся на месте.
  const restored = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: promptSeq(events, 'second question') })
  assert.equal(restored.body.restored, true)
  assert.deepEqual(pairs(restored.body.files), ['a.txt:modified'])
  assert.equal(await read(repo, 'a.txt'), 'two\n')
  assert.equal(await read(repo, 'b.txt'), 'b-user\n')
})

test('правка раннего хода откатывает и файлы заменяемых ходов после него', async (t) => {
  // Правка хода 1 заменяет в чате и ход 2, поэтому агент должен увидеть
  // состояние до хода 1, а не будущее, в котором уже применена работа хода 2.
  // Раньше откат сужался до файлов самого хода 1, и `b.txt` оставался с
  // правкой хода 2 — то есть с работой, которая из чата уже убрана.
  const repo = await makeRepo(t, { 'a.txt': 'a0\n', 'b.txt': 'b0\n', 'note.md': 'n0\n' })
  const host = await makeHost(t, repo)
  const a = join(repo, 'a.txt')
  const b = join(repo, 'b.txt')
  const events = withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    ...toolEvents(1, 'edit', a),
    end(1),
    start(2),
    prompt('second question'),
    ...toolEvents(2, 'edit', b),
    end(2),
  ])
  host.session.events = events.slice(0, 2)
  await host.baseline()
  await write(repo, 'a.txt', 'a1\n')
  await write(repo, 'b.txt', 'b1\n')
  host.session.events = events
  await host.stopTurn(1)
  await write(repo, 'a.txt', 'a2\n')
  await write(repo, 'b.txt', 'b2\n')
  await host.stopTurn(2)
  // Работа пользователя, которую не упоминает ни один ход: она должна выжить.
  await write(repo, 'note.md', 'my own note\n')

  const firstSeq = promptSeq(events, 'first question')
  const branchBefore = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD')
  const headBefore = git(repo, 'rev-parse', 'HEAD')
  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: firstSeq })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.attributable, true)
  assert.deepEqual(pairs(previewed.body.files), ['a.txt:modified', 'b.txt:modified'])
  assert.deepEqual(pairs(previewed.body.foreign), ['note.md:modified'])

  const restored = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: firstSeq })
  assert.equal(restored.body.restored, true)
  assert.equal(await read(repo, 'a.txt'), 'a0\n')
  assert.equal(await read(repo, 'b.txt'), 'b0\n')
  assert.equal(await read(repo, 'note.md'), 'my own note\n')
  // Откат — это правка рабочей копии, а не истории: ветка и HEAD те же, коммитов
  // не появилось. Иначе пользователь потерял бы свои коммиты вместе с правкой.
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), branchBefore)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), headBefore)
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD').trim(), '1')
})

test('ход с bash не сужает откат: приписать правки нечем', async (t) => {
  // `bash` может править любые файлы и не называет их в логе, поэтому весь diff
  // считается работой хода: откатить половину хода хуже, чем показать лишнее.
  const repo = await makeRepo(t, { 'a.txt': 'one\n', 'b.txt': 'b-one\n' })
  const host = await makeHost(t, repo)
  const events = withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('question'),
    ...toolEvents(1, 'bash', null),
    end(1),
  ])
  host.session.events = events.slice(0, 2)
  await host.baseline()
  await write(repo, 'a.txt', 'two\n')
  await write(repo, 'b.txt', 'b-two\n')
  host.session.events = events
  await host.stopTurn(1)

  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.attributable, false)
  assert.deepEqual(pairs(previewed.body.files), ['a.txt:modified', 'b.txt:modified'])
  assert.deepEqual(previewed.body.foreign, [])

  const restored = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(restored.body.restored, true)
  assert.equal(await read(repo, 'a.txt'), 'one\n')
  assert.equal(await read(repo, 'b.txt'), 'b-one\n')
})

test('restore откатывает файлы, снимает safety-снимок и становится пустым', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  const events = twoTurnsWithEdits(repo)
  host.session.events = events.slice(0, 2)
  await host.baseline()
  await write(repo, 'a.txt', 'two\n')
  host.session.events = events
  await host.stopTurn(1)
  await write(repo, 'a.txt', 'three\n')

  const secondSeq = promptSeq(events, 'second question')
  const restored = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: secondSeq })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.restored, true)
  assert.equal(restored.body.turn, 2)
  assert.deepEqual(pairs(restored.body.files), ['a.txt:modified'])
  assert.match(restored.body.safety, /^safety:/)
  // Имя в ответе ничего не стоит: safety-снимок должен лежать в хранилище,
  // иначе откат необратим и упавший safety прошёл бы незамеченным.
  assert.ok((await host.labels()).includes(restored.body.safety))
  assert.equal(await read(repo, 'a.txt'), 'two\n')

  // Откат ко снимку первого хода возвращает то, что было до него.
  const firstSeq = promptSeq(events, 'first question')
  const back = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: firstSeq })
  assert.equal(back.status, 200)
  assert.equal(back.body.restored, true)
  assert.equal(await read(repo, 'a.txt'), 'one\n')

  // Повторный откат ничего не пишет и не считает работу сделанной заново.
  const again = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: firstSeq })
  assert.equal(again.body.restored, true)
  assert.deepEqual(again.body.files, [])
  assert.equal(await read(repo, 'a.txt'), 'one\n')
})

test('stale baseline не откатывается: снимок снят уже после хода', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  // Плагин увидел сессию, когда оба хода уже завершились: baseline содержит их работу.
  host.session.events = twoTurns()
  await host.baseline()
  await write(repo, 'a.txt', 'after both turns\n')

  const first = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(first.status, 200)
  assert.equal(first.body.restorable, false)
  assert.equal(first.body.reasonCode, 'stale-snapshot')

  const second = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 5 })
  assert.equal(second.body.restorable, false)
  assert.equal(second.body.reasonCode, 'no-snapshot')

  const refused = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(refused.status, 200)
  assert.equal(refused.body.restored, false)
  assert.equal(refused.body.reasonCode, 'stale-snapshot')
  assert.equal(refused.body.safety, null)
  assert.equal(await read(repo, 'a.txt'), 'after both turns\n')
})

test('plan собирает content, отказывая пустому тексту до отката', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  host.session.events = twoTurns()
  await host.baseline()

  const edited = await host.post({
    action: 'plan',
    sessionId: host.session.id,
    eventSeq: 5,
    blockIndex: 0,
    text: 'edited question',
  })
  assert.equal(edited.status, 200)
  assert.equal(edited.body.turn, 2)
  // Плана с точкой отреза больше нет: сообщение уходит в тот же чат, поэтому
  // маршрут не отдаёт браузеру границу для новой сессии.
  assert.equal(Object.hasOwn(edited.body, 'boundary'), false)
  assert.deepEqual(edited.body.content, [{ type: 'text', text: 'edited question' }])
  assert.equal(edited.body.text, 'edited question')
  assert.equal(edited.body.droppedAttachments, 0)
  assert.deepEqual(edited.body.attachments, [])

  // Сообщение первого хода тоже редактируется.
  const first = await host.post({ action: 'plan', sessionId: host.session.id, eventSeq: 2, blockIndex: 0, text: 'x' })
  assert.equal(first.body.turn, 1)
  assert.equal(Object.hasOwn(first.body, 'boundary'), false)

  // Пробельный текст отклоняется до отката: отправлять нечего.
  const blank = await host.post({ action: 'plan', sessionId: host.session.id, eventSeq: 5, blockIndex: 0, text: '   ' })
  assert.equal(blank.status, 400)
  assert.equal(blank.body.code, 'empty-text')

  // Событие, не открывающее ход, не редактируется.
  const foreign = await host.post({ action: 'plan', sessionId: host.session.id, eventSeq: 0, blockIndex: 0, text: 'x' })
  assert.equal(foreign.status, 400)
  assert.equal(foreign.body.code, 'not-user-message')
})

test('сообщение из очереди перед ходом больше не мешает редактированию', async (t) => {
  // Раньше такой лог блокировал правку: продолжение делалось в отдельной сессии
  // от точки отреза, и сообщение из очереди открывало бы там первый ход вместо
  // нового текста. Сейчас текст уходит в тот же чат, поэтому очередь — просто
  // история, а не отказ.
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  host.session.events = withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'queued', role: 'user', content: [{ type: 'text', text: 'queued' }], source: { kind: 'user' } }] } },
    end(1),
    start(2),
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    prompt('second question'),
    end(2),
  ])
  await host.baseline()

  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 7 })
  assert.equal(previewed.status, 200)
  // Отказа из-за очереди нет: причина, если она есть, только про снимок.
  assert.ok(
    previewed.body.reasonCode === null || previewed.body.reasonCode === 'no-snapshot'
      || previewed.body.reasonCode === 'stale-snapshot',
    `unexpected reason: ${previewed.body.reasonCode}`,
  )
  assert.equal(Object.hasOwn(previewed.body, 'boundary'), false)

  const planned = await host.post({ action: 'plan', sessionId: host.session.id, eventSeq: 7, blockIndex: 0, text: 'edited' })
  assert.equal(planned.status, 200)
  assert.equal(planned.body.turn, 2)
  assert.deepEqual(planned.body.content, [{ type: 'text', text: 'edited' }])

  // Первый ход редактируется точно так же.
  const first = await host.post({ action: 'plan', sessionId: host.session.id, eventSeq: 2, blockIndex: 0, text: 'edited' })
  assert.equal(first.status, 200)
  assert.equal(first.body.turn, 1)
})

test('незавершённый ход: turn-running и later-turn-running', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  host.session.events = withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    end(1),
    start(2),
    prompt('second question'),
    end(2),
    start(3),
    prompt('third question'),
  ])
  await host.baseline()
  // Работающая сессия правит тот же файл прямо сейчас: отказ обязан оставить
  // и файл, и хранилище нетронутыми.
  await write(repo, 'a.txt', 'written by the running turn\n')
  const before = await host.labels()

  const running = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 8 })
  assert.equal(running.status, 409)
  assert.equal(running.body.code, 'turn-running')

  const blocked = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'later-turn-running')

  // Отказ приходит до отката: ни файла, ни safety-снимка он не трогает.
  for (const eventSeq of [8, 2]) {
    const refused = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq })
    assert.equal(refused.status, 409)
  }
  assert.equal(await read(repo, 'a.txt'), 'written by the running turn\n')
  assert.deepEqual(await host.labels(), before)
})

test('ход без пользовательского сообщения тоже блокирует раннюю правку', async (t) => {
  // Задача по расписанию или пересланное сообщение открывают ход, которого нет
  // в списке редактируемых. Откат доходит до конца лога, поэтому начинать его
  // под работающим агентом нельзя: он перезаписал бы файлы, которые тот пишет.
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  host.session.events = withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    end(1),
    start(2),
    { type: 'user/message', data: { id: 'scheduled-1', role: 'user', content: [{ type: 'text', text: 'scheduled work' }], source: { kind: 'schedule' } } },
  ])
  await host.baseline()

  const blocked = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 2 })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.code, 'later-turn-running')
})

test('после перезапуска Host старый снимок ещё откатывается', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const events = twoTurnsWithEdits(repo)

  // Первая жизнь: плагин видит сессию до первого хода, снимает baseline и оба
  // снимка `turn:<n>:after`, затем Host останавливается.
  const first = await makeHost(t, repo)
  first.session.events = events.slice(0, 2)
  await first.baseline()
  await write(repo, 'a.txt', 'two\n')
  first.session.events = events
  await first.stopTurn(1)
  await write(repo, 'a.txt', 'three\n')
  await first.stopTurn(2)
  const store = first.store
  await first.close()

  // Вторая жизнь: хранилище пережило остановку, а сессии в памяти больше нет —
  // лог читается только холодно, как это и делает настоящий Host.
  const second = await makeHost(t, repo, { store, cold: true, events })
  assert.ok((await second.labels()).includes('turn:1:after'))

  const secondSeq = promptSeq(events, 'second question')
  const preview = await second.post({ action: 'preview', sessionId: second.session.id, eventSeq: secondSeq })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.restorable, true)
  assert.deepEqual(pairs(preview.body.files), ['a.txt:modified'])
  // Предпросмотр — только чтение: пока черновик открыт, рабочая копия не меняется.
  assert.equal(await read(repo, 'a.txt'), 'three\n')

  const restored = await second.post({ action: 'restore', sessionId: second.session.id, eventSeq: secondSeq })
  assert.equal(restored.status, 200)
  assert.equal(restored.body.restored, true)
  assert.match(restored.body.safety, /^safety:/)
  assert.equal(await read(repo, 'a.txt'), 'two\n')

  // Правка раннего сообщения после перезапуска откатывает весь хвост.
  const firstSeq = promptSeq(events, 'first question')
  const early = await second.post({ action: 'restore', sessionId: second.session.id, eventSeq: firstSeq })
  assert.equal(early.status, 200)
  assert.equal(early.body.restored, true)
  assert.equal(await read(repo, 'a.txt'), 'one\n')
})

test('оборванный откат: ошибка маршрута, файлы и лента не тронуты', async (t) => {
  // Откат упал на проверке конфликтов, то есть до первой записи. Маршрут обязан
  // сказать об этом ошибкой, а не `restored: false`: клиент на `restored: false`
  // отправляет текст без отката, и агент работал бы по старым файлам.
  const repo = await makeRepo(t, { '.gitignore': '*.log\n', 'a.txt': 'one\n', 'x.txt': 'file\n' })
  const host = await makeHost(t, repo)
  const a = join(repo, 'a.txt')
  const x = join(repo, 'x.txt')
  const events = withSeq([
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    prompt('first question'),
    ...toolEvents(1, 'edit', a),
    ...toolEvents(1, 'edit', x),
    end(1),
  ])
  host.session.events = events.slice(0, 2)
  await host.baseline()
  await write(repo, 'a.txt', 'two\n')
  await write(repo, 'x.txt', 'two\n')
  host.session.events = events
  await host.stopTurn(1)
  await write(repo, 'a.txt', 'three\n')
  // Ход правил `x.txt`, но на его месте теперь каталог с файлом, которого
  // снапшот не знал: удалять его молча нельзя, поэтому откат обязан прерваться
  // целиком — вместе с `a.txt`.
  await rm(x)
  await mkdir(x)
  await writeFile(join(x, 'inner.log'), 'mine\n')

  const refused = await host.post({ action: 'restore', sessionId: host.session.id, eventSeq: promptSeq(events, 'first question') })
  assert.equal(refused.status, 409)
  // Маршрут пробрасывает код `SnapshotError`, а не прячет его за общим
  // `restore-failed`: в README конфликт каталогов описан именно как `git-failed`.
  assert.equal(refused.body.code, 'git-failed')
  assert.equal(await read(repo, 'a.txt'), 'three\n')
  assert.equal(await readFile(join(x, 'inner.log'), 'utf8'), 'mine\n')
})

/**
 * Сервисы вложений для маршрута: хранилище на диске и сервис загрузок.
 *
 * Хранилище отдаёт байты по ссылке, а загрузки минтируют приём: так
 * проверяется пересборка вложения и проход приёма насквозь — без настоящего
 * `AttachmentStore` и без сети.
 * @param files - содержимое файлов по `attachmentId`.
 */
function attachmentServices(files) {
  const calls = []
  const store = {
    readFileStream(attachment) {
      calls.push({ op: 'readFileStream', id: attachment.attachmentId })
      return (async function* () { yield Buffer.from(files[attachment.attachmentId] ?? '') })()
    },
    async readImage(attachment) {
      calls.push({ op: 'readImage', id: attachment.attachmentId })
      return { ref: attachment, data: Buffer.from(files[attachment.attachmentId] ?? '') }
    },
  }
  let minted = 0
  const uploads = {
    resolve(agent, receiptId) {
      calls.push({ op: 'resolve', receiptId })
      return receiptId === 'staged-ok' ? { type: 'file', attachment: { attachmentId: 'staged', name: 'q.txt', bytes: 2 } } : undefined
    },
    async uploadStream(request) {
      calls.push({ op: 'uploadStream', sessionId: request.sessionId })
      minted += 1
      return { receiptId: `restaged-file-${minted}` }
    },
    async uploadImageStream(request) {
      calls.push({ op: 'uploadImageStream', sessionId: request.sessionId, mediaType: request.mediaType })
      minted += 1
      return { receiptId: `restaged-image-${minted}` }
    },
  }
  return { store, uploads, calls }
}

/** Сообщение с вложениями: картинка, файл и текст. */
const promptWithAttachments = (text) => ({
  type: 'user/message',
  data: {
    id: `message-${++nextMessage}`,
    role: 'user',
    content: [
      { type: 'image', attachment: { attachmentId: 'image-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 } },
      { type: 'file', attachment: { attachmentId: 'file-1', name: 'notes.txt', bytes: 5 } },
      { type: 'text', text },
    ],
    source: { kind: 'user' },
  },
})

test('preview отдаёт вложения сообщения для редактора', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  // Снимка нет: вложения нужны редактору и в отказе, потому что сообщение
  // пересылается в любом случае.
  const host = await makeHost(t, repo)
  host.session.events = withSeq([start(1), promptWithAttachments('look'), end(1)])

  const previewed = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 1 })
  assert.equal(previewed.status, 200)
  assert.equal(previewed.body.reasonCode, 'no-snapshot')
  assert.deepEqual(previewed.body.attachments.map((item) => `${item.kind}:${item.attachment.attachmentId}`), [
    'image:image-1',
    'file:file-1',
  ])
})

test('plan пересылает только оставленные вложения, по порядку редактора', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const services = attachmentServices({ 'image-1': 'png', 'file-1': 'notes' })
  // Приём живёт в области агента, поэтому `resolve` без `agents` не вызывается
  // вовсе — маршрут тогда честно считает такой приём потерянным.
  const host = await makeHost(t, repo, {
    services: { attachments: services.store, fileUploads: services.uploads, agents: { get: () => ({ session: {} }) } },
  })
  host.session.events = withSeq([start(1), promptWithAttachments('look'), end(1)])

  // Редактор снял картинку и добавил файл, который уже загрузил сам: маршрут
  // получает id оставленного и приём добавленного.
  const planned = await host.post({
    action: 'plan',
    sessionId: host.session.id,
    eventSeq: 1,
    blockIndex: 2,
    text: 'look again',
    attachments: [{ id: 'file-1' }, { receiptId: 'staged-ok' }],
  })
  assert.equal(planned.status, 200)
  assert.equal(planned.body.droppedAttachments, 0)
  // Вложения идут первыми, как в композере; текст последним.
  assert.deepEqual(planned.body.content.map((part) => part.type), ['file', 'file', 'text'])
  assert.equal(planned.body.content[0].receiptId, 'restaged-file-1')
  assert.equal(planned.body.content[1].receiptId, 'staged-ok')
  assert.equal(planned.body.content[2].text, 'look again')
  // Приём, который браузер уже получил, заново не загружается: маршрут
  // только проверяет, что он ещё жив.
  assert.deepEqual(services.calls.filter((call) => call.op === 'resolve').map((call) => call.receiptId), ['staged-ok'])
  assert.equal(services.calls.filter((call) => call.op === 'uploadStream').length, 1)
  assert.equal(services.calls.filter((call) => call.op === 'readImage').length, 0)
  assert.deepEqual(planned.body.attachments.map((item) => item.attachment.attachmentId), ['file-1', 'staged'])
})

test('plan считает потерянные вложения и отказывает пустому сообщению', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const services = attachmentServices({ 'image-1': 'png', 'file-1': 'notes' })
  const host = await makeHost(t, repo, { services: { attachments: services.store, fileUploads: services.uploads } })
  host.session.events = withSeq([start(1), promptWithAttachments('look'), end(1)])

  // Чужой id и мёртвый приём: оба попадают в счётчик, текст всё равно уходит.
  const partial = await host.post({
    action: 'plan',
    sessionId: host.session.id,
    eventSeq: 1,
    blockIndex: 2,
    text: 'kept text',
    attachments: [{ id: 'file-1' }, { id: 'gone' }, { receiptId: 'dead' }],
  })
  assert.equal(partial.status, 200)
  assert.equal(partial.body.droppedAttachments, 2)
  assert.equal(partial.body.content.at(-1).text, 'kept text')

  // Без сервисов вложений перенести нечего; сообщение без текста отклоняется до
  // отката, а не после него.
  const bare = await makeHost(t, repo)
  bare.session.events = withSeq([start(1), promptWithAttachments('look'), end(1)])
  const refused = await bare.post({ action: 'plan', sessionId: bare.session.id, eventSeq: 1, blockIndex: 2, text: '  ' })
  assert.equal(refused.status, 400)
  assert.equal(refused.body.code, 'empty-text')
})

test('plan отказывает картинкам, если модель их не принимает', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const services = attachmentServices({ 'image-1': 'png', 'file-1': 'notes' })
  const host = await makeHost(t, repo, {
    services: {
      attachments: services.store,
      fileUploads: services.uploads,
      agents: { get: () => ({ model: { current: () => ({ provider: 'deepseek', model: 'text-only' }) } }) },
      llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
    },
  })
  host.session.events = withSeq([start(1), promptWithAttachments('look'), end(1)])

  // Проверка до загрузки: иначе картинка уже была бы перенесена, а сообщение
  // всё равно не прошло бы допуск — после отката файлов.
  const refused = await host.post({
    action: 'plan',
    sessionId: host.session.id,
    eventSeq: 1,
    blockIndex: 2,
    text: 'look',
    attachments: [{ id: 'image-1' }],
  })
  assert.equal(refused.status, 400)
  assert.equal(refused.body.code, 'image-unsupported')
  assert.equal(services.calls.filter((call) => call.op === 'uploadImageStream').length, 0)
  assert.equal(services.calls.filter((call) => call.op === 'readImage').length, 0)
})

test('неизвестные запросы и сессии отклоняются кодами контракта', async (t) => {
  const repo = await makeRepo(t, { 'a.txt': 'one\n' })
  const host = await makeHost(t, repo)
  host.session.events = twoTurns()

  const unknown = await host.post({ action: 'rewind', sessionId: host.session.id })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.code, 'unknown-action')
  const missing = await host.post({ action: 'preview', sessionId: 'session-elsewhere', eventSeq: 2 })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.code, 'no-session')

  const noId = await host.post({ action: 'preview' })
  assert.equal(noId.status, 400)
  assert.equal(noId.body.code, 'bad-request')

  const noTurn = await host.post({ action: 'preview', sessionId: host.session.id })
  assert.equal(noTurn.status, 400)
  assert.equal(noTurn.body.code, 'bad-request')

  const notATurn = await host.post({ action: 'preview', sessionId: host.session.id, eventSeq: 0 })
  assert.equal(notATurn.status, 400)
  assert.equal(notATurn.body.code, 'not-a-turn')
})
