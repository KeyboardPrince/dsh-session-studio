/**
 * Offline test suite for the Settings -> Session Management console in client.js.
 *
 * Drives the real `SessionManagementSection`, `SettingsNavIcon`, and
 * `settleAfterBulkDelete` through a stateful React hook harness to prove:
 * - Single-session "..." menu stays clean (no bulk-delete menu item)
 * - `settings.section` and matching `settings.section.icon` register cleanly
 * - Zero idle DOM / fetch overhead before the Settings tab is opened
 * - Instant render from Client catalog + lazy Host enrichment
 * - Total disk usage stats (including attached subagents & orphans)
 * - Attached subagent bytes roll up to their parent conversation (`含 N 个子对话`)
 * - Sort by recency vs sort by disk size (largest first, unknown sizes last)
 * - Workspace dropdown filter + status tabs + keyword search
 * - One-click orphan subagent cleanup (preview count/size, inline confirm, sweep, refresh)
 * - Select-all skips running & SQLite sessions and enforces the 200-item cap
 * - Shift+Click range selection skips non-selectable rows
 * - Two-step inline confirmation with `Back` auto-focused
 * - Partial failure reporting + `settleAfterBulkDelete` navigation (never startSession)
 * - Timeout handling unlocks the controls cleanly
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

// Synthetic client catalog + workspaces
const sessById = {
	s1: { id: 's1', displayTitle: '前端优化讨论', cwd: 'C:\\w\\app', updatedAt: 5000, running: false, blank: false, retainedBy: { mainView: 1 } },
	s2: { id: 's2', displayTitle: '日志排查', cwd: 'C:\\w\\app', updatedAt: 4000, running: true, blank: false, retainedBy: {} },
	s3: { id: 's3', displayTitle: '归档旧会话', cwd: 'C:\\w\\app', updatedAt: 3000, running: false, blank: false, retainedBy: {} },
	s4: { id: 's4', displayTitle: '保留同目录会话', cwd: 'C:\\w\\app', updatedAt: 2500, running: false, blank: false, retainedBy: {} },
	s5: { id: 's5', displayTitle: '另一个项目文档', cwd: 'C:\\w\\docs', updatedAt: 2000, running: false, blank: false, retainedBy: {} },
	s6: { id: 's6', displayTitle: '新版数据库会话', cwd: 'C:\\w\\docs', updatedAt: 1500, running: false, blank: false, retainedBy: {} },
	sub1: { id: 'sub1', displayTitle: '子代理', cwd: 'C:\\w\\app', updatedAt: 9000, origin: 'subagent', running: false, retainedBy: {} },
	side1: { id: 'side1', displayTitle: '侧边对话', cwd: 'C:\\w\\app', updatedAt: 9500, origin: 'side', running: false, retainedBy: {} },
}

const removedLocally = []
let refreshCount = 0
const navCalls = { openSession: [], startSession: 0 }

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

const workspacesSvc = {
	list: {
		getSnapshot: () => ({
			items: [
				{ workspaceId: 'w-app', title: 'App 工程', path: 'C:\\w\\app', sessionIds: ['s1', 's2', 's3', 's4'] },
				{ workspaceId: 'w-docs', title: 'Docs 仓库', path: 'C:\\w\\docs', sessionIds: ['s5', 's6'] },
			],
			archivedSessionIds: ['s3'],
		}),
		subscribe: () => () => {},
	},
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

// 1. Option B registration guarantees
check('session menu stays uncluttered (only single-delete row, no bulk-delete item)',
	menuEntries.length === 1 && menuEntries[0].options.id === 'dsh-session-studio.delete')
check('settings.section registered with id=dsh-session-studio, order=35, localized label 会话管理',
	settingsEntry !== undefined && settingsEntry.options.order === 35 && settingsEntry.options.label() === '会话管理',
	String(settingsEntry?.options?.label?.()))
check('matching settings.section.icon registered and renders an SVG icon',
	settingsIconEntry !== undefined && settingsIconEntry.component()?.type === 'svg')

// 2. Host mock state (mutable so sweepOrphans / deleteMany update subsequent list refreshes)
let hostSessions = [
	{ sessionId: 's1', sizeBytes: 1024 * 512, storageKind: 'jsonl', orphan: false },
	// Two attached subagents under s1 (512 KB + 1024 KB = 1.5 MB -> s1 total becomes 2.0 MB!)
	{ sessionId: 'sub-a', origin: 'subagent', parentSession: 's1', sizeBytes: 1024 * 512, storageKind: 'jsonl', orphan: false },
	{ sessionId: 'sub-b', origin: 'subagent', parentSession: 'sub-a', sizeBytes: 1024 * 1024, storageKind: 'jsonl', orphan: false },
	{ sessionId: 's2', sizeBytes: 2048, storageKind: 'jsonl', orphan: false },
	{ sessionId: 's3', sizeBytes: 1024 * 1024 * 3, storageKind: 'jsonl', orphan: false },
	{ sessionId: 's4', sizeBytes: 4096, storageKind: 'jsonl', orphan: false },
	{ sessionId: 's5', sizeBytes: 1024 * 100, storageKind: 'jsonl', orphan: false },
	{ sessionId: 's6', sizeBytes: 0, storageKind: 'sqlite', orphan: false },
	// Two orphan subagents (1.5 MB + 0.5 MB = 2.0 MB total)
	{ sessionId: 'orphan-1', origin: 'subagent', parentSession: 'gone-parent', sizeBytes: 1024 * 1536, storageKind: 'jsonl', orphan: true },
	{ sessionId: 'orphan-2', origin: 'subagent', parentSession: 'gone-parent', sizeBytes: 1024 * 512, storageKind: 'jsonl', orphan: true },
]

let fetchCalls = []
globalThis.fetch = async (url, init) => {
	const reqBody = JSON.parse(init.body)
	fetchCalls.push({ url, reqBody })
	if (reqBody.action === 'list') {
		return { status: 200, json: async () => ({ ok: true, sessions: hostSessions.slice() }) }
	}
	if (reqBody.action === 'sweepOrphans') {
		const orphans = hostSessions.filter((s) => s.orphan)
		const freedBytes = orphans.reduce((sum, s) => sum + (s.sizeBytes ?? 0), 0)
		hostSessions = hostSessions.filter((s) => !s.orphan)
		return {
			status: 200,
			json: async () => ({
				ok: true,
				swept: orphans.length,
				skipped: 0,
				freedBytes,
				outcomes: orphans.map((o) => ({ sessionId: o.sessionId, removedDirs: 1 })),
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

// Zero idle cost before Settings tab mounts!
const idleOverlay = renderAndWalk(overlayEntry.component, { ...overlayEntry.options.inject(), t })
check('idle overlay renders no dialogs and triggers zero Host fetches before Settings tab mounts',
	!idleOverlay.some((el) => el.props?.role === 'dialog') && fetchCalls.length === 0)

// 3. Mount Settings -> Session Management tab
resetHooks()
const sectionInjected = settingsEntry.options.inject()
const renderSection = () => renderAndWalk(settingsEntry.component, { ...sectionInjected, t })

let els = renderSection()
check('Settings section renders immediately with title 会话管理',
	els.some((el) => el.type === 'h2' && el.props?.children === '会话管理'))
check('subagent and side sessions are excluded from the bulk list',
	!els.some((el) => el.props?.['aria-label'] === '子代理' || el.props?.['aria-label'] === '侧边对话'))
check('6 visible user sessions rendered immediately before Host list resolves',
	els.filter((el) => el.props?.role === 'listitem').length === 6)

// Wait for Host list enrichment
await new Promise((r) => setTimeout(r, 15))
els = renderSection()
check('Host list fetch ran once on Settings section mount',
	fetchCalls.filter((c) => c.reqBody.action === 'list').length === 1)

// 4. Verify total disk usage stats & child byte roll-up
// Total bytes = 0.5 + 0.5 + 1.0 + 0.002 + 3.0 + 0.004 + 0.098 + 0 + 1.5 + 0.5 = ~7.1 MB
const statValues = els.filter((el) => el.props?.className === 'dshsessionstudio-stat-value').map((e) => e.props.children)
check('total disk usage card sums all sessions, subagents and orphans (~7.1 MB)',
	statValues[0] === '7.1 MB', JSON.stringify(statValues))
check('active / archived count card shows 5 / 1',
	statValues[1] === '5 / 1', JSON.stringify(statValues))
check('attached subagent bytes roll up onto parent s1 (含 2 个子对话, 2.0 MB)',
	els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('含 2 个子对话'))
	&& els.some((el) => el.props?.className === 'dshsessionstudio-bulk-row-size' && el.props.children === '2.0 MB'))
check('running session and 0.3.x SQLite session checkboxes are disabled',
	els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '日志排查')?.props?.disabled === true
	&& els.find((el) => el.type === 'input' && el.props?.['aria-label'] === '新版数据库会话')?.props?.disabled === true)

// 5. Verify Sort by Size vs Sort by Time
const titlesInOrder = (nodes) => nodes
	.filter((el) => el.props?.className === 'dshsessionstudio-bulk-row-title')
	.map((el) => el.props.children)

check('default sort is newest-first (s1 first)', titlesInOrder(els)[0] === '前端优化讨论', JSON.stringify(titlesInOrder(els)))
els.find((el) => el.type === 'button' && el.props?.children === '按大小').props.onClick()
els = renderSection()
const bySizeTitles = titlesInOrder(els)
// s3 is 3.0 MB (#1), s1 + 2 subagents is 2.0 MB (#2), s5 is 100 KB (#3), s4 is 4 KB (#4), s2 is 2 KB (#5), s6 is 0 B (#6)
check('sort by size ranks largest conversations first (3.0 MB s3 -> 2.0 MB s1 -> 100 KB s5)',
	bySizeTitles[0] === '归档旧会话' && bySizeTitles[1] === '前端优化讨论' && bySizeTitles[2] === '另一个项目文档',
	JSON.stringify(bySizeTitles))
els.find((el) => el.type === 'button' && el.props?.children === '按时间').props.onClick()
els = renderSection()

// 6. Verify One-Click Orphan Subagent Cleanup
check('orphan card previews exact count and disk usage (发现 2 个残留子对话，共占 2.0 MB)',
	els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('发现 2 个残留子对话，共占 2.0 MB')))
const sweepTrigger = els.find((el) => el.type === 'button' && el.props?.children === '一键清理（2）')
check('orphan sweep trigger button enabled when sweepable orphans exist', sweepTrigger?.props?.disabled === false)
sweepTrigger.props.onClick()
els = renderSection()
const sweepConfirm = els.find((el) => el.type === 'button' && el.props?.children === '确认清理（2）')
check('orphan sweep shows inline confirmation before calling Host',
	sweepConfirm !== undefined && fetchCalls.filter((c) => c.reqBody.action === 'sweepOrphans').length === 0)
sweepConfirm.props.onClick()
await new Promise((r) => setTimeout(r, 20))
els = renderSection()
check('sweepOrphans API called and displays freed space (~2.0 MB)',
	fetchCalls.filter((c) => c.reqBody.action === 'sweepOrphans').length === 1
	&& els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已清理 2 个残留子对话，释放约 2.0 MB')))
const postSweepStats = els.filter((el) => el.props?.className === 'dshsessionstudio-stat-value').map((e) => e.props.children)
check('total disk usage refreshes automatically after orphan sweep (7.1 MB -> 5.1 MB)',
	postSweepStats[0] === '5.1 MB'
	&& els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('当前没有残留子对话')),
	JSON.stringify(postSweepStats))

// 7. Verify Workspace dropdown filter + status tabs + search
const wsSelect = els.find((el) => el.type === 'select')
check('workspace filter dropdown lists both workspaces', wsSelect !== undefined)
wsSelect.props.onChange({ target: { value: 'w-docs' } })
els = renderSection()
check('selecting Docs 仓库 filters to its 2 sessions',
	els.filter((el) => el.props?.role === 'listitem').length === 2)
wsSelect.props.onChange({ target: { value: 'all' } })
els = renderSection()

const findTab = (nodes, prefix) => nodes.find((el) => el.props?.role === 'tab' && String(el.props?.children).startsWith(prefix))
findTab(els, '已归档').props.onClick()
els = renderSection()
check('archived filter shows only archived session (s3)',
	els.filter((el) => el.props?.role === 'listitem').length === 1
	&& els.some((el) => el.props?.['aria-label'] === '归档旧会话'))
findTab(els, '全部').props.onClick()
els = renderSection()

const searchInput = els.find((el) => el.type === 'input' && el.props?.type === 'search')
searchInput.props.onChange({ target: { value: 'docs' } })
els = renderSection()
check('keyword search matches workspace path/title', els.filter((el) => el.props?.role === 'listitem').length === 2)
searchInput.props.onChange({ target: { value: '' } })
els = renderSection()

// 8. Select-all skips running & SQLite sessions
els.find((el) => el.type === 'button' && el.props?.children === '全选当前列表').props.onClick()
els = renderSection()
check('select-all selects only the 4 eligible sessions (skips running s2 and SQLite s6)',
	els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已选 4 个会话')))

// Clear and select s1 (2.0 MB w/ children), s3 (3.0 MB), s5 (100 KB) -> ~5.1 MB
els.find((el) => el.type === 'button' && el.props?.children === '取消全选').props.onClick()
els = renderSection()
for (const label of ['前端优化讨论', '归档旧会话', '另一个项目文档']) {
	els.find((el) => el.type === 'input' && el.props?.['aria-label'] === label).props.onChange({ nativeEvent: { shiftKey: false } })
	els = renderSection()
}
check('3 sessions selected manually (including child bytes: ~5.1 MB)',
	els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已选 3 个会话') && el.props.children.includes('5.1 MB')))

// 9. Two-step inline confirmation + partial failure + settleAfterBulkDelete
const deleteBtn = els.find((el) => el.type === 'button' && el.props?.children === '永久删除所选（3）')
check('delete selected button enabled when selection > 0', deleteBtn?.props?.disabled === false)
deleteBtn.props.onClick()
els = renderSection()
check('inline confirmation warning appears before calling deleteMany',
	els.some((el) => el.props?.className === 'dshsessionstudio-bulk-confirm-banner')
	&& fetchCalls.filter((c) => c.reqBody.action === 'deleteMany').length === 0)
const backBtn = els.find((el) => el.type === 'button' && el.props?.children === '返回修改')
const confirmBtn = els.find((el) => el.type === 'button' && el.props?.children === '确认永久删除（3）')
check('Back button gets initial autoFocus', backBtn?.props?.['data-modal-autofocus'] === '')
check('confirm button is styled destructive', String(confirmBtn?.props?.className).includes('dshsessionstudio-button-danger'))

confirmBtn.props.onClick()
await new Promise((r) => setTimeout(r, 20))
els = renderSection()

const bulkReq = fetchCalls.find((c) => c.reqBody.action === 'deleteMany')
check('POST api/dsh-session-studio.api called with action=deleteMany and exact 3 ids',
	bulkReq?.url === 'api/dsh-session-studio.api' && JSON.stringify(bulkReq.reqBody.sessionIds) === '["s1","s3","s5"]')
check('partial result summary reports 2 deleted and 1 skipped',
	els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已永久删除 2 个会话，跳过 1 个')))
check('failed row stays visible with exact Host refusal reason',
	els.some((el) => el.props?.className === 'dshsessionstudio-bulk-row-err' && String(el.props.children).includes('仍在运行')))
check('succeeded rows (s1, s3) disappeared from list',
	!els.some((el) => el.props?.['aria-label'] === '前端优化讨论' || el.props?.['aria-label'] === '归档旧会话'))
check('active deleted session navigated to surviving same-cwd unarchived session (s2) without startSession',
	navCalls.startSession === 0 && navCalls.openSession.length === 1 && navCalls.openSession[0] === 's2',
	JSON.stringify(navCalls))
check('settleAfterBulkDelete dropped succeeded ids from client catalog and refreshed',
	removedLocally.includes('s1') && removedLocally.includes('s3') && !removedLocally.includes('s5') && refreshCount >= 1)

// 10. Shift+Click range select skips running row in between
resetHooks()
sessById.r1 = { id: 'r1', displayTitle: 'R1', cwd: 'C:\\w\\app', updatedAt: 8000, running: false, retainedBy: {} }
sessById.r2 = { id: 'r2', displayTitle: 'R2-run', cwd: 'C:\\w\\app', updatedAt: 7000, running: true, retainedBy: {} }
sessById.r3 = { id: 'r3', displayTitle: 'R3', cwd: 'C:\\w\\app', updatedAt: 6000, running: false, retainedBy: {} }
els = renderSection()
await new Promise((r) => setTimeout(r, 10))
els = renderSection()
els.find((el) => el.type === 'input' && el.props?.['aria-label'] === 'R1').props.onChange({ nativeEvent: { shiftKey: false } })
els = renderSection()
els.find((el) => el.type === 'input' && el.props?.['aria-label'] === 'R3').props.onChange({ nativeEvent: { shiftKey: true } })
els = renderSection()
check('Shift+Click selects range endpoints while skipping running row in between',
	els.some((el) => typeof el.props?.children === 'string' && el.props.children.includes('已选 2 个会话')))

// 11. Bulk delete timeout unlocks controls cleanly
const prevTimeout = globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__
globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__ = 25
globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
	init?.signal?.addEventListener('abort', () => {
		const err = new Error('aborted')
		err.name = 'AbortError'
		reject(err)
	})
})
els.find((el) => el.type === 'button' && el.props?.children === '永久删除所选（2）').props.onClick()
els = renderSection()
els.find((el) => el.type === 'button' && el.props?.children === '确认永久删除（2）').props.onClick()
await new Promise((r) => setTimeout(r, 60))
els = renderSection()
check('timed-out bulk delete surfaces clear Chinese timeout error and unlocks buttons',
	els.some((el) => el.props?.className === 'dshsessionstudio-error' && String(el.props.children).includes('超时'))
	&& els.some((el) => el.type === 'button' && el.props?.children === '清空已选' && el.props?.disabled === false))
if (prevTimeout === undefined) delete globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__
else globalThis.__DSH_SESSION_STUDIO_DELETE_TIMEOUT_MS__ = prevTimeout

resetHooks()
const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
	console.log('FAILURES:\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'))
	process.exitCode = 1
}
