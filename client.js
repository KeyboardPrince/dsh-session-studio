/**
 * dsh-session-studio — Client half.
 *
 * Adds one row to the bottom of a session row's "..." menu
 * (`sidebar.workspaces.session.menu.item`, order 500, after the shipped
 * archive row at 400), one confirmation dialog, and a recent-activity order for
 * the sidebar's Workspace groups.
 *
 * Two structural facts drive the shape of this file:
 *
 * 1. The dialog cannot live inside the menu row. The row unmounts with the
 *    menu (the shipped source says so outright: "The dialog lives outside the
 *    row menu because the row unmounts with the menu"), so the row only writes
 *    a request into a shared store and a separate `shell.overlay` entry
 *    renders the dialog. `shell.overlay` also receives no owner props, so the
 *    store is the only channel.
 * 2. Nothing from the harness may be imported here. The menu and dialog
 *    primitives are re-implemented below from their published markup and CSS,
 *    with classes renamed under the `dshsessionstudio-` prefix and colours kept on
 *    theme tokens. React is the one shared module, taken from the page's
 *    frozen module table.
 *
 * @module dsh-session-studio/client
 */

window.__ModuleLoader__.load({
	id: 'dsh-session-studio',
	factory(require) {
		const React = require('react')
		const h = React.createElement
		const { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore, useLayoutEffect } = React

		/** Must equal the package name: the loader keys the factory by it. */
		const PLUGIN_ID = 'dsh-session-studio'

		/** Locale namespace for this package's own copy. */
		const NS = 'dshPurge'
		/** Settings navigation id and order for the Session Management section. */
		const SETTINGS_SECTION_ID = 'dsh-session-studio'
		const SETTINGS_SECTION_ORDER = 35
		/** Host route (document-relative, so a mount prefix keeps working). */
		const DELETE_ROUTE = 'api/dsh-session-studio.delete'
		/** Multiplexed management route for listing sizes, bulk delete, and orphan sweep. */
		const API_ROUTE = 'api/dsh-session-studio.api'
		/** Default timeout for a delete request before surfacing an actionable error. */
		const DELETE_TIMEOUT_MS = 30000
		/** Timeout for a bulk delete or orphan sweep request (up to 200 sessions). */
		const BULK_DELETE_TIMEOUT_MS = 60000
		/** Maximum number of sessions accepted per bulk delete request (mirrors Host). */
		const MAX_BULK_DELETE = 200

		// ---------------------------------------------------------------------
		// Store
		// ---------------------------------------------------------------------

		/**
		 * Minimal observable store.
		 *
		 * `@deepseek-ai/dsh-client-store` is a harness package this plugin may
		 * not import, so the one behaviour needed here — a stable
		 * subscribe/getSnapshot pair for `useSyncExternalStore` — is local.
		 *
		 * @param initial - the initial snapshot.
		 * @returns a store whose methods keep stable identities.
		 */
		function createStore(initial) {
			let value = initial
			const listeners = new Set()
			return {
				getSnapshot: () => value,
				subscribe: (listener) => {
					listeners.add(listener)
					return () => { listeners.delete(listener) }
				},
				set: (next) => {
					if (Object.is(next, value)) return
					value = next
					for (const listener of Array.from(listeners)) listener()
				},
			}
		}

		// ---------------------------------------------------------------------
		// Icons (authored from the primitives' own path data)
		// ---------------------------------------------------------------------

		/**
		 * Wrap path children in the shared 16px icon frame.
		 *
		 * @param children - SVG children.
		 * @returns the SVG element.
		 */
		function icon16(children) {
			return h('svg', {
				width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
				xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', strokeWidth: 1,
			}, children)
		}

		/** Trash glyph, hoisted once so menu rows never rebuild SVG nodes per render. */
		const TRASH_ICON = icon16([
			'M1.28149 3.88831H14.7187',
			'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833',
			'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831',
			'M6.44946 6.98926V11.1238',
			'M9.55054 6.98926V11.1238',
		].map((d, i) => h('path', { key: i, d, stroke: 'currentColor' })))

		function TrashIcon() {
			return TRASH_ICON
		}

		/** Storage-box glyph for the Settings -> Session Management nav entry, hoisted once. */
		const SETTINGS_NAV_ICON = icon16([
			h('path', { key: 0, d: 'M2.25 4.25C2.25 3.56 2.81 3 3.5 3H12.5C13.19 3 13.75 3.56 13.75 4.25V5.75C13.75 6.44 13.19 7 12.5 7H3.5C2.81 7 2.25 6.44 2.25 5.75V4.25Z', stroke: 'currentColor', strokeWidth: 1.2 }),
			h('path', { key: 1, d: 'M3.25 7V11.75C3.25 12.44 3.81 13 4.5 13H11.5C12.19 13 12.75 12.44 12.75 11.75V7', stroke: 'currentColor', strokeWidth: 1.2 }),
			h('path', { key: 2, d: 'M6.25 9.5H9.75', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round' }),
		])

		function SettingsNavIcon() {
			return SETTINGS_NAV_ICON
		}

		/** Close glyph for the dialog's corner button, hoisted once. */
		const CLOSE_ICON = icon16([
			h('path', { key: 0, d: 'M2.5 2.5L13.5 13.5', stroke: 'currentColor' }),
			h('path', { key: 1, d: 'M13.5 2.5L2.5 13.5', stroke: 'currentColor' }),
		])

		function CloseIcon() {
			return CLOSE_ICON
		}

		// ---------------------------------------------------------------------
		// Menu row primitives
		// ---------------------------------------------------------------------

		/**
		 * One `role="menuitem"` row, matching the primitives' `MenuItemButton`.
		 *
		 * Exactly one button per row: the menu's keyboard walk, its Tab
		 * selection test, and its focus return all read the DOM by
		 * `button[role="menuitem"]`, so a second button would corrupt them.
		 *
		 * @param props.children - the visible row label.
		 * @param props.icon - optional leading icon element.
		 * @param props.danger - destructive styling.
		 * @param props.separatorBefore - draw a group hairline above the row.
		 * @param props.disabled - render as unavailable.
		 * @param props.title - explanation shown on hover when unavailable.
		 * @param props.onSelect - click handler.
		 * @returns the row.
		 */
		function MenuItemButton({ children, icon, danger, separatorBefore, disabled, title, onSelect }) {
			return h('div', { className: 'dshsessionstudio-item-wrap' },
				separatorBefore === true && h('div', { className: 'dshsessionstudio-separator', role: 'separator' }),
				h('button', {
					type: 'button',
					role: 'menuitem',
					className: danger === true ? 'dshsessionstudio-item dshsessionstudio-item-danger' : 'dshsessionstudio-item',
					disabled: disabled === true,
					title,
					onClick: onSelect,
				},
					icon !== undefined && h('span', { className: 'dshsessionstudio-item-icon' }, icon),
					h('span', { className: 'dshsessionstudio-item-label' }, children)))
		}

		// ---------------------------------------------------------------------
		// Dialog primitives
		// ---------------------------------------------------------------------

		const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'
		const NAV_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'])

		/** Elements whose automatic-focus ring is currently suppressed. */
		const autoFocusReleases = new WeakMap()
		/** Per-document stack of open modal layers. */
		const modalLayers = new WeakMap()

		/**
		 * Focus an element without showing the pointer-style focus ring, until
		 * the user navigates by keyboard.
		 *
		 * The theme styles `[data-dsh-automatic-focus]`, so the marker
		 * attribute is what suppresses the ring.
		 *
		 * @param element - the element to focus.
		 */
		function focusWithoutRing(element) {
			const existing = autoFocusReleases.get(element)
			if (existing !== undefined) existing()
			const release = () => {
				element.removeAttribute('data-dsh-automatic-focus')
				element.removeEventListener('blur', release)
				element.removeEventListener('keydown', navigate, true)
				autoFocusReleases.delete(element)
			}
			const navigate = (event) => {
				if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
				if (NAV_KEYS.has(event.key)) release()
			}
			autoFocusReleases.set(element, release)
			element.setAttribute('data-dsh-automatic-focus', '')
			element.addEventListener('blur', release)
			element.addEventListener('keydown', navigate, true)
			element.focus()
			if (!element.matches(':focus')) release()
		}

		/**
		 * Own one dialog's Escape handling, Tab trap, initial focus, and focus
		 * restoration.
		 *
		 * Only the topmost layer consumes Escape, and an open menu keeps
		 * precedence so its own Escape still closes the menu first.
		 *
		 * @param dialogRef - ref to the dialog element.
		 * @param open - whether the dialog is showing.
		 * @param onClose - invoked on Escape.
		 */
		function useModalLayer(dialogRef, open, onClose) {
			const closeRef = useRef(onClose)
			closeRef.current = onClose
			useLayoutEffect(() => {
				const element = dialogRef.current
				if (open !== true || element === null) return undefined
				const doc = element.ownerDocument
				const previous = doc.activeElement
				const stack = modalLayers.get(doc) ?? []
				if (!modalLayers.has(doc)) modalLayers.set(doc, stack)
				const layer = { element, close: () => closeRef.current() }
				stack.push(layer)

				const initial = element.querySelector('[data-modal-autofocus]') ?? element.querySelector(FOCUSABLE) ?? element
				if (!element.contains(doc.activeElement)) focusWithoutRing(initial)

				const onKeyDown = (event) => {
					if (stack[stack.length - 1] !== layer || event.defaultPrevented) return
					// IME guard: composition keys must never act as navigation.
					if (event.isComposing || event.keyCode === 229) return
					if (event.ctrlKey || event.altKey || event.metaKey) return
					if (event.key === 'Escape' && event.shiftKey !== true) {
						event.preventDefault()
						if (event.repeat !== true) closeRef.current()
						return
					}
					if (event.key !== 'Tab') return
					// An open menu owns its own keys.
					if (doc.activeElement !== null && doc.activeElement.closest('[role="menu"]') !== null) return
					const items = Array.from(element.querySelectorAll(FOCUSABLE))
					const first = items[0] ?? element
					const last = items[items.length - 1] ?? element
					const active = doc.activeElement
					const atEdge = event.shiftKey === true ? active === first : active === last
					if (active === element || element.contains(active) === false || atEdge) {
						event.preventDefault()
						;(event.shiftKey === true ? last : first).focus()
					}
				}
				doc.addEventListener('keydown', onKeyDown)
				return () => {
					const wasTop = stack[stack.length - 1] === layer
					const index = stack.indexOf(layer)
					if (index >= 0) stack.splice(index, 1)
					doc.removeEventListener('keydown', onKeyDown)
					if (stack.length === 0) modalLayers.delete(doc)
					if (!wasTop) return
					const fallback = stack[stack.length - 1]
					const target = previous instanceof HTMLElement && previous.isConnected
						? previous
						: fallback?.element
					if (target !== undefined && target.isConnected) focusWithoutRing(target)
				}
			}, [dialogRef, open])
		}

		/**
		 * Centered dialog matching the harness `Modal`, minus the portal.
		 *
		 * The enclosing `shell.overlay` layer is already frame-wide, so a
		 * `position: fixed` dialog needs no portal — which also keeps this
		 * file free of a `react-dom` import.
		 *
		 * @param props.open - whether to render.
		 * @param props.onClose - dismissal handler.
		 * @param props.title - dialog title, also its accessible name.
		 * @param props.closeLabel - accessible name for the corner button.
		 * @param props.description - optional lead paragraph.
		 * @param props.children - optional body.
		 * @param props.footer - optional footer actions.
		 * @returns the dialog, or null.
		 */
		function PurgeModal({ open, onClose, title, closeLabel, description, dialogClassName, children, footer }) {
			const dialogRef = useRef(null)
			// Called before the early return so hook order stays stable.
			useModalLayer(dialogRef, open, onClose)
			if (open !== true) return null
			const modalClass = typeof dialogClassName === 'string' && dialogClassName !== ''
				? `dshsessionstudio-modal-dialog ${dialogClassName}`
				: 'dshsessionstudio-modal-dialog'
			return h('div', { className: 'dshsessionstudio-modal-root', role: 'presentation' },
				h('div', { className: 'dshsessionstudio-modal-mask', 'aria-hidden': 'true', onClick: onClose }),
				h('div', {
					ref: dialogRef,
					tabIndex: -1,
					className: modalClass,
					role: 'dialog',
					'aria-modal': 'true',
					'aria-label': title,
				},
					h('div', { className: 'dshsessionstudio-modal-content' },
						h('div', { className: 'dshsessionstudio-modal-header' },
							h('h2', { className: 'dshsessionstudio-modal-title' }, title),
							h('button', {
								type: 'button',
								className: 'dshsessionstudio-modal-close',
								'aria-label': closeLabel,
								onClick: onClose,
							}, CloseIcon())),
						description !== undefined && description !== '' &&
							h('p', { className: 'dshsessionstudio-modal-description' }, description),
						children !== undefined && h('div', { className: 'dshsessionstudio-modal-body' }, children)),
					footer !== undefined && h('div', { className: 'dshsessionstudio-modal-footer' }, footer)))
		}

		/**
		 * Outlined dialog action, matching the harness `Button`.
		 *
		 * @param props.danger - destructive text colour.
		 * @param props.disabled - unavailable.
		 * @param props.autoFocus - marks the initial focus target.
		 * @param props.onClick - click handler.
		 * @param props.children - label.
		 * @returns the button.
		 */
		function PurgeButton({ danger, disabled, autoFocus, onClick, children }) {
			return h('button', {
				type: 'button',
				className: danger === true ? 'dshsessionstudio-button dshsessionstudio-button-danger' : 'dshsessionstudio-button',
				disabled: disabled === true,
				'data-modal-autofocus': autoFocus === true ? '' : undefined,
				onClick,
			}, children)
		}

		// ---------------------------------------------------------------------
		// The menu row
		// ---------------------------------------------------------------------

		/**
		 * The `sidebar.workspaces.session.menu.item` row.
		 *
		 * The label follows the row's archive state, so one registration serves
		 * both requested entries: a normal row reads "删除会话" and an archived
		 * row reads "删除归档". Both name the same permanent deletion.
		 *
		 * @param props.sessionId - the session this occurrence belongs to.
		 * @param props.displayTitle - its display title.
		 * @param props.useMenuOpenState - the menu's own open state.
		 * @param props.useWorkspaces - workspace snapshot selector (archive set).
		 * @param props.useSessionStatus - session status selector (running hint).
		 * @param props.requestDelete - opens the confirmation dialog.
		 * @param props.t - locale lookup for this namespace.
		 * @returns the row.
		 */
		function PurgeMenuItem(props) {
			const { sessionId, displayTitle, useMenuOpenState, useWorkspaces, requestDelete, t } = props
			const [, setMenuOpen] = useMenuOpenState()
			const archived = useWorkspaces((state) => Array.isArray(state?.archivedSessionIds)
				&& state.archivedSessionIds.includes(sessionId))
			return h(MenuItemButton, {
				separatorBefore: true,
				danger: true,
				icon: TrashIcon(),
				onSelect: () => {
					// Close first, then act: the row unmounts with the menu.
					setMenuOpen(false)
					requestDelete(sessionId, displayTitle)
				},
			}, t(archived === true ? 'menu.deleteArchived' : 'menu.deleteSession'))
		}

		// ---------------------------------------------------------------------
		// Confirmation dialog & Settings -> Session Management page
		// ---------------------------------------------------------------------

		/**
		 * Format byte sizes into concise human-readable text.
		 *
		 * @param bytes - byte count, or undefined when unavailable.
		 * @returns formatted string (e.g. `1.4 MB`, `1.25 GB`) or empty string.
		 */
		function formatBytes(bytes) {
			if (!Number.isFinite(bytes) || bytes < 0) return ''
			if (bytes < 1024) return `${Math.round(bytes)} B`
			if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
			if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
			return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
		}

		/**
		 * Format a session timestamp into a compact local date/time label.
		 *
		 * @param ts - epoch ms.
		 * @returns compact date string, or empty string when missing.
		 */
		function formatShortDate(ts) {
			if (!Number.isFinite(ts) || ts <= 0) return ''
			try {
				const d = new Date(ts)
				const mm = String(d.getMonth() + 1).padStart(2, '0')
				const dd = String(d.getDate()).padStart(2, '0')
				const hh = String(d.getHours()).padStart(2, '0')
				const mi = String(d.getMinutes()).padStart(2, '0')
				return `${mm}-${dd} ${hh}:${mi}`
			} catch {
				return ''
			}
		}

		/**
		 * Combine in-memory Client catalog snapshots with Host disk-usage and
		 * orphan metadata for the Settings -> Session Management section.
		 *
		 * Renders immediately from Client snapshots while Host enrichment loads
		 * in the background; once Host rows arrive, rolls attached subagent bytes
		 * up to their owning parent conversation (so sort-by-size reflects true
		 * reclaimable disk space) and extracts orphan subagent metrics.
		 *
		 * @param ctx - the Client plugin context.
		 * @param hostRows - persisted rows from `action: 'list'`, or null while loading.
		 * @param removedIds - Set of session ids already removed in this view.
		 * @returns `{ rows, workspaces, stats }`.
		 */
		function collectSessionManagementData(ctx, hostRows, removedIds) {
			const sessSnap = ctx?.get?.('sessions')?.list?.getSnapshot?.()
			const ids = Array.isArray(sessSnap?.ids) ? sessSnap.ids : []
			const byId = sessSnap?.byId ?? {}
			const wsSnap = ctx?.get?.('workspaces')?.list?.getSnapshot?.()
			const wsItems = Array.isArray(wsSnap?.items) ? wsSnap.items : []
			const archivedSet = new Set(Array.isArray(wsSnap?.archivedSessionIds) ? wsSnap.archivedSessionIds : [])
			const removed = removedIds ?? new Set()

			const wsBySession = new Map()
			const workspaces = []
			for (const ws of wsItems) {
				const wid = ws?.workspaceId
				if (typeof wid !== 'string') continue
				const title = typeof ws.title === 'string' && ws.title !== '' ? ws.title : (typeof ws.path === 'string' ? ws.path : wid)
				workspaces.push({ workspaceId: wid, title, count: 0 })
				for (const sid of ws.sessionIds ?? []) {
					wsBySession.set(sid, { workspaceId: wid, workspaceTitle: title })
				}
			}

			// Index Host rows and roll attached subagents up to their root parent.
			const hostById = new Map()
			const childStatsByRoot = new Map()
			let totalBytes = 0
			let hasTotalBytes = false
			let totalStoredCount = 0
			let attachedSubagentCount = 0
			let orphanCount = 0
			let orphanBytes = 0
			let orphanSqliteCount = 0

			if (Array.isArray(hostRows)) {
				hasTotalBytes = true
				for (const row of hostRows) {
					if (typeof row?.sessionId !== 'string' || removed.has(row.sessionId)) continue
					hostById.set(row.sessionId, row)
					totalStoredCount++
					if (Number.isFinite(row.sizeBytes)) totalBytes += row.sizeBytes
				}

				for (const row of hostById.values()) {
					if (row.orphan === true) {
						orphanCount++
						if (Number.isFinite(row.sizeBytes)) orphanBytes += row.sizeBytes
						if (row.storageKind === 'sqlite') orphanSqliteCount++
						continue
					}
					if (row.origin === 'subagent' && typeof row.parentSession === 'string') {
						// Walk parent chain (with cycle guard) to attribute child bytes to root conversation.
						let cur = row
						const seen = new Set()
						let rootId
						while (typeof cur?.parentSession === 'string') {
							if (seen.has(cur.sessionId)) break
							seen.add(cur.sessionId)
							const nextId = cur.parentSession
							const parentHost = hostById.get(nextId)
							if (parentHost === undefined) {
								if (byId[nextId] !== undefined) rootId = nextId
								break
							}
							if (parentHost.origin !== 'subagent') {
								rootId = nextId
								break
							}
							cur = parentHost
						}
						if (rootId !== undefined) {
							attachedSubagentCount++
							let acc = childStatsByRoot.get(rootId)
							if (acc === undefined) {
								acc = { count: 0, bytes: 0 }
								childStatsByRoot.set(rootId, acc)
							}
							acc.count++
							if (Number.isFinite(row.sizeBytes)) acc.bytes += row.sizeBytes
						}
					}
				}
			}

			const wsCounts = new Map()
			const rows = []
			for (const id of ids) {
				if (removed.has(id)) continue
				const row = byId[id]
				if (row === undefined) continue
				if (row.origin === 'subagent' || row.origin === 'side') continue
				const wsInfo = wsBySession.get(id)
				if (wsInfo !== undefined) {
					wsCounts.set(wsInfo.workspaceId, (wsCounts.get(wsInfo.workspaceId) ?? 0) + 1)
				}
				const hostMeta = hostById.get(id)
				const childStats = childStatsByRoot.get(id)
				const ownBytes = Number.isFinite(hostMeta?.sizeBytes) ? hostMeta.sizeBytes : undefined
				const childCount = childStats?.count ?? 0
				const childBytes = childStats?.bytes ?? 0
				const sizeBytes = ownBytes !== undefined
					? ownBytes + childBytes
					: (childCount > 0 ? childBytes : undefined)
				const displayTitle = typeof row.displayTitle === 'string' && row.displayTitle !== ''
					? row.displayTitle
					: (typeof row.title === 'string' && row.title !== '' ? row.title : id)
				rows.push({
					sessionId: id,
					displayTitle,
					cwd: typeof row.cwd === 'string' ? row.cwd : (typeof hostMeta?.cwd === 'string' ? hostMeta.cwd : ''),
					workspaceId: wsInfo?.workspaceId,
					workspaceTitle: wsInfo?.workspaceTitle ?? '',
					archived: archivedSet.has(id),
					running: row.running === true,
					updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : (Number.isFinite(hostMeta?.createdAt) ? hostMeta.createdAt : 0),
					sizeBytes,
					childCount,
					sqlite: hostMeta?.storageKind === 'sqlite',
				})
			}

			for (const ws of workspaces) ws.count = wsCounts.get(ws.workspaceId) ?? 0

			return {
				rows,
				workspaces: workspaces.filter((ws) => ws.count > 0),
				stats: {
					totalBytes,
					hasTotalBytes,
					totalStoredCount,
					attachedSubagentCount,
					orphanCount,
					orphanBytes,
					orphanSqliteCount,
					sweepableOrphanCount: Math.max(0, orphanCount - orphanSqliteCount),
				},
			}
		}

		/**
		 * The `shell.overlay` entry: single-delete confirmation and live-eviction
		 * notice. Renders nothing when idle.
		 */
		function DeleteConfirmDialog({ requestStore, noticeStore, settle, t }) {
			const request = useSyncExternalStore(requestStore.subscribe, requestStore.getSnapshot)
			const notice = useSyncExternalStore(noticeStore.subscribe, noticeStore.getSnapshot)
			// Keyed by session so in-flight and error state die with the dialog.
			return h(Fragment, null,
				request !== null && h(DeleteConfirmForm, { key: request.sessionId, request, requestStore, noticeStore, settle, t }),
				notice !== null && h(DeleteNoticeDialog, { key: notice, notice, noticeStore, t }))
		}

		/**
		 * Settings -> Session Management section (`settings.section`).
		 *
		 * Mounts ONLY while the user is viewing this tab in Settings (zero idle
		 * DOM, subscriptions, or Host calls otherwise). Provides:
		 * 1. Disk storage overview (total size, active/archived counts, selected size)
		 * 2. One-click orphan subagent sweep with live count/size preview & confirmation
		 * 3. Full bulk permanent-delete console with status/workspace filters, keyword
		 *    search, sort by recency or disk size, Shift+Click range select, 200-cap
		 *    select-all, two-step confirmation, and per-row error reporting.
		 */
		function SessionManagementSection({ ctx, settleBulk, t }) {
			const translate = typeof t === 'function' ? t : (key, params) => {
				let text = DICTIONARIES.zh[key] ?? key
				if (params !== undefined) text = text.replace(/\{(\w+)\}/g, (_m, k) => String(params[k] ?? ''))
				return text
			}

			const [filter, setFilter] = useState('all')
			const [workspaceFilter, setWorkspaceFilter] = useState('all')
			const [sortBy, setSortBy] = useState('recent')
			const [query, setQuery] = useState('')
			const [selected, setSelected] = useState(() => new Set())
			const [removedIds, setRemovedIds] = useState(() => new Set())
			const [hostRows, setHostRows] = useState(null)
			const [loadingHost, setLoadingHost] = useState(true)
			const [hostError, setHostError] = useState(null)
			const [confirming, setConfirming] = useState(false)
			const [deleting, setDeleting] = useState(false)
			const [error, setError] = useState(null)
			const [summary, setSummary] = useState(null)
			const [rowErrors, setRowErrors] = useState(() => new Map())
			const [orphanConfirming, setOrphanConfirming] = useState(false)
			const [sweepingOrphans, setSweepingOrphans] = useState(false)
			const [orphanNotice, setOrphanNotice] = useState(null)
			const [orphanError, setOrphanError] = useState(null)
			const lastAnchorRef = useRef(null)
			const mountedRef = useRef(true)

			// Subscribe to live catalog & workspace stores ONLY while this Settings tab is mounted.
			const sessList = ctx?.get?.('sessions')?.list
			const wsList = ctx?.get?.('workspaces')?.list
			const liveSessSnap = useSyncExternalStore(
				typeof sessList?.subscribe === 'function' ? sessList.subscribe.bind(sessList) : () => () => {},
				typeof sessList?.getSnapshot === 'function' ? sessList.getSnapshot.bind(sessList) : () => undefined,
			)
			const liveWsSnap = useSyncExternalStore(
				typeof wsList?.subscribe === 'function' ? wsList.subscribe.bind(wsList) : () => () => {},
				typeof wsList?.getSnapshot === 'function' ? wsList.getSnapshot.bind(wsList) : () => undefined,
			)

			const loadHostData = (forceRefreshSizes = false) => {
				setLoadingHost(true)
				setHostError(null)
				return requestHostList(forceRefreshSizes)
					.then((payload) => {
						if (!mountedRef.current) return
						setHostRows(Array.isArray(payload?.sessions) ? payload.sessions : [])
						setLoadingHost(false)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setLoadingHost(false)
						setHostError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			if (typeof useEffect === 'function') {
				useEffect(() => {
					mountedRef.current = true
					loadHostData(false)
					return () => { mountedRef.current = false }
				}, [])
			}

			const { rows: survivingRows, workspaces, stats } = useMemo
				? useMemo(() => collectSessionManagementData(ctx, hostRows, removedIds), [ctx, hostRows, liveSessSnap, liveWsSnap, removedIds])
				: collectSessionManagementData(ctx, hostRows, removedIds)

			const activeWorkspaceFilter = workspaceFilter !== 'all' && !workspaces.some((w) => w.workspaceId === workspaceFilter)
				? 'all'
				: workspaceFilter

			const scopedByWorkspace = activeWorkspaceFilter === 'all'
				? survivingRows
				: survivingRows.filter((r) => r.workspaceId === activeWorkspaceFilter)

			const counts = {
				all: scopedByWorkspace.length,
				active: scopedByWorkspace.filter((r) => !r.archived).length,
				archived: scopedByWorkspace.filter((r) => r.archived).length,
			}

			const totalActiveCount = survivingRows.filter((r) => !r.archived).length
			const totalArchivedCount = survivingRows.length - totalActiveCount

			const needle = query.trim().toLowerCase()
			const filteredRows = scopedByWorkspace.filter((row) => {
				if (filter === 'active' && row.archived) return false
				if (filter === 'archived' && !row.archived) return false
				if (needle !== '') {
					const hay = `${row.displayTitle}\n${row.workspaceTitle}\n${row.cwd}`.toLowerCase()
					if (!hay.includes(needle)) return false
				}
				return true
			})

			const visibleRows = filteredRows.slice().sort((a, b) => {
				if (sortBy === 'size') {
					const aSize = Number.isFinite(a.sizeBytes) ? a.sizeBytes : -1
					const bSize = Number.isFinite(b.sizeBytes) ? b.sizeBytes : -1
					if (bSize !== aSize) return bSize - aSize
				}
				const dt = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
				if (dt !== 0) return dt
				return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
			})

			const busy = deleting || sweepingOrphans
			const isSelectable = (row) => row.running !== true && row.sqlite !== true
			const rowById = new Map(survivingRows.map((r) => [r.sessionId, r]))
			const eligibleSelectedIds = []
			let selectedBytes = 0
			let hasSelectedBytes = false
			for (const id of selected) {
				const r = rowById.get(id)
				if (r === undefined || !isSelectable(r)) continue
				eligibleSelectedIds.push(id)
				if (Number.isFinite(r.sizeBytes)) {
					selectedBytes += r.sizeBytes
					hasSelectedBytes = true
				}
			}
			const eligibleSelectedSet = new Set(eligibleSelectedIds)
			const visibleSelectable = visibleRows.filter(isSelectable)
			const visibleSelectedCount = visibleSelectable.filter((r) => eligibleSelectedSet.has(r.sessionId)).length
			const allVisibleSelected = visibleSelectable.length > 0
				&& (visibleSelectedCount === visibleSelectable.length || eligibleSelectedIds.length >= MAX_BULK_DELETE)

			const toggleOne = (row, index, shiftKey) => {
				if (busy || !isSelectable(row)) return
				setConfirming(false)
				setError(null)
				setSelected((prev) => {
					const next = new Set()
					for (const id of prev) {
						const r = rowById.get(id)
						if (r !== undefined && isSelectable(r)) next.add(id)
					}
					if (shiftKey === true && lastAnchorRef.current !== null) {
						const start = Math.min(lastAnchorRef.current, index)
						const end = Math.max(lastAnchorRef.current, index)
						const shouldSelect = !next.has(row.sessionId)
						for (let i = start; i <= end; i++) {
							const item = visibleRows[i]
							if (item === undefined || !isSelectable(item)) continue
							if (shouldSelect) {
								if (next.size < MAX_BULK_DELETE) next.add(item.sessionId)
							} else {
								next.delete(item.sessionId)
							}
						}
					} else if (next.has(row.sessionId)) {
						next.delete(row.sessionId)
					} else if (next.size < MAX_BULK_DELETE) {
						next.add(row.sessionId)
					}
					lastAnchorRef.current = index
					return next
				})
			}

			const toggleSelectAllVisible = () => {
				if (busy) return
				setConfirming(false)
				setError(null)
				setSelected((prev) => {
					const next = new Set()
					for (const id of prev) {
						const r = rowById.get(id)
						if (r !== undefined && isSelectable(r)) next.add(id)
					}
					if (allVisibleSelected) {
						for (const row of visibleSelectable) next.delete(row.sessionId)
					} else {
						for (const row of visibleSelectable) {
							if (next.size >= MAX_BULK_DELETE) break
							next.add(row.sessionId)
						}
					}
					return next
				})
			}

			const clearSelection = () => {
				if (busy) return
				setConfirming(false)
				setError(null)
				setSelected(new Set())
				lastAnchorRef.current = null
			}

			const runBulkDelete = () => {
				const ids = eligibleSelectedIds
				if (ids.length === 0 || busy) return
				const expectedFreed = new Map()
				for (const id of ids) {
					const r = rowById.get(id)
					if (Number.isFinite(r?.sizeBytes)) expectedFreed.set(id, r.sizeBytes)
				}
				setDeleting(true)
				setError(null)
				setSummary(null)
				requestBulkPurge(ids)
					.then((payload) => {
						if (!mountedRef.current) return
						const succeededIds = []
						const nextRowErrors = new Map()
						let freedBytes = 0
						let hasFreedBytes = false
						for (const item of Array.isArray(payload?.results) ? payload.results : []) {
							if (item?.ok === true) {
								succeededIds.push(item.sessionId)
								if (expectedFreed.has(item.sessionId)) {
									freedBytes += expectedFreed.get(item.sessionId)
									hasFreedBytes = true
								}
							} else if (typeof item?.sessionId === 'string') {
								nextRowErrors.set(item.sessionId, String(item.message ?? item.code ?? translate('bulk.rowFailed')))
							}
						}
						if (succeededIds.length > 0) {
							try {
								const pending = settleBulk?.(succeededIds)
								if (typeof pending?.catch === 'function') {
									pending.catch((reason) => {
										console.warn('dsh-session-studio: post-bulk-delete refresh failed', reason)
									})
								}
							} catch (reason) {
								console.warn('dsh-session-studio: post-bulk-delete refresh failed', reason)
							}
						}
						setRemovedIds((prev) => {
							const next = new Set(prev)
							for (const id of succeededIds) next.add(id)
							return next
						})
						setSelected((prev) => {
							const next = new Set(prev)
							for (const id of succeededIds) next.delete(id)
							return next
						})
						setRowErrors(nextRowErrors)
						setSummary({
							succeeded: succeededIds.length,
							failed: nextRowErrors.size,
							freedBytes: hasFreedBytes ? freedBytes : undefined,
						})
						setConfirming(false)
						setDeleting(false)
						loadHostData(true)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setDeleting(false)
						setConfirming(false)
						setError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			const runOrphanSweep = () => {
				if (busy || stats.sweepableOrphanCount === 0) return
				setSweepingOrphans(true)
				setOrphanError(null)
				setOrphanNotice(null)
				requestSweepOrphans()
					.then((payload) => {
						if (!mountedRef.current) return
						const swept = Number(payload?.swept) || 0
						const skipped = Number(payload?.skipped) || Math.max(0, (Array.isArray(payload?.outcomes) ? payload.outcomes.length : 0) - swept)
						const freedBytes = Number.isFinite(payload?.freedBytes) ? payload.freedBytes : 0
						setOrphanNotice({ swept, skipped, freedBytes })
						setOrphanConfirming(false)
						setSweepingOrphans(false)
						loadHostData(true)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setSweepingOrphans(false)
						setOrphanConfirming(false)
						setOrphanError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			const filterButtons = [
				{ key: 'all', label: `${translate('bulk.filter.all')} (${counts.all})` },
				{ key: 'active', label: `${translate('bulk.filter.active')} (${counts.active})` },
				{ key: 'archived', label: `${translate('bulk.filter.archived')} (${counts.archived})` },
			]

			const selectedCount = eligibleSelectedIds.length
			const sizeHint = hasSelectedBytes ? ` · ${formatBytes(selectedBytes)}` : ''
			const capHint = selectedCount >= MAX_BULK_DELETE ? ` (${translate('bulk.limitReached', { max: MAX_BULK_DELETE })})` : ''

			const totalSizeText = stats.hasTotalBytes
				? formatBytes(stats.totalBytes)
				: (loadingHost ? translate('settings.loading') : '—')
			const totalDetailText = stats.hasTotalBytes
				? (stats.attachedSubagentCount > 0 || stats.orphanCount > 0
					? translate('settings.storageSubWithChildren', {
						sessions: survivingRows.length,
						subagents: stats.attachedSubagentCount + stats.orphanCount,
					})
					: translate('settings.storageSub', { sessions: survivingRows.length }))
				: translate('settings.storageSub', { sessions: survivingRows.length })

			let orphanStatusText
			if (!stats.hasTotalBytes && loadingHost) {
				orphanStatusText = translate('settings.orphans.checking')
			} else if (stats.orphanCount === 0) {
				orphanStatusText = translate('settings.orphans.none')
			} else {
				const sizePart = stats.orphanBytes > 0 ? formatBytes(stats.orphanBytes) : '0 B'
				orphanStatusText = stats.orphanSqliteCount > 0
					? translate('settings.orphans.foundWithSqlite', {
						count: stats.orphanCount,
						size: sizePart,
						sqlite: stats.orphanSqliteCount,
					})
					: translate('settings.orphans.found', { count: stats.orphanCount, size: sizePart })
			}

			let orphanNoticeText = null
			if (orphanNotice !== null) {
				const freedText = orphanNotice.freedBytes > 0 ? formatBytes(orphanNotice.freedBytes) : ''
				if (orphanNotice.swept === 0 && orphanNotice.skipped === 0) {
					orphanNoticeText = translate('settings.orphans.resultNone')
				} else if (orphanNotice.skipped > 0) {
					orphanNoticeText = freedText !== ''
						? translate('settings.orphans.resultPartialSize', { swept: orphanNotice.swept, skipped: orphanNotice.skipped, size: freedText })
						: translate('settings.orphans.resultPartial', { swept: orphanNotice.swept, skipped: orphanNotice.skipped })
				} else {
					orphanNoticeText = freedText !== ''
						? translate('settings.orphans.resultOkSize', { swept: orphanNotice.swept, size: freedText })
						: translate('settings.orphans.resultOk', { swept: orphanNotice.swept })
				}
			}

			return h('div', { className: 'dshsessionstudio-settings' },
				// Header row matching DSH native Settings sections
				h('div', { className: 'dshsessionstudio-settings-head' },
					h('h2', { className: 'dshsessionstudio-settings-title' }, translate('settings.title')),
					h(PurgeButton, {
						disabled: busy || loadingHost,
						onClick: () => {
							setOrphanNotice(null)
							setOrphanError(null)
							loadHostData(true)
						},
					}, loadingHost ? translate('settings.refreshing') : translate('settings.refresh'))),

				hostError !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, hostError),

				// Card 1: Storage usage overview
				h('section', { className: 'dshsessionstudio-card', 'aria-label': translate('settings.storageTitle') },
					h('div', { className: 'dshsessionstudio-stats-grid' },
						h('div', { className: 'dshsessionstudio-stat-cell' },
							h('div', { className: 'dshsessionstudio-stat-label' }, translate('settings.storageTitle')),
							h('div', { className: 'dshsessionstudio-stat-value' }, totalSizeText),
							h('div', { className: 'dshsessionstudio-stat-sub' }, totalDetailText)),
						h('div', { className: 'dshsessionstudio-stat-cell' },
							h('div', { className: 'dshsessionstudio-stat-label' }, translate('settings.countsTitle')),
							h('div', { className: 'dshsessionstudio-stat-value' }, `${totalActiveCount} / ${totalArchivedCount}`),
							h('div', { className: 'dshsessionstudio-stat-sub' }, translate('settings.countsSub'))),
						h('div', { className: 'dshsessionstudio-stat-cell' },
							h('div', { className: 'dshsessionstudio-stat-label' }, translate('settings.selectedTitle')),
							h('div', { className: 'dshsessionstudio-stat-value' },
								selectedCount > 0
									? (hasSelectedBytes ? formatBytes(selectedBytes) : translate('settings.selectedShort', { count: selectedCount }))
									: '0'),
							h('div', { className: 'dshsessionstudio-stat-sub' },
								selectedCount > 0
									? translate('bulk.selectedCount', { count: selectedCount })
									: translate('settings.selectedNone'))))),

				// Card 2: One-click orphan subagent sweep
				h('section', { className: 'dshsessionstudio-card', 'aria-label': translate('settings.orphans.title') },
					h('div', { className: 'dshsessionstudio-card-row' },
						h('div', { className: 'dshsessionstudio-card-copy' },
							h('div', { className: 'dshsessionstudio-card-title' }, translate('settings.orphans.title')),
							h('div', { className: 'dshsessionstudio-card-desc' }, translate('settings.orphans.desc')),
							h('div', {
								className: stats.orphanCount > 0 ? 'dshsessionstudio-orphan-status dshsessionstudio-orphan-status-found' : 'dshsessionstudio-orphan-status',
							}, orphanStatusText)),
						h('div', { className: 'dshsessionstudio-card-actions' },
							orphanConfirming
								? h(Fragment, null,
									h(PurgeButton, { disabled: busy, onClick: () => setOrphanConfirming(false) }, translate('cancel')),
									h(PurgeButton, {
										danger: true,
										disabled: busy || stats.sweepableOrphanCount === 0,
										onClick: runOrphanSweep,
									}, translate('settings.orphans.confirmAction', { count: stats.sweepableOrphanCount })))
								: h(PurgeButton, {
									danger: stats.sweepableOrphanCount > 0,
									disabled: busy || stats.sweepableOrphanCount === 0,
									onClick: () => { setOrphanConfirming(true); setOrphanError(null); setOrphanNotice(null) },
								}, stats.sweepableOrphanCount > 0
									? translate('settings.orphans.sweepAction', { count: stats.sweepableOrphanCount })
									: translate('settings.orphans.sweepIdle')))),
					sweepingOrphans && h('div', { className: 'dshsessionstudio-status', role: 'status' }, translate('settings.orphans.pending')),
					orphanNoticeText !== null && !sweepingOrphans && h('div', {
						className: orphanNotice.skipped > 0 ? 'dshsessionstudio-bulk-result-warn' : 'dshsessionstudio-bulk-result-ok',
						role: 'status',
					}, orphanNoticeText),
					orphanError !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, orphanError)),

				// Card 3: Bulk permanent-delete management list
				h('section', { className: 'dshsessionstudio-card dshsessionstudio-card-stack', 'aria-label': translate('bulk.title') },
					h('div', { className: 'dshsessionstudio-card-copy' },
						h('div', { className: 'dshsessionstudio-card-title' }, translate('bulk.title')),
						h('div', { className: 'dshsessionstudio-card-desc' }, translate('bulk.desc'))),

					// Filter pills + workspace selector + search + sort toggle
					h('div', { className: 'dshsessionstudio-bulk-controls' },
						h('div', { className: 'dshsessionstudio-bulk-filter-row' },
							h('div', { className: 'dshsessionstudio-bulk-filters', role: 'tablist' },
								filterButtons.map((btn) => h('button', {
									key: btn.key,
									type: 'button',
									role: 'tab',
									'aria-selected': filter === btn.key ? 'true' : 'false',
									className: filter === btn.key
										? 'dshsessionstudio-chip dshsessionstudio-chip-active'
										: 'dshsessionstudio-chip',
									disabled: busy,
									onClick: () => { setFilter(btn.key); lastAnchorRef.current = null },
								}, btn.label))),
							workspaces.length > 0 && h('select', {
								className: 'dshsessionstudio-select',
								value: activeWorkspaceFilter,
								disabled: busy,
								'aria-label': translate('settings.workspaceFilterLabel'),
								onChange: (event) => { setWorkspaceFilter(event.target.value); lastAnchorRef.current = null },
							},
								h('option', { value: 'all' }, translate('settings.allWorkspaces', { count: survivingRows.length })),
								workspaces.map((ws) => h('option', { key: ws.workspaceId, value: ws.workspaceId },
									`${ws.title} (${ws.count})`)))),
						h('div', { className: 'dshsessionstudio-bulk-search-row' },
							h('input', {
								type: 'search',
								className: 'dshsessionstudio-bulk-search',
								value: query,
								disabled: busy,
								placeholder: translate('bulk.searchPlaceholder'),
								'aria-label': translate('bulk.searchPlaceholder'),
								onChange: (event) => { setQuery(event.target.value); lastAnchorRef.current = null },
							}),
							h('div', { className: 'dshsessionstudio-sort-group', role: 'group', 'aria-label': translate('settings.sortLabel') },
								h('button', {
									type: 'button',
									'aria-pressed': sortBy === 'recent' ? 'true' : 'false',
									className: sortBy === 'recent' ? 'dshsessionstudio-chip dshsessionstudio-chip-active' : 'dshsessionstudio-chip',
									disabled: busy,
									onClick: () => { setSortBy('recent'); lastAnchorRef.current = null },
								}, translate('settings.sortRecent')),
								h('button', {
									type: 'button',
									'aria-pressed': sortBy === 'size' ? 'true' : 'false',
									className: sortBy === 'size' ? 'dshsessionstudio-chip dshsessionstudio-chip-active' : 'dshsessionstudio-chip',
									disabled: busy,
									onClick: () => { setSortBy('size'); lastAnchorRef.current = null },
								}, translate('settings.sortSize'))))),

					// Selection toolbar
					h('div', { className: 'dshsessionstudio-bulk-toolbar' },
						h('div', { className: 'dshsessionstudio-bulk-toolbar-left' },
							h('button', {
								type: 'button',
								className: 'dshsessionstudio-link-btn',
								disabled: busy || visibleSelectable.length === 0,
								onClick: toggleSelectAllVisible,
							}, allVisibleSelected ? translate('bulk.deselectAll') : translate('bulk.selectAll')),
							selectedCount > 0 && h('button', {
								type: 'button',
								className: 'dshsessionstudio-link-btn dshsessionstudio-link-muted',
								disabled: busy,
								onClick: clearSelection,
							}, translate('settings.clearSelection'))),
						h('span', { className: 'dshsessionstudio-bulk-meta' },
							`${translate('bulk.selectedCount', { count: selectedCount })}${sizeHint}${capHint}`)),

					// Scrollable session list with right-aligned disk size column
					h('div', { className: 'dshsessionstudio-bulk-list', role: 'list' },
						visibleRows.length === 0
							? h('div', { className: 'dshsessionstudio-bulk-empty' }, translate('bulk.empty'))
							: visibleRows.map((row, index) => {
								const selectable = isSelectable(row)
								const checked = selectable && eligibleSelectedSet.has(row.sessionId)
								const rowErr = rowErrors.get(row.sessionId)
								const subParts = [
									row.workspaceTitle,
									formatShortDate(row.updatedAt),
									row.childCount > 0 ? translate('settings.subagentBadge', { count: row.childCount }) : '',
								].filter((s) => s !== '')
								const sizeLabel = formatBytes(row.sizeBytes)
								const disabledTitle = row.running
									? translate('bulk.runningTooltip')
									: row.sqlite ? translate('bulk.sqliteTooltip') : undefined
								return h('div', {
									key: row.sessionId,
									role: 'listitem',
									className: checked
										? 'dshsessionstudio-bulk-row dshsessionstudio-bulk-row-selected'
										: selectable
											? 'dshsessionstudio-bulk-row'
											: 'dshsessionstudio-bulk-row dshsessionstudio-bulk-row-disabled',
									title: disabledTitle,
									onClick: (event) => toggleOne(row, index, event.shiftKey),
								},
									h('input', {
										type: 'checkbox',
										className: 'dshsessionstudio-bulk-check',
										checked,
										disabled: busy || !selectable,
										'aria-label': row.displayTitle,
										onClick: (event) => event.stopPropagation(),
										onChange: (event) => toggleOne(row, index, event.nativeEvent?.shiftKey === true),
									}),
									h('div', { className: 'dshsessionstudio-bulk-row-main' },
										h('div', { className: 'dshsessionstudio-bulk-row-top' },
											h('span', { className: 'dshsessionstudio-bulk-row-title' }, row.displayTitle),
											row.running && h('span', { className: 'dshsessionstudio-badge dshsessionstudio-badge-warn' }, translate('bulk.badge.running')),
											row.archived && h('span', { className: 'dshsessionstudio-badge' }, translate('bulk.badge.archived')),
											row.sqlite && h('span', { className: 'dshsessionstudio-badge dshsessionstudio-badge-warn' }, translate('bulk.badge.sqlite'))),
										subParts.length > 0 && h('div', { className: 'dshsessionstudio-bulk-row-sub' }, subParts.join(' · ')),
										rowErr !== undefined && h('div', { className: 'dshsessionstudio-bulk-row-err', role: 'alert' }, rowErr)),
									sizeLabel !== '' && h('span', { className: 'dshsessionstudio-bulk-row-size' }, sizeLabel))
							})),

					// Inline confirmation warning banner
					confirming && h('div', { className: 'dshsessionstudio-bulk-confirm-banner', role: 'alert' },
						translate('bulk.confirmWarn', { count: selectedCount })),

					// Progress / outcome / error banners
					deleting && h('div', { className: 'dshsessionstudio-status', role: 'status' },
						translate('bulk.pending', { count: selectedCount })),
					summary !== null && !deleting && h('div', {
						className: summary.failed > 0 ? 'dshsessionstudio-bulk-result-warn' : 'dshsessionstudio-bulk-result-ok',
						role: 'status',
					}, summary.failed > 0
						? translate('bulk.resultPartial', { succeeded: summary.succeeded, failed: summary.failed })
						: (Number.isFinite(summary.freedBytes) && summary.freedBytes > 0
							? translate('bulk.resultAllOkSize', { succeeded: summary.succeeded, size: formatBytes(summary.freedBytes) })
							: translate('bulk.resultAllOk', { succeeded: summary.succeeded }))),
					error !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, error),

					// Bottom action bar inside Card 3
					h('div', { className: 'dshsessionstudio-card-footer' },
						confirming
							? h(Fragment, null,
								h(PurgeButton, { disabled: busy, autoFocus: true, onClick: () => setConfirming(false) }, translate('bulk.back')),
								h(PurgeButton, { danger: true, disabled: busy || selectedCount === 0, onClick: runBulkDelete },
									translate('bulk.confirmAction', { count: selectedCount })))
							: h(Fragment, null,
								h(PurgeButton, { disabled: busy || selectedCount === 0, onClick: clearSelection }, translate('settings.clearSelection')),
								h(PurgeButton, {
									danger: true,
									disabled: busy || selectedCount === 0,
									onClick: () => { setConfirming(true); setError(null) },
								}, translate('bulk.deleteSelected', { count: selectedCount }))))))
		}

		/**
		 * The notice shown when a session was destroyed but the Host still holds
		 * it in memory, so its row will only leave on the next restart.
		 *
		 * Saying nothing here was the original defect: the row stays, the dialog
		 * closes, and the user is left with a session whose files are gone and no
		 * explanation. DSH exposes no way for a plugin to evict a live host
		 * session — the only disposer is owned by the fiber that created it — so
		 * the notice states the one thing that actually clears it.
		 *
		 * @param props.notice - the notice key identifying the outcome.
		 * @param props.noticeStore - the shared notice store.
		 * @param props.t - locale lookup.
		 * @returns the notice dialog.
		 */
		function DeleteNoticeDialog({ notice, noticeStore, t }) {
			const close = () => noticeStore.set(null)
			return h(PurgeModal, {
				open: true,
				onClose: close,
				closeLabel: t('close'),
				title: t('notice.title'),
				description: t('notice.desc'),
				footer: h(PurgeButton, { autoFocus: true, onClick: close }, t('notice.action')),
			}, h('div', { className: 'dshsessionstudio-status', role: 'status' }, t('notice.detail', { key: String(notice) })))
		}

		/**
		 * One request's dialog body, owning its own pending and error state.
		 *
		 * @param props.request - the pending request.
		 * @param props.requestStore - the shared request store.
		 * @param props.noticeStore - the shared notice store.
		 * @param props.settle - UI reconciliation after a successful deletion.
		 * @param props.t - locale lookup.
		 * @returns the dialog.
		 */
		function DeleteConfirmForm({ request, requestStore, noticeStore, settle, t }) {
			const [deleting, setDeleting] = useState(false)
			const [error, setError] = useState(null)
			const close = () => {
				// Not cancellable while the deletion is in flight.
				if (deleting) return
				requestStore.set(null)
			}
			const confirm = () => {
				setDeleting(true)
				setError(null)
				request.run()
					.then(async (result) => {
						// Only when eviction failed on a live session can the restart notice
						// ever trigger; on that rare degraded path await settle first.
						const needsNoticeCheck = result?.evicted !== true && result?.wasLive === true
						if (needsNoticeCheck) {
							let removed = false
							try {
								removed = (await settle?.(request.sessionId, result)) === true
							} catch (reason) {
								console.warn('dsh-session-studio: post-delete refresh failed', reason)
							}
							setDeleting(false)
							requestStore.set(null)
							if (!removed) {
								noticeStore.set(request.sessionId)
							}
							return
						}

						// Normal fast path (evicted or not live): start settle synchronously
						// so view navigation and local row removal (`handleSessionRemoved`)
						// land immediately, then dismiss the dialog without blocking on the
						// background `sessions.refresh()` round-trip.
						try {
							const pendingSettle = settle?.(request.sessionId, result)
							if (typeof pendingSettle?.catch === 'function') {
								pendingSettle.catch((reason) => {
									console.warn('dsh-session-studio: post-delete refresh failed', reason)
								})
							}
						} catch (reason) {
							console.warn('dsh-session-studio: post-delete refresh failed', reason)
						}
						setDeleting(false)
						requestStore.set(null)
					})
					.catch((reason) => {
						setDeleting(false)
						setError(reason instanceof Error ? reason.message : String(reason))
					})
			}
			return h(PurgeModal, {
				open: true,
				onClose: close,
				closeLabel: t('close'),
				title: t('confirm.title'),
				description: t('confirm.desc', { title: request.displayTitle }),
				footer: h(Fragment, null,
					h(PurgeButton, { disabled: deleting, autoFocus: true, onClick: close }, t('cancel')),
					h(PurgeButton, { danger: true, disabled: deleting, onClick: confirm }, t('confirm.action'))),
			},
				deleting && h('div', { className: 'dshsessionstudio-status', role: 'status' }, t('confirm.pending')),
				error !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, error))
		}

		// ---------------------------------------------------------------------
		// Styles
		// ---------------------------------------------------------------------

		/**
		 * Row and dialog styles, copied from the harness primitives.
		 *
		 * Class names are re-prefixed; colours stay on theme tokens (with
		 * literal fallbacks so a renamed token degrades rather than breaks).
		 * The menu renders in a portal, so these cannot be scoped to the
		 * plugin's own subtree — they go in one `<style>` in `document.head`.
		 */
		const CSS = `
.dshsessionstudio-item-wrap { position: relative; }
.dshsessionstudio-item {
  display: flex; align-items: center; gap: 6px; width: 100%;
  min-height: 34px; padding: 6px 8px; border: none;
  border-radius: var(--dsw-radius-md, 12px);
  background: transparent; cursor: pointer; font-size: 13px; line-height: 20px;
  color: var(--dsw-alias-label-primary); text-align: left;
}
.dshsessionstudio-item:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-item:focus-visible:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover); outline: none;
}
.dshsessionstudio-item:disabled { opacity: 0.4; cursor: not-allowed; }
.dshsessionstudio-item-danger { color: var(--dsw-alias-state-error-primary); }
.dshsessionstudio-item-danger .dshsessionstudio-item-icon { color: var(--dsw-alias-state-error-primary); }
.dshsessionstudio-item-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); }
.dshsessionstudio-item-danger:focus-visible:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger); outline: none;
}
.dshsessionstudio-item-icon {
  display: inline-flex; flex: none; width: 14px; height: 14px;
  align-items: center; justify-content: center; color: var(--dsw-alias-menu-icon);
}
.dshsessionstudio-item-icon svg { width: 14px; height: 14px; }
.dshsessionstudio-item-label {
  flex: 1; min-width: 0; overflow: hidden;
  text-overflow: ellipsis; white-space: nowrap;
}
.dshsessionstudio-separator {
  height: 0.5px; margin: 3px 2px; background: var(--dsw-alias-border-l2);
}
.dshsessionstudio-modal-root {
  pointer-events: auto; position: fixed; inset: 0; z-index: 1000;
  display: flex; align-items: center; justify-content: center;
  padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px;
}
.dshsessionstudio-modal-mask {
  position: absolute; inset: var(--dsh-frame-chrome-top, 0px) 0 0;
  backdrop-filter: var(--dsw-mask-blur, blur(2px));
}
.dshsessionstudio-modal-mask::after {
  content: ''; position: absolute; inset: 0;
  background: var(--dsw-alias-bg-mask-1);
  animation: dshsessionstudio-enter var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease);
}
.dshsessionstudio-modal-dialog {
  box-sizing: border-box; position: relative; z-index: 1;
  display: flex; flex-direction: column; gap: 20px;
  width: min(380px, 100%); padding: 0 0 24px; overflow: hidden; border: 0;
  border-radius: var(--dsw-radius-panel, 28px);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: var(--dsw-elevation-prominent, 0 3px 8px rgba(0,0,0,0.04));
  animation: dshsessionstudio-enter var(--ds-transition-duration, 0.2s) var(--ds-ease-in-out, ease);
}
.dshsessionstudio-modal-dialog:focus { outline: none; }
@keyframes dshsessionstudio-enter { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .dshsessionstudio-modal-mask::after, .dshsessionstudio-modal-dialog { animation: none; }
}
.dshsessionstudio-modal-content { display: flex; flex-direction: column; width: 100%; }
.dshsessionstudio-modal-header {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; padding: 22px 14px 12px 24px;
}
.dshsessionstudio-modal-title {
  margin: 0; font-size: 16px; line-height: 24px; font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-modal-close {
  flex: none; display: inline-flex; align-items: center; justify-content: center;
  width: 28px; height: 28px; border: none;
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent; cursor: pointer; color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-modal-close:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-modal-description {
  margin: 0; padding: 0 24px; font-size: 14px; line-height: 22px;
  font-weight: 400; color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-modal-body {
  display: flex; flex-direction: column; min-width: 0;
  margin-top: 20px; padding: 0 24px;
}
.dshsessionstudio-modal-footer {
  display: flex; align-items: center; justify-content: flex-end;
  gap: 8px; padding: 0 24px;
}
.dshsessionstudio-button {
  box-sizing: border-box; display: inline-flex; align-items: center;
  justify-content: center; gap: 4px; height: 36px; padding: 0 14px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md, 12px);
  cursor: pointer; font-size: 14px; line-height: 22px;
  color: var(--dsw-alias-label-primary); background: transparent;
}
.dshsessionstudio-button:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-button:disabled { cursor: not-allowed; opacity: 0.4; }
.dshsessionstudio-button-danger:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
.dshsessionstudio-status {
  color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px;
}
.dshsessionstudio-error {
  color: var(--dshsessionstudio-error, var(--dsw-alias-state-error-primary));
  margin-top: 8px; font-size: 12px; line-height: 18px;
}
.dshsessionstudio-settings {
  width: 100%; min-width: 0; padding: 8px 0;
  display: flex; flex-direction: column; gap: 16px;
  color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-settings-head {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
}
.dshsessionstudio-settings-title {
  margin: 0; font-size: 18px; line-height: 28px; font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-card {
  box-sizing: border-box; min-width: 0; padding: 14px 16px;
  border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2));
  border-radius: var(--dsw-radius-xl, 16px);
  background: var(--dsw-alias-settings-card-fill, transparent);
}
.dshsessionstudio-card-stack {
  display: flex; flex-direction: column; gap: 12px;
}
.dshsessionstudio-card-row {
  display: flex; align-items: center; justify-content: space-between;
  gap: 16px; flex-wrap: wrap;
}
.dshsessionstudio-card-copy {
  flex: 1; min-width: 200px; display: flex; flex-direction: column; gap: 3px;
}
.dshsessionstudio-card-title {
  font-size: 14px; line-height: 22px; font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-card-desc {
  font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-card-actions {
  display: flex; align-items: center; gap: 8px; flex: none;
}
.dshsessionstudio-card-footer {
  display: flex; align-items: center; justify-content: flex-end; gap: 8px;
  padding-top: 4px;
}
.dshsessionstudio-stats-grid {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px;
}
@media (max-width: 560px) {
  .dshsessionstudio-stats-grid { grid-template-columns: 1fr; }
}
.dshsessionstudio-stat-cell {
  min-width: 0; display: flex; flex-direction: column; gap: 2px;
}
.dshsessionstudio-stat-label {
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-stat-value {
  font-size: 20px; line-height: 28px; font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dshsessionstudio-stat-sub {
  font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-orphan-status {
  margin-top: 4px; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-orphan-status-found {
  color: var(--dsw-alias-label-primary); font-weight: 500;
}
.dshsessionstudio-bulk-controls {
  display: flex; flex-direction: column; gap: 8px; flex: none;
}
.dshsessionstudio-bulk-filter-row {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; flex-wrap: wrap;
}
.dshsessionstudio-bulk-filters {
  display: flex; flex-wrap: wrap; gap: 6px;
}
.dshsessionstudio-bulk-search-row {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.dshsessionstudio-sort-group {
  display: inline-flex; align-items: center; gap: 4px; flex: none;
}
.dshsessionstudio-select {
  box-sizing: border-box; height: 28px; max-width: 210px; padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2, transparent));
  color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px;
  cursor: pointer; outline: none;
}
.dshsessionstudio-select:focus { border-color: var(--dsw-alias-label-secondary); }
.dshsessionstudio-select:disabled { opacity: 0.4; cursor: not-allowed; }
.dshsessionstudio-chip {
  box-sizing: border-box; height: 28px; padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: transparent; cursor: pointer; font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-label-secondary); max-width: 180px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dshsessionstudio-chip:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-chip-active {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover);
  border-color: var(--dsw-alias-border-l2); font-weight: 500;
}
.dshsessionstudio-bulk-search {
  box-sizing: border-box; flex: 1; min-width: 160px; height: 32px; padding: 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-bg-layer-1, transparent);
  color: var(--dsw-alias-label-primary); font-size: 13px; outline: none;
}
.dshsessionstudio-bulk-search:focus { border-color: var(--dsw-alias-label-secondary); }
.dshsessionstudio-bulk-toolbar {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; flex: none; font-size: 12px; line-height: 18px;
}
.dshsessionstudio-bulk-toolbar-left {
  display: inline-flex; align-items: center; gap: 12px;
}
.dshsessionstudio-link-btn {
  padding: 0; border: none; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-primary); font-size: 12px; font-weight: 500;
}
.dshsessionstudio-link-btn:hover:not(:disabled) { text-decoration: underline; }
.dshsessionstudio-link-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.dshsessionstudio-link-muted { color: var(--dsw-alias-label-secondary); font-weight: 400; }
.dshsessionstudio-bulk-meta {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.dshsessionstudio-bulk-list {
  min-height: 140px; max-height: 360px; overflow-y: auto;
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-md, 12px);
  padding: 4px;
}
.dshsessionstudio-bulk-empty {
  padding: 28px 12px; text-align: center; font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-bulk-row {
  display: flex; align-items: flex-start; gap: 10px; padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px); cursor: pointer;
}
.dshsessionstudio-bulk-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-bulk-row-selected { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-bulk-row-disabled { opacity: 0.5; cursor: not-allowed; }
.dshsessionstudio-bulk-check { margin: 3px 0 0; flex: none; cursor: pointer; }
.dshsessionstudio-bulk-row-disabled .dshsessionstudio-bulk-check { cursor: not-allowed; }
.dshsessionstudio-bulk-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.dshsessionstudio-bulk-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dshsessionstudio-bulk-row-title {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-bulk-row-sub {
  font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dshsessionstudio-bulk-row-size {
  flex: none; margin-top: 2px; font-size: 12px; line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-bulk-row-err {
  font-size: 11px; line-height: 16px; color: var(--dsw-alias-state-error-primary);
}
.dshsessionstudio-badge {
  flex: none; padding: 1px 6px; border-radius: 6px; font-size: 11px; line-height: 16px;
  background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-badge-warn {
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
.dshsessionstudio-bulk-confirm-banner {
  flex: none; padding: 8px 12px; border-radius: var(--dsw-radius-sm, 8px);
  font-size: 12px; line-height: 18px;
  color: var(--dsw-alias-state-error-primary);
  background: var(--dsw-alias-interactive-bg-hover-danger);
}
.dshsessionstudio-bulk-result-ok {
  flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-bulk-result-warn {
  flex: none; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary);
}
`

		/** Dictionary for both shipped locales. */
		const DICTIONARIES = {
			zh: {
				'menu.deleteSession': '删除会话',
				'menu.deleteArchived': '删除归档',
				'confirm.title': '永久删除这个会话？',
				'confirm.desc': '“{title}”的对话记录、工作区记录、缓存与文件快照将被彻底清除，无法恢复。',
				'confirm.action': '确认删除',
				'confirm.pending': '正在删除…',
				'notice.title': '记录已删除，但这一行还在',
				'notice.desc': '对话记录、工作区数据与文件快照已被彻底清除，无法恢复。',
				'notice.detail': '这个会话当前还在 DSH 进程里运行着，所以它的条目会被重新列出来，直到重启 DSH 才会消失。重启后就不会再出现了。',
				'notice.action': '知道了',
				'settings.nav': '会话管理',
				'settings.title': '会话管理',
				'settings.refresh': '刷新统计',
				'settings.refreshing': '刷新中…',
				'settings.loading': '统计中…',
				'settings.storageTitle': '总占用空间',
				'settings.storageSub': '共 {sessions} 个会话',
				'settings.storageSubWithChildren': '共 {sessions} 个会话（另含 {subagents} 个子对话）',
				'settings.countsTitle': '未归档 / 已归档',
				'settings.countsSub': '侧边栏主会话统计',
				'settings.selectedTitle': '已选预计释放',
				'settings.selectedShort': '{count} 个',
				'settings.selectedNone': '尚未勾选会话',
				'settings.orphans.title': '残留子对话清理',
				'settings.orphans.desc': '原对话已删除但仍残留在硬盘里的子对话（侧边栏不可见），清理可安全释放空间。',
				'settings.orphans.checking': '正在检查残留子对话…',
				'settings.orphans.none': '当前没有残留子对话',
				'settings.orphans.found': '发现 {count} 个残留子对话，共占 {size}',
				'settings.orphans.foundWithSqlite': '发现 {count} 个残留子对话（共 {size}，其中 {sqlite} 个为数据库存储暂不支持直接清理）',
				'settings.orphans.sweepAction': '一键清理（{count}）',
				'settings.orphans.sweepIdle': '无需清理',
				'settings.orphans.confirmAction': '确认清理（{count}）',
				'settings.orphans.pending': '正在清理残留子对话…',
				'settings.orphans.resultNone': '当前没有可清理的残留子对话。',
				'settings.orphans.resultOk': '已清理 {swept} 个残留子对话。',
				'settings.orphans.resultOkSize': '已清理 {swept} 个残留子对话，释放约 {size}。',
				'settings.orphans.resultPartial': '已清理 {swept} 个残留子对话，跳过 {skipped} 个（可能仍在运行或为数据库存储）。',
				'settings.orphans.resultPartialSize': '已清理 {swept} 个残留子对话（释放约 {size}），跳过 {skipped} 个（可能仍在运行或为数据库存储）。',
				'settings.workspaceFilterLabel': '按工作区筛选',
				'settings.allWorkspaces': '全部工作区（{count}）',
				'settings.sortLabel': '排序方式',
				'settings.sortRecent': '按时间',
				'settings.sortSize': '按大小',
				'settings.clearSelection': '清空已选',
				'settings.subagentBadge': '含 {count} 个子对话',
				'bulk.title': '批量永久删除会话',
				'bulk.desc': '勾选要彻底清除的会话。删除后对话记录、下属子对话、缓存与文件快照无法恢复。',
				'bulk.filter.all': '全部',
				'bulk.filter.active': '未归档',
				'bulk.filter.archived': '已归档',
				'bulk.searchPlaceholder': '按会话标题或工作区搜索…',
				'bulk.selectAll': '全选当前列表',
				'bulk.deselectAll': '取消全选',
				'bulk.selectedCount': '已选 {count} 个会话',
				'bulk.limitReached': '单次最多 {max} 个',
				'bulk.empty': '没有符合条件的会话。',
				'bulk.badge.running': '运行中',
				'bulk.badge.archived': '已归档',
				'bulk.badge.sqlite': '数据库存储',
				'bulk.runningTooltip': '这个会话正在运行，停止后才能删除。',
				'bulk.sqliteTooltip': '这个会话保存在新版数据库存储中，暂不支持直接批量删除。',
				'bulk.deleteSelected': '永久删除所选（{count}）',
				'bulk.confirmWarn': '即将永久销毁选中的 {count} 个会话（含下属子对话、缓存与文件快照），此操作无法恢复！',
				'bulk.confirmAction': '确认永久删除（{count}）',
				'bulk.back': '返回修改',
				'bulk.pending': '正在永久删除 {count} 个会话…',
				'bulk.resultAllOk': '已永久删除 {succeeded} 个会话。',
				'bulk.resultAllOkSize': '已永久删除 {succeeded} 个会话，释放约 {size}。',
				'bulk.resultPartial': '已永久删除 {succeeded} 个会话，跳过 {failed} 个（原因见下方红字）。',
				'bulk.rowFailed': '删除失败',
				'cancel': '取消',
				'close': '关闭',
			},
			en: {
				'menu.deleteSession': 'Delete session',
				'menu.deleteArchived': 'Delete archive',
				'confirm.title': 'Permanently delete this session?',
				'confirm.desc': 'The conversation log, workspace records, cache and file snapshots for “{title}” will be destroyed. This cannot be undone.',
				'confirm.action': 'Delete',
				'confirm.pending': 'Deleting…',
				'notice.title': 'Records deleted, but the row is still there',
				'notice.desc': 'The conversation log, workspace data and file snapshots were destroyed. This cannot be undone.',
				'notice.detail': 'This session is still held by the running DSH process, so its row keeps being listed and will only disappear after you restart DSH.',
				'notice.action': 'Got it',
				'settings.nav': 'Session management',
				'settings.title': 'Session management',
				'settings.refresh': 'Refresh',
				'settings.refreshing': 'Refreshing…',
				'settings.loading': 'Calculating…',
				'settings.storageTitle': 'Total disk usage',
				'settings.storageSub': '{sessions} sessions',
				'settings.storageSubWithChildren': '{sessions} sessions (+ {subagents} subagents)',
				'settings.countsTitle': 'Active / Archived',
				'settings.countsSub': 'Sidebar sessions',
				'settings.selectedTitle': 'Selected to free',
				'settings.selectedShort': '{count} selected',
				'settings.selectedNone': 'No sessions selected',
				'settings.orphans.title': 'Orphan subagent cleanup',
				'settings.orphans.desc': 'Subagent threads left on disk after their parent conversation was deleted (hidden from the sidebar).',
				'settings.orphans.checking': 'Checking for orphan subagents…',
				'settings.orphans.none': 'No orphan subagents found',
				'settings.orphans.found': 'Found {count} orphan subagents using {size}',
				'settings.orphans.foundWithSqlite': 'Found {count} orphan subagents ({size}; {sqlite} stored in SQLite cannot be swept directly)',
				'settings.orphans.sweepAction': 'Clean up ({count})',
				'settings.orphans.sweepIdle': 'Nothing to clean',
				'settings.orphans.confirmAction': 'Confirm cleanup ({count})',
				'settings.orphans.pending': 'Cleaning up orphan subagents…',
				'settings.orphans.resultNone': 'No sweepable orphan subagents remain.',
				'settings.orphans.resultOk': 'Cleaned up {swept} orphan subagents.',
				'settings.orphans.resultOkSize': 'Cleaned up {swept} orphan subagents, freed ~{size}.',
				'settings.orphans.resultPartial': 'Cleaned up {swept} orphan subagents, skipped {skipped} (running or SQLite).',
				'settings.orphans.resultPartialSize': 'Cleaned up {swept} orphan subagents (~{size} freed), skipped {skipped}.',
				'settings.workspaceFilterLabel': 'Filter by workspace',
				'settings.allWorkspaces': 'All workspaces ({count})',
				'settings.sortLabel': 'Sort order',
				'settings.sortRecent': 'Recent',
				'settings.sortSize': 'Largest',
				'settings.clearSelection': 'Clear selection',
				'settings.subagentBadge': '+{count} subagents',
				'bulk.title': 'Bulk permanently delete sessions',
				'bulk.desc': 'Select sessions to destroy permanently. Logs, subagent children, caches and rewind snapshots cannot be recovered.',
				'bulk.filter.all': 'All',
				'bulk.filter.active': 'Active',
				'bulk.filter.archived': 'Archived',
				'bulk.searchPlaceholder': 'Search by session title or workspace…',
				'bulk.selectAll': 'Select all shown',
				'bulk.deselectAll': 'Deselect all',
				'bulk.selectedCount': '{count} selected',
				'bulk.limitReached': 'max {max} per batch',
				'bulk.empty': 'No sessions match this filter.',
				'bulk.badge.running': 'Running',
				'bulk.badge.archived': 'Archived',
				'bulk.badge.sqlite': 'SQLite',
				'bulk.runningTooltip': 'This session is running; stop it before deleting.',
				'bulk.sqliteTooltip': 'Stored in DSH SQLite storage; direct folder deletion is not supported yet.',
				'bulk.deleteSelected': 'Permanently delete ({count})',
				'bulk.confirmWarn': 'Permanently destroying {count} selected sessions (including subagent children, caches and snapshots). This cannot be undone!',
				'bulk.confirmAction': 'Confirm permanent delete ({count})',
				'bulk.back': 'Back',
				'bulk.pending': 'Permanently deleting {count} sessions…',
				'bulk.resultAllOk': 'Permanently deleted {succeeded} sessions.',
				'bulk.resultAllOkSize': 'Permanently deleted {succeeded} sessions, freed ~{size}.',
				'bulk.resultPartial': 'Deleted {succeeded} sessions, skipped {failed} (see details below).',
				'bulk.rowFailed': 'Delete failed',
				'cancel': 'Cancel',
				'close': 'Close',
			},
		}

		/**
		 * Ask the Host half to delete one session.
		 *
		 * The route sits behind Connection's `/api` route, so the
		 * Host/Origin fence and the browser-session cookie are applied before
		 * the handler runs and no token is handled here. The URL is
		 * document-relative so a mount prefix keeps working.
		 *
		 * @param sessionId - the session to destroy.
		 * @returns resolution once the Host confirms deletion.
		 * @throws with the Host's own message when it refuses.
		 */
		async function requestPurge(sessionId) {
			const override = Number(globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__)
			const timeoutMs = Number.isFinite(override) && override > 0 ? override : DELETE_TIMEOUT_MS
			const controller = typeof AbortController === 'function' ? new AbortController() : null
			let timedOut = false
			const timer = controller !== null && typeof globalThis.setTimeout === 'function'
				? globalThis.setTimeout(() => {
					timedOut = true
					controller.abort()
				}, timeoutMs)
				: null
			let response
			try {
				const init = {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ sessionId }),
				}
				if (controller !== null) init.signal = controller.signal
				response = await fetch(DELETE_ROUTE, init)
			} catch (reason) {
				if (timedOut === true) {
					throw new Error('删除请求超时（超过 30 秒未收到响应）。请求可能已在宿主执行，请核对会话列表后再决定是否重试。')
				}
				throw new Error('无法连接到 Harness 主进程：' + String(reason?.message ?? reason))
			} finally {
				if (timer !== null) globalThis.clearTimeout?.(timer)
			}
			let payload = null
			try {
				payload = await response.json()
			} catch {
				// Fall through to the status-based message below.
			}
			if (payload !== null && payload.ok === true) return payload
			const message = typeof payload?.message === 'string' && payload.message !== ''
				? payload.message
				: `删除失败（HTTP ${response.status}）`
			throw new Error(message)
		}

		/**
		 * Call the multiplexed Host management API with timeout protection.
		 *
		 * @param body - JSON payload (must include `action`).
		 * @param defaultTimeoutMs - timeout before aborting.
		 * @returns the parsed `ok: true` payload.
		 */
		async function requestApi(body, defaultTimeoutMs) {
			const override = Number(globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__)
			const timeoutMs = Number.isFinite(override) && override > 0 ? override : defaultTimeoutMs
			const controller = typeof AbortController === 'function' ? new AbortController() : null
			let timedOut = false
			const timer = controller !== null && typeof globalThis.setTimeout === 'function'
				? globalThis.setTimeout(() => {
					timedOut = true
					controller.abort()
				}, timeoutMs)
				: null
			let response
			try {
				const init = {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body),
				}
				if (controller !== null) init.signal = controller.signal
				response = await fetch(API_ROUTE, init)
			} catch (reason) {
				if (timedOut === true) {
					throw new Error(`请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒未收到响应）。部分操作可能已在宿主执行，请核对会话列表后再决定是否重试。`)
				}
				throw new Error('无法连接到 Harness 主进程：' + String(reason?.message ?? reason))
			} finally {
				if (timer !== null) globalThis.clearTimeout?.(timer)
			}
			let payload = null
			try {
				payload = await response.json()
			} catch {
				// Fall through to status message.
			}
			if (payload !== null && payload.ok === true) return payload
			const message = typeof payload?.message === 'string' && payload.message !== ''
				? payload.message
				: `操作失败（HTTP ${response.status}）`
			throw new Error(message)
		}

		/** Ask the Host for persisted session metadata (disk sizes, orphans & SQLite flags). */
		function requestHostList(refresh = false) {
			return requestApi(refresh ? { action: 'list', refresh: true } : { action: 'list' }, DELETE_TIMEOUT_MS)
		}

		/** Ask the Host to permanently delete a batch of sessions (up to 200). */
		function requestBulkPurge(sessionIds) {
			return requestApi({ action: 'deleteMany', sessionIds }, BULK_DELETE_TIMEOUT_MS)
		}

		/** Ask the Host to sweep all idle orphaned subagent sessions. */
		function requestSweepOrphans() {
			return requestApi({ action: 'sweepOrphans' }, BULK_DELETE_TIMEOUT_MS)
		}

		/**
		 * Reconcile the UI after a bulk deletion:
		 * 1. If the currently open main-view session was deleted, switch to a
		 *    surviving unarchived session (preferring same cwd; never startSession).
		 * 2. Immediately drop every succeeded id from the Client catalog.
		 * 3. Re-pull the catalog in the background so any stale in-flight pull settles.
		 *
		 * @param ctx - the Client plugin context.
		 * @param deletedIds - session ids confirmed deleted by the Host.
		 */
		async function settleAfterBulkDelete(ctx, deletedIds) {
			if (!Array.isArray(deletedIds) || deletedIds.length === 0) return true
			try {
				const sessions = ctx.get('sessions')
				const uiWorkspace = ctx.get('uiWorkspace')
				const deletedSet = new Set(deletedIds)
				const snapshot = sessions?.list?.getSnapshot?.()
				const byId = snapshot?.byId ?? {}

				// Navigate away once if the active main-view session was among those deleted.
				const activeDeleted = deletedIds.find((id) => (byId[id]?.retainedBy?.mainView ?? 0) > 0)
				if (activeDeleted !== undefined) {
					const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : []
					const archived = new Set(ctx.get('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds ?? [])
					const others = ids.filter((id) => !deletedSet.has(id) && byId[id] !== undefined && !archived.has(id))
					const cwd = byId[activeDeleted]?.cwd
					const replacement = others.find((id) => byId[id].blank !== true && cwd !== undefined && byId[id].cwd === cwd)
						?? others.find((id) => byId[id].blank !== true)
						?? others.find((id) => byId[id].blank === true)
						?? others[0]
					try {
						if (replacement !== undefined) uiWorkspace?.openSession?.(replacement)
					} catch (reason) {
						console.warn('dsh-session-studio: could not leave the deleted session', reason)
					}
				}

				for (const id of deletedIds) {
					try {
						sessions?.handleSessionRemoved?.(id)
					} catch {}
				}

				for (let attempt = 0; attempt < 3; attempt++) {
					await sessions?.refresh?.()
					const curById = ctx.get('sessions')?.list?.getSnapshot?.()?.byId ?? {}
					if (deletedIds.every((id) => curById[id] === undefined)) return true
				}
				const finalById = ctx.get('sessions')?.list?.getSnapshot?.()?.byId ?? {}
				return deletedIds.every((id) => finalById[id] === undefined)
			} catch (reason) {
				console.warn('dsh-session-studio: post-bulk-delete refresh failed', reason)
				return false
			}
		}

		/**
		 * Choose an existing Session to show once the current one is gone.
		 *
		 * A Session in the same working directory wins, so the view stays in
		 * the Workspace the user was working in; a non-blank Session is
		 * preferred over an untouched one. Archived Sessions are skipped,
		 * because the harness refuses to open one. Nothing is ever created: a
		 * blank row already in the catalog is a real, existing Session and is
		 * used as a last resort so the view has somewhere to land.
		 *
		 * @param ctx - the Client plugin context, for the archive set.
		 * @param sessions - the Client sessions service, when present.
		 * @param sessionId - the Session being destroyed.
		 * @returns an id to open, or undefined when the catalog is empty.
		 */
		function replacementFor(ctx, sessions, sessionId) {
			const snapshot = sessions?.list?.getSnapshot?.()
			const ids = Array.isArray(snapshot?.ids) ? snapshot.ids : []
			const byId = snapshot?.byId ?? {}
			// The archive set lives on the workspaces service, not the catalog.
			const archived = new Set(ctx.get('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds ?? [])
			const others = ids.filter((id) => id !== sessionId && byId[id] !== undefined && !archived.has(id))
			const cwd = byId[sessionId]?.cwd
			return others.find((id) => byId[id].blank !== true && cwd !== undefined && byId[id].cwd === cwd)
				?? others.find((id) => byId[id].blank !== true)
				?? others.find((id) => byId[id].blank === true)
				?? others[0]
		}

		/**
		 * Bring the UI back in line with the deletion the Host just performed.
		 *
		 * The deletion happens entirely on the Host's filesystem, so nothing
		 * here announces it: the sidebar catalog is pulled from the Host and
		 * would otherwise keep showing the row. Three traps live in that pull,
		 * and all are handled here.
		 *
		 * 1. `uiWorkspace.startSession()` must never be used to leave the view.
		 *    Its contract is "Start a New Session flow and navigate to its
		 *    Session" — it is the Ctrl+N action, and it CREATES a Session.
		 *    Destroying one row must not leave a fresh blank Session behind, so
		 *    the view moves to an existing Session instead, and stays put when
		 *    the catalog has none.
		 * 2. `sessions.refresh()` is single-flight: a pull already in flight
		 *    when the deletion landed resolves with a list that still carries
		 *    the deleted row, and no new pull is issued. The catalog is
		 *    therefore re-checked and the pull repeated while the row is still
		 *    listed, which is what makes the row actually disappear.
		 * 3. An archived row is listed from the registry's archive set, not
		 *    only from the catalog. Deleting an archived Session therefore has
		 *    to drop that membership too, or the row survives as a ghost whose
		 *    files are already gone. The Host does this in the same operation;
		 *    the Client's own archive set is refreshed here so the row leaves
		 *    the archived section without waiting for a reconnect.
		 * 4. The row can still be re-added by the HOST, and that is outside the
		 *    Client's reach. The Host catalog is a union of persisted records and
		 *    live sessions (`dsh-session-query/lib/index.js:95-116`,
		 *    `SessionCorpus.listSessions()`), and the live part wins by id, so a
		 *    session still attached in the Host's SessionStore is re-listed on
		 *    EVERY pull no matter how often the Client refreshes. Only a process
		 *    restart empties that store. Two earlier explanations for the
		 *    surviving row were wrong and are deliberately not relied on here: a
		 *    resident Client reference does NOT re-inject an ordinary row
		 *    (`projectList()` re-injects only rows that have a
		 *    `subagentAddress`), and a pull cannot resurrect a row either
		 *    (`mergeOrderedBaseline` keeps only ids present in the fresh Host
		 *    baseline). So when the Host reports the session was still live, the
		 *    honest outcome is a notice, not a silent no-op.
		 *
		 * Every service is optional and read through `ctx.get`, so a
		 * composition without them still deletes; it just refreshes later.
		 *
		 * @param ctx - the Client plugin context.
		 * @param sessionId - the session that was deleted.
		 * @returns whether the row is gone from the Client catalog.
		 */
		async function settleAfterDelete(ctx, sessionId, result) {
			try {
				const sessions = ctx.get('sessions')
				const uiWorkspace = ctx.get('uiWorkspace')
				const row = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]
				if ((row?.retainedBy?.mainView ?? 0) > 0) {
					const replacement = replacementFor(ctx, sessions, sessionId)
					// Best-effort: an unknown or already-gone target must not stop
					// the row from being removed by the steps below.
					try {
						if (replacement !== undefined) uiWorkspace?.openSession?.(replacement)
					} catch (reason) {
						console.warn('dsh-session-studio: could not leave the deleted session', reason)
					}
				}

				// Tell the Session Controller the Session is gone. This is the
				// harness's own removal path (`handleSessionRemoved`): it records
				// a `remove` mutation, so the id leaves `summaries` on the next
				// publish.
				try {
					sessions?.handleSessionRemoved?.(sessionId)
				} catch {
					// A composition without the Controller refreshes later instead.
				}

				// Deliberately NOT calling `uiWorkspace.archiveSession()` here.
				// Archiving is not hiding: the sidebar renders the ARCHIVED view
				// from the same catalog filtered by `archived.has(id)`
				// (`case "only"` in `sessionVisible`, dsh-client-ui-workspace
				// client.js:363). Archiving therefore RELOCATES the row into the
				// archived section instead of removing it, which is exactly the
				// reported bug. The Host evicts the session from its live store
				// instead, so the id leaves the catalog and disappears from every
				// view at once.

				// Re-pull so the catalog reflects the eviction, then judge success by
				// catalog membership. This is the right test now: the Host has
				// evicted the session, so the catalog no longer lists it — and the
				// catalog is what BOTH the default and the archived view render
				// from, so leaving it is what removes the row everywhere.
				for (let attempt = 0; attempt < 4; attempt++) {
					await sessions?.refresh?.()
					if (rowIsGone(ctx, sessionId)) return true
				}
				return rowIsGone(ctx, sessionId)
			} catch (reason) {
				// Settling is cosmetic: the deletion already happened, so a
				// failure here must not be reported as a failed deletion.
				console.warn('dsh-session-studio: post-delete refresh failed', reason)
				return false
			}
		}

		/**
		 * Whether a session's row has left the catalog entirely.
		 *
		 * This is the only condition that removes a row from BOTH sidebar views,
		 * because both render from the same catalog and differ only in how they
		 * filter it by the archive set:
		 *
		 *     case "default": return !archived.has(session.id)   // archived => hidden
		 *     case "only":    return  archived.has(session.id)   // archived => shown
		 *
		 * No single archive membership satisfies both, so "gone from the catalog"
		 * is the property to assert. The Host makes it true by evicting the
		 * session from its `SessionStore`, which is what stops the catalog union
		 * (`persisted ∪ live`, dsh-session-query/lib/index.js:95-116) from
		 * re-listing it.
		 *
		 * @param ctx - the Client plugin context.
		 * @param sessionId - the session that was deleted.
		 * @returns whether the id has left the catalog.
		 */
		function rowIsGone(ctx, sessionId) {
			return ctx.get('sessions')?.list?.getSnapshot?.()?.byId?.[sessionId] === undefined
		}

		// ---------------------------------------------------------------------
		// Workspace ordering: recent activity first
		// ---------------------------------------------------------------------

		/**
		 * How long a Workspace first seen empty keeps the top slot.
		 *
		 * The rule is "until it has a Session, or until you leave it". The second
		 * half is not observable from a Client plugin — nothing here can tell
		 * what the user is looking at — so this window stands in for it: a
		 * Workspace the user just created stays findable, and one that was
		 * created and forgotten stops squatting on the top slot.
		 */
		const NEW_WORKSPACE_GRACE_MS = 120000

		/** How often a deferred order re-checks whether the list is still in use. */
		const ORDERING_SETTLE_MS = 250

		/**
		 * Sessions that take part in their Workspace's recency rank.
		 *
		 * This mirrors the sidebar's own visibility rules, because ranking by a
		 * row the list does not draw is the defect worth preventing:
		 * `sessionVisible` rejects `origin === 'subagent'` outright, and an
		 * archived Session is relocated into the archived view rather than shown
		 * beside its siblings.
		 *
		 * @param workspace - one Workspace projection row.
		 * @param byId - the Session catalog keyed by Session id.
		 * @param archived - the registry-global archive set.
		 * @returns the participating Session rows.
		 */
		function rankedSessions(workspace, byId, archived) {
			const rows = []
			for (const id of workspace.sessionIds ?? []) {
				const row = byId[id]
				if (row === undefined) continue
				if (row.origin === 'subagent' || row.origin === 'side') continue
				if (archived.has(id)) continue
				rows.push(row)
			}
			return rows
		}

		/**
		 * Zero-allocation summary of one Workspace's participating sessions.
		 *
		 * Matches `rankedSessions` + `orderWorkspaceIds` exactly (including DSH
		 * 0.3.x `origin === 'side'`), without allocating intermediate arrays.
		 *
		 * @param workspace - one Workspace projection row.
		 * @param byId - the Session catalog keyed by Session id.
		 * @param archived - the memoized archive Set.
		 * @param hasGrace - whether this Workspace is in the new-empty grace window.
		 * @returns `{ tier, activity, hasAny }`.
		 */
		function rankSummaryOf(workspace, byId, archived, hasGrace) {
			const sids = workspace.sessionIds
			let activity = 0
			let running = false
			let hasAny = false
			if (Array.isArray(sids)) {
				for (let j = 0; j < sids.length; j++) {
					const id = sids[j]
					const row = byId[id]
					if (row === undefined || row.origin === 'subagent' || row.origin === 'side' || archived.has(id)) continue
					hasAny = true
					const updatedAt = row.updatedAt
					if (typeof updatedAt === 'number' && updatedAt > activity) activity = updatedAt
					if (row.running === true) running = true
				}
			}
			const tier = hasGrace ? 0 : running ? 1 : hasAny ? 2 : 3
			return { tier, activity, hasAny }
		}

		/**
		 * Rank Workspace ids: work in flight first, then newest activity, then
		 * empty Workspaces, with the incoming order as the tie-breaker.
		 *
		 * The recency key is the newest `updatedAt` among the Workspace's
		 * participating Sessions, which is `max(createdAt, lastPromptAt)`. The
		 * Host advances it only for a user-authored message and pushes it live on
		 * `api-session/activity`, so "recent" means "you last said something
		 * here" — not "something is running here". That gap is why tier 1 exists:
		 * a long run would otherwise sink below a Workspace the user merely
		 * glanced at.
		 *
		 * Ties keep the incoming order, which makes this a stable refinement of
		 * the Host's order rather than a reshuffle.
		 *
		 * @param input.items - Workspaces in the Host's own order.
		 * @param input.byId - the Session catalog keyed by Session id.
		 * @param input.archivedSessionIds - the registry-global archive set.
		 * @param input.archivedSet - optional prebuilt Set for `archivedSessionIds`.
		 * @param input.graceIds - Workspaces held above everything.
		 * @returns every Workspace id, ordered.
		 */
		function orderWorkspaceIds({ items, byId, archivedSessionIds, archivedSet, graceIds }) {
			const archived = archivedSet ?? new Set(archivedSessionIds ?? [])
			const grace = graceIds ?? new Set()
			const hasAnyGrace = grace.size > 0
			const ranked = items.map((item, index) => {
				const { tier, activity } = rankSummaryOf(item, byId, archived, hasAnyGrace && grace.has(item.workspaceId))
				return { id: item.workspaceId, index, activity, tier }
			})
			ranked.sort((left, right) => left.tier - right.tier
				|| right.activity - left.activity
				|| left.index - right.index)
			return ranked.map((row) => row.id)
		}

		/**
		 * Whether an order update has to wait for the user to stop pointing at
		 * the list.
		 *
		 * Both halves are read from the document, because a Client plugin holds
		 * no ref into the sidebar. The row marker is the sidebar's own
		 * `data-row-key` attribute (dsh-client-ui-workspace/lib/client.js:1955
		 * and :2256); if a future Host renames it, hovering simply stops freezing
		 * and the order keeps updating live — nothing breaks.
		 *
		 * A menu or dialog counts only while it actually has client rects. A
		 * layer that stays mounted but hidden would otherwise freeze the order
		 * forever, and the deferred order's watch would poll for nothing.
		 *
		 * @param hover - the hover flag maintained by the pointer listeners.
		 * @returns whether applying a new order should wait.
		 */
		function orderingFrozen(hover) {
			if (hover.hovering) return true
			const doc = globalThis.document
			if (typeof doc?.querySelectorAll !== 'function') return false
			for (const layer of doc.querySelectorAll('[role="menu"],[role="dialog"],[role="listbox"]')) {
				if (typeof layer?.getClientRects !== 'function') continue
				if (layer.getClientRects().length > 0) return true
			}
			return false
		}

		/**
		 * Order the sidebar's Workspace groups by recent activity.
		 *
		 * The derived order is installed into the Client Workspace model's view
		 * only (`installOrder`), never written back to the durable registry. The
		 * Host owns that array and changing it costs one `fsync` + `rename` of
		 * `workspace.json` per call, so an order that keeps moving has no
		 * business overwriting durable state — and the official drag keeps
		 * working on that array.
		 *
		 * The model re-installs the Host order on every stream baseline and on
		 * every Host-confirmed reorder, so this re-applies after each of them
		 * rather than installing once. `installOrder` is an internal method
		 * rather than a published one, so its disappearance is reported once and
		 * then survived: the sidebar keeps the official order.
		 *
		 * @param ctx - the Client plugin context, with `workspaces` and
		 * `sessions` already present.
		 * @returns a disposer.
		 */
		function installWorkspaceOrdering(ctx) {
			const service = ctx.get('workspaces')
			// A composition without the Workspace controller has no sidebar to
			// order, which is a configuration and not a fault.
			if (service === undefined) return () => {}
			const model = service.list
			if (typeof model?.installOrder !== 'function' || typeof model?.getSnapshot !== 'function') {
				console.warn('dsh-session-studio: the Workspace model no longer exposes installOrder; the sidebar keeps its own Workspace order')
				return () => {}
			}

			/** Workspaces first seen empty, with the deadline of their grace. */
			const graceUntil = new Map()
			/** Every Workspace id ever seen; the first snapshot only seeds it. */
			const seen = new Set()
			let seeded = false
			/** Set once a real reorder was deferred because the list was in use. */
			let pending = false
			/** Re-entrancy guard in case `installOrder` notifies listeners synchronously. */
			let applying = false
			let watch = null
			let watchObserver = null
			let rafId = null
			let trailingDirty = false
			const hover = { hovering: false }

			/** Memoized archive Set and last-observed store references for O(1) skips. */
			let archivedSrc = null
			let archivedSet = new Set()
			let prevWsItems = null
			let prevSessById = null
			let prevMgrItems = null

			const getArchivedSet = (archivedSessionIds) => {
				if (archivedSessionIds !== archivedSrc) {
					archivedSrc = archivedSessionIds
					archivedSet = new Set(archivedSessionIds)
				}
				return archivedSet
			}

			const stopWatch = () => {
				if (watch !== null) {
					globalThis.clearInterval?.(watch)
					watch = null
				}
				if (watchObserver !== null) {
					try { watchObserver.disconnect() } catch {}
					watchObserver = null
				}
			}

			/**
			 * Evaluate whether the derived order differs from `snapshot.items`,
			 * using a single zero-allocation monotonicity pass before ever
			 * touching the DOM (`orderingFrozen`) or calling `model.installOrder`.
			 *
			 * @param options.fromSettle - whether invoked after hover/menu cleared.
			 */
			const evaluate = (fromSettle = false) => {
				const snapshot = model.getSnapshot()
				const items = Array.isArray(snapshot?.items) ? snapshot.items : []
				const sessionsSvc = ctx.get('sessions')
				const byId = sessionsSvc?.list?.getSnapshot?.()?.byId ?? {}
				const mgrItems = sessionsSvc?.manager?.getListSnapshot?.()?.items
				const archivedSessionIds = Array.isArray(snapshot?.archivedSessionIds) ? snapshot.archivedSessionIds : []

				// O(1) gate: when neither workspace rows, archive list, nor session
				// ordering metadata changed and no grace timers are active, skip completely.
				if (seeded && !fromSettle && graceUntil.size === 0
					&& items === prevWsItems && archivedSessionIds === archivedSrc
					&& ((mgrItems !== undefined && mgrItems === prevMgrItems) || byId === prevSessById)) {
					return
				}

				const archived = getArchivedSet(archivedSessionIds)
				const n = items.length

				// Update `seen` and `graceUntil` in one linear pass (skipping `Date.now()`
				// whenever no grace deadlines are active and no new workspaces arrived).
				let now = 0
				let activeIds = null
				let sawNewWorkspace = false
				if (graceUntil.size > 0) {
					now = Date.now()
					activeIds = new Set()
				}
				for (let i = 0; i < n; i++) {
					const item = items[i]
					const wid = item.workspaceId
					if (activeIds !== null) activeIds.add(wid)
					if (!seen.has(wid)) {
						seen.add(wid)
						if (seeded) {
							sawNewWorkspace = true
							if (!rankSummaryOf(item, byId, archived, false).hasAny) {
								if (now === 0) now = Date.now()
								graceUntil.set(wid, now + NEW_WORKSPACE_GRACE_MS)
							}
						}
					} else if (graceUntil.size > 0 && graceUntil.has(wid)) {
						const deadline = graceUntil.get(wid)
						if (deadline <= now || rankSummaryOf(item, byId, archived, false).hasAny) {
							graceUntil.delete(wid)
						}
					}
				}
				if (activeIds !== null && graceUntil.size > 0) {
					for (const id of graceUntil.keys()) {
						if (!activeIds.has(id)) graceUntil.delete(id)
					}
				}
				const wasSeeded = seeded
				seeded = true

				// First snapshot and brand-new workspace arrivals install explicitly,
				// while steady-state updates verify monotonicity in zero allocations and
				// skip DOM reflows + `installOrder` whenever the current order is exact.
				const hasGrace = graceUntil.size > 0
				let needsReorder = (!wasSeeded || sawNewWorkspace) && n > 0
				if (!needsReorder && n > 1) {
					let prevTier = -1
					let prevActivity = Infinity
					for (let i = 0; i < n; i++) {
						const item = items[i]
						const { tier, activity } = rankSummaryOf(item, byId, archived, hasGrace && graceUntil.has(item.workspaceId))
						if (tier < prevTier || (tier === prevTier && activity > prevActivity)) {
							needsReorder = true
							break
						}
						prevTier = tier
						prevActivity = activity
					}
				}

				if (!needsReorder) {
					prevWsItems = items
					prevSessById = byId
					prevMgrItems = mgrItems
					pending = false
					stopWatch()
					return
				}

				// Order genuinely needs to change: NOW check hover / open menu layers.
				if (orderingFrozen(hover)) {
					pending = true
					startWatch()
					return
				}

				pending = false
				stopWatch()
				const ids = orderWorkspaceIds({
					items,
					byId,
					archivedSessionIds,
					archivedSet: archived,
					graceIds: graceUntil,
				})
				if (ids.length > 0) {
					applying = true
					try {
						model.installOrder(ids)
					} finally {
						applying = false
					}
				}
				const after = model.getSnapshot()
				prevWsItems = Array.isArray(after?.items) ? after.items : items
				prevSessById = byId
				prevMgrItems = mgrItems
			}

			/** Apply a deferred order once the list is no longer in use. */
			const settle = () => {
				if (pending !== true || orderingFrozen(hover)) return
				evaluate(true)
			}

			/** A menu closing fires no pointer event; observe overlay DOM changes + fallback timer. */
			const startWatch = () => {
				if (watchObserver === null && typeof globalThis.MutationObserver === 'function' && globalThis.document?.body != null) {
					try {
						watchObserver = new globalThis.MutationObserver(settle)
						watchObserver.observe(globalThis.document.body, {
							childList: true,
							subtree: true,
							attributes: true,
							attributeFilter: ['style', 'class', 'hidden', 'aria-hidden'],
						})
					} catch {
						watchObserver = null
					}
				}
				if (watch !== null || typeof globalThis.setInterval !== 'function') return
				watch = globalThis.setInterval(settle, ORDERING_SETTLE_MS)
			}

			const recomputeImmediate = () => {
				if (applying) return
				evaluate(false)
			}

			// Leading-edge synchronous + trailing animation-frame coalescing for
			// high-frequency session stream updates so bursts never stall the main thread.
			const recomputeFromSessions = () => {
				if (applying) return
				if (typeof globalThis.requestAnimationFrame !== 'function') {
					evaluate(false)
					return
				}
				if (rafId !== null) {
					trailingDirty = true
					return
				}
				evaluate(false)
				trailingDirty = false
				rafId = globalThis.requestAnimationFrame(() => {
					rafId = null
					if (trailingDirty && !applying) {
						trailingDirty = false
						evaluate(false)
					}
				})
			}

			const disposers = []
			if (typeof model.subscribe === 'function') disposers.push(model.subscribe(recomputeImmediate))
			const catalog = ctx.get('sessions')?.list
			if (typeof catalog?.subscribe === 'function') disposers.push(catalog.subscribe(recomputeFromSessions))

			// A1: keep the two pointer listeners, eliminate duplicate `closest()`
			// calls, and fast-reject events outside the cached sidebar container.
			const doc = globalThis.document
			let sidebarRoot = null
			const hoveringRow = (node) => {
				if (typeof node?.closest !== 'function') return false
				if (sidebarRoot !== null) {
					if (sidebarRoot.isConnected === true) {
						if (typeof sidebarRoot.contains === 'function' && !sidebarRoot.contains(node)) return false
					} else {
						sidebarRoot = null
					}
				}
				const row = node.closest('[data-row-key]')
				if (row === null) return false
				if (sidebarRoot === null && typeof row.closest === 'function') {
					const container = row.closest('aside, nav, [role="tree"], [role="list"]') ?? row.parentElement?.parentElement ?? null
					if (container !== null && container !== doc?.body && container !== doc?.documentElement) {
						sidebarRoot = container
					}
				}
				return true
			}
			let onPointerOver = null
			let onPointerOut = null
			if (typeof doc?.addEventListener === 'function') {
				onPointerOver = (event) => {
					const next = hoveringRow(event.target)
					if (next === hover.hovering) return
					hover.hovering = next
					if (!next) settle()
				}
				onPointerOut = (event) => {
					const next = hoveringRow(event.relatedTarget)
					if (next === hover.hovering) return
					hover.hovering = next
					if (!next) settle()
				}
				doc.addEventListener('pointerover', onPointerOver, true)
				doc.addEventListener('pointerout', onPointerOut, true)
			}

			recomputeImmediate()

			return () => {
				stopWatch()
				if (rafId !== null) {
					globalThis.cancelAnimationFrame?.(rafId)
					rafId = null
				}
				sidebarRoot = null
				for (const dispose of disposers) {
					try {
						dispose?.()
					} catch (reason) {
						console.warn('dsh-session-studio: could not detach the Workspace ordering', reason)
					}
				}
				if (onPointerOver !== null) doc.removeEventListener('pointerover', onPointerOver, true)
				if (onPointerOut !== null) doc.removeEventListener('pointerout', onPointerOut, true)
			}
		}

		return {
			inject: ['slots', 'locale'],

			/**
			 * Register the styles, the dictionaries, the menu row, the
			 * confirmation dialog, and the Workspace ordering.
			 *
			 * @param ctx - the Client plugin context.
			 */
			apply(ctx) {
				const requestStore = createStore(null)
				const noticeStore = createStore(null)

				ctx.effect(() => {
					const existing = document.querySelector('style[data-dsh-session-studio]')
					if (existing !== null) return () => {}
					const tag = document.createElement('style')
					tag.setAttribute('data-dsh-session-studio', '')
					tag.textContent = CSS
					document.head.appendChild(tag)
					return () => { tag.remove() }
				}, 'dsh-session-studio: styles')

				ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'dsh-session-studio: dictionaries')

				// The single-delete row (order 500, below the shipped archive row at 400).
				ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
					name: 'sidebar.workspaces.session.menu.item',
					id: 'dsh-session-studio.delete',
					order: 500,
					locale: NS,
					inject: () => ({
						requestDelete: (sessionId, displayTitle) => {
							requestStore.set({
								sessionId,
								displayTitle: typeof displayTitle === 'string' ? displayTitle : '',
								run: () => requestPurge(sessionId),
							})
						},
					}),
				}, PurgeMenuItem))

				// Single-delete confirmation & notice overlay (renders nothing when idle).
				ctx.slots.inject('shell.overlay', () => ctx.slots.register({
					name: 'shell.overlay',
					id: 'dsh-session-studio.confirm',
					locale: NS,
					inject: () => ({
						requestStore,
						noticeStore,
						settle: (sessionId, result) => settleAfterDelete(ctx, sessionId, result),
					}),
				}, DeleteConfirmDialog))

				// Settings -> Session Management tab: storage overview, orphan sweep,
				// sort-by-size, and bulk permanent delete (mounted only while open).
				ctx.slots.inject('settings.section', () => ctx.slots.register({
					name: 'settings.section',
					id: SETTINGS_SECTION_ID,
					order: SETTINGS_SECTION_ORDER,
					label: () => (typeof ctx.locale?.bind === 'function'
						? ctx.locale.bind(NS)('settings.nav')
						: DICTIONARIES.zh['settings.nav']),
					locale: NS,
					inject: () => ({
						ctx,
						settleBulk: (deletedIds) => settleAfterBulkDelete(ctx, deletedIds),
					}),
				}, SessionManagementSection))

				ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
					name: 'settings.section.icon',
					id: SETTINGS_SECTION_ID,
					order: SETTINGS_SECTION_ORDER,
				}, SettingsNavIcon))

				// Workspace ordering rides on two services that this plugin does
				// not declare as hard dependencies, so it waits for both instead
				// of assuming they are there at activation.
				const startOrdering = (scope) => {
					scope.effect(() => installWorkspaceOrdering(scope), 'dsh-session-studio: workspace order')
				}
				if (typeof ctx.inject === 'function') ctx.inject(['workspaces', 'sessions'], startOrdering)
				else startOrdering(ctx)
			},
		}
	},
})
