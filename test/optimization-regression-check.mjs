/**
 * Regression test suite for dsh-session-studio Phase 0 / Phase 1 / Phase 2 optimizations.
 *
 * Covers every item in Section 5 of final-optimization-plan.md:
 * 1. SQLite session with an existing legacy lease directory is NOT misclassified as JSONL;
 *    deleting clears both the SQLite row and the legacy directory.
 * 2. Pre-stage 2PC marker protocol:
 *    - Step 1 rename failure leaves DB untouched and restores previously staged `.json`
 *    - Step 2 DB rollback restores staged `.json` markers
 *    - Step 3 late `.json` marker re-check removes recreated marker
 *    - Startup sweep deletes leftover `*.studio-deleting` without restoring to `.json`
 * 3. Cold archive `${archive}.jsonl.zst` exact deletion.
 * 4. `origin === 'side'` cascade, orphan sweep, refuse direct delete with living parent,
 *    and `origin === 'rewind'` NOT falsely cascaded.
 * 5. Post-delete `persist.notifyFlushed`, sync `persist.drainFlushed`, and `registry.headers.delete`.
 * 6. `formatSessionMarkdown`: filters non-`append` `surfaceOp`, dynamic backtick fences,
 *    HTML-escaped `<summary>`, YAML frontmatter (`JSON.stringify`), and live `snapshotEvents()`.
 * 7. `compactSqlite`: mocked success + `SESSION_STORAGE_LOCKED` -> 409 mapping.
 * 8. Server `EXPORT_ZIP_ROUTE`: real DEFLATE decompression check, partial failure & all-failed
 *    200 ZIP with `_export-errors.txt` and ASCII `X-DSH-Export-Failed` / `X-DSH-Export-Failed-Count`.
 * 9. `engines.dsh` semver compatibility matrix (`0.2.1-rc.2`, `0.2.2-rc.5`, `0.3.0-rc.2`,
 *    `0.4.0-rc.1`, `0.4.0` true; `0.5.0-rc.1` false).
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile, rm, readFile, rename, readdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import { apply } from '../index.js'

const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

/** Minimal PKZIP reader that extracts entries compressed with STORE (0) or DEFLATE (8). */
function unzip(buf) {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
	const out = new Map()
	let pos = 0
	while (pos + 30 <= buf.length && view.getUint32(pos, true) === 0x04034b50) {
		const flag = view.getUint16(pos + 6, true)
		const method = view.getUint16(pos + 8, true)
		const compSize = view.getUint32(pos + 18, true)
		const nameLen = view.getUint16(pos + 26, true)
		const extraLen = view.getUint16(pos + 28, true)
		const nameStart = pos + 30
		const dataStart = nameStart + nameLen + extraLen
		const name = Buffer.from(buf.subarray(nameStart, nameStart + nameLen)).toString('utf8')
		const compData = Buffer.from(buf.subarray(dataStart, dataStart + compSize))
		const raw = method === 8 ? zlib.inflateRawSync(compData) : compData
		out.set(name, { content: raw.toString('utf8'), flag, method })
		pos = dataStart + compSize
	}
	return out
}

const root = join(tmpdir(), `dsh-studio-opt-reg-${Date.now()}`)
const HOME = join(root, 'home')
const SESS_ROOT = join(HOME, 'sessions')
const SEG_DIR = join(SESS_ROOT, '.segments')
const DB_PATH = join(SEG_DIR, 'sessions.sqlite')
const COLD_DIR = `${DB_PATH}.cold`
const CACHE_DIR = join(HOME, 'storages', 'session_projcache', 'sessions')
const PROJ_DIR = '--ws-opt--'

await rm(root, { recursive: true, force: true })
for (const d of [SEG_DIR, COLD_DIR, CACHE_DIR, join(SESS_ROOT, PROJ_DIR)]) {
	await mkdir(d, { recursive: true })
}
process.env.DSH_HOME = HOME
process.env.DSH_SESSION_STUDIO_REAP_MS = '0'

// ---------------------------------------------------------------------------
// Seed SQLite v3 DB
// ---------------------------------------------------------------------------
const db = new DatabaseSync(DB_PATH)
db.exec(`
PRAGMA foreign_keys = ON;
CREATE TABLE segments (
  segment_id INTEGER PRIMARY KEY,
  segment_uuid TEXT NOT NULL UNIQUE,
  parent_id INTEGER REFERENCES segments(segment_id),
  base_seq INTEGER NOT NULL CHECK(base_seq >= 0),
  CHECK((parent_id IS NULL AND base_seq = 0) OR (parent_id IS NOT NULL AND parent_id != segment_id))
) STRICT;
CREATE TABLE segment_paths (
  segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
  member_id INTEGER NOT NULL REFERENCES segments(segment_id),
  end_seq INTEGER NOT NULL CHECK(end_seq >= 0),
  PRIMARY KEY(segment_id, member_id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER segments_index_paths AFTER INSERT ON segments BEGIN
  INSERT INTO segment_paths VALUES (NEW.segment_id, NEW.segment_id, 9007199254740991);
  INSERT INTO segment_paths SELECT NEW.segment_id, NEW.parent_id, NEW.base_seq WHERE NEW.parent_id IS NOT NULL;
  INSERT INTO segment_paths SELECT NEW.segment_id, member_id, end_seq
    FROM segment_paths WHERE segment_id = NEW.parent_id AND member_id != NEW.parent_id;
END;
CREATE TRIGGER paths_no_delete BEFORE DELETE ON segment_paths
  BEGIN SELECT RAISE(ABORT, 'segment ancestry is immutable'); END;
CREATE TABLE sessions (
  session_key INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  header TEXT NOT NULL,
  head_segment_id INTEGER NOT NULL UNIQUE REFERENCES segments(segment_id),
  inherited_count INTEGER NOT NULL CHECK(inherited_count >= 0),
  last_opened_at INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE cold_segments (
  segment_id INTEGER PRIMARY KEY REFERENCES segments(segment_id),
  archive TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes > 0)
) STRICT;
CREATE TABLE events (
  event_no INTEGER PRIMARY KEY,
  segment_id INTEGER NOT NULL REFERENCES segments(segment_id),
  seq INTEGER NOT NULL CHECK(seq >= 0),
  type TEXT NOT NULL,
  time INTEGER NOT NULL,
  surface_op TEXT,
  source_seqs TEXT,
  ignorable INTEGER CHECK(ignorable IS NULL OR ignorable = 1),
  codec INTEGER NOT NULL CHECK(codec >= 0),
  data ANY NOT NULL,
  UNIQUE(segment_id, seq)
) STRICT;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
  BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
`)

const markerPath = (id) => join(SEG_DIR, `${createHash('sha256').update(id).digest('hex')}.json`)
const publishedRoutes = new Set()

const SQ_LEASE = 'session-sqlease1-0000-0000-0000-000000000001'
const SQ_ROLLBACK = 'session-sqrollb1-0000-0000-0000-000000000002'
const SQ_COLD = 'session-sqcold01-0000-0000-0000-000000000003'
const SQ_PARENT = 'session-sqparen1-0000-0000-0000-000000000004'
const SQ_SIDE = 'session-sqside01-0000-0000-0000-000000000005'
const SQ_REWIND = 'session-sqrewin1-0000-0000-0000-000000000006'
const SQ_ORPHAN_SIDE = 'session-sqorsid1-0000-0000-0000-000000000007'
const LIVE_EXPORT = 'session-liveexp1-0000-0000-0000-000000000008'

const sqHeaders = {
	[SQ_LEASE]: { version: 4, id: SQ_LEASE, createdAt: 1700001000000, cwd: root },
	[SQ_ROLLBACK]: { version: 4, id: SQ_ROLLBACK, createdAt: 1700002000000, cwd: root },
	[SQ_COLD]: { version: 4, id: SQ_COLD, createdAt: 1700003000000, cwd: root },
	[SQ_PARENT]: { version: 4, id: SQ_PARENT, createdAt: 1700004000000, cwd: root },
	[SQ_SIDE]: { version: 4, id: SQ_SIDE, origin: 'side', parentSession: SQ_PARENT, createdAt: 1700005000000, cwd: root },
	[SQ_REWIND]: { version: 4, id: SQ_REWIND, origin: 'rewind', parentSession: SQ_PARENT, createdAt: 1700006000000, cwd: root },
	[SQ_ORPHAN_SIDE]: { version: 4, id: SQ_ORPHAN_SIDE, origin: 'side', parentSession: 'session-dead-parent-000', createdAt: 1700007000000, cwd: root },
}

const ids = [SQ_LEASE, SQ_ROLLBACK, SQ_COLD, SQ_PARENT, SQ_SIDE, SQ_REWIND, SQ_ORPHAN_SIDE]
ids.forEach((id, i) => {
	const segId = i + 1
	db.prepare(`INSERT INTO segments VALUES (?, ?, null, 0)`).run(segId, `uuid-${segId}`)
	db.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, 0, 0)`).run(segId, id, JSON.stringify(sqHeaders[id]), segId)
	db.prepare(`INSERT INTO events (segment_id, seq, type, time, codec, data) VALUES (?, 0, 'user/message', ?, 0, 'hello')`).run(segId, 1000 + i)
	publishedRoutes.add(id)
})
for (const id of ids) await writeFile(markerPath(id), `{"id":"${id}"}\n`)

// Legacy lease directory created by SessionWriteLease.acquire for a pure SQLite session!
const leaseDir = join(SESS_ROOT, PROJ_DIR, SQ_LEASE)
await mkdir(leaseDir, { recursive: true })
await writeFile(join(leaseDir, '.write-lease'), 'pid=1234')

// Cold archive with bare UUID in DB and `.jsonl.zst` on disk
const COLD_UUID = '11111111-2222-4333-8444-555555555555'
const coldFile = join(COLD_DIR, `${COLD_UUID}.jsonl.zst`)
await writeFile(coldFile, Buffer.alloc(512, 0x33))
db.prepare(`INSERT INTO cold_segments VALUES (3, ?, 'abc', 512)`).run(COLD_UUID)

// Leftover `.studio-deleting` staging file that startup sweep MUST delete (never restore to `.json`)
const staleStaging = join(SEG_DIR, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef.json.studio-deleting')
const staleRestored = staleStaging.replace(/\.studio-deleting$/, '')
await writeFile(staleStaging, '{"stale":true}')

// ---------------------------------------------------------------------------
// Wire Host context
// ---------------------------------------------------------------------------
const routes = new Map()
const flushedIds = []
let drainCount = 0
const registryHeaders = new Map(ids.map((id) => [id, sqHeaders[id]]))
let compactMode = 'ok'
const handles = new Set()
const creating = new Set()
const warming = new Map()
const liveSessions = new Map([
	[LIVE_EXPORT, {
		id: LIVE_EXPORT,
		header: { id: LIVE_EXPORT, cwd: root, createdAt: 1700010000000 },
		snapshotEvents: () => [
			{ seq: 0, type: 'session/title', time: 1700010000000, data: { title: 'Title: "quoted" test' } },
			{ seq: 1, type: 'user/message', time: 1700010001000, surfaceOp: 'append', data: { source: { kind: 'user' }, content: [{ kind: 'text', text: 'visible question' }] } },
			{ seq: 2, type: 'user/message', time: 1700010002000, surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 }, data: { source: { kind: 'user' }, content: [{ kind: 'text', text: 'SHOULD BE FILTERED' }] } },
			{ seq: 3, type: 'assistant/message', time: 1700010003000, surfaceOp: 'append', data: { message: { content: [{ kind: 'text', text: 'clean answer' }] } } },
			{ seq: 4, type: 'tool/result', time: 1700010004000, data: { message: { source: { name: 'a<script>&"b' }, content: [{ kind: 'text', text: '```js\nconst x = 1\n```' }] } } },
		],
	}],
])

const persist = {
	directory: SEG_DIR,
	publishedRoutes,
	markerPath,
	notifyFlushed: (id) => flushedIds.push(id),
	drainFlushed: () => { drainCount++ },
	compactStorage: async () => {
		if (compactMode === 'locked') {
			const err = new Error('locked')
			err.code = 'SESSION_STORAGE_LOCKED'
			throw err
		}
		return { beforeBytes: 10000, afterBytes: 4000, checkpointPending: false }
	},
	sqlite: {
		path: DB_PATH,
		archiveDirectory: COLD_DIR,
		writers: new Map(),
		pendingCreates: new Map(),
		creating,
		handles,
		warming,
		exists: async () => existsSync(DB_PATH),
		database: async () => db,
	},
	async list() {
		return db.prepare(`SELECT session_id, header FROM sessions`).all().map((r) => ({
			header: JSON.parse(r.header),
			formatStatus: 'current',
			eventCount: 1,
		}))
	},
	async stat(id) {
		const row = db.prepare(`SELECT header FROM sessions WHERE session_id = ?`).get(id)
		if (row === undefined) return undefined
		return { header: JSON.parse(row.header), formatStatus: 'current', eventCount: 1 }
	},
	async open(id) {
		throw new Error(`cannot open ${id}`)
	},
}

const ctx = {
	connection: { fetch: { register(r) { routes.set(r.path, r.fetch); return () => {} } } },
	effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
	on: () => () => {},
	emit: () => {},
	logger: { warn: () => {} },
	waterfall: async () => [],
	get(name) {
		if (name === 'sessionPersistence') return persist
		if (name === 'sessions') return {
			get: (id) => liveSessions.get(id),
			list: () => [...liveSessions.values()],
		}
		if (name === 'workspaceRegistry') return {
			headers: registryHeaders,
			list: () => [],
			unarchiveSession: async () => {},
			unpinSession: async () => {},
		}
		return undefined
	},
}

apply(ctx)
await new Promise((r) => setTimeout(r, 30))

const postApi = (body) => routes.get('/api/dsh-session-studio.api')(new Request('http://local/api', { method: 'POST', body: JSON.stringify(body) }))
const postDelete = (sessionId) => routes.get('/api/dsh-session-studio.delete')(new Request('http://local/del', { method: 'POST', body: JSON.stringify({ sessionId }) }))
const postZip = (body) => routes.get('/api/dsh-session-studio.export-zip')(new Request('http://local/zip', { method: 'POST', body: JSON.stringify(body) }))

// ---------------------------------------------------------------------------
// 1. Startup sweep deletes `.studio-deleting` without restoring to `.json`
// ---------------------------------------------------------------------------
check('startup sweep deletes leftover .studio-deleting without restoring to .json',
	!existsSync(staleStaging) && !existsSync(staleRestored))

// ---------------------------------------------------------------------------
// 2. SQLite session with legacy lease dir is NOT misclassified as JSONL
// ---------------------------------------------------------------------------
let res = await postDelete(SQ_LEASE)
let body = await res.json()
check('SQLite session with legacy lease dir deletes BOTH SQLite row and legacy dir',
	res.status === 200 && body.removedSqlite === true && body.removedDirs === 1
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_LEASE) === undefined
	&& !existsSync(leaseDir) && !existsSync(markerPath(SQ_LEASE)),
	JSON.stringify(body))

// ---------------------------------------------------------------------------
// 3. notifyFlushed + sync drainFlushed + registry.headers.delete
// ---------------------------------------------------------------------------
check('delete calls persist.notifyFlushed, sync drainFlushed, and registry.headers.delete',
	flushedIds.includes(SQ_LEASE) && drainCount >= 1 && !registryHeaders.has(SQ_LEASE),
	JSON.stringify({ flushedIds, drainCount, stillInHeaders: registryHeaders.has(SQ_LEASE) }))

// ---------------------------------------------------------------------------
// 4. Cold archive `${archive}.jsonl.zst` exact deletion
// ---------------------------------------------------------------------------
res = await postDelete(SQ_COLD)
body = await res.json()
check('SQLite delete removes cold archive with .jsonl.zst suffix',
	res.status === 200 && body.removedSqlite === true
	&& !existsSync(coldFile)
	&& db.prepare(`SELECT COUNT(*) AS c FROM cold_segments WHERE segment_id = 3`).get().c === 0,
	JSON.stringify({ body, coldExists: existsSync(coldFile) }))

// ---------------------------------------------------------------------------
// 5. SQLite transaction rollback restores staged `.json` markers
// ---------------------------------------------------------------------------
db.exec(`CREATE TRIGGER block_rollback_test BEFORE DELETE ON sessions WHEN OLD.session_id = '${SQ_ROLLBACK}' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;`)
res = await postDelete(SQ_ROLLBACK)
check('Step 2 DB rollback restores pre-staged .json marker and leaves DB row intact',
	res.status === 500
	&& existsSync(markerPath(SQ_ROLLBACK))
	&& !existsSync(`${markerPath(SQ_ROLLBACK)}.studio-deleting`)
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_ROLLBACK) !== undefined,
	JSON.stringify({ status: res.status, markerExists: existsSync(markerPath(SQ_ROLLBACK)) }))
db.exec(`DROP TRIGGER block_rollback_test`)

// ---------------------------------------------------------------------------
// 6. `origin === 'side'` protection, cascade, orphan sweep & `rewind` NOT cascaded
// ---------------------------------------------------------------------------
res = await postDelete(SQ_SIDE)
body = await res.json()
check('direct delete of origin=side with living parent is refused with 409 mentioning side',
	res.status === 409 && body.code === 'subagent-session' && body.message.includes('side'),
	JSON.stringify(body))

res = await postDelete(SQ_PARENT)
body = await res.json()
check('deleting parent cascades origin=side and does NOT cascade origin=rewind',
	res.status === 200
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_PARENT) === undefined
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_SIDE) === undefined
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_REWIND) !== undefined,
	JSON.stringify(body))

res = await postApi({ action: 'sweepOrphans' })
body = await res.json()
check('sweepOrphans cleans orphaned origin=side session',
	res.status === 200 && body.swept === 1
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_ORPHAN_SIDE) === undefined,
	JSON.stringify(body))

// ---------------------------------------------------------------------------
// 7. formatSessionMarkdown: surfaceOp, dynamic fence, escaped summary, frontmatter, live snapshotEvents
// ---------------------------------------------------------------------------
res = await postApi({
	action: 'exportSessions',
	sessionIds: [LIVE_EXPORT],
	mode: 'full',
	frontmatter: true,
})
body = await res.json()
const md = body.files?.[0]?.markdown ?? ''
check('exportSessions reads live snapshotEvents(), filters non-append surfaceOp, escapes <summary>, uses dynamic fence, writes JSON-escaped frontmatter',
	res.status === 200
	&& md.includes('visible question')
	&& !md.includes('SHOULD BE FILTERED')
	&& md.includes('<summary>a&lt;script&gt;&amp;&quot;b</summary>')
	&& md.includes('````\n```js\nconst x = 1\n```\n````')
	&& md.startsWith('---\nid: ')
	&& md.includes('title: "Title: \\"quoted\\" test"'),
	md.slice(0, 400))

// ---------------------------------------------------------------------------
// 8. compactSqlite: success & SESSION_STORAGE_LOCKED -> 409
// ---------------------------------------------------------------------------
res = await postApi({ action: 'compactSqlite' })
body = await res.json()
check('compactSqlite returns freedBytes from mocked host compactStorage()',
	res.status === 200 && body.freedBytes === 6000 && body.beforeBytes === 10000 && body.afterBytes === 4000,
	JSON.stringify(body))

compactMode = 'locked'
res = await postApi({ action: 'compactSqlite' })
body = await res.json()
check('compactSqlite maps SESSION_STORAGE_LOCKED to 409 sqlite-busy',
	res.status === 409 && body.code === 'sqlite-busy',
	JSON.stringify(body))

// ---------------------------------------------------------------------------
// 9. EXPORT_ZIP_ROUTE: DEFLATE decompression, partial failure & all-failed 200 ZIP
// ---------------------------------------------------------------------------
res = await postZip({ sessionIds: [LIVE_EXPORT, 'session-missing-000'], mode: 'qa', frontmatter: true })
const zipBuf = new Uint8Array(await res.arrayBuffer())
const entries = unzip(zipBuf)
check('EXPORT_ZIP_ROUTE returns valid DEFLATE ZIP with _export-errors.txt and ASCII failed headers on partial failure',
	res.status === 200
	&& res.headers.get('x-dsh-export-failed') === 'session-missing-000'
	&& res.headers.get('x-dsh-export-failed-count') === '1'
	&& entries.size === 2
	&& entries.has('_export-errors.txt')
	&& entries.get('_export-errors.txt').content.includes('session-missing-000')
	&& [...entries.values()].every((e) => e.method === 8 && (e.flag & 0x0800) === 0x0800),
	JSON.stringify({ keys: [...entries.keys()], failedHdr: res.headers.get('x-dsh-export-failed') }))

res = await postZip({ sessionIds: ['session-missing-001', 'session-missing-002'], mode: 'qa' })
const allFailEntries = unzip(new Uint8Array(await res.arrayBuffer()))
check('EXPORT_ZIP_ROUTE returns unified 200 ZIP containing _export-errors.txt when ALL exports fail',
	res.status === 200
	&& res.headers.get('x-dsh-export-failed-count') === '2'
	&& allFailEntries.size === 1
	&& allFailEntries.has('_export-errors.txt'),
	JSON.stringify({ keys: [...allFailEntries.keys()], count: res.headers.get('x-dsh-export-failed-count') }))

// ---------------------------------------------------------------------------
// 10. Step 1 marker rename failure rollback, Step 3 late marker re-check,
//     unknown BEFORE DELETE trigger pre-check, and deleteMany deepest-first eviction
// ---------------------------------------------------------------------------

// 10a. Unknown BEFORE DELETE trigger on events aborts cleanly before Step 1
db.exec(`CREATE TRIGGER custom_extra_guard BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'custom guard'); END;`)
res = await postDelete(SQ_ROLLBACK)
body = await res.json()
check('unknown BEFORE DELETE trigger on events aborts with 409 sqlite-trigger-unknown without touching marker or DB',
	res.status === 409
	&& body.code === 'sqlite-trigger-unknown'
	&& existsSync(markerPath(SQ_ROLLBACK))
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_ROLLBACK) !== undefined,
	JSON.stringify(body))
db.exec(`DROP TRIGGER custom_extra_guard`)

// 10b. Step 1 marker rename failure restores previously staged `.json` and leaves DB untouched
const SQ_STAGE_OK = 'session-sqstgok1-0000-0000-0000-000000000010'
const SQ_STAGE_FAIL = 'session-sqstgfl1-0000-0000-0000-000000000011'
for (const [segId, id] of [[20, SQ_STAGE_OK], [21, SQ_STAGE_FAIL]]) {
	const hdr = { version: 4, id, createdAt: 1700020000000 + segId, cwd: root }
	db.prepare(`INSERT INTO segments VALUES (?, ?, null, 0)`).run(segId, `uuid-${segId}`)
	db.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, 0, 0)`).run(segId, id, JSON.stringify(hdr), segId)
	publishedRoutes.add(id)
}
await writeFile(markerPath(SQ_STAGE_OK), `{"id":"${SQ_STAGE_OK}"}\n`)
// Place a non-empty directory at SQ_STAGE_FAIL's staging path and a real file at markerPath so `rm(staging, { force: true })`
// without `recursive: true` fails with EISDIR/EPERM on Step 1!
await writeFile(markerPath(SQ_STAGE_FAIL), `{"id":"${SQ_STAGE_FAIL}"}\n`)
const blockerDir = `${markerPath(SQ_STAGE_FAIL)}.studio-deleting`
await mkdir(blockerDir, { recursive: true })
await writeFile(join(blockerDir, 'keep'), 'x')
res = await postApi({ action: 'deleteMany', sessionIds: [SQ_STAGE_OK, SQ_STAGE_FAIL] })
body = await res.json()
check('Step 1 marker failure restores earlier staged .json marker and leaves both SQLite rows untouched (409 marker-busy)',
	res.status === 200
	&& body.failed === 2
	&& body.results.every((r) => r.code === 'marker-busy')
	&& existsSync(markerPath(SQ_STAGE_OK))
	&& !existsSync(`${markerPath(SQ_STAGE_OK)}.studio-deleting`)
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_STAGE_OK) !== undefined
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_STAGE_FAIL) !== undefined,
	JSON.stringify(body))
await rm(blockerDir, { recursive: true, force: true })

// 10c. Step 3 late `.json` marker recreated by concurrent slow-path publish() after COMMIT is swept
let recreateLateMarker = true
persist.sqlite.afterCompaction = async (fn) => {
	const r = fn()
	if (recreateLateMarker) {
		recreateLateMarker = false
		await writeFile(markerPath(SQ_STAGE_OK), `{"id":"${SQ_STAGE_OK}","late":true}\n`)
	}
	return r
}
res = await postDelete(SQ_STAGE_OK)
body = await res.json()
delete persist.sqlite.afterCompaction
check('Step 3 re-check removes late .json marker recreated after COMMIT and clears publishedRoutes',
	res.status === 200
	&& body.removedSqlite === true
	&& !existsSync(markerPath(SQ_STAGE_OK))
	&& !publishedRoutes.has(SQ_STAGE_OK),
	JSON.stringify({ body, markerStillThere: existsSync(markerPath(SQ_STAGE_OK)) }))

// 10d. deleteMany evicts strictly deepest-first (grandchild -> child -> parent)
const DM_PARENT = 'session-dmparen1-0000-0000-0000-000000000012'
const DM_CHILD = 'session-dmchild1-0000-0000-0000-000000000013'
const DM_GRAND = 'session-dmgrand1-0000-0000-0000-000000000014'
const evictOrder = []
const dmHeaders = {
	[DM_PARENT]: { version: 4, id: DM_PARENT, createdAt: 1700030000000, cwd: root },
	[DM_CHILD]: { version: 4, id: DM_CHILD, origin: 'subagent', parentSession: DM_PARENT, createdAt: 1700030001000, cwd: root },
	[DM_GRAND]: { version: 4, id: DM_GRAND, origin: 'side', parentSession: DM_CHILD, createdAt: 1700030002000, cwd: root },
}
for (const [segId, id] of [[30, DM_PARENT], [31, DM_CHILD], [32, DM_GRAND]]) {
	db.prepare(`INSERT INTO segments VALUES (?, ?, null, 0)`).run(segId, `uuid-${segId}`)
	db.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, 0, 0)`).run(segId, id, JSON.stringify(dmHeaders[id]), segId)
	await writeFile(markerPath(id), `{"id":"${id}"}\n`)
	liveSessions.set(id, { id, header: dmHeaders[id] })
}
const origGet = ctx.get
ctx.get = (name) => {
	if (name === 'sessions') return {
		get: (id) => liveSessions.get(id),
		list: () => [...liveSessions.values()],
		liveEntryFor: (s) => ({ id: s.id }),
		detachEntered: (entry) => { evictOrder.push(entry.id); liveSessions.delete(entry.id) },
	}
	return origGet(name)
}
res = await postApi({ action: 'deleteMany', sessionIds: [DM_PARENT] })
body = await res.json()
ctx.get = origGet
check('deleteMany evicts cascaded tree strictly deepest-first (grandchild -> child -> parent)',
	res.status === 200
	&& body.succeeded === 1
	&& evictOrder.join(',') === `${DM_GRAND},${DM_CHILD},${DM_PARENT}`,
	JSON.stringify({ evictOrder, body }))

// ---------------------------------------------------------------------------
// 11. engines.dsh semver compatibility matrix (real node-semver range evaluator)
// ---------------------------------------------------------------------------
function parseSemver(v) {
	const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim())
	if (!m) throw new Error('invalid semver: ' + v)
	const pre = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : []
	return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre }
}
function cmpSemver(a, b) {
	for (const k of ['major', 'minor', 'patch']) if (a[k] !== b[k]) return a[k] - b[k]
	if (a.pre.length === 0 && b.pre.length === 0) return 0
	if (a.pre.length === 0) return 1
	if (b.pre.length === 0) return -1
	const len = Math.max(a.pre.length, b.pre.length)
	for (let i = 0; i < len; i++) {
		if (i >= a.pre.length) return -1
		if (i >= b.pre.length) return 1
		const x = a.pre[i], y = b.pre[i]
		if (x === y) continue
		if (typeof x === 'number' && typeof y === 'number') return x - y
		if (typeof x === 'number') return -1
		if (typeof y === 'number') return 1
		return x < y ? -1 : 1
	}
	return 0
}
function satisfiesNodeSemver(versionStr, rangeStr) {
	const v = parseSemver(versionStr)
	return rangeStr.split('||').some((branch) => {
		const comps = branch.trim().split(/\s+/).map((token) => {
			const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token)
			return { op: m[1] || '=', sv: parseSemver(m[2]) }
		})
		// node-semver prerelease rule: a prerelease version only satisfies a comparator set if
		// at least one comparator has a prerelease tag on the SAME [major, minor, patch] tuple.
		if (v.pre.length > 0) {
			const allowed = comps.some((c) => c.sv.pre.length > 0
				&& c.sv.major === v.major && c.sv.minor === v.minor && c.sv.patch === v.patch)
			if (!allowed) return false
		}
		return comps.every((c) => {
			const d = cmpSemver(v, c.sv)
			if (c.op === '>=') return d >= 0
			if (c.op === '<=') return d <= 0
			if (c.op === '>') return d > 0
			if (c.op === '<') return d < 0
			return d === 0
		})
	})
}

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const range = pkg.engines?.dsh ?? ''
const expectedMatrix = [
	['0.2.1-rc.2', true],
	['0.2.2-rc.5', true],
	['0.3.0-rc.2', true],
	['0.4.0-rc.1', true],
	['0.4.0', true],
	['0.5.0-rc.1', false],
]
const matrixResults = expectedMatrix.map(([ver, exp]) => ({ ver, exp, got: satisfiesNodeSemver(ver, range) }))
check('package.json engines.dsh passes real node-semver compatibility matrix',
	matrixResults.every((r) => r.got === r.exp),
	JSON.stringify(matrixResults))

db.close()
await rm(root, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
	console.log('FAILURES:\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'))
	process.exitCode = 1
}
