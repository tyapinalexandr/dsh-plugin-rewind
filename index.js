/**
 * Host half of the rewind bundle.
 *
 * Owns two things and nothing else: the git snapshot store of the working
 * copy, and one exact Fetch route the browser half calls. Sending is
 * deliberately absent — the browser already holds `sessions`, so the prompt goes
 * into the open Session where the chat UI lives and this half only has to answer
 * "what did turn N change" and "put it back".
 *
 * Why an ordinary Host route: `harness.handle` / `host.call` exists only for
 * dynamic (in-page) packages. An installed bundle gets no `harness` global, so
 * a Fetch route registered on `ctx.connection.fetch` is the only transport
 * both halves share. It also carries Connection's own admission: an exact
 * route answers the owner Peer and refuses everybody else.
 *
 * Snapshot policy: the state before turn N is the snapshot taken after turn
 * N-1, and the very first turn is compared against `baseline`. `baseline` is
 * captured before the session's first tool execution, which is the last moment
 * the working copy is still the user's pre-turn state. Every `turn:N:after`
 * is captured on the `agent/turn-stopping` hook, which the turn machine awaits
 * before it finalizes the turn, so the snapshot sees the finished work.
 */
import { createSnapshots, resolveBeforeLabel, SnapshotError } from './snapshots.js'
import { assemblePrompt, finishedTurnWatermark, foldTurns, openTurnAfter, planEdit, planRetry, promptParts, turnPaths, TurnPlanError } from './turns.js'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export const name = 'rewind'

export const inject = ['connection', 'sessions', 'sessionQuery']

/** Absolute path below `/api`, the documented shape of a Fetch route. */
const ROUTE_PATH = '/api/rewind'

const MAX_BODY_BYTES = 256 * 1024

/**
 * Directory holding the durable snapshot index and the shared git object
 * database. `dshPath` is the documented seam for a new file under the harness
 * home: `data` because losing it loses the user's restore points.
 * @param ctx - plugin context.
 * @returns absolute directory path; not created yet.
 */
function resolveDirectory(ctx) {
  const dshPath = ctx.get('dshPath')
  if (typeof dshPath === 'function') {
    try {
      return dshPath('data', 'rewind')
    } catch {
      // An unexpected helper signature must not take the plugin down; fall through.
    }
  }
  const configured = process.env.DSH_HOME?.trim()
  const home = configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(home, 'data', 'rewind')
}

/**
 * Whether snapshots are worth taking for this Session.
 *
 * Subagents and delegated sessions share their parent's working copy, so
 * snapshotting them would interleave unrelated states into the same tree. The
 * parent already captures the whole turn.
 * @param session - candidate session.
 * @returns true when this Session owns its working copy.
 */
function eligible(session) {
  const header = session?.header
  if (header === undefined || header === null) return false
  if (header.origin === 'subagent') return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  return true
}

/**
 * Resolve the directory the Session is working in.
 *
 * The `workingDirectory` service is authoritative while the Session is live;
 * a cold read falls back to the last recorded move and then to the immutable
 * header, so preview keeps working for a Session that was closed.
 * @param ctx - plugin context.
 * @param session - live session, when one exists.
 * @param events - event log (live snapshot or cold read).
 * @param header - session header from either source.
 * @returns absolute working directory.
 */
function cwdOf(ctx, session, events, header) {
  if (session !== undefined) {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      try {
        return workingDirectory.get(session)
      } catch {
        // A detached or half-torn-down Session is expected here; use the log.
      }
    }
  }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'workspace-root/change' && typeof event.data?.cwd === 'string') return event.data.cwd
  }
  return header?.cwd ?? process.cwd()
}

/**
 * JSON reply with the cache forbidden: every answer describes live state.
 * @param body - serializable payload.
 * @param status - HTTP status.
 * @returns the response.
 */
function json(body, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
}

/** One request-level failure carrying the HTTP status it maps to. */
class RouteError extends Error {
  /**
   * @param status - HTTP status the route answers with.
   * @param message - technical text, written to the Host log and used as a fallback.
   * @param code - stable identifier the browser half translates for the user, so
   *   no raw English or git stderr reaches the interface.
   */
  constructor(status, message, code = 'failed') {
    super(message)
    this.status = status
    this.code = code
  }
}

/**
 * Read the JSON body of one request, rejecting oversized or malformed input.
 * @param request - inbound Fetch request.
 * @returns parsed object.
 * @throws {RouteError} when the body is not a JSON object.
 */
async function readJson(request) {
  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) throw new RouteError(413, 'request body is too large', 'body-too-large')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new RouteError(400, 'request body must be JSON', 'bad-request')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RouteError(400, 'request body must be a JSON object', 'bad-request')
  }
  return parsed
}

/**
 * Validate the identity part of a request body.
 * @param body - parsed body.
 * @returns the session id.
 * @throws {RouteError} when it is missing.
 */
function sessionIdOf(body) {
  const sessionId = body.sessionId
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    throw new RouteError(400, 'sessionId is required', 'bad-request')
  }
  return sessionId
}

/**
 * List the durable attachment references of one logged message, in log order.
 *
 * The log keeps references, not bytes: the editor can show a thumbnail or a
 * name from them, but a prompt has to cite a fresh upload receipt. The editor
 * sends these references back when it resends the message, so the answer also
 * says which kind each reference is — a file card needs only the name, while an
 * image needs the picture.
 * @param content - `user/message` content blocks.
 * @returns `{ kind, attachment }` entries for image and file blocks.
 */
function attachmentRefs(content) {
  if (!Array.isArray(content)) return []
  const refs = []
  for (const block of content) {
    if ((block?.type === 'image' || block?.type === 'file') && block.attachment !== undefined) {
      refs.push({ kind: block.type, attachment: block.attachment })
    }
  }
  return refs
}

/**
 * Wrap one buffer as the chunk sequence the upload service reads.
 * @param data - stored bytes.
 * @returns an async iterable yielding them once.
 */
async function* once(data) {
  yield data
}

/**
 * Snapshot storage for the working copy, driven by turn boundaries.
 * @param ctx - plugin context.
 */
export function apply(ctx) {
  const directory = resolveDirectory(ctx)
  const snapshots = createSnapshots({ directory })
  /** Sessions whose baseline snapshot has been requested, mapped to its promise. */
  const baselines = new Map()

  ctx.logger.info(`rewind: snapshot store at ${directory}`)

  /**
   * Capture the pre-turn state of one Session exactly once.
   *
   * Called from the first observed event and awaited from the first tool call,
   * so the snapshot is taken before the agent can change anything — and a
   * Session restored from an older log still gets a usable baseline instead of
   * a rejected turn-1 edit.
   * @param session - live session.
   * @returns promise that settles when the attempt finished, never rejects.
   */
  function ensureBaseline(session) {
    const existing = baselines.get(session.id)
    if (existing !== undefined) return existing
    const attempt = (async () => {
      const events = session.snapshotEvents()
      const attached = await snapshots.attach(session.id, cwdOf(ctx, session, events, session.header))
      if (!attached) return
      // A baseline is the working copy before the first turn, so it may be taken
      // once. Resuming a Session after a restart replays this path with the log
      // already full of turns; re-capturing there would replace the genuine
      // pre-turn state with a state that contains every turn's work.
      if (snapshots.local(session.id, 'baseline') !== null) return
      // The watermark tells later requests whether this baseline really is the
      // state before turn 1. A Session that already finished turns when the
      // plugin first saw it (installed mid-conversation, or restored from an
      // older log) gets a baseline that holds those turns' work, and rolling
      // back to it would destroy it instead of undoing an edit.
      await snapshots.snapshot(session.id, 'baseline', { turn: finishedTurnWatermark(events) })
    })().catch((error) => {
      ctx.logger.warn(`rewind: baseline snapshot failed for ${session.id}: ${String(error)}`)
    })
    baselines.set(session.id, attempt)
    return attempt
  }

  ctx.on('session/event', (session) => {
    if (!eligible(session)) return
    void ensureBaseline(session)
  })

  // The last moment before the agent's own edits: the first tool call of the
  // Session. Awaiting here (unlike the fire-and-forget above) guarantees the
  // baseline is complete before the tool can touch a file.
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec?.agent?.session
    if (session !== undefined && eligible(session)) await ensureBaseline(session)
    return next()
  }, { prepend: true })

  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    const session = agent?.session
    if (session === undefined || !eligible(session)) return
    await ensureBaseline(session)
    try {
      await snapshots.snapshot(session.id, `turn:${turn}:after`, { turn })
    } catch (error) {
      // A failing snapshot must never block the turn; the turn simply
      // becomes un-restorable, which `preview` reports as `restorable: false`.
      ctx.logger.warn(`rewind: snapshot after turn ${turn} failed for ${session.id}: ${String(error)}`)
    }
  })

  ctx.on('session/disposed', (session) => {
    baselines.delete(session.id)
    void snapshots.detach(session.id)
  })

  /**
   * Read one Session's event log, live when possible.
   * @param sessionId - logical session identity.
   * @returns live Session (when attached) plus its events and header.
   * @throws {RouteError} when the Session is unknown to the harness.
   */
  async function readSessionEvents(sessionId) {
    const live = ctx.sessions.get(sessionId)
    if (live !== undefined) {
      return { session: live, events: live.snapshotEvents(), header: live.header }
    }
    let snapshot
    try {
      snapshot = await ctx.sessionQuery.readSession(sessionId)
    } catch (error) {
      throw new RouteError(404, `cannot read session "${sessionId}": ${String(error)}`, 'no-session')
    }
    return { session: undefined, events: snapshot.events, header: snapshot.session }
  }

  /**
   * Locate the turn a request is about.
   *
   * An edit names the message event; a retry names the turn. The turn must be
   * closed — editing a message whose answer is still streaming would restore
   * files underneath a running agent.
   * @param events - event log.
   * @param body - parsed request body.
   * @returns folded turn plus its log number.
   * @throws {RouteError} when the turn cannot be edited.
   */
  function locateTurn(events, body) {
    let turns
    try {
      turns = foldTurns(events)
    } catch (error) {
      throw new RouteError(409, `cannot read the turn history: ${String(error)}`, 'history-unreadable')
    }
    let target
    if (body.eventSeq !== undefined) {
      if (!Number.isSafeInteger(body.eventSeq) || body.eventSeq < 0) {
        throw new RouteError(400, 'eventSeq must be a non-negative integer', 'bad-request')
      }
      target = turns.find((turn) => turn.userSeq === body.eventSeq)
      if (target === undefined) {
        throw new RouteError(400, `event ${body.eventSeq} does not open a turn`, 'not-a-turn')
      }
    } else if (body.turn !== undefined) {
      if (!Number.isSafeInteger(body.turn) || body.turn < 1) {
        throw new RouteError(400, 'turn must be a positive integer', 'bad-request')
      }
      target = turns.find((turn) => turn.logTurn === body.turn)
      if (target === undefined) {
        throw new RouteError(400, `turn ${body.turn} does not exist`, 'not-a-turn')
      }
    } else {
      throw new RouteError(400, 'either eventSeq or turn is required', 'bad-request')
    }
    if (target.endSeq === null) {
      throw new RouteError(409, `turn ${target.logTurn} has not finished yet`, 'turn-running')
    }
    // The rollback reaches the end of the log, so a running Turn anywhere after
    // the edited one blocks it — including a Turn opened without a user message
    // that `foldTurns` does not list: the agent would be writing files the
    // restore is about to overwrite.
    const open = openTurnAfter(events, target.startSeq)
    if (open !== null) {
      throw new RouteError(409, `turn ${open} is still running; edit it after it finishes`, 'later-turn-running')
    }
    return { turn: target, logTurn: target.logTurn }
  }

  /**
   * Snapshot holding the working copy before one turn, plus whether it can be
   * trusted. The rules live in the store (`resolveBeforeLabel`): a label taken
   * after the turn ran is stale and cannot undo it.
   * @param sessionId - session identity.
   * @param logTurn - turn being edited.
   * @returns label, its tree id (null when absent) and whether it is stale.
   */
  function labelState(sessionId, logTurn) {
    return resolveBeforeLabel(snapshots, sessionId, logTurn)
  }

  /**
   * Canonical form of a path, resolved as far as it exists on disk.
   *
   * `/tmp` is a symlink on macOS and a temp directory is often reached through
   * one, so the same file can be spelled two ways. `realpath` on a file that was
   * just deleted throws, hence the walk up to the nearest existing ancestor:
   * the deleted tail is appended unchanged, and containment still compares real
   * directories on both sides.
   * @param {string} path - absolute path, possibly not existing.
   * @returns the canonical path, or the resolved input when nothing exists.
   */
  function canonical(path) {
    let head = resolve(path)
    const tail = []
    for (;;) {
      try {
        return join(realpathSync(head), ...tail)
      } catch {
        const parent = dirname(head)
        if (parent === head) return resolve(path)
        tail.unshift(basename(head))
        head = parent
      }
    }
  }

  /**
   * Split a working-copy diff into what the replaced turns changed and what they
   * did not.
   *
   * The replaced range, not one turn: editing turn N removes turn N and every
   * turn after it from the chat, so those turns' files have to go back too. Keep
   * only turn N's files and the working copy would keep work the chat no longer
   * shows, which is the state the agent would then build on.
   *
   * The diff alone cannot tell them apart: a file the user edited last week and
   * a file the agent rewrote in one of these turns both show up as "differs from
   * the snapshot". Only the log knows who wrote what, so the paths those turns'
   * `edit`/`write` calls named decide which differences a rollback may touch;
   * everything else is the user's own uncommitted work and stays.
   *
   * When the log cannot account for every writer in the range — a `bash` call, an
   * unknown tool, a write whose result never arrived — the split is refused and
   * every difference is treated as the turns'. Rolling back half a range would
   * leave the working copy in a state nobody asked for, and the preview does say
   * what would change, so the honest fallback is the whole diff.
   * @param {Array<{ path: string, status: string }>} files - repo-relative diff.
   * @param {readonly unknown[]} events - event log.
   * @param {number} logTurn - turn being edited, as the log numbers it.
   * @param {string} root - repository root, the base of `files[].path`.
   * @returns {{ files: Array, foreign: Array, attributable: boolean, paths: string[]|null }}
   *   the files a rollback may touch, the ones it must leave alone, whether the
   *   split was possible at all, and the explicit path set to hand to the store.
   */
  function attribute(files, events, logTurn, root) {
    const claim = turnPaths(events, logTurn)
    if (claim === null || !claim.exact) {
      return { files, foreign: [], attributable: false, paths: null }
    }
    const owned = new Set()
    const base = canonical(root)
    for (const written of claim.paths) {
      // Log paths are absolute in every sample of the corpus, but a relative one
      // would resolve against the root anyway; anything outside it is not the
      // working copy this Session owns and must not enter a rollback.
      const rel = relative(base, canonical(written))
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
      owned.add(rel)
    }
    const mine = files.filter((file) => owned.has(file.path))
    return {
      files: mine,
      foreign: files.filter((file) => !owned.has(file.path)),
      attributable: true,
      paths: mine.map((file) => file.path),
    }
  }

  /**
   * Turn the editor's attachment list into ordered work for the resend.
   *
   * The browser names durable ids, not positions, because the editor's list and
   * the log have to agree on identity rather than on layout: a stale page can
   * hold an older picture of the same message, and a position would then point at
   * a neighbour. Each id is consumed once, so a message that attached the same
   * file twice keeps both entries, and an unknown id is counted instead of being
   * silently replaced by a neighbour.
   *
   * A file added in the editor is already uploaded and carries a receipt, which
   * the prompt cites as is — it is the same receipt shape the composer produces.
   * The order is the editor's, so a file put back after a detach lands where the
   * user sees it.
   * @param logged - `{type, attachment}` entries of the message, in log order.
   * @param requested - `{id}` / `{receiptId}` entries in display order;
   *   `undefined` means "all the logged ones", which is what a retry wants.
   * @returns ordered steps and how many requested entries belong to neither
   *   group.
   */
  function attachmentPlan(logged, requested) {
    if (!Array.isArray(requested)) {
      return { steps: logged.map((item) => ({ kind: 'logged', item })), dropped: 0 }
    }
    const queues = new Map()
    for (const item of logged) {
      const id = item?.attachment?.attachmentId
      if (typeof id !== 'string' || id.length === 0) continue
      const queue = queues.get(id)
      if (queue === undefined) queues.set(id, [item])
      else queue.push(item)
    }
    const steps = []
    let dropped = 0
    for (const entry of requested) {
      const candidate = entry !== null && typeof entry === 'object' ? entry : null
      if (typeof entry === 'string' || (candidate !== null && typeof candidate.id === 'string')) {
        const id = typeof entry === 'string' ? entry : candidate.id
        const queue = queues.get(id)
        if (queue === undefined || queue.length === 0) {
          dropped += 1
          continue
        }
        steps.push({ kind: 'logged', item: queue.shift() })
        continue
      }
      if (candidate !== null && typeof candidate.receiptId === 'string' && candidate.receiptId.length > 0) {
        steps.push({ kind: 'receipt', receiptId: candidate.receiptId })
        continue
      }
      dropped += 1
    }
    return { steps, dropped }
  }

  /**
   * Stage every kept attachment again so a prompt can cite it.
   *
   * The log holds durable references; `prompt()` accepts only fresh bytes or a
   * receipt staged for this Session. Restaging through the same upload service
   * the composer uses is what makes a resent file reach the model exactly like a
   * freshly attached one.
   *
   * Both refusal paths are checked before anything is staged: a receipt this
   * Session no longer holds, and an image the current model cannot read. Both are
   * answerable now and unanswerable after the rollback, which is why they are
   * resolved here rather than left to prompt admission.
   * @param sessionId - Session that owns the new receipts.
   * @param steps - ordered steps from {@link attachmentPlan}.
   * @returns `{type:'file',receiptId}` parts in display order, the attachments
   *   that made it (logged or already staged), and the number that did not.
   * @throws {RouteError} with `image-unsupported` when the model takes no images.
   */
  async function stageAttachments(sessionId, steps) {
    const receipts = []
    const kept = []
    if (steps.length === 0) return { receipts, kept, dropped: 0 }
    const uploads = ctx.get('fileUploads')
    const store = ctx.get('attachments')
    if (uploads === undefined || store === undefined) {
      // Without the upload service there is no way to turn a reference back into
      // a receipt; reporting every entry as dropped is the honest answer, and the
      // text still travels.
      return { receipts, kept, dropped: steps.length }
    }
    let agent
    try {
      agent = ctx.get('agents')?.get(sessionId) ?? undefined
    } catch {
      agent = undefined
    }
    // Read-only pass: nothing is stored until every entry is known to travel.
    const resolved = []
    let dropped = 0
    for (const step of steps) {
      if (step.kind === 'receipt') {
        let staged
        try {
          staged = agent === undefined ? undefined : uploads.resolve(agent, step.receiptId)
        } catch {
          staged = undefined
        }
        if (staged === undefined || staged === null) {
          dropped += 1
          continue
        }
        resolved.push({
          kind: 'receipt',
          receiptId: step.receiptId,
          type: staged.type,
          attachment: staged.attachment,
        })
        continue
      }
      resolved.push({ kind: 'logged', item: step.item, type: step.item.type === 'image' ? 'image' : 'file' })
    }
    await assertModelAcceptsImages(sessionId, resolved)
    for (const step of resolved) {
      if (step.kind === 'receipt') {
        receipts.push({ type: 'file', receiptId: step.receiptId })
        // A receipt the editor minted itself is already staged for this Session;
        // it travels as is, so it belongs in the answer for the same reason a
        // restaged file does.
        kept.push({ type: step.type, attachment: step.attachment })
        continue
      }
      const item = step.item
      try {
        const name = typeof item.attachment?.name === 'string' && item.attachment.name.length > 0
          ? item.attachment.name
          : undefined
        if (item.type === 'file') {
          const staged = await uploads.uploadStream({
            sessionId,
            data: store.readFileStream(item.attachment),
            ...(name === undefined ? {} : { name }),
          })
          receipts.push({ type: 'file', receiptId: staged.receiptId })
        } else {
          // `uploadImageStream` validates and may normalise the raster again, so
          // the stored bytes are read first and handed over as one chunk.
          const stored = await store.readImage(item.attachment)
          const staged = await uploads.uploadImageStream({
            sessionId,
            data: once(stored.data),
            mediaType: stored.ref.mediaType,
            ...(name === undefined ? {} : { name }),
          })
          receipts.push({ type: 'file', receiptId: staged.receiptId })
        }
        kept.push(item)
      } catch (error) {
        dropped += 1
        ctx.logger.warn(`rewind: cannot restage one attachment of ${sessionId}: ${String(error)}`)
      }
    }
    return { receipts, kept, dropped }
  }

  /**
   * Refuse an image resend the current model cannot read.
   *
   * The Host checks this during prompt admission, which happens after the files
   * have been rolled back. Asking first is the only point where a refusal costs
   * nothing, so the editor can say "pick another model" while the working copy is
   * still untouched.
   * @param sessionId - Session whose model decides.
   * @param entries - attachments about to be resent, each with a `type`.
   * @throws {RouteError} with `image-unsupported` when the model takes no images.
   */
  async function assertModelAcceptsImages(sessionId, entries) {
    if (!entries.some((entry) => entry.type === 'image')) return
    const agents = ctx.get('agents')
    const llm = ctx.get('llm')
    if (agents === undefined || llm === undefined) return
    let current
    try {
      const agent = agents.get(sessionId)
      current = agent === undefined || agent === null ? undefined : agent.model?.current?.()
    } catch {
      // An unreadable selection is not a refusal: admission still has the last word.
      return
    }
    if (current === undefined || current === null) return
    try {
      const model = await llm.resolveModelInfo(current.provider, current.model)
      if (model.inputModalities !== undefined && !model.inputModalities.includes('image')) {
        throw new RouteError(400, `model "${String(current.model)}" does not accept images`, 'image-unsupported')
      }
    } catch (error) {
      if (error instanceof RouteError) throw error
      ctx.logger.warn(`rewind: cannot resolve model capabilities of ${sessionId}: ${String(error)}`)
    }
  }

  /**
   * Describe what rolling the working copy back to before one turn would do.
   * @param sessionId - session identity.
   * @param events - its event log.
   * @param header - its header.
   * @param turn - folded turn being edited.
   * @param logTurn - that turn's log number.
   * @returns preview payload.
   */
  async function preview(sessionId, events, header, turn, logTurn) {
    // The store reads `index.json` asynchronously but answers label questions
    // synchronously, so a request arriving right after the Host started would
    // otherwise see no labels at all and report `no-snapshot` for a snapshot
    // that exists.
    await snapshots.ready()
    const { label, tree, stale } = labelState(sessionId, logTurn)
    // The message's own durable references: the editor shows them, and the resend
    // re-stages exactly the ones the user kept. They travel with every answer,
    // including the refusals, because the message is resent anyway.
    const attachments = attachmentRefs(turn.userEvent?.data?.content)
    if (stale) {
      return {
        turn: logTurn,
        restorable: false,
        files: [],
        foreign: [],
        attributable: false,
        attachments,
        reasonCode: 'stale-snapshot',
        reason: `the snapshot for this turn was taken after it ran, so it holds the work being replaced`,
      }
    }
    if (tree === null) {
      return {
        turn: logTurn,
        restorable: false,
        files: [],
        foreign: [],
        attributable: false,
        attachments,
        reasonCode: 'no-snapshot',
        reason: 'no snapshot for this turn (the session started before the plugin was installed, or the directory is not a git repository)',
      }
    }
    const session = ctx.sessions.get(sessionId)
    const attached = await snapshots.attach(sessionId, cwdOf(ctx, session, events, header))
    if (!attached) {
      return {
        turn: logTurn,
        restorable: false,
        files: [],
        foreign: [],
        attributable: false,
        attachments,
        reasonCode: 'not-a-repository',
        reason: 'the working directory is not a git repository',
      }
    }
    let diff
    try {
      diff = await snapshots.changes(sessionId, label)
    } catch (error) {
      throw new RouteError(409, `cannot compare the working copy with the snapshot: ${String(error)}`, 'compare-failed')
    }
    // Who wrote what comes from the log, not from the diff: the same difference
    // is produced by the agent's edit and by the user's own uncommitted work.
    const root = await snapshots.rootOf(sessionId)
    const split = root === null
      ? { files: diff, foreign: [], attributable: false, paths: null }
      : attribute(diff, events, logTurn, root)
    return {
      turn: logTurn,
      restorable: true,
      files: split.files,
      foreign: split.foreign,
      attributable: split.attributable,
      attachments,
      reason: null,
    }
  }

  const route = {
    path: ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    /**
     * Dispatch one rewind request.
     * @param request - inbound Fetch request.
     * @returns the JSON answer.
     */
    fetch: async (request) => {
      try {
        const body = await readJson(request)
        const sessionId = sessionIdOf(body)
        const action = body.action
        const { session, events, header } = await readSessionEvents(sessionId)

        if (action === 'preview') {
          const { turn, logTurn } = locateTurn(events, body)
          return json(await preview(sessionId, events, header, turn, logTurn))
        }

        if (action === 'plan') {
          const blockIndex = body.blockIndex
          const text = body.text
          if (typeof text !== 'string') throw new RouteError(400, 'text is required', 'bad-request')
          let plan
          try {
            plan = typeof blockIndex === 'number'
              ? planEdit(events, { eventSeq: body.eventSeq, blockIndex, text })
              : planRetry(events, { turn: body.turn })
          } catch (error) {
            if (error instanceof TurnPlanError) throw new RouteError(400, error.message, error.code)
            throw error
          }
          // `plan.content` still carries durable references, so it is split instead
          // of sent: a prompt accepts only text and upload receipts.
          const split = promptParts(plan.content)
          // The editor sends back what it kept and what it added, in the order it
          // shows them, so a detached file is not resent. Without the list the
          // whole logged message travels, which is what a retry wants.
          const planned = attachmentPlan(split.attachments, body.attachments)
          const staged = await stageAttachments(sessionId, planned.steps)
          const content = assemblePrompt(split.text, staged.receipts)
          const dropped = planned.dropped + split.ignored + staged.dropped
          // The Host refuses a prompt with neither text nor an attachment
          // (`hasPromptContent`), so reject it here — before the rollback —
          // rather than after the files have already been rewritten.
          if (!content.some((part) => part.type !== 'text' || part.text.trim().length > 0)) {
            throw new RouteError(
              400,
              dropped > 0 ? 'the attachments could not be carried over, and there is no text' : 'the message needs some text to send',
              'empty-text',
            )
          }
          return json({
            turn: plan.turn,
            content,
            droppedAttachments: dropped,
            // What actually travels: the editor marks the rest as not sent.
            attachments: staged.kept.map((item) => ({ kind: item.type, attachment: item.attachment })),
            text: plan.text,
          })
        }

        if (action === 'restore') {
          const { turn, logTurn } = locateTurn(events, body)
          // Same reason as in `preview`: resolve the label only after the store
          // has read its state, or a fresh Host would refuse a valid restore.
          await snapshots.ready()
          const { label, tree, stale } = labelState(sessionId, logTurn)
          if (tree === null || stale) {
            // `stale` is a refusal, not a no-op: this label was captured after
            // the turn ran, so restoring it would delete the user's post-turn
            // work while pretending to undo the turn. The browser half already
            // stops the send when the preview said `restorable: false`, so this
            // guard only has to hold for a request that skipped the preview.
            return json({ restored: false, files: [], turn: logTurn, safety: null, reasonCode: stale ? 'stale-snapshot' : 'no-snapshot' })
          }
          const session2 = ctx.sessions.get(sessionId)
          const attached = await snapshots.attach(sessionId, cwdOf(ctx, session2, events, header))
          if (!attached) {
            return json({ restored: false, files: [], turn: logTurn, safety: null })
          }
          // The safety snapshot is the only thing that makes this reversible:
          // it captures the working copy as it is right now, before the restore.
          let safety = null
          try {
            safety = `safety:${new Date().toISOString().replace(/[:.]/g, '-')}`
            await snapshots.snapshot(sessionId, safety)
          } catch (error) {
            throw new RouteError(409, `cannot take a safety snapshot: ${String(error)}`, 'safety-failed')
          }
          // Narrow the rollback to the files the replaced range wrote — this turn
          // and every turn after it, since the edit removes them from the chat.
          // Without the split a rollback would take every difference from the
          // snapshot, including the user's own uncommitted work. The store
          // re-reads the working copy and keeps itself to these paths, so a diff
          // that moved since the preview cannot drag extra files in.
          let only
          try {
            const current = await snapshots.changes(sessionId, label)
            const root = await snapshots.rootOf(sessionId)
            only = root === null ? undefined : attribute(current, events, logTurn, root).paths ?? undefined
          } catch (error) {
            // Without a trustworthy split the whole diff would be restored, which
            // is exactly the destructive answer this change exists to avoid.
            throw new RouteError(409, `cannot compare the working copy with the snapshot: ${String(error)}`, 'compare-failed')
          }
          let files
          try {
            files = await snapshots.restore(sessionId, label, only)
          } catch (error) {
            throw new RouteError(409, `restore failed: ${String(error)}`, error instanceof SnapshotError ? error.code : 'restore-failed')
          }
          ctx.logger.info(`rewind: restored ${files.length} file(s) of ${sessionId} to before turn ${logTurn}`)
          return json({ restored: true, files, turn: logTurn, safety })
        }

        throw new RouteError(400, `unknown action ${String(action)}`, 'unknown-action')
      } catch (error) {
        if (error instanceof RouteError) return json({ error: error.message, code: error.code }, error.status)
        const code = error instanceof SnapshotError ? error.code : 'failed'
        const message = error instanceof SnapshotError ? error.message : String(error)
        ctx.logger.warn(`rewind: request failed: ${message}`)
        return json({ error: message, code }, 409)
      }
    },
  }

  ctx.effect(() => ctx.connection.fetch.register(route), 'rewind: snapshot route')

  ctx.effect(() => async () => {
    await snapshots.close()
  }, 'rewind: snapshot store')
}
