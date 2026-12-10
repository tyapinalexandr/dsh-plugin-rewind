/**
 * Тесты хранилища снапшотов на настоящих git-репозиториях: снапшот, откат,
 * игнорируемые файлы, не-git каталог, сохранность `index.json` между
 * перезапусками и границы, за которыми снапшот молча врёт: чужой репозиторий,
 * нечитаемый файл, потерянные объекты и рассинхронизированный индекс.
 *
 * Каждый тест работает в своей временной паре каталогов: `repo` — рабочая
 * копия, `store` — durable-каталог плагина.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { SnapshotError, baselineOnBoundary, createSnapshots, labelBefore, resolveBeforeLabel, staleMark } from '../snapshots.js'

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

/**
 * Временный репозиторий с коммитом и отдельным хранилищем снапшотов.
 *
 * @param {object} context - контекст теста (для очистки).
 * @param {Record<string, string>} files - файлы первого коммита.
 * @returns {Promise<{ repo: string, store: string }>}
 */
async function makeFixture(context, files) {
  const repo = await mkdtemp(join(tmpdir(), 'rewind-repo-'))
  const store = await mkdtemp(join(tmpdir(), 'rewind-store-'))
  context.after(async () => {
    await rm(repo, { recursive: true, force: true })
    await rm(store, { recursive: true, force: true })
  })
  git(repo, 'init', '-q', '.')
  for (const [path, body] of Object.entries(files)) {
    await writeDeep(repo, path, body)
  }
  git(repo, 'add', '--all')
  git(repo, 'commit', '-qm', 'init')
  return { repo, store }
}

/** Записать файл, создав недостающие каталоги. */
async function writeDeep(root, path, body) {
  const absolute = join(root, path)
  await mkdir(join(absolute, '..'), { recursive: true })
  await writeFile(absolute, body)
}

/** Прочитать файл как UTF-8. */
async function read(root, path) {
  return readFile(join(root, path), 'utf8')
}

/** Существует ли путь. */
async function exists(root, path) {
  try {
    await stat(join(root, path))
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/** Список изменений в виде «путь:статус», чтобы удобно сравнивать. */
const asPairs = (files) => files.map((file) => `${file.path}:${file.status}`).sort()

/** Проверка кода `SnapshotError` для `assert.rejects`. */
const codeIs = (...codes) => (error) => error instanceof SnapshotError && codes.includes(error.code)

test('снапшот и откат возвращают правку, создание и удаление файла', async (t) => {
  const { repo, store } = await makeFixture(t, {
    'a.txt': 'one\n',
    'deep/b.txt': 'two\n',
    'gone.txt': 'bye\n',
  })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  assert.equal(await snapshots.attach('s1', repo), true)
  const tree = await snapshots.snapshot('s1', 'baseline')
  assert.match(tree, /^[0-9a-f]{40,64}$/)
  assert.equal(snapshots.tree('s1', 'baseline'), tree)
  assert.equal(snapshots.tree('s1', 'turn:9:after'), null)

  const head = git(repo, 'rev-parse', 'HEAD').trim()
  const branch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim()
  const userIndex = await readFile(join(repo, '.git', 'index'))

  await writeFile(join(repo, 'a.txt'), 'changed\n')
  await writeFile(join(repo, 'fresh.txt'), 'new\n')
  await rm(join(repo, 'gone.txt'))

  const listed = await snapshots.changes('s1', 'baseline')
  assert.deepEqual(asPairs(listed), ['a.txt:modified', 'fresh.txt:added', 'gone.txt:deleted'])
  // Снапшот и сравнение работают на копии индекса и не подменяют пользователю
  // staged-состояние.
  assert.deepEqual(await readFile(join(repo, '.git', 'index')), userIndex)

  const restored = await snapshots.restore('s1', 'baseline')
  assert.deepEqual(asPairs(restored), asPairs(listed))
  assert.equal(await read(repo, 'a.txt'), 'one\n')
  assert.equal(await read(repo, 'deep/b.txt'), 'two\n')
  assert.equal(await read(repo, 'gone.txt'), 'bye\n')
  assert.equal(await exists(repo, 'fresh.txt'), false)

  assert.deepEqual(await snapshots.changes('s1', 'baseline'), [])
  // Откат синхронизирует настоящий индекс: в `status` не остаётся ни
  // отменённых правок, ни исчезнувших файлов, а в коммите — прежнее дерево.
  assert.equal(git(repo, 'status', '--porcelain'), '')
  assert.equal(git(repo, 'rev-parse', 'HEAD^{tree}').trim(), tree)
  // Файлы и индекс приведены в порядок, но история не переписана: HEAD и ветка
  // те же, коммитов откат не создаёт.
  assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), head)
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), branch)
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD').trim(), '1')
})

test('откат по списку путей оставляет остальные правки на месте', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n', 'b.txt': 'b\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s-part', repo)
  await snapshots.snapshot('s-part', 'baseline')
  await writeFile(join(repo, 'a.txt'), 'changed\n')
  await writeFile(join(repo, 'b.txt'), 'user edit\n')

  // Список — то, что лог приписал ходу: только `a.txt`.
  const restored = await snapshots.restore('s-part', 'baseline', ['a.txt'])
  assert.deepEqual(asPairs(restored), ['a.txt:modified'])
  assert.equal(await read(repo, 'a.txt'), 'one\n')
  // Правка, которую список не назвал, должна выжить — ради этого всё и делалось.
  assert.equal(await read(repo, 'b.txt'), 'user edit\n')
  assert.deepEqual(
    asPairs(await snapshots.changes('s-part', 'baseline')),
    ['b.txt:modified'],
  )
})

test('откат по пустому списку не меняет ничего', async (t) => {
  // Ход ничего не правил: чужая работа в рабочей копии не должна пострадать
  // от того, что откатывать нечего.
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s-empty', repo)
  await snapshots.snapshot('s-empty', 'baseline')
  await writeFile(join(repo, 'a.txt'), 'user edit\n')

  assert.deepEqual(await snapshots.restore('s-empty', 'baseline', []), [])
  assert.equal(await read(repo, 'a.txt'), 'user edit\n')
})

test('откат удаляет файл, созданный после снапшота, вместе с пустым каталогом', async (t) => {
  const { repo, store } = await makeFixture(t, { 'keep.txt': 'k\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s2', repo)
  await snapshots.snapshot('s2', 'baseline')

  await writeDeep(repo, 'later/deeper/note.md', 'late\n')
  await writeDeep(repo, 'later/other.txt', 'late too\n')
  assert.deepEqual(
    asPairs(await snapshots.changes('s2', 'baseline')),
    ['later/deeper/note.md:added', 'later/other.txt:added'],
  )

  await snapshots.restore('s2', 'baseline')
  assert.equal(await exists(repo, 'later/deeper/note.md'), false)
  assert.equal(await exists(repo, 'later/other.txt'), false)
  assert.equal(await exists(repo, 'later/deeper'), false)
  assert.equal(await exists(repo, 'later'), false)
  assert.equal(await read(repo, 'keep.txt'), 'k\n')
  assert.equal(await snapshots.changes('s2', 'baseline').then((files) => files.length), 0)

  // Новый коммит не мешает: снапшот живёт в своей объектной базе.
  git(repo, 'commit', '-qam', 'noop', '--allow-empty')
  assert.equal(await snapshots.changes('s2', 'baseline').then((files) => files.length), 0)
})

test('игнорируемый файл не попадает в снапшот и не восстанавливается', async (t) => {
  const { repo, store } = await makeFixture(t, {
    '.gitignore': '*.log\nbuild/\n',
    'src/app.js': 'export {}\n',
  })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s3', repo)
  await snapshots.snapshot('s3', 'baseline')

  await writeFile(join(repo, 'debug.log'), 'noise\n')
  await writeDeep(repo, 'build/out.txt', 'artifact\n')
  await writeFile(join(repo, 'src/app.js'), 'export { version: 2 }\n')

  // Видна только правка отслеживаемого файла.
  assert.deepEqual(asPairs(await snapshots.changes('s3', 'baseline')), ['src/app.js:modified'])

  await snapshots.restore('s3', 'baseline')
  assert.equal(await read(repo, 'src/app.js'), 'export {}\n')
  assert.equal(await read(repo, 'debug.log'), 'noise\n')
  assert.equal(await read(repo, 'build/out.txt'), 'artifact\n')
})

test('каталог без git: attach false и мягкая деградация', async (t) => {
  const plain = await mkdtemp(join(tmpdir(), 'rewind-plain-'))
  const store = await mkdtemp(join(tmpdir(), 'rewind-store-'))
  t.after(async () => {
    await rm(plain, { recursive: true, force: true })
    await rm(store, { recursive: true, force: true })
  })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  assert.equal(await snapshots.attach('s4', plain), false)
  assert.equal(await snapshots.snapshot('s4', 'baseline'), null)
  assert.equal(snapshots.tree('s4', 'baseline'), null)
  assert.deepEqual(await snapshots.changes('s4', 'baseline'), [])
  assert.deepEqual(await snapshots.restore('s4', 'baseline'), [])
  assert.equal(await snapshots.attach('s4', join(plain, 'missing')), false)
})

test('состояние переживает пересоздание хранилища', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  const first = createSnapshots({ directory: store })
  await first.attach('s5', repo)
  const tree = await first.snapshot('s5', 'turn:1:after')
  await first.close()

  const state = JSON.parse(await read(store, 'index.json'))
  assert.equal(state.version, 1)
  assert.equal(state.sessions.s5.snapshots['turn:1:after'], tree)

  await writeFile(join(repo, 'a.txt'), 'two\n')
  const second = createSnapshots({ directory: store })
  t.after(() => second.close())
  assert.equal(await second.attach('s5', repo), true)
  assert.equal(second.tree('s5', 'turn:1:after'), tree)
  assert.deepEqual(asPairs(await second.changes('s5', 'turn:1:after')), ['a.txt:modified'])
  await second.restore('s5', 'turn:1:after')
  assert.equal(await read(repo, 'a.txt'), 'one\n')
})

test('битый index.json читается как пустое состояние', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  await writeFile(join(store, 'index.json'), '{ this is not json')
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  assert.equal(await snapshots.attach('s6', repo), true)
  assert.equal(snapshots.tree('s6', 'baseline'), null)
  const tree = await snapshots.snapshot('s6', 'baseline')
  assert.match(tree, /^[0-9a-f]{40,64}$/)
  assert.equal(snapshots.tree('s6', 'baseline'), tree)
})

test('откат синхронизирует настоящий индекс с восстановленной копией', async (t) => {
  const { repo, store } = await makeFixture(t, {
    '.gitattributes': '* text=auto\n',
    'a.txt': 'one\n',
    'crlf.txt': 'one\r\ntwo\r\n',
  })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s7', repo)
  const tree = await snapshots.snapshot('s7', 'baseline')

  // Staged-правка, staged-новый файл и правка CRLF-файла: без синхронизации
  // индекса `git status` показывал бы их и после отката.
  await writeFile(join(repo, 'a.txt'), 'staged\n')
  git(repo, 'add', 'a.txt')
  await writeDeep(repo, 'fresh/new.txt', 'new\n')
  git(repo, 'add', 'fresh/new.txt')
  await writeFile(join(repo, 'crlf.txt'), 'one\r\nthree\r\n')

  assert.deepEqual(
    asPairs(await snapshots.changes('s7', 'baseline')),
    ['a.txt:modified', 'crlf.txt:modified', 'fresh/new.txt:added'],
  )
  assert.equal(git(repo, 'status', '--porcelain'), 'M  a.txt\n M crlf.txt\nA  fresh/new.txt\n')

  await snapshots.restore('s7', 'baseline')
  assert.equal(await read(repo, 'a.txt'), 'one\n')
  assert.equal(await exists(repo, 'fresh/new.txt'), false)
  assert.deepEqual(await snapshots.changes('s7', 'baseline'), [])
  assert.equal(git(repo, 'status', '--porcelain'), '')
  assert.equal(git(repo, 'rev-parse', 'HEAD^{tree}').trim(), tree)
})

test('снапшот чужого репозитория не откатывается и не портит его файлы', async (t) => {
  const first = await makeFixture(t, { 'a.txt': 'one\n' })
  const second = await makeFixture(t, { 'b.txt': 'two\n' })
  const snapshots = createSnapshots({ directory: first.store })
  t.after(() => snapshots.close())

  await snapshots.attach('s8', first.repo)
  const tree = await snapshots.snapshot('s8', 'baseline')

  await writeFile(join(second.repo, 'b.txt'), 'changed\n')
  await writeDeep(second.repo, 'fresh.txt', 'new\n')
  assert.equal(await snapshots.attach('s8', second.repo), true)
  // Лейбл прежнего репозитория не исчезает молча: иначе `preview` ответил бы
  // «нечего откатывать» вместо явной ошибки.
  assert.equal(snapshots.tree('s8', 'baseline'), tree)

  const foreign = codeIs('snapshot-foreign')
  await assert.rejects(() => snapshots.changes('s8', 'baseline'), foreign)
  await assert.rejects(() => snapshots.restore('s8', 'baseline'), foreign)
  assert.equal(await read(second.repo, 'b.txt'), 'changed\n')
  assert.equal(await exists(second.repo, 'fresh.txt'), true)

  // Возврат в первый репозиторий возвращает и его лейблы.
  assert.equal(await snapshots.attach('s8', first.repo), true)
  assert.deepEqual(await snapshots.changes('s8', 'baseline'), [])
})

test('нечитаемый файл не даёт снять снапшот и переживает откат', async (t) => {
  if (process.platform === 'win32') {
    t.skip('права доступа не запрещают чтение файла на Windows')
    return
  }
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n', 'secret.dat': 'shh\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s9', repo)
  await snapshots.snapshot('s9', 'baseline')

  await chmod(join(repo, 'secret.dat'), 0o000)
  t.after(() => chmod(join(repo, 'secret.dat'), 0o644).catch(() => {}))
  await writeFile(join(repo, 'a.txt'), 'changed\n')

  // Дерево без нечитаемого файла сделало бы следующий откат его удалением.
  const failed = codeIs('git-failed')
  await assert.rejects(() => snapshots.snapshot('s9', 'turn:1:after'), failed)
  assert.equal(snapshots.tree('s9', 'turn:1:after'), null)
  // Сравнение и откат невозможны по той же причине: текущее состояние не
  // захватывается.
  await assert.rejects(() => snapshots.changes('s9', 'baseline'), failed)
  await assert.rejects(() => snapshots.restore('s9', 'baseline'), failed)
  assert.equal(await exists(repo, 'secret.dat'), true)
  assert.equal(await read(repo, 'a.txt'), 'changed\n')
  // Файл на месте и с прежним содержимым: откат не принял его за лишний.
  await chmod(join(repo, 'secret.dat'), 0o644)
  assert.equal(await read(repo, 'secret.dat'), 'shh\n')
})

test('конфликт на месте файла отменяет откат целиком', async (t) => {
  // Откат пишет файлы по одному, и оборваться на середине он не должен:
  // файл снапшота заменён каталогом, внутри которого лежит не попавшая в
  // снапшот чужая работа. Удалять её молча нельзя, поэтому отказ приходит до
  // первой записи — вместе с ним клиент не скрывает хвост ленты.
  const { repo, store } = await makeFixture(t, { '.gitignore': '*.log\n', 'a.txt': 'one\n', 'x.txt': 'file\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s-block', repo)
  await snapshots.snapshot('s-block', 'baseline')

  await writeFile(join(repo, 'a.txt'), 'changed\n')
  await rm(join(repo, 'x.txt'))
  await writeDeep(repo, 'x.txt/inner.log', 'mine\n')

  // Отказ обязан прийти именно от проверки конфликтов, а не от сбоя git
  // где-то позже: иначе тест зеленел бы и при половине записанных файлов.
  await assert.rejects(
    () => snapshots.restore('s-block', 'baseline'),
    (error) => codeIs('git-failed')(error) && /каталоги/.test(error.message),
  )
  // Ни одна запись не выполнена: `a.txt` остался правленым, чужой лог на месте.
  assert.equal(await read(repo, 'a.txt'), 'changed\n')
  assert.equal(await read(repo, 'x.txt/inner.log'), 'mine\n')
})

test('потерянные объекты дают snapshot-corrupt до изменений в рабочей копии', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n', 'deep/b.txt': 'two\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s10', repo)
  assert.match(await snapshots.snapshot('s10', 'baseline'), /^[0-9a-f]{40,64}$/)

  // Дерево снапшота было деревом HEAD: переписанный коммит делает его
  // недостижимым, и `gc` удаляет его вместе с блобами.
  await writeFile(join(repo, 'a.txt'), 'rewritten\n')
  git(repo, 'add', '--all')
  git(repo, 'commit', '-q', '--amend', '-m', 'rewritten')
  git(repo, 'reflog', 'expire', '--expire=now', '--all')
  git(repo, 'gc', '--prune=now', '-q')

  await writeFile(join(repo, 'a.txt'), 'mutated\n')
  const corrupt = codeIs('snapshot-corrupt')
  await assert.rejects(() => snapshots.changes('s10', 'baseline'), corrupt)
  await assert.rejects(() => snapshots.restore('s10', 'baseline'), corrupt)
  // Откат не должен был тронуть рабочую копию.
  assert.equal(await read(repo, 'a.txt'), 'mutated\n')
  assert.equal(await read(repo, 'deep/b.txt'), 'two\n')
})

test('удалённый .git: attach false и мягкая деградация', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  assert.equal(await snapshots.attach('s11', repo), true)
  await snapshots.snapshot('s11', 'baseline')

  await rm(join(repo, '.git'), { recursive: true, force: true })
  // Кэш привязки не должен прятать исчезнувший репозиторий.
  assert.equal(await snapshots.attach('s11', repo), false)
  assert.equal(await snapshots.snapshot('s11', 'turn:1:after'), null)
  assert.deepEqual(await snapshots.changes('s11', 'baseline'), [])
  assert.deepEqual(await snapshots.restore('s11', 'baseline'), [])
})

test('SnapshotError несёт код из контракта', () => {
  const error = new SnapshotError('timeout', 'слишком долго')
  assert.equal(error.code, 'timeout')
  assert.equal(error.name, 'SnapshotError')
  assert.ok(error instanceof Error)
  assert.throws(() => createSnapshots({}), SnapshotError)
})

test('метка хранит ход, до которого дожил лог при съёмке', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s12', repo)
  await snapshots.snapshot('s12', 'baseline', { turn: 0 })
  await snapshots.snapshot('s12', 'turn:1:after', { turn: 1 })

  assert.equal(snapshots.mark('s12', 'baseline').turn, 0)
  assert.equal(snapshots.mark('s12', 'turn:1:after').turn, 1)

  // Лейбл без метки: момент съёмки неизвестен, и доверять ему нельзя.
  await snapshots.snapshot('s12', 'safety:1')
  assert.equal(snapshots.mark('s12', 'safety:1').turn, null)

  // Повторная съёмка `turn:<n>:after` без явной метки не оставляет метку от
  // прежнего дерева, но сам лейбл называет свой ход.
  await snapshots.snapshot('s12', 'turn:1:after')
  assert.equal(snapshots.mark('s12', 'turn:1:after').turn, 1)

  const state = JSON.parse(await read(store, 'index.json'))
  // Схема `snapshots` осталась «лейбл → дерево»: метки лежат рядом.
  assert.match(state.sessions.s12.snapshots.baseline, /^[0-9a-f]{40,64}$/)
  assert.equal(state.sessions.s12.marks.baseline.turn, 0)
  assert.equal(state.sessions.s12.marks['turn:1:after'], undefined)
})

test('метка переживает пересоздание хранилища', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  const first = createSnapshots({ directory: store })
  await first.attach('s13', repo)
  const baseline = await first.snapshot('s13', 'baseline', { turn: 3 })
  await first.close()

  const second = createSnapshots({ directory: store })
  t.after(() => second.close())
  await second.attach('s13', repo)

  assert.equal(second.tree('s13', 'baseline'), baseline)
  assert.equal(second.mark('s13', 'baseline').turn, 3)
  assert.equal(second.local('s13', 'baseline'), baseline)
})

test('старая запись без меток: ход из имени лейбла, иначе неизвестно', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  // Вид index.json, созданного версией до появления меток: `marks` нет вовсе.
  const legacy = {
    version: 1,
    sessions: {
      s14: {
        cwd: repo,
        root: repo,
        gitDir: join(repo, '.git'),
        snapshots: {},
        archive: [],
      },
    },
  }
  await writeFile(join(store, 'index.json'), JSON.stringify(legacy))

  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())
  await snapshots.attach('s14', repo)
  await snapshots.snapshot('s14', 'turn:2:after')
  const tree = await snapshots.snapshot('s14', 'baseline')

  assert.equal(snapshots.tree('s14', 'baseline'), tree)
  // Имя лейбла `turn:<n>:after` само называет ход — такая запись остаётся
  // рабочей и после обновления плагина.
  assert.equal(snapshots.mark('s14', 'turn:2:after').turn, 2)
  // А у `baseline` из версии без меток момент съёмки неизвестен: полагаться
  // на него нельзя, иначе откат мог бы стереть правки, сделанные после него.
  assert.equal(snapshots.mark('s14', 'baseline').turn, null)
})

test('метка едет вместе с лейблом в архив и обратно', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'one\n' })
  const other = await makeFixture(t, { 'b.txt': 'two\n' })
  const snapshots = createSnapshots({ directory: store })
  t.after(() => snapshots.close())

  await snapshots.attach('s15', repo)
  await snapshots.snapshot('s15', 'baseline', { turn: 2 })
  // Переезд в другой репозиторий отправляет лейблы в архив.
  await snapshots.attach('s15', other.repo)
  assert.equal(snapshots.local('s15', 'baseline'), null)
  // Архивный лейбл виден `tree()`, и метка находится в записи привязки.
  assert.match(snapshots.tree('s15', 'baseline'), /^[0-9a-f]{40,64}$/)
  assert.equal(snapshots.mark('s15', 'baseline').turn, 2)

  // Возврат в прежний репозиторий забирает лейбл и его метку назад.
  await snapshots.attach('s15', repo)
  assert.match(snapshots.local('s15', 'baseline'), /^[0-9a-f]{40,64}$/)
  assert.equal(snapshots.mark('s15', 'baseline').turn, 2)
})

test('staleMark отказывает только на позднем или неизвестном моменте съёмки', () => {
  // Снят ровно перед ходом 3 — это и есть состояние «до хода 3».
  assert.equal(staleMark({ turn: 2, at: '' }, 3), false)
  // Снят после хода 3: в нём уже есть работа, которую собираются отменить.
  assert.equal(staleMark({ turn: 3, at: '' }, 3), true)
  assert.equal(staleMark({ turn: 5, at: '' }, 3), true)
  // Момент съёмки неизвестен (запись прежней версии) — тоже отказ.
  assert.equal(staleMark({ turn: null, at: '' }, 3), true)
  // Хранилище без записи: судить не по чему, отказ не наш.
  assert.equal(staleMark(null, 3), false)

  // Первый ход сверяется с `baseline`, снятым до первого хода (turn = 0).
  assert.equal(staleMark({ turn: 0, at: '' }, 1), false)
  // А baseline, снятый уже после трёх ходов, для хода 1 непригоден.
  assert.equal(staleMark({ turn: 3, at: '' }, 1), true)
})

test('baselineOnBoundary принимает только снимок ровно на границе хода', () => {
  // Ветка с двумя унаследованными ходами: её baseline снят на границе «до хода 3».
  assert.equal(baselineOnBoundary({ turn: 2, at: '' }, 3), true)
  // Тот же baseline не годится ни для хода 2 (он просит границу после хода 1),
  // ни для хода 4 (границу после хода 3): откат ушёл бы не туда.
  assert.equal(baselineOnBoundary({ turn: 2, at: '' }, 2), false)
  assert.equal(baselineOnBoundary({ turn: 2, at: '' }, 4), false)
  // Без метки или без записи граница неизвестна — подмены нет.
  assert.equal(baselineOnBoundary({ turn: null, at: '' }, 3), false)
  assert.equal(baselineOnBoundary(null, 3), false)
})

test('ready дожидается чтения index.json, иначе лейблов не видно', async (t) => {
  const { repo, store } = await makeFixture(t, { 'a.txt': 'a\n' })
  const first = createSnapshots({ directory: store })
  assert.equal(await first.attach('s16', repo), true)
  await first.snapshot('s16', 'baseline', { turn: 4 })
  await first.close()

  const second = createSnapshots({ directory: store })
  // До `ready()` состояние читается в фоне: синхронные чтения пусты.
  assert.equal(second.tree('s16', 'baseline'), null)
  assert.equal(second.mark('s16', 'baseline'), null)
  await second.ready()
  assert.notEqual(second.tree('s16', 'baseline'), null)
  assert.equal(second.mark('s16', 'baseline').turn, 4)
  await second.close()
})

test('resolveBeforeLabel находит лейбл хода и отказывает позднему снимку', () => {
  const trees = { 'turn:3:after': 'aaa', 'turn:1:after': 'bbb', baseline: 'ccc' }
  const marks = {
    'turn:3:after': { turn: 3, at: '' },
    // Снят уже после хода 2 — это не «до хода 2».
    'turn:1:after': { turn: 2, at: '' },
    baseline: { turn: 0, at: '' },
  }
  const reader = { tree: (_s, l) => trees[l] ?? null, mark: (_s, l) => marks[l] ?? null }

  assert.deepEqual(resolveBeforeLabel(reader, 's1', 4), { label: 'turn:3:after', tree: 'aaa', stale: false })
  assert.deepEqual(resolveBeforeLabel(reader, 's1', 2), { label: 'turn:1:after', tree: 'bbb', stale: true })
  // Для хода 1 нужен baseline; он снят на границе 0 и годится.
  assert.deepEqual(resolveBeforeLabel(reader, 's1', 1), { label: 'baseline', tree: 'ccc', stale: false })
})

test('resolveBeforeLabel подставляет baseline сессии вместо отсутствующего лейбла', () => {
  // У сессии, чей лог плагин увидел уже с готовыми ходами, лейблов этих ходов
  // нет: есть только её собственный baseline на границе «после хода 2».
  const observed = {
    tree: (_s, l) => (l === 'baseline' ? 'own-tree' : null),
    mark: (_s, l) => (l === 'baseline' ? { turn: 2, at: '' } : null),
  }
  assert.deepEqual(resolveBeforeLabel(observed, 'c', 3), { label: 'baseline', tree: 'own-tree', stale: false })
  // Ход 4 просит границу «после хода 3» — этот baseline не подходит.
  assert.equal(resolveBeforeLabel(observed, 'c', 4).tree, null)
  // Ход 2 просит границу «после хода 1» — тоже нет.
  assert.equal(resolveBeforeLabel(observed, 'c', 2).tree, null)
  // Первый ход: лейбл — сам baseline, без подстановки.
  assert.equal(resolveBeforeLabel(observed, 'c', 1).tree, 'own-tree')
})

test('labelBefore называет снимок до хода, для первого — baseline', () => {
  assert.equal(labelBefore(1), 'baseline')
  assert.equal(labelBefore(5), 'turn:4:after')
})
