/**
 * Offline test suite for the Settings -> Session Management console in client.js.
 *
 * Drives the real `SessionManagementSection`, `SettingsNavIcon`,
 * `settleAfterBulkDelete`, and `workspaceOrderStore` toggle through a stateful
 * React hook harness to prove:
 * - Single-session "..." menu stays clean (only single delete, no bulk item)
 * - `settings.section` + matching `settings.section.icon` register cleanly
 * - Zero idle DOM / fetch overhead before Settings tab mounts
 * - Total disk usage stats (logs + attached subagents + rewind snapshots)
 * - One-click rewind snapshot slimming (all & selected) preserving chats
 * - One-click orphan subagent sweep + live stats refresh
 * - Workspace storage ranking, click-to-filter, missing-directory badge & removal
 * - Quick filters (`超 30 天未动` and `几乎空白`), workspace dropdown, status tabs, search
 * - Sort by recency vs sort by total disk size (largest first)
 * - Open-to-preview button (calls `uiWorkspace.openSession` + Settings `close`, disabled on archived)
 * - Markdown note export: single `.md` download + batch `.zip` (PKZIP magic + UTF-8 flag)
 * - Batch archive & batch unarchive (navigating away when active session is archived)
 * - Bulk permanent delete with Shift+Click, 2-step confirm, partial failures, timeout unlock
 * - Sidebar workspace auto-order toggle (live detach + restore `committedOrder` + persist)
 */
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = await readFile(join(here, '..', 'client.js'), 'utf8')

const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

// ---------------------------------------------------------------------------
// Minimal stateful React harness
// ---------------------------------------------------------------------------

const FRAGMENT = Symbol('Fragment')
let hookSlots = []
let hookCursor = 0
let pendingEffects = []
let cleanups = []

function resetHooks() {
	for (const fn of cleanups) try { fn?.() } catch {}
	hookSlots = []
	hookCursor = 0
	pendingEffects = []
	cleanups = []
}

const React = {
	createElement(type, props, ...children) {
		const flat = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
		return { type, props: { ...(props ?? {}), children: flat } }
	},
	Fragment: FRAGMENT,
	useState(initial) {
		const idx = hookCursor++
		if (!(idx in hookSlots)) {
			hookSlots[idx] = typeof initial === 'function' ? initial() : initial
		}
		const setState = (next) => {
			hookSlots[idx] = typeof next === 'function' ? next(hookSlots[idx]) : next
		}
		return [hookSlots[idx], setState]
	},
	useRef(initial) {
		const idx = hookCursor++
		if (!(idx in hookSlots)) hookSlots[idx] = { current: initial ?? null }
		return hookSlots[idx]
	},
	useMemo(factory) {
		hookCursor++
		return factory()
	},
	useEffect(fn, deps) {
		const idx = hookCursor++
		const prev = hookSlots[idx]
		const changed = prev === undefined || deps === undefined
			|| deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
		if (changed) {
			hookSlots[idx] = { deps: deps ?? [] }
			pendingEffects.push(fn)
		}
	},
	useLayoutEffect() {},
	useSyncExternalStore(_sub, getSnapshot) {
		hookCursor++
		return getSnapshot()
	},
}

function renderAndWalk(component, props) {
	hookCursor = 0
	pendingEffects = []
	const tree = component(props)
	const els = walk(tree)
	const effects = pendingEffects.splice(0)
	for (const fn of effects) {
		const cleanup = fn()
		if (typeof cleanup === 'function') cleanups.push(cleanup)
	}
	return els
}

function walk(node, out = []) {
	if (node === null || node === undefined || typeof node === 'boolean') return out
	if (Array.isArray(node)) { for (const c of node) walk(c, out); return out }
	if (typeof node !== 'object') return out
	if (node.type === FRAGMENT) { walk(node.props?.children, out); return out }
	if (typeof node.type === 'function') { walk(node.type({ ...node.props }), out); return out }
	if (node.type !== undefined) out.push(node)
	walk(node.props?.children, out)
	return out
}

// ---------------------------------------------------------------------------
// Load client.js
// ---------------------------------------------------------------------------

const downloads = []
globalThis.__DSH_SESSION_STUDIO_ON_DOWNLOAD__ = (item) => downloads.push(item)

const storageMap = new Map()
globalThis.localStorage = {
	getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
	setItem: (k, v) => { storageMap.set(k, String(v)) },
}

let registration
globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry } } }
globalThis.document = {
	querySelector: () => null,
	createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
	head: { appendChild() {} },
}
// eslint-disable-next-line no-new-func
new Function('window', source)(globalThis.window)
const plugin = registration.factory((name) => {
	if (name === 'react') return React
	throw new Error('unexpected import: ' + name)
})

const registrations = []
let dictZh = {}

const NOW = Date.now()
const DAY = 24 * 60 * 60 * 1000

const sessById = {
	s1: { id: 's1', displayTitle: '前端优化讨论', cwd: 'C:\\w\\app', updatedAt: NOW - 1000, running: false, blank: false, retainedBy: { mainView: 1 } },
	s2: { id: 's2', displayTitle: '日志排查', cwd: 'C:\\w\\app', updatedAt: NOW - 2000, running: true, blank: false, retainedBy: {} },
	s3: { id: 's3', displayTitle: '归档旧会话', cwd: 'C:\\w\\app', updatedAt: NOW - 45 * DAY, running: false, blank: false, retainedBy: {} },
	s4: { id: 's4', displayTitle: '保留同目录会话', cwd: 'C:\\w\\app', updatedAt: NOW - 3000, running: false, blank: false, retainedBy: {} },
	s5: { id: 's5', displayTitle: '另一个项目文档', cwd: 'C:\\w\\docs', updatedAt: NOW - 4000, running: false, blank: false, retainedBy: {} },
	s6: { id: 's6', displayTitle: '只读数据库会话', cwd: 'C:\\w\\docs', updatedAt: NOW - 5000, running: false, blank: false, retainedBy: {} },
	sub1: { id: 'sub1', displayTitle: '子代理', cwd: 'C:\\w\\app', updatedAt: NOW, origin: 'subagent', running: false, retainedBy: {} },
	side1: { id: 'side1', displayTitle: '侧边对话', cwd: 'C:\\w\\app', updatedAt: NOW, origin: 'side', running: false, retainedBy: {} },
}

const removedLocally = []
let refreshCount = 0
const navCalls = { openSession: [], startSession: 0 }
let settingsCloseCount = 0
const deletedClientWorkspaces = []
const archivedIds = new Set(['s3'])
const installedOrders = []

const sessionsSvc = {
	list: {
		getSnapshot: () => ({ ids: Object.keys(sessById), byId: sessById }),
		subscribe: () => () => {},
	},
	handleSessionRemoved: (id) => {
		removedLocally.push(id)
		delete sessById[id]
	},
	refresh: async () => { refreshCount++ },
}

const wsModel = {
	committedOrder: ['w-docs', 'w-app', 'w-missing'],
	items: [
		{ workspaceId: 'w-docs', title: 'Docs 仓库', path: 'C:\\w\\docs', sessionIds: ['s5', 's6'] },
		{ workspaceId: 'w-app', title: 'App 工程', path: 'C:\\w\\app', sessionIds: ['s1', 's2', 's3', 's4'] },
		{ workspaceId: 'w-missing', title: '已删除旧项目', path: 'C:\\w\\gone', sessionIds: [] },
	],
	getSnapshot: () => ({
		items: wsModel.items.filter((w) => !deletedClientWorkspaces.includes(w.workspaceId)),
		archivedSessionIds: [...archivedIds],
	}),
	subscribe: () => () => {},
	installOrder: (ids) => {
		installedOrders.push([...ids])
		const rank = new Map(ids.map((id, i) => [id, i]))
		wsModel.items = wsModel.items.slice().sort((a, b) => (rank.get(a.workspaceId) ?? 99) - (rank.get(b.workspaceId) ?? 99))
	},
}

const workspacesSvc = {
	list: wsModel,
	archiveSession: async (id) => { archivedIds.add(id); return { ok: true } },
	unarchiveSession: async (id) => { archivedIds.delete(id); return { ok: true } },
	delete: async (wid) => { deletedClientWorkspaces.push(wid); return { ok: true } },
}

const uiWorkspaceSvc = {
	openSession: (id) => { navCalls.openSession.push(id) },
	startSession: () => { navCalls.startSession++ },
}

const t = (key, params) => {
	let text = dictZh[key] ?? key
	if (params !== undefined) text = text.replace(/\{(\w+)\}/g, (_m, k) => String(params[k] ?? ''))
	return text
}

const ctx = {
	effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
	locale: {
		register: (_ns, dicts) => { dictZh = dicts.zh; return () => {} },
		bind: () => t,
	},
	slots: {
		inject: (_owner, cb) => { const d = cb(); return typeof d === 'function' ? d : () => {} },
		register: (options, component) => { registrations.push({ options, component }); return () => {} },
	},
	get: (name) => {
		if (name === 'sessions') return sessionsSvc
		if (name === 'workspaces') return workspacesSvc
		if (name === 'uiWorkspace') return uiWorkspaceSvc
		return undefined
	},
}

plugin.apply(ctx)

const menuEntries = registrations.filter((r) => r.options.name === 'sidebar.workspaces.session.menu.item')
const settingsEntry = registrations.find((r) => r.options.name === 'settings.section' && r.options.id === 'dsh-session-studio')
const settingsIconEntry = registrations.find((r) => r.options.name === 'settings.section.icon' && r.options.id === 'dsh-session-studio')
const overlayEntry = registrations.find((r) => r.options.id === 'dsh-session-studio.confirm')

// 1. Registrations
check('session menu stays uncluttered (only single-delete row)',
	menuEntries.length === 1 && menuEntries[0].options.id === 'dsh-session-studio.delete')
check('settings.section and matching icon registered cleanly',
	settingsEntry?.options?.order === 35 && settingsEntry.options.label() === '会话管理'
	&& settingsIconEntry?.component()?.type === 'svg')

// 2. Host mock state
let hostSessions = [
	{ sessionId: 's1', sizeBytes: 1024 * 512, snapshotBytes: 1024 * 1024 * 4, storageKind: 'jsonl', deletable: true, orphan: false },
	{ sessionId: 'sub-a', origin: 'subagent', parentSession: 's1', sizeBytes: 1024 * 512, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: false },
	{ sessionId: 'sub-b', origin: 'subagent', parentSession: 'sub-a', sizeBytes: 1024 * 1024, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: false },
	{ sessionId: 's2', sizeBytes: 2048, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: false },
	{ sessionId: 's3', sizeBytes: 1024 * 1024 * 3, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: false },
	{ sessionId: 's4', sizeBytes: 1024, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: false }, // < 5 KB -> tiny!
	{ sessionId: 's5', sizeBytes: 1024 * 100, snapshotBytes: 0, storageKind: 'sqlite', deletable: true, orphan: false }, // 0.3.x SQLite deletable!
	{ sessionId: 's6', sizeBytes: 0, snapshotBytes: 0, storageKind: 'sqlite', deletable: false, orphan: false }, // degraded SQLite non-deletable!
	{ sessionId: 'orphan-1', origin: 'subagent', parentSession: 'gone', sizeBytes: 1024 * 1536, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: true },
	{ sessionId: 'orphan-2', origin: 'subagent', parentSession: 'gone', sizeBytes: 1024 * 512, snapshotBytes: 0, storageKind: 'jsonl', deletable: true, orphan: true },
]
let hostSnapshots = { totalBytes: 1024 * 1024 * 4, sessionCount: 1, orphanCount: 0, orphanBytes: 0 }
let hostAutoOrder = true
let fetchCalls = []

globalThis.fetch = async (url, init) => {
	const reqBody = JSON.parse(init.body)
	fetchCalls.push({ url, reqBody })
	if (String(url).includes('export-zip')) {
		const fakeZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0x00, 0x08, 8, 0])
		const hdrs = new Map([
			['content-type', 'application/zip'],
			['content-disposition', 'attachment; filename="deepseek-sessions-20261229-1200.zip"'],
			['x-dsh-export-failed', ''],
			['x-dsh-export-failed-count', '0'],
		])
		return {
			ok: true,
			status: 200,
			headers: { get: (name) => hdrs.get(String(name).toLowerCase()) ?? null },
			arrayBuffer: async () => fakeZip.buffer.slice(fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength),
		}
	}
	if (reqBody.action === 'list') {
		return {
			status: 200,
			json: async () => ({
				ok: true,
				sessions: hostSessions.slice(),
				settings: { workspaceAutoOrder: hostAutoOrder },
				rewindSnapshots: { ...hostSnapshots },
				workspaces: [
					{ workspaceId: 'w-app', title: 'App 工程', path: 'C:\\w\\app', pathExists: true, sessionCount: 4 },
					{ workspaceId: 'w-docs', title: 'Docs 仓库', path: 'C:\\w\\docs', pathExists: true, sessionCount: 2 },
					{ workspaceId: 'w-missing', title: '已删除旧项目', path: 'C:\\w\\gone', pathExists: false, sessionCount: 0 },
				].filter((w) => !deletedClientWorkspaces.includes(w.workspaceId)),
			}),
		}
	}
	if (reqBody.action === 'settings') {
		if (typeof reqBody.workspaceAutoOrder === 'boolean') hostAutoOrder = reqBody.workspaceAutoOrder
		return { status: 200, json: async () => ({ ok: true, settings: { workspaceAutoOrder: hostAutoOrder } }) }
	}
	if (reqBody.action === 'cleanSnapshots') {
		const freed = hostSnapshots.totalBytes
		const cnt = hostSnapshots.sessionCount
		hostSnapshots = { totalBytes: 0, sessionCount: 0, orphanCount: 0, orphanBytes: 0 }
		hostSessions = hostSessions.map((s) => ({ ...s, snapshotBytes: 0 }))
		return { status: 200, json: async () => ({ ok: true, cleaned: cnt, skipped: 0, freedBytes: freed }) }
	}
	if (reqBody.action === 'sweepOrphans') {
		const orphans = hostSessions.filter((s) => s.orphan)
		const freedBytes = orphans.reduce((sum, s) => sum + (s.sizeBytes ?? 0), 0)
		hostSessions = hostSessions.filter((s) => !s.orphan)
		return {
			status: 200,
			json: async () => ({ ok: true, swept: orphans.length, skipped: 0, freedBytes, outcomes: orphans.map((o) => ({ sessionId: o.sessionId, removedDirs: 1 })) }),
		}
	}
	if (reqBody.action === 'exportSessions') {
		return {
			status: 200,
			json: async () => ({
				ok: true,
				files: reqBody.sessionIds.map((id) => ({
					sessionId: id,
					title: reqBody.titles?.[id] ?? id,
					filename: `${reqBody.titles?.[id] ?? id}-${id}.md`,
					markdown: `# ${reqBody.titles?.[id] ?? id}\n\nmode=${reqBody.mode}\n`,
					messageCount: 2,
				})),
				total: reqBody.sessionIds.length,
				failed: 0,
				errors: [],
			}),
		}
	}
	if (reqBody.action === 'deleteMany') {
		const results = reqBody.sessionIds.map((id) => (
			id === 's5'
				? { sessionId: id, ok: false, code: 'session-running', message: '这个会话仍在运行，无法删除。请先停止它。' }
				: { sessionId: id, ok: true, removedDirs: 1, alreadyGone: false }
		))
		const okIds = new Set(results.filter((r) => r.ok).map((r) => r.sessionId))
		hostSessions = hostSessions.filter((s) => !okIds.has(s.sessionId) && !okIds.has(s.parentSession))
		const failed = results.filter((r) => !r.ok).length
		return { status: 200, json: async () => ({ ok: true, results, total: results.length, failed, succeeded: results.length - failed }) }
	}
	throw new Error('unexpected action: ' + reqBody.action)
}

// Idle verification
const idleOverlay = renderAndWalk(overlayEntry.component, { ...overlayEntry.options.inject(), t })
check('zero dialogs and zero Host fetches before Settings tab mounts',
	!idleOverlay.some((el) => el.props?.role === 'dialog') && fetchCalls.length === 0)

// 3. Mount Settings -> Session Management
resetHooks()
const sectionInjected = settingsEntry.options.inject()
const renderSection = () => renderAndWalk(settingsEntry.component, {
	...sectionInjected,
	close: () => { settingsCloseCount++ },
	t,
})

let els = renderSection()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()

// Total = 7.1 MB logs + 4.0 MB snapshots = 11.1 MB!
const statValues = els.filter((el) => el.props?.className === 'dshsessionstudio-stat-value').map((e) => e.props.children)
check('storage overview sums logs + subagents + orphans + rewind snapshots (11.1 MB)',
	statValues[0] === '11.1 MB', JSON.stringify(statValues))
check('deletable 0.3.x SQLite session (s5) is selectable while non-deletable SQLite (s6) & running (s2) stay disabled',
	els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '另一个项目文档')?.props?.disabled === false
	&& els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '只读数据库会话')?.props?.disabled === true
	&& els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '日志排查')?.props?.disabled === true)

// 4. Rewind snapshot slimming (keeps chat logs!)
const slimTrigger = els.find((el) => el.type === 'button' && el.props?.children === '一键瘦身（4.0 MB）')
check('rewind snapshot slimming card shows exact 4.0 MB button', slimTrigger?.props?.disabled === false)
slimTrigger.props.onClick()
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '确认清理快照').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('cleaning rewind snapshots frees 4.0 MB while keeping all 6 sessions untouched (11.1 MB -> 7.1 MB)',
	fetchCalls.some((c) => c.reqBody.action === 'cleanSnapshots')
	&& els.filter((el) => el.props?.className === 'dshsessionstudio-stat-value')[0]?.props?.children === '7.1 MB'
	&& els.filter((el) => el.props?.role === 'listitem').length >= 6)

// 5. Missing-folder workspace ranking & removal + click-to-filter
check('workspace ranking surfaces missing-folder workspace with 目录已不存在 badge',
	els.some((el) => el.props?.children === '目录已不存在'))
els.find((el) => el.type === 'button' && el.props?.children === '移除失效工作区').props.onClick()
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '确认移除').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('confirming missing workspace removal calls workspaces.delete and updates list',
	deletedClientWorkspaces.includes('w-missing')
	&& els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已移除失效工作区')))

// 6. Quick filters (超过 30 天未动 / 几乎空白)
const staleBtn = els.find((el) => el.type === 'button' && String(el.props?.children).startsWith('超 30 天未动'))
staleBtn.props.onClick()
els = renderSection()
check('quick filter 超 30 天未动 narrows to the 45-day-old session (s3)',
	els.some((el) => el.props?.['aria-label'] === '归档旧会话')
	&& els.filter((el) => el.props?.className === 'dshsessionstudio-bulk-row-title').length === 1)
staleBtn.props.onClick()
els = renderSection()

const tinyBtn = els.find((el) => el.type === 'button' && String(el.props?.children).startsWith('几乎空白'))
tinyBtn.props.onClick()
els = renderSection()
check('quick filter 几乎空白 narrows to <5KB sessions (s2, s4, s6)',
	els.filter((el) => el.props?.className === 'dshsessionstudio-bulk-row-title').length === 3)
tinyBtn.props.onClick()
els = renderSection()

// 7. Sort by Size
els.find((el) => el.type === 'button' && el.props?.children === '按大小').props.onClick()
els = renderSection()
const bySize = els.filter((el) => el.props?.className === 'dshsessionstudio-bulk-row-title').map((e) => e.props.children)
check('sort by size ranks 3.0 MB s3 -> 2.0 MB s1 -> 100 KB s5',
	bySize[0] === '归档旧会话' && bySize[1] === '前端优化讨论' && bySize[2] === '另一个项目文档', JSON.stringify(bySize))
els.find((el) => el.type === 'button' && el.props?.children === '按时间').props.onClick()
els = renderSection()

// 8. Open-to-preview button (works on active rows + closes Settings; disabled on archived rows)
const rowTitlesNow = els.filter((el) => el.props?.className === 'dshsessionstudio-bulk-row-title').map((e) => e.props.children)
const previewBtns = els.filter((el) => el.type === 'button' && el.props?.children === '查看')
const s1Idx = rowTitlesNow.indexOf('前端优化讨论')
const s3Idx = rowTitlesNow.indexOf('归档旧会话')
check('preview button disabled on archived row (s3) and enabled on active row (s1)',
	s1Idx >= 0 && s3Idx >= 0 && previewBtns[s1Idx]?.props?.disabled === false && previewBtns[s3Idx]?.props?.disabled === true,
	JSON.stringify({ s1Idx, s3Idx, s1Dis: previewBtns[s1Idx]?.props?.disabled, s3Dis: previewBtns[s3Idx]?.props?.disabled }))
previewBtns[s1Idx].props.onClick({ stopPropagation() {} })
check('clicking 查看 calls uiWorkspace.openSession and closes Settings modal',
	navCalls.openSession[0] === 's1' && settingsCloseCount === 1)
navCalls.openSession.length = 0

// 9. One-click orphan subagent sweep
els.find((el) => el.type === 'button' && el.props?.children === '一键清理（2）').props.onClick()
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '确认清理（2）').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('orphan sweep clears 2 orphans and refreshes total storage (7.1 MB -> 5.1 MB)',
	els.filter((el) => el.props?.className === 'dshsessionstudio-stat-value')[0]?.props?.children === '5.1 MB')

// 10. Markdown Note Export: Single `.md` + Batch `.zip` (PKZIP magic + UTF-8 flag!)
els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '保留同目录会话').props.onChange({ nativeEvent: { shiftKey: false } })
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '导出笔记（1）').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('single-session export downloads .md directly in clean qa mode',
	downloads.length === 1 && downloads[0].filename.endsWith('.md') && String(downloads[0].data).includes('mode=qa'),
	JSON.stringify(downloads[0]))

// Select a second session & uncheck clean Q&A -> full mode batch `.zip`!
els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '前端优化讨论').props.onChange({ nativeEvent: { shiftKey: false } })
els = renderSection()
const qaToggle = els.find((el) => el.type === 'input' && el.props?.type === 'checkbox' && el.props?.['aria-label'] === undefined)
qaToggle.props.onChange({ target: { checked: false } })
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '导出笔记（2）').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
const zipDl = downloads[1]
const zipBytes = zipDl?.data
const zipFlag = zipBytes instanceof Uint8Array ? (zipBytes[6] | (zipBytes[7] << 8)) : 0
check('multi-session export builds a valid PKZIP archive with UTF-8 flag (0x0800) and full mode',
	zipDl?.filename?.endsWith('.zip') && zipBytes instanceof Uint8Array
	&& zipBytes[0] === 0x50 && zipBytes[1] === 0x4b && zipBytes[2] === 0x03 && zipBytes[3] === 0x04
	&& (zipFlag & 0x0800) === 0x0800
	&& fetchCalls.at(-1)?.reqBody?.mode === 'full',
	JSON.stringify({ filename: zipDl?.filename, magic: zipBytes?.slice(0, 4), flag: zipFlag }))

// 11. Batch Archive & Unarchive
els.find((el) => el.type === 'button' && el.props?.children === '批量归档（2）').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('batch archive archives both active rows and navigates away from archived mainView s1 (never startSession)',
	archivedIds.has('s1') && archivedIds.has('s4') && navCalls.startSession === 0 && navCalls.openSession.length === 1,
	JSON.stringify({ archived: [...archivedIds], navCalls }))

els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '前端优化讨论').props.onChange({ nativeEvent: { shiftKey: false } })
els = renderSection()
els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '保留同目录会话').props.onChange({ nativeEvent: { shiftKey: false } })
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '取消归档（2）').props.onClick()
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('batch unarchive restores both sessions to active status',
	!archivedIds.has('s1') && !archivedIds.has('s4'))

// 12. Sidebar workspace auto-order preference switch
const orderSwitch = els.find((el) => el.props?.role === 'switch')
check('workspace auto-order switch defaults to ON (aria-checked=true)', orderSwitch?.props?.['aria-checked'] === 'true')
installedOrders.length = 0
orderSwitch.props.onClick()
await new Promise((r) => setTimeout(r, 10))
els = renderSection()
check('toggling auto-order OFF restores DSH committedOrder immediately and persists workspaceAutoOrder=false',
	els.find((el) => el.props?.role === 'switch')?.props?.['aria-checked'] === 'false'
	&& JSON.stringify(installedOrders.at(-1)) === '["w-docs","w-app","w-missing"]'
	&& hostAutoOrder === false && storageMap.get('dsh-session-studio.workspaceAutoOrder') === 'false',
	JSON.stringify({ lastOrder: installedOrders.at(-1), hostAutoOrder }))
els.find((el) => el.props?.role === 'switch').props.onClick()
await new Promise((r) => setTimeout(r, 10))
els = renderSection()
check('toggling auto-order back ON re-enables recent-activity ordering and persists true',
	els.find((el) => el.props?.role === 'switch')?.props?.['aria-checked'] === 'true'
	&& hostAutoOrder === true && installedOrders.at(-1)?.[0] === 'w-app')

// 13. Bulk permanent delete (partial failure + settleAfterBulkDelete)
navCalls.openSession.length = 0
for (const label of ['前端优化讨论', '归档旧会话', '另一个项目文档']) {
	els.find((el) => el.type === 'input' && el.props?.['aria-label'] === label).props.onChange({ nativeEvent: { shiftKey: false } })
	els = renderSection()
}
els.find((el) => el.type === 'button' && el.props?.children === '永久删除所选（3）').props.onClick()
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '确认永久删除（3）').props.onClick()
await new Promise((r) => setTimeout(r, 20))
els = renderSection()
check('bulk permanent delete settles sidebar, reports partial failure, and navigates without startSession',
	removedLocally.includes('s1') && removedLocally.includes('s3') && !removedLocally.includes('s5')
	&& navCalls.startSession === 0 && navCalls.openSession[0] === 's2' && refreshCount >= 1
	&& els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已永久删除 2 个会话，跳过 1 个')))

// 14. Timeout unlocks controls cleanly
const prevTimeout = globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__
globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__ = 25
globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
	init?.signal?.addEventListener('abort', () => {
		const err = new Error('aborted')
		err.name = 'AbortError'
		reject(err)
	})
})
els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '保留同目录会话').props.onChange({ nativeEvent: { shiftKey: false } })
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '永久删除所选（2）').props.onClick()
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '确认永久删除（2）').props.onClick()
await new Promise((r) => setTimeout(r, 60))
els = renderSection()
check('timed-out bulk delete surfaces clear Chinese timeout alert and unlocks buttons',
	els.some((el) => el.props?.className === 'dshsessionstudio-error' && String(el.props.children).includes('超时'))
	&& els.some((el) => el.type === 'button' && el.props?.children === '永久删除所选（2）' && el.props?.disabled === false))
if (prevTimeout === undefined) delete globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__
else globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__ = prevTimeout

resetHooks()
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
	console.log('FAILURES:\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'))
	process.exitCode = 1
}
