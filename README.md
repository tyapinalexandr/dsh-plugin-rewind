# Message rewind

English | [Русский](README.ru.md) | [中文](README.zh.md)

`@local/dsh-plugin-rewind` is a plugin for the DeepSeek Harness web interface.
Under a past message of the user, an **Edit message** action appears. Sending
the edit returns the working-copy files to the state they were in before that
turn, and sends the corrected text into the same chat: the new answer opens as
the next turn in that same place, and the old rows stop being shown.

## What it does

- The **Edit message** action is on every message that you wrote yourself, that
  opened a finished turn, and that has a text part. A message made only of
  attachments is not edited: there is nothing in it to replace. The editor shows
  the attachments of the edited message and lets you remove them or add your own.
- While the draft is open, the plugin shows a non-destructive preview: a list of
  the files the rollback will change (`will be removed`, `will change`,
  `will come back`), and dims everything that came after the edited message.
- **Restore** (and `Esc`) cancels the draft and clears the dimming: the text
  returns to the original, removed attachments are back in place, and added
  files are discarded. The next press of "Edit message" opens the message again,
  as it is recorded in the log. The agent's answer and the file edits never went
  anywhere — they were not deleted.
- **Send** performs the real file rollback and sends the corrected text into the
  current session. The chat stays the same: the new answer arrives higher up the
  feed, and the rows of the edited turn and everything after it stop being shown.
- The **Copy** action copies the message text.

The plugin has no settings: it is enabled by the `rewind` line and works at once.
The interface strings are in Russian and English.

## Installation

The supported version is `engines.dsh: ^0.3.0-rc.1` (checked on 0.3.0-rc.4).
Installing on another version may be blocked by the manifest check.

The plugin is installed as an ordinary bundle, with an absolute path to the
directory:

```text
plugin_manager({ action: "install_bundle", target: "/absolute/path/to/dsh-plugin-rewind" })
```

The same from the interface: **Settings → Plugins → Add plugin**, and give the
absolute path to this directory. After installation a `rewind` row appears in
the plugin list; it is enabled, and no restart is needed.

Snapshots are taken starting with the first session after installation, so open
a new chat to check that it works: chats started earlier have no snapshots.

## How to use

1. Hover over your own message — an action bar appears under the bubble:
   **Copy** and **Edit message**. On the last message the bar is visible without
   hovering, as in the built-in interface.
2. Press **Edit message**. Under the message a field opens with the original
   text, chips for this message's attachments, and an **Attach** button, and
   below that the preview: the heading
   "The working copy goes back to how it was before this message" and a list of
   files. Chat rows starting from the edited message are dimmed.
3. If you change your mind — **Restore** (or `Esc`): the draft is cancelled, the
   dimming is cleared, and nothing is sent to the server. Opening the message
   again, you see its original text and all of its attachments: removals and
   additions from the draft do not survive the cancel.
4. If the edit is right — **Send** (or `Cmd/Ctrl+Enter` in the field). The
   plugin rolls the files back and sends the corrected text into the same chat.
   The agent's answer starts over on the next turn, and the rows of the edited
   turn and of everything that was after it disappear from the feed. `Esc`
   cancels the draft the same way as "Restore".

The field edits only the first text part of the message. If there are several
text parts, a hint about that appears under the field.

**Attachments are carried over.** In the session log, pictures and files are
stored as durable links (`attachment`), while `prompt()` accepts text, fresh
image bytes, or the `receiptId` of a file uploaded just now. So when sending
again the plugin uploads the remaining attachments once more, through the same
service as the composer, and the prompt refers to fresh receipts: the model
receives the file exactly as it would one attached just now. The original
message and its attachments stay untouched in the log.

The editor shows the attachments of the edited message as separate chips, with a
name and a size (a thumbnail for a picture) and a **Remove** button on each. A
removed chip does not go into the resend. A new one can be added in three ways,
as in the composer: the **Attach** button, a paste from the clipboard
(`Cmd/Ctrl+V`), or dragging files into the field. The file is uploaded as soon as
it is chosen, so **Send** waits for the upload to finish rather than sending the
message without the picture.

If an attachment could not be carried over (for example the file disappeared
from storage), the text still goes out, and a line appears under the field:
"Not everything went out: N could not be carried over". If the message had a
picture and the current model does not accept them, the plugin refuses
**before** the file rollback: `400` with the code `image-unsupported`.

The preview shows not "what the agent changed" in a general sense, but
"what the rollback will do now": the difference between the current working copy
and the snapshot from before this turn,
**limited to the files that the turns being replaced edited** — this turn and
every later one, because the edit removes them from the feed. Uncommitted edits
you made by hand, and that are not mentioned by any edit or write of those turns,
do not take part in the rollback: the preview shows them in a separate list,
"Not touched: your own uncommitted changes", and after sending they stay in
place.

If the turn ran commands or tools that can change files without naming them (for
example `bash`), they cannot be separated: then every difference from the
snapshot counts as that turn's work, and the preview says so directly. That
rollback cannot be split; it is more honest to show the extra than to roll
back half the turn.

## What goes to the server, and when

Both halves of the plugin talk over one route: `POST api/rewind`, the body being
JSON with an `action` field. Responses arrive with no cache
(`cache-control: no-store`).

| Action | When | What it does |
| --- | --- | --- |
| `preview` | click **Edit message** | Read only: compares the working copy with the snapshot and returns the file list, the turn number, and the message attachments for the editor. |
| `plan` | click **Send** | Read only: rebuilds the remaining attachments into fresh receipts and assembles `content` for `prompt()`. |
| `restore` | click **Send**, after `plan` | Writes: takes a safety snapshot and returns the files to the turn boundary. |

The browser does the sending, not the route: after `restore` it calls
`session.prompt(content, 'queue')` in the same session through
`sessions.using(sessionId, …)`, without creating new sessions or switching the
window.

While the draft is open, nothing changes in the working copy or in the session.
Everything happens at the moment of **Send**, in this order:

1. `plan` — read only: it reads the live log again and finds the message again
   by `eventSeq` — whether it exists, whether it still opens a turn, and whether
   that turn has finished. The message text in the log is immutable, so there is
   nothing to check against the draft;
2. `restore` — writes the working copy; if it fails, the message is not sent and
   nothing in the chat changes;
3. sending the text into the same session — by the ordinary path of a user
   message;
4. only after the prompt has been accepted do the rows of the edited turn and
   everything that was after it stop being shown.

This order is chosen because the rollback is the only destructive step: it goes
first, so the agent does not work on files that contain the edits being replaced.
Hiding the rows is the last step precisely because it is irreversible for the
eye: if sending fails, the old answer must stay in place.

A request body larger than 256 KB is rejected with `413`.

## Where snapshots are stored

Durable directory `dshPath('data', 'rewind')`, that is `~/.dsh/data/rewind`:

```text
objects/       shared git object store for every repository
index.json     { version: 1, sessions: { [sessionId]: { cwd, root, gitDir, snapshots, archive } } }
scratch/<n>/   temporary index and object directory for one operation
```

A snapshot is a git tree id. Blobs and trees are addressed by content and shared
by every session, so each next turn costs only what changed. Your real
`.git/index` is not written during a snapshot: the plugin works with a copy of
the index in a temporary directory and a separate object directory.

## Limits

The full list is in [docs/DETAIL.md](docs/DETAIL.md). Briefly, what is
noticeable at once:

- only files inside the working copy of a git repository are snapshotted;
  ignored paths (`node_modules`, `.env`, build artifacts) and files outside the
  repository are not rolled back;
- rollback is of whole files, not of separate regions;
- which turn a file belongs to is decided from the log: only successful
  `edit`/`write` calls count. Edits through `bash` (output redirection, `sed -i`,
  code generators) the plugin cannot attribute — such a turn rolls back the
  whole diff against the snapshot, not only its own files;
- if both you and the agent edited a file in the same turn, the rollback returns
  that file as a whole to the snapshot: mixed edits in one file are not split;
- turns made before the plugin was installed have no snapshots — the preview
  will say so, and sending again still works;
- if the directory is not a git repository, files are not rolled back, but
  sending works;
- subagent sessions are not supported;
- attachments are sent again through the upload service: pictures go through the
  same format and size checks as on the first send, so a very large image may
  fail to pass a second time; a file that is no longer in the attachment store
  is not carried over — the line "Not everything went out" says so;
- **the old tail of the dialogue cannot be deleted from the log.** The session
  journal is append-only, and DSH has no truncation API. After sending, the rows
  of the edited turn and of everything after it are hidden only in the browser;
  they remain in the journal itself, and the model still sees them in the
  context. The hiding survives a page reload (the range is remembered per
  session), but it does not survive a localStorage reset and does not carry over
  to other clients;
- the prefix cache on the model provider's side is not rolled back — only the
  session context changes.

## Common errors and what they mean

| Message | Code | Cause | What to do |
| --- | --- | --- | --- |
| "No rollback for this message: the session started before the plugin was installed, or the working directory is not a git repository. The text will still be sent." | `reasonCode: no-snapshot` | The turn has no `baseline` or `turn:<n-1>:after` label; `baseline` does not lie exactly on the turn boundary. | File rollback is impossible; sending works. Start a new chat in a git repository to get snapshots. |
| "The working directory is no longer a git repository, so the files will not be rolled back. The text will still be sent." | `reasonCode: not-a-repository` | The session directory stopped being a git repository, or `.git` was removed. | Put the repository back, or work without rolling files back. |
| "No rollback for this message: the snapshot of the working copy was taken after this turn and contains its edits. Rolling back to it would delete them. The text will still be sent." | `reasonCode: stale-snapshot` | `baseline` was taken when the plugin was installed, when the log already had finished turns, or the label was taken later than the turn itself. | Rollback is forbidden, so those edits are not deleted; sending works. The first turn started after installation rolls back normally. |
| "The snapshot belongs to another working directory, so the files were left alone." | `snapshot-foreign` | The session changed its working directory, and the old labels went to the archive. | Rollback is forbidden, so files of the current repository are not deleted. Return to the previous directory, or edit another turn. |
| "The snapshot objects are gone, so the files were left alone." | `snapshot-corrupt` | The objects were destroyed, for example `git gc --prune=now` after `git commit --amend`. | The rollback did not start, and the working copy is intact. Snapshots of this turn cannot be recovered. |
| "This answer is still being written. Edit the message once the turn finishes." | `turn-running`, `later-turn-running` | The agent's answer is still going, or a later turn has not finished — including one started without a user message (a scheduled task, a forwarded message). | Wait until the turn ends, and try again. |
| "git refused the operation, so the files were left alone." | `git-failed` | A git command ended with an error. One particular case is a "file versus non-empty directory" conflict: the rollback is aborted as a whole. | See the technical text with stderr in the host log; if directories conflict, remove the files that are in the way by hand. |
| "This turn ran commands or tools that can change files without naming them…" | `attributable: false` | The turn has `bash` or another tool whose writes cannot be attributed to a specific path. | This is not an error: the rollback returns every difference from the snapshot. If the working copy has uncommitted work of your own, commit it or save it separately. |
| "git was not found, so the files were not rolled back." | `git-missing` | `git` was not found on `PATH`. | Install git; sending works without it too. |
| "The working copy has too many files to snapshot." / "git did not finish in time, so the files were left alone." | `too-many-files`, `timeout` | The working copy has more than 50,000 files, or one git command did not finish within 30 s. | No snapshot is taken; shrink the tree or check the disk. |
| "The message is too long to send." | `body-too-large` (`413`) | The request body is larger than 256 KB. | This usually means a very long draft; shorten the text. |
| "The plugin could not complete the request." | `failed` | An unexpected error in the host half. | Details are in the host log, on the line `rewind: request failed`. |

## Documentation

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the `api/rewind` route: request bodies,
  responses, error codes, and the order of the browser's actions.
- [docs/INTERNALS.md](docs/INTERNALS.md) — contracts of the modules `turns.js`,
  `snapshots.js`, `index.js`, `client.js`, and the shape of session-log events.
- [docs/CLIENT-SLOTS.md](docs/CLIENT-SLOTS.md) — how the seating in the
  `conversation.chat.node` slot is built, what the component receives, and how
  that was checked.
- [docs/DETAIL.md](docs/DETAIL.md) — the detail page: what the plugin does and
  does not do, events and hooks, the storage policy, the rollback step by step,
  and diagnostics.

## Structure

```text
turns.js      pure functions over the session log: turns, files of the replaced range, the edit plan
snapshots.js  git snapshots of the working copy: attach/snapshot/changes/restore
index.js      host half: the api/rewind route and event subscriptions
client.js     browser half: the bubble overlay, the editor, the preview, and sending
```

The package has no dependencies: the host part uses only `node:*`, and the
browser part takes `react` from the shell. Tests live in `test/` and are run
with `npm test` (`node --test 'test/*.test.mjs'`); there are 88 tests at the
moment.

## Checking in the lab

Changes that touch DSH state (snapshots, file rollback, sending) are checked in
an isolated DeepSeek Harness lab with its own `DSH_HOME`, not in the live
profile. Fake mode is a deterministic model for automated tests; the other mode
uses a real DeepSeek account for a visual check. Automated scenarios require
fake mode and refuse the real one. Fake mode needs no network. Either mode
leaves the working profile's data untouched.

## License

MIT. Copyright (c) 2026 tyapinalexandr.
