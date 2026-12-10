/**
 * Pure folds over a Session event log: which turns exist, which files each one
 * wrote, and what `prompt()` should receive after an edit.
 *
 * No `ctx`, no IO and no `@deepseek-ai/*` imports: the whole editing contract
 * is a function of one plain array, so the snapshot store and the route stay
 * ignorant of turn structure and this file is testable on its own.
 *
 * The last fold is the odd one out and the reason this file exists at all: the
 * tree diff of the working copy says *what* differs from a snapshot, but only
 * the log says *who* changed it. `turnPaths` answers the second half, so a
 * preview can leave the user's own uncommitted work out of a rollback.
 *
 * @module @local/dsh-plugin-rewind/turns
 */

/** Source kind of a message the human actually typed. */
const USER_SOURCE = 'user'

/** Tools that write one named file and put its path in their arguments. */
const WRITE_TOOLS = new Set(['edit', 'write'])

/**
 * Tools that cannot change anything in the working copy.
 *
 * Attribution asks one question about every tool call of a turn: could it have
 * written a file the log does not name? A tool outside this set is answered
 * with "yes" — `bash`, a third-party tool or a plugin may change anything, and
 * intersecting the tree diff with the paths the log names would roll back half
 * of that turn's work and leave the other half on disk.
 *
 * So the set errs towards forgetting rather than towards allowing: a missing
 * name costs a precise preview, a wrongly included one loses the user's files.
 * Anything that only reads the workspace, or writes outside it (goals, task
 * board, schedules, network), belongs here.
 */
const READ_ONLY_TOOLS = new Set([
  'ask_user_question',
  'cordis_inspect',
  'cordis_inspect_list',
  'cordis_inspect_query',
  'create_goal',
  'get_goal',
  'glob',
  'grep',
  'job_kill',
  'job_list',
  'job_output',
  'list_agents',
  'list_subagent_models',
  'load_workspace_dependencies',
  'present',
  'read',
  'read_image',
  'schedule_list',
  'schedule_view',
  'send_message',
  'skill',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'todo_write',
  'update_goal',
  'wait_agent',
  'web_fetch',
  'web_search',
])

/**
 * Rejected plan request, carrying the machine-readable reason the route
 * reports to the browser.
 */
export class TurnPlanError extends Error {
  /**
   * @param {string} code - documented code: `not-user-message`,
   *   `not-text-block`, `no-such-turn`, `turn-open` or `no-such-event`.
   * @param {string} message - Russian text for the log and the client.
   */
  constructor(code, message) {
    super(message)
    this.name = 'TurnPlanError'
    this.code = code
  }
}

/**
 * Whether a value is a non-null object.
 * @param {unknown} value - candidate.
 * @returns true for objects and arrays.
 */
function isObject(value) {
  return value !== null && typeof value === 'object'
}

/**
 * Durable sequence number of one event.
 *
 * `data` is free-form per event type, so `seq` is read from the envelope and
 * validated here instead of trusting whatever a truncated log contains.
 * @param {unknown} event - candidate event.
 * @returns the seq, or null when the event is not addressable.
 */
function seqOf(event) {
  const seq = event?.seq
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : null
}

/**
 * Payload of an event.
 *
 * A `user/message` carries its message directly in `data` — `id`, `role`,
 * `content`, `source` — while `surfaceOp` / `sourceEventSeqs` stay on the
 * event envelope.
 * @param {unknown} event - candidate event.
 * @returns the payload, or null when it is not an object.
 */
function dataOf(event) {
  return isObject(event?.data) ? event.data : null
}

/**
 * Content blocks of one event payload.
 * @param {unknown} event - candidate event.
 * @returns the blocks, or null when the event carries no content array.
 */
function contentOf(event) {
  const content = dataOf(event)?.content
  return Array.isArray(content) ? content : null
}

/**
 * Whether an event is a message the human typed and can therefore be edited.
 *
 * Only `source.kind === 'user'` opens a turn. Context insertions
 * (`runtime-context`, `agent-instructions`, `skill-catalog`, `time-context`,
 * `compact-checkpoint`, `working-directory`), relayed `agent-message`, queued
 * turn continuations and `retry` messages are all `user/message` events too,
 * but editing one would resend a prompt the user never wrote. An
 * empty message is excluded for the same reason: there is no text to resend.
 * @param {unknown} event - candidate event.
 * @returns true when the event is an editable user prompt.
 */
function isUserPrompt(event) {
  if (event?.type !== 'user/message') return false
  if (dataOf(event)?.source?.kind !== USER_SOURCE) return false
  const content = contentOf(event)
  return content !== null && content.length > 0
}

/**
 * Turn number recorded by one `turn/start` event.
 *
 * The recorded number is what snapshot labels and the chat display use. Only a
 * log written by an older format lacks it, so callers fall back to the count of
 * `turn/start` events seen so far.
 * @param {unknown} event - a `turn/start` event.
 * @returns the recorded number, or null when it is not a positive integer.
 */
function recordedTurnOf(event) {
  const recorded = dataOf(event)?.turn
  return Number.isSafeInteger(recorded) && recorded > 0 ? recorded : null
}

/**
 * Split the log into turn windows and attach the prompt that opened each one.
 *
 * A window runs from `turn/start` up to the matching `turn/end`. A log cut in
 * the middle of a turn keeps that turn open (`endSeq: null`) and its window
 * still stops at the next `turn/start`, so a later turn's prompt can never be
 * adopted by an unfinished one.
 * @param {readonly unknown[]} events - event log in seq order.
 * @returns windows in log order, each with its position among all turns, the
 *   number it records (or null), its start and end seqs, and its prompt.
 */
function scanWindows(events) {
  const windows = []
  let current = null
  for (const event of events) {
    const seq = seqOf(event)
    if (seq === null) continue
    if (event.type === 'turn/start') {
      // A second start without an intervening end leaves the previous turn open
      // in the log; dropping the reference closes its window at the newer start
      // instead of letting it swallow the newer turn's prompt.
      current = {
        position: windows.length + 1,
        logTurn: recordedTurnOf(event),
        startSeq: seq,
        endSeq: null,
        userSeq: null,
        userEvent: null,
      }
      windows.push(current)
      continue
    }
    if (event.type === 'turn/end') {
      if (current !== null) current.endSeq = seq
      current = null
      continue
    }
    if (current !== null && current.userSeq === null && isUserPrompt(event)) {
      current.userSeq = seq
      current.userEvent = event
    }
  }
  return windows
}

/**
 * Fold the log into per-turn records that also carry the number the log itself
 * recorded.
 *
 * Two numbering schemes meet here. The contract numbers turns by their position
 * among all `turn/start` events, which is what `Turn.turn` reports. Snapshot
 * labels and the chat DOM instead use `data.turn`, so the log's own number is
 * what plans, which the browser consumes, report — with the position as the
 * fallback for a log written before the number was recorded.
 * @param {readonly unknown[]} events - event log in seq order.
 * @returns one record per editable turn with both numbers.
 */
function foldRecords(events) {
  const records = []
  for (const window of scanWindows(events)) {
    if (window.userEvent === null || window.userSeq === null) continue
    // A prompt cannot precede the turn it opens. This is a corruption check, not
    // a policy: a `user/message` landing before its own `turn/start` means the
    // log cannot say which turn the text belongs to.
    if (!(window.userSeq > window.startSeq)) {
      throw new TurnPlanError(
        'turn-open',
        `сообщение ${window.userSeq} не укладывается в ход, начатый событием ${window.startSeq}`,
      )
    }
    records.push({
      turn: window.position,
      logTurn: window.logTurn ?? window.position,
      startSeq: window.startSeq,
      endSeq: window.endSeq,
      userSeq: window.userSeq,
      userEvent: window.userEvent,
      prompt: contentOf(window.userEvent),
    })
  }
  return records
}

/**
 * Fold the event log into the turns a user can edit.
 *
 * Turns without a `source.kind === 'user'` message are omitted: a turn opened
 * by a runtime insertion, by a relayed agent message or by a compacted
 * checkpoint has no author message to resend, and omitting it keeps `userSeq`
 * non-null as the contract requires. Its position is still counted, so the
 * numbers of the remaining turns match their place in the log.
 * @param {readonly unknown[]} events - event log in seq order.
 * @returns {Array<{ turn: number, logTurn: number, startSeq: number, endSeq: number|null, userSeq: number, userEvent: object, prompt: unknown[] }>}
 *   one entry per editable turn, 1-based by position and in log order, plus
 *   the number the log itself recorded for it.
 * @throws {TypeError} when `events` is not an array.
 * @throws {TurnPlanError} with `turn-open` when a prompt somehow precedes its
 *   own turn start, which makes the log unable to say which turn it belongs to.
 */
export function foldTurns(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array')
  return foldRecords(events).map((record) => ({
    turn: record.turn,
    logTurn: record.logTurn,
    startSeq: record.startSeq,
    endSeq: record.endSeq,
    userSeq: record.userSeq,
    userEvent: record.userEvent,
    prompt: record.prompt,
  }))
}

/**
 * Text shown in the editor for one user message.
 *
 * All text blocks are joined in order, the way `extractTextContent` does in
 * DSH: a message can carry more than one — the chat sends the prompt and a
 * follow-up note as separate blocks — and showing only the first would let the
 * editor resend a message that differs from what the user sees. Images and
 * quoted files contribute no text and stay in place; the editor replaces the
 * single block `textBlockIndex` points at.
 * @param {unknown} event - a `user/message` event opened by the user.
 * @returns the joined text of its text blocks.
 * @throws {TurnPlanError} with `not-user-message` or `not-text-block`.
 */
export function userText(event) {
  const seq = String(seqOf(event))
  if (!isUserPrompt(event)) {
    if (event?.type === 'user/message') {
      throw new TurnPlanError('not-user-message', `сообщение ${seq} не открывает ход и не редактируется`)
    }
    throw new TurnPlanError('not-user-message', `событие ${seq} не является сообщением пользователя`)
  }
  const content = contentOf(event)
  if (textBlockIndex(content) === -1) {
    throw new TurnPlanError('not-text-block', `в сообщении ${seq} нет текстового блока`)
  }
  return content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/**
 * Index of the text block the editor works on.
 * @param {unknown} content - content blocks of a message.
 * @returns the index of the first text block, or -1 when there is none.
 */
export function textBlockIndex(content) {
  if (!Array.isArray(content)) return -1
  return content.findIndex((part) => part?.type === 'text' && typeof part.text === 'string')
}

/**
 * Replace one text block of a message.
 *
 * The input array and its blocks are left untouched: the caller keeps using
 * the event log while the plan travels to the browser.
 * @param {unknown} content - content blocks of a message.
 * @param {number} blockIndex - index of a text block.
 * @param {string} text - replacement text.
 * @returns new block array with only that text changed.
 * @throws {TurnPlanError} with `not-text-block` when the index is not a text
 *   block of this message.
 * @throws {TypeError} when `content` is not an array or `text` is not a string.
 */
export function replaceTextBlock(content, blockIndex, text) {
  if (!Array.isArray(content)) throw new TypeError('content must be an array of blocks')
  if (!Number.isSafeInteger(blockIndex) || blockIndex < 0 || blockIndex >= content.length) {
    throw new TurnPlanError('not-text-block', `в сообщении нет блока ${String(blockIndex)}`)
  }
  const block = content[blockIndex]
  if (block?.type !== 'text') {
    throw new TurnPlanError('not-text-block', `блок ${blockIndex} имеет тип ${String(block?.type)}, а не text`)
  }
  if (typeof text !== 'string') throw new TypeError('text must be a string')
  const next = content.slice()
  next[blockIndex] = { ...block, text }
  return next
}

/**
 * Refuse a turn whose answer is still streaming.
 *
 * Rolling files back under a running turn would fight the agent that is still
 * writing them, and the message cannot be resent into a turn that has not
 * finished. A finished turn is the only one a rollback can name.
 * @param {{ logTurn: number, endSeq: number|null }} target - folded record.
 * @throws {TurnPlanError} with `turn-open` when the turn has no `turn/end`.
 */
function requireClosed(target) {
  if (target.endSeq === null) {
    throw new TurnPlanError('turn-open', `ход ${target.logTurn} ещё не завершён`)
  }
}

/**
 * Plan editing one user message.
 * @param {readonly unknown[]} events - event log in seq order.
 * @param {{ eventSeq: number, blockIndex: number, text: string }} request -
 *   `eventSeq` of the opening message, the text block to replace and its text.
 * @returns {{ turn: number, content: unknown[], userSeq: number, text: string }}
 *   the content to send through `prompt()`.
 * @throws {TurnPlanError} with `no-such-event` (no such seq), `not-user-message`
 *   (the event is not an editable user message), `no-such-turn` (it is a user
 *   message but does not open a turn), `turn-open` or `not-text-block`.
 */
export function planEdit(events, request) {
  const { eventSeq, blockIndex, text } = request ?? {}
  const target = foldRecords(events).find((record) => record.userSeq === eventSeq)
  if (target === undefined) {
    const event = events.find((candidate) => seqOf(candidate) === eventSeq)
    if (event === undefined) throw new TurnPlanError('no-such-event', `в логе сессии нет события ${String(eventSeq)}`)
    if (!isUserPrompt(event)) {
      if (event.type !== 'user/message') {
        throw new TurnPlanError(
          'not-user-message',
          `событие ${String(eventSeq)} типа ${String(event.type)} не является сообщением пользователя`,
        )
      }
      // Context insertions, relayed agent messages and retry continuations are
      // user messages by role, but the user never wrote them: resending one
      // would put words in the user's mouth.
      throw new TurnPlanError(
        'not-user-message',
        `сообщение ${String(eventSeq)} с источником «${String(dataOf(event)?.source?.kind)}» не редактируется`,
      )
    }
    // A genuine user message that no turn starts — a steering message sent
    // while a turn was already running. It belongs to that turn's middle, so
    // there is no turn whose rollback point it could be.
    throw new TurnPlanError('no-such-turn', `сообщение ${String(eventSeq)} не открывает ни одного хода`)
  }
  requireClosed(target)
  return {
    turn: target.logTurn,
    content: replaceTextBlock(target.prompt, blockIndex, text),
    userSeq: target.userSeq,
    text,
  }
}

/**
 * Plan resending one turn's original message unchanged.
 * @param {readonly unknown[]} events - event log in seq order.
 * @param {{ turn: number }} request - turn number as recorded in the log.
 * @returns {{ turn: number, content: unknown[], userSeq: number, text: string }}
 *   a copy of the original content.
 * @throws {TurnPlanError} with `no-such-turn` or `turn-open`.
 */
export function planRetry(events, request) {
  const turn = request?.turn
  const target = foldRecords(events).find((record) => record.logTurn === turn)
  if (target === undefined) throw new TurnPlanError('no-such-turn', `в сессии нет хода ${String(turn)}`)
  requireClosed(target)
  return {
    turn: target.logTurn,
    // A copy: the route hands this array to `session.prompt()`, which must not
    // be able to reach back into the event log through it.
    content: target.prompt.slice(),
    userSeq: target.userSeq,
    text: userText(target.userEvent),
  }
}

/**
 * Parse a value that is either already an object or a JSON string.
 * @param {unknown} value - candidate.
 * @returns the object, or null when the value is neither.
 */
function parseJsonObject(value) {
  if (isObject(value)) return value
  if (typeof value !== 'string') return null
  try {
    const parsed = JSON.parse(value)
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Arguments of a `tool/call` event.
 *
 * The log stores them as a JSON string, not as an object; the string form is
 * itself allowed to be malformed in an old log, which is why this returns null
 * instead of throwing.
 * @param {unknown} event - a `tool/call` event.
 * @returns the parsed arguments, or null.
 */
function toolArguments(event) {
  return parseJsonObject(dataOf(event)?.arguments)
}

/**
 * Path a write tool names in its arguments.
 *
 * Three shapes occur: the documented `file_path`, a `{arguments: {...}}`
 * wrapper around it (MCP-style tools), and a bare `path`. Anything else is left
 * to the result's `meta`, which the Host fills from the file it actually wrote
 * and which is therefore authoritative.
 * @param {object|null} args - parsed arguments.
 * @returns the path as written, or null.
 */
function argumentPath(args) {
  if (args === null) return null
  const nested = parseJsonObject(args.arguments)
  const candidates = [args.file_path, args.path, nested?.file_path, nested?.path]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return null
}

/**
 * Paths named by a successful `tool/result`.
 *
 * `read` results carry a `meta.path` too, which is why a result is only ever
 * read here after its call was matched to a write tool: the shape alone does
 * not say whether the file was read or written.
 * @param {unknown} event - a `tool/result` event.
 * @returns the paths it reports, possibly empty.
 */
function resultPaths(event) {
  const meta = dataOf(event)?.meta
  if (!isObject(meta)) return []
  const paths = []
  if (typeof meta.path === 'string' && meta.path.length > 0) paths.push(meta.path)
  if (Array.isArray(meta.diffs)) {
    for (const diff of meta.diffs) {
      if (typeof diff?.path === 'string' && diff.path.length > 0) paths.push(diff.path)
    }
  }
  return paths
}

/**
 * Whether a `tool/result` reports a failure.
 *
 * A failed call carries `error` and `message.isError` and no `meta` at all, so
 * it names no path and cannot have written one either.
 * @param {unknown} event - a `tool/result` event.
 * @returns true when the call failed.
 */
function isFailedResult(event) {
  const data = dataOf(event)
  if (data === null) return false
  if (data.error !== undefined && data.error !== null) return true
  return data.message?.isError === true
}

/**
 * Identifier linking a `tool/result` to the `tool/call` it answers.
 * @param {unknown} event - a `tool/result` event.
 * @returns the call id, or null.
 */
function resultCallId(event) {
  const message = dataOf(event)?.message
  const id = message?.toolCallId ?? message?.source?.callId
  return typeof id === 'string' && id.length > 0 ? id : null
}

/**
 * Files the log proves a range of turns wrote.
 *
 * A tree diff answers "what differs from this snapshot" and nothing more: the
 * user's own uncommitted edits look exactly like the agent's. The log is the
 * only place that says who wrote what, and it says it durably — `tool/call`
 * carries the arguments, `tool/result` carries the path the Host actually
 * touched, and `data.turn` plus the enclosing turn window place both in time.
 *
 * The range matters: editing turn N replaces turn N and every turn after it in
 * the chat, so the working copy has to go back to the state before N. Files
 * written by turn N+1 are part of what is being replaced and must be rolled back
 * with it, or the agent would start from a future nobody asked for. That is why
 * the default range reaches the end of the log: a turn with no user message has
 * no row to edit, but its writes are still replaced along with the rest.
 *
 * Only an `exact` answer may narrow a rollback. Two things make it inexact: a
 * tool that could write files the log never names (`bash`, a plugin tool, a
 * subagent), and a write call with no successful result to report a path. Then
 * the caller has to assume every difference came from the turn — rolling back
 * half a turn is worse than including the user's work knowingly, because the
 * preview shows what would change either way.
 * @param {readonly unknown[]} events - event log in seq order.
 * @param {number} turn - first turn of the replaced range, as `foldTurns` reports it.
 * @param {number} [toTurn] - last turn of the range, inclusive; the default is
 *   the end of the log, because an edit replaces everything from `turn` on.
 * @returns {{ paths: string[], exact: boolean }|null} paths as the log spells
 *   them (absolute, per the corpus) and whether the set is complete; null when
 *   the log holds no such turn.
 */
export function turnPaths(events, turn, toTurn = Number.POSITIVE_INFINITY) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array')
  const windows = scanWindows(events)
  const low = Math.min(turn, toTurn)
  const high = Math.max(turn, toTurn)
  const covered = windows.filter((item) => {
    const number = item.logTurn ?? item.position
    return number >= low && number <= high
  })
  if (!windows.some((item) => (item.logTurn ?? item.position) === turn)) return null
  if (covered.length === 0) return null
  const startSeq = covered[0].startSeq
  // An open window still has its calls; the route refuses to restore those, but
  // the fold answers for the range it can see instead of throwing.
  const endSeq = covered[covered.length - 1].endSeq ?? Infinity
  const results = new Map()
  for (const event of events) {
    if (event?.type !== 'tool/result') continue
    const id = resultCallId(event)
    if (id !== null) results.set(id, event)
  }
  const paths = new Set()
  let exact = true
  for (const event of events) {
    if (event?.type !== 'tool/call') continue
    const seq = seqOf(event)
    if (seq === null || seq < startSeq || seq > endSeq) continue
    const data = dataOf(event)
    const name = typeof data?.name === 'string' ? data.name : ''
    if (!WRITE_TOOLS.has(name)) {
      // A reading tool cannot write; anything else this fold does not know might
      // have written a file it never names, so the whole diff has to be assumed.
      if (!READ_ONLY_TOOLS.has(name)) exact = false
      continue
    }
    const callId = typeof data?.callId === 'string' ? data.callId : null
    const result = callId === null ? undefined : results.get(callId)
    if (result === undefined) {
      // No result means no proof of what the call did or did not write.
      exact = false
      continue
    }
    // A failed write changed nothing, so its arguments must not claim a path:
    // the file could still be in the diff because the user edited it.
    if (isFailedResult(result)) continue
    const reported = resultPaths(result)
    if (reported.length === 0) {
      const fromArguments = argumentPath(toolArguments(event))
      if (fromArguments === null) {
        exact = false
        continue
      }
      reported.push(fromArguments)
    }
    for (const path of reported) paths.add(path)
  }
  return { paths: [...paths].sort(), exact }
}

/**
 * Number of a Turn that has not finished yet anywhere after a given point.
 *
 * The rollback runs over the whole tail of the log, so it must not start while
 * a Turn there is still writing files. `foldTurns` cannot answer this: it omits
 * Turns opened without a user message (a scheduled task, a relayed agent
 * message, a runtime insertion), and exactly those can be running while the
 * user edits an earlier message. This scan sees every window.
 * @param {readonly unknown[]} events - event log in seq order.
 * @param {number} startSeq - only a window starting after this seq counts.
 * @returns the running Turn's number, or null when the log ends with a closed
 *   window or with a window that started before `startSeq`.
 */
export function openTurnAfter(events, startSeq) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array')
  const windows = scanWindows(events)
  const last = windows[windows.length - 1]
  // Only the final window can still be running. An earlier window left without
  // `turn/end` was superseded by the next `turn/start` (a crash, a killed turn),
  // and treating it as running would block every earlier edit for good.
  if (last === undefined || last.endSeq !== null) return null
  if (last.startSeq <= startSeq) return null
  return last.logTurn ?? last.position
}

/**
 * Greatest turn number the log has already finished.
 *
 * A working-copy snapshot is only a valid "before turn N" state when it was
 * taken after turn N-1 and before turn N. A Session restored from a log that
 * already contains finished turns gets its `baseline` on the first observed
 * event, which is long after those turns ran: rolling back to it would take the
 * user's post-turn work for pre-turn work.
 *
 * Finished turns, not started ones, are what counts here. The first event of a
 * brand-new Session can already be `turn/start` for turn 1, while no tool has
 * run yet — such a baseline is the genuine state before turn 1 and must stay
 * usable.
 *
 * A turn that was already running when the plugin was installed needs no
 * special handling: it cannot be edited while it runs (`turn-running`), and as
 * soon as it finishes, `turn:N:after` becomes the state before every later
 * turn, so the baseline is never consulted for it.
 * @param {readonly unknown[]} events - event log in seq order.
 * @returns the greatest number among finished turns, 0 when none has finished.
 */
export function finishedTurnWatermark(events) {
  let watermark = 0
  // `scanWindows`, not `foldRecords`: a log cut inside a turn makes the fold
  // throw `turn-open`, and the baseline must still be taken there — refusing it
  // would leave a Session with no restore points at all.
  for (const window of scanWindows(events)) {
    if (window.endSeq === null) continue
    // The recorded number falls back to the position, matching `logTurn` in the
    // label the store will write.
    const number = window.logTurn ?? window.position
    if (number > watermark) watermark = number
  }
  return watermark
}

/**
 * Split durable message blocks for a resend.
 *
 * The two shapes differ, and the difference is not cosmetic. A logged message
 * carries durable references — `{type:'image',attachment}` and
 * `{type:'file',attachment}` — while `SessionPromptRequest.content` only
 * accepts text, freshly encoded image bytes, or the `receiptId` of an upload
 * staged for the same Session.
 *
 * The references are therefore handed back separately: the Host reads the
 * stored bytes and stages them again, which turns each one into a receipt. A
 * block this transport never owned, or one whose reference is missing, cannot
 * be resent and is counted in `ignored`.
 * @param blocks - durable content of the message being resent.
 * @returns text blocks in log order, attachment references in log order, and the
 *   number of blocks that cannot travel through `prompt()`.
 */
export function promptParts(blocks) {
  const text = []
  const attachments = []
  let ignored = 0
  for (const block of blocks ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      text.push({ type: 'text', text: block.text })
    } else if ((block?.type === 'image' || block?.type === 'file') && block.attachment !== undefined) {
      attachments.push({ type: block.type, attachment: block.attachment })
    } else {
      // A surface annotation the prompt transport never owned, or an attachment
      // block whose reference is missing: neither can be sent.
      ignored += 1
    }
  }
  return { text, attachments, ignored }
}

/**
 * Assemble prompt content from re-staged attachments and text blocks.
 *
 * Attachments come first, the order the shipped composer produces
 * (`[...uploaded, ...text]`), so a resent message reads like a freshly typed
 * one instead of inheriting whatever order the log happened to record. Within
 * the attachments the order is the editor's, so removing and re-adding a file
 * puts it where the user sees it.
 * @param text - text blocks in log order.
 * @param receipts - `{type:'file',receiptId}` parts in display order.
 * @returns content for `session.prompt()`.
 */
export function assemblePrompt(text, receipts) {
  const content = []
  for (const receipt of receipts ?? []) content.push(receipt)
  for (const block of text ?? []) content.push(block)
  return content
}
