// Browser half of @local/dsh-plugin-rewind.
//
// Replaces the shipped renderer of one keyed Chat entry — the durable user
// message bubble — with the same bubble plus an Edit action. Editing is
// non-destructive on purpose: it asks the Host what a rollback would change,
// lists those files, and suppresses (dims) every row the rollback would remove.
// Nothing is written or sent until the user presses Send; until then a
// "Restore" action under the message brings the answer and the file
// changes back into view, because they were never actually gone.
//
// Sending stays inside the open conversation: the files are rolled back and the
// edited text goes into the running Session through the ordinary prompt path,
// so the next answer continues this chat instead of starting a branch of it. The
// log is append-only, so the replaced message and its answer stay in it; the view
// stops drawing those rows instead of pretending they were deleted.
//
// Shadowing is the only way to put controls inside the bubble:
// `conversation.chat.node` is a keyed slot, and an entry with a different
// `priority` legally shadows the shipped one (only the lowest priority renders).
// A slot name admits exactly one declaring entry, and the shipped `user`
// renderer already declares the `conversation.chat.user.before` decoration
// seat. Declaring it again throws `slot "…" is already declared` and cancels
// the whole registration, so this view does not render that seat: third-party
// decorations above a user bubble stay hidden while this shadow is active.
window.__ModuleLoader__.load({
	id: "@local/dsh-plugin-rewind",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;

		/** Locale namespace owned by this bundle. */
		const NS = "rewind";
		/** Host-side Fetch route; the Host registers it at the server root. */
		const ROUTE = "/api/rewind";
		/** Attribute marking a Chat row suppressed by the rollback preview. */
		const DIM_ATTR = "data-rewind-dim";
		/** Paths listed before the list collapses into a count. */
		const MAX_LISTED_FILES = 8;
		/**
		 * Raster types the upload route accepts as images. Anything else travels as a
		 * verbatim file, which is why this list has to match the deployment's
		 * `imageMediaTypes` rather than merely starting with `image/`.
		 */
		const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

		const en = {
			edit: "Edit message",
			copy: "Copy",
			copied: "Copied",
			cancel: "Restore",
			cancelHint: "Discards the draft and brings the answer back. Nothing was changed on disk; the message keeps its own text and attachments.",
			send: "Send",
			sendHint: "Rolls the files back and sends the message again in this chat. Cmd/Ctrl+Enter.",
			editKept: "Edit message (your previous draft is kept)",
			clockMd: "{m}/{d}",
			clockYmd: "{y}-{m}-{d}",
			draftLabel: "Message text",
			sending: "Sending\u2026",
			planTitle: "The working copy goes back to how it was before this message",
			planChecking: "Checking the working copy\u2026",
			planNoFiles: "No file changes",
			planFilesLabel: "Files the rollback would change",
			planWholeDiff: "This turn ran commands or tools that can change files without naming them, so every difference from the snapshot counts as its work.",
			planForeignTitle: "Not touched: your own uncommitted changes",
			planForeignLabel: "Files that stay as they are",
			planForeignOnly: "This turn did not change any file of its own.",
			planForeignNote: "These files differ from the snapshot too, but no edit or write of this turn mentions them, so the rollback leaves them as they are.",
			planNoSnapshot: "No rollback for this message: the session started before the plugin was installed, or the directory is not a git repository. The message is still sent into this chat, and the files stay as they are.",
			planNotRepo: "The working directory is no longer a git repository, so the files will not be rolled back. The message is still sent into this chat.",
			planStaleSnapshot: "No rollback for this message: the snapshot of the working copy was taken after this turn had already run, so it contains that turn's work. Rolling back to it would delete it. The message is still sent into this chat, and the files stay as they are.",
			planMoreFiles: "and {rest} more",
			editFirstOnly: "Only the first text part of this message is edited.",
			attach: "Attach",
			attachHint: "Photos and files go out with the resent message.",
			attachmentsLabel: "Attachments of this message",
			detach: "Remove {name}",
			attachFailed: "Could not attach {name}: {error}",
			attachFailedShort: "not attached",
			attachmentsLost: "Not everything went out: {count} could not be carried over.",
			uploading: "Uploading\u2026",
			unnamedPhoto: "Photo",
			unnamedFile: "File",
			uploadRefused: "the file could not be sent",
			uploadTooManyImages: "too many pictures in one message",
			uploadImageTooLarge: "the picture is too large",
			uploadImageBad: "the picture could not be read",
			errorPlan: "Could not prepare the message: {error}",
			errorPreview: "Could not check the working copy: {error}",
			errorEmpty: "The message cannot be empty: add text or an attachment.",
			noticeRestoreSkipped: "The files were left alone because there was nothing to roll back, so the message was not sent. The text is kept in the draft.",
			noticeNoRestore: "The files were not rolled back, so nothing was sent: {error}",
			noticeNoPrompt: "The files were rolled back, but the message was not sent: {error}",
			"status.added": "will be removed",
			"status.modified": "will change",
			"status.deleted": "will come back",
			"error.turn-running": "This answer is still being written. Edit the message once the turn finishes.",
			"error.later-turn-running": "A later answer is still being written. Edit the message once it finishes.",
			"error.not-a-turn": "This message does not open a finished turn, so there is nothing to resend.",
			"error.no-such-turn": "The conversation no longer has that turn.",
			"error.not-user-message": "This message was not written by you, so it cannot be edited.",
			"error.not-text-block": "This message has no text part to edit.",
			"error.no-such-event": "The conversation no longer has that message.",
			"error.turn-open": "This turn is not finished yet.",
			"error.empty-text": "The message needs some text or an attachment to send.",
			"error.image-unsupported": "The current model does not accept images. Pick a model with image input, or remove the pictures from the message.",
			"error.snapshot-foreign": "The snapshot belongs to another working directory, so the files were left alone.",
			"error.snapshot-corrupt": "The snapshot objects are gone, so the files were left alone.",
			"error.git-missing": "git was not found, so the files were not rolled back.",
			"error.too-many-files": "The working copy has too many files to snapshot.",
			"error.timeout": "git did not finish in time, so the files were left alone.",
			"error.git-failed": "git refused the operation, so the files were left alone.",
			"error.body-too-large": "The message is too long to send.",
			"error.prompt-refused": "the Host refused the prompt",
			"error.compare-failed": "The working copy could not be compared with the snapshot, so nothing was changed.",
			"error.bad-request": "The plugin sent a request the Host could not understand.",
			"error.unknown-action": "The plugin asked for an action this Host version does not know.",
			"error.history-unreadable": "The conversation log could not be read, so nothing was changed.",
			"error.not-a-repository": "The working directory is not a git repository, so the files were left alone.",
			"error.safety-failed": "A safety snapshot of the working copy could not be taken, so nothing was changed.",
			"error.restore-failed": "The rollback failed, so the files were left alone. The reason is in the Host log.",
			"error.no-session": "This conversation is no longer available.",
			"error.failed": "The plugin could not complete the request.",
		};

		const ru = {
			edit: "Изменить сообщение",
			copy: "Копировать",
			copied: "Скопировано",
			cancel: "Вернуть",
			cancelHint: "Отменяет черновик и возвращает ответ. На диске ничего не менялось, у сообщения остаются свои текст и вложения.",
			send: "Отправить",
			sendHint: "Откатывает файлы и отправляет сообщение заново в том же чате. Cmd/Ctrl+Enter.",
			editKept: "Изменить сообщение (прежний черновик сохранён)",
			// Same shapes as the conversation dictionary: the answer rows right below
			// use these, and two date orders on one screen read as a bug.
			clockMd: "{m}/{d}",
			clockYmd: "{y}-{m}-{d}",
			draftLabel: "Текст сообщения",
			sending: "Отправляю\u2026",
			planTitle: "Рабочая копия вернётся к состоянию до этого сообщения",
			planChecking: "Смотрю рабочую копию\u2026",
			planNoFiles: "Файлы не менялись",
			planFilesLabel: "Файлы, которые изменит откат",
			planWholeDiff: "В этом ходе запускались команды или инструменты, которые могут менять файлы, не называя их. Поэтому его работой считаются все отличия от снапшота.",
			planForeignTitle: "Не трогается: ваши собственные незакоммиченные правки",
			planForeignLabel: "Файлы, которые останутся как есть",
			planForeignOnly: "Этот ход не изменил ни одного своего файла.",
			planForeignNote: "Эти файлы тоже отличаются от снапшота, но ни одна правка или запись этого хода их не упоминает, поэтому откат их не тронет.",
			planNoSnapshot: "Для этого сообщения откат невозможен: сессия началась до установки плагина, либо рабочий каталог не является git-репозиторием. Сообщение всё равно будет отправлено в этот чат, а файлы останутся как есть.",
			planNotRepo: "Рабочий каталог больше не git-репозиторий, поэтому файлы не откатятся. Сообщение всё равно будет отправлено в этот чат.",
			planStaleSnapshot: "Для этого сообщения откат невозможен: снапшот рабочей копии снят уже после этого хода и содержит его правки. Откат к нему их бы удалил. Сообщение всё равно будет отправлено в этот чат, а файлы останутся как есть.",
			planMoreFiles: "и ещё {rest}",
			editFirstOnly: "Меняется только первая текстовая часть этого сообщения.",
			attach: "Прикрепить",
			attachHint: "Фото и файлы уйдут вместе с отправляемым сообщением.",
			attachmentsLabel: "Вложения этого сообщения",
			detach: "Убрать {name}",
			attachFailed: "Не удалось прикрепить {name}: {error}",
			attachFailedShort: "не прикреплено",
			attachmentsLost: "Ушло не всё: {count} не удалось перенести.",
			uploading: "Загружаю\u2026",
			unnamedPhoto: "Фото",
			unnamedFile: "Файл",
			uploadRefused: "файл не удалось отправить",
			uploadTooManyImages: "слишком много картинок в одном сообщении",
			uploadImageTooLarge: "картинка слишком большая",
			uploadImageBad: "картинку не удалось прочитать",
			errorPlan: "Не удалось подготовить сообщение: {error}",
			errorPreview: "Не удалось посмотреть рабочую копию: {error}",
			errorEmpty: "Сообщение не может быть пустым: добавьте текст или вложение.",
			noticeRestoreSkipped: "Откатывать было нечего, поэтому файлы не тронуты, а сообщение не отправлено. Текст сохранён в черновике.",
			noticeNoRestore: "Файлы не откачены, поэтому сообщение не отправлено: {error}",
			noticeNoPrompt: "Файлы откачены, но сообщение не отправлено: {error}",
			"status.added": "будет удалён",
			"status.modified": "изменится",
			"status.deleted": "вернётся",
			"error.turn-running": "Ответ ещё дописывается. Измените сообщение, когда ход закончится.",
			"error.later-turn-running": "Более поздний ответ ещё дописывается. Измените сообщение, когда он закончится.",
			"error.not-a-turn": "Это сообщение не открывает завершённый ход, поэтому повторять нечего.",
			"error.no-such-turn": "В разговоре больше нет такого хода.",
			"error.not-user-message": "Это сообщение написали не вы, поэтому его нельзя изменить.",
			"error.not-text-block": "В этом сообщении нет текстовой части.",
			"error.no-such-event": "В разговоре больше нет такого сообщения.",
			"error.turn-open": "Ход ещё не завершён.",
			"error.empty-text": "Чтобы отправить, в сообщении нужен текст или вложение.",
			"error.image-unsupported": "Текущая модель не принимает изображения. Выберите модель с поддержкой картинок или уберите их из сообщения.",
			"error.snapshot-foreign": "Снапшот снят в другом рабочем каталоге, поэтому файлы не тронуты.",
			"error.snapshot-corrupt": "Объекты снапшота утеряны, поэтому файлы не тронуты.",
			"error.git-missing": "git не найден, поэтому файлы не откачены.",
			"error.too-many-files": "В рабочей копии слишком много файлов для снапшота.",
			"error.timeout": "git не успел за отведённое время, поэтому файлы не тронуты.",
			"error.git-failed": "git отказал в операции, поэтому файлы не тронуты.",
			"error.body-too-large": "Сообщение слишком длинное для отправки.",
			"error.prompt-refused": "хост отказал в отправке",
			"error.compare-failed": "Не удалось сравнить рабочую копию со снапшотом, поэтому ничего не изменено.",
			"error.bad-request": "Плагин отправил запрос, которого хост не понял.",
			"error.unknown-action": "Плагин попросил действие, которого эта версия хоста не знает.",
			"error.history-unreadable": "Не удалось прочитать лог разговора, поэтому ничего не изменено.",
			"error.not-a-repository": "Рабочий каталог не является git-репозиторием, поэтому файлы не тронуты.",
			"error.safety-failed": "Не удалось снять страховочный снапшот рабочей копии, поэтому ничего не изменено.",
			"error.restore-failed": "Откат не удался, поэтому файлы не тронуты. Причина в журнале хоста.",
			"error.no-session": "Этот разговор больше недоступен.",
			"error.failed": "Плагин не смог выполнить запрос.",
		};

		const css = `
.rw_row{display:flex;flex-direction:column;align-items:flex-end;gap:6px;width:100%}
.rw_actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;min-height:calc(28px + var(--dsh-content-font-delta,0px))}
/* Reveal on hover exactly as the shipped user row does: only rows followed by
   another user row hide their actions, so the last message keeps its clock and
   buttons visible. The structural selectors are repeated because the hiding
   rule would otherwise outrank a plain .rw_row:hover one. */
@media (hover:hover){
.rw_actions{transition:opacity .12s ease}
:is([data-chat-flow-kind=user],[data-chat-flow-kind=steering]):has(~ :is([data-chat-flow-kind=user],[data-chat-flow-kind=steering])) .rw_actions{opacity:0}
:is([data-chat-flow-kind=user],[data-chat-flow-kind=steering]):has(~ :is([data-chat-flow-kind=user],[data-chat-flow-kind=steering])):hover .rw_actions,
:is([data-chat-flow-kind=user],[data-chat-flow-kind=steering]):has(~ :is([data-chat-flow-kind=user],[data-chat-flow-kind=steering])):focus-within .rw_actions,
:is([data-chat-flow-kind=user],[data-chat-flow-kind=steering]):has(~ :is([data-chat-flow-kind=user],[data-chat-flow-kind=steering])) .rw_row[data-rewind-editing] .rw_actions,
.rw_row:focus-within .rw_actions{opacity:1}
}
.rw_icon{display:inline-flex;align-items:center;justify-content:center;width:calc(28px + var(--dsh-content-font-delta,0px));height:calc(28px + var(--dsh-content-font-delta,0px));padding:6px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}
.rw_icon svg{flex:none;width:calc(15px + var(--dsh-content-font-delta,0px));height:calc(15px + var(--dsh-content-font-delta,0px))}
.rw_icon:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.rw_icon:disabled{opacity:.5;cursor:default}
.rw_icon:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}
.rw_time{padding-right:12px;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));color:var(--dsw-alias-label-tertiary);white-space:nowrap}
.rw_edit{display:flex;flex-direction:column;gap:8px;width:min(calc(var(--dsh-chat-content-width,748px)*.702),82%);margin-left:auto}
.rw_textarea{font:inherit;font-size:inherit;line-height:1.5;width:100%;box-sizing:border-box;min-height:72px;padding:8px 10px;resize:vertical;color:var(--dsw-alias-label-primary);background:var(--dsw-specific-input-major,transparent);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px)}
.rw_textarea:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:0}
.rw_textarea:disabled{opacity:.7}
.rw_plan{display:flex;flex-direction:column;gap:4px;text-align:left}
.rw_plan_title{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.rw_dim{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.rw_files{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:2px;max-height:168px;overflow:auto}
.rw_file{display:flex;align-items:baseline;gap:8px;font-size:12px;line-height:18px}
.rw_status{flex:none;min-width:58px;color:var(--dsw-alias-label-tertiary)}
.rw_status[data-status=added]{color:var(--dsw-alias-state-error-primary,#d64545)}
.rw_status[data-status=deleted]{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-secondary))}
.rw_path{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:11px;line-height:18px;color:var(--dsw-alias-label-secondary);word-break:break-all}
.rw_foreign{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l2)}
.rw_foreign .rw_path{color:var(--dsw-alias-label-tertiary)}
.rw_error{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-error-primary,#d64545)}
/* Attachments travel with the resent message, so they are listed inside the
   editor and removed from it, not from the bubble above. */
.rw_attach{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.rw_chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;box-sizing:border-box;padding:3px 4px 3px 4px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-primary);background:var(--dsw-specific-input-major,transparent);border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px)}
.rw_chip[data-failed]{border-color:var(--dsw-alias-state-error-primary,#d64545)}
.rw_chip_thumb{flex:none;width:24px;height:24px;object-fit:cover;border-radius:calc(var(--dsw-radius-sm,8px) - 2px);background:var(--dsw-alias-interactive-bg-hover)}
.rw_chip_icon{flex:none;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;color:var(--dsw-alias-label-tertiary)}
.rw_chip_name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px}
.rw_chip_size{flex:none;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.rw_chip_detach{flex:none;display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;padding:0;font:inherit;font-size:14px;line-height:1;cursor:pointer;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary)}
.rw_chip_detach:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.rw_chip_detach:disabled{opacity:.5;cursor:default}
.rw_chip_detach:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}
.rw_edit[data-drop-active] .rw_textarea{border-color:var(--dsw-alias-brand-primary);border-style:dashed}
.rw_tools{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.rw_file_input{display:none}
.rw_attach_button{display:inline-flex;align-items:center;gap:6px}
.rw_actions_end{display:flex;align-items:center;gap:8px}
.rw_button:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-brand-primary));outline-offset:1px}
.rw_button{font:inherit;font-size:13px;line-height:20px;padding:4px 12px;cursor:pointer;border:.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-specific-input-major,transparent);color:var(--dsw-alias-label-primary)}
.rw_button:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.rw_button:disabled{opacity:.55;cursor:default}
[data-chat-turn][data-rewind-dim]{opacity:.28;filter:blur(.5px) saturate(.5);pointer-events:none;user-select:none;transition:opacity .15s ease,filter .15s ease}
/* A replaced Turn is not drawn at all: the feed sets its own display on some
   rows, so hiding the row needs both the attribute and the stronger rule. */
[data-chat-turn][data-rewind-replaced]{display:none!important}
`;

		/** Inject this module's stylesheet once; the shell does not know about plugin CSS. */
		function ensureStyles() {
			const tagId = "@local/dsh-plugin-rewind/rewind.css";
			if (typeof document === "undefined") return;
			if (document.querySelector(`style[data-plugin-css=${JSON.stringify(tagId)}]`) !== null) return;
			const tag = document.createElement("style");
			tag.dataset.plugin = "@local/dsh-plugin-rewind";
			tag.dataset.pluginCss = tagId;
			tag.textContent = css;
			document.head.appendChild(tag);
		}

		/**
		 * Open drafts, identified by Session and Turn, across every rendered bubble.
		 *
		 * One bubble owns its own draft state, but the suppression the draft previews
		 * covers rows other bubbles render, so the decision is made once for the
		 * document: the earliest open draft wins and every row at or after it dims.
		 */
		const drafts = new Map();

		/**
		 * The one open draft, if any: its closer.
		 *
		 * Two open editors would leave two previews fighting over the same rows, and
		 * two sends would roll the working copy back twice. Opening an editor closes
		 * the previous one, so every draft sits behind the same gate.
		 */
		let openDraft = null;

		/**
		 * Whether a send is in flight, from the rollback to the prompt.
		 *
		 * A second send while the first is still rolling files back would restore the
		 * working copy twice, the second time onto a tree the first one already
		 * rewrote, so the gate refuses to start one.
		 */
		let sending = false;

		/**
		 * Turn range a finished send replaced, per Session.
		 *
		 * The Session log is append-only: the old message and the answer it got stay
		 * in it for good, and the transcript renders every append-origin event, so no
		 * event can take a row away. What can be done is to stop drawing the rows the
		 * user meant to replace. A range — not a set of the rows on screen — also
		 * covers turns that history paging mounts later; the upper bound keeps the
		 * fresh answer visible, because it arrives as a Turn above everything that
		 * existed at send time.
		 */
		const replacedTurns = new Map();

		/** Attribute of a Chat row the view no longer draws after a send. */
		const HIDE_ATTR = "data-rewind-replaced";

		/**
		 * Where the replaced ranges survive a page reload.
		 *
		 * The log keeps the old tail forever and the transcript is rebuilt from it on
		 * every load, so a range held only in memory would bring the old answer back on
		 * the next refresh. Storage is per Session and only ever holds numbers, never
		 * message text.
		 */
		const STORE_PREFIX = "dsh-rewind:replaced:";

		/** Watches rows that mount after a send so the replaced tail stays hidden. */
		let hideObserver = null;

		/**
		 * Replaced range for one Session, read from storage on first use.
		 *
		 * A miss is cached as `null` too: `refreshDim` asks once per Chat row, and a
		 * Session that replaced nothing must not cost a storage read per row.
		 * @param sessionId - Session identity.
		 * @returns the range, or null when this Session replaced nothing.
		 */
		function rangeOf(sessionId) {
			if (replacedTurns.has(sessionId)) return replacedTurns.get(sessionId);
			let stored = null;
			try {
				const raw = window.localStorage.getItem(STORE_PREFIX + sessionId);
				const parsed = raw === null ? null : JSON.parse(raw);
				if (parsed !== null && Number.isFinite(parsed.from) && Number.isFinite(parsed.to)) {
					stored = { from: parsed.from, to: parsed.to };
				}
			} catch {
				// Storage can be disabled or hold foreign data; the view then simply
				// shows the full transcript, which is the state without this feature.
				stored = null;
			}
			replacedTurns.set(sessionId, stored);
			return stored;
		}

		/**
		 * Load every range a previous page saved, so a refresh keeps the view.
		 *
		 * Without this the transcript would be rebuilt from the append-only log on
		 * every load and the answer the user already replaced would reappear.
		 */
		function restoreStoredRanges() {
			if (typeof window === "undefined" || window.localStorage === undefined) return;
			let found = false;
			try {
				for (let index = 0; index < window.localStorage.length; index += 1) {
					const key = window.localStorage.key(index);
					if (key === null || !key.startsWith(STORE_PREFIX)) continue;
					const sessionId = key.slice(STORE_PREFIX.length);
					if (sessionId.length === 0) continue;
					if (rangeOf(sessionId) !== null) found = true;
				}
			} catch {
				// An unreadable store leaves the transcript complete, which is the
				// state this feature starts from anyway.
				return;
			}
			if (!found) return;
			ensureHideObserver();
			refreshDim();
		}

		/**
		 * Remember a replaced range, in memory and across reloads.
		 * @param sessionId - Session identity.
		 * @param range - inclusive Turn range the send superseded.
		 */
		function storeRange(sessionId, range) {
			try {
				window.localStorage.setItem(STORE_PREFIX + sessionId, JSON.stringify(range));
			} catch {
				// A full or disabled store costs persistence, not correctness: the range
				// still holds for this page.
			}
		}

		/**
		 * Start watching for Chat rows that mount later, once.
		 *
		 * Only a mutation that actually adds a Turn row matters: a streaming answer
		 * rewrites text inside rows that are already marked, so filtering here keeps a
		 * token from costing a scan of the whole transcript.
		 */
		function ensureHideObserver() {
			if (hideObserver !== null || typeof MutationObserver === "undefined" || typeof document === "undefined") return;
			// `documentElement` exists from the first tick, so a range restored before
			// the transcript mounts is still picked up when its rows appear.
			const target = document.body ?? document.documentElement;
			if (target === null || target === undefined) return;
			hideObserver = new MutationObserver(records => {
				for (const record of records) {
					for (const node of record.addedNodes) {
						if (node.nodeType !== 1) continue;
						if (node.hasAttribute("data-chat-turn") || node.querySelector("[data-chat-turn]") !== null) {
							scheduleDim();
							return;
						}
					}
				}
			});
			hideObserver.observe(target, { childList: true, subtree: true });
		}

		/**
		 * Highest Turn number the transcript shows for one Session.
		 *
		 * Read from the DOM right before the prompt: the rows are the exact set the
		 * user is looking at, and the log is not reachable from here. The scope is the
		 * conversation body, not the document — an open chat and a side panel can show
		 * different Sessions, and taking the maximum across both would hide Turns that
		 * belong to the other one.
		 * @param sessionId - Session whose rows to read.
		 * @returns the number, or null when no row of this Session carries one.
		 */
		function highestTurn(sessionId) {
			if (typeof document === "undefined" || sessionId === undefined) return null;
			const needles = [];
			for (const body of document.querySelectorAll("[data-conversation-session]")) {
				if (body.getAttribute("data-conversation-session") === sessionId) needles.push(body);
			}
			if (needles.length === 0) needles.push(document);
			let highest = null;
			for (const scope of needles) {
				for (const row of scope.querySelectorAll("[data-chat-turn]")) {
					const turn = Number(row.getAttribute("data-chat-turn"));
					if (!Number.isFinite(turn)) continue;
					if (highest === null || turn > highest) highest = turn;
				}
			}
			return highest;
		}

		/**
		 * Stop drawing the Turns a finished send replaced.
		 * @param sessionId - Session the rows belong to.
		 * @param from - first replaced Turn.
		 * @param to - last Turn that existed before the resend.
		 */
		function hideReplaced(sessionId, from, to) {
			if (sessionId === undefined || to === null || to < from) return;
			const current = rangeOf(sessionId);
			const range = current === null
				? { from, to }
				: { from: Math.min(current.from, from), to: Math.max(current.to, to) };
			replacedTurns.set(sessionId, range);
			storeRange(sessionId, range);
			ensureHideObserver();
			refreshDim();
		}

		/** Pending animation frame for {@link scheduleDim}. */
		let dimFrame = 0;

		/**
		 * Re-apply the preview on the next frame instead of on every mutation.
		 *
		 * A streaming answer mutates the document for every token; scanning the rows
		 * once per frame keeps that cost flat without ever showing a stale preview.
		 */
		function scheduleDim() {
			if (dimFrame !== 0) return;
			dimFrame = requestAnimationFrame(() => {
				dimFrame = 0;
				refreshDim();
			});
		}

		/**
		 * Apply the rollback preview and the replaced tail over the Chat rows.
		 *
		 * Two different jobs share one scan because both are keyed by the Turn a row
		 * carries: the preview dims everything a pending rollback would remove, and a
		 * finished send stops drawing the rows it already replaced.
		 */
		function refreshDim() {
			if (typeof document === "undefined") return;
			let lowest = null;
			for (const turn of drafts.values()) {
				if (lowest === null || turn < lowest) lowest = turn;
			}
			// Stay inside the feed that holds the open editor. An open Session and a
			// side panel can show different logs whose Turn numbers overlap, and
			// dimming by document would cross out unrelated answers. The feed root is
			// the outermost `data-chat-flow`: the same attribute also marks the body of
			// a collapsed process group, and stopping at that one would dim a single
			// group instead of everything after the edited Turn.
			const editingRow = document.querySelector("[data-rewind-editing]");
			let flow = editingRow === null ? null : editingRow.closest("[data-chat-flow]");
			for (let outer = flow?.parentElement?.closest("[data-chat-flow]"); outer !== null && outer !== undefined; outer = outer.parentElement?.closest("[data-chat-flow]")) flow = outer;
			for (const row of document.querySelectorAll("[data-chat-turn]")) {
				const turn = Number(row.getAttribute("data-chat-turn"));
				// The row holding the open editor keeps its own message readable.
				const own = row.querySelector("[data-rewind-editing]") !== null;
				const inFlow = flow === null || flow.contains(row);
				if (lowest !== null && inFlow && Number.isFinite(turn) && turn >= lowest && !own) {
					if (row.getAttribute(DIM_ATTR) === null) {
						row.setAttribute(DIM_ATTR, "");
						// `pointer-events: none` hides the preview from the mouse only; `inert`
						// keeps its controls out of the tab order and the accessibility tree too.
						row.setAttribute("inert", "");
						row.setAttribute("aria-hidden", "true");
					}
				} else if (row.getAttribute(DIM_ATTR) !== null) {
					row.removeAttribute(DIM_ATTR);
					row.removeAttribute("inert");
					row.removeAttribute("aria-hidden");
				}
				// A replaced Turn keeps its place in the log but not in the view. The
				// Session is read from the conversation body, since rows carry no session
				// attribute of their own and two panels can show overlapping Turn numbers.
				const owner = row.closest("[data-conversation-session]");
				const scope = owner === null ? null : rangeOf(owner.getAttribute("data-conversation-session"));
				const replaced = scope !== undefined && scope !== null && Number.isFinite(turn) && turn >= scope.from && turn <= scope.to && !own;
				if (replaced) {
					if (row.getAttribute(HIDE_ATTR) === null) {
						row.setAttribute(HIDE_ATTR, "");
						row.setAttribute("hidden", "");
						row.setAttribute("inert", "");
						row.setAttribute("aria-hidden", "true");
					}
				} else if (row.getAttribute(HIDE_ATTR) !== null) {
					row.removeAttribute(HIDE_ATTR);
					row.removeAttribute("hidden");
					row.removeAttribute("inert");
					row.removeAttribute("aria-hidden");
				}
			}
		}

		/**
		 * Split durable message content the way the shipped bubble does.
		 * @param content - `user/message` content blocks.
		 * @returns joined text, the attachment sequence, and every other block.
		 */
		function contentParts(content) {
			const texts = [];
			const attachments = [];
			const rest = [];
			for (const block of content) {
				const b = block;
				if (b !== null && typeof b === "object" && b.type === "text" && typeof b.text === "string") texts.push(b.text);
				else if (b !== null && typeof b === "object" && b.type === "image" && b.attachment !== undefined) {
					attachments.push({ type: "image", image: { attachment: b.attachment } });
				}
				else if (b !== null && typeof b === "object" && b.type === "file" && b.attachment !== undefined) {
					attachments.push({ type: "file", file: b.attachment });
				}
				else rest.push(block);
			}
			return { text: texts.join(""), attachments, rest };
		}

		/**
		 * Index of the text block an edit replaces.
		 * @param content - durable message content blocks.
		 * @returns the index, or -1 when the message carries no editable text.
		 */
		function textBlockIndex(content) {
			for (let index = 0; index < content.length; index += 1) {
				const block = content[index];
				if (block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string") return index;
			}
			return -1;
		}

		/**
		 * Draft entries for the attachments a durable message already carries.
		 *
		 * The id is the key: detaching and attaching the same durable file again has to
		 * produce one entry, not two, because the Host deduplicates nothing.
		 * @param parts - result of {@link contentParts}.
		 * @returns entries shaped the way the editor's own chips read them.
		 */
		function messageAttachments(parts) {
			return parts.attachments.map(part => {
				const attachment = part.type === "image" ? part.image.attachment : part.file;
				const kind = part.type === "image" ? "image" : "file";
				return {
					key: `durable:${attachment.attachmentId}`,
					kind,
					attachment,
					file: undefined,
					receiptId: null,
					name: typeof attachment.name === "string" ? attachment.name : null,
					bytes: typeof attachment.bytes === "number" ? attachment.bytes : null,
					status: "ready",
					error: null,
				};
			});
		}

		/**
		 * Human size of one draft attachment.
		 * @param bytes - encoded size, or null when unknown.
		 * @returns a short label, or null when there is nothing to say.
		 */
		function formatBytes(bytes) {
			if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return null;
			if (bytes < 1024) return `${bytes} B`;
			if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
			return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
		}

		/**
		 * Whether a drag carries files from outside the page.
		 *
		 * Only real files are taken: the composer's internal drag token exists so one
		 * composer can hand its own attachment to another, and this editor never
		 * accepts a token because that path also requires the token's reader.
		 * @param transfer - `dataTransfer` of a drag event.
		 * @returns whether the payload contains files.
		 */
		function dragHasFiles(transfer) {
			if (transfer === null || transfer === undefined) return false;
			const types = transfer.types;
			if (types === null || types === undefined) return false;
			for (const type of types) {
				if (type === "Files") return true;
			}
			return false;
		}

		/**
		 * Localised reason for a refused attachment upload.
		 *
		 * The upload route answers with attachment codes and, for the image path, a
		 * stable `reason`; the editor says what happened in the reader's language and
		 * keeps the raw message out of the chip.
		 * @param result - `RemoteResult` of the upload, or null.
		 * @param t - locale lookup of this module.
		 * @returns text for the chip.
		 */
		function describeUpload(result, t) {
			const failure = result !== null && typeof result === "object" && result.ok === false ? result.error : null;
			const code = failure === null || typeof failure !== "object" ? null : failure.code;
			const reason = failure === null || typeof failure !== "object" || failure.details === null || typeof failure.details !== "object"
				? null
				: failure.details.reason;
			if (reason === "TOO_MANY_IMAGES") return t("uploadTooManyImages");
			if (reason === "IMAGES_TOO_LARGE" || reason === "IMAGE_TOO_LARGE" || reason === "IMAGE_DIMENSION_TOO_LARGE" || reason === "IMAGE_TOO_MANY_PIXELS") return t("uploadImageTooLarge");
			if (reason === "UNSUPPORTED_IMAGE_TYPE" || reason === "INVALID_IMAGE" || reason === "INVALID_IMAGE_BASE64" || reason === "IMAGE_TYPE_MISMATCH") return t("uploadImageBad");
			if (typeof code === "string" && code.length > 0) console.warn("rewind: attachment upload refused:", code, failure.message);
			return t("uploadRefused");
		}

		/**
		 * The Turn a Chat Node is placed in.
		 * @param node - routed Chat Node.
		 * @returns the Turn location, or null for session-level rows.
		 */
		function turnLocationOf(node) {
			const location = node === undefined || node === null ? undefined : node.location;
			if (location === undefined || location === null) return null;
			if (location.kind !== "turn" && location.kind !== "step") return null;
			return location.turn === undefined ? null : location.turn;
		}

		/**
		 * Ask the Host half one question over its own Fetch route.
		 * @param body - `action` plus its arguments.
		 * @returns the parsed answer.
		 * @throws when the route reports a failure, carrying its message.
		 */
		async function callHost(body) {
			const response = await fetch(ROUTE, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json",
				},
				cache: "no-store",
				body: JSON.stringify(body),
			});
			let payload = null;
			try {
				payload = await response.json();
			} catch {
				payload = null;
			}
			if (!response.ok) {
				const answer = payload !== null && typeof payload === "object" ? payload : {};
				const failure = new Error(typeof answer.error === "string" ? answer.error : `HTTP ${response.status}`);
				// The route names every failure it can produce, so the browser can show
				// its own wording instead of raw English or git stderr.
				failure.code = typeof answer.code === "string" ? answer.code : "failed";
				failure.status = response.status;
				throw failure;
			}
			if (payload === null || typeof payload !== "object") throw new Error("the Host returned no answer");
			return payload;
		}

		/** Message text of one thrown value, without a stack. */
		function messageOf(error) {
			if (error !== null && typeof error === "object" && typeof error.message === "string") return error.message;
			return String(error);
		}

		/**
		 * Localised text for a failed Host call.
		 *
		 * The route answers with a stable `code` for everything it can fail on, so the
		 * interface says what happened in the user's language and keeps git stderr and
		 * raw English out of the panel. An unknown code is logged with its technical
		 * message and shown as a generic failure: a stray English sentence under a
		 * Russian bubble helps nobody.
		 * @param error - value thrown by {@link callHost}.
		 * @param t - locale lookup of this module.
		 * @returns text to show under the draft.
		 */
		function describeFailure(error, t) {
			const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : null;
			if (code !== null) {
				const key = `error.${code}`;
				const text = t(key);
				// `locale` echoes an unknown key back; only a real translation is used.
				if (typeof text === "string" && text.length > 0 && text !== key) return text;
			}
			console.error("rewind: unrecognised failure:", code, messageOf(error));
			return t("error.failed");
		}

		/** Copy plain text, reporting whether the browser accepted it. */
		async function writeClipboard(text) {
			try {
				if (navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === "function") {
					await navigator.clipboard.writeText(text);
					return true;
				}
			} catch {
				// A denied permission is not worth a dialog; the button stays inert.
			}
			return false;
		}

		/**
		 * Compact clock label for a durable message time, shaped like the shipped
		 * action row: `HH:mm` today, a date template earlier this year, and a full
		 * date for another year. The templates live in this module's dictionary so the
		 * order of day and month follows the reader's language.
		 * @param time - Unix epoch ms from the source event.
		 * @param t - locale lookup of this module.
		 * @param now - reference instant for the day and year cut.
		 * @returns the label, or `null` when the message carries no time.
		 */
		function formatClock(time, t, now = Date.now()) {
			if (typeof time !== "number" || !Number.isFinite(time)) return null;
			const pad2 = value => String(value).padStart(2, "0");
			const date = new Date(time);
			const today = new Date(now);
			const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
			if (date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()) {
				return clock;
			}
			const params = { y: date.getFullYear(), m: date.getMonth() + 1, d: date.getDate() };
			const day = date.getFullYear() === today.getFullYear() ? t("clockMd", params) : t("clockYmd", params);
			return `${day} ${clock}`;
		}

		/** Services the renderer reaches; assigned once in `apply`, before any render. */
		const host = { sessions: undefined, fileUpload: undefined };

		function IconCopy({ size }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" }, [
				h("rect", { key: "back", x: 5.25, y: 5.25, width: 8.5, height: 8.5, rx: 2, stroke: "currentColor", strokeWidth: 1.3 }),
				h("path", { key: "front", d: "M10.75 3.25v-.5a1.5 1.5 0 0 0-1.5-1.5h-5a1.5 1.5 0 0 0-1.5 1.5v5a1.5 1.5 0 0 0 1.5 1.5h.5", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round" }),
			]);
		}

		function IconCheck({ size }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" }, [
				h("path", { key: "tick", d: "M3.25 8.5l3 3 6.5-7", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" }),
			]);
		}

		function IconPencil({ size }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" }, [
				h("path", { key: "body", d: "M9.6 2.9l3.5 3.5-7.4 7.4-4 1.1 1.1-4z", stroke: "currentColor", strokeWidth: 1.3, strokeLinejoin: "round" }),
				h("path", { key: "cut", d: "M8.4 4.1l3.5 3.5", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round" }),
			]);
		}

		function IconPaperclip({ size }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" }, [
				h("path", { key: "clip", d: "M11.5 5.2l-4.8 4.8a1.65 1.65 0 0 0 2.3 2.3l5-5a3.15 3.15 0 0 0-4.5-4.5l-5.3 5.3a4.6 4.6 0 0 0 6.5 6.5l3.6-3.6", stroke: "currentColor", strokeWidth: 1.3, strokeLinecap: "round", strokeLinejoin: "round" }),
			]);
		}

		function IconDocument({ size }) {
			return h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true", focusable: "false" }, [
				h("path", { key: "page", d: "M4.2 1.75h4.3l3.3 3.3v9.2H4.2z", stroke: "currentColor", strokeWidth: 1.2, strokeLinejoin: "round" }),
				h("path", { key: "fold", d: "M8.5 1.75v3.3h3.3", stroke: "currentColor", strokeWidth: 1.2, strokeLinejoin: "round" }),
			]);
		}

		/**
		 * One image thumbnail inside a draft chip.
		 *
		 * A durable image is read through the conversation's own cache, which also
		 * answers synchronously once it has the URL; a freshly picked file is shown)
		 * from its own object URL. A failed read leaves the chip without a picture
		 * instead of failing the editor.
		 * @param props - attachment entry and the shared image loader.
		 */
		function ChipThumb({ entry, loadImage }) {
			const [url, setUrl] = React.useState(null);
			React.useEffect(() => {
				const attachment = entry.attachment;
				if (attachment === undefined || attachment === null || typeof attachment.attachmentId !== "string") {
					setUrl(null);
					return undefined;
				}
				if (loadImage === undefined || loadImage === null) return undefined;
				// A URL the conversation already holds for this Attachment renders on the
				// first paint of the chip, which is the common case for a message that is
				// already on screen.
				let alive = true;
				const ready = typeof loadImage.peek === "function" ? loadImage.peek(attachment) : undefined;
				if (typeof ready === "string" && ready.length > 0) setUrl(ready);
				Promise.resolve()
					.then(() => loadImage(attachment))
					.then(value => { if (alive && typeof value === "string" && value.length > 0) setUrl(value); })
					.catch(() => { /* the chip keeps its icon */ });
				return () => { alive = false; };
			}, [entry.attachment, loadImage]);
			if (url === null) return h("span", { className: "rw_chip_icon" }, h(IconDocument, { size: 14 }));
			return h("img", { className: "rw_chip_thumb", src: url, alt: "", draggable: false });
		}

		/**
		 * One attachment chip of the draft.
		 *
		 * `localUrl` is an object URL for a file the user just picked, so the picture
		 * shows before the upload finishes. It is revoked by the owner.
		 * @param props - entry, locale lookup, thumbnail loader, detach callback.
		 */
		function Chip(props) {
			const entry = props.entry;
			const t = props.t;
			const name = typeof entry.name === "string" && entry.name.length > 0
				? entry.name
				: entry.kind === "image" ? t("unnamedPhoto") : t("unnamedFile");
			const size = formatBytes(entry.bytes);
			const failed = entry.status === "failed";
			const pending = entry.status === "uploading";
			const label = failed
				? t("attachFailed", { name, error: entry.error === null ? t("uploadRefused") : entry.error })
				: pending ? t("uploading") : name;
			return h("span", { className: "rw_chip", "data-failed": failed ? "" : undefined, title: label }, [
				entry.localUrl === undefined || entry.localUrl === null
					? entry.kind === "image"
						? h(ChipThumb, { key: "thumb", entry, loadImage: props.loadImage })
						: h("span", { key: "icon", className: "rw_chip_icon" }, h(IconDocument, { size: 14 }))
					: h("img", { key: "thumb", className: "rw_chip_thumb", src: entry.localUrl, alt: "", draggable: false }),
				h("span", { key: "name", className: "rw_chip_name" }, name),
				size === null ? null : h("span", { key: "size", className: "rw_chip_size" }, size),
				failed ? h("span", { key: "state", className: "rw_chip_size" }, t("attachFailedShort")) : null,
				h("button", {
					key: "detach",
					type: "button",
					className: "rw_chip_detach",
					title: t("detach", { name }),
					"aria-label": t("detach", { name }),
					disabled: props.disabled === true || undefined,
					onClick: () => { props.onDetach(entry.key); },
				}, "\u00d7"),
			]);
		}

		/**
		 * One icon control in the action strip below the bubble.
		 * @param props - accessible label, click handler, icon component, disabled flag.
		 */
		function IconButton({ label, onClick, icon, disabled }) {
			return h("button", {
				type: "button",
				className: "rw_icon",
				title: label,
				"aria-label": label,
				disabled: disabled === true || undefined,
				onClick,
			}, h(icon, { size: 14 }));
		}

		/**
		 * User message bubble with an Edit action.
		 *
		 * Renders the shipped content Factory so text, attachments, reference labels
		 * and message transforms stay exactly as they are; only the row chrome and
		 * the action strip below the bubble belong to this module.
		 */
		function UserMessageView(props) {
			const node = props.node;
			const t = props.t;
			const renderFactorySlot = props.renderFactorySlot;
			const loadImage = props.loadImage;
			const sessionId = props.sessionId;
			const data = node.data;
			const content = Array.isArray(data.content) ? data.content : [];
			const turnLocation = turnLocationOf(node);
			const eventSeq = typeof data.seq === "number" ? data.seq : undefined;
			const blockIndex = textBlockIndex(content);
			// The Host route addresses a Turn by its closing seq.
			const closingSeq = turnLocation !== null && turnLocation.end !== undefined && typeof turnLocation.end.seq === "number"
				? turnLocation.end.seq
				: undefined;
			const editable = sessionId !== undefined
				&& eventSeq !== undefined
				&& blockIndex >= 0
				&& closingSeq !== undefined
				&& data.source !== null && typeof data.source === "object" && data.source.kind === "user";

			const parts = React.useMemo(() => contentParts(content), [content]);
			const originalText = blockIndex >= 0 ? content[blockIndex].text : "";
			const prepared = React.useMemo(() => ({
				text: parts.text,
				attachments: parts.attachments,
				extraBlocks: parts.rest,
				...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }),
			}), [parts, data.referenceLabels]);
			const facts = React.useMemo(() => ({
				...(data.referenceLabels === undefined ? {} : { sessionLabels: data.referenceLabels }),
				...(data.skillNames === undefined ? {} : { skillNames: data.skillNames }),
			}), [data.referenceLabels, data.skillNames]);

			const [editing, setEditing] = React.useState(false);
			const [draft, setDraft] = React.useState("");
			const [preview, setPreview] = React.useState(null);
			const [previewError, setPreviewError] = React.useState(null);
			const [busy, setBusy] = React.useState(false);
			const [error, setError] = React.useState(null);
			const [notice, setNotice] = React.useState(null);
			const [copied, setCopied] = React.useState(false);
			/** Guards a slow preview against a draft the user already closed. */
			const previewToken = React.useRef(0);
			/** Last typed text, kept so closing the editor cannot lose it. */
			const keptDraft = React.useRef(null);
			const textarea = React.useRef(null);
			/** This bubble's own closer, registered while it holds the open draft. */
			const closeSelf = React.useRef(null);
			/** Attachments the resent message will carry, in the order they are shown. */
			const [chips, setChips] = React.useState([]);
			/**
			 * The same list outside React.
			 *
			 * Send has to read the list after the uploads it waited for have landed, and a
			 * closure over the render that started the send would still show them pending.
			 */
			const chipsRef = React.useRef(chips);
			/** Uploads in flight, by chip key; Send waits for them instead of dropping a picked file. */
			const inflight = React.useRef(new Map());
			/**
			 * Whether the user changed the attachment list (picked or removed something).
			 *
			 * Closing a draft keeps the typed text, so it has to keep the attachments
			 * too: a file that was picked and uploaded is the same work as a sentence,
			 * and a reopened draft that silently lost it would look like a failed
			 * upload. An untouched list is re-seeded from the message instead, so the
			 * chips always match the durable content the editor is showing.
			 */
			const chipsTouched = React.useRef(false);
			const fileInput = React.useRef(null);
			const [dropActive, setDropActive] = React.useState(false);
			const dragDepth = React.useRef(0);

			/**
			 * Replace the draft list.
			 *
			 * The ref is the source of truth and is written first: the updater runs right
			 * here, so Send sees a chip that finished while its upload was awaited, without
			 * waiting for a render.
			 */
			const updateChips = React.useCallback(updater => {
				const previous = chipsRef.current;
				const next = typeof updater === "function" ? updater(previous) : updater;
				chipsRef.current = next;
				setChips(next);
			}, []);
			const clock = formatClock(data.time, t);
			const manyTextBlocks = content.filter(block => block !== null && typeof block === "object" && block.type === "text").length > 1;
			// `preview.turn` is the Turn number as recorded in the session log, which
			// is the same axis the `data-chat-turn` row attribute carries.
			const previewTurn = editing && preview !== null && typeof preview.turn === "number" ? preview.turn : null;
			const draftKey = `${sessionId === undefined ? "?" : sessionId}:${previewTurn === null ? "?" : previewTurn}`;

			React.useEffect(() => {
				if (previewTurn === null) return undefined;
				drafts.set(draftKey, previewTurn);
				refreshDim();
				// Rows that mount after the preview opened (history paging) need the
				// mark too, so the suppression follows the DOM while it is open. The
				// callback only schedules: a streaming answer fires a mutation per token.
				const observer = new MutationObserver(() => { scheduleDim(); });
				observer.observe(document.body, { childList: true, subtree: true });
				return () => {
					observer.disconnect();
					drafts.delete(draftKey);
					refreshDim();
				};
			}, [previewTurn, draftKey]);

			React.useEffect(() => {
				if (!editing) return undefined;
				// Opening the editor is a continuation of typing, not a new field: put the
				// caret at the end instead of wherever focus happens to land.
				const field = textarea.current;
				if (field === null || field === undefined) return undefined;
				field.focus();
				const end = field.value.length;
				try {
					field.setSelectionRange(end, end);
				} catch {
					// A detached field cannot take a selection; focus alone is enough.
				}
				return undefined;
			}, [editing]);

			React.useEffect(() => {
				if (!copied) return undefined;
				const timer = window.setTimeout(() => { setCopied(false); }, 1200);
				return () => { window.clearTimeout(timer); };
			}, [copied]);

			const loadPreview = React.useCallback(async () => {
				const token = previewToken.current + 1;
				previewToken.current = token;
				setPreview(null);
				setPreviewError(null);
				try {
					const answer = await callHost({ action: "preview", sessionId, eventSeq });
					if (previewToken.current === token) setPreview(answer);
				} catch (failure) {
					if (previewToken.current === token) setPreviewError(t("errorPreview", { error: describeFailure(failure, t) }));
				}
			}, [sessionId, eventSeq, t]);

			/** Replace every field of one chip, leaving the list order alone. */
			const patchChip = React.useCallback((key, fields) => {
				updateChips(previous => previous.map(item => (item.key === key ? { ...item, ...fields } : item)));
			}, [updateChips]);

			/**
			 * Upload one picked file and turn its chip into a sendable attachment.
			 *
			 * The upload happens on pick, not on Send: the route answers with a receipt
			 * inside the Agent scope, and that receipt is what the Host half quotes in the
			 * prompt, so the file bytes never travel through this plugin's own route.
			 * @param entry - chip waiting in the draft.
			 * @returns a promise that settles when the chip is ready or marked failed.
			 */
			const uploadOne = React.useCallback(async entry => {
				const service = host.fileUpload;
				if (service === undefined || sessionId === undefined) {
					patchChip(entry.key, { status: "failed", error: t("uploadRefused") });
					return;
				}
				const name = entry.name === null || entry.name === undefined ? undefined : entry.name;
				try {
					// Only the four raster types go through the image path, which normalizes
					// the picture; everything else, including SVG and PDF, stays a verbatim file.
					const result = entry.kind === "image"
						? await service.uploadImage(sessionId, entry.file, entry.file.type, name)
						: await service.upload(sessionId, entry.file, name);
					if (result === null || typeof result !== "object" || result.ok !== true) {
						patchChip(entry.key, { status: "failed", error: describeUpload(result, t) });
						return;
					}
					const value = result.value;
					const attachment = entry.kind === "image" ? value.image : value.file;
					patchChip(entry.key, {
						status: "ready",
						receiptId: value.receiptId,
						attachment,
						bytes: typeof attachment.bytes === "number" ? attachment.bytes : entry.bytes,
						name: typeof attachment.name === "string" && attachment.name.length > 0 ? attachment.name : entry.name,
						error: null,
					});
				} catch (failure) {
					console.warn("rewind: attachment upload failed:", messageOf(failure));
					patchChip(entry.key, { status: "failed", error: t("uploadRefused") });
				}
			}, [sessionId, t, patchChip]);

			/**
			 * Take files picked, pasted or dropped into the draft.
			 *
			 * A repeated pick of a durable attachment is ignored rather than duplicated:
			 * the same bytes twice in one message reads as a mistake and costs context.
			 * @param files - browser `File` objects, in the order they arrived.
			 */
			const addFiles = React.useCallback(files => {
				const list = Array.isArray(files) ? files.filter(file => file !== null && typeof file === "object") : [];
				if (list.length === 0) return;
				const stamp = Date.now();
				const created = list.map((file, index) => {
					const isImage = typeof file.type === "string" && IMAGE_TYPES.has(file.type);
					return {
						key: `new:${stamp}:${index}:${Math.random().toString(36).slice(2, 8)}`,
						kind: isImage ? "image" : "file",
						attachment: undefined,
						file,
						receiptId: null,
						name: typeof file.name === "string" && file.name.length > 0 ? file.name : null,
						bytes: typeof file.size === "number" ? file.size : null,
						status: "uploading",
						error: null,
						// The picture has to show before the upload finishes, and the uploaded
						// copy may be re-encoded; this URL is revoked when the chip goes away.
						localUrl: isImage && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : null,
					};
				});
				updateChips(previous => [...previous, ...created]);
				chipsTouched.current = true;
				for (const entry of created) {
					const promise = uploadOne(entry).catch(() => {}).finally(() => { inflight.current.delete(entry.key); });
					inflight.current.set(entry.key, promise);
				}
			}, [updateChips, uploadOne]);

			/** Drop one chip; a durable attachment simply stops being sent again. */
			const detachChip = React.useCallback(key => {
				chipsTouched.current = true;
				updateChips(previous => {
					const going = previous.find(item => item.key === key);
					if (going !== undefined && typeof going.localUrl === "string") URL.revokeObjectURL(going.localUrl);
					return previous.filter(item => item.key !== key);
				});
			}, [updateChips]);

			/** Files of a clipboard or drop payload, in browser order. */
			const filesOf = transfer => {
				if (transfer === null || transfer === undefined || transfer.files === null || transfer.files === undefined) return [];
				return Array.from(transfer.files);
			};

			/**
			 * Seed the draft attachment list from the message itself.
			 *
			 * Called when a draft is opened and nothing was picked or removed in it yet,
			 * so the chips always match the durable message the editor is showing.
			 */
			const seedChips = React.useCallback(() => {
				for (const entry of chipsRef.current) {
					if (typeof entry.localUrl === "string") URL.revokeObjectURL(entry.localUrl);
				}
				inflight.current.clear();
				const seeded = messageAttachments(parts);
				chipsRef.current = seeded;
				setChips(seeded);
			}, [parts]);

			/**
			 * Open the draft with the attachment list it should start from.
			 *
			 * A draft stashed by a switch to another message keeps its edited list, so a
			 * picked and uploaded file is not lost the way a sentence is not lost. A draft
			 * that was cancelled, or never existed, is re-seeded from the message: that is
			 * what makes a detached attachment come back when «Вернуть» was pressed.
			 */
			const openChips = React.useCallback(() => {
				if (!chipsTouched.current) {
					seedChips();
					return;
				}
				setChips(chipsRef.current);
			}, [seedChips]);

			const startEdit = React.useCallback(() => {
				if (sending) return;
				// One draft at a time across the whole conversation: opening here closes an
				// editor opened on another message, so two previews never fight over the
				// same rows and two sends never restore the working copy twice.
				if (openDraft !== null) openDraft.close();
				setError(null);
				setNotice(null);
				// Only a stashed draft (another message's editor took over) restores its
				// typing; after a cancel `keptDraft` is null and the message speaks again.
				setDraft(keptDraft.current === null ? originalText : keptDraft.current);
				openChips();
				setEditing(true);
				void loadPreview();
			}, [originalText, loadPreview, openChips]);

			/**
			 * Close the draft, either discarding it or stashing it for the next opening.
			 *
			 * «Вернуть» and `Esc` are a cancel: the message's own text and its whole
			 * attachment list come back on the next opening, so detaching a file cannot
			 * look permanent. Opening another message's editor is a different gesture —
			 * the user did not ask to drop this draft — so that path keeps the text and
			 * the edited list instead of throwing them away.
			 * @param keep - whether the draft should survive until the editor reopens.
			 */
			const closeDraft = React.useCallback(keep => {
				previewToken.current += 1;
				if (keep) {
					keptDraft.current = draft === originalText ? null : draft;
					// The list stays in the ref, and the picked-file previews stay alive: the
					// draft may be sent from here. Nothing is revoked and nothing is cleared.
					setChips(chipsRef.current);
				} else {
					keptDraft.current = null;
					chipsTouched.current = false;
					for (const entry of chipsRef.current) {
						if (typeof entry.localUrl === "string") URL.revokeObjectURL(entry.localUrl);
					}
					inflight.current.clear();
					updateChips([]);
				}
				setEditing(false);
				setPreview(null);
				setPreviewError(null);
				setError(null);
				setBusy(false);
				setDropActive(false);
				dragDepth.current = 0;
			}, [draft, originalText, updateChips]);

			/** «Вернуть»: drop the draft and bring the answer back into view. */
			const cancelEdit = React.useCallback(() => { closeDraft(false); }, [closeDraft]);

			/** Step aside for another message's editor without discarding this draft. */
			const stepAside = React.useCallback(() => { closeDraft(true); }, [closeDraft]);

			// A bubble can leave the feed (scrolled away, session switched) while its
			// draft still holds previews of picked files; those URLs would outlive it.
			React.useEffect(() => () => {
				for (const entry of chipsRef.current) {
					if (typeof entry.localUrl === "string") URL.revokeObjectURL(entry.localUrl);
				}
			}, []);

			// Publish this bubble as the one open draft. A second editor closes this one
			// through `openDraft.close`, so the document never holds two drafts. The
			// closer is read from a ref, so typing does not re-register the entry and a
			// caller always reaches the last committed text.
			React.useEffect(() => {
				closeSelf.current = stepAside;
			}, [stepAside]);
			React.useEffect(() => {
				if (!editing) return undefined;
				const entry = { close: () => { const closer = closeSelf.current; if (closer !== null) closer(); } };
				openDraft = entry;
				return () => {
					if (openDraft === entry) openDraft = null;
				};
			}, [editing]);

			const send = React.useCallback(async () => {
				if (host.sessions === undefined) return;
				setError(null);
				setNotice(null);
				// A picked file is still travelling: wait for it here rather than send a
				// message without the picture the user just chose.
				if (inflight.current.size > 0) {
					setBusy(true);
					while (inflight.current.size > 0) {
						await Promise.all(Array.from(inflight.current.values()));
					}
					setBusy(false);
				}
				const kept = chipsRef.current.filter(entry => entry.status === "ready");
				// The Host refuses a prompt with neither text nor an attachment, so stop
				// here instead of rolling files back for nothing.
				if (draft.trim().length === 0 && kept.length === 0) {
					setError(t("errorEmpty"));
					return;
				}
				// A durable attachment goes back by its id, a freshly picked one by the
				// receipt the upload route minted; the order is the order of the chips.
				const attachments = kept.map(entry => (typeof entry.receiptId === "string" && entry.receiptId.length > 0
					? { receiptId: entry.receiptId }
					: { id: entry.attachment.attachmentId }));
				setBusy(true);
				let plan;
				try {
					plan = await callHost({ action: "plan", sessionId, eventSeq, blockIndex, text: draft, attachments });
				} catch (failure) {
					setBusy(false);
					setError(t("errorPlan", { error: describeFailure(failure, t) }));
					return;
				}
				if (typeof plan.droppedAttachments === "number" && plan.droppedAttachments > 0) {
					setNotice(t("attachmentsLost", { count: plan.droppedAttachments }));
				}
				// The rollback comes first: it is the only destructive step, and a prompt
				// sent before it would have the agent work on files that still carry the
				// work being replaced.
				// The preview already established that there is nothing to roll back
				// (no snapshot, no repository, or a snapshot taken after the turn). The
				// notice above the draft says so, so skip a call that would only report
				// `restored: false` and send the text anyway.
				const rollbackExpected = preview === null || preview.restorable !== false;
				try {
					if (rollbackExpected) {
						const rolled = await callHost({ action: "restore", sessionId, eventSeq });
						if (rolled === null || typeof rolled !== "object" || rolled.restored !== true) {
							// The route answers 200 with `restored: false` when it has no snapshot
							// to go back to. Sending now would run the agent against files that
							// still carry the work being replaced, so the message is not sent.
							setBusy(false);
							setEditing(false);
							setPreview(null);
							keptDraft.current = draft;
							setNotice(t("noticeRestoreSkipped"));
							return;
						}
					}
				} catch (failure) {
					// Sending now would run the agent against files that still carry the
					// work being replaced, so the message is not sent.
					setBusy(false);
					setEditing(false);
					keptDraft.current = draft;
					setNotice(t("noticeNoRestore", { error: describeFailure(failure, t) }));
					return;
				}
				// The working copy now matches the state before that Turn, so the
				// preview is spent. The rows that existed before the prompt are
				// exactly the ones this edit replaces; the answer to the new text
				// arrives as a higher Turn and stays.
				const replacedFrom = typeof plan.turn === "number" ? plan.turn : null;
				// The edited row is the least that has to go: leaving it would draw the
				// replaced message next to its replacement. A tail that cannot be read, or
				// one that ends before the edited Turn, still covers that Turn.
				const tail = highestTurn(sessionId);
				const replacedTo = tail === null || replacedFrom === null
					? replacedFrom
					: Math.max(tail, replacedFrom);
				setEditing(false);
				setPreview(null);
				try {
					const accepted = await host.sessions.using(
						sessionId,
						{ source: "controllerOperation" },
						reference => reference.binding.session.prompt(plan.content, "queue"),
					);
					// The ordinary composer path treats only an explicit refusal as a
					// failure: `prompt()` resolves to `{accepted: true}` on the remote
					// session and to `{ok: true}` through the controller.
					if (accepted !== undefined && accepted !== null && accepted.ok === false) {
						const detail = accepted.error !== undefined && typeof accepted.error.message === "string"
							? accepted.error.message
							: "no error detail";
						console.error("rewind: the Host refused the prompt:", detail);
						const refused = new Error(detail);
						refused.code = "prompt-refused";
						throw refused;
					}
				} catch (failure) {
					// The files are already rolled back: keep the typed text so the user can
					// open the editor again instead of retyping it.
					setBusy(false);
					keptDraft.current = draft;
					setNotice(t("noticeNoPrompt", { error: describeFailure(failure, t) }));
					return;
				}
				if (replacedFrom !== null) hideReplaced(sessionId, replacedFrom, replacedTo);
				setBusy(false);
				setDraft("");
				keptDraft.current = null;
				// The message now carries these attachments itself; the draft is spent.
				updateChips(previous => {
					for (const entry of previous) {
						if (typeof entry.localUrl === "string") URL.revokeObjectURL(entry.localUrl);
					}
					return [];
				});
				// The next draft starts from the message again, not from this list.
				chipsTouched.current = false;
			}, [sessionId, eventSeq, blockIndex, draft, preview, t, updateChips]);

			/** Send once: a second press while the first is in flight is ignored. */
			const submit = React.useCallback(async () => {
				if (sending) return;
				sending = true;
				try {
					await send();
				} finally {
					sending = false;
				}
			}, [send]);

			const copy = React.useCallback(async () => {
				if (await writeClipboard(prepared.text)) setCopied(true);
			}, [prepared.text]);

			// One list renderer for both groups: the same row shape, so the two lists read
			// as "these change, those stay" instead of two different widgets.
			const fileList = (key, files, label) => {
				const list = Array.isArray(files) ? files : [];
				return h("ul", { key, className: "rw_files", "aria-label": t(label) }, [
					...list.slice(0, MAX_LISTED_FILES).map(file => h("li", { key: file.path, className: "rw_file" }, [
						h("span", { key: "status", className: "rw_status", "data-status": file.status }, t(`status.${file.status}`)),
						h("code", { key: "path", className: "rw_path" }, file.path),
					])),
					list.length > MAX_LISTED_FILES
						? h("li", { key: "rest", className: "rw_dim" }, t("planMoreFiles", { rest: list.length - MAX_LISTED_FILES }))
						: null,
				]);
			};
			const changed = preview === null || !Array.isArray(preview.files) ? [] : preview.files;
			const foreign = preview === null || !Array.isArray(preview.foreign) ? [] : preview.foreign;
			const planBox = editing ? h("div", { className: "rw_plan" }, [
				h("div", { key: "title", className: "rw_plan_title" }, t("planTitle")),
				previewError !== null
					? h("div", { key: "failed", className: "rw_error" }, previewError)
					: preview === null
						? h("div", { key: "checking", className: "rw_dim", role: "status" }, t("planChecking"))
						: preview.restorable === false
							? h("div", { key: "reason", className: "rw_dim" }, preview.reasonCode === "not-a-repository" ? t("planNotRepo") : preview.reasonCode === "stale-snapshot" ? t("planStaleSnapshot") : t("planNoSnapshot"))
							: changed.length > 0
								? fileList("files", changed, "planFilesLabel")
								// Nothing of this turn's own is left to undo. Saying "no file changes" is
								// still true, but the reason matters when the user's own edits are listed
								// right below and they expect them to be reverted.
								: h("div", { key: "empty", className: "rw_dim" }, foreign.length > 0 ? t("planForeignOnly") : t("planNoFiles")),
				preview !== null && preview.attributable === false && preview.restorable !== false
					? h("div", { key: "whole", className: "rw_dim" }, t("planWholeDiff"))
					: null,
				foreign.length > 0
					? h("div", { key: "foreign", className: "rw_foreign" }, [
						h("div", { key: "title", className: "rw_plan_title" }, t("planForeignTitle")),
						fileList("list", foreign, "planForeignLabel"),
						h("div", { key: "note", className: "rw_dim" }, t("planForeignNote")),
					])
					: null,
				manyTextBlocks ? h("div", { key: "hint", className: "rw_dim" }, t("editFirstOnly")) : null,
			]) : null;

			// Files reach the draft the same three ways the composer takes them. The
			// document-level intake of the shipped attachment plugin keys on the
			// composer card and ignores this editor, so each gesture is handled here
			// and stopped from bubbling into it.
			const attachRow = chips.length === 0 ? null : h("div", {
				key: "attach",
				className: "rw_attach",
				role: "group",
				"aria-label": t("attachmentsLabel"),
			}, chips.map(entry => h(Chip, {
				key: entry.key,
				entry,
				t,
				loadImage,
				disabled: busy,
				onDetach: detachChip,
			})));

			const editor = editing ? h("div", {
				className: "rw_edit",
				"data-drop-active": dropActive ? "" : undefined,
				onDragEnter: event => {
					if (!dragHasFiles(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					dragDepth.current += 1;
					setDropActive(true);
				},
				onDragOver: event => {
					if (!dragHasFiles(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					if (event.dataTransfer !== null && event.dataTransfer !== undefined) event.dataTransfer.dropEffect = "copy";
				},
				onDragLeave: event => {
					if (!dragHasFiles(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					dragDepth.current = Math.max(0, dragDepth.current - 1);
					if (dragDepth.current === 0) setDropActive(false);
				},
				onDrop: event => {
					if (!dragHasFiles(event.dataTransfer)) return;
					event.preventDefault();
					event.stopPropagation();
					dragDepth.current = 0;
					setDropActive(false);
					if (!busy) addFiles(filesOf(event.dataTransfer));
				},
			}, [
				attachRow,
				h("textarea", {
					key: "textarea",
					ref: textarea,
					className: "rw_textarea",
					value: draft,
					rows: 4,
					autoFocus: true,
					disabled: busy,
					"aria-label": t("draftLabel"),
					onChange: event => { setDraft(event.target.value); },
					onPaste: event => {
						const pasted = filesOf(event.clipboardData);
						if (pasted.length === 0) return;
						// A screenshot copied from the screen arrives as a file only; when the
						// clipboard also holds text, let the field paste that text and add the
						// files beside it.
						const hasText = typeof event.clipboardData.getData === "function"
							&& event.clipboardData.getData("text/plain").length > 0;
						if (!hasText) event.preventDefault();
						event.stopPropagation();
						if (!busy) addFiles(pasted);
					},
					onKeyDown: event => {
						if (event.key === "Escape") {
							event.preventDefault();
							if (!busy) cancelEdit();
							return;
						}
						if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
							event.preventDefault();
							if (!busy) void submit();
						}
					},
				}),
				h("div", { key: "tools", className: "rw_tools" }, [
					h("input", {
						key: "input",
						ref: fileInput,
						type: "file",
						multiple: true,
						className: "rw_file_input",
						tabIndex: -1,
						"aria-hidden": "true",
						onChange: event => {
							const picked = filesOf(event.target);
							// Clearing the field lets the same file be picked again.
							event.target.value = "";
							if (!busy) addFiles(picked);
						},
					}),
					h("button", {
						key: "attach",
						type: "button",
						className: "rw_button rw_attach_button",
						disabled: busy,
						title: t("attachHint"),
						onClick: () => {
							const field = fileInput.current;
							if (field !== null && field !== undefined) field.click();
						},
					}, [
						h(IconPaperclip, { key: "icon", size: 14 }),
						h("span", { key: "label" }, t("attach")),
					]),
					h("span", { key: "hint", className: "rw_dim" }, t("attachHint")),
				]),
				planBox,
				error === null ? null : h("p", { key: "error", className: "rw_error", role: "alert" }, error),
			]) : null;

			const actions = h("div", { className: "rw_actions" }, editing ? [
				clock === null ? null : h("span", { key: "clock", className: "rw_time" }, clock),
				h("button", { key: "cancel", type: "button", className: "rw_button", disabled: busy, title: t("cancelHint"), onClick: cancelEdit }, t("cancel")),
				h("button", { key: "send", type: "button", className: "rw_button", disabled: busy, title: t("sendHint"), onClick: () => { void submit(); } }, busy ? t("sending") : t("send")),
			] : [
				clock === null ? null : h("span", { key: "clock", className: "rw_time" }, clock),
				h(IconButton, { key: "copy", label: copied ? t("copied") : t("copy"), onClick: () => { void copy(); }, icon: copied ? IconCheck : IconCopy }),
				editable ? h(IconButton, { key: "edit", label: keptDraft.current === null ? t("edit") : t("editKept"), onClick: startEdit, icon: IconPencil }) : null,
			]);

			return h("div", {
				className: "rw_row",
				"data-rewind-editing": editing ? "" : undefined,
			}, [
				editor ?? h(React.Fragment, { key: "bubble" },
					renderFactorySlot("conversation.chat.user.content", {
						content: prepared,
						loadImage,
						facts,
						interactive: true,
					})),
				actions,
				notice === null ? null : h("p", { key: "notice", className: "rw_error", role: "alert" }, notice),
			]);
		}

		/** Services this browser module registers into. */
		const inject = ["slots", "sessions", "locale", "fileUpload"];

		/**
		 * Register the dictionaries and the shadowing user-message renderer.
		 * @param ctx - browser plugin context.
		 */
		function apply(ctx) {
			host.sessions = ctx.sessions;
			// Uploads have to be staged before the rollback, so the editor needs the
			// same service the composer uses; it is read lazily at pick time.
			host.fileUpload = ctx.fileUpload;

			ctx.effect(() => ctx.locale.register(NS, { en, ru }), "rewind: dictionaries");
			ctx.effect(() => {
				ensureStyles();
			}, "rewind: stylesheet");

			// A send that replaced part of the transcript recorded the range, and the
			// log itself cannot drop those rows: re-apply it before the first paint of
			// a reloaded page, or the replaced answer would come back.
			ctx.effect(() => {
				restoreStoredRanges();
				return function () {};
			}, "rewind: replaced ranges");

			// A keyed slot admits a second entry for the same key at a different
			// priority, and the lowest priority renders: -1 shadows the shipped
			// bubble without touching the `steering` key, which reuses that same
			// renderer through its own entry. The entry declares no `children`: the
			// shipped `user` entry already owns `conversation.chat.user.before`, and a
			// second declaration of one slot name throws and costs the registration.
			// A failure here must degrade this bundle, not kill the module table.
			ctx.slots.inject("conversation.chat.node", () => {
				try {
					return ctx.slots.register({
						name: "conversation.chat.node",
						key: "user",
						priority: -1,
						locale: NS,
					}, UserMessageView);
				} catch (failure) {
					console.error("rewind: cannot replace the user message renderer:", failure);
					return function () {};
				}
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
