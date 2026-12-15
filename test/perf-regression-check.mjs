/**
 * Performance & architecture regression suite for dsh-session-studio.
 *
 * Verifies every invariant introduced by the first-principles performance
 * redesign without touching real user data:
 *
 * 1. Deterministic FIFO projection-cache barrier:
 *    - Eliminates the blind 300 ms sleep when `sessionProjectionCache.table` is exposed.
 *    - Defeats a 420 ms slow dispose-flush (exceeding the legacy 300 ms reap window!)
 *      with zero orphan cache file AND zero in-memory table leak.
 * 2. Zero cold full-log decompression:
 *    - Deleting a cold session with subagent children NEVER calls
 *      `subagents.listDescendants` (which would replay the full multi-MB log).
 * 3. Self-healing in-memory corpus index:
 *    - Repeated deletes/sweeps/batches reuse the warm index (0 extra `list()` scans).
 *    - Out-of-band external directory creation or removal is detected via fast
 *      directory-name diff and only `stat()`s the new session.
 * 4. DSH 0.3.x SQLite storage guard:
 *    - Refuses SQLite-stored sessions with 409 `sqlite-session` before evicting
 *      or deleting anything; inside `deleteMany`, records the refusal without
 *      aborting sibling JSONL deletions.
 * 5. Client ordering zero-reflow fast path + A1 pointer hover + instant modal close:
 *    - 500 streaming updates with 2 real order changes trigger <= 4 `querySelectorAll`
 *      and <= 8 `getClientRects`, 0 redundant `installOrder`, and exact order match.
 *    - Ignores DSH 0.3.x `origin === 'side'` rows alongside `origin === 'subagent'`.
 *    - A1 sidebar container fast-reject skips chat-pane `closest()` climbs and never
 *      double-calls `closest()`.
 *    - Confirm modal dismisses immediately on normal eviction without waiting for
 *      the background `sessions.refresh()` pull.
 * 6. Real throughput gate on a 150-session fixture.
 */
import { mkdir, writeFile, readFile, readdir, rm, stat, open, rename } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { zstdCompressSync, createZstdDecompress } from 'node:zlib'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

async function writeAtomic(path, data) {
	const tmp = join(dirname(path), `.${randomUUID()}.tmp`)
	const handle = await open(tmp, 'wx', 0o600)
	try {
		await handle.writeFile(data, 'utf8')
		await handle.sync()
	} finally {
		await handle.close()
	}
	await rename(tmp, path)
}

async function readFirstZstdLine(filePath) {
	const fh = await open(filePath, 'r')
	try {
		const chunk = Buffer.allocUnsafe(8192)
		const { bytesRead } = await fh.read(chunk, 0, 8192, 0)
		return await new Promise((resolve, reject) => {
			const ds = createZstdDecompress()
			const out = []
			let done = false
			ds.on('data', (d) => {
				if (done) return
				const nl = d.indexOf(10)
				if (nl !== -1) {
					out.push(d.subarray(0, nl))
					done = true
					ds.destroy()
					resolve(Buffer.concat(out).toString('utf8'))
				} else {
					out.push(d)
				}
			})
			ds.on('error', (err) => { if (!done) reject(err) })
			ds.on('end', () => { if (!done) resolve(Buffer.concat(out).toString('utf8')) })
			ds.write(chunk.subarray(0, bytesRead))
			ds.end()
		})
	} finally {
		await fh.close()
	}
}

// ---------------------------------------------------------------------------
// PART 1: Host correctness & performance invariants on realistic N=150 fixture
// ---------------------------------------------------------------------------

const root = join(tmpdir(), `dsh-perf-reg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`)
const home = join(root, 'home')
const sessRoot = join(home, 'sessions')
const cacheRoot = join(home, 'storages', 'session_projcache', 'sessions')
const wsPath = join(home, 'storages', 'workspace.json')

await mkdir(sessRoot, { recursive: true })
await mkdir(cacheRoot, { recursive: true })

const PROJECT_COUNT = 12
const projects = Array.from({ length: PROJECT_COUNT }, (_, i) => ({
	key: `--C-work-proj-${String(i).padStart(2, '0')}--`,
	cwd: `C:\\work\\proj-${String(i).padStart(2, '0')}`,
}))
await Promise.all(projects.map((p) => mkdir(join(sessRoot, p.key), { recursive: true })))

const smallBody = Array.from({ length: 8 }, (_, i) => JSON.stringify({ seq: i, type: 'assistant/text', data: { text: 'ok' } })).join('\n')
const largeBody = Array.from({ length: 1500 }, (_, i) => JSON.stringify({ seq: i, type: 'assistant/text', data: { text: `row-${i}-` + 'x'.repeat(300) } })).join('\n')

const seeded = []
async function seedSession(id, projIdx, extraHeader = {}, isLarge = false) {
	const p = projects[projIdx % projects.length]
	const dir = join(sessRoot, p.key, id)
	await mkdir(dir, { recursive: true })
	const header = { version: 4, id, createdAt: 1700000000000 + seeded.length * 1000, cwd: p.cwd, isSeeded: false, ...extraHeader }
	const logFile = join(dir, 'session.v4.jsonl.zstd')
	await writeFile(logFile, zstdCompressSync(Buffer.from(JSON.stringify(header) + '\n' + (isLarge ? largeBody : smallBody) + '\n', 'utf8')))
	const cacheFile = join(cacheRoot, `${id}.json`)
	await writeFile(cacheFile, JSON.stringify({ version: 7, record: { identity: { formatVersion: 4 }, rows: {} } }))
	seeded.push({ id, header, dir, logFile, cacheFile, projIdx })
}

const COLD_PARENT = 'session-00000000-0000-0000-0000-000000000001'
await seedSession(COLD_PARENT, 0, {}, true)
const COLD_KIDS = []
for (let c = 0; c < 3; c++) {
	const cid = `sub-cold-${c}-0000-0000-000000000001`
	COLD_KIDS.push(cid)
	await seedSession(cid, 0, { origin: 'subagent', parentSession: COLD_PARENT })
}

const LIVE_PARENT = 'session-00000000-0000-0000-0000-000000000002'
await seedSession(LIVE_PARENT, 1)
const LIVE_KIDS = []
for (let c = 0; c < 3; c++) {
	const cid = `sub-live-${c}-0000-0000-000000000002`
	LIVE_KIDS.push(cid)
	await seedSession(cid, 1, { origin: 'subagent', parentSession: LIVE_PARENT })
}

const SLOW_FLUSH_ID = 'session-00000000-0000-0000-0000-000000000003'
await seedSession(SLOW_FLUSH_ID, 2)

const ORPHAN_IDS = []
for (let o = 0; o < 20; o++) {
	const oid = `orphan-${String(o).padStart(2, '0')}-0000-0000-000000000000`
	ORPHAN_IDS.push(oid)
	await seedSession(oid, o, { origin: 'subagent', parentSession: 'session-gone-parent' })
}

const BATCH_IDS = []
const fillTasks = []
for (let i = 0; i < 120; i++) {
	const id = `session-${String(i + 100).padStart(8, '0')}-1111-1111-1111-111111111111`
	if (BATCH_IDS.length < 20) BATCH_IDS.push(id)
	fillTasks.push(seedSession(id, i))
}
await Promise.all(fillTasks)

// SQLite-only session (no JSONL dir on disk, reported by persistence stat/list)
const SQLITE_ID = 'session-sqlite00-0000-0000-0000-000000000001'
const SQLITE_SNAPSHOT = {
	header: { version: 4, id: SQLITE_ID, createdAt: 1700009999000, cwd: projects[0].cwd, isSeeded: false },
	formatStatus: 'current',
	eventCount: 42,
	revision: 'seg-uuid-1:42',
}

const wsData = {
	unit: { name: 'workspace', version: 2 },
	global: { initialized: true, workspaceIds: projects.map((_, i) => `w${i}`), archivedSessionIds: [], pinnedSessionIds: [] },
	tables: {
		workspaces: Object.fromEntries(projects.map((p, i) => [
			`w${i}`,
			{ path: p.cwd, title: `proj-${i}`, sessionIds: seeded.filter((s) => s.projIdx % projects.length === i && s.header.origin !== 'subagent').map((s) => s.id) },
		])),
	},
}
await writeFile(wsPath, JSON.stringify(wsData, null, 2))

const counters = { persistListCalls: 0, persistStatCalls: 0, listDescendantsCalls: 0, wsDetachCalls: 0 }
let slowPutMs = 0

const liveEntries = new Map()
const markLive = (id) => {
	const s = seeded.find((x) => x.id === id)
	if (s) liveEntries.set(id, { id, session: { id, header: s.header }, announced: true })
}
markLive(LIVE_PARENT)
for (const cid of LIVE_KIDS) markLive(cid)
markLive(SLOW_FLUSH_ID)
for (const oid of ORPHAN_IDS.slice(0, 5)) markLive(oid)
for (const bid of BATCH_IDS.slice(0, 10)) markLive(bid)

// Faithful FIFO `session_projcache` domain table
let projChain = Promise.resolve()
const projRecords = new Map(seeded.map((s) => [s.id, { identity: { formatVersion: 4 }, rows: {} }]))
const projTable = {
	get: (id) => projRecords.get(id),
	put: (id, val) => {
		const delay = id === SLOW_FLUSH_ID ? slowPutMs : 0
		const job = projChain.then(async () => {
			if (delay > 0) await new Promise((r) => setTimeout(r, delay))
			await writeAtomic(join(cacheRoot, `${id}.json`), JSON.stringify({ version: 7, record: val }))
			projRecords.set(id, val)
		})
		projChain = job.then(() => {}, () => {})
		return job
	},
	delete: (id) => {
		const job = projChain.then(async () => {
			if (!projRecords.has(id)) return false
			const p = join(cacheRoot, `${id}.json`)
			try { await rename(p, p + '.deleting'); await rm(p + '.deleting', { force: true }) } catch {}
			projRecords.delete(id)
			return true
		})
		projChain = job.then(() => {}, () => {})
		return job
	},
	deleteMany: (ids) => {
		const job = projChain.then(async () => {
			let n = 0
			const staged = []
			for (const id of new Set(ids)) {
				if (!projRecords.has(id)) continue
				const p = join(cacheRoot, `${id}.json`)
				try { await rename(p, p + '.deleting'); staged.push(p + '.deleting') } catch {}
				projRecords.delete(id)
				n++
			}
			await Promise.allSettled(staged.map((p) => rm(p, { force: true })))
			return n
		})
		projChain = job.then(() => {}, () => {})
		return job
	},
}

let wsChain = Promise.resolve()
const enqueueWs = (fn) => { const r = wsChain.then(fn); wsChain = r.then(() => {}, () => {}); return r }
const wsEntities = projects.map((p, i) => {
	const wid = `w${i}`
	return {
		id: wid,
		get record() { return wsData.tables.workspaces[wid] },
		get sessionIds() { return wsData.tables.workspaces[wid].sessionIds },
		detachSession: (sid) => {
			counters.wsDetachCalls++
			return enqueueWs(async () => {
				const rec = wsData.tables.workspaces[wid]
				if (!rec.sessionIds.includes(sid)) return
				rec.sessionIds = rec.sessionIds.filter((x) => x !== sid)
				await writeAtomic(wsPath, JSON.stringify(wsData, null, 2))
			})
		},
	}
})
const workspaceRegistry = {
	get archivedSessionIds() { return wsData.global.archivedSessionIds },
	get pinnedSessionIds() { return wsData.global.pinnedSessionIds },
	list: () => wsEntities,
	unarchiveSession: (sid) => enqueueWs(async () => {
		if (!wsData.global.archivedSessionIds.includes(sid)) return
		wsData.global.archivedSessionIds = wsData.global.archivedSessionIds.filter((x) => x !== sid)
		await writeAtomic(wsPath, JSON.stringify(wsData, null, 2))
	}),
	unpinSession: (sid) => enqueueWs(async () => {
		if (!wsData.global.pinnedSessionIds.includes(sid)) return
		wsData.global.pinnedSessionIds = wsData.global.pinnedSessionIds.filter((x) => x !== sid)
		await writeAtomic(wsPath, JSON.stringify(wsData, null, 2))
	}),
}

const sessionPersistence = {
	list: async () => {
		counters.persistListCalls++
		const projs = (await readdir(sessRoot, { withFileTypes: true })).filter((d) => d.isDirectory())
		const out = [SQLITE_SNAPSHOT]
		for (const p of projs) {
			const sdirs = (await readdir(join(sessRoot, p.name), { withFileTypes: true })).filter((d) => d.isDirectory())
			for (const s of sdirs) {
				const fp = join(sessRoot, p.name, s.name, 'session.v4.jsonl.zstd')
				try {
					const hdr = JSON.parse(await readFirstZstdLine(fp))
					const st = await stat(fp)
					out.push({ header: hdr, revision: `${st.size}:${st.mtimeMs}`, sizeBytes: st.size, location: { kind: 'jsonl', path: fp } })
				} catch {}
			}
		}
		return out
	},
	stat: async (id) => {
		counters.persistStatCalls++
		if (id === SQLITE_ID) return SQLITE_SNAPSHOT
		const projs = (await readdir(sessRoot, { withFileTypes: true })).filter((d) => d.isDirectory())
		for (const p of projs) {
			const fp = join(sessRoot, p.name, id, 'session.v4.jsonl.zstd')
			try {
				const hdr = JSON.parse(await readFirstZstdLine(fp))
				const st = await stat(fp)
				return { header: hdr, revision: `${st.size}:${st.mtimeMs}`, sizeBytes: st.size, location: { kind: 'jsonl', path: fp } }
			} catch {}
		}
		return undefined
	},
}

const sessionsStore = {
	get: (id) => liveEntries.get(id)?.session,
	list: () => [...liveEntries.values()].map((e) => e.session),
	liveEntryFor: (session) => {
		const e = liveEntries.get(session.id)
		if (!e || e.session !== session) throw new Error('not live')
		return e
	},
	detachEntered: (entry) => {
		if (!liveEntries.has(entry.id)) return
		liveEntries.delete(entry.id)
		void projTable.put(entry.id, { identity: { formatVersion: 4 }, rows: {} })
	},
	flush: async () => {},
}

let deleteRoute, apiRoute
const ctx = {
	effect: (fn) => { fn(); return () => {} },
	on: () => () => {},
	emit: () => {},
	waterfall: async () => [],
	connection: {
		fetch: {
			register: (r) => {
				if (r.path.endsWith('.delete')) deleteRoute = r
				else apiRoute = r
				return () => {}
			},
		},
	},
	get: (name) => {
		if (name === 'workspaceRegistry') return workspaceRegistry
		if (name === 'sessions') return sessionsStore
		if (name === 'agents') return { get: () => undefined }
		if (name === 'sessionPersistence') return sessionPersistence
		if (name === 'subagents') return { listDescendants: async () => { counters.listDescendantsCalls++; throw new Error('must not be called') } }
		if (name === 'sessionProjectionCache') return { table: projTable }
		return undefined
	},
}

process.env.DSH_HOME = home
delete process.env.DSH_SESSION_STUDIO_REAP_MS

const { apply } = await import('../index.js')
apply(ctx)

const postDelete = (sessionId) => deleteRoute.fetch(new Request('http://127.0.0.1/api/dsh-session-studio.delete', {
	method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
}))
const postApi = (body) => apiRoute.fetch(new Request('http://127.0.0.1/api/dsh-session-studio.api', {
	method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}))
const resetCounters = () => { for (const k of Object.keys(counters)) counters[k] = 0 }

// Warm index once via list action (simulates normal app warmup)
await postApi({ action: 'list' })
check('initial lazy corpus index built in 1 persistence.list() call', counters.persistListCalls === 1, `listCalls=${counters.persistListCalls}`)

// 1. Cold large delete + 3 subagents: zero cold full-log read, zero list() rescan, < 60ms
resetCounters()
let t0 = performance.now()
let res = await postDelete(COLD_PARENT)
let body = await res.json()
const coldMs = performance.now() - t0
check('cold large delete + 3 subagents succeeds without calling subagents.listDescendants',
	res.status === 200 && body.ok === true && counters.listDescendantsCalls === 0
	&& body.cascaded?.length === 3 && body.cascaded.every((c) => c.removed === true),
	`ms=${coldMs.toFixed(1)} listDesc=${counters.listDescendantsCalls}`)
check('cold delete did 0 full-corpus persistence.list() scans and touched only 1 workspace',
	counters.persistListCalls === 0 && counters.wsDetachCalls === 1,
	JSON.stringify(counters))
check('cold delete cleared in-memory projection-cache table (no RAM leak)',
	!projRecords.has(COLD_PARENT) && COLD_KIDS.every((id) => !projRecords.has(id)))
check('cold delete performance gate (< 80 ms on N=150 fixture)', coldMs < 80, `${coldMs.toFixed(2)} ms`)

// 2. Live parent + 3 live subagents: FIFO barrier eliminates 4x300ms = 1200ms sleep!
resetCounters()
t0 = performance.now()
res = await postDelete(LIVE_PARENT)
body = await res.json()
const liveMs = performance.now() - t0
check('live parent + 3 live subagents evicted & deleted cleanly via FIFO barrier',
	res.status === 200 && body.evicted === true && body.cascaded?.length === 3
	&& !existsSync(join(cacheRoot, `${LIVE_PARENT}.json`))
	&& LIVE_KIDS.every((id) => !existsSync(join(cacheRoot, `${id}.json`))),
	`ms=${liveMs.toFixed(1)}`)
check('live delete cleared in-memory projection-cache table for parent and all live children',
	!projRecords.has(LIVE_PARENT) && LIVE_KIDS.every((id) => !projRecords.has(id)))
check('live delete bypassed 4x300ms blind sleep (< 150 ms)', liveMs < 150, `${liveMs.toFixed(2)} ms`)

// 3. Slow 420ms dispose flush (EXCEEDS legacy 300ms reap window!) still defeated cleanly!
slowPutMs = 420
res = await postDelete(SLOW_FLUSH_ID)
body = await res.json()
slowPutMs = 0
check('FIFO barrier defeats a 420 ms late dispose flush that would outlive legacy 300 ms sleep',
	res.status === 200 && !existsSync(join(cacheRoot, `${SLOW_FLUSH_ID}.json`)) && !projRecords.has(SLOW_FLUSH_ID),
	`diskExists=${existsSync(join(cacheRoot, `${SLOW_FLUSH_ID}.json`))} ramExists=${projRecords.has(SLOW_FLUSH_ID)}`)

// 4. Out-of-band external directory creation is self-healed via stat() ONLY (0 list() calls!)
const EXT_PARENT = 'session-ext00000-0000-0000-0000-000000000001'
const EXT_CHILD = 'sub-ext-0-0000-0000-000000000001'
await seedSession(EXT_PARENT, 3)
await seedSession(EXT_CHILD, 3, { origin: 'subagent', parentSession: EXT_PARENT })
resetCounters()
res = await postDelete(EXT_PARENT)
body = await res.json()
check('out-of-band external sessions detected & cascaded with 0 full list() scans (only stat)',
	res.status === 200 && counters.persistListCalls === 0 && counters.persistStatCalls === 2
	&& body.cascaded?.some((c) => c.sessionId === EXT_CHILD && c.removed === true),
	JSON.stringify(counters))

// 5. DSH 0.3.x SQLite guard: refuses with 409 sqlite-session without evicting or breaking deleteMany!
liveEntries.set(SQLITE_ID, { id: SQLITE_ID, session: { id: SQLITE_ID, header: SQLITE_SNAPSHOT.header }, announced: true })
res = await postDelete(SQLITE_ID)
body = await res.json()
check('0.3.x SQLite session is refused with 409 sqlite-session',
	res.status === 409 && body.code === 'sqlite-session' && body.message.includes('数据库'),
	`status=${res.status} code=${body.code}`)
check('0.3.x SQLite refusal does NOT evict the live session', liveEntries.has(SQLITE_ID))
liveEntries.delete(SQLITE_ID)

// 6. sweepOrphans (20 orphans, 5 live): phased batch, < 180 ms + freedBytes/skipped
resetCounters()
t0 = performance.now()
res = await postApi({ action: 'sweepOrphans' })
body = await res.json()
const sweepMs = performance.now() - t0
check('sweepOrphans removes all 20 orphans via phased batch (< 180 ms, 0 list() scans, reports freedBytes)',
	res.status === 200 && body.swept === 20 && body.skipped === 0 && body.freedBytes > 0
	&& counters.persistListCalls === 0 && sweepMs < 180,
	`swept=${body.swept} skipped=${body.skipped} freedBytes=${body.freedBytes} ms=${sweepMs.toFixed(1)}`)

// 6b. Multi-level nested orphan chain (grandchild -> orphan -> missing parent) + list(refresh=true)
const NESTED_MID = 'orphan-nested-mid-0000-000000000001'
const NESTED_GRAND = 'orphan-nested-grand-0000-000000000002'
await seedSession(NESTED_MID, 1, { origin: 'subagent', parentSession: 'session-gone-nested-root' })
await seedSession(NESTED_GRAND, 1, { origin: 'subagent', parentSession: NESTED_MID })
resetCounters()
res = await postApi({ action: 'list', refresh: true })
body = await res.json()
const midRow = body.sessions?.find((s) => s.sessionId === NESTED_MID)
const grandRow = body.sessions?.find((s) => s.sessionId === NESTED_GRAND)
const initialGrandSize = grandRow?.sizeBytes ?? 0
// Append bytes to the grandchild log file and verify `list(refresh=true)` picks up the growth via stat() (0 list() scans)!
const grandEntry = seeded.find((s) => s.id === NESTED_GRAND)
await writeFile(grandEntry.logFile, Buffer.alloc(initialGrandSize + 8192, 0x61))
res = await postApi({ action: 'list', refresh: true })
body = await res.json()
const grownGrandRow = body.sessions?.find((s) => s.sessionId === NESTED_GRAND)
check('nested orphan chain + live disk growth detected in list(refresh=true) with 0 full list() scans',
	res.status === 200 && counters.persistListCalls === 0
	&& midRow?.orphan === true && grandRow?.orphan === true
	&& grownGrandRow?.sizeBytes === initialGrandSize + 8192,
	JSON.stringify({ midOrphan: midRow?.orphan, grandOrphan: grandRow?.orphan, initialGrandSize, grownSize: grownGrandRow?.sizeBytes, counters }))
res = await postApi({ action: 'sweepOrphans' })
body = await res.json()
check('sweepOrphans removes nested orphan + grandchild in ONE pass and reports freedBytes',
	res.status === 200 && body.swept === 2 && body.skipped === 0 && body.freedBytes >= initialGrandSize + 8192,
	`swept=${body.swept} skipped=${body.skipped} freedBytes=${body.freedBytes}`)

// 7. deleteMany (20 JSONL + 1 SQLite refusal in the middle): phased batch, < 300 ms
resetCounters()
t0 = performance.now()
const mixedBatch = [...BATCH_IDS.slice(0, 10), SQLITE_ID, ...BATCH_IDS.slice(10, 20)]
res = await postApi({ action: 'deleteMany', sessionIds: mixedBatch })
body = await res.json()
const batchMs = performance.now() - t0
check('deleteMany(20 JSONL + 1 SQLite) deletes all 20 JSONL and records 1 sqlite-session refusal',
	res.status === 200 && body.succeeded === 20 && body.failed === 1
	&& body.results.some((r) => r.sessionId === SQLITE_ID && r.ok === false && r.code === 'sqlite-session'),
	`ok=${body.succeeded}/${body.total} failed=${body.failed} ms=${batchMs.toFixed(1)}`)
check('deleteMany performance gate (< 300 ms for 20 sessions with 10 live, 0 list() rescans)',
	counters.persistListCalls === 0 && batchMs < 300,
	`ms=${batchMs.toFixed(1)} counters=${JSON.stringify(counters)}`)

await rm(root, { recursive: true, force: true })

// ---------------------------------------------------------------------------
// PART 2: Client 500-frame zero-reflow + A1 hover + instant modal dismiss
// ---------------------------------------------------------------------------

const clientSrc = await readFile(join(here, '..', 'client.js'), 'utf8')
let reg
const React = {
	createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children } }),
	Fragment: Symbol('Fragment'),
	useState: (i) => [i, () => {}],
	useRef: (i) => ({ current: i ?? null }),
	useLayoutEffect() {},
	useSyncExternalStore: (_s, g) => g(),
}
globalThis.window = { __ModuleLoader__: { load(e) { reg = e } } }
new Function('window', clientSrc)(globalThis.window)
const clientPlugin = reg.factory((n) => { if (n === 'react') return React; throw new Error(n) })

let qsaCalls = 0, rectCalls = 0, installCalls = 0
const ptrHandlers = {}
globalThis.document = {
	querySelector: () => null,
	querySelectorAll: () => {
		qsaCalls++
		return [{ getClientRects: () => { rectCalls++; return [] } }, { getClientRects: () => { rectCalls++; return [] } }]
	},
	createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
	head: { appendChild() {} },
	addEventListener: (t, fn) => { ptrHandlers[t] = fn },
	removeEventListener: () => {},
}

const W = 50, S = 500
const items = Array.from({ length: W }, (_, w) => ({ workspaceId: `w${w}`, sessionIds: [] }))
const byId = {}
for (let s = 0; s < S; s++) {
	const sid = `s${s}`
	items[s % W].sessionIds.push(sid)
	byId[sid] = { id: sid, updatedAt: 1700000000000 + s * 1000, running: s === 1, origin: 'user' }
}
// Add a DSH 0.3.x `origin: 'side'` session with huge updatedAt in w0 — must NOT rank w0!
items[0].sessionIds.push('side-999')
byId['side-999'] = { id: 'side-999', updatedAt: 9999999999999, running: true, origin: 'side' }

const wsState = { items: [...items], archivedSessionIds: [] }
const wsListeners = new Set()
const model = {
	getSnapshot: () => wsState,
	subscribe: (fn) => { wsListeners.add(fn); return () => wsListeners.delete(fn) },
	installOrder: (ids) => {
		installCalls++
		const rank = new Map(ids.map((id, i) => [id, i]))
		const sorted = [...wsState.items].sort((a, b) => (rank.get(a.workspaceId) ?? 1e9) - (rank.get(b.workspaceId) ?? 1e9))
		const same = sorted.every((it, i) => it === wsState.items[i])
		wsState.items = sorted
		if (!same) for (const l of [...wsListeners]) l()
	},
}

let mgrItemsRef = []
let sessState = { ids: Object.keys(byId), byId }
const sessListeners = new Set()
const catalog = {
	getSnapshot: () => sessState,
	subscribe: (fn) => { sessListeners.add(fn); return () => sessListeners.delete(fn) },
}

const overlaySlots = []
const disposers = []
const fakeCtx = {
	effect: (fn) => { const d = fn(); if (d) disposers.push(d); return d ?? (() => {}) },
	locale: { register: () => () => {} },
	slots: { inject: (_o, cb) => cb(), register: (opt, comp) => { if (opt.name === 'shell.overlay') overlaySlots.push({ opt, comp }); return () => {} } },
	get: (n) => (n === 'workspaces' ? { list: model } : n === 'sessions' ? { list: catalog, manager: { getListSnapshot: () => ({ items: mgrItemsRef }) } } : undefined),
	inject: (_d, cb) => cb(fakeCtx),
}
clientPlugin.apply(fakeCtx)

check('0.3.x origin=side session does not rank its workspace', wsState.items[0].workspaceId !== 'w0', `top=${wsState.items[0].workspaceId}`)

qsaCalls = 0; rectCalls = 0; installCalls = 0
const target1 = items[2].sessionIds[0]
const target2 = items[3].sessionIds[0]
for (let i = 0; i < 500; i++) {
	if (i === 150) {
		sessState = { ...sessState, byId: { ...sessState.byId, [target1]: { ...sessState.byId[target1], updatedAt: 1900000000000 } } }
		mgrItemsRef = []
	} else if (i === 350) {
		sessState = { ...sessState, byId: { ...sessState.byId, [target2]: { ...sessState.byId[target2], running: true, updatedAt: 1950000000000 } } }
		mgrItemsRef = []
	} else if (i % 2 === 1) {
		sessState = { ...sessState, byId: { ...sessState.byId } }
		mgrItemsRef = []
	}
	for (const l of sessListeners) l()
}
check('500 streaming updates (2 real reorders) trigger <= 2 QSA, <= 4 getClientRects, <= 2 installOrder',
	qsaCalls <= 2 && rectCalls <= 4 && installCalls === 2,
	`qsa=${qsaCalls} rects=${rectCalls} install=${installCalls}`)
check('final top workspace reflects the running workspace from frame 350',
	wsState.items[0].workspaceId === 'w3', `top=${wsState.items[0].workspaceId}`)

// A1 hover fast-reject test: once sidebar row is seen, chat nodes outside sidebarRoot do 0 closest() climbs!
let chatClosest = 0, sideClosest = 0
const sidebarBox = { isConnected: true, contains: (n) => n === sideNode }
const sideRow = { closest: (sel) => (sel.includes('aside') ? sidebarBox : null) }
const sideNode = { closest: (sel) => { sideClosest++; return sel === '[data-row-key]' ? sideRow : null } }
const chatNode = { closest: () => { chatClosest++; return null } }
ptrHandlers.pointerover({ target: sideNode }) // seeds sidebarRoot, 1 call (no duplicate!)
for (let i = 0; i < 100; i++) ptrHandlers.pointerover({ target: chatNode })
check('A1 hover does zero duplicate closest() calls and fast-rejects 100% of chat-pane nodes',
	sideClosest === 1 && chatClosest === 0,
	`sideClosest=${sideClosest} chatClosest=${chatClosest}`)

// Instant modal dismiss: modal closes immediately while background settle/refresh is still pending!
const overlay = overlaySlots[0]
const { requestStore, noticeStore } = overlay.opt.inject()
let resolveSlowSettle
let settleInvoked = false
const slowSettle = () => { settleInvoked = true; return new Promise((r) => { resolveSlowSettle = r }) }
requestStore.set({ sessionId: 's-fast', displayTitle: 'Fast', run: async () => ({ ok: true, evicted: true, wasLive: true }) })
const walk = (node, out = []) => {
	if (!node || typeof node !== 'object') return out
	if (Array.isArray(node)) { for (const c of node) walk(c, out); return out }
	if (node.type === React.Fragment) return walk(node.props?.children, out)
	if (typeof node.type === 'function') return walk(node.type({ ...node.props }), out)
	out.push(node)
	return walk(node.props?.children, out)
}
const els = walk(overlay.comp({ requestStore, noticeStore, settle: slowSettle, t: (k) => k }))
const confirmBtn = els.find((el) => el.type === 'button' && el.props?.children === 'confirm.action')
confirmBtn.props.onClick()
await new Promise((r) => setTimeout(r, 0))
check('confirm modal closes immediately while background settle refresh is still in flight',
	settleInvoked === true && requestStore.getSnapshot() === null,
	`settleInvoked=${settleInvoked} pendingReq=${JSON.stringify(requestStore.getSnapshot())}`)
resolveSlowSettle?.(true)

for (const d of disposers) d()

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
	console.log('FAILURES:\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'))
	process.exitCode = 1
}
