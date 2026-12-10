/**
 * Снапшоты рабочей копии на git-деревьях.
 *
 * Снапшот — это id дерева (`git write-tree`), записанный в общий объектный
 * каталог плагина; рабочая копия пользователя при этом не трогается. Отдельный
 * `index.json` хранит карту «сессия → лейбл → дерево», поэтому состояние
 * переживает перезапуск хоста.
 *
 * Контракт зафиксирован в `docs/INTERNALS.md`: снаружи видны
 * `createSnapshots`, `SnapshotError`, `labelBefore`, `staleMark`,
 * `baselineOnBoundary` и `resolveBeforeLabel`, методы
 * хранилища — attach/detach/snapshot/tree/local/mark/changes/restore/ready/
 * flush/close.
 *
 * @module @local/dsh-plugin-rewind/snapshots
 */

import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Версия формата `index.json`; чужая версия читается как пустое состояние. */
const STATE_VERSION = 1

/**
 * Окружение для любого git-вызова.
 *
 * `GIT_CONFIG_COUNT=0` отсекает конфиг из переменных окружения (иначе чужие
 * `GIT_CONFIG_KEY_*` меняют поведение), `GIT_TERMINAL_PROMPT=0` не даёт git
 * ждать пароль, `GIT_OPTIONAL_LOCKS=0` запрещает необязательные блокировки,
 * `LC_ALL=C` держит сообщения об ошибках на английском — их разбирает
 * `NOT_A_REPOSITORY`.
 */
const BASE_ENV = Object.freeze({
  GIT_CONFIG_COUNT: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  LC_ALL: 'C',
})

/** Предел вывода одной git-команды: больше не бывает даже у больших деревьев. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024

/** Сколько символов stderr оставлять в тексте ошибки. */
const STDERR_TAIL = 800

/** Оценка «путь + NUL» для расчёта буфера `ls-files`. */
const BYTES_PER_PATH = 512

/** Предел длины argv одного вызова; длиннее — восстанавливаем дерево целиком. */
const MAX_ARG_BYTES = 64 * 1024

const DEFAULT_LIMITS = Object.freeze({
  timeoutMs: 30_000,
  maxFiles: 50_000,
})

/** Сколько прежних привязок к репозиториям хранить в записи сессии. */
const ARCHIVE_LIMIT = 8

/** Режим gitlink (подмодуль): такие записи не файлы и в снапшот не входят. */
const GITLINK_MODE = '160000'

/** sha1 или sha256 — формат id объекта. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

/** Сообщения git, которыми он говорит «здесь нет рабочего дерева». */
const NOT_A_REPOSITORY = /not a git repository|must be run in a work tree|not a working tree/i

/** Строка `--raw` диффа: `:100644 100644 <old> <new> M`. */
const RAW_ENTRY = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])(?:\d+)?$/

/**
 * Сбой git или хранилища, который маршрут `api/rewind` показывает клиенту.
 */
export class SnapshotError extends Error {
  /**
   * @param {string} code - `git-missing`, `git-failed`, `not-a-repository`,
   *   `timeout`, `too-many-files`, `snapshot-corrupt` или `snapshot-foreign`.
   * @param {string} message - русский текст для лога и ответа клиенту.
   */
  constructor(code, message) {
    super(message)
    this.name = 'SnapshotError'
    this.code = code
  }
}

/**
 * Годится ли лейбл как состояние «до указанного хода».
 *
 * Отказ бывает в двух случаях, и оба — про разрушительный откат, а не про
 * отсутствие снапшота: лейбл снят не раньше того хода, который он должен
 * предварять (значит, уже содержит его работу), либо момент съёмки неизвестен.
 * Выполнить такой откат — значит удалить ровно те правки, которые заменяются,
 * поэтому оба случая запрещены.
 *
 * «Неизвестно» — не гипотетический случай: до появления меток хранилище их не
 * вело, и самый первый `baseline` этого плагина — как раз такая запись, снятая
 * после ходов, которые она теперь якобы предваряет. Лейбл `turn:<n>:after`
 * такой метки не требует: `mark()` выводит его ход из имени.
 * @param {{ turn: number | null, at: string } | null} mark - метка лейбла или
 *   null, когда состояния в памяти ещё нет.
 * @param {number} logTurn - номер редактируемого хода.
 * @returns true, если откат надо отклонить как устаревший.
 */
export function staleMark(mark, logTurn) {
  if (mark === null) return false
  if (mark.turn === null) return true
  return mark.turn >= logTurn
}

/**
 * Годится ли `baseline` вместо недостающего лейбла «после хода K».
 *
 * Так выглядит сессия, чей лог появился раньше, чем плагин начал снимать ходы:
 * плагин снял `baseline` при первом обращении, а лог к этому моменту уже
 * содержал K законченных ходов. Метка `baseline` хранит этот водяной знак, и
 * для K = `logTurn - 1` такой снимок и есть состояние «после хода K».
 *
 * Условие — точное равенство, а не «не позже»: только снапшот, снятый ровно на
 * этой границе, заменяет недостающий лейбл. Снимок раньше границы вернул бы
 * рабочую копию дальше в прошлое и удалил бы работу уже выполненных ходов.
 * @param {{ turn: number | null, at: string } | null} mark - метка `baseline`.
 * @param {number} logTurn - номер редактируемого хода.
 * @returns true, если `baseline` стоит ровно на границе этого хода.
 */
export function baselineOnBoundary(mark, logTurn) {
  if (mark === null || mark.turn === null) return false
  return mark.turn === logTurn - 1
}

/**
 * Лейбл снапшота, который держит рабочую копию перед одним ходом.
 * @param {number} logTurn - номер хода из лога, начиная с 1.
 * @returns {string} лейбл, понятный хранилищу.
 */
export function labelBefore(logTurn) {
  return logTurn <= 1 ? 'baseline' : `turn:${logTurn - 1}:after`
}

/**
 * Найти снапшот «до хода» и решить, можно ли ему верить.
 *
 * Сначала — свой лейбл хода. Его может не быть: сессия пережила сессию
 * плагина с логом, в котором уже были ходы, и тогда первые лейблы не снимались.
 * `baseline` такой сессии записан с водяным знаком «сколько ходов уже было», и
 * для номера, следующего за этим знаком, он и есть состояние «после хода
 * `logTurn - 1`».
 *
 * Подмена требует точного совпадения границы (`baselineOnBoundary`): снимок с
 * более ранней границы вернул бы рабочую копию дальше в прошлое и удалил бы
 * работу ходов, которые не заменяются.
 * @param {{ tree: (sessionId: string, label: string) => string | null, mark: (sessionId: string, label: string) => { turn: number | null, at: string } | null }} reader
 *   хранилище или его подобие.
 * @param {string} sessionId - сессия.
 * @param {number} logTurn - редактируемый ход.
 * @returns {{ label: string, tree: string | null, stale: boolean }} лейбл, id
 *   дерева (null — снапшота нет) и признак «снят уже после хода».
 */
export function resolveBeforeLabel(reader, sessionId, logTurn) {
  const label = labelBefore(logTurn)
  const ownTree = reader.tree(sessionId, label)
  if (ownTree !== null) {
    return { label, tree: ownTree, stale: staleMark(reader.mark(sessionId, label), logTurn) }
  }
  if (logTurn > 1) {
    const baselineTree = reader.tree(sessionId, 'baseline')
    if (baselineTree !== null && baselineOnBoundary(reader.mark(sessionId, 'baseline'), logTurn)) {
      return { label: 'baseline', tree: baselineTree, stale: false }
    }
  }
  return { label, tree: null, stale: false }
}

/**
 * Создать хранилище снапшотов для каталога `directory`.
 *
 * @param {object} options - параметры хранилища.
 * @param {string} options.directory - абсолютный путь durable-каталога.
 * @param {{ timeoutMs?: number, maxFiles?: number }} [options.limits]
 *   Пределы: таймаут одной git-команды и число файлов в снапшоте.
 * @returns {object} объект с методами из `docs/INTERNALS.md`.
 */
export function createSnapshots(options) {
  const directory = options?.directory
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new SnapshotError('git-failed', 'createSnapshots: нужен каталог для хранения снапшотов')
  }

  const root = resolve(directory)
  const storeObjects = join(root, 'objects')
  const storeState = join(root, 'index.json')
  const storeScratch = join(root, 'scratch')
  const limits = {
    timeoutMs: positiveOr(options?.limits?.timeoutMs, DEFAULT_LIMITS.timeoutMs),
    maxFiles: positiveOr(options?.limits?.maxFiles, DEFAULT_LIMITS.maxFiles),
  }

  /** Живые привязки сессий: sessionId → сведения о репозитории. */
  const repos = new Map()
  /** Очереди работ по корню репозитория: один репозиторий — одна работа. */
  const queues = new Map()
  /** Разобранный `index.json`; null, пока чтение не завершилось. */
  let state = null
  let loading = null
  let persistTail = Promise.resolve()

  // `tree()` по контракту синхронный, поэтому состояние читаем сразу при
  // создании хранилища: к первому запросу маршрута оно уже в памяти. Ожидание
  // внутри `tree()` невозможно, и это единственная причина читать файл заранее.
  void ensureLoaded()

  /** Прочитать состояние один раз за жизнь хранилища. */
  function ensureLoaded() {
    if (loading === null) loading = readState().then((value) => { state = value })
    return loading
  }

  /**
   * Прочитать `index.json`, терпимо к отсутствию и порче файла.
   *
   * Битый файл — не повод отказывать в работе: первый снапшот перезапишет его
   * атомарно. Молча начинать с пустого состояния безопасно, потому что все
   * потери сводятся к «нет снапшота», а это `preview` и так показывает.
   */
  async function readState() {
    try {
      const parsed = JSON.parse(await readFile(storeState, 'utf8'))
      if (isRecord(parsed) && parsed.version === STATE_VERSION && isRecord(parsed.sessions)) {
        return { version: STATE_VERSION, sessions: parsed.sessions }
      }
    } catch {
      // ENOENT или SyntaxError — одинаково означают «состояния нет».
    }
    return { version: STATE_VERSION, sessions: {} }
  }

  /**
   * Записать состояние атомарно (tmp + rename) и последовательно.
   *
   * JSON снимается синхронно в момент вызова, поэтому каждая запись несёт
   * ровно то состояние, которое было в памяти, и порядок записей совпадает
   * с порядком изменений.
   */
  function persist() {
    if (state === null) return Promise.reject(new SnapshotError('git-failed', 'состояние снапшотов не загружено'))
    const text = `${JSON.stringify(state, null, 2)}\n`
    const write = async () => {
      await mkdir(root, { recursive: true })
      const tmp = `${storeState}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(tmp, text, 'utf8')
        await rename(tmp, storeState)
      } catch (error) {
        await rm(tmp, { force: true }).catch(() => {})
        throw new SnapshotError('git-failed', `не удалось записать ${storeState}: ${String(error?.message ?? error)}`)
      }
    }
    const next = persistTail.then(write, write)
    persistTail = next.then(() => {}, () => {})
    return next
  }

  /**
   * Выполнить работу в очереди одного репозитория.
   *
   * git-команды над одним индексом нельзя вести параллельно, а две сессии в
   * одном репозитории делят объектный каталог — поэтому очередь по корню, а не
   * по сессии.
   */
  function serialize(key, work) {
    const previous = queues.get(key) ?? Promise.resolve()
    const run = previous.then(work, work)
    const tail = run.then(() => {}, () => {})
    queues.set(key, tail)
    void tail.then(() => {
      if (queues.get(key) === tail) queues.delete(key)
    })
    return run
  }

  /** Найти корень репозитория, содержащего `cwd`. */
  async function discover(cwd) {
    // Отсутствующий или не-каталог путь даёт от execFile тот же ENOENT, что и
    // отсутствующий git, поэтому проверяем его сами — иначе «каталога нет»
    // выглядело бы как «git не установлен».
    const stats = await stat(cwd).catch(() => null)
    if (stats === null || !stats.isDirectory()) {
      throw new SnapshotError('not-a-repository', `каталог ${cwd} не существует или не является каталогом`)
    }
    const result = await runGit(
      ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-path', 'objects', '--git-path', 'index'],
      { cwd, timeoutMs: limits.timeoutMs },
    )
    const lines = result.stdout.toString('utf8').split('\n').filter((line) => line !== '')
    if (lines.length < 4) {
      throw new SnapshotError('git-failed', `git rev-parse вернул неожиданный ответ: ${lines.join(' | ')}`)
    }
    // --git-path отдаёт путь относительно cwd, два первых — уже абсолютные.
    const [top, gitDir, objectsDir, indexFile] = lines.map((line) => resolve(cwd, line))
    return { cwd, root: top, gitDir, objectsDir, indexFile }
  }

  /**
   * Репозиторий ещё на месте.
   *
   * `gitDir` исчезает, если каталог `.git` удалили или рабочий каталог убрали
   * между вызовами. Кэш привязки этого не замечает, поэтому дешёвая проверка
   * существования нужна перед каждым использованием.
   */
  async function repoAlive(info) {
    const stats = await stat(info.gitDir).catch(() => null)
    return stats !== null
  }

  /** Сведения о репозитории сессии; null, если привязки нет. */
  async function resolveRepo(sessionId) {
    const known = repos.get(sessionId)
    if (known !== undefined) {
      if (await repoAlive(known)) return known
      repos.delete(sessionId)
    }
    await ensureLoaded()
    const cwd = state.sessions[sessionId]?.cwd
    if (typeof cwd !== 'string' || cwd.length === 0) return null
    let info
    try {
      info = await discover(cwd)
    } catch (error) {
      if (error instanceof SnapshotError && error.code === 'not-a-repository') return null
      throw error
    }
    repos.set(sessionId, info)
    return info
  }

  /**
   * Снять снапшот текущего рабочего дерева и положить объекты в хранилище.
   *
   * @param {{ root: string, objectsDir: string, indexFile: string }} info - репозиторий.
   * @returns {Promise<{ tree: string, files: number }>} id дерева и число файлов.
   */
  async function capture(info) {
    await mkdir(storeObjects, { recursive: true })
    const scratch = await createScratch()
    try {
      const indexFile = join(scratch, 'index')
      // Свой индекс обязателен: писать в настоящий .git/index нельзя, иначе
      // снапшот подменит пользователю staged-состояние.
      await copyUserIndex(info.indexFile, indexFile)
      const env = baseEnv({
        GIT_OBJECT_DIRECTORY: storeObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: info.objectsDir,
        GIT_INDEX_FILE: indexFile,
      })
      // Нечитаемый файл (права, битая ссылка, занятый каталог) — не мелкая
      // помеха: дерево без такого файла сделало бы последующий откат удалением
      // этого файла. Поэтому exit 1 здесь фатален, а `--ignore-errors` нужен
      // только чтобы git перечислил в stderr все такие файлы за один проход.
      // add --all обновляет рабочие файлы, не удаляя подмодули.
      await runGit(['add', '--all', '--ignore-errors'], {
        cwd: info.root,
        env,
        timeoutMs: limits.timeoutMs,
      })
      const listed = await runGit(['ls-files', '-z', '--cached'], {
        cwd: info.root,
        env,
        timeoutMs: limits.timeoutMs,
        maxBuffer: limits.maxFiles * BYTES_PER_PATH + 4096,
        overflowCode: 'too-many-files',
      })
      const files = countNulEntries(listed.stdout)
      if (files > limits.maxFiles) {
        throw new SnapshotError('too-many-files', `в рабочей копии больше ${limits.maxFiles} файлов`)
      }
      const written = await runGit(['write-tree'], { cwd: info.root, env, timeoutMs: limits.timeoutMs })
      const treeId = written.stdout.toString('utf8').trim()
      if (!OBJECT_ID.test(treeId)) {
        throw new SnapshotError('git-failed', `git write-tree вернул неожиданное значение: ${treeId.slice(0, 80)}`)
      }
      return { tree: treeId, files }
    } finally {
      await dropScratch(scratch)
    }
  }

  /** Разница двух деревьев в терминах «что появилось/изменилось/исчезло». */
  async function diffTrees(info, before, after) {
    const env = baseEnv({
      GIT_OBJECT_DIRECTORY: storeObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: info.objectsDir,
    })
    const result = await runGit(['diff-tree', '-r', '-z', '--raw', '--no-renames', before, after], {
      cwd: info.root,
      env,
      timeoutMs: limits.timeoutMs,
    })
    return parseRawDiff(result.stdout.toString('utf8'))
  }

  /**
   * Убедиться, что все объекты дерева на месте.
   *
   * Объекты хранилища разделяют судьбу `git gc` в самом репозитории (они лежат
   * в его объектном каталоге, а `store/objects` только дублирует недостающие).
   * После `commit --amend` и `gc --prune=now` старое дерево может исчезнуть
   * целиком, и тогда `diff-tree` падает на середине отката — уже после того,
   * как рабочая копия частично изменена. Поэтому сначала проверяем достижимость
   * объектов и только потом трогаем файлы: битый снапшот — это
   * `snapshot-corrupt`, а не `git-failed` посреди отката.
   */
  async function assertIntact(info, treeId) {
    const env = baseEnv({
      GIT_OBJECT_DIRECTORY: storeObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: info.objectsDir,
    })
    let result
    try {
      result = await runGit(['rev-list', '--objects', '--missing=print', '--no-object-names', treeId], {
        cwd: info.root,
        env,
        timeoutMs: limits.timeoutMs,
        // Строка на объект: имён нет, остаётся `?` и id. Предел считается по
        // тому же бюджету файлов, что и снапшот, — проверка не должна стоить
        // дороже самого снапшота.
        maxBuffer: limits.maxFiles * BYTES_PER_PATH + 4096,
        overflowCode: 'too-many-files',
      })
    } catch (error) {
      if (error instanceof SnapshotError && error.code === 'git-failed') {
        throw new SnapshotError('snapshot-corrupt', `снапшот ${treeId} больше не читается: ${error.message}`)
      }
      throw error
    }
    // `--missing=print` помечает отсутствующие объекты строкой `?<oid>`.
    const missing = result.stdout.toString('utf8').split('\n').find((line) => line.startsWith('?'))
    if (missing !== undefined) {
      throw new SnapshotError('snapshot-corrupt', `снапшот ${treeId} больше не читается: объект ${missing.slice(1)} утерян`)
    }
  }

  /**
   * Вернуть рабочую копию к дереву `treeId`.
   *
   * `checkout-index` умеет только создавать и перезаписывать файлы, поэтому
   * пути, появившиеся после снапшота, удаляются вручную: иначе откат оставил бы
   * их на месте. Освободившиеся каталоги убираются, чтобы на месте файла снова
   * мог появиться файл, а не пустая папка.
   *
   * Побочный эффект: пустые каталоги, в которых после отката не осталось ни
   * одного файла, исчезают — git их не хранит и восстановить не может. Каталоги
   * с файлами вне снапшота не трогаются (см. `findBlockers`).
   *
   * `partial` — откат только перечисленных путей. Тогда запасной путь «взять
   * всё дерево» запрещён: он вернул бы и те файлы, которые вызывающий сознательно
   * оставил, — а обещание частичного отката именно в том, что они не тронуты.
   * @param {{ root: string }} info - репозиторий.
   * @param {string} treeId - дерево снапшота.
   * @param {Array<{ path: string, status: string }>} changes - что откатить.
   * @param {boolean} [partial] - true, если откат ограничен списком путей.
   */
  async function applyRestore(info, treeId, changes, partial = false) {
    const scratch = await createScratch()
    try {
      const env = baseEnv({
        GIT_OBJECT_DIRECTORY: storeObjects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: info.objectsDir,
        GIT_INDEX_FILE: join(scratch, 'index'),
      })
      await runGit(['read-tree', treeId], { cwd: info.root, env, timeoutMs: limits.timeoutMs })
      const additions = new Set(changes.filter((change) => change.status === 'added').map((change) => change.path))
      const checkout = changes.filter((change) => change.status !== 'added').map((change) => change.path)
      // Проверяем конфликты «каталог на месте файла» до любых изменений: внутри
      // такого каталога могли остаться игнорируемые файлы, которые снапшот не
      // видел, и удалять их молча нельзя. Лучше отказать целиком, чем
      // восстановить половину и потерять чужой файл.
      const blocked = await findBlockers(info.root, checkout, additions)
      if (blocked.length > 0) {
        throw new SnapshotError(
          'git-failed',
          `откат невозможен: на месте файлов остались непустые каталоги с файлами вне снапшота: ${blocked.slice(0, 5).join(', ')}`,
        )
      }
      const parents = new Set()
      for (const path of [...additions].sort()) {
        const absolute = insideRepo(info.root, path)
        // checkout-index никогда не удаляет файлы, созданные после снапшота, —
        // без этого шага откат оставил бы их в рабочей копии.
        await removeWorktreeFile(absolute)
        parents.add(dirname(absolute))
      }
      await pruneEmptyDirs(info.root, parents)
      await checkoutPaths(info, env, checkout, partial)
      await syncIndex(info, [...additions, ...checkout])
    } finally {
      await dropScratch(scratch)
    }
  }

  /**
   * Привести настоящий `.git/index` в соответствие с восстановленной копией.
   *
   * `checkout-index` пишет только рабочее дерево, а индекс остаётся прежним:
   * `git status` продолжал бы показывать отменённые правки как staged, а
   * CRLF-файлы — как изменённые. Поэтому после отката индексируем ровно те
   * пути, которые откат поменял.
   *
   * Ошибка здесь не отменяет уже сделанный откат и не всплывает наверх: файлы
   * восстановлены, а расходится только `git status`.
   *
   * @param {{ root: string }} info - репозиторий.
   * @param {string[]} paths - пути, которые поменял откат.
   */
  async function syncIndex(info, paths) {
    if (paths.length === 0) return
    const env = baseEnv({ GIT_LITERAL_PATHSPECS: '1' })
    const run = (args) => runGit(args, { cwd: info.root, env, timeoutMs: limits.timeoutMs })
    const present = []
    const absent = []
    for (const path of paths) {
      // `git add` отказывает всем путям сразу, если хотя бы один не
      // существует, — поэтому удалённые откатом пути отделяем заранее.
      const stats = await lstat(insideRepo(info.root, path)).catch(() => null)
      if (stats === null) absent.push(path)
      else present.push(path)
    }
    const staged = planCheckout(present)
    const dropped = planCheckout(absent)
    // null — путь длиннее argv-лимита, такого файла в рабочей копии быть не
    // может (PATH_MAX куда меньше), значит и синхронизировать нечего.
    if (staged === null || dropped === null) return
    try {
      for (const chunk of staged) await run(['add', '-A', '--ignore-errors', '--', ...chunk])
      for (const chunk of dropped) await run(['rm', '--cached', '-q', '-f', '--ignore-unmatch', '--', ...chunk])
    } catch {
      // См. выше: рабочие файлы важнее индекса.
    }
  }

  /**
   * Восстановить перечисленные пути из индекса, уже загруженного `read-tree`.
   *
   * `partial` запрещает запасной `checkout-index -a`: он вернул бы всё дерево,
   * включая файлы, которые вызывающий решил не трогать. Длинный путь тогда
   * лучше не откатить вовсе, чем откатить лишнее, — поэтому отказ, а не
   * расширение области.
   */
  async function checkoutPaths(info, env, paths, partial = false) {
    if (paths.length === 0) return
    const chunks = planCheckout(paths)
    if (chunks === null) {
      if (partial) {
        throw new SnapshotError('git-failed', 'путь в откате длиннее argv-лимита, а частичный откат не расширяется на всё дерево')
      }
      // Один путь длиннее argv-лимита: восстанавливаем всё дерево. Это
      // безопаснее, чем упасть на E2BIG посреди отката.
      await runGit(['checkout-index', '-a', '-f'], { cwd: info.root, env, timeoutMs: limits.timeoutMs })
      return
    }
    for (const chunk of chunks) {
      await runGit(['checkout-index', '-f', '--', ...chunk], {
        cwd: info.root,
        // Без литеральных путей git трактует имена со звёздочками и скобками
        // как шаблоны и восстановит не тот файл.
        env: { ...env, GIT_LITERAL_PATHSPECS: '1' },
        timeoutMs: limits.timeoutMs,
      })
    }
  }

  async function createScratch() {
    await mkdir(storeScratch, { recursive: true })
    const dir = join(storeScratch, randomBytes(8).toString('hex'))
    await mkdir(dir)
    return dir
  }

  async function dropScratch(dir) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }

  /**
   * Забрать индекс пользователя, сохранив его mtime.
   *
   * ENOENT допустим: у пустого репозитория индекса может не быть, и тогда
   * `write-tree` вернёт пустое дерево.
   *
   * mtime копии важен. Git считает запись индекса подозрительной («racy») и
   * перечитывает файл, только если mtime индекса не новее mtime записи. У
   * копии mtime всегда «сейчас», поэтому эта защита пропадает, а вместе с ней
   * и правка того же размера в ту же секунду: stat совпадает, `git add` файл
   * не перечитывает, и снапшот молча остаётся старым. Возвращая копии mtime
   * исходного индекса, мы получаем ровно то поведение, которое git показал бы
   * в самом репозитории.
   */
  async function copyUserIndex(source, target) {
    try {
      const stats = await stat(source)
      await copyFile(source, target)
      await utimes(target, stats.atime, stats.mtime)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  /**
   * Записать в состояние, в каком репозитории сняты лейблы сессии.
   *
   * Лейбл — id дерева в общей объектной базе плагина, но принадлежит он
   * конкретному репозиторию: чужое дерево нельзя ни сравнить с текущей рабочей
   * копией, ни восстановить в неё. Поэтому при смене корня действующие лейблы
   * уходят в архив, а не остаются молча валидными.
   */
  async function bindRepo(sessionId, info) {
    const record = isRecord(state.sessions[sessionId]) ? state.sessions[sessionId] : null
    const bound = boundRoot(record)
    if (bound === info.root) {
      // Корень тот же — лейблы валидны. `root` и `gitDir` могли не сохраниться
      // в записи прежней версии или смениться при пересоздании `.git`.
      if (record.root === info.root && record.gitDir === info.gitDir) return
      record.root = info.root
      record.gitDir = info.gitDir
      await persist()
      return
    }
    const archive = Array.isArray(record?.archive) ? record.archive.slice() : []
    const marks = isRecord(record?.marks) ? record.marks : {}
    const labels = isRecord(record?.snapshots) ? Object.keys(record.snapshots).length : 0
    if (bound !== null && labels > 0) {
      archive.push({
        root: bound,
        gitDir: typeof record.gitDir === 'string' ? record.gitDir : null,
        snapshots: record.snapshots,
        // Метки ходов переезжают вместе с лейблами: иначе вернувшиеся из
        // архива лейблы потеряли бы признак «снят после этого хода».
        marks,
      })
      while (archive.length > ARCHIVE_LIMIT) archive.shift()
    }
    // Вернулись в репозиторий, где лейблы уже снимались: их деревья по-прежнему
    // здесь, поэтому забираем лейблы из архива обратно вместо того, чтобы
    // считать их чужими.
    let snapshots = {}
    let backMarks = {}
    const back = archive.findIndex((entry) => entry?.root === info.root)
    if (back !== -1) {
      if (isRecord(archive[back].snapshots)) snapshots = archive[back].snapshots
      if (isRecord(archive[back].marks)) backMarks = archive[back].marks
      archive.splice(back, 1)
    }
    state.sessions[sessionId] = {
      cwd: info.root,
      root: info.root,
      gitDir: info.gitDir,
      snapshots,
      marks: backMarks,
      archive,
    }
    await persist()
  }

  /**
   * Привязать сессию к репозиторию её рабочего каталога.
   *
   * Кэш привязки не замечает, что каталог `.git` удалили или рабочий каталог
   * убрали, поэтому повторный вызов с тем же cwd всё равно проверяет
   * существование gitDir и при промахе ищет репозиторий заново.
   */
  async function attach(sessionId, cwd) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new SnapshotError('git-failed', 'attach: нужен идентификатор сессии')
    }
    if (typeof cwd !== 'string' || cwd.length === 0) return false
    await ensureLoaded()
    const previous = repos.get(sessionId)
    if (previous !== undefined && previous.cwd === cwd && await repoAlive(previous)) return true
    let info
    try {
      info = await discover(cwd)
    } catch (error) {
      if (error instanceof SnapshotError && error.code === 'not-a-repository') {
        repos.delete(sessionId)
        return false
      }
      throw error
    }
    repos.set(sessionId, info)
    await bindRepo(sessionId, info)
    return true
  }

  /** Забыть привязку сессии; история снапшотов остаётся в `index.json`. */
  async function detach(sessionId) {
    const info = repos.get(sessionId)
    repos.delete(sessionId)
    if (info !== undefined) {
      const tail = queues.get(info.root)
      if (tail !== undefined) await tail
    }
    await persistTail
  }

  /**
   * Снять снапшот и запомнить его под лейблом.
   *
   * @param {string} sessionId - сессия.
   * @param {string} label - лейбл снапшота.
   * @param {{ turn?: number }} [meta] - наибольший номер хода, уже бывший в логе
   *   к моменту съёмки. Без него лейбл считается безусловно годным, как у
   *   записей прежней версии.
   * @returns {Promise<string | null>} id дерева или null вне репозитория.
   */
  async function snapshot(sessionId, label, meta) {
    assertLabel(label)
    const info = await resolveRepo(sessionId)
    if (info === null) return null
    return serialize(info.root, async () => {
      const captured = await capture(info)
      await ensureLoaded()
      // Запись могла появиться только через attach, но если её нет (свежая
      // привязка в памяти после перезапуска), её надо создать до записи лейблов.
      await bindRepo(sessionId, info)
      const record = state.sessions[sessionId]
      if (!isRecord(record.snapshots)) record.snapshots = {}
      record.snapshots[label] = captured.tree
      // Момент съёмки хранится отдельной картой, а не внутри значения лейбла:
      // `snapshots` остаётся «лейбл → id дерева» для записей прежней версии и
      // для архива привязок, а старые записи просто не имеют метки.
      const turn = meta?.turn
      if (Number.isSafeInteger(turn) && turn >= 0) {
        if (!isRecord(record.marks)) record.marks = {}
        record.marks[label] = { turn, at: new Date().toISOString() }
      } else if (isRecord(record.marks) && label in record.marks) {
        // Лейбл снят заново без метки: прежняя метка относится к заменённому
        // дереву и не должна ни подтверждать, ни опровергать новое.
        delete record.marks[label]
      }
      await persist()
      return captured.tree
    })
  }

  /**
   * id дерева по лейблу — синхронно, только из памяти.
   *
   * Лейблы прежних репозиториев тоже видны: иначе маршрут счёл бы такой лейбл
   * отсутствующим и ответил бы «откатывать нечего» вместо явной ошибки о чужом
   * снапшоте.
   */
  function tree(sessionId, label) {
    if (state === null) return null
    const record = state.sessions[sessionId]
    const own = record?.snapshots?.[label]
    if (typeof own === 'string' && OBJECT_ID.test(own)) return own
    return archivedTree(record, label)?.tree ?? null
  }

  /**
   * id дерева лейбла, снятого именно в текущем репозитории.
   *
   * Отличие от `tree()`: лейблы из архива прежних привязок не возвращаются.
   * Нужно там, где ответ на «снят ли снапшот уже здесь» решает, снимать ли
   * новый: повторная съёмка `baseline` после перезапуска затёрла бы самое
   * раннее состояние рабочей копии, а архивный лейбл относится к другому
   * репозиторию и о текущем ничего не говорит.
   * @param {string} sessionId - сессия.
   * @param {string} label - лейбл снапшота.
   * @returns {string | null} id дерева или null.
   */
  function local(sessionId, label) {
    if (state === null) return null
    const own = state.sessions[sessionId]?.snapshots?.[label]
    return typeof own === 'string' && OBJECT_ID.test(own) ? own : null
  }

  /**
   * Метка лейбла: до какого хода дожил лог в момент съёмки.
   *
   * Синхронно, только из памяти — как и `tree()`. Поле `turn: null` означает
   * «неизвестно»: лейбл снят версией без меток, и момент съёмки восстановить
   * не из чего. Таким лейблам нельзя верить — откат к ним мог бы удалить
   * правки, сделанные уже после снимка. Исключение — сам лейбл
   * `turn:<n>:after`: он называет свой ход, поэтому метка выводится из имени
   * и старая запись остаётся рабочей.
   * @param {string} sessionId - сессия.
   * @param {string} label - лейбл снапшота.
   * @returns {{ turn: number | null, at: string } | null} метка или null, если
   *   состояния в памяти ещё нет.
   */
  function mark(sessionId, label) {
    if (state === null) return null
    const record = state.sessions[sessionId]
    // Метка лежит рядом с деревом: у своего лейбла — в записи сессии, у
    // архивного — в записи привязки, откуда дерево и берётся.
    const own = record?.snapshots?.[label]
    const tables = [isRecord(record?.marks) ? record.marks : null]
    if (!(typeof own === 'string' && OBJECT_ID.test(own))) {
      for (const entry of Array.isArray(record?.archive) ? record.archive : []) {
        if (!isRecord(entry?.snapshots) || !(label in entry.snapshots)) continue
        tables.push(isRecord(entry.marks) ? entry.marks : null)
        break
      }
    }
    for (const table of tables) {
      const stored = table?.[label]
      if (isRecord(stored) && Number.isSafeInteger(stored.turn) && stored.turn >= 0) {
        return { turn: stored.turn, at: typeof stored.at === 'string' ? stored.at : '' }
      }
    }
    return { turn: derivedTurn(label), at: '' }
  }

  /**
   * Отказать, если лейбл снят в другом репозитории.
   *
   * Проверка идёт до любых действий с рабочей копией: чужое дерево может
   * ссылаться на пути, которых здесь нет, а `restore` по нему удалил бы файлы
   * текущего репозитория под видом «появившихся после снапшота».
   */
  function assertBound(sessionId, info) {
    const record = state?.sessions?.[sessionId]
    const bound = boundRoot(record)
    if (bound === null || bound === info.root) return
    throw new SnapshotError(
      'snapshot-foreign',
      `снапшот снят в другом репозитории (${bound}), а сессия работает в ${info.root}`,
    )
  }

  /**
   * Дерево лейбла, пригодное для сравнения и отката.
   *
   * Лейбл из архива означает, что сессия перешла в другой репозиторий: явная
   * ошибка честнее пустого списка изменений — иначе `preview` показал бы «ничего
   * не изменилось» вместо «снапшот не отсюда».
   *
   * @param {string} sessionId - сессия.
   * @param {string} label - лейбл снапшота.
   * @returns {Promise<string | null>} id дерева или null.
   * @throws {SnapshotError} `snapshot-foreign` для лейбла из другого репозитория.
   */
  async function locateLabel(sessionId, label) {
    await ensureLoaded()
    const record = state.sessions[sessionId]
    const own = record?.snapshots?.[label]
    if (typeof own === 'string' && OBJECT_ID.test(own)) return own
    const archived = archivedTree(record, label)
    if (archived === null) return null
    throw new SnapshotError(
      'snapshot-foreign',
      `снапшот ${label} снят в другом репозитории (${archived.root}), сессия работает в ${boundRoot(record)}`,
    )
  }

  /** Что изменилось в рабочей копии после снапшота. */
  async function changes(sessionId, label) {
    const target = await locateLabel(sessionId, label)
    if (target === null) return []
    const info = await resolveRepo(sessionId)
    if (info === null) return []
    return serialize(info.root, async () => {
      assertBound(sessionId, info)
      await assertIntact(info, target)
      const current = await capture(info)
      return (await diffTrees(info, target, current.tree)).sort(byPath)
    })
  }

  /**
   * Откатить рабочую копию к снапшоту; вернуть список изменённых путей.
   *
   * `only` — необязательный набор путей (относительно корня репозитория),
   * которые разрешено менять. Без него откатывается вся разница со снимком,
   * как раньше. С ним трогаются только перечисленные пути, а остальные правки
   * в рабочей копии остаются на месте: именно так откат хода, сделанного
   * агентом, не уносит незакоммиченную работу пользователя.
   *
   * @param {string} sessionId - сессия.
   * @param {string} label - лейбл снапшота.
   * @param {Iterable<string>} [only] - пути, которые разрешено откатывать.
   * @returns {Promise<Array<{ path: string, status: string }>>} откаченные пути.
   */
  async function restore(sessionId, label, only) {
    const target = await locateLabel(sessionId, label)
    if (target === null) return []
    const info = await resolveRepo(sessionId)
    if (info === null) return []
    return serialize(info.root, async () => {
      assertBound(sessionId, info)
      await assertIntact(info, target)
      const current = await capture(info)
      const diff = await diffTrees(info, target, current.tree)
      const allowed = only === undefined ? null : new Set(only)
      const files = (allowed === null ? diff : diff.filter((change) => allowed.has(change.path))).sort(byPath)
      if (files.length === 0) return []
      await applyRestore(info, target, files, allowed !== null)
      return files
    })
  }

  /**
   * Корень рабочей копии сессии — база путей, которые возвращает `changes`.
   *
   * Нужен, чтобы сопоставить пути из лога (абсолютные) с путями diff (от
   * корня) и отбросить всё, что лежит вне рабочей копии.
   * @param {string} sessionId - сессия.
   * @returns {Promise<string|null>} абсолютный корень или null вне репозитория.
   */
  async function rootOf(sessionId) {
    const info = await resolveRepo(sessionId)
    return info === null ? null : info.root
  }

  /**
   * Дождаться чтения `index.json`.
   *
   * `tree()`, `local()` и `mark()` синхронны и читают только память, поэтому
   * сразу после старта Хоста они видят пустое состояние, пока файл читается.
   * Маршрут обязан дождаться этого перед первым вопросом о лейбле: иначе
   * `preview` ответил бы `no-snapshot` на существующий снапшот — и откат
   * молча не сделался бы.
   */
  async function ready() {
    await ensureLoaded()
  }

  /** Дождаться всех начатых работ и записи состояния. */
  async function flush() {
    await ensureLoaded()
    for (;;) {
      const pending = [...queues.values()]
      if (pending.length === 0) break
      await Promise.all(pending)
    }
    await persistTail
  }

  /** Освободить ресурсы; история снапшотов остаётся на диске. */
  async function close() {
    await flush().catch(() => {})
    repos.clear()
  }

  return { attach, detach, snapshot, tree, local, mark, changes, restore, rootOf, ready, flush, close }
}

/** Окружение процесса без унаследованных GIT_* плюс база и переопределения. */
function baseEnv(overrides) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    // Чужой git-контекст (GIT_DIR, GIT_INDEX_FILE и подобные) сломал бы
    // обнаружение репозитория; наследуем только обычные переменные.
    if (key.startsWith('GIT_') || value === undefined) continue
    env[key] = value
  }
  Object.assign(env, BASE_ENV)
  return Object.assign(env, overrides)
}

/**
 * Один git-вызов с таймаутом, пределом вывода и хвостом stderr в ошибке.
 *
 * @param {string[]} args - аргументы после `git`.
 * @param {object} [options] - cwd/env/allowExitCodes/timeoutMs/maxBuffer/overflowCode.
 * @returns {Promise<{ code: number, stdout: Buffer, stderr: string }>}
 */
function runGit(args, options = {}) {
  const {
    cwd,
    env = baseEnv(),
    allowExitCodes = [0],
    timeoutMs = DEFAULT_LIMITS.timeoutMs,
    maxBuffer = MAX_OUTPUT_BYTES,
    overflowCode = 'git-failed',
  } = options
  return new Promise((settle, fail) => {
    execFile(
      'git',
      args,
      { cwd, env, timeout: timeoutMs, maxBuffer, encoding: 'buffer', killSignal: 'SIGTERM', windowsHide: true },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ''))
        const err = (Buffer.isBuffer(stderr) ? stderr : Buffer.from(String(stderr ?? ''))).toString('utf8').trim()
        if (error === null || error === undefined) {
          settle({ code: 0, stdout: out, stderr: err })
          return
        }
        if (typeof error.code === 'number' && allowExitCodes.includes(error.code)) {
          settle({ code: error.code, stdout: out, stderr: err })
          return
        }
        fail(classifyGitError(args, error, err, timeoutMs, overflowCode))
      },
    )
  })
}

/** Превратить ошибку execFile в `SnapshotError` с понятным кодом. */
function classifyGitError(args, error, stderrText, timeoutMs, overflowCode) {
  const command = args.length > 3 ? `${args.slice(0, 3).join(' ')} …` : args.join(' ')
  if (error?.code === 'ENOENT') {
    return new SnapshotError('git-missing', 'git не найден в PATH: снапшоты рабочей копии недоступны')
  }
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return new SnapshotError(overflowCode, `вывод git ${command} превысил допустимый объём`)
  }
  if (error?.killed === true || (error?.signal !== null && error?.signal !== undefined)) {
    return new SnapshotError('timeout', `git ${command} не завершился за ${timeoutMs} мс`)
  }
  const tail = stderrText.length > STDERR_TAIL ? `…${stderrText.slice(-STDERR_TAIL)}` : stderrText
  if (NOT_A_REPOSITORY.test(tail)) {
    return new SnapshotError('not-a-repository', `каталог не является git-репозиторием: ${tail}`)
  }
  return new SnapshotError('git-failed', `git ${command} завершился с кодом ${String(error?.code)}: ${tail}`)
}

/**
 * Разобрать `diff-tree -r -z --raw --no-renames`.
 *
 * Запись — заголовок и путь двумя NUL-полями. Статус описан со стороны
 * снапшота: `A` — файл появился после снапшота, `D` — исчез.
 */
function parseRawDiff(text) {
  const fields = text.split('\0')
  const changes = []
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const header = fields[index]
    const path = fields[index + 1]
    if (header === '' || path === '') continue
    const match = RAW_ENTRY.exec(header)
    if (match === null) {
      throw new SnapshotError('git-failed', `не удалось разобрать строку git diff-tree: ${header.slice(0, 120)}`)
    }
    const [, oldMode, newMode, status] = match
    // Подмодуль — не файл рабочей копии: содержимое у него своё, и трогать
    // его при откате нельзя.
    if (oldMode === GITLINK_MODE || newMode === GITLINK_MODE) continue
    changes.push({ path, status: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified' })
  }
  return changes
}

/** Сколько NUL-терминированных записей в выводе `-z`. */
function countNulEntries(buffer) {
  let count = 0
  for (const byte of buffer) {
    if (byte === 0) count += 1
  }
  return count
}

/** Разбить пути на пачки, влезающие в argv; null — если один путь слишком длинный. */
function planCheckout(paths) {
  const chunks = []
  let current = []
  let size = 0
  for (const path of paths) {
    const cost = Buffer.byteLength(path) + 1
    if (cost > MAX_ARG_BYTES) return null
    if (size + cost > MAX_ARG_BYTES) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(path)
    size += cost
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Абсолютный путь внутри репозитория; выход за корень — ошибка git-ответа. */
function insideRepo(root, path) {
  const absolute = resolve(root, path)
  const rel = relative(root, absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new SnapshotError('git-failed', `путь ${path} выходит за пределы репозитория`)
  }
  return absolute
}

/** Удалить файл из рабочей копии; каталог не трогаем — его дети придут отдельно. */
async function removeWorktreeFile(absolute) {
  const stats = await lstat(absolute).catch(() => null)
  if (stats === null || stats.isDirectory()) return
  await rm(absolute, { force: true })
}

const BLOCKER_SAMPLE = 20

/**
 * Найти восстанавливаемые пути, на месте которых сейчас каталог с файлами, не
 * входящими в снапшот (игнорируемые, содержимое вложенного репозитория).
 *
 * @param {string} root - корень репозитория.
 * @param {string[]} checkout - пути, которые будут восстановлены.
 * @param {Set<string>} additions - пути, которые откат удалит.
 * @returns {Promise<string[]>} описания конфликтов для текста ошибки.
 */
async function findBlockers(root, checkout, additions) {
  const blocked = []
  for (const path of checkout) {
    const absolute = insideRepo(root, path)
    const stats = await lstat(absolute).catch(() => null)
    if (stats === null || !stats.isDirectory()) continue
    const leftovers = []
    await collectForeignFiles(root, absolute, additions, leftovers)
    if (leftovers.length === 0) continue
    blocked.push(`${path} ← ${leftovers.slice(0, 3).join(', ')}`)
  }
  return blocked
}

/** Собрать пути файлов внутри `dir`, которые не будут удалены откатом. */
async function collectForeignFiles(root, dir, additions, out) {
  if (out.length >= BLOCKER_SAMPLE) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    // Нечитаемый каталог всё равно нельзя удалить — считаем его занятым.
    out.push(`${relative(root, dir)} (нечитаем)`)
    return
  }
  for (const entry of entries) {
    if (out.length >= BLOCKER_SAMPLE) return
    const absolute = join(dir, entry.name)
    const path = relative(root, absolute)
    if (entry.isDirectory()) {
      await collectForeignFiles(root, absolute, additions, out)
      continue
    }
    if (!additions.has(path)) out.push(path)
  }
}

/** Убрать опустевшие каталоги вверх до корня репозитория. */
async function pruneEmptyDirs(root, starts) {
  const queue = [...starts]
  const seen = new Set()
  while (queue.length > 0) {
    const dir = queue.shift()
    if (seen.has(dir)) continue
    seen.add(dir)
    const rel = relative(root, dir)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    try {
      await rmdir(dir)
    } catch (error) {
      // Не пуст — выше подниматься нельзя; уже удалён (ENOENT) — можно.
      if (error?.code !== 'ENOENT') continue
    }
    queue.push(dirname(dir))
  }
}

function assertLabel(label) {
  if (typeof label !== 'string' || label.length === 0) {
    throw new SnapshotError('git-failed', 'лейбл снапшота должен быть непустой строкой')
  }
}

function byPath(left, right) {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Ход, зашитый в сам лейбл, или null.
 *
 * `turn:<n>:after` называет ход, после которого снят, поэтому даже запись без
 * явной метки говорит о своём моменте достаточно, чтобы её можно было
 * сравнивать с номером редактируемого хода.
 * @param {string} label - лейбл снапшота.
 * @returns число из лейбла или null для прочих имён.
 */
function derivedTurn(label) {
  const match = /^turn:(\d+):after$/.exec(label)
  if (match === null) return null
  const turn = Number(match[1])
  return Number.isSafeInteger(turn) ? turn : null
}

/**
 * Корень репозитория, к которому привязаны лейблы сессии.
 *
 * Записи прежней версии хранили только `cwd`, равный корню репозитория, — их
 * читаем так же, чтобы после обновления плагина старые снапшоты остались
 * рабочими, а не выглядели чужими.
 */
function boundRoot(record) {
  if (!isRecord(record)) return null
  if (typeof record.root === 'string' && record.root.length > 0) return record.root
  if (typeof record.cwd === 'string' && record.cwd.length > 0) return record.cwd
  return null
}

/**
 * Найти лейбл в архиве прежних привязок сессии.
 *
 * @param {object} record - запись сессии из `index.json`.
 * @param {string} label - искомый лейбл.
 * @returns {{ root: string, tree: string } | null} корень и дерево.
 */
function archivedTree(record, label) {
  if (!Array.isArray(record?.archive)) return null
  for (const entry of record.archive) {
    const tree = entry?.snapshots?.[label]
    if (typeof tree === 'string' && OBJECT_ID.test(tree)) {
      return { root: typeof entry.root === 'string' ? entry.root : 'неизвестный репозиторий', tree }
    }
  }
  return null
}

function positiveOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}
