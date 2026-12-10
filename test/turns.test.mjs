/**
 * Tests for the pure turn fold, written against the real log shape: the
 * message lives directly in `data`, `surfaceOp` sits on the envelope, and the
 * first line of a stored log is a `session` header with no `seq`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  TurnPlanError,
  assemblePrompt,
  finishedTurnWatermark,
  foldTurns,
  openTurnAfter,
  planEdit,
  planRetry,
  promptParts,
  replaceTextBlock,
  textBlockIndex,
  turnPaths,
  userText,
} from '../turns.js'

let ids = 0

/** First stored line of a session log: a header without a sequence number. */
const header = () => ({ type: 'session', version: 4, id: `session-${++ids}`, cwd: '/work' })

const start = (turn) => ({ type: 'turn/start', data: { turn } })

const end = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } })

/** One `user/message` event; `source` may be a kind string or a whole object. */
const message = (source, content) => ({
  type: 'user/message',
  surfaceOp: 'append',
  data: {
    id: `message-${++ids}`,
    role: 'user',
    content,
    source: typeof source === 'string' ? { kind: source } : source,
  },
})

const prompt = (text) => message('user', [{ type: 'text', text }])

/**
 * Assign contiguous sequence numbers the way a session log does, leaving the
 * header line unnumbered.
 * @param {object[]} entries - events in log order, header included.
 * @returns the same events with `seq` and `time` filled in.
 */
function withSeq(entries) {
  let next = 0
  return entries.map((entry) => {
    if (entry.type === 'session' && entry.seq === undefined) return entry
    const seq = next
    next += 1
    return { ...entry, seq, time: 1_795_000_000_000 + seq }
  })
}

/** Recursively freeze an event log, so any in-place edit throws. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner)
    Object.freeze(value)
  }
  return value
}

/** Two finished turns with a context insertion and an image in the second. */
function twoTurns() {
  return withSeq([
    header(),
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    start(1),
    message('agent-instructions', [{ type: 'text', text: 'rules' }]),
    prompt('first question'),
    end(1),
    start(2),
    message('working-directory', [{ type: 'text', text: '/work' }]),
    message('user', [{ type: 'image', attachment: { id: 'a1' } }, { type: 'text', text: 'second question' }]),
    end(2),
  ])
}

/** Sequence number of the first event matching a predicate. */
function seqOf(events, predicate) {
  return events.find(predicate).seq
}

test('foldTurns returns finished turns with their prompts', () => {
  const events = twoTurns()
  const turns = foldTurns(events)

  assert.equal(turns.length, 2)
  assert.deepEqual(turns.map((turn) => turn.turn), [1, 2])
  assert.deepEqual(turns.map((turn) => turn.endSeq !== null), [true, true])
  assert.equal(turns[0].prompt[0].text, 'first question')
  assert.equal(turns[1].prompt[1].text, 'second question')
  assert.equal(turns[1].prompt.length, 2)

  for (const turn of turns) {
    const startSeq = seqOf(events, (event) => event.type === 'turn/start' && event.data.turn === turn.turn)
    assert.equal(turn.startSeq, startSeq)
    assert.ok(turn.userSeq > turn.startSeq)
    assert.equal(turn.userEvent.seq, turn.userSeq)
    assert.equal(turn.userEvent.data.source.kind, 'user')
  }
})

test('foldTurns keeps a turn with no turn/end open', () => {
  const events = withSeq([header(), start(1), prompt('only question')])
  const [turn] = foldTurns(events)

  assert.equal(turn.endSeq, null)
  assert.equal(turn.userSeq, events[2].seq)
})

test('a second turn/start closes the window of an unterminated turn', () => {
  const events = withSeq([header(), start(1), prompt('first'), start(2), prompt('second'), end(2)])
  const turns = foldTurns(events)

  assert.equal(turns.length, 2)
  assert.equal(turns[0].endSeq, null)
  assert.equal(turns[0].prompt[0].text, 'first')
  assert.equal(turns[1].prompt[0].text, 'second')
  assert.equal(turns[1].endSeq, events.at(-1).seq)
})

test('only the first user message of a turn opens it', () => {
  const events = withSeq([
    header(),
    start(1),
    prompt('first'),
    { type: 'step/start', data: { turn: 1, step: 1 } },
    prompt('steering message'),
    end(1),
  ])
  const [turn] = foldTurns(events)

  assert.equal(turn.prompt[0].text, 'first')
  assert.equal(turn.userSeq, events[2].seq)
})

test('turns opened by runtime insertions are skipped but keep their position', () => {
  const events = withSeq([
    header(),
    start(1),
    message('runtime-context', [{ type: 'text', text: 'context' }]),
    message('time-context', [{ type: 'text', text: 'now' }]),
    end(1),
    start(2),
    prompt('real question'),
    end(2),
  ])
  const turns = foldTurns(events)

  assert.equal(turns.length, 1)
  assert.equal(turns[0].turn, 2)
  assert.equal(turns[0].prompt[0].text, 'real question')
})

test('retry continuations and empty messages never open a turn', () => {
  const events = withSeq([
    header(),
    start(1),
    message('retry', []),
    end(1),
    start(2),
    message('user', []),
    end(2),
    start(3),
    prompt('kept'),
    end(3),
  ])
  const turns = foldTurns(events)

  assert.equal(turns.length, 1)
  assert.equal(turns[0].turn, 3)
  assert.equal(turns[0].prompt[0].text, 'kept')
})

test('foldTurns leaves the log untouched and accepts a frozen log', () => {
  const events = deepFreeze(twoTurns())
  const before = structuredClone(events)
  const turns = foldTurns(events)

  assert.equal(turns.length, 2)
  assert.deepEqual(events, before)
})

test('foldTurns rejects a non-array log', () => {
  assert.throws(() => foldTurns(null), TypeError)
})

test('planEdit replaces the text block of a later turn', () => {
  const events = twoTurns()
  const target = events.find((event) => event.type === 'user/message' && event.data.content[1]?.text === 'second question')
  const plan = planEdit(events, { eventSeq: target.seq, blockIndex: 1, text: 'edited' })

  assert.equal(plan.turn, 2)
  assert.equal(plan.userSeq, target.seq)
  assert.equal(plan.text, 'edited')
  assert.deepEqual(plan.content[0], { type: 'image', attachment: { id: 'a1' } })
  assert.deepEqual(plan.content[1], { type: 'text', text: 'edited' })
  // The log still holds the original text.
  assert.equal(events.find((event) => event.seq === target.seq).data.content[1].text, 'second question')
})

test('planEdit keeps an unchanged text valid', () => {
  const events = withSeq([header(), start(1), prompt('same'), end(1)])
  const plan = planEdit(events, { eventSeq: events[2].seq, blockIndex: 0, text: 'same' })

  assert.equal(plan.text, 'same')
  assert.deepEqual(plan.content, [{ type: 'text', text: 'same' }])
})

test('planEdit rejects a non-text block', () => {
  const events = twoTurns()
  const target = events.find((event) => event.type === 'user/message' && event.data.content.length === 2)

  assert.throws(
    () => planEdit(events, { eventSeq: target.seq, blockIndex: 0, text: 'nope' }),
    (error) => error instanceof TurnPlanError && error.code === 'not-text-block',
  )
  assert.throws(
    () => planEdit(events, { eventSeq: target.seq, blockIndex: 5, text: 'nope' }),
    (error) => error instanceof TurnPlanError && error.code === 'not-text-block',
  )
})

test('planEdit rejects a message that does not open a turn', () => {
  const events = withSeq([
    header(),
    start(1),
    message('retry', [{ type: 'text', text: 'again' }]),
    message('agent-message', [{ type: 'text', text: 'relayed' }]),
    prompt('mine'),
    end(1),
  ])
  const retry = events.find((event) => event.data?.source?.kind === 'retry')
  const relayed = events.find((event) => event.data?.source?.kind === 'agent-message')

  for (const event of [retry, relayed]) {
    assert.throws(
      () => planEdit(events, { eventSeq: event.seq, blockIndex: 0, text: 'x' }),
      (error) => error instanceof TurnPlanError && error.code === 'not-user-message',
    )
  }
  // A structural event is not a message at all.
  assert.throws(
    () => planEdit(events, { eventSeq: events[1].seq, blockIndex: 0, text: 'x' }),
    (error) => error instanceof TurnPlanError && error.code === 'not-user-message',
  )
})

test('planEdit rejects a real user message that opens no turn', () => {
  // A steering message sent while turn 1 was already running: the user wrote
  // it, but no turn starts at it, so there is nothing to reopen.
  const events = withSeq([
    header(),
    start(1),
    prompt('first'),
    { type: 'step/start', data: { turn: 1, step: 1 } },
    prompt('steering message'),
    end(1),
  ])

  assert.throws(
    () => planEdit(events, { eventSeq: events[4].seq, blockIndex: 0, text: 'x' }),
    (error) => error instanceof TurnPlanError && error.code === 'no-such-turn',
  )
})

test('planEdit rejects an unknown event seq', () => {
  const events = twoTurns()

  assert.throws(
    () => planEdit(events, { eventSeq: 9999, blockIndex: 0, text: 'x' }),
    (error) => error instanceof TurnPlanError && error.code === 'no-such-event',
  )
})

test('planEdit rejects a turn that is still running', () => {
  const events = withSeq([header(), start(1), prompt('running')])

  assert.throws(
    () => planEdit(events, { eventSeq: events[2].seq, blockIndex: 0, text: 'x' }),
    (error) => error instanceof TurnPlanError && error.code === 'turn-open',
  )
})

test('planRetry copies the original prompt of a turn', () => {
  const events = twoTurns()
  const plan = planRetry(events, { turn: 1 })

  assert.equal(plan.turn, 1)
  assert.equal(plan.text, 'first question')
  assert.deepEqual(plan.content, [{ type: 'text', text: 'first question' }])

  // The returned content is a copy: prompt() must not be able to reach the log.
  plan.content.push({ type: 'text', text: 'extra' })
  assert.equal(events.find((event) => event.type === 'user/message').data.content.length, 1)
})

test('foldTurns numbers turns by position, plans use the number in the log', () => {
  // A seeded child continues its parent's numbering, so position and recorded
  // number diverge: the fold reports positions, the browser addresses turns by
  // the number shown in the chat.
  const events = withSeq([header(), start(7), prompt('seventh'), end(7), start(8), prompt('eighth'), end(8)])
  const turns = foldTurns(events)

  assert.deepEqual(turns.map((turn) => turn.turn), [1, 2])
  assert.deepEqual(turns.map((turn) => turn.logTurn), [7, 8])
  assert.equal(planRetry(events, { turn: 7 }).turn, 7)
  assert.equal(planRetry(events, { turn: 8 }).turn, 8)
  assert.equal(planEdit(events, { eventSeq: turns[1].userSeq, blockIndex: 0, text: 'x' }).turn, 8)
  // The positional number is not a turn the browser could have named.
  assert.throws(
    () => planRetry(events, { turn: 1 }),
    (error) => error instanceof TurnPlanError && error.code === 'no-such-turn',
  )
})

test('foldTurns falls back to the position when a start records no number', () => {
  const events = withSeq([header(), { type: 'turn/start', data: {} }, prompt('q'), end(1)])
  const [turn] = foldTurns(events)

  assert.equal(turn.turn, 1)
  assert.equal(turn.logTurn, 1)
  assert.equal(planRetry(events, { turn: 1 }).text, 'q')
})

test('foldTurns reads the recorded turn from the event, not the array index', () => {
  // A stored log is an array of events, not a dense seq-indexed table: after a
  // cut or a filter the array position and the seq diverge. The recorded turn
  // has to come from the `turn/start` event itself.
  const shifted = withSeq([header(), start(5), prompt('q'), end(5)]).map((event) => (
    event.seq === undefined ? event : { ...event, seq: event.seq + 40 }
  ))
  const [turn] = foldTurns(shifted)

  assert.equal(turn.startSeq, 40)
  assert.equal(turn.logTurn, 5)
  assert.equal(planRetry(shifted, { turn: 5 }).text, 'q')
  assert.throws(
    () => planRetry(shifted, { turn: 45 }),
    (error) => error instanceof TurnPlanError && error.code === 'no-such-turn',
  )
})

test('planRetry addresses turns by the number recorded in the log', () => {
  // A seeded child continues its parent numbering, so positions and recorded
  // numbers diverge.
  const events = withSeq([header(), start(7), prompt('seventh'), end(7), start(8), prompt('eighth'), end(8)])

  assert.equal(planRetry(events, { turn: 8 }).text, 'eighth')
  assert.equal(planRetry(events, { turn: 7 }).text, 'seventh')
  assert.throws(
    () => planRetry(events, { turn: 9 }),
    (error) => error instanceof TurnPlanError && error.code === 'no-such-turn',
  )
})

test('planRetry rejects an open turn', () => {
  const events = withSeq([header(), start(1), prompt('running')])

  assert.throws(
    () => planRetry(events, { turn: 1 }),
    (error) => error instanceof TurnPlanError && error.code === 'turn-open',
  )
})

test('userText joins every text block and rejects everything else', () => {
  const events = withSeq([
    header(),
    start(1),
    message('user', [{ type: 'file', path: '/a.txt' }, { type: 'text', text: 'with file' }]),
    message('runtime-context', [{ type: 'text', text: 'context' }]),
    message('user', [{ type: 'image', attachment: { id: 'a1' } }]),
    end(1),
  ])

  assert.equal(userText(events[2]), 'with file')
  assert.throws(
    () => userText(events[3]),
    (error) => error instanceof TurnPlanError && error.code === 'not-user-message',
  )
  assert.throws(
    () => userText(events[4]),
    (error) => error instanceof TurnPlanError && error.code === 'not-text-block',
  )
  assert.throws(
    () => userText(events[1]),
    (error) => error instanceof TurnPlanError && error.code === 'not-user-message',
  )
})

test('userText joins a prompt split into several text blocks', () => {
  // The chat can send the prompt and a follow-up note as two blocks of one
  // message; the editor must show both, or a retry would resend less than the
  // user saw.
  const events = withSeq([
    header(),
    start(1),
    message('user', [
      { type: 'text', text: 'first part' },
      { type: 'image', attachment: { id: 'a1' } },
      { type: 'text', text: ' second part' },
    ]),
    end(1),
  ])

  assert.equal(userText(events[2]), 'first part second part')
})

test('textBlockIndex finds the first text block', () => {
  assert.equal(textBlockIndex([{ type: 'image' }, { type: 'text', text: 'x' }]), 1)
  assert.equal(textBlockIndex([{ type: 'text', text: 'x' }]), 0)
  assert.equal(textBlockIndex([{ type: 'image' }]), -1)
  assert.equal(textBlockIndex([]), -1)
  assert.equal(textBlockIndex(undefined), -1)
  // A malformed text block without a string is not editable.
  assert.equal(textBlockIndex([{ type: 'text', text: 42 }]), -1)
})

test('replaceTextBlock preserves the other blocks and the input array', () => {
  const content = [{ type: 'image', attachment: { id: 'a1' } }, { type: 'text', text: 'old' }]
  const next = replaceTextBlock(content, 1, 'new')

  assert.notEqual(next, content)
  assert.deepEqual(next, [{ type: 'image', attachment: { id: 'a1' } }, { type: 'text', text: 'new' }])
  assert.equal(content[1].text, 'old')
  assert.equal(next[0], content[0])
})

test('replaceTextBlock rejects a block that is not text', () => {
  const content = [{ type: 'image' }, { type: 'text', text: 'x' }]

  for (const blockIndex of [0, 2, -1, 1.5]) {
    assert.throws(
      () => replaceTextBlock(content, blockIndex, 'y'),
      (error) => error instanceof TurnPlanError && error.code === 'not-text-block',
    )
  }
  assert.throws(() => replaceTextBlock(content, 1, null), TypeError)
  assert.throws(() => replaceTextBlock(null, 0, 'y'), TypeError)
})

test('TurnPlanError carries the documented code', () => {
  const error = new TurnPlanError('no-such-turn', 'нет такого хода')

  assert.ok(error instanceof Error)
  assert.equal(error.name, 'TurnPlanError')
  assert.equal(error.code, 'no-such-turn')
  assert.equal(error.message, 'нет такого хода')
})

test('promptParts keeps the text and hands the attachment references back', () => {
  const content = [
    { type: 'image', attachment: { attachmentId: 'a1' } },
    { type: 'text', text: 'first' },
    { type: 'file', attachment: { attachmentId: 'f1' } },
    { type: 'text', text: 'second' },
  ]
  const { text, attachments, ignored } = promptParts(content)

  // Text survives in order; a durable reference cannot become a prompt part,
  // because `prompt()` accepts bytes or a fresh receipt id, never an attachment,
  // so the references travel separately for the Host to stage again.
  assert.deepEqual(text, [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }])
  assert.deepEqual(attachments, [
    { type: 'image', attachment: { attachmentId: 'a1' } },
    { type: 'file', attachment: { attachmentId: 'f1' } },
  ])
  assert.equal(ignored, 0)
  assert.equal(content.length, 4)
})

test('promptParts counts blocks it does not know as ignored, not as attachments', () => {
  const { text, attachments, ignored } = promptParts([{ type: 'annotation', id: 'x' }, { type: 'text', text: 'only' }])

  // An unknown block is not an attachment, so it is not offered for restaging,
  // but it also is not carried: the count drives the user-facing warning.
  assert.deepEqual(text, [{ type: 'text', text: 'only' }])
  assert.deepEqual(attachments, [])
  assert.equal(ignored, 1)
})

test('promptParts offers an attachment-only message for restaging', () => {
  const { text, attachments, ignored } = promptParts([{ type: 'image', attachment: { attachmentId: 'a1' } }])

  // The route turns an empty result into a 400 only when nothing travels: an
  // attachment alone is a valid prompt.
  assert.deepEqual(text, [])
  assert.equal(attachments.length, 1)
  assert.equal(ignored, 0)
  assert.deepEqual(promptParts(undefined), { text: [], attachments: [], ignored: 0 })
  assert.deepEqual(promptParts(null), { text: [], attachments: [], ignored: 0 })
})

test('assemblePrompt puts the staged attachments before the text', () => {
  const text = [{ type: 'text', text: 'edited question' }]
  const receipts = [
    { type: 'file', receiptId: 'r1' },
    { type: 'file', receiptId: 'r2' },
  ]

  // The shipped composer sends `[...uploaded, ...text]`, so a resent message
  // reads like a freshly typed one instead of inheriting the log's order.
  assert.deepEqual(assemblePrompt(text, receipts), [
    { type: 'file', receiptId: 'r1' },
    { type: 'file', receiptId: 'r2' },
    { type: 'text', text: 'edited question' },
  ])
  assert.deepEqual(assemblePrompt(text, []), text)
  assert.deepEqual(assemblePrompt([], receipts), receipts)
  assert.deepEqual(assemblePrompt(undefined, undefined), [])
})

test('finishedTurnWatermark counts only turns that already ended', () => {
  // Two finished turns: a baseline taken now holds their work, so it is only a
  // valid state for turn 3 onward.
  assert.equal(finishedTurnWatermark(twoTurns()), 2)

  // The turn is still running, so nothing has been finished yet: a baseline
  // taken here is the genuine state before turn 1.
  const fresh = withSeq([header(), start(1)])
  assert.equal(finishedTurnWatermark(fresh), 0)

  // A log cut inside turn 3 keeps the count at the last finished turn.
  const cut = withSeq([header(), start(1), prompt('q1'), end(1), start(2), prompt('q2'), end(2), start(3)])
  assert.equal(finishedTurnWatermark(cut), 2)

  assert.equal(finishedTurnWatermark([]), 0)
})

test('finishedTurnWatermark falls back to the position when a turn records no number', () => {
  const events = withSeq([header(), start(1), prompt('q1'), end(1), { type: 'turn/start', data: {} }, prompt('q2'), end(2)])

  // The label written for that turn uses the position too, so both sides of the
  // comparison stay in the same numbering scheme.
  assert.equal(finishedTurnWatermark(events), 2)
})

test('a message queued during the previous turn no longer blocks the edit', () => {
  // The resend goes into the Session own queue, so a message queued earlier is
  // simply history: the plan accepts the turn and the new text is appended after
  // everything the log already holds.
  const events = withSeq([
    header(),
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    start(1),
    prompt('first'),
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: 'queued-3', role: 'user', content: [{ type: 'text', text: 'queued 3' }], source: { kind: 'user' } }] } },
    end(1),
    start(2),
    { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    prompt('second'),
    end(2),
  ])
  const turns = foldTurns(events)
  const [first, second] = events.filter((event) => event.type === 'user/message')

  assert.equal(turns.length, 2)
  assert.equal(planEdit(events, { eventSeq: second.seq, blockIndex: 0, text: 'x' }).turn, 2)
  assert.equal(planEdit(events, { eventSeq: first.seq, blockIndex: 0, text: 'x' }).turn, 1)
  assert.equal(planRetry(events, { turn: 2 }).text, 'second')
})

test('a plan carries no cut point, because the send stays in the chat', () => {
  // The route used to hand the browser a boundary for a seeded child session.
  // Nothing consumes it now, and a stray field would invite that path back.
  const events = withSeq([header(), start(1), prompt('only'), end(1)])
  const plan = planEdit(events, { eventSeq: events[2].seq, blockIndex: 0, text: 'edited' })

  assert.equal(Object.hasOwn(plan, 'boundary'), false)
  assert.deepEqual(Object.keys(plan).sort(), ['content', 'text', 'turn', 'userSeq'])
  assert.equal(Object.hasOwn(planRetry(events, { turn: 1 }), 'boundary'), false)
  // The original message is untouched in the log.
  assert.equal(events[2].data.content[0].text, 'only')
})


let calls = 0

/**
 * One `tool/call` together with the `tool/result` that answers it.
 *
 * The two share a call id in the real log and the fold links them by it, so the
 * fixture builds them as a pair instead of letting a test hand-write ids.
 * @param {number} turn - turn the call belongs to.
 * @param {string} name - tool name.
 * @param {object} args - arguments as the model passed them.
 * @param {{ meta?: object, failed?: boolean }} [outcome] - what the tool reported.
 * @returns {object[]} the call and its result, in log order.
 */
function toolCall(turn, name, args, outcome = {}) {
  const callId = `call-${++calls}`
  const head = {
    type: 'tool/call',
    data: { turn, step: 1, callId, name, arguments: JSON.stringify(args) },
  }
  if (outcome.failed === true) {
    return [head, { type: 'tool/result', data: { turn, step: 1, error: { message: 'boom' }, message: { toolCallId: callId, isError: true } } }]
  }
  const meta = outcome.meta
  return [head, {
    type: 'tool/result',
    data: { turn, step: 1, message: { toolCallId: callId, isError: false }, ...(meta === undefined ? {} : { meta }) },
  }]
}

/** Successful `edit` of one absolute path, as the Host reports it. */
const editOf = (turn, path) => toolCall(turn, 'edit', { file_path: path }, { meta: { operation: 'update', path, diffs: [{ path }] } })

test('openTurnAfter sees a running turn that foldTurns does not list', () => {
  // Ход, открытый задачей по расписанию, не имеет пользовательского сообщения
  // и в списке редактируемых ходов не появляется — но файлы он пишет, поэтому
  // откат под ним начинать нельзя.
  const events = withSeq([
    header(),
    start(1),
    prompt('first'),
    end(1),
    start(2),
    message('schedule', [{ type: 'text', text: 'scheduled work' }]),
  ])

  assert.equal(foldTurns(events).length, 1)
  assert.equal(openTurnAfter(events, events[1].seq), 2)
  // Окно, начатое не позже точки отсчёта, не считается: это сам правимый ход.
  assert.equal(openTurnAfter(events, events[4].seq), null)
  // Лог без открытых ходов отвечает null.
  const closed = withSeq([header(), start(1), prompt('first'), end(1)])
  assert.equal(openTurnAfter(closed, closed[1].seq), null)
  // Окно, перекрытое следующим start (падение, убитый ход), не считается
  // работающим: иначе правка раннего сообщения блокировалась бы навсегда.
  const restarted = withSeq([header(), start(1), prompt('first'), end(1), start(2), start(3)])
  assert.equal(openTurnAfter(restarted, restarted[1].seq), 3)
  const abandoned = withSeq([header(), start(1), prompt('first'), end(1), start(2), start(3), end(3), start(4), end(4)])
  assert.equal(openTurnAfter(abandoned, abandoned[1].seq), null)
})

test('turnPaths covers the replaced range, not just the edited turn', () => {
  const events = withSeq([
    header(),
    start(1),
    prompt('first'),
    ...editOf(1, '/work/a.txt'),
    end(1),
    start(2),
    prompt('second'),
    ...toolCall(2, 'write', { file_path: '/work/b.txt', content: 'hi' }, { meta: { operation: 'create', path: '/work/b.txt', diffs: [{ path: '/work/b.txt' }] } }),
    end(2),
  ])

  // Editing turn 1 replaces turn 2 as well, so the rollback has to cover both
  // files: the state the agent would otherwise start from keeps turn 2's work.
  assert.deepEqual(turnPaths(events, 1), { paths: ['/work/a.txt', '/work/b.txt'], exact: true })
  // The last turn replaces nothing after itself.
  assert.deepEqual(turnPaths(events, 2), { paths: ['/work/b.txt'], exact: true })
  assert.equal(turnPaths(events, 3), null)
  // An explicit upper bound narrows the range back to the turns asked for.
  assert.deepEqual(turnPaths(events, 1, 1), { paths: ['/work/a.txt'], exact: true })
  assert.deepEqual(turnPaths(events, 1, 2), { paths: ['/work/a.txt', '/work/b.txt'], exact: true })
  // A range that starts later never reaches back into an earlier turn.
  assert.deepEqual(turnPaths(events, 2, 2), { paths: ['/work/b.txt'], exact: true })
})

test('turnPaths falls back to the arguments when the result names no path', () => {
  const events = withSeq([
    header(),
    start(1),
    prompt('question'),
    ...toolCall(1, 'edit', { file_path: '/work/a.txt', new_string: 'y' }, { meta: { operation: 'update' } }),
  ])

  assert.deepEqual(turnPaths(events, 1), { paths: ['/work/a.txt'], exact: true })
})

test('turnPaths accepts the nested and bare path shapes older calls use', () => {
  const nested = withSeq([
    header(),
    start(1),
    prompt('question'),
    ...toolCall(1, 'edit', { arguments: { file_path: '/work/nested.txt' } }, { meta: { operation: 'update' } }),
  ])
  const bare = withSeq([
    header(),
    start(1),
    prompt('question'),
    ...toolCall(1, 'write', { path: '/work/bare.txt', content: 'hi' }, { meta: { operation: 'create' } }),
  ])

  assert.deepEqual(turnPaths(nested, 1), { paths: ['/work/nested.txt'], exact: true })
  assert.deepEqual(turnPaths(bare, 1), { paths: ['/work/bare.txt'], exact: true })
})

test('turnPaths ignores a failed write and a read that reports a path', () => {
  // Неудачная запись ничего не изменила, а `read` тоже отдаёт `meta.path`:
  // прочитанный файл не становится правкой хода.
  const events = withSeq([
    header(),
    start(1),
    prompt('question'),
    ...toolCall(1, 'edit', { file_path: '/work/a.txt' }, { failed: true }),
    ...toolCall(1, 'read', { file_path: '/work/b.txt' }, { meta: { path: '/work/b.txt', offset: 0, lines: 3 } }),
  ])

  assert.deepEqual(turnPaths(events, 1), { paths: [], exact: true })
})

test('turnPaths refuses to narrow when a tool could write unnamed files', () => {
  // `bash` может править что угодно и не называет путей: такой ход целиком
  // считается работой агента, иначе откат оставил бы половину правок на диске.
  const events = withSeq([
    header(),
    start(1),
    prompt('question'),
    ...toolCall(1, 'bash', { command: 'make' }, { meta: { exitCode: 0 } }),
    ...editOf(1, '/work/a.txt'),
  ])

  assert.deepEqual(turnPaths(events, 1), { paths: ['/work/a.txt'], exact: false })
})

test('turnPaths refuses to narrow when a write never reported back', () => {
  const events = withSeq([
    header(),
    start(1),
    prompt('question'),
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'unanswered', name: 'write', arguments: '{"file_path":"/work/a.txt","content":"hi"}' } },
  ])

  assert.deepEqual(turnPaths(events, 1), { paths: [], exact: false })
})

test('turnPaths answers for an open turn with the calls it can already see', () => {
  const events = withSeq([
    header(),
    start(1),
    prompt('question'),
    ...editOf(1, '/work/a.txt'),
    // Second call with no result yet: the turn is still running.
    { type: 'tool/call', data: { turn: 1, step: 2, callId: 'pending', name: 'write', arguments: '{"file_path":"/work/b.txt","content":"hi"}' } },
  ])

  assert.deepEqual(turnPaths(events, 1), { paths: ['/work/a.txt'], exact: false })
})

test('turnPaths reads the recorded turn number, not the position', () => {
  const events = withSeq([
    header(),
    start(7),
    prompt('question'),
    ...editOf(7, '/work/a.txt'),
  ])

  assert.deepEqual(turnPaths(events, 7), { paths: ['/work/a.txt'], exact: true })
  assert.equal(turnPaths(events, 1), null)
})

