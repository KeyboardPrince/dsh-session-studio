/**
 * End-to-end offline suite for dsh-session-studio's Session Studio features:
 *
 * 1. Real DSH 0.3.x SQLite v3 permanent deletion (via Node's built-in `node:sqlite`):
 *    - Exact shipped `v3.sql` tables, views, foreign keys, `derivations` (`llm_calls`),
 *      `cold_segments`, and append-only triggers (`events_no_delete`, `paths_no_delete`)
 *    - Fork-safe deletion: deleting a parent session while a forked sibling survives
 *      preserves the shared ancestor segment; deleting the last sibling reclaims both
 *    - Cold archive file + `.segments/<sha256>.json` route marker + `publishedRoutes` cleanup
 *    - Triggers restored verbatim after every transaction; accurate `readSqliteSessionSizes`
 *    - SQLite orphan subagent swept cleanly by `sweepOrphans`
 * 2. Rewind snapshot disk measurement & slimming (`cleanSnapshots`):
 *    - Selected & all-idle slimming reclaims snapshot bytes while keeping chat logs intact
 *    - Honors running-session safety gate
 * 3. Clean Markdown note export (`exportSessions`):
 *    - `qa` mode strips reasoning, tool calls, tool results, and system injections
 *    - `full` mode includes reasoning `<details>` and tool summaries
 *    - Handles filename collisions and empty conversations cleanly
 * 4. Workspace health (`pathExists`), `batchArchive`, `deleteWorkspace`, and `settings`.
 */
import { createHash } from 'node:crypto'
import { mkdir, writeFile, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../index.js'

const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

const root = join(tmpdir(), `dsh-studio-features-${Date.now()}`)
const HOME = join(root, 'home')
const SESS_ROOT = join(HOME, 'sessions')
const SEG_DIR = join(SESS_ROOT, '.segments')
const DB_PATH = join(SEG_DIR, 'sessions.sqlite')
const COLD_DIR = `${DB_PATH}.cold`
const CACHE_DIR = join(HOME, 'storages', 'session_projcache', 'sessions')
const SNAP_ROOT = join(HOME, 'rewind-snapshots')
const EXIST_WS = join(root, 'ws-real')
const MISSING_WS = join(root, 'ws-deleted-on-disk')

await rm(root, { recursive: true, force: true })
for (const d of [SEG_DIR, COLD_DIR, CACHE_DIR, SNAP_ROOT, EXIST_WS]) {
	await mkdir(d, { recursive: true })
}
process.env.DSH_HOME = HOME
process.env.DSH_SESSION_STUDIO_REAP_MS = '0'

// ---------------------------------------------------------------------------
// 1. Seed a REAL DSH 0.3.x SQLite v3 schema with triggers, cold_segments & derivations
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

CREATE INDEX segments_by_parent ON segments(parent_id);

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

CREATE TABLE derivations (
  name TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  cursor INTEGER
) STRICT, WITHOUT ROWID;

CREATE TABLE llm_calls (
  segment_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL,
  PRIMARY KEY(segment_id, seq)
) STRICT, WITHOUT ROWID;

INSERT INTO derivations VALUES ('llm_calls', 1, 10);
`)

const SQ_ROOT = 'session-sq000001-0000-0000-0000-000000000001'
const SQ_FORK = 'session-sq000002-0000-0000-0000-000000000002'
const SQ_SOLO = 'session-sq000003-0000-0000-0000-000000000003'
const SQ_ORPHAN = 'session-sq000004-0000-0000-0000-000000000004'

const markerPath = (id) => join(SEG_DIR, `${createHash('sha256').update(id).digest('hex')}.json`)
const publishedRoutes = new Set([SQ_ROOT, SQ_FORK, SQ_SOLO, SQ_ORPHAN])

// Segment 1 (root), Segment 2 (forked from 1), Segment 3 (solo w/ cold archive), Segment 4 (orphan subagent)
db.prepare(`INSERT INTO segments VALUES (?, ?, ?, ?)`).run(1, 'uuid-1', null, 0)
db.prepare(`INSERT INTO segments VALUES (?, ?, ?, ?)`).run(2, 'uuid-2', 1, 2)
db.prepare(`INSERT INTO segments VALUES (?, ?, ?, ?)`).run(3, 'uuid-3', null, 0)
db.prepare(`INSERT INTO segments VALUES (?, ?, ?, ?)`).run(4, 'uuid-4', null, 0)

const sqHeaders = {
	[SQ_ROOT]: { version: 4, id: SQ_ROOT, createdAt: 1700001000000, cwd: EXIST_WS },
	[SQ_FORK]: { version: 4, id: SQ_FORK, createdAt: 1700002000000, cwd: EXIST_WS },
	[SQ_SOLO]: { version: 4, id: SQ_SOLO, createdAt: 1700003000000, cwd: EXIST_WS },
	[SQ_ORPHAN]: { version: 4, id: SQ_ORPHAN, origin: 'subagent', parentSession: 'session-gone-sq-parent', createdAt: 1700004000000, cwd: EXIST_WS },
}
db.prepare(`INSERT INTO sessions VALUES (1, ?, ?, 1, 0, 0)`).run(SQ_ROOT, JSON.stringify(sqHeaders[SQ_ROOT]))
db.prepare(`INSERT INTO sessions VALUES (2, ?, ?, 2, 2, 0)`).run(SQ_FORK, JSON.stringify(sqHeaders[SQ_FORK]))
db.prepare(`INSERT INTO sessions VALUES (3, ?, ?, 3, 0, 0)`).run(SQ_SOLO, JSON.stringify(sqHeaders[SQ_SOLO]))
db.prepare(`INSERT INTO sessions VALUES (4, ?, ?, 4, 0, 0)`).run(SQ_ORPHAN, JSON.stringify(sqHeaders[SQ_ORPHAN]))

const insEv = db.prepare(`INSERT INTO events (segment_id, seq, type, time, codec, data) VALUES (?, ?, ?, ?, 0, ?)`)
insEv.run(1, 0, 'user/message', 1000, 'x'.repeat(300))
insEv.run(1, 1, 'assistant/message', 1001, 'y'.repeat(400))
insEv.run(2, 2, 'user/message', 2000, 'z'.repeat(250))
insEv.run(3, 0, 'user/message', 3000, 'a'.repeat(500))
insEv.run(4, 0, 'user/message', 4000, 'b'.repeat(600))

db.prepare(`INSERT INTO llm_calls VALUES (1, 1, 100)`).run()
db.prepare(`INSERT INTO llm_calls VALUES (3, 0, 200)`).run()

const COLD_ARCHIVE_NAME = '00000000-0000-4000-8000-000000000003'
await writeFile(join(COLD_DIR, `${COLD_ARCHIVE_NAME}.jsonl.zst`), Buffer.alloc(1024, 0x42))
db.prepare(`INSERT INTO cold_segments VALUES (3, ?, 'deadbeef', 1024)`).run(COLD_ARCHIVE_NAME)

for (const id of [SQ_ROOT, SQ_FORK, SQ_SOLO, SQ_ORPHAN]) {
	await writeFile(markerPath(id), JSON.stringify({ id, database: DB_PATH }) + '\n')
}

// Seed rewind snapshots (for SQ_SOLO, a running JSONL session, and an orphan snapshot dir)
const JSONL_RUN = 'session-jl000001-0000-0000-0000-000000000001'
const JSONL_IDLE = 'session-jl000002-0000-0000-0000-000000000002'
const ORPHAN_SNAP = 'session-sn000009-0000-0000-0000-000000000009'
for (const id of [JSONL_RUN, JSONL_IDLE]) {
	const dir = join(SESS_ROOT, '--ws-real--', id)
	await mkdir(dir, { recursive: true })
	await writeFile(join(dir, 'session.v4.jsonl.zstd'), 'fake-jsonl-log-bytes')
}
await mkdir(join(SNAP_ROOT, SQ_SOLO, 'nested'), { recursive: true })
await writeFile(join(SNAP_ROOT, SQ_SOLO, 'nested', 'snap.bin'), Buffer.alloc(4096, 1))
await mkdir(join(SNAP_ROOT, JSONL_IDLE), { recursive: true })
await writeFile(join(SNAP_ROOT, JSONL_IDLE, 'snap.bin'), Buffer.alloc(8192, 2))
await mkdir(join(SNAP_ROOT, JSONL_RUN), { recursive: true })
await writeFile(join(SNAP_ROOT, JSONL_RUN, 'snap.bin'), Buffer.alloc(2048, 3))
await mkdir(join(SNAP_ROOT, ORPHAN_SNAP), { recursive: true })
await writeFile(join(SNAP_ROOT, ORPHAN_SNAP, 'snap.bin'), Buffer.alloc(3072, 4))

// ---------------------------------------------------------------------------
// 2. Wire Host plugin context
// ---------------------------------------------------------------------------
const routes = new Map()
const archived = new Set()
const deletedWorkspaces = []
const runningIds = new Set([JSONL_RUN])
const liveEntries = new Map()

const sampleEvents = {
	[SQ_ROOT]: [
		{ seq: 0, type: 'session/title', time: 1700001000000, data: { title: '数据库迁移方案' } },
		{ seq: 1, type: 'user/message', time: 1700001001000, data: { source: { kind: 'system' }, content: [{ kind: 'text', text: 'INTERNAL SYSTEM PROMPT' }] } },
		{ seq: 2, type: 'user/message', time: 1700001002000, data: { source: { kind: 'user' }, content: [{ kind: 'text', text: '怎么安全删除 SQLite 会话？' }] } },
		{
			seq: 3, type: 'assistant/message', time: 1700001003000,
			data: { message: { content: [{ kind: 'reasoning', text: '内部思考草稿' }, { kind: 'tool-call', name: 'read_file', arguments: '{"path":"v3.sql"}' }] } },
		},
		{ seq: 4, type: 'tool/result', time: 1700001004000, data: { message: { source: { name: 'read_file' }, content: [{ kind: 'text', text: 'CREATE TABLE segments...' }] } } },
		{
			seq: 5, type: 'assistant/message', time: 1700001005000,
			data: { message: { content: [{ kind: 'reasoning', text: '整理回答' }, { kind: 'text', text: '用事务按引用计数清理未共享段。' }, { kind: 'image', name: 'diagram.png' }] } },
		},
	],
	[SQ_FORK]: [
		{ seq: 0, type: 'user/message', time: 1700002000000, data: { source: { kind: 'user' }, content: [{ kind: 'text', text: '分支里的追问' }] } },
		{ seq: 1, type: 'assistant/message', time: 1700002001000, data: { message: { content: [{ kind: 'text', text: '分支里的回复' }] } } },
	],
}

const persistence = {
	directory: SEG_DIR,
	publishedRoutes,
	markerPath,
	sqlite: {
		path: DB_PATH,
		archiveDirectory: COLD_DIR,
		writers: new Map(),
		pendingCreates: new Map(),
		exists: async () => existsSync(DB_PATH),
		database: async () => db,
	},
	async list() {
		const sqRows = db.prepare(`SELECT session_id, header FROM sessions`).all().map((r) => ({
			header: JSON.parse(r.header),
			formatStatus: 'current',
			eventCount: 1,
		}))
		const jlRows = [JSONL_RUN, JSONL_IDLE].map((id) => ({
			header: { version: 4, id, createdAt: 1700005000000, cwd: EXIST_WS },
			sizeBytes: 20,
			location: { kind: 'jsonl', path: join(SESS_ROOT, '--ws-real--', id, 'session.v4.jsonl.zstd') },
		}))
		return [...sqRows, ...jlRows]
	},
	async stat(id) {
		const list = await this.list()
		return list.find((s) => s.header.id === id)
	},
	async open(id, access) {
		if (access !== 'read') throw new Error('expected read')
		const events = sampleEvents[id] ?? []
		const header = sqHeaders[id] ?? { id, cwd: EXIST_WS, createdAt: 1700005000000 }
		return {
			header,
			async read() { return { events } },
			async close() {},
		}
	},
}

const workspacesList = [
	{
		record: { id: 'ws-1', path: EXIST_WS, title: '真实目录', sessionIds: [SQ_ROOT, SQ_FORK, SQ_SOLO, JSONL_IDLE, JSONL_RUN] },
		async detachSession() {},
	},
	{
		record: { id: 'ws-missing', path: MISSING_WS, title: '已删目录', sessionIds: [] },
		async detachSession() {},
	},
]

const ctx = {
	connection: { fetch: { register(r) { routes.set(r.path, r.fetch); return () => {} } } },
	effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
	on: () => () => {},
	emit: () => {},
	waterfall: async (ev, req) => (ev === 'workspace/session-activity' && runningIds.has(req?.sessionId) ? [{ kind: 'turn' }] : []),
	get(name) {
		if (name === 'sessionPersistence') return persistence
		if (name === 'sessions') return {
			get: (id) => liveEntries.get(id)?.session,
			list: () => [...liveEntries.values()].map((e) => e.session),
			liveEntryFor: (s) => liveEntries.get(s.id),
			flush: async () => {},
			detachEntered: (e) => { liveEntries.delete(e.id) },
		}
		if (name === 'workspaceRegistry') return {
			list: () => workspacesList.filter((w) => !deletedWorkspaces.includes(w.record.id)),
			archiveSession: async (id) => { archived.add(id) },
			unarchiveSession: async (id) => { archived.delete(id) },
			unpinSession: async () => {},
			delete: async (id) => { deletedWorkspaces.push(id) },
		}
		return undefined
	},
}

apply(ctx)

const postApi = (body) => routes.get('/api/dsh-session-studio.api')(new Request('http://local/api', { method: 'POST', body: JSON.stringify(body) }))
const postDelete = (sessionId) => routes.get('/api/dsh-session-studio.delete')(new Request('http://local/del', { method: 'POST', body: JSON.stringify({ sessionId }) }))

// ---------------------------------------------------------------------------
// 3. Verify `list` returns SQLite sizes, snapshotBytes, and workspace health
// ---------------------------------------------------------------------------
let res = await postApi({ action: 'list' })
let body = await res.json()
const byId = Object.fromEntries((body.sessions ?? []).map((s) => [s.sessionId, s]))

check('list reports accurate SQLite session sizes (SQ_ROOT=700B, SQ_SOLO=500+1024=1524B) and deletable=true',
	res.status === 200 && byId[SQ_ROOT]?.sizeBytes === 700 && byId[SQ_SOLO]?.sizeBytes === 1524 && byId[SQ_ROOT]?.deletable === true,
	JSON.stringify({ root: byId[SQ_ROOT], solo: byId[SQ_SOLO] }))
check('list measures rewind snapshots per session and detects orphan snapshot dirs',
	byId[SQ_SOLO]?.snapshotBytes === 4096 && byId[JSONL_IDLE]?.snapshotBytes === 8192
	&& body.rewindSnapshots?.totalBytes === (4096 + 8192 + 2048 + 3072)
	&& body.rewindSnapshots?.orphanCount === 1 && body.rewindSnapshots?.orphanBytes === 3072,
	JSON.stringify(body.rewindSnapshots))
check('list inspects workspace paths (ws-1 exists=true, ws-missing exists=false)',
	body.workspaces?.find((w) => w.workspaceId === 'ws-1')?.pathExists === true
	&& body.workspaces?.find((w) => w.workspaceId === 'ws-missing')?.pathExists === false,
	JSON.stringify(body.workspaces))

// 3b. Verify read-only `inspect` preview (works on BOTH SQLite and running JSONL!)
res = await postApi({ action: 'inspect', sessionId: SQ_SOLO })
body = await res.json()
check('inspect previews SQLite log bytes + rewind snapshot bytes (1524 + 4096 = 5620) without mutating',
	res.status === 200 && body.running === false && body.logBytes === 1524 && body.snapshotBytes === 4096 && body.totalBytes === 5620,
	JSON.stringify(body))
res = await postApi({ action: 'inspect', sessionId: JSONL_RUN })
body = await res.json()
check('inspect detects running session upfront for confirm dialog guard',
	res.status === 200 && body.running === true, JSON.stringify(body))

// ---------------------------------------------------------------------------
// 4. Verify Markdown Note Export (`qa` clean mode vs `full` mode)
// ---------------------------------------------------------------------------
res = await postApi({
	action: 'exportSessions',
	sessionIds: [SQ_ROOT, SQ_FORK],
	mode: 'qa',
	titles: { [SQ_ROOT]: '同标题', [SQ_FORK]: '同标题' },
})
body = await res.json()
const qaMd = body.files?.find((f) => f.sessionId === SQ_ROOT)?.markdown ?? ''
check('exportSessions(qa) keeps Q&A + image markers while stripping system prompt, reasoning, and tool calls',
	res.status === 200 && body.files?.length === 2
	&& qaMd.includes('怎么安全删除 SQLite 会话？')
	&& qaMd.includes('用事务按引用计数清理未共享段。')
	&& qaMd.includes('diagram.png')
	&& !qaMd.includes('INTERNAL SYSTEM PROMPT')
	&& !qaMd.includes('内部思考草稿')
	&& !qaMd.includes('read_file')
	&& !qaMd.includes('CREATE TABLE segments'),
	qaMd.slice(0, 300))
check('exportSessions produces distinct safe filenames for colliding titles',
	body.files[0].filename !== body.files[1].filename && body.files.every((f) => f.filename.endsWith('.md')),
	JSON.stringify(body.files.map((f) => f.filename)))

res = await postApi({ action: 'exportSessions', sessionIds: [SQ_ROOT], mode: 'full' })
body = await res.json()
const fullMd = body.files?.[0]?.markdown ?? ''
check('exportSessions(full) includes reasoning <details>, tool calls, and tool results',
	res.status === 200 && fullMd.includes('<summary>思考过程</summary>')
	&& fullMd.includes('内部思考草稿') && fullMd.includes('read_file') && fullMd.includes('CREATE TABLE segments'),
	fullMd.slice(0, 300))

// ---------------------------------------------------------------------------
// 5. Verify Rewind Snapshot Slimming (selected & all, keeps chat logs intact!)
// ---------------------------------------------------------------------------
res = await postApi({ action: 'cleanSnapshots', sessionIds: [JSONL_IDLE] })
body = await res.json()
check('cleanSnapshots(selected) removes snapshot dir, reports 8192 freed, and keeps chat log intact',
	res.status === 200 && body.cleaned === 1 && body.freedBytes === 8192
	&& !existsSync(join(SNAP_ROOT, JSONL_IDLE))
	&& existsSync(join(SESS_ROOT, '--ws-real--', JSONL_IDLE, 'session.v4.jsonl.zstd')),
	JSON.stringify(body))

res = await postApi({ action: 'cleanSnapshots' })
body = await res.json()
check('cleanSnapshots(all) cleans idle + orphan snapshots, skips running session, preserves all logs',
	res.status === 200 && body.cleaned === 2 && body.skipped === 1 && body.freedBytes === (4096 + 3072)
	&& !existsSync(join(SNAP_ROOT, SQ_SOLO)) && !existsSync(join(SNAP_ROOT, ORPHAN_SNAP))
	&& existsSync(join(SNAP_ROOT, JSONL_RUN)),
	JSON.stringify(body))

// ---------------------------------------------------------------------------
// 6. Verify Batch Archive / Unarchive & Missing Workspace Removal
// ---------------------------------------------------------------------------
res = await postApi({ action: 'batchArchive', sessionIds: [SQ_ROOT, SQ_FORK], archived: true })
body = await res.json()
check('batchArchive(archived=true) archives both sessions',
	res.status === 200 && body.succeeded === 2 && archived.has(SQ_ROOT) && archived.has(SQ_FORK))

res = await postApi({ action: 'batchArchive', sessionIds: [SQ_ROOT], archived: false })
body = await res.json()
check('batchArchive(archived=false) unarchives target session',
	res.status === 200 && body.succeeded === 1 && !archived.has(SQ_ROOT) && archived.has(SQ_FORK))

res = await postApi({ action: 'deleteWorkspace', workspaceId: 'ws-missing' })
body = await res.json()
check('deleteWorkspace removes missing workspace via public workspaceRegistry.delete',
	res.status === 200 && body.removed === true && deletedWorkspaces.includes('ws-missing'))

// ---------------------------------------------------------------------------
// 7. Verify REAL DSH 0.3.x SQLite Fork-Safe Atomic Permanent Deletion!
// ---------------------------------------------------------------------------
const triggerCount = () => db.prepare(
	`SELECT COUNT(*) AS c FROM sqlite_schema WHERE type = 'trigger' AND name IN ('events_no_delete', 'paths_no_delete')`,
).get().c

// 7a. Delete SQ_ROOT while SQ_FORK (child of segment 1) survives -> segment 1 MUST stay!
res = await postDelete(SQ_ROOT)
body = await res.json()
const seg1EventsAfterRootDel = db.prepare(`SELECT COUNT(*) AS c FROM events WHERE segment_id = 1`).get().c
check('SQLite delete removes SQ_ROOT row, route marker, and publishedRoutes while preserving shared fork ancestor segment 1',
	res.status === 200 && body.removedSqlite === true
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_ROOT) === undefined
	&& db.prepare(`SELECT 1 FROM sessions WHERE session_id = ?`).get(SQ_FORK) !== undefined
	&& seg1EventsAfterRootDel === 2
	&& !existsSync(markerPath(SQ_ROOT)) && !publishedRoutes.has(SQ_ROOT),
	JSON.stringify({ body, seg1EventsAfterRootDel, markerExists: existsSync(markerPath(SQ_ROOT)) }))
check('append-only triggers (events_no_delete + paths_no_delete) remain intact after fork-safe delete',
	triggerCount() === 2, `triggerCount=${triggerCount()}`)

// 7b. Delete SQ_SOLO (has cold archive + derived llm_calls row)
res = await postDelete(SQ_SOLO)
body = await res.json()
check('SQLite delete reclaims unreferenced segment 3, events, derived llm_calls row, cold_segments row, and .cold file on disk',
	res.status === 200 && body.removedSqlite === true
	&& db.prepare(`SELECT 1 FROM segments WHERE segment_id = 3`).get() === undefined
	&& db.prepare(`SELECT COUNT(*) AS c FROM events WHERE segment_id = 3`).get().c === 0
	&& db.prepare(`SELECT COUNT(*) AS c FROM llm_calls WHERE segment_id = 3`).get().c === 0
	&& db.prepare(`SELECT COUNT(*) AS c FROM cold_segments WHERE segment_id = 3`).get().c === 0
	&& !existsSync(join(COLD_DIR, `${COLD_ARCHIVE_NAME}.jsonl.zst`))
	&& !existsSync(markerPath(SQ_SOLO))
	&& triggerCount() === 2,
	JSON.stringify({ body, coldExists: existsSync(join(COLD_DIR, `${COLD_ARCHIVE_NAME}.jsonl.zst`)), triggers: triggerCount() }))

// 7c. Delete SQ_FORK (last reference to segment 1!) -> BOTH segment 2 AND segment 1 reclaimed!
res = await postDelete(SQ_FORK)
body = await res.json()
check('deleting final forked sibling reclaims BOTH segment 2 and now-unreferenced ancestor segment 1 (0 leaked rows)',
	res.status === 200 && body.removedSqlite === true
	&& db.prepare(`SELECT COUNT(*) AS c FROM segments WHERE segment_id IN (1, 2)`).get().c === 0
	&& db.prepare(`SELECT COUNT(*) AS c FROM events WHERE segment_id IN (1, 2)`).get().c === 0
	&& db.prepare(`SELECT COUNT(*) AS c FROM llm_calls WHERE segment_id = 1`).get().c === 0
	&& triggerCount() === 2,
	JSON.stringify(body))

// 7d. Verify append-only triggers ACTUALLY still enforce protection against raw deletes!
let triggerEnforced = false
try {
	db.prepare(`DELETE FROM events WHERE segment_id = 4`).run()
} catch (err) {
	triggerEnforced = String(err?.message ?? err).includes('append-only')
}
check('restored events_no_delete trigger still enforces append-only protection', triggerEnforced)

// 7e. sweepOrphans cleans SQLite orphan subagent too!
res = await postApi({ action: 'sweepOrphans' })
body = await res.json()
check('sweepOrphans removes SQLite orphan subagent (segment 4) atomically',
	res.status === 200 && body.swept === 1 && body.freedBytes === 600
	&& db.prepare(`SELECT COUNT(*) AS c FROM sessions`).get().c === 0
	&& db.prepare(`SELECT COUNT(*) AS c FROM segments`).get().c === 0
	&& triggerCount() === 2,
	JSON.stringify(body))

db.close()
await rm(root, { recursive: true, force: true })

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
	console.log('FAILURES:\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'))
	process.exitCode = 1
}
