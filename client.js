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

		/** Fixed top-level compatibility wrappers for minimal React test stubs. */
		const memoComp = (fn) => (typeof React.memo === 'function' ? React.memo(fn) : fn)
		const useSafeMemo = typeof useMemo === 'function' ? useMemo : (fn) => fn()
		const useSafeDeferred = typeof React.useDeferredValue === 'function' ? React.useDeferredValue : (v) => v

		/** Whether a session origin is a non-sidebar child conversation (`subagent` or native `side`). */
		function isChildOrigin(origin) {
			return origin === 'subagent' || origin === 'side'
		}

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
		/** Dedicated binary POST route returning a DEFLATE-compressed UTF-8 ZIP archive. */
		const EXPORT_ZIP_ROUTE = 'api/dsh-session-studio.export-zip'
		/** Default timeout for a delete request before surfacing an actionable error. */
		const DELETE_TIMEOUT_MS = 30000
		/** Timeout for the best-effort pre-delete impact preview. */
		const INSPECT_TIMEOUT_MS = 5000
		/** Timeout for a bulk delete or orphan sweep request (up to 200 sessions). */
		const BULK_DELETE_TIMEOUT_MS = 60000
		/** Maximum number of sessions accepted per bulk delete request (mirrors Host). */
		const MAX_BULK_DELETE = 200

		// ---------------------------------------------------------------------
		// Store
		// ---------------------------------------------------------------------

		/** LocalStorage key mirroring the Host `workspaceAutoOrder` preference for zero-latency boot. */
		const AUTO_ORDER_STORAGE_KEY = 'dsh-session-studio.workspaceAutoOrder'
		/** Stale threshold for the quick filter (30 days in ms). */
		const STALE_30D_MS = 30 * 24 * 60 * 60 * 1000
		/** Byte threshold for the "nearly empty" quick filter (5 KB). */
		const TINY_SESSION_BYTES = 5 * 1024

		/**
		 * Read the workspace auto-order preference synchronously on boot.
		 *
		 * @returns whether automatic recency ordering is enabled (default true).
		 */
		function readStoredAutoOrder() {
			try {
				return globalThis.localStorage?.getItem?.(AUTO_ORDER_STORAGE_KEY) !== 'false'
			} catch {
				return true
			}
		}

		/** Persist the workspace auto-order preference in localStorage when available. */
		function writeStoredAutoOrder(enabled) {
			try {
				globalThis.localStorage?.setItem?.(AUTO_ORDER_STORAGE_KEY, enabled ? 'true' : 'false')
			} catch {}
		}

		/** Trigger a browser file download (or invoke the test download hook when present). */
		function triggerDownload(data, filename, mimeType) {
			if (typeof globalThis.__DSH_SESSION_STUDIO_ON_DOWNLOAD__ === 'function') {
				globalThis.__DSH_SESSION_STUDIO_ON_DOWNLOAD__({ data, filename, mimeType })
				return
			}
			const doc = globalThis.document
			const URLApi = globalThis.URL
			const BlobCtor = globalThis.Blob
			if (typeof doc?.createElement !== 'function' || typeof URLApi?.createObjectURL !== 'function' || typeof BlobCtor !== 'function') {
				return
			}
			const blob = new BlobCtor([data], { type: mimeType })
			const url = URLApi.createObjectURL(blob)
			const link = doc.createElement('a')
			link.href = url
			link.download = filename
			link.style.display = 'none'
			doc.body?.appendChild?.(link)
			link.click?.()
			link.remove?.()
			globalThis.setTimeout?.(() => URLApi.revokeObjectURL?.(url), 1000)
		}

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
		 * Combine in-memory Client catalog snapshots with Host disk-usage,
		 * rewind-snapshot, workspace-health, and orphan metadata for Settings.
		 *
		 * @param ctx - the Client plugin context.
		 * @param hostData - payload from `action: 'list'`, or null while loading.
		 * @param removedIds - Set of session ids already deleted in this view.
		 * @param removedWsIds - Set of workspace ids already removed in this view.
		 * @returns `{ rows, workspaces, workspaceRanking, stats }`.
		 */
		function collectSessionManagementData(ctx, hostData, removedIds, removedWsIds) {
			const sessSnap = ctx?.get?.('sessions')?.list?.getSnapshot?.()
			const ids = Array.isArray(sessSnap?.ids) ? sessSnap.ids : []
			const byId = sessSnap?.byId ?? {}
			const wsSnap = ctx?.get?.('workspaces')?.list?.getSnapshot?.()
			const wsItems = Array.isArray(wsSnap?.items) ? wsSnap.items : []
			const archivedSet = new Set(Array.isArray(wsSnap?.archivedSessionIds) ? wsSnap.archivedSessionIds : [])
			const removed = removedIds ?? new Set()
			const removedWs = removedWsIds ?? new Set()

			const hostRows = Array.isArray(hostData?.sessions) ? hostData.sessions : null
			const hostWsById = new Map()
			if (Array.isArray(hostData?.workspaces)) {
				for (const w of hostData.workspaces) {
					if (typeof w?.workspaceId === 'string') hostWsById.set(w.workspaceId, w)
				}
			}
			const snapSummary = hostData?.rewindSnapshots ?? null

			const wsBySession = new Map()
			const wsMetaById = new Map()
			const workspaces = []
			for (const ws of wsItems) {
				const wid = ws?.workspaceId
				if (typeof wid !== 'string' || removedWs.has(wid)) continue
				const title = typeof ws.title === 'string' && ws.title !== '' ? ws.title : (typeof ws.path === 'string' ? ws.path : wid)
				const hostWs = hostWsById.get(wid)
				const entry = {
					workspaceId: wid,
					title,
					path: typeof ws.path === 'string' ? ws.path : (typeof hostWs?.path === 'string' ? hostWs.path : ''),
					pathExists: hostWs?.pathExists !== false,
					count: 0,
					bytes: 0,
					snapshotBytes: 0,
				}
				workspaces.push(entry)
				wsMetaById.set(wid, entry)
				for (const sid of ws.sessionIds ?? []) {
					wsBySession.set(sid, { workspaceId: wid, workspaceTitle: title })
				}
			}

			// Index Host rows and roll attached subagents up to their root parent.
			const hostById = new Map()
			const childStatsByRoot = new Map()
			let totalLogBytes = 0
			let mainLogBytes = 0
			let childLogBytes = 0
			let hasTotalBytes = false
			let totalStoredCount = 0
			let attachedSubagentCount = 0
			let orphanCount = 0
			let orphanBytes = 0
			let orphanNonDeletableCount = 0

			if (Array.isArray(hostRows)) {
				hasTotalBytes = true
				for (const row of hostRows) {
					if (typeof row?.sessionId !== 'string' || removed.has(row.sessionId)) continue
					hostById.set(row.sessionId, row)
					totalStoredCount++
					if (Number.isFinite(row.sizeBytes)) {
						totalLogBytes += row.sizeBytes
						if (isChildOrigin(row.origin)) childLogBytes += row.sizeBytes
						else mainLogBytes += row.sizeBytes
					}
				}

				for (const row of hostById.values()) {
					if (row.orphan === true) {
						orphanCount++
						if (Number.isFinite(row.sizeBytes)) orphanBytes += row.sizeBytes
						if (row.deletable === false || (row.storageKind === 'sqlite' && row.deletable !== true)) {
							orphanNonDeletableCount++
						}
						continue
					}
					if (isChildOrigin(row.origin) && typeof row.parentSession === 'string') {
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
							if (!isChildOrigin(parentHost.origin)) {
								rootId = nextId
								break
							}
							cur = parentHost
						}
						if (rootId !== undefined) {
							attachedSubagentCount++
							let acc = childStatsByRoot.get(rootId)
							if (acc === undefined) {
								acc = { count: 0, bytes: 0, snapshotBytes: 0 }
								childStatsByRoot.set(rootId, acc)
							}
							acc.count++
							if (Number.isFinite(row.sizeBytes)) acc.bytes += row.sizeBytes
							if (Number.isFinite(row.snapshotBytes)) acc.snapshotBytes += row.snapshotBytes
						}
					}
				}
			}

			const rows = []
			for (const id of ids) {
				if (removed.has(id)) continue
				const row = byId[id]
				if (row === undefined) continue
				if (row.origin === 'subagent' || row.origin === 'side') continue
				const wsInfo = wsBySession.get(id)
				const hostMeta = hostById.get(id)
				const childStats = childStatsByRoot.get(id)
				const ownBytes = Number.isFinite(hostMeta?.sizeBytes) ? hostMeta.sizeBytes : undefined
				const childCount = childStats?.count ?? 0
				const childBytes = childStats?.bytes ?? 0
				const logBytes = ownBytes !== undefined
					? ownBytes + childBytes
					: (childCount > 0 ? childBytes : undefined)
				const snapshotBytes = (Number.isFinite(hostMeta?.snapshotBytes) ? hostMeta.snapshotBytes : 0) + (childStats?.snapshotBytes ?? 0)
				const totalRowBytes = logBytes !== undefined
					? logBytes + snapshotBytes
					: (snapshotBytes > 0 ? snapshotBytes : undefined)
				const sqlite = hostMeta?.storageKind === 'sqlite'
				const deletable = !sqlite || hostMeta?.deletable === true

				if (wsInfo !== undefined) {
					const wsEntry = wsMetaById.get(wsInfo.workspaceId)
					if (wsEntry !== undefined) {
						wsEntry.count++
						wsEntry.bytes += totalRowBytes ?? 0
						wsEntry.snapshotBytes += snapshotBytes
					}
				}

				const displayTitle = typeof row.displayTitle === 'string' && row.displayTitle !== ''
					? row.displayTitle
					: (typeof row.title === 'string' && row.title !== '' ? row.title : id)
				const cwdText = typeof row.cwd === 'string' ? row.cwd : (typeof hostMeta?.cwd === 'string' ? hostMeta.cwd : '')
				const wsTitle = wsInfo?.workspaceTitle ?? ''
				rows.push({
					sessionId: id,
					displayTitle,
					cwd: cwdText,
					workspaceId: wsInfo?.workspaceId,
					workspaceTitle: wsTitle,
					archived: archivedSet.has(id),
					running: row.running === true,
					blank: row.blank === true,
					updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : (Number.isFinite(hostMeta?.createdAt) ? hostMeta.createdAt : 0),
					ownBytes,
					logBytes,
					snapshotBytes,
					sizeBytes: totalRowBytes,
					childCount,
					sqlite,
					deletable,
					_searchText: `${displayTitle}\n${wsTitle}\n${cwdText}`.toLowerCase(),
				})
			}

			const totalSnapshotBytes = Number.isFinite(snapSummary?.totalBytes) ? snapSummary.totalBytes : 0
			const snapshotSessionCount = Number.isFinite(snapSummary?.sessionCount) ? snapSummary.sessionCount : 0
			const totalBytes = totalLogBytes + totalSnapshotBytes
			const sqliteStorage = hostData?.sqliteStorage && typeof hostData.sqliteStorage === 'object'
				? hostData.sqliteStorage
				: null

			const workspaceRanking = workspaces.slice().sort((a, b) => {
				// Surface broken/missing-directory workspaces prominently, then largest storage first.
				if (a.pathExists !== b.pathExists) return a.pathExists ? 1 : -1
				if (b.bytes !== a.bytes) return b.bytes - a.bytes
				return b.count - a.count
			})

			return {
				rows,
				workspaces: workspaces.filter((ws) => ws.count > 0),
				workspaceRanking,
				sqliteStorage,
				stats: {
					totalBytes,
					totalLogBytes,
					mainLogBytes,
					childLogBytes,
					totalSnapshotBytes,
					snapshotSessionCount,
					hasTotalBytes,
					totalStoredCount,
					attachedSubagentCount,
					orphanCount,
					orphanBytes,
					orphanNonDeletableCount,
					sweepableOrphanCount: Math.max(0, orphanCount - orphanNonDeletableCount),
					missingWorkspaceCount: workspaces.filter((w) => !w.pathExists).length,
				},
			}
		}

		/** Module-level memoized session row component (never recreated inside render). */
		const SessionRow = memoComp(function SessionRow({
			row,
			index,
			selectable,
			checked,
			busy,
			rowErr,
			translate,
			onToggle,
			onPreview,
		}) {
			const subParts = [
				row.workspaceTitle,
				formatShortDate(row.updatedAt),
				row.childCount > 0 ? translate('settings.subagentBadge', { count: row.childCount }) : '',
				row.snapshotBytes > 0 ? translate('settings.snapshotBadge', { size: formatBytes(row.snapshotBytes) }) : '',
			].filter((s) => s !== '')
			const sizeLabel = formatBytes(row.sizeBytes)
			const disabledTitle = row.running
				? translate('bulk.runningTooltip')
				: !row.deletable ? translate('bulk.sqliteTooltip') : undefined
			return h('div', {
				role: 'listitem',
				className: checked
					? 'dshsessionstudio-bulk-row dshsessionstudio-bulk-row-selected'
					: selectable
						? 'dshsessionstudio-bulk-row'
						: 'dshsessionstudio-bulk-row dshsessionstudio-bulk-row-disabled',
				title: disabledTitle,
				onClick: (event) => onToggle(row, index, event.shiftKey),
			},
				h('input', {
					type: 'checkbox',
					className: 'dshsessionstudio-bulk-check',
					checked,
					disabled: busy || !selectable,
					'aria-label': row.displayTitle,
					onClick: (event) => event.stopPropagation(),
					onChange: (event) => onToggle(row, index, event.nativeEvent?.shiftKey === true),
				}),
				h('div', { className: 'dshsessionstudio-bulk-row-main' },
					h('div', { className: 'dshsessionstudio-bulk-row-top' },
						h('span', { className: 'dshsessionstudio-bulk-row-title' }, row.displayTitle),
						row.running && h('span', { className: 'dshsessionstudio-badge dshsessionstudio-badge-warn' }, translate('bulk.badge.running')),
						row.archived && h('span', { className: 'dshsessionstudio-badge' }, translate('bulk.badge.archived')),
						row.sqlite && !row.deletable && h('span', { className: 'dshsessionstudio-badge dshsessionstudio-badge-warn' }, translate('bulk.badge.sqlite'))),
					subParts.length > 0 && h('div', { className: 'dshsessionstudio-bulk-row-sub' }, subParts.join(' · ')),
					rowErr !== undefined && h('div', { className: 'dshsessionstudio-bulk-row-err', role: 'alert' }, rowErr)),
				h('div', { className: 'dshsessionstudio-bulk-row-right' },
					sizeLabel !== '' && h('span', { className: 'dshsessionstudio-bulk-row-size' }, sizeLabel),
					h('button', {
						type: 'button',
						className: 'dshsessionstudio-mini-btn',
						disabled: busy || row.archived,
						title: row.archived ? translate('settings.previewArchivedHint') : translate('settings.previewHint'),
						onClick: (event) => onPreview(row, event),
					}, translate('settings.preview'))))
		})

		/**
		 * The `shell.overlay` entry: single-delete confirmation and live-eviction
		 * notice. Renders nothing when idle.
		 */
		function DeleteConfirmDialog({ requestStore, noticeStore, settle, t }) {
			const request = useSyncExternalStore(requestStore.subscribe, requestStore.getSnapshot)
			const notice = useSyncExternalStore(noticeStore.subscribe, noticeStore.getSnapshot)
			return h(Fragment, null,
				request !== null && h(DeleteConfirmForm, { key: request.sessionId, request, requestStore, noticeStore, settle, t }),
				notice !== null && h(DeleteNoticeDialog, { key: notice, notice, noticeStore, t }))
		}

		/**
		 * Settings -> Session Management section (`settings.section`).
		 *
		 * Mounts ONLY while the user is viewing this tab in Settings (zero idle
		 * DOM, subscriptions, or Host calls otherwise). Provides:
		 * 1. Disk storage overview (total logs + rewind snapshots, active/archived, selected)
		 * 2. Quick space slimming: clear rewind snapshots (preserving chats) & sweep orphan subagents
		 * 3. Per-workspace storage ranking & missing-directory workspace cleanup
		 * 4. Full session organizer: status + quick filters (30d stale / nearly empty),
		 *    workspace filter, search, sort by recency or disk size, open-to-preview,
		 *    Markdown note export (clean Q&A / full, single .md or batch .zip),
		 *    batch archive/unarchive, slim selected snapshots, and bulk permanent delete
		 * 5. Sidebar automatic workspace ordering preference switch
		 */
		function SessionManagementSection({ ctx, close, settleBulk, workspaceOrderStore, t }) {
			const translate = typeof t === 'function' ? t : (key, params) => {
				let text = DICTIONARIES.zh[key] ?? key
				if (params !== undefined) text = text.replace(/\{(\w+)\}/g, (_m, k) => String(params[k] ?? ''))
				return text
			}

			const [filter, setFilter] = useState('all')
			const [quickStale, setQuickStale] = useState(false)
			const [quickTiny, setQuickTiny] = useState(false)
			const [workspaceFilter, setWorkspaceFilter] = useState('all')
			const [sortBy, setSortBy] = useState('recent')
			const [query, setQuery] = useState('')
			const [selected, setSelected] = useState(() => new Set())
			const [removedIds, setRemovedIds] = useState(() => new Set())
			const [removedWsIds, setRemovedWsIds] = useState(() => new Set())
			const [hostData, setHostData] = useState(null)
			const [loadingHost, setLoadingHost] = useState(true)
			const [hostError, setHostError] = useState(null)
			const [confirming, setConfirming] = useState(false)
			const [busyAction, setBusyAction] = useState(null)
			const [error, setError] = useState(null)
			const [summary, setSummary] = useState(null)
			const [rowErrors, setRowErrors] = useState(() => new Map())
			const [orphanConfirming, setOrphanConfirming] = useState(false)
			const [orphanNotice, setOrphanNotice] = useState(null)
			const [orphanError, setOrphanError] = useState(null)
			const [snapConfirming, setSnapConfirming] = useState(false)
			const [snapNotice, setSnapNotice] = useState(null)
			const [snapError, setSnapError] = useState(null)
			const [exportCleanQa, setExportCleanQa] = useState(true)
			const [exportFrontmatter, setExportFrontmatter] = useState(false)
			const [showAllWorkspaces, setShowAllWorkspaces] = useState(false)
			const [removingWsId, setRemovingWsId] = useState(null)
			const [wsNotice, setWsNotice] = useState(null)
			const [compactNotice, setCompactNotice] = useState(null)
			const [compactError, setCompactError] = useState(null)
			const lastAnchorRef = useRef(null)
			const mountedRef = useRef(true)

			const autoOrderEnabled = workspaceOrderStore !== undefined
				? useSyncExternalStore(workspaceOrderStore.subscribe, workspaceOrderStore.getSnapshot)
				: true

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
						setHostData(payload)
						if (typeof payload?.settings?.workspaceAutoOrder === 'boolean' && workspaceOrderStore !== undefined) {
							writeStoredAutoOrder(payload.settings.workspaceAutoOrder)
							workspaceOrderStore.set(payload.settings.workspaceAutoOrder)
						}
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

			const { rows: survivingRows, workspaces, workspaceRanking, sqliteStorage, stats } = useSafeMemo(
				() => collectSessionManagementData(ctx, hostData, removedIds, removedWsIds),
				[ctx, hostData, liveSessSnap, liveWsSnap, removedIds, removedWsIds],
			)

			const deferredQuery = useSafeDeferred(query)

			const activeWorkspaceFilter = workspaceFilter !== 'all' && !workspaces.some((w) => w.workspaceId === workspaceFilter)
				? 'all'
				: workspaceFilter

			const scopedByWorkspace = useSafeMemo(
				() => (activeWorkspaceFilter === 'all'
					? survivingRows
					: survivingRows.filter((r) => r.workspaceId === activeWorkspaceFilter)),
				[survivingRows, activeWorkspaceFilter],
			)

			const { counts, totalActiveCount, totalArchivedCount } = useSafeMemo(() => {
				const nowMs = Date.now()
				let active = 0
				let archived = 0
				let stale = 0
				let tiny = 0
				for (let i = 0; i < scopedByWorkspace.length; i++) {
					const row = scopedByWorkspace[i]
					if (row.archived) archived++
					else active++
					if (Number.isFinite(row.updatedAt) && row.updatedAt > 0 && (nowMs - row.updatedAt) >= STALE_30D_MS) stale++
					if (row.blank === true || (Number.isFinite(row.ownBytes) && row.ownBytes < TINY_SESSION_BYTES)) tiny++
				}
				let totActive = 0
				for (let i = 0; i < survivingRows.length; i++) {
					if (!survivingRows[i].archived) totActive++
				}
				return {
					counts: { all: scopedByWorkspace.length, active, archived, stale, tiny },
					totalActiveCount: totActive,
					totalArchivedCount: survivingRows.length - totActive,
				}
			}, [scopedByWorkspace, survivingRows])

			const filteredRows = useSafeMemo(() => {
				const nowMs = Date.now()
				const needle = deferredQuery.trim().toLowerCase()
				return scopedByWorkspace.filter((row) => {
					if (filter === 'active' && row.archived) return false
					if (filter === 'archived' && !row.archived) return false
					if (quickStale && !(Number.isFinite(row.updatedAt) && row.updatedAt > 0 && (nowMs - row.updatedAt) >= STALE_30D_MS)) return false
					if (quickTiny && !(row.blank === true || (Number.isFinite(row.ownBytes) && row.ownBytes < TINY_SESSION_BYTES))) return false
					if (needle !== '' && !(row._searchText ?? '').includes(needle)) return false
					return true
				})
			}, [scopedByWorkspace, filter, quickStale, quickTiny, deferredQuery])

			const visibleRows = useSafeMemo(() => filteredRows.slice().sort((a, b) => {
				if (sortBy === 'size') {
					const aSize = Number.isFinite(a.sizeBytes) ? a.sizeBytes : -1
					const bSize = Number.isFinite(b.sizeBytes) ? b.sizeBytes : -1
					if (bSize !== aSize) return bSize - aSize
				}
				const dt = (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
				if (dt !== 0) return dt
				return a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0
			}), [filteredRows, sortBy])

			const busy = busyAction !== null
			const isSelectable = (row) => row.running !== true && row.deletable !== false
			const rowById = useSafeMemo(
				() => new Map(survivingRows.map((r) => [r.sessionId, r])),
				[survivingRows],
			)
			const eligibleSelectedIds = []
			let selectedBytes = 0
			let hasSelectedBytes = false
			let selectedActiveIds = []
			let selectedArchivedIds = []
			let selectedSnapshotIds = []
			let selectedSnapshotBytes = 0
			for (const id of selected) {
				const r = rowById.get(id)
				if (r === undefined || !isSelectable(r)) continue
				eligibleSelectedIds.push(id)
				if (r.archived) selectedArchivedIds.push(id)
				else selectedActiveIds.push(id)
				if (r.snapshotBytes > 0) {
					selectedSnapshotIds.push(id)
					selectedSnapshotBytes += r.snapshotBytes
				}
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

			const openSessionPreview = (row, event) => {
				event?.stopPropagation?.()
				if (busy || row.archived) return
				try {
					ctx?.get?.('uiWorkspace')?.openSession?.(row.sessionId)
					close?.()
				} catch (reason) {
					setError(reason instanceof Error ? reason.message : String(reason))
				}
			}

			// Stable callback wrappers so `React.memo(SessionRow)` skips re-rendering unchanged rows.
			const rowCallbacksRef = useRef(null)
			rowCallbacksRef.current = { toggleOne, openSessionPreview, translate }
			const stableToggle = useSafeMemo(() => (...args) => rowCallbacksRef.current.toggleOne(...args), [])
			const stablePreview = useSafeMemo(() => (...args) => rowCallbacksRef.current.openSessionPreview(...args), [])
			const stableTranslate = useSafeMemo(() => (...args) => rowCallbacksRef.current.translate(...args), [])

			const toggleAutoOrder = () => {
				if (busy) return
				const next = !autoOrderEnabled
				writeStoredAutoOrder(next)
				workspaceOrderStore?.set?.(next)
				requestSaveSettings({ workspaceAutoOrder: next }).catch(() => {
					// LocalStorage already holds the choice; Host sync is best-effort.
				})
			}

			const runBulkDelete = () => {
				const ids = eligibleSelectedIds
				if (ids.length === 0 || busy) return
				const expectedFreed = new Map()
				for (const id of ids) {
					const r = rowById.get(id)
					if (Number.isFinite(r?.sizeBytes)) expectedFreed.set(id, r.sizeBytes)
				}
				setBusyAction('delete')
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
							kind: 'delete',
							succeeded: succeededIds.length,
							failed: nextRowErrors.size,
							freedBytes: hasFreedBytes ? freedBytes : undefined,
						})
						setConfirming(false)
						setBusyAction(null)
						loadHostData(true)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setBusyAction(null)
						setConfirming(false)
						setError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			const runBatchArchive = (archived) => {
				const targetIds = archived ? selectedActiveIds : selectedArchivedIds
				if (targetIds.length === 0 || busy) return
				setBusyAction(archived ? 'archive' : 'unarchive')
				setConfirming(false)
				setError(null)
				setSummary(null)

				const wsSvc = ctx?.get?.('workspaces')
				const clientMethod = archived ? wsSvc?.archiveSession : wsSvc?.unarchiveSession

				const run = async () => {
					let succeeded = 0
					const nextRowErrors = new Map()
					if (typeof clientMethod === 'function') {
						// If archiving the active mainView session, switch away to a surviving unarchived row first.
						if (archived) {
							const snap = ctx?.get?.('sessions')?.list?.getSnapshot?.()
							const byId = snap?.byId ?? {}
							const activeTarget = targetIds.find((id) => (byId[id]?.retainedBy?.mainView ?? 0) > 0)
							if (activeTarget !== undefined) {
								const targetSet = new Set(targetIds)
								const curArchived = new Set(ctx?.get?.('workspaces')?.list?.getSnapshot?.()?.archivedSessionIds ?? [])
								const others = (Array.isArray(snap?.ids) ? snap.ids : []).filter((id) => !targetSet.has(id) && byId[id] !== undefined && !curArchived.has(id))
								const cwd = byId[activeTarget]?.cwd
								const replacement = others.find((id) => byId[id].blank !== true && cwd !== undefined && byId[id].cwd === cwd)
									?? others.find((id) => byId[id].blank !== true)
									?? others[0]
								if (replacement !== undefined) {
									try { ctx?.get?.('uiWorkspace')?.openSession?.(replacement) } catch {}
								}
							}
						}
						for (const id of targetIds) {
							try {
								const res = await clientMethod.call(wsSvc, id)
								if (res === undefined || res?.ok !== false) succeeded++
								else nextRowErrors.set(id, String(res?.error?.message ?? translate('bulk.rowFailed')))
							} catch (err) {
								nextRowErrors.set(id, err instanceof Error ? err.message : String(err))
							}
						}
					} else {
						const payload = await requestBatchArchive(targetIds, archived)
						succeeded = Number(payload?.succeeded) || 0
						for (const item of Array.isArray(payload?.results) ? payload.results : []) {
							if (item?.ok !== true && typeof item?.sessionId === 'string') {
								nextRowErrors.set(item.sessionId, String(item.message ?? translate('bulk.rowFailed')))
							}
						}
					}
					return { succeeded, nextRowErrors }
				}

				run().then(({ succeeded, nextRowErrors }) => {
					if (!mountedRef.current) return
					setSelected((prev) => {
						const next = new Set(prev)
						for (const id of targetIds) if (!nextRowErrors.has(id)) next.delete(id)
						return next
					})
					setRowErrors(nextRowErrors)
					setSummary({
						kind: archived ? 'archive' : 'unarchive',
						succeeded,
						failed: nextRowErrors.size,
					})
					setBusyAction(null)
				}).catch((reason) => {
					if (!mountedRef.current) return
					setBusyAction(null)
					setError(reason instanceof Error ? reason.message : String(reason))
				})
			}

			const runExport = () => {
				const ids = eligibleSelectedIds
				if (ids.length === 0 || busy) return
				const titles = {}
				for (const id of ids) {
					const r = rowById.get(id)
					if (r !== undefined) titles[id] = r.displayTitle
				}
				const mode = exportCleanQa ? 'qa' : 'full'
				setBusyAction('export')
				setConfirming(false)
				setError(null)
				setSummary(null)

				if (ids.length === 1) {
					requestExportSessions(ids, mode, titles, exportFrontmatter)
						.then((payload) => {
							if (!mountedRef.current) return
							const files = Array.isArray(payload?.files) ? payload.files : []
							const nextRowErrors = new Map()
							for (const err of Array.isArray(payload?.errors) ? payload.errors : []) {
								if (typeof err?.sessionId === 'string') nextRowErrors.set(err.sessionId, String(err.message ?? translate('settings.exportFailed')))
							}
							if (files.length === 1) {
								triggerDownload(files[0].markdown, files[0].filename, 'text/markdown;charset=utf-8')
							}
							setRowErrors(nextRowErrors)
							setSummary({
								kind: 'export',
								succeeded: files.length,
								failed: nextRowErrors.size,
							})
							setBusyAction(null)
						})
						.catch((reason) => {
							if (!mountedRef.current) return
							setBusyAction(null)
							setError(reason instanceof Error ? reason.message : String(reason))
						})
					return
				}

				requestExportZip(ids, mode, titles, exportFrontmatter)
					.then(({ bytes, filename, failedIds, failedCount }) => {
						if (!mountedRef.current) return
						triggerDownload(bytes, filename, 'application/zip')
						const nextRowErrors = new Map()
						for (const fid of failedIds) {
							nextRowErrors.set(fid, translate('settings.exportFailedInZip'))
						}
						setRowErrors(nextRowErrors)
						setSummary({
							kind: 'export',
							succeeded: Math.max(0, ids.length - failedCount),
							failed: failedCount,
						})
						setBusyAction(null)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setBusyAction(null)
						setError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			const runCompactSqlite = () => {
				if (busy || sqliteStorage?.canCompact !== true) return
				setBusyAction('compact')
				setCompactError(null)
				setCompactNotice(null)
				requestCompactSqlite()
					.then((payload) => {
						if (!mountedRef.current) return
						const freedBytes = Number.isFinite(payload?.freedBytes) ? payload.freedBytes : 0
						setCompactNotice({ freedBytes, checkpointPending: payload?.checkpointPending === true })
						setBusyAction(null)
						loadHostData(true)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setBusyAction(null)
						setCompactError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			const runCleanSnapshots = (targetIds = null) => {
				if (busy) return
				if (targetIds === null && stats.totalSnapshotBytes === 0 && stats.snapshotSessionCount === 0) return
				if (Array.isArray(targetIds) && targetIds.length === 0) return
				setBusyAction('snapshots')
				setSnapError(null)
				setSnapNotice(null)
				setError(null)
				requestCleanSnapshots(targetIds)
					.then((payload) => {
						if (!mountedRef.current) return
						const cleaned = Number(payload?.cleaned) || 0
						const skipped = Number(payload?.skipped) || 0
						const freedBytes = Number.isFinite(payload?.freedBytes) ? payload.freedBytes : 0
						if (Array.isArray(targetIds)) {
							setSummary({ kind: 'snapshots', succeeded: cleaned, failed: skipped, freedBytes })
						} else {
							setSnapNotice({ cleaned, skipped, freedBytes })
						}
						setSnapConfirming(false)
						setBusyAction(null)
						loadHostData(true)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setBusyAction(null)
						setSnapConfirming(false)
						const msg = reason instanceof Error ? reason.message : String(reason)
						if (Array.isArray(targetIds)) setError(msg)
						else setSnapError(msg)
					})
			}

			const runOrphanSweep = () => {
				if (busy || stats.sweepableOrphanCount === 0) return
				setBusyAction('orphans')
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
						setBusyAction(null)
						loadHostData(true)
					})
					.catch((reason) => {
						if (!mountedRef.current) return
						setBusyAction(null)
						setOrphanConfirming(false)
						setOrphanError(reason instanceof Error ? reason.message : String(reason))
					})
			}

			const runRemoveWorkspace = (workspaceId, title) => {
				if (busy) return
				setBusyAction('workspace')
				setWsNotice(null)
				setHostError(null)
				const wsSvc = ctx?.get?.('workspaces')
				const op = typeof wsSvc?.delete === 'function'
					? wsSvc.delete(workspaceId).then((res) => {
						if (res?.ok === false) throw new Error(String(res?.error?.message ?? translate('settings.ws.removeFailed')))
					})
					: requestDeleteWorkspace(workspaceId)
				op.then(() => {
					if (!mountedRef.current) return
					setRemovedWsIds((prev) => {
						const next = new Set(prev)
						next.add(workspaceId)
						return next
					})
					if (workspaceFilter === workspaceId) setWorkspaceFilter('all')
					setRemovingWsId(null)
					setWsNotice(translate('settings.ws.removedOk', { title }))
					setBusyAction(null)
					loadHostData(true)
				}).catch((reason) => {
					if (!mountedRef.current) return
					setRemovingWsId(null)
					setBusyAction(null)
					setHostError(reason instanceof Error ? reason.message : String(reason))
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
			let totalDetailText = translate('settings.storageSub', { sessions: survivingRows.length })
			if (stats.hasTotalBytes) {
				if (stats.totalSnapshotBytes > 0) {
					totalDetailText = translate('settings.storageSubWithSnapshots', {
						logs: formatBytes(stats.totalLogBytes),
						snapshots: formatBytes(stats.totalSnapshotBytes),
					})
				} else if (stats.attachedSubagentCount > 0 || stats.orphanCount > 0) {
					totalDetailText = translate('settings.storageSubWithChildren', {
						sessions: survivingRows.length,
						subagents: stats.attachedSubagentCount + stats.orphanCount,
					})
				}
			}

			const hasSnapshots = stats.snapshotSessionCount > 0 || stats.totalSnapshotBytes > 0
			const snapStatusText = !stats.hasTotalBytes && loadingHost
				? translate('settings.snapshots.checking')
				: hasSnapshots
					? translate('settings.snapshots.found', {
						count: stats.snapshotSessionCount,
						size: formatBytes(stats.totalSnapshotBytes) || '0 B',
					})
					: translate('settings.snapshots.none')

			let snapNoticeText = null
			if (snapNotice !== null) {
				const freedText = snapNotice.freedBytes > 0 ? formatBytes(snapNotice.freedBytes) : '0 B'
				snapNoticeText = snapNotice.skipped > 0
					? translate('settings.snapshots.resultPartial', { cleaned: snapNotice.cleaned, skipped: snapNotice.skipped, size: freedText })
					: translate('settings.snapshots.resultOk', { cleaned: snapNotice.cleaned, size: freedText })
			}

			let orphanStatusText
			if (!stats.hasTotalBytes && loadingHost) {
				orphanStatusText = translate('settings.orphans.checking')
			} else if (stats.orphanCount === 0) {
				orphanStatusText = translate('settings.orphans.none')
			} else {
				const sizePart = stats.orphanBytes > 0 ? formatBytes(stats.orphanBytes) : '0 B'
				orphanStatusText = stats.orphanNonDeletableCount > 0
					? translate('settings.orphans.foundWithSqlite', {
						count: stats.orphanCount,
						size: sizePart,
						sqlite: stats.orphanNonDeletableCount,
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

			let summaryText = null
			if (summary !== null && !busy) {
				if (summary.kind === 'delete') {
					summaryText = summary.failed > 0
						? translate('bulk.resultPartial', { succeeded: summary.succeeded, failed: summary.failed })
						: (Number.isFinite(summary.freedBytes) && summary.freedBytes > 0
							? translate('bulk.resultAllOkSize', { succeeded: summary.succeeded, size: formatBytes(summary.freedBytes) })
							: translate('bulk.resultAllOk', { succeeded: summary.succeeded }))
				} else if (summary.kind === 'archive') {
					summaryText = summary.failed > 0
						? translate('settings.batchArchivePartial', { succeeded: summary.succeeded, failed: summary.failed })
						: translate('settings.batchArchiveOk', { succeeded: summary.succeeded })
				} else if (summary.kind === 'unarchive') {
					summaryText = summary.failed > 0
						? translate('settings.batchUnarchivePartial', { succeeded: summary.succeeded, failed: summary.failed })
						: translate('settings.batchUnarchiveOk', { succeeded: summary.succeeded })
				} else if (summary.kind === 'export') {
					summaryText = summary.failed > 0
						? translate('settings.exportPartial', { succeeded: summary.succeeded, failed: summary.failed })
						: translate('settings.exportOk', { succeeded: summary.succeeded })
				} else if (summary.kind === 'snapshots') {
					const freed = summary.freedBytes > 0 ? formatBytes(summary.freedBytes) : '0 B'
					summaryText = translate('settings.snapshots.resultOk', { cleaned: summary.succeeded, size: freed })
				}
			}

			const maxWsBytes = workspaceRanking.reduce((m, w) => Math.max(m, w.bytes), 0)
			const visibleRanking = showAllWorkspaces ? workspaceRanking : workspaceRanking.slice(0, 5)

			const onSectionKeyDown = (event) => {
				if (event?.key !== 'Escape') return
				if (confirming) { setConfirming(false); event.stopPropagation?.() }
				else if (orphanConfirming) { setOrphanConfirming(false); event.stopPropagation?.() }
				else if (snapConfirming) { setSnapConfirming(false); event.stopPropagation?.() }
				else if (removingWsId !== null) { setRemovingWsId(null); event.stopPropagation?.() }
			}

			const barTotal = stats.mainLogBytes + stats.childLogBytes + stats.totalSnapshotBytes
			const barMainPct = barTotal > 0 ? (stats.mainLogBytes / barTotal) * 100 : 0
			const barChildPct = barTotal > 0 ? (stats.childLogBytes / barTotal) * 100 : 0
			const barSnapPct = barTotal > 0 ? (stats.totalSnapshotBytes / barTotal) * 100 : 0
			const barLabel = translate('settings.storageBarAria', {
				main: formatBytes(stats.mainLogBytes) || '0 B',
				child: formatBytes(stats.childLogBytes) || '0 B',
				snapshots: formatBytes(stats.totalSnapshotBytes) || '0 B',
			})

			return h('div', { className: 'dshsessionstudio-settings', onKeyDown: onSectionKeyDown },
				// Header row
				h('div', { className: 'dshsessionstudio-settings-head' },
					h('h2', { className: 'dshsessionstudio-settings-title' }, translate('settings.title')),
					h(PurgeButton, {
						disabled: busy || loadingHost,
						onClick: () => {
							setOrphanNotice(null)
							setOrphanError(null)
							setSnapNotice(null)
							setSnapError(null)
							setCompactNotice(null)
							setCompactError(null)
							setWsNotice(null)
							setOrphanConfirming(false)
							setSnapConfirming(false)
							loadHostData(true)
						},
					}, loadingHost ? translate('settings.refreshing') : translate('settings.refresh'))),

				hostError !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, hostError),

				// Card 1: Storage overview + mutually exclusive 3-segment storage bar
				h('section', { className: 'dshsessionstudio-card dshsessionstudio-card-stack', 'aria-label': translate('settings.storageTitle') },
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
									: translate('settings.selectedNone')))),
					barTotal > 0 && h('div', {
						className: 'dshsessionstudio-storage-bar',
						role: 'img',
						'aria-label': barLabel,
						title: barLabel,
					},
						stats.mainLogBytes > 0 && h('div', { className: 'dshsessionstudio-seg-main', style: { width: `${barMainPct}%` } }),
						stats.childLogBytes > 0 && h('div', { className: 'dshsessionstudio-seg-child', style: { width: `${barChildPct}%` } }),
						stats.totalSnapshotBytes > 0 && h('div', { className: 'dshsessionstudio-seg-snap', style: { width: `${barSnapPct}%` } }))),

				// Card 2: Quick space slimming (Rewind snapshots + Orphan subagents)
				h('section', { className: 'dshsessionstudio-card dshsessionstudio-card-stack', 'aria-label': translate('settings.slimTitle') },
					// Row A: Rewind snapshot slimming (keep chat logs!)
					h('div', { className: 'dshsessionstudio-card-row' },
						h('div', { className: 'dshsessionstudio-card-copy' },
							h('div', { className: 'dshsessionstudio-card-title' }, translate('settings.snapshots.title')),
							h('div', { className: 'dshsessionstudio-card-desc' }, translate('settings.snapshots.desc')),
							h('div', {
								className: hasSnapshots ? 'dshsessionstudio-orphan-status dshsessionstudio-orphan-status-found' : 'dshsessionstudio-orphan-status',
							}, snapStatusText)),
						h('div', { className: 'dshsessionstudio-card-actions' },
							snapConfirming
								? h(Fragment, null,
									h(PurgeButton, { disabled: busy, onClick: () => setSnapConfirming(false) }, translate('cancel')),
									h(PurgeButton, {
										danger: true,
										disabled: busy || !hasSnapshots,
										onClick: () => runCleanSnapshots(null),
									}, translate('settings.snapshots.confirmAction')))
								: h(PurgeButton, {
									disabled: busy || !hasSnapshots,
									onClick: () => { setSnapConfirming(true); setSnapError(null); setSnapNotice(null) },
								}, hasSnapshots
									? translate('settings.snapshots.action', { size: formatBytes(stats.totalSnapshotBytes) || '0 B' })
									: translate('settings.snapshots.idle')))),
					busyAction === 'snapshots' && h('div', { className: 'dshsessionstudio-status', role: 'status' }, translate('settings.snapshots.pending')),
					snapNoticeText !== null && busyAction !== 'snapshots' && h('div', {
						className: snapNotice.skipped > 0 ? 'dshsessionstudio-bulk-result-warn' : 'dshsessionstudio-bulk-result-ok',
						role: 'status',
					}, snapNoticeText),
					snapError !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, snapError),

					h('div', { className: 'dshsessionstudio-card-divider', role: 'separator' }),

					// Row B: Orphan subagent cleanup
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
					busyAction === 'orphans' && h('div', { className: 'dshsessionstudio-status', role: 'status' }, translate('settings.orphans.pending')),
					orphanNoticeText !== null && busyAction !== 'orphans' && h('div', {
						className: orphanNotice.skipped > 0 ? 'dshsessionstudio-bulk-result-warn' : 'dshsessionstudio-bulk-result-ok',
						role: 'status',
					}, orphanNoticeText),
					orphanError !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, orphanError),

					// Row C: SQLite storage compaction (`compactStorage()`)
					sqliteStorage !== null && h(Fragment, null,
						h('div', { className: 'dshsessionstudio-card-divider', role: 'separator' }),
						h('div', { className: 'dshsessionstudio-card-row' },
							h('div', { className: 'dshsessionstudio-card-copy' },
								h('div', { className: 'dshsessionstudio-card-title' }, translate('settings.compact.title')),
								h('div', { className: 'dshsessionstudio-card-desc' }, translate('settings.compact.desc')),
								h('div', {
									className: (sqliteStorage.reclaimableBytes ?? 0) > 0
										? 'dshsessionstudio-orphan-status dshsessionstudio-orphan-status-found'
										: 'dshsessionstudio-orphan-status',
								}, translate('settings.compact.status', {
									db: formatBytes(sqliteStorage.dbFileBytes ?? 0) || '0 B',
									reclaimable: formatBytes(sqliteStorage.reclaimableBytes ?? 0) || '0 B',
								}))),
							h('div', { className: 'dshsessionstudio-card-actions' },
								h(PurgeButton, {
									disabled: busy || sqliteStorage.canCompact !== true,
									title: sqliteStorage.canCompact !== true ? translate('settings.compact.unsupported') : undefined,
									onClick: runCompactSqlite,
								}, sqliteStorage.canCompact === true ? translate('settings.compact.action') : translate('settings.compact.unsupported')))),
						busyAction === 'compact' && h('div', { className: 'dshsessionstudio-status', role: 'status' }, translate('settings.compact.pending')),
						compactNotice !== null && busyAction !== 'compact' && h('div', { className: 'dshsessionstudio-bulk-result-ok', role: 'status' },
							translate('settings.compact.resultOk', { size: formatBytes(compactNotice.freedBytes) || '0 B' })),
						compactError !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, compactError))),

				// Card 3: Workspace storage ranking & missing-folder health check
				workspaceRanking.length > 0 && h('section', { className: 'dshsessionstudio-card dshsessionstudio-card-stack', 'aria-label': translate('settings.ws.title') },
					h('div', { className: 'dshsessionstudio-card-copy' },
						h('div', { className: 'dshsessionstudio-card-title' }, translate('settings.ws.title')),
						h('div', { className: 'dshsessionstudio-card-desc' },
							stats.missingWorkspaceCount > 0
								? translate('settings.ws.descMissing', { count: stats.missingWorkspaceCount })
								: translate('settings.ws.desc'))),
					h('div', { className: 'dshsessionstudio-ws-list', role: 'list' },
						visibleRanking.map((ws) => {
							const active = activeWorkspaceFilter === ws.workspaceId
							const pct = maxWsBytes > 0 ? Math.max(2, Math.round((ws.bytes / maxWsBytes) * 100)) : 0
							return h('div', {
								key: ws.workspaceId,
								role: 'listitem',
								className: active ? 'dshsessionstudio-ws-row dshsessionstudio-ws-row-active' : 'dshsessionstudio-ws-row',
								onClick: () => {
									if (ws.count > 0) {
										setWorkspaceFilter(active ? 'all' : ws.workspaceId)
										lastAnchorRef.current = null
									}
								},
							},
								h('div', { className: 'dshsessionstudio-ws-main' },
									h('div', { className: 'dshsessionstudio-ws-top' },
										h('span', { className: 'dshsessionstudio-ws-name' }, ws.title),
										!ws.pathExists && h('span', { className: 'dshsessionstudio-badge dshsessionstudio-badge-warn' }, translate('settings.ws.missingBadge')),
										h('span', { className: 'dshsessionstudio-ws-meta' },
											`${translate('settings.ws.sessionCount', { count: ws.count })}${ws.bytes > 0 ? ` · ${formatBytes(ws.bytes)}` : ''}`)),
									ws.bytes > 0 && h('div', { className: 'dshsessionstudio-ws-bar-track', 'aria-hidden': 'true' },
										h('div', { className: 'dshsessionstudio-ws-bar-fill', style: { width: `${pct}%` } }))),
								!ws.pathExists && h('div', {
									className: 'dshsessionstudio-ws-actions',
									onClick: (event) => event.stopPropagation(),
								},
									removingWsId === ws.workspaceId
										? h(Fragment, null,
											h('span', { className: 'dshsessionstudio-bulk-meta' }, translate('settings.ws.confirmHint')),
											h('button', {
												type: 'button',
												className: 'dshsessionstudio-mini-btn',
												disabled: busy,
												onClick: () => setRemovingWsId(null),
											}, translate('cancel')),
											h('button', {
												type: 'button',
												className: 'dshsessionstudio-mini-btn dshsessionstudio-mini-btn-danger',
												disabled: busy,
												onClick: () => runRemoveWorkspace(ws.workspaceId, ws.title),
											}, translate('settings.ws.confirmRemove')))
										: h('button', {
											type: 'button',
											className: 'dshsessionstudio-mini-btn dshsessionstudio-mini-btn-danger',
											disabled: busy,
											onClick: () => setRemovingWsId(ws.workspaceId),
										}, translate('settings.ws.removeAction'))))
						})),
					workspaceRanking.length > 5 && h('button', {
						type: 'button',
						className: 'dshsessionstudio-link-btn dshsessionstudio-link-muted',
						onClick: () => setShowAllWorkspaces((v) => !v),
					}, showAllWorkspaces
						? translate('settings.ws.collapse')
						: translate('settings.ws.expandAll', { count: workspaceRanking.length })),
					wsNotice !== null && h('div', { className: 'dshsessionstudio-bulk-result-ok', role: 'status' }, wsNotice)),

				// Card 4: Session organizer (Archive / Export / Slim Snapshots / Permanent Delete)
				h('section', { className: 'dshsessionstudio-card dshsessionstudio-card-stack', 'aria-label': translate('bulk.title') },
					h('div', { className: 'dshsessionstudio-card-copy' },
						h('div', { className: 'dshsessionstudio-card-title' }, translate('bulk.title')),
						h('div', { className: 'dshsessionstudio-card-desc' }, translate('bulk.desc'))),

					// Filter pills + quick filters + workspace selector + search + sort toggle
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
						h('div', { className: 'dshsessionstudio-quick-filters' },
							h('button', {
								type: 'button',
								'aria-pressed': quickStale ? 'true' : 'false',
								className: quickStale ? 'dshsessionstudio-chip dshsessionstudio-chip-active' : 'dshsessionstudio-chip',
								disabled: busy,
								onClick: () => { setQuickStale((v) => !v); lastAnchorRef.current = null },
							}, `${translate('settings.quick.stale30d')} (${counts.stale})`),
							h('button', {
								type: 'button',
								'aria-pressed': quickTiny ? 'true' : 'false',
								className: quickTiny ? 'dshsessionstudio-chip dshsessionstudio-chip-active' : 'dshsessionstudio-chip',
								disabled: busy,
								onClick: () => { setQuickTiny((v) => !v); lastAnchorRef.current = null },
							}, `${translate('settings.quick.tiny')} (${counts.tiny})`)),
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

					// Scrollable session list with memoized `SessionRow`
					h('div', { className: 'dshsessionstudio-bulk-list', role: 'list' },
						visibleRows.length === 0
							? h('div', { className: 'dshsessionstudio-bulk-empty' }, translate('bulk.empty'))
							: visibleRows.map((row, index) => {
								const selectable = isSelectable(row)
								return h(SessionRow, {
									key: row.sessionId,
									row,
									index,
									selectable,
									checked: selectable && eligibleSelectedSet.has(row.sessionId),
									busy,
									rowErr: rowErrors.get(row.sessionId),
									translate: stableTranslate,
									onToggle: stableToggle,
									onPreview: stablePreview,
								})
							})),

					// Export option toggles
					h('div', { className: 'dshsessionstudio-export-opts' },
						h('label', { className: 'dshsessionstudio-export-opt' },
							h('input', {
								type: 'checkbox',
								checked: exportCleanQa,
								disabled: busy,
								onChange: (event) => setExportCleanQa(event.target.checked),
							}),
							h('span', null, translate('settings.exportQaOnly'))),
						h('label', { className: 'dshsessionstudio-export-opt' },
							h('input', {
								type: 'checkbox',
								checked: exportFrontmatter,
								disabled: busy,
								'aria-label': translate('settings.exportFrontmatter'),
								onChange: (event) => setExportFrontmatter(event.target.checked),
							}),
							h('span', null, translate('settings.exportFrontmatter')))),

					// Inline confirmation warning banner (for permanent delete)
					confirming && h('div', { className: 'dshsessionstudio-bulk-confirm-banner', role: 'alert' },
						h('div', { className: 'dshsessionstudio-bulk-confirm-row' },
							h('span', null,
								translate('bulk.confirmWarn', { count: selectedCount })
								+ (hasSelectedBytes ? ` · ${translate('preview.reclaim', { size: formatBytes(selectedBytes) })}` : '')
								+ (selectedActiveIds.length > 0 ? ` · ${translate('bulk.confirmUnarchived', { count: selectedActiveIds.length })}` : '')),
							h('button', {
								type: 'button',
								className: 'dshsessionstudio-mini-btn',
								disabled: busy || selectedCount === 0,
								onClick: runExport,
							}, translate('bulk.exportBackupFirst')))),

					// Progress / outcome / error banners
					busyAction === 'delete' && h('div', { className: 'dshsessionstudio-status', role: 'status' },
						translate('bulk.pending', { count: selectedCount })),
					busyAction === 'archive' && h('div', { className: 'dshsessionstudio-status', role: 'status' },
						translate('settings.archivingPending')),
					busyAction === 'unarchive' && h('div', { className: 'dshsessionstudio-status', role: 'status' },
						translate('settings.unarchivingPending')),
					busyAction === 'export' && h('div', { className: 'dshsessionstudio-status', role: 'status' },
						translate('settings.exportPending')),
					summaryText !== null && h('div', {
						className: summary.failed > 0 ? 'dshsessionstudio-bulk-result-warn' : 'dshsessionstudio-bulk-result-ok',
						role: 'status',
					}, summaryText),
					error !== null && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, error),

					// Bottom action bar inside Card 4
					h('div', { className: 'dshsessionstudio-card-footer' },
						confirming
							? h(Fragment, null,
								h(PurgeButton, { disabled: busy, autoFocus: true, onClick: () => setConfirming(false) }, translate('bulk.back')),
								h(PurgeButton, { danger: true, disabled: busy || selectedCount === 0, onClick: runBulkDelete },
									translate('bulk.confirmAction', { count: selectedCount })))
							: h(Fragment, null,
								h(PurgeButton, { disabled: busy || selectedCount === 0, onClick: runExport },
									translate('settings.exportAction', { count: selectedCount })),
								selectedActiveIds.length > 0 && h(PurgeButton, {
									disabled: busy,
									onClick: () => runBatchArchive(true),
								}, translate('settings.archiveSelected', { count: selectedActiveIds.length })),
								selectedArchivedIds.length > 0 && h(PurgeButton, {
									disabled: busy,
									onClick: () => runBatchArchive(false),
								}, translate('settings.unarchiveSelected', { count: selectedArchivedIds.length })),
								selectedSnapshotIds.length > 0 && h(PurgeButton, {
									disabled: busy,
									onClick: () => runCleanSnapshots(selectedSnapshotIds),
								}, translate('settings.cleanSelectedSnapshots', { size: formatBytes(selectedSnapshotBytes) || '0 B' })),
								h(PurgeButton, {
									danger: true,
									disabled: busy || selectedCount === 0,
									onClick: () => { setConfirming(true); setError(null) },
								}, translate('bulk.deleteSelected', { count: selectedCount }))))),

				// Card 5: Sidebar workspace auto-order preference toggle
				h('section', { className: 'dshsessionstudio-card', 'aria-label': translate('settings.orderPref.title') },
					h('div', { className: 'dshsessionstudio-card-row' },
						h('div', { className: 'dshsessionstudio-card-copy' },
							h('div', { className: 'dshsessionstudio-card-title' }, translate('settings.orderPref.title')),
							h('div', { className: 'dshsessionstudio-card-desc' }, translate('settings.orderPref.desc'))),
						h('button', {
							type: 'button',
							role: 'switch',
							'aria-checked': autoOrderEnabled ? 'true' : 'false',
							'aria-label': translate('settings.orderPref.title'),
							className: autoOrderEnabled ? 'dshsessionstudio-switch dshsessionstudio-switch-on' : 'dshsessionstudio-switch',
							disabled: busy,
							onClick: toggleAutoOrder,
						}, h('span', { className: 'dshsessionstudio-switch-thumb' })))))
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
		/**
		 * Build the short impact preview summary shown inside the confirm dialog.
		 *
		 * @param preview - the host's `inspect` payload.
		 * @param t - locale lookup.
		 * @returns summary text, or empty string when nothing meaningful to show.
		 */
		function previewSummary(preview, t) {
			if (preview === null || preview === undefined) return ''
			const parts = []
			if (typeof preview.totalBytes === 'number' && preview.totalBytes > 0) {
				parts.push(t('preview.reclaim', { size: formatBytes(preview.totalBytes) }))
			}
			const cascade = typeof preview.cascadeCount === 'number' ? preview.cascadeCount : 0
			const runningCascade = typeof preview.runningCascadeCount === 'number' ? preview.runningCascadeCount : 0
			if (cascade > 0) {
				parts.push(t('preview.cascade', { count: String(cascade) }))
				if (runningCascade > 0) {
					parts.push(t('preview.cascadeRunning', { count: String(runningCascade) }))
				}
			}
			return parts.join(' · ')
		}

		function DeleteConfirmForm({ request, requestStore, noticeStore, settle, t }) {
			const [deleting, setDeleting] = useState(false)
			const [error, setError] = useState(null)
			const [preview, setPreview] = useState(request.preview ?? null)

			if (typeof useEffect === 'function') {
				useEffect(() => {
					if (typeof request.inspect !== 'function') return undefined
					let cancelled = false
					Promise.resolve(request.inspect())
						.then((info) => {
							if (!cancelled && info !== null && typeof info === 'object') setPreview(info)
						})
						.catch(() => {
							// Preview is strictly best-effort; never block or fail the dialog.
						})
					return () => { cancelled = true }
				}, [request.sessionId])
			}

			const isRunning = preview?.running === true
			const summary = isRunning ? '' : previewSummary(preview, t)
			const close = () => {
				// Not cancellable while the deletion is in flight.
				if (deleting) return
				requestStore.set(null)
			}
			const confirm = () => {
				if (isRunning) return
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
					h(PurgeButton, { danger: true, disabled: deleting || isRunning, onClick: confirm }, t('confirm.action'))),
			},
				summary !== '' && h('div', { className: 'dshsessionstudio-preview', role: 'note' }, summary),
				isRunning && h('div', { className: 'dshsessionstudio-error', role: 'alert' }, t('preview.running')),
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
.dshsessionstudio-preview {
  color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px;
  padding: 8px 10px; border-radius: var(--dsw-radius-sm, 8px);
  background: var(--dsw-alias-interactive-bg-hover);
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
  flex-wrap: wrap; padding-top: 4px;
}
.dshsessionstudio-card-divider {
  height: 0.5px; background: var(--dsw-alias-border-l2); margin: 2px 0;
}
.dshsessionstudio-quick-filters {
  display: flex; flex-wrap: wrap; gap: 6px;
}
.dshsessionstudio-ws-list {
  display: flex; flex-direction: column; gap: 6px;
}
.dshsessionstudio-ws-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 7px 10px; border-radius: var(--dsw-radius-sm, 8px); cursor: pointer;
}
.dshsessionstudio-ws-row:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dshsessionstudio-ws-row-active {
  background: var(--dsw-alias-interactive-bg-hover);
  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l2);
}
.dshsessionstudio-ws-main {
  flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px;
}
.dshsessionstudio-ws-top {
  display: flex; align-items: center; gap: 6px; min-width: 0;
}
.dshsessionstudio-ws-name {
  flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-ws-meta {
  flex: none; font-size: 12px; line-height: 18px;
  font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-ws-bar-track {
  height: 4px; border-radius: 2px; overflow: hidden;
  background: var(--dsw-alias-border-l2, rgba(128,128,128,0.18));
}
.dshsessionstudio-ws-bar-fill {
  height: 100%; border-radius: 2px;
  background: var(--dsw-alias-label-secondary, currentColor);
  opacity: 0.65;
}
.dshsessionstudio-ws-actions {
  display: inline-flex; align-items: center; gap: 6px; flex: none;
}
.dshsessionstudio-bulk-row-right {
  flex: none; display: inline-flex; align-items: center; gap: 8px;
}
.dshsessionstudio-mini-btn {
  box-sizing: border-box; height: 24px; padding: 0 8px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent; cursor: pointer; font-size: 11px; line-height: 16px;
  color: var(--dsw-alias-label-secondary);
}
.dshsessionstudio-mini-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dshsessionstudio-mini-btn:disabled { opacity: 0.35; cursor: not-allowed; }
.dshsessionstudio-mini-btn-danger:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
.dshsessionstudio-export-opts {
  display: flex; flex-direction: column; gap: 4px;
}
.dshsessionstudio-export-opt {
  display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary);
  user-select: none;
}
.dshsessionstudio-switch {
  position: relative; flex: none; width: 40px; height: 22px; padding: 2px;
  border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,0.25));
  cursor: pointer; transition: background 0.15s ease;
}
.dshsessionstudio-switch-on {
  background: var(--dsw-alias-label-primary, #3b82f6);
  border-color: transparent;
}
.dshsessionstudio-switch:disabled { opacity: 0.4; cursor: not-allowed; }
.dshsessionstudio-switch-thumb {
  display: block; width: 16px; height: 16px; border-radius: 50%;
  background: var(--dsw-alias-bg-layer-2, #ffffff);
  transition: transform 0.15s ease;
}
.dshsessionstudio-switch-on .dshsessionstudio-switch-thumb {
  transform: translateX(18px);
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
  content-visibility: auto; contain-intrinsic-size: auto 64px;
}
.dshsessionstudio-storage-bar {
  display: flex; height: 6px; border-radius: 999px; overflow: hidden;
  background: var(--dsw-alias-border-l2, rgba(128,128,128,0.18));
}
.dshsessionstudio-seg-main { height: 100%; background: var(--dsw-alias-label-primary, #3b82f6); }
.dshsessionstudio-seg-child { height: 100%; background: var(--dsw-alias-label-secondary, #64748b); opacity: 0.7; }
.dshsessionstudio-seg-snap { height: 100%; background: var(--dsw-alias-state-error-primary, #ef4444); opacity: 0.65; }
.dshsessionstudio-bulk-confirm-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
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
				'preview.reclaim': '预计释放约 {size}',
				'preview.cascade': '含 {count} 个子代理会话将一并清除',
				'preview.cascadeRunning': '其中 {count} 个仍在运行将被跳过',
				'preview.running': '这个会话仍在运行，无法删除。请先停止它。',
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
				'settings.storageSubWithSnapshots': '对话记录 {logs} · 回退快照 {snapshots}',
				'settings.storageBarAria': '空间构成：主会话日志 {main}，子会话日志 {child}，回退快照 {snapshots}',
				'settings.compact.title': '整理数据库空间',
				'settings.compact.desc': '调用宿主后台压缩（VACUUM）释放 SQLite 删除会话后留下的空闲页，不阻塞主界面。',
				'settings.compact.status': '数据库约 {db}，其中可回收空闲页约 {reclaimable}',
				'settings.compact.action': '整理数据库空间',
				'settings.compact.unsupported': '当前宿主版本不支持整理',
				'settings.compact.pending': '正在整理数据库空间…',
				'settings.compact.resultOk': '数据库整理完成，实际释放约 {size}。',
				'settings.countsTitle': '未归档 / 已归档',
				'settings.countsSub': '侧边栏主会话统计',
				'settings.selectedTitle': '已选预计释放',
				'settings.selectedShort': '{count} 个',
				'settings.selectedNone': '尚未勾选会话',
				'settings.slimTitle': '空间瘦身',
				'settings.snapshots.title': '清理文件回退快照（保留聊天记录）',
				'settings.snapshots.desc': '仅删除对话回退留下的大体积文件备份，所有聊天记录原封不动保留。',
				'settings.snapshots.checking': '正在统计回退快照…',
				'settings.snapshots.none': '当前没有回退快照',
				'settings.snapshots.found': '共 {count} 个会话留有回退快照，合计占 {size}',
				'settings.snapshots.action': '一键瘦身（{size}）',
				'settings.snapshots.idle': '无需清理',
				'settings.snapshots.confirmAction': '确认清理快照',
				'settings.snapshots.pending': '正在清理回退快照…',
				'settings.snapshots.resultOk': '已清理 {cleaned} 个回退快照，释放约 {size}，聊天记录均已保留。',
				'settings.snapshots.resultPartial': '已清理 {cleaned} 个回退快照（释放约 {size}），跳过 {skipped} 个运行中会话。',
				'settings.orphans.title': '残留子对话清理',
				'settings.orphans.desc': '原对话已删除但仍残留在硬盘里的子对话（侧边栏不可见），清理可安全释放空间。',
				'settings.orphans.checking': '正在检查残留子对话…',
				'settings.orphans.none': '当前没有残留子对话',
				'settings.orphans.found': '发现 {count} 个残留子对话，共占 {size}',
				'settings.orphans.foundWithSqlite': '发现 {count} 个残留子对话（共 {size}，其中 {sqlite} 个暂无法自动清理）',
				'settings.orphans.sweepAction': '一键清理（{count}）',
				'settings.orphans.sweepIdle': '无需清理',
				'settings.orphans.confirmAction': '确认清理（{count}）',
				'settings.orphans.pending': '正在清理残留子对话…',
				'settings.orphans.resultNone': '当前没有可清理的残留子对话。',
				'settings.orphans.resultOk': '已清理 {swept} 个残留子对话。',
				'settings.orphans.resultOkSize': '已清理 {swept} 个残留子对话，释放约 {size}。',
				'settings.orphans.resultPartial': '已清理 {swept} 个残留子对话，跳过 {skipped} 个（可能仍在运行）。',
				'settings.orphans.resultPartialSize': '已清理 {swept} 个残留子对话（释放约 {size}），跳过 {skipped} 个。',
				'settings.ws.title': '按工作区空间排行',
				'settings.ws.desc': '点击任意工作区可快速筛选其下的对话。',
				'settings.ws.descMissing': '发现 {count} 个本地目录已不存在的失效工作区；点击任意工作区可筛选其下的对话。',
				'settings.ws.sessionCount': '{count} 个会话',
				'settings.ws.missingBadge': '目录已不存在',
				'settings.ws.removeAction': '移除失效工作区',
				'settings.ws.confirmRemove': '确认移除',
				'settings.ws.confirmHint': '仅移除侧边栏工作区记录，不删除历史对话',
				'settings.ws.removedOk': '已移除失效工作区“{title}”。',
				'settings.ws.removeFailed': '移除工作区失败',
				'settings.ws.expandAll': '展开全部 {count} 个工作区',
				'settings.ws.collapse': '收起工作区列表',
				'settings.quick.stale30d': '超 30 天未动',
				'settings.quick.tiny': '几乎空白',
				'settings.workspaceFilterLabel': '按工作区筛选',
				'settings.allWorkspaces': '全部工作区（{count}）',
				'settings.sortLabel': '排序方式',
				'settings.sortRecent': '按时间',
				'settings.sortSize': '按大小',
				'settings.clearSelection': '清空已选',
				'settings.subagentBadge': '含 {count} 个子对话',
				'settings.snapshotBadge': '含快照 {size}',
				'settings.preview': '查看',
				'settings.previewHint': '关闭设置并打开这条对话查看内容',
				'settings.previewArchivedHint': '已归档会话请先取消归档后再打开查看',
				'settings.exportQaOnly': '导出笔记时仅保留问答（自动过滤思考过程与工具调用细节）',
				'settings.exportFrontmatter': '附加 YAML Frontmatter 元信息（兼容 Obsidian 等笔记软件）',
				'settings.exportAction': '导出笔记（{count}）',
				'settings.exportPending': '正在导出笔记文档…',
				'settings.exportOk': '已导出 {succeeded} 篇对话笔记文档。',
				'settings.exportPartial': '已导出 {succeeded} 篇对话笔记，失败 {failed} 篇。',
				'settings.exportFailed': '导出失败',
				'settings.exportFailedInZip': '导出失败（详见压缩包内 _export-errors.txt）',
				'settings.archiveSelected': '批量归档（{count}）',
				'settings.unarchiveSelected': '取消归档（{count}）',
				'settings.archivingPending': '正在批量归档…',
				'settings.unarchivingPending': '正在批量取消归档…',
				'settings.batchArchiveOk': '已归档 {succeeded} 个会话。',
				'settings.batchArchivePartial': '已归档 {succeeded} 个会话，失败 {failed} 个。',
				'settings.batchUnarchiveOk': '已取消归档 {succeeded} 个会话。',
				'settings.batchUnarchivePartial': '已取消归档 {succeeded} 个会话，失败 {failed} 个。',
				'settings.cleanSelectedSnapshots': '仅清快照（{size}）',
				'settings.orderPref.title': '侧边栏工作区按最近活动自动排序',
				'settings.orderPref.desc': '开启后自动把正在运行和最近聊过的工作区排在最上面；关闭后立即恢复软件原本的手动顺序。',
				'bulk.title': '会话整理台',
				'bulk.desc': '勾选对话即可批量导出笔记、批量归档、清理快照或永久删除（永久删除后无法恢复）。',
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
				'bulk.confirmUnarchived': '含 {count} 个未归档会话',
				'bulk.exportBackupFirst': '先导出备份',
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
				'preview.reclaim': 'Reclaims ~{size}',
				'preview.cascade': 'includes {count} subagent session(s)',
				'preview.cascadeRunning': '{count} still running will be skipped',
				'preview.running': 'This session is still running and cannot be deleted. Stop it first.',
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
				'settings.storageSubWithSnapshots': 'Logs {logs} · Snapshots {snapshots}',
				'settings.storageBarAria': 'Storage breakdown: main logs {main}, child logs {child}, snapshots {snapshots}',
				'settings.compact.title': 'Compact database space',
				'settings.compact.desc': 'Run background SQLite VACUUM to reclaim freelist pages left by deleted sessions.',
				'settings.compact.status': 'Database ~{db}, reclaimable freelist ~{reclaimable}',
				'settings.compact.action': 'Compact database',
				'settings.compact.unsupported': 'Not supported by this DSH version',
				'settings.compact.pending': 'Compacting database…',
				'settings.compact.resultOk': 'Database compacted, freed ~{size}.',
				'settings.countsTitle': 'Active / Archived',
				'settings.countsSub': 'Sidebar sessions',
				'settings.selectedTitle': 'Selected to free',
				'settings.selectedShort': '{count} selected',
				'settings.selectedNone': 'No sessions selected',
				'settings.slimTitle': 'Space cleanup',
				'settings.snapshots.title': 'Clear rewind snapshots (keep chats)',
				'settings.snapshots.desc': 'Delete only rewind file backups to reclaim space while keeping every conversation intact.',
				'settings.snapshots.checking': 'Measuring rewind snapshots…',
				'settings.snapshots.none': 'No rewind snapshots found',
				'settings.snapshots.found': '{count} sessions hold rewind snapshots totaling {size}',
				'settings.snapshots.action': 'Clear snapshots ({size})',
				'settings.snapshots.idle': 'Nothing to clean',
				'settings.snapshots.confirmAction': 'Confirm clear',
				'settings.snapshots.pending': 'Clearing rewind snapshots…',
				'settings.snapshots.resultOk': 'Cleared {cleaned} rewind snapshots, freed ~{size} (all chats preserved).',
				'settings.snapshots.resultPartial': 'Cleared {cleaned} snapshots (~{size} freed), skipped {skipped} running.',
				'settings.orphans.title': 'Orphan subagent cleanup',
				'settings.orphans.desc': 'Subagent threads left on disk after their parent conversation was deleted (hidden from the sidebar).',
				'settings.orphans.checking': 'Checking for orphan subagents…',
				'settings.orphans.none': 'No orphan subagents found',
				'settings.orphans.found': 'Found {count} orphan subagents using {size}',
				'settings.orphans.foundWithSqlite': 'Found {count} orphan subagents ({size}; {sqlite} cannot be swept directly)',
				'settings.orphans.sweepAction': 'Clean up ({count})',
				'settings.orphans.sweepIdle': 'Nothing to clean',
				'settings.orphans.confirmAction': 'Confirm cleanup ({count})',
				'settings.orphans.pending': 'Cleaning up orphan subagents…',
				'settings.orphans.resultNone': 'No sweepable orphan subagents remain.',
				'settings.orphans.resultOk': 'Cleaned up {swept} orphan subagents.',
				'settings.orphans.resultOkSize': 'Cleaned up {swept} orphan subagents, freed ~{size}.',
				'settings.orphans.resultPartial': 'Cleaned up {swept} orphan subagents, skipped {skipped}.',
				'settings.orphans.resultPartialSize': 'Cleaned up {swept} orphan subagents (~{size} freed), skipped {skipped}.',
				'settings.ws.title': 'Storage by workspace',
				'settings.ws.desc': 'Click any workspace to filter its conversations below.',
				'settings.ws.descMissing': '{count} workspaces point to folders that no longer exist on disk.',
				'settings.ws.sessionCount': '{count} sessions',
				'settings.ws.missingBadge': 'Folder missing',
				'settings.ws.removeAction': 'Remove missing',
				'settings.ws.confirmRemove': 'Confirm remove',
				'settings.ws.confirmHint': 'Removes sidebar entry only; chat history is kept',
				'settings.ws.removedOk': 'Removed missing workspace “{title}”.',
				'settings.ws.removeFailed': 'Failed to remove workspace',
				'settings.ws.expandAll': 'Show all {count} workspaces',
				'settings.ws.collapse': 'Show fewer workspaces',
				'settings.quick.stale30d': 'Inactive >30d',
				'settings.quick.tiny': 'Nearly empty',
				'settings.workspaceFilterLabel': 'Filter by workspace',
				'settings.allWorkspaces': 'All workspaces ({count})',
				'settings.sortLabel': 'Sort order',
				'settings.sortRecent': 'Recent',
				'settings.sortSize': 'Largest',
				'settings.clearSelection': 'Clear selection',
				'settings.subagentBadge': '+{count} subagents',
				'settings.snapshotBadge': 'snapshots {size}',
				'settings.preview': 'Open',
				'settings.previewHint': 'Close Settings and open this conversation',
				'settings.previewArchivedHint': 'Unarchive this session before opening it',
				'settings.exportQaOnly': 'Clean Q&A export (omit reasoning & tool calls)',
				'settings.exportFrontmatter': 'Include YAML frontmatter metadata (Obsidian compatible)',
				'settings.exportAction': 'Export notes ({count})',
				'settings.exportPending': 'Exporting Markdown notes…',
				'settings.exportOk': 'Exported {succeeded} conversation notes.',
				'settings.exportPartial': 'Exported {succeeded} notes, {failed} failed.',
				'settings.exportFailed': 'Export failed',
				'settings.exportFailedInZip': 'Export failed (see _export-errors.txt inside the ZIP)',
				'settings.archiveSelected': 'Archive ({count})',
				'settings.unarchiveSelected': 'Unarchive ({count})',
				'settings.archivingPending': 'Archiving sessions…',
				'settings.unarchivingPending': 'Unarchiving sessions…',
				'settings.batchArchiveOk': 'Archived {succeeded} sessions.',
				'settings.batchArchivePartial': 'Archived {succeeded} sessions, {failed} failed.',
				'settings.batchUnarchiveOk': 'Unarchived {succeeded} sessions.',
				'settings.batchUnarchivePartial': 'Unarchived {succeeded} sessions, {failed} failed.',
				'settings.cleanSelectedSnapshots': 'Clear snapshots ({size})',
				'settings.orderPref.title': 'Auto-order sidebar workspaces by recent activity',
				'settings.orderPref.desc': 'Float running and recently active workspaces to the top; turn off to restore DSH manual ordering immediately.',
				'bulk.title': 'Session organizer',
				'bulk.desc': 'Select conversations to export notes, archive, slim snapshots, or permanently delete.',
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
				'bulk.confirmUnarchived': '{count} unarchived',
				'bulk.exportBackupFirst': 'Export backup first',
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
		 * Best-effort read-only inspection before confirming deletion.
		 *
		 * Returns null on any failure or timeout so the confirmation dialog
		 * degrades silently rather than blocking deletion.
		 *
		 * @param sessionId - the session to inspect.
		 * @returns the impact summary, or null.
		 */
		async function requestInspect(sessionId) {
			const controller = typeof AbortController === 'function' ? new AbortController() : null
			const timer = controller !== null && typeof globalThis.setTimeout === 'function'
				? globalThis.setTimeout(() => controller.abort(), INSPECT_TIMEOUT_MS)
				: null
			try {
				const init = {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ action: 'inspect', sessionId }),
				}
				if (controller !== null) init.signal = controller.signal
				const response = await fetch(API_ROUTE, init)
				const payload = await response.json()
				return payload !== null && payload.ok === true ? payload : null
			} catch {
				return null
			} finally {
				if (timer !== null) globalThis.clearTimeout?.(timer)
			}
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

		/** Ask the Host to clear rewind snapshots (all or selected sessions) without touching chats. */
		function requestCleanSnapshots(sessionIds = null) {
			return requestApi(
				Array.isArray(sessionIds) ? { action: 'cleanSnapshots', sessionIds } : { action: 'cleanSnapshots' },
				BULK_DELETE_TIMEOUT_MS,
			)
		}

		/** Ask the Host to export selected sessions as readable Markdown notes. */
		function requestExportSessions(sessionIds, mode, titles, frontmatter = false) {
			return requestApi(
				frontmatter === true
					? { action: 'exportSessions', sessionIds, mode, titles, frontmatter: true }
					: { action: 'exportSessions', sessionIds, mode, titles },
				BULK_DELETE_TIMEOUT_MS,
			)
		}

		/** Ask the Host to stream back a DEFLATE-compressed UTF-8 ZIP for 2+ sessions. */
		async function requestExportZip(sessionIds, mode, titles, frontmatter = false) {
			const override = Number(globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__)
			const timeoutMs = Number.isFinite(override) && override > 0 ? override : BULK_DELETE_TIMEOUT_MS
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
					credentials: 'same-origin',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(frontmatter === true
						? { sessionIds, mode, titles, frontmatter: true }
						: { sessionIds, mode, titles }),
				}
				if (controller !== null) init.signal = controller.signal
				response = await fetch(EXPORT_ZIP_ROUTE, init)
			} catch (reason) {
				if (timedOut === true) {
					throw new Error(`导出请求超时（超过 ${Math.round(timeoutMs / 1000)} 秒未收到响应）。`)
				}
				throw new Error('无法连接到 Harness 主进程：' + String(reason?.message ?? reason))
			} finally {
				if (timer !== null) globalThis.clearTimeout?.(timer)
			}
			if (response?.ok !== true) {
				let message = `导出失败（HTTP ${response?.status ?? 'ERR'}）`
				try {
					const payload = await response.json()
					if (typeof payload?.message === 'string' && payload.message !== '') message = payload.message
				} catch {}
				throw new Error(message)
			}
			const buf = await response.arrayBuffer()
			const bytes = new Uint8Array(buf)
			const d = new Date()
			const pad = (n) => String(n).padStart(2, '0')
			const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
			const disposition = response.headers?.get?.('content-disposition') ?? ''
			const match = /filename="([^"]+)"/.exec(disposition)
			const filename = match !== null ? match[1] : `deepseek-sessions-${stamp}.zip`
			const failedRaw = response.headers?.get?.('x-dsh-export-failed') ?? ''
			const failedIds = failedRaw.split(',').map((s) => s.trim()).filter((s) => s !== '')
			const countRaw = Number(response.headers?.get?.('x-dsh-export-failed-count') ?? failedIds.length)
			const failedCount = Number.isFinite(countRaw) && countRaw >= 0 ? countRaw : failedIds.length
			return { bytes, filename, failedIds, failedCount }
		}

		/** Ask the Host to compact SQLite storage via `compactStorage()`. */
		function requestCompactSqlite() {
			return requestApi({ action: 'compactSqlite' }, BULK_DELETE_TIMEOUT_MS)
		}

		/** Fallback Host batch archive/unarchive when client workspaces controller lacks the method. */
		function requestBatchArchive(sessionIds, archived) {
			return requestApi({ action: 'batchArchive', sessionIds, archived }, BULK_DELETE_TIMEOUT_MS)
		}

		/** Fallback Host workspace deletion for missing-directory cleanup. */
		function requestDeleteWorkspace(workspaceId) {
			return requestApi({ action: 'deleteWorkspace', workspaceId }, DELETE_TIMEOUT_MS)
		}

		/** Persist plugin preferences (such as `workspaceAutoOrder`) on the Host. */
		function requestSaveSettings(patch) {
			return requestApi({ action: 'settings', ...patch }, DELETE_TIMEOUT_MS)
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
				const workspaceOrderStore = createStore(readStoredAutoOrder())

				// Low-priority startup sync of `workspaceAutoOrder` from Host `state.json`
				// so `localStorage` never drifts from the authoritative Host preference.
				if (typeof globalThis.fetch === 'function') {
					requestApi({ action: 'settings' }, DELETE_TIMEOUT_MS)
						.then((payload) => {
							const enabled = payload?.settings?.workspaceAutoOrder
							if (typeof enabled === 'boolean' && enabled !== workspaceOrderStore.getSnapshot()) {
								writeStoredAutoOrder(enabled)
								workspaceOrderStore.set(enabled)
							}
						})
						.catch(() => {
							// Best-effort sync; keep localStorage fallback.
						})
				}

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
								inspect: () => requestInspect(sessionId),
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
						workspaceOrderStore,
						settleBulk: (deletedIds) => settleAfterBulkDelete(ctx, deletedIds),
					}),
				}, SessionManagementSection))

				ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
					name: 'settings.section.icon',
					id: SETTINGS_SECTION_ID,
					order: SETTINGS_SECTION_ORDER,
				}, SettingsNavIcon))

				// Workspace ordering rides on two optional services and respects the
				// user's `workspaceAutoOrder` preference live (toggling OFF restores
				// DSH's committed manual order immediately without a reload).
				const startOrdering = (scope) => {
					scope.effect(() => {
						let detach = null
						const syncEnabled = () => {
							const enabled = workspaceOrderStore.getSnapshot() === true
							if (enabled) {
								if (detach === null) detach = installWorkspaceOrdering(scope)
							} else {
								if (detach !== null) {
									try { detach() } catch {}
									detach = null
								}
								const model = scope.get('workspaces')?.list
								if (Array.isArray(model?.committedOrder) && model.committedOrder.length > 0 && typeof model.installOrder === 'function') {
									try { model.installOrder(model.committedOrder) } catch {}
								}
							}
						}
						syncEnabled()
						const unsub = workspaceOrderStore.subscribe(syncEnabled)
						return () => {
							unsub()
							if (detach !== null) {
								try { detach() } catch {}
								detach = null
							}
						}
					}, 'dsh-session-studio: workspace order')
				}
				if (typeof ctx.inject === 'function') ctx.inject(['workspaces', 'sessions'], startOrdering)
				else startOrdering(ctx)
			},
		}
	},
})
