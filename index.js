/**
 * dsh-session-studio — Host half.
 *
 * DSH has no session-deletion API anywhere: `sessionController`,
 * `sessionPersistence`, `sessionQuery` and `workspaceRegistry` all expose
 * archive/unarchive/pin/rename/fork, and the JSONL persistence README states
 * plainly that "nothing deletes session files — logs accumulate under `root`
 * until removed externally; the seam has no deletion API".
 *
 * So permanent deletion happens here, against the filesystem, and it has to be
 * complete: a session is not one file. This module owns that single operation
 * and exposes it to the plugin's own Client half through an authenticated Fetch
 * route under `/api`, which inherits Connection's Host/Origin fence and
 * browser-session cookie. The plugin therefore never handles a token, and the
 * route is never reachable unauthenticated.
 *
 * @module dsh-session-studio
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import zlib from 'node:zlib'

/** Route path the Client half posts to for a delete. Must live under `/api`. */
const DELETE_ROUTE = '/api/dsh-session-studio.delete'

/**
 * Every other operation the Client half needs, behind ONE route.
 *
 * A single multiplexed route keeps the authenticated surface small: each extra
 * `connection.fetch.register` is another endpoint that has to re-derive its own
 * body validation and error mapping. The action name is validated against a
 * closed set, so an unknown action is a 400 rather than a silent no-op.
 */
const API_ROUTE = '/api/dsh-session-studio.api'

/** Dedicated binary POST route returning a DEFLATE-compressed UTF-8 ZIP archive. */
const EXPORT_ZIP_ROUTE = '/api/dsh-session-studio.export-zip'

/** Plugin-private suffix used to pre-stage `.segments/<hash>.json` route markers during 2PC SQLite deletion. */
const MARKER_STAGING_SUFFIX = '.studio-deleting'

/** Whether a session origin is a non-sidebar child conversation (`subagent` or native `side`). */
function isChildOrigin(origin) {
	return origin === 'subagent' || origin === 'side'
}

/** Whether a SQLite/persistence error indicates a busy or locked database (mapped to 409, no retry). */
function isSqliteBusyError(error) {
	if (error === null || typeof error !== 'object') return false
	if (error.code === 'SESSION_STORAGE_LOCKED' || error.code === 'SQLITE_BUSY') return true
	if (typeof error.errcode === 'number' && (error.errcode & 0xff) === 5) return true
	return /SQLITE_BUSY|database is locked/i.test(String(error.message ?? ''))
}

/** Compute the `.segments/<sha256>.json` marker path for one session id. */
function markerPathFor(persist, segDir, sessionId) {
	return typeof persist?.markerPath === 'function'
		? resolve(persist.markerPath(sessionId))
		: resolve(segDir, `${createHash('sha256').update(sessionId).digest('hex')}.json`)
}

/**
 * Background startup sweep for leftover `*.studio-deleting` staging markers.
 * Always deletes (NEVER restores back to `.json`): a leftover staging file from
 * a committed delete must never recreate an orphan `.json` marker that would
 * make `list()` throw `SESSION_STORAGE_MISSING`, while deleting it after an
 * aborted rollback is safe because `selected()` falls back to `sqlite.stat()`.
 */
async function cleanupStaleMarkerStaging(ctx) {
	try {
		const segDir = ctx.get('sessionPersistence')?.directory
		if (typeof segDir !== 'string' || segDir === '') return
		const root = resolve(segDir)
		const entries = await readdir(root)
		for (const name of entries) {
			if (!name.endsWith(MARKER_STAGING_SUFFIX)) continue
			try {
				await rm(resolve(root, name), { force: true })
			} catch {
				// Best-effort cleanup; never throw on startup.
			}
		}
	} catch {
		// Directory absent or persistence not ready.
	}
}

/** Where this plugin keeps its own state. Never inside a session log. */
const STATE_DIR_NAME = '.dsh-session-studio'

/** Maximum number of sessions accepted in a single batch request. */
const MAX_DELETE_MANY = 200

/** Bounded I/O concurrency for filesystem scans and batch deletions. */
const IO_CONCURRENCY = 16

/** Process-wide symbol keys so extracted unit tests remain self-contained. */
const CORPUS_INDEX_KEY = Symbol.for('dsh-session-studio.corpusIndex')
const STATE_CACHE_KEY = Symbol.for('dsh-session-studio.stateCache')

/**
 * Run an async mapper over items with bounded concurrency, preserving input order.
 *
 * @param items - items to process.
 * @param limit - max concurrent workers.
 * @param fn - async worker receiving `(item, index)`.
 * @returns resolved results in input order.
 */
async function mapLimited(items, limit, fn) {
	if (items.length === 0) return []
	const out = new Array(items.length)
	let cursor = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (cursor < items.length) {
			const i = cursor++
			out[i] = await fn(items[i], i)
		}
	})
	await Promise.all(workers)
	return out
}

/**
 * Detect a DSH 0.3.x SQLite-backed persistence snapshot (no JSONL directory on disk).
 *
 * @param snapshot - persistence `stat()` / `list()` snapshot.
 * @returns whether this session lives inside SQLite storage.
 */
function isSqliteSnapshot(snapshot) {
	if (snapshot === undefined || snapshot === null) return false
	if (snapshot.location?.kind === 'sqlite') return true
	return typeof snapshot.eventCount === 'number' && snapshot.location === undefined
}

/**
 * Build a 409 error refusing deletion when a SQLite session's store handle is unavailable.
 *
 * @param sessionId - the SQLite-backed session id.
 * @returns refusal error tagged with `sqlite-session`.
 */
function sqliteSessionError(sessionId) {
	const error = new Error(
		`会话 ${sessionId} 保存在新版 DSH 的数据库存储中，当前宿主未暴露数据库句柄，无法安全删除。请先使用归档功能。`,
	)
	error.code = 'sqlite-session'
	return error
}

/**
 * Locate the host's DSH 0.3.x SQLite persistence store when present.
 *
 * @param ctx - the plugin context.
 * @returns `{ persist, sqlite }` when `sqlite.database()` is reachable, else undefined.
 */
function sqliteBackend(ctx) {
	try {
		const persist = ctx.get('sessionPersistence')
		const sqlite = persist?.sqlite
		if (typeof sqlite?.database === 'function') return { persist, sqlite }
	} catch {
		// Service absent or unavailable.
	}
	return undefined
}

/**
 * Read approximate per-session payload byte sizes from DSH 0.3.x SQLite storage
 * in a single read query (measuring each session's own head segment + cold archive
 * so shared fork ancestors are not double-counted).
 *
 * @param ctx - the plugin context.
 * @returns Map of `sessionId -> bytes`.
 */
async function readSqliteSessionSizes(ctx) {
	const sizes = new Map()
	const backend = sqliteBackend(ctx)
	if (backend === undefined) return sizes
	try {
		if (typeof backend.sqlite.exists === 'function' && !(await backend.sqlite.exists())) return sizes
		const db = await backend.sqlite.database()
		const hasCold = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'cold_segments'`).get() !== undefined
		const sql = hasCold
			? `SELECT s.session_id,
				COALESCE((SELECT SUM(length(e.data)) FROM events e WHERE e.segment_id = s.head_segment_id), 0)
				+ COALESCE((SELECT c.bytes FROM cold_segments c WHERE c.segment_id = s.head_segment_id), 0) AS bytes
				FROM sessions s`
			: `SELECT s.session_id,
				COALESCE((SELECT SUM(length(e.data)) FROM events e WHERE e.segment_id = s.head_segment_id), 0) AS bytes
				FROM sessions s`
		for (const row of db.prepare(sql).all()) {
			if (typeof row?.session_id === 'string' && Number.isFinite(Number(row.bytes))) {
				sizes.set(row.session_id, Number(row.bytes))
			}
		}
	} catch {
		// Sizes are best-effort enrichment; never break listing.
	}
	return sizes
}

/**
 * Check whether a session is backed by SQLite storage using authoritative host
 * signals (snapshot, `publishedRoutes`, or `.segments/<hash>.json` marker).
 * Never gates on `dirs.length === 0` because `SessionWriteLease.acquire` creates
 * a legacy session directory even for pure SQLite sessions.
 */
async function detectSqliteSession(ctx, sessionId, index) {
	const persist = ctx.get('sessionPersistence')
	let snap = index?.home === dshHome() ? index.snapshotById?.get?.(sessionId) : undefined
	if (snap === undefined) {
		try {
			snap = await persist?.stat?.(sessionId)
		} catch {
			snap = undefined
		}
	}
	if (isSqliteSnapshot(snap)) return true
	if (persist?.publishedRoutes?.has?.(sessionId) === true) return true
	if (typeof persist?.directory === 'string' && persist.directory !== '') {
		const segDir = resolve(persist.directory)
		const marker = markerPathFor(persist, segDir, sessionId)
		if ((marker.startsWith(segDir + '/') || marker.startsWith(segDir + '\\')) && await exists(marker)) {
			return true
		}
	}
	return false
}

/**
 * Check all in-process SQLite concurrency gates for one session id.
 * Awaits closing writer handles and re-checks before returning.
 *
 * @throws error tagged `session-running` when the session is creating, warming,
 * writing, or held by a non-closing handle.
 */
async function assertSqliteIdle(sqlite, sessionId) {
	if (sqlite.creating?.has?.(sessionId) || sqlite.pendingCreates?.has?.(sessionId)) {
		const error = new Error('这个会话正在创建中，无法删除。请稍后再试。')
		error.code = 'session-running'
		throw error
	}
	if (sqlite.warming?.has?.(sessionId)) {
		const error = new Error('这个会话正在从冷归档恢复中，无法删除。请稍后再试。')
		error.code = 'session-running'
		throw error
	}
	const checkHandles = () => {
		const handles = sqlite.handles
		if (handles === undefined || handles === null) return false
		for (const handle of handles) {
			if (handle?.id === sessionId && handle.closeCompletion === undefined) return true
		}
		return false
	}
	const writer = sqlite.writers?.get?.(sessionId)
	if (writer !== undefined) {
		if (writer.closeCompletion !== undefined) {
			await writer.closeCompletion
			if (sqlite.creating?.has?.(sessionId) || sqlite.pendingCreates?.has?.(sessionId) || sqlite.warming?.has?.(sessionId)) {
				const error = new Error('这个会话正在创建或恢复中，无法删除。请稍后再试。')
				error.code = 'session-running'
				throw error
			}
			const afterWriter = sqlite.writers?.get?.(sessionId)
			if (afterWriter !== undefined && afterWriter.closeCompletion === undefined) {
				const error = new Error('这个会话仍有活跃写入句柄，无法删除。请先停止它。')
				error.code = 'session-running'
				throw error
			}
		} else {
			const error = new Error('这个会话仍有活跃写入句柄，无法删除。请先停止它。')
			error.code = 'session-running'
			throw error
		}
	}
	if (checkHandles()) {
		const error = new Error('这个会话仍有活跃读写句柄，无法删除。请稍后再试。')
		error.code = 'session-running'
		throw error
	}
}

/**
 * Read lightweight SQLite storage metrics (file sizes + freelist reclaimable bytes)
 * and whether the host exposes `compactStorage()`.
 */
async function readSqliteStorageInfo(ctx) {
	const backend = sqliteBackend(ctx)
	if (backend === undefined) return null
	const { persist, sqlite } = backend
	const canCompact = typeof persist?.compactStorage === 'function' || typeof sqlite?.compactStorage === 'function'
	const dbPath = typeof sqlite.path === 'string' && sqlite.path !== '' ? sqlite.path : undefined
	let dbFileBytes = 0
	let walFileBytes = 0
	let reclaimableBytes = 0
	try {
		if (typeof sqlite.exists === 'function' && !(await sqlite.exists())) {
			return { dbFileBytes: 0, walFileBytes: 0, reclaimableBytes: 0, canCompact }
		}
		if (dbPath !== undefined) {
			try {
				const st = await stat(dbPath)
				if (Number.isFinite(st?.size)) dbFileBytes = st.size
			} catch {}
			try {
				const wst = await stat(`${dbPath}-wal`)
				if (Number.isFinite(wst?.size)) walFileBytes = wst.size
			} catch {}
		}
		const db = await sqlite.database()
		const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 0)
		const freelist = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0)
		if (Number.isFinite(pageSize) && Number.isFinite(freelist) && pageSize > 0 && freelist >= 0) {
			reclaimableBytes = pageSize * freelist
		}
	} catch {
		// Best-effort read-only telemetry.
	}
	return { dbFileBytes, walFileBytes, reclaimableBytes, canCompact }
}

/**
 * Trigger the host's Worker-thread SQLite compaction (`VACUUM` + checkpoint).
 * Maps `SESSION_STORAGE_LOCKED` / `SQLITE_BUSY` to 409 without retrying.
 */
async function compactSqliteStorage(ctx) {
	const backend = sqliteBackend(ctx)
	const compactFn = typeof backend?.persist?.compactStorage === 'function'
		? () => backend.persist.compactStorage()
		: typeof backend?.sqlite?.compactStorage === 'function'
			? () => backend.sqlite.compactStorage()
			: undefined
	if (compactFn === undefined) {
		const error = new Error('当前宿主版本不支持整理数据库空间（需要 DSH 0.4+）。')
		error.code = 'sqlite-unsupported'
		throw error
	}
	try {
		const res = await compactFn()
		const beforeBytes = Number.isFinite(res?.beforeBytes) ? res.beforeBytes : 0
		const afterBytes = Number.isFinite(res?.afterBytes) ? res.afterBytes : 0
		return {
			beforeBytes,
			afterBytes,
			freedBytes: Math.max(0, beforeBytes - afterBytes),
			checkpointPending: res?.checkpointPending === true,
		}
	} catch (error) {
		if (isSqliteBusyError(error)) {
			const busy = new Error('数据库正有会话写入或后台归档，请稍后重试。')
			busy.code = 'sqlite-busy'
			throw busy
		}
		if (error?.code === 'SESSION_STORAGE_NOT_READY') {
			const notReady = new Error('数据库尚未就绪，请先打开或刷新会话列表后再试。')
			notReady.code = 'sqlite-not-ready'
			throw notReady
		}
		throw error
	}
}

/**
 * Permanently delete one or more DSH 0.3.x / 0.4.x SQLite-stored sessions using
 * Pre-stage 2PC route-marker isolation inside one fork-safe, trigger-preserving
 * atomic transaction:
 *
 * 0. Pre-gates & read-only trigger pre-check (all BEFORE Step 1):
 *    `creating`, `pendingCreates`, `writers` (await `closeCompletion` & recheck),
 *    non-closing `handles` Set, `warming`, unknown `BEFORE DELETE` trigger abort,
 *    `assertHealthy()`, and `waitForCompaction()`.
 * 1. Step 1 (Pre-stage): keep `publishedRoutes` intact; serially remove any
 *    stale `.studio-deleting` and `rename(marker, marker + '.studio-deleting')`
 *    (`ENOENT` treated as success). On failure, `Promise.allSettled` restores all
 *    staged markers and returns 409 `marker-busy` with zero DB changes.
 * 2. Step 2 (Sync SQLite transaction, zero `await`): wrapped in
 *    `sqlite.afterCompaction?.()` when present; uses single-parameter
 *    `json_each(?)`, deletes `segment_paths` strictly by clustered PK prefix
 *    `segment_id IN (SELECT value FROM json_each(?))`, deletes `segments`
 *    leaf-first, and restores whitelisted triggers from their original DDL.
 *    On error, `ROLLBACK` (transactional DDL auto-restores triggers — never
 *    recreate in `finally`), `Promise.allSettled` restores staged markers, and
 *    maps `SQLITE_BUSY` / `SESSION_STORAGE_LOCKED` to 409 without retrying.
 * 3. Step 3 (Post-commit non-blocking cleanup): delete `publishedRoutes`, remove
 *    `.studio-deleting`, re-check for any late `.json` marker written by an
 *    in-flight `publish()`, and remove cold archives `${name}.jsonl.zst` via
 *    plugin `removeIfPresent` (not `sqlite.removeArchive`, which swallows errors).
 *    Residual Step 3 errors are returned in `warnings` + logged via `ctx.logger.warn`
 *    without flipping `removedRows` / `ok: true`.
 *
 * @param ctx - the plugin context.
 * @param sessionIds - distinct SQLite session ids to destroy.
 * @returns Map of `sessionId -> { removedRows, removedSegments, removedColdFiles, warnings }`.
 */
async function deleteSqliteSessions(ctx, sessionIds) {
	const out = new Map()
	if (!Array.isArray(sessionIds) || sessionIds.length === 0) return out
	const backend = sqliteBackend(ctx)
	if (backend === undefined) throw sqliteSessionError(sessionIds[0])
	const { persist, sqlite } = backend

	// Step 0: Pre-gates (all BEFORE marker rename).
	for (const id of sessionIds) {
		await assertSqliteIdle(sqlite, id)
	}

	if (typeof sqlite.exists === 'function' && !(await sqlite.exists())) {
		for (const id of sessionIds) out.set(id, { removedRows: 0, removedSegments: 0, removedColdFiles: 0, warnings: [] })
		return out
	}

	sqlite.assertHealthy?.()
	if (typeof sqlite.waitForCompaction === 'function') await sqlite.waitForCompaction()

	const db = await sqlite.database()

	// Read-only trigger pre-check BEFORE Step 1: abort if any unknown BEFORE DELETE
	// trigger exists on `events` or `segment_paths`.
	const allowedTriggers = new Set(['events_no_delete', 'paths_no_delete'])
	const beforeDeleteTriggers = db.prepare(
		`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN ('events', 'segment_paths') AND sql IS NOT NULL AND upper(sql) LIKE '%BEFORE DELETE%'`,
	).all()
	for (const trig of beforeDeleteTriggers) {
		if (!allowedTriggers.has(trig.name)) {
			const error = new Error(`检测到未知的数据库触发器 ${trig.name}，已中止删除以保护数据完整性。`)
			error.code = 'sqlite-trigger-unknown'
			throw error
		}
	}
	const triggers = db.prepare(
		`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name IN ('events_no_delete', 'paths_no_delete') AND sql IS NOT NULL`,
	).all()

	// Step 1: Pre-stage route markers (`.json` -> `.json.studio-deleting`).
	// Keep `publishedRoutes` untouched until Step 3 so `publish()` takes its fast path.
	const segDir = typeof persist.directory === 'string' && persist.directory !== '' ? resolve(persist.directory) : undefined
	const stagedMarkers = []
	if (segDir !== undefined) {
		for (const id of sessionIds) {
			const marker = markerPathFor(persist, segDir, id)
			if (!(marker.startsWith(segDir + '/') || marker.startsWith(segDir + '\\'))) continue
			const staging = `${marker}${MARKER_STAGING_SUFFIX}`
			try {
				await rm(staging, { force: true })
				await rename(marker, staging)
				stagedMarkers.push({ id, marker, staging })
			} catch (error) {
				if (error?.code === 'ENOENT') continue
				await Promise.allSettled(stagedMarkers.map((m) => rename(m.staging, m.marker)))
				const busyErr = new Error(`路由标记文件正被占用（${String(error?.code ?? error?.message ?? error)}），未删除任何数据，请稍后重试。`)
				busyErr.code = 'marker-busy'
				throw busyErr
			}
		}
	}

	const restoreStagedMarkers = async () => {
		if (stagedMarkers.length > 0) {
			await Promise.allSettled(stagedMarkers.map((m) => rename(m.staging, m.marker)))
		}
	}

	// Step 2: Single synchronous SQLite transaction (ZERO `await` inside).
	const idsJson = JSON.stringify(sessionIds)
	const coldArchivesToRemove = []
	let deletedIds = []
	let removedSegmentsCount = 0

	const runSyncTx = () => {
		db.exec('BEGIN IMMEDIATE')
		try {
			const presentRows = db.prepare(
				`SELECT session_id FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))`,
			).all(idsJson)
			deletedIds = presentRows.map((r) => r.session_id)

			if (deletedIds.length > 0) {
				const delJson = JSON.stringify(deletedIds)
				db.prepare(`DELETE FROM sessions WHERE session_id IN (SELECT value FROM json_each(?))`).run(delJson)

				// Find every segment no longer referenced by ANY surviving session's ancestry.
				const orphanSegRows = db.prepare(`
					SELECT s.segment_id
					FROM segments s
					WHERE NOT EXISTS (
						SELECT 1
						FROM sessions sess
						JOIN segment_paths sp ON sp.segment_id = sess.head_segment_id
						WHERE sp.member_id = s.segment_id
					)
				`).all()
				const orphanSegIds = orphanSegRows.map((r) => Number(r.segment_id)).filter(Number.isFinite)

				if (orphanSegIds.length > 0) {
					const segJson = JSON.stringify(orphanSegIds)

					const hasCold = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'cold_segments'`).get() !== undefined
					if (hasCold) {
						for (const row of db.prepare(`SELECT archive FROM cold_segments WHERE segment_id IN (SELECT value FROM json_each(?))`).all(segJson)) {
							if (typeof row?.archive === 'string' && row.archive !== '') coldArchivesToRemove.push(row.archive)
						}
						db.prepare(`DELETE FROM cold_segments WHERE segment_id IN (SELECT value FROM json_each(?))`).run(segJson)
					}

					// Clean every derived table registered in `derivations` (e.g. `llm_calls`).
					const hasDerivations = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'derivations'`).get() !== undefined
					if (hasDerivations) {
						for (const d of db.prepare(`SELECT name FROM derivations`).all()) {
							const tbl = d?.name
							if (typeof tbl !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(tbl)) continue
							const tblExists = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?`).get(tbl) !== undefined
							if (!tblExists) continue
							db.prepare(`DELETE FROM "${tbl}" WHERE segment_id IN (SELECT value FROM json_each(?))`).run(segJson)
						}
					}

					for (const trig of triggers) {
						db.exec(`DROP TRIGGER IF EXISTS "${trig.name}"`)
					}

					db.prepare(`DELETE FROM events WHERE segment_id IN (SELECT value FROM json_each(?))`).run(segJson)
					// Official v3.sql has PRIMARY KEY(segment_id, member_id) WITHOUT ROWID and no `member_id` index;
					// under normal ancestry invariants `member_id IN (orphan)` is a subset of `segment_id IN (orphan)`.
					db.prepare(`DELETE FROM segment_paths WHERE segment_id IN (SELECT value FROM json_each(?))`).run(segJson)

					// Delete segments leaf-first so `parent_id REFERENCES segments(segment_id)` always holds.
					let remaining = orphanSegIds.slice()
					while (remaining.length > 0) {
						const remJson = JSON.stringify(remaining)
						const leafRows = db.prepare(`
							SELECT s.segment_id FROM segments s
							WHERE s.segment_id IN (SELECT value FROM json_each(?))
							  AND NOT EXISTS (SELECT 1 FROM segments c WHERE c.parent_id = s.segment_id)
						`).all(remJson)
						if (leafRows.length === 0) break
						const leafIds = leafRows.map((r) => Number(r.segment_id))
						const leafJson = JSON.stringify(leafIds)
						db.prepare(`DELETE FROM segments WHERE segment_id IN (SELECT value FROM json_each(?))`).run(leafJson)
						removedSegmentsCount += leafIds.length
						const leafSet = new Set(leafIds)
						remaining = remaining.filter((id) => !leafSet.has(id))
					}

					for (const trig of triggers) db.exec(trig.sql)
				}
			}
			db.exec('COMMIT')
		} catch (error) {
			try { db.exec('ROLLBACK') } catch {}
			throw error
		}
	}

	try {
		if (typeof sqlite.afterCompaction === 'function') {
			await sqlite.afterCompaction(runSyncTx)
		} else {
			runSyncTx()
		}
	} catch (error) {
		await restoreStagedMarkers()
		if (isSqliteBusyError(error)) {
			const busy = new Error('数据库正忙或被另一实例占用，请稍后重试。')
			busy.code = 'sqlite-busy'
			throw busy
		}
		throw error
	}

	// Step 3: Post-commit non-blocking cleanup.
	const warnings = []
	const warnResidual = (sessionId, message) => {
		const w = { sessionId, kind: 'residual-file', message }
		warnings.push(w)
		try { ctx.logger?.warn?.(`dsh-session-studio: ${message}`) } catch {}
	}

	const stagedById = new Map(stagedMarkers.map((m) => [m.id, m]))
	for (const id of sessionIds) {
		persist.publishedRoutes?.delete?.(id)
		const staged = stagedById.get(id)
		if (staged !== undefined) {
			try {
				await removeIfPresent(staged.staging)
			} catch (error) {
				warnResidual(id, `清理临时路由标记失败：${staged.staging} (${String(error?.message ?? error)})`)
			}
		}
		// Re-check for any late `.json` marker recreated by a slow-path `publish()` that landed after COMMIT.
		if (segDir !== undefined) {
			const marker = markerPathFor(persist, segDir, id)
			if (marker.startsWith(segDir + '/') || marker.startsWith(segDir + '\\')) {
				try {
					if (await removeIfPresent(marker)) {
						persist.publishedRoutes?.delete?.(id)
					}
				} catch (error) {
					warnResidual(id, `清理晚到路由标记失败：${marker} (${String(error?.message ?? error)})`)
				}
			}
		}
	}

	let removedColdFiles = 0
	if (coldArchivesToRemove.length > 0 && typeof sqlite.archiveDirectory === 'string') {
		const archiveRoot = resolve(sqlite.archiveDirectory)
		for (const name of coldArchivesToRemove) {
			const fileName = name.endsWith('.jsonl.zst') ? name : `${name}.jsonl.zst`
			const full = resolve(archiveRoot, fileName)
			if (!(full.startsWith(archiveRoot + '/') || full.startsWith(archiveRoot + '\\'))) continue
			try {
				if (await removeIfPresent(full)) removedColdFiles++
			} catch (error) {
				warnResidual(deletedIds[0] ?? sessionIds[0], `清理冷归档文件失败：${full} (${String(error?.message ?? error)})`)
			}
		}
	}

	const deletedSet = new Set(deletedIds)
	for (const id of sessionIds) {
		out.set(id, {
			removedRows: deletedSet.has(id) ? 1 : 0,
			removedSegments: deletedSet.has(id) ? removedSegmentsCount : 0,
			removedColdFiles: deletedSet.has(id) ? removedColdFiles : 0,
			warnings: warnings.filter((w) => w.sessionId === id),
		})
	}
	return out
}

/**
 * Locate the host's projection-cache KV table when available (`dsh-storage-domain`).
 *
 * Both DSH 0.2.x and 0.3.x enqueue `session/disposed` cache flushes synchronously
 * onto this table's FIFO domain write chain. Calling `table.delete(id)` or
 * `table.deleteMany(ids)` immediately after eviction runs strictly AFTER the
 * dispose flush, eliminating both the blind 300 ms sleep and the in-memory table leak.
 *
 * @param ctx - the plugin context.
 * @returns the projection-cache table handle, or undefined when unavailable.
 */
function projectionCacheTable(ctx) {
	try {
		const fromService = ctx.get('sessionProjectionCache')?.table
		if (typeof fromService?.delete === 'function') return fromService
	} catch {
		// Service absent or uninitialized.
	}
	try {
		const fromDomain = ctx.get('storageDomain')?.get?.('session_projcache')?.table?.('sessions')
		if (typeof fromDomain?.delete === 'function') return fromDomain
	} catch {
		// Domain absent or closed.
	}
	return undefined
}

/**
 * Create a lazy, self-healing in-memory index of persisted session headers,
 * subagent parent->children lineage, and session directory paths.
 *
 * Session headers (`id`, `origin`, `parentSession`, `cwd`, `createdAt`) are
 * immutable after creation. Keeping this tiny index avoids re-decompressing
 * every `.jsonl.zstd` file on disk on every delete / cascade / orphan sweep.
 * Out-of-band disk changes are detected via a fast directory-name scan (~1-2 ms,
 * zero zstd reads), so the index never drifts from disk.
 *
 * @param ctx - the plugin context.
 * @returns the corpus index attached to `ctx`.
 */
function createCorpusIndex(ctx) {
	const index = {
		home: dshHome(),
		initialized: false,
		headersById: new Map(),
		snapshotById: new Map(),
		dirById: new Map(),
		childrenByParent: new Map(),
		add(snapshotOrHeader, dir) {
			const header = snapshotOrHeader?.header ?? snapshotOrHeader
			const id = header?.id
			if (typeof id !== 'string' || id === '') return
			const prev = index.headersById.get(id)
			if (prev?.parentSession && prev.parentSession !== header.parentSession) {
				index.childrenByParent.get(prev.parentSession)?.delete(id)
			}
			index.headersById.set(id, header)
			if (snapshotOrHeader?.header !== undefined) index.snapshotById.set(id, snapshotOrHeader)
			else if (!index.snapshotById.has(id)) index.snapshotById.set(id, { header })
			const resolvedDir = typeof dir === 'string' && dir !== ''
				? dir
				: typeof snapshotOrHeader?.location?.path === 'string'
					? dirname(snapshotOrHeader.location.path)
					: undefined
			if (resolvedDir !== undefined) index.dirById.set(id, resolvedDir)
			if (isChildOrigin(header.origin) && typeof header.parentSession === 'string') {
				let set = index.childrenByParent.get(header.parentSession)
				if (set === undefined) {
					set = new Set()
					index.childrenByParent.set(header.parentSession, set)
				}
				set.add(id)
			}
		},
		remove(id) {
			const hdr = index.headersById.get(id)
			if (hdr?.parentSession) {
				const set = index.childrenByParent.get(hdr.parentSession)
				if (set !== undefined) {
					set.delete(id)
					if (set.size === 0) index.childrenByParent.delete(hdr.parentSession)
				}
			}
			index.headersById.delete(id)
			index.snapshotById.delete(id)
			index.dirById.delete(id)
		},
		reset() {
			index.home = dshHome()
			index.initialized = false
			index.headersById.clear()
			index.snapshotById.clear()
			index.dirById.clear()
			index.childrenByParent.clear()
		},
		async scanDiskDirs() {
			const root = sessionRoot()
			const found = new Map()
			let projects
			try {
				projects = await readdir(root, { withFileTypes: true })
			} catch (error) {
				if (error?.code === 'ENOENT') return found
				throw error
			}
			const dirs = projects.filter((p) => p.isDirectory() === true)
			await mapLimited(dirs, IO_CONCURRENCY, async (project) => {
				let entries
				try {
					entries = await readdir(join(root, project.name), { withFileTypes: true })
				} catch {
					return
				}
				for (const entry of entries) {
					if (entry.isDirectory() !== true) continue
					found.set(entry.name, join(root, project.name, entry.name))
				}
			})
			return found
		},
		async sync() {
			if (index.home !== dshHome()) index.reset()
			const persist = ctx.get('sessionPersistence')
			if (!index.initialized) {
				const [snapshots, diskDirs] = await Promise.all([
					(async () => {
						try {
							const listed = await persist?.list?.()
							return Array.isArray(listed) ? listed : []
						} catch {
							return []
						}
					})(),
					index.scanDiskDirs().catch(() => new Map()),
				])
				for (const snapshot of snapshots) {
					const hdr = snapshot?.header ?? snapshot
					const id = hdr?.id
					const dir = typeof snapshot?.location?.path === 'string'
						? dirname(snapshot.location.path)
						: (typeof id === 'string' ? diskDirs.get(encodeSegment(id)) : undefined)
					index.add(snapshot, dir)
				}
				index.initialized = true
				return index
			}

			// Fast out-of-band drift check: directory names only (~1-2 ms, zero zstd reads).
			let diskDirs
			try {
				diskDirs = await index.scanDiskDirs()
			} catch {
				return index
			}
			const unknownEncoded = []
			for (const [encodedId, fullDir] of diskDirs) {
				// Update directory path and detect any session created externally on disk.
				if (!index.dirById.has(encodedId)) {
					index.dirById.set(encodedId, fullDir)
					if (!index.headersById.has(encodedId)) unknownEncoded.push(encodedId)
				}
			}
			// Prune JSONL entries whose directory disappeared externally.
			for (const id of [...index.headersById.keys()]) {
				const snap = index.snapshotById.get(id)
				if (isSqliteSnapshot(snap)) continue
				const encoded = encodeSegment(id)
				if (!diskDirs.has(encoded) && ctx.get('sessions')?.get?.(id) === undefined) {
					index.remove(id)
				}
			}
			// Load metadata ONLY for genuinely new out-of-band directories.
			if (unknownEncoded.length > 0 && persist !== undefined) {
				if (typeof persist.stat === 'function') {
					await mapLimited(unknownEncoded, IO_CONCURRENCY, async (id) => {
						try {
							const snap = await persist.stat(id)
							if (snap !== undefined) index.add(snap, diskDirs.get(id))
						} catch {
							// Unreadable or vanished directory: ignore.
						}
					})
				} else {
					try {
						const listed = await persist.list?.()
						if (Array.isArray(listed)) {
							for (const snap of listed) {
								const hdr = snap?.header ?? snap
								const id = hdr?.id
								const dir = typeof snap?.location?.path === 'string'
									? dirname(snap.location.path)
									: (typeof id === 'string' ? diskDirs.get(encodeSegment(id)) : undefined)
								index.add(snap, dir)
							}
						}
					} catch {
						// Ignore storage fault on refresh.
					}
				}
			}
			return index
		},
	}
	return index
}

/** In-process serialization chain for read-modify-write mutations on `state.json`. */
let stateLock = Promise.resolve()
let stateWriteSeq = 0

/**
 * Serialize one read-modify-write critical section on `state.json`.
 *
 * Without serialization, concurrent `annotate` or `settings` requests both read
 * the same snapshot, race on the temp file, and overwrite each other's fields.
 *
 * @param fn - the async critical section.
 * @returns the result of `fn`.
 */
function withStateLock(fn) {
	const run = stateLock.then(fn, fn)
	stateLock = run.then(() => {}, () => {})
	return run
}

/**
 * Grace period for the post-delete re-check of a deleted session's projection
 * cache.
 *
 * The projection-cache service flushes on `session/disposed` asynchronously;
 * measured on the real machine, that flush rewrote a deleted session's cache
 * file 84 ms after the eviction. 300 ms covers the window with margin. The
 * environment override lets test suites that simulate the revival pick a
 * tighter window than production pays per live delete.
 *
 * @returns the milliseconds to wait before the re-check.
 */
function reapWindowMs() {
	const raw = Number(process.env.DSH_SESSION_STUDIO_REAP_MS)
	return Number.isFinite(raw) && raw >= 0 && raw <= 5000 ? raw : 300
}

/**
 * Resolve the harness home.
 *
 * Mirrors the harness's own precedence (explicit override, then `$DSH_HOME`,
 * then `~/.dsh`) without importing a bundled package: a bundle installed into
 * a profile resolves its own dependencies from the profile, so depending on a
 * shipped package would make the plugin fail to load rather than fail loudly.
 *
 * @returns the absolute harness home path.
 */
function dshHome() {
	const fromEnv = process.env.DSH_HOME
	const base = typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv.trim() : join(homedir(), '.dsh')
	return resolve(base)
}

/**
 * Encode a string as one safe path segment, mirroring the persistence
 * backend's own `encodeSegment` so a session directory can be located without
 * asking the backend for a path it does not expose.
 *
 * A session id is an unvalidated branded string, so this neutralizes `.`,
 * `..`, separators, and NUL before any filesystem use.
 *
 * @param raw - the session id to encode.
 * @returns the escaped single path segment.
 */
function encodeSegment(raw) {
	if (raw.length === 0) throw new Error('cannot encode an empty path segment')
	if (raw === '.') return '~002E'
	if (raw === '..') return '~002E~002E'
	let out = ''
	for (let i = 0; i < raw.length; i++) {
		const code = raw.charCodeAt(i)
		const ch = String.fromCharCode(code)
		if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
		else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
	}
	return out
}

/**
 * Reject anything that is not a plausible session id before it reaches a path.
 *
 * The route is browser-reachable, so this is the boundary that keeps a crafted
 * body from escaping the session root. `encodeSegment` already neutralizes
 * traversal, but validating first keeps the intent explicit and cheap.
 *
 * @param value - untrusted candidate from the request body.
 * @returns whether the value is a safe session id.
 */
function isSessionId(value) {
	return typeof value === 'string' && value.length > 0 && value.length <= 256
		&& value !== '.' && value !== '..' && /^[A-Za-z0-9._-]+$/.test(value)
}

/** The root every session directory lives under. */
function sessionRoot() {
	return join(dshHome(), 'sessions')
}

/** The projection-cache file for one session. */
function projectionCachePath(sessionId) {
	return join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
}

/**
 * The per-session snapshot directory kept by the dsh-rewind-plugin, when that
 * plugin is installed.
 *
 * The rewind plugin stores "before-write" workspace file backups under
 * `<dsh home>/rewind-snapshots/<safeSessionId>/` — one directory per session,
 * dedup refs are session-relative, so removing the whole directory is exactly
 * what that plugin's own `clearSession` does. The name on disk is the session
 * id after the rewind plugin's `safeSessionId` (only `[A-Za-z0-9._-]`
 * survive, `.`/`..` collapse to `session`); dsh-session-studio's `isSessionId` admits
 * the same character class, so the plain id reproduces the directory name.
 *
 * Deletion here must be conditional on existence, never on a plugin-version
 * probe: an absent directory is the ordinary case when the rewind plugin is
 * not installed, and a missing directory must never fail the delete.
 */
function rewindSnapshotDir(sessionId) {
	const root = join(dshHome(), 'rewind-snapshots')
	const dir = join(root, sessionId)
	if (!dir.startsWith(root + '/') && !dir.startsWith(root + '\\')) {
		throw badRequest('回退快照路径不合法。')
	}
	return dir
}

/** This plugin's own state directory. */
function stateDir() {
	return join(dshHome(), STATE_DIR_NAME)
}

/**
 * Locate one session's directory by scanning the project directories under the
 * session root.
 *
 * The backend groups sessions as `<root>/--<project-key>--/<encoded-id>`, and
 * neither the project key nor the directory is exposed through a service. The
 * encoded id is therefore matched across the project directories: there are
 * only a handful, and this avoids hard-coding a project key that a moved or
 * renamed project would silently invalidate.
 *
 * @param sessionId - the session to locate.
 * @returns every matching absolute directory (normally zero or one).
 */
async function findSessionDirs(sessionId) {
	const root = sessionRoot()
	const wanted = encodeSegment(sessionId)
	let projects
	try {
		projects = await readdir(root, { withFileTypes: true })
	} catch (error) {
		if (error?.code === 'ENOENT') return []
		throw error
	}
	const projectDirs = projects.filter((project) => project.isDirectory() === true)
	const checks = await Promise.all(projectDirs.map(async (project) => {
		const candidate = join(root, project.name, wanted)
		try {
			return (await stat(candidate)).isDirectory() ? candidate : undefined
		} catch {
			// Absent in this project directory is the ordinary case.
			return undefined
		}
	}))
	return checks.filter((dir) => dir !== undefined)
}

/**
 * Compute the byte size of one file or directory tree without following symlinks.
 *
 * Read-only best-effort helper for the pre-delete impact preview: missing paths
 * or permission errors simply return 0 rather than failing the preview.
 *
 * @param targetPath - absolute file or directory path.
 * @param depth - remaining recursion depth guard.
 * @returns total bytes on disk.
 */
async function pathSizeBytes(targetPath, depth = 16) {
	if (depth < 0) return 0
	let info
	try {
		info = await lstat(targetPath)
	} catch {
		return 0
	}
	if (info.isSymbolicLink()) return 0
	if (info.isFile()) return info.size
	if (!info.isDirectory()) return 0
	let entries
	try {
		entries = await readdir(targetPath, { withFileTypes: true })
	} catch {
		return 0
	}
	let total = 0
	for (const entry of entries) {
		total += await pathSizeBytes(join(targetPath, entry.name), depth - 1)
	}
	return total
}

/**
 * Inspect what deleting a session would affect, without mutating anything.
 *
 * Drives the confirmation dialog's pre-delete preview: whether the session is
 * currently running, how many subagent descendants would be cascaded (and how
 * many of those are running and therefore skipped), and how many bytes of logs,
 * projection cache, and rewind snapshots would be reclaimed.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to inspect.
 * @returns the read-only impact summary.
 */
async function inspectSession(ctx, sessionId) {
	const index = ctx?.[CORPUS_INDEX_KEY]
	if (typeof index?.sync === 'function') await index.sync()
	const [activity, children, sqliteSizes] = await Promise.all([
		sessionActivity(ctx, sessionId),
		findSubagentDescendants(ctx, sessionId),
		readSqliteSessionSizes(ctx),
	])
	const running = activity.length > 0

	let logBytes = 0
	let cacheBytes = 0
	let snapshotBytes = 0

	const accumulate = async (id) => {
		const dirs = await findSessionDirs(id)
		if (dirs.length > 0) {
			for (const dir of dirs) logBytes += await pathSizeBytes(dir)
		} else if (sqliteSizes.has(id)) {
			logBytes += sqliteSizes.get(id)
		}
		cacheBytes += await pathSizeBytes(projectionCachePath(id))
		snapshotBytes += await pathSizeBytes(rewindSnapshotDir(id))
	}

	await accumulate(sessionId)

	let runningCascadeCount = 0
	await mapLimited(children, IO_CONCURRENCY, async (child) => {
		const childActivity = await sessionActivity(ctx, child)
		if (childActivity.length > 0) {
			runningCascadeCount++
			return
		}
		await accumulate(child)
	})

	return {
		sessionId,
		running,
		cascadeCount: children.length,
		runningCascadeCount,
		logBytes,
		cacheBytes,
		snapshotBytes,
		totalBytes: logBytes + cacheBytes + snapshotBytes,
	}
}

/**
 * Test whether a path exists.
 *
 * @param path - absolute path to test.
 * @returns whether it exists.
 */
async function exists(path) {
	try {
		await stat(path)
		return true
	} catch {
		return false
	}
}

/**
 * Wait for a moment.
 *
 * @param ms - milliseconds to wait; a non-positive wait returns immediately.
 * @returns resolves after the delay.
 */
function sleep(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve()
	return new Promise((done) => setTimeout(done, ms))
}

/**
 * Remove one path if it exists.
 *
 * @param path - absolute path to remove.
 * @returns whether anything was removed.
 */
async function removeIfPresent(path) {
	if (!(await exists(path))) return false
	await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
	return true
}

/**
 * This plugin's own state file, holding user preferences (e.g. sidebar workspace
 * auto-ordering toggle). Never stored inside a session log.
 *
 * @returns the absolute state file path.
 */
function statePath() {
	return join(stateDir(), 'state.json')
}

/** The state shape when nothing has been stored yet. */
function emptyState() {
	return { version: 2, settings: { workspaceAutoOrder: true } }
}

/**
 * Read this plugin's state, tolerating absence, legacy v1 files, and corruption.
 *
 * @returns the normalized state object.
 */
async function readState() {
	const path = statePath()
	const cacheKey = Symbol.for('dsh-session-studio.stateCache')
	const cache = globalThis[cacheKey]
	let st
	try {
		st = await stat(path)
	} catch {
		return emptyState()
	}
	if (cache !== undefined && cache.path === path
		&& st?.mtimeMs !== undefined && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
		return {
			version: 2,
			settings: { ...cache.state.settings },
		}
	}
	let parsed
	try {
		parsed = JSON.parse(await readFile(path, 'utf8'))
	} catch {
		return emptyState()
	}
	const base = emptyState()
	if (typeof parsed !== 'object' || parsed === null) return base
	const normalized = {
		version: 2,
		settings: {
			workspaceAutoOrder: parsed?.settings?.workspaceAutoOrder !== false,
		},
	}
	if (st?.mtimeMs !== undefined && st?.size !== undefined) {
		globalThis[cacheKey] = {
			path,
			mtimeMs: st.mtimeMs,
			size: st.size,
			state: {
				version: 2,
				settings: { ...normalized.settings },
			},
		}
	}
	return normalized
}

/**
 * Write this plugin's state atomically.
 *
 * @param state - the state to persist.
 */
async function writeState(state) {
	await mkdir(stateDir(), { recursive: true })
	const target = statePath()
	const temporary = `${target}.${process.pid}.${++stateWriteSeq}.tmp`
	await writeFile(temporary, JSON.stringify(state, null, '\t'), 'utf8')
	await rename(temporary, target)
	const cacheKey = Symbol.for('dsh-session-studio.stateCache')
	try {
		const st = await stat(target)
		globalThis[cacheKey] = {
			path: target,
			mtimeMs: st.mtimeMs,
			size: st.size,
			state: {
				version: 2,
				settings: { ...state.settings },
			},
		}
	} catch {
		delete globalThis[cacheKey]
	}
}

/**
 * Destroy one session's durable bytes by delegating to the unified batch
 * pipeline (`destroyBatch`), eliminating drift between single and batch paths.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to destroy.
 * @returns what was removed, for the response and the tests.
 */
async function destroySession(ctx, sessionId) {
	const out = await destroyBatch(ctx, [sessionId])
	const res = out.get(sessionId)
	if (res?.error !== undefined) throw res.error
	return res
}

/**
 * Ask the composed activity providers what still runs for a session.
 *
 * This reuses the harness's own admission seam — the waterfall that already
 * gates archiving — so a running turn, a background job, a running subagent,
 * and an active reminder all count. Deleting a session underneath running work
 * risks corrupting its log, so this is the guard.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to inspect.
 * @returns the reported activity families, or an empty list when none answer.
 */
async function sessionActivity(ctx, sessionId) {
	const fallback = () => {
		try {
			const agents = ctx.get('agents')
			return agents?.get?.(sessionId)?.status === 'running' ? [{ kind: 'turn', items: [] }] : []
		} catch {
			return []
		}
	}
	try {
		const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
		return Array.isArray(activity) ? activity : []
	} catch {
		// A composition without providers, or an older harness: the Agent
		// registry's own running flag still holds the guard.
		return fallback()
	}
}

/**
 * Take a session out of the Host's live store, which is what actually removes
 * its row.
 *
 * WHY THIS IS THE FIX. The sidebar renders every view from ONE catalog, filtered
 * by the archive set (`dsh-client-ui-workspace/lib/client.js:357-367`):
 *
 *     case "default": return !archived.has(session.id)   // archived => hidden
 *     case "only":    return  archived.has(session.id)   // archived => SHOWN
 *
 * A single id cannot satisfy both filters, so an archived session is not hidden
 * — it is RELOCATED into the archived view. That is exactly what the user saw:
 * deleting moved the row instead of removing it, and deleting from the archived
 * view changed nothing. The row leaves both views only when the id leaves the
 * CATALOG entirely.
 *
 * The catalog is `persisted ∪ live` (`dsh-session-query/lib/index.js:95-116`),
 * and the live contribution wins by id, so deleting files is not enough while
 * the Host still holds the session: it is re-listed on every pull. The session
 * must leave the `SessionStore`.
 *
 * `SessionStore` exposes the two methods that do it. They are not in the service
 * directory, but they are public (no `#`), and they are the harness's own
 * removal path:
 *
 *     liveEntryFor(session)  -> the store entry, or throws when not live
 *     detachEntered(entry)   -> store.delete(entry.id), then emitDisposed(entry)
 *
 * `detachEntered` is the ONLY place `this.store.delete` is called in the whole
 * codebase, and `emitDisposed` fires `session/disposed` — which the Session
 * Controller already relays to the browser as `api-session/removed`. Driving
 * these two therefore evicts the session AND tells the client, through the
 * harness's own path rather than a hand-rolled event.
 *
 * Ordering matters. `detachEntered` emits `session/disposed`, and a dispose-time
 * flush can rewrite the log the caller is about to delete, so the session is
 * flushed FIRST and the files are removed AFTER the eviction — never the other
 * way round.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to evict.
 * @returns a description of what happened, for the response and the tests.
 */
async function evictFromLiveStore(ctx, sessionId) {
	const store = ctx.get('sessions')
	if (store === undefined || store === null) return { evicted: false, reason: 'no-store' }
	const session = store.get?.(sessionId)
	if (session === undefined) return { evicted: false, reason: 'not-live' }
	if (typeof store.liveEntryFor !== 'function' || typeof store.detachEntered !== 'function') {
		return { evicted: false, reason: 'no-eviction-api' }
	}

	// Commit anything the session still has buffered, BEFORE the store entry
	// goes. A dispose-time flush after the files are removed can recreate the
	// log directory, which is how a "deleted" session comes back.
	let flushed = false
	try {
		if (typeof store.flush === 'function') {
			await store.flush(session)
			flushed = true
		}
	} catch {
		// A session with nothing to flush, or no durability listener: the
		// eviction below is still correct.
	}

	try {
		const entry = store.liveEntryFor(session)
		store.detachEntered(entry)
		return { evicted: true, flushed, reason: 'detached' }
	} catch (error) {
		// `liveEntryFor` throws when the session is not actually live, and
		// `detachEntered` returns early if the entry was already replaced. Both
		// mean there is nothing to evict, not that the delete should fail.
		return { evicted: false, flushed, reason: String(error?.message ?? error) }
	}
}


/**
 * Release every registry reference a deleted session still holds.
 *
 * These go through the registry's public methods rather than editing
 * `workspace.json`: the registry owns an in-memory cache and a serialized
 * write chain, so a direct file write would be overwritten by its next
 * mutation and would bypass its pending-mutation bookkeeping. Dropping an id
 * from any of these sets cannot introduce an unknown referent, so all of them
 * are safe on a session that is already gone.
 *
 * The archive set IS released, which is the opposite of what an earlier version
 * of this file did. Leaving an id in the archive set does not hide anything: the
 * sidebar renders the archived view from the same catalog filtered by
 * `archived.has(id)` (`case "only"`), so a leftover id shows a row in the
 * archived view forever — the "点击删除归档也没用" symptom. Removing the session
 * from the CATALOG is what removes the row; these sets only decide which view
 * would show it, so every reference is dropped.
 *
 * Workspace *membership* must be detached explicitly. An earlier version of
 * this file assumed otherwise, on the strength of the registry's own filter
 * ("Every entity's `sessionIds` getter is already filtered by the
 * startup/live canonical-cwd header index"). That filter is real but it is
 * not self-healing: `sessionPath(id)` reads `this.sessionPaths`, an index
 * built from `listStoredHeaders()` at startup and only extended for sessions
 * that are attached while running. A session deleted after startup keeps its
 * stale entry, so it stays a member forever, and the sidebar keeps rendering a
 * row for a conversation that no longer exists. `reportFilteredCandidates()`
 * only logs a warning for such ids; it does not prune them. Only a restart
 * rebuilds the index and makes the ghost vanish.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the deleted session.
 * @returns the names of the steps that succeeded.
 */
async function releaseRegistryReferences(ctx, sessionId) {
	const registry = ctx.get('workspaceRegistry')
	if (registry === undefined || registry === null) return []
	const released = []
	const tasks = []
	// BOTH sets are released. The archive set is not a hiding place: the sidebar
	// renders the archived view from the same catalog filtered by
	// `archived.has(id)` (`case "only"`), so leaving an id there leaves a row in
	// the archived view forever — the "点击删除归档也没用" symptom. Removing the
	// session from the CATALOG is what removes the row; these sets only decide
	// which view would show it.
	for (const method of ['unarchiveSession', 'unpinSession']) {
		if (typeof registry[method] !== 'function') continue
		tasks.push(
			Promise.resolve()
				.then(() => registry[method](sessionId))
				.then(() => { released.push(method) }, () => {
					// Not archived / not pinned / unknown: nothing to release.
				}),
		)
	}

	// Detach from every Workspace that lists the session. On real DSH
	// WorkspaceEntity instances, `record.sessionIds` is the unfiltered durable
	// membership array in memory, so we skip all unrelated workspaces in O(1)
	// without queuing no-op writes. Minimal mocks without `record.sessionIds`
	// fall through and still get detached unconditionally.
	for (const workspace of registry.list?.() ?? []) {
		if (typeof workspace.detachSession !== 'function') continue
		if (Array.isArray(workspace.record?.sessionIds) && !workspace.record.sessionIds.includes(sessionId)) continue
		tasks.push(
			Promise.resolve()
				.then(() => workspace.detachSession(sessionId))
				.then(() => { released.push('detachSession') }, () => {
					// Not a member, or the write chain refused: nothing to detach.
				}),
		)
	}
	await Promise.all(tasks)
	// Clear `workspaceRegistry.headers` cache so `sessionKnown(id)` stops returning
	// stale true positives after deletion (DSH 0.4.x).
	try {
		if (typeof registry.headers?.delete === 'function') registry.headers.delete(sessionId)
	} catch {
		// Optional internal map.
	}
	return released
}

/**
 * Check whether a session is still held in this process's memory.
 *
 * This is the property that decides whether the sidebar row can leave: the Host
 * catalog is `persisted ∪ live` (`dsh-session-query/lib/index.js:95-116`), and
 * the live contribution wins, so an attached session is listed on every pull
 * even with no files on disk.
 *
 * Two stores can hold it and they are not the same set. `ctx.sessions` is the
 * SessionStore itself and can hold a session that has no Agent (for example one
 * attached only to serve a follower). `ctx.agents` holds a subset. Checking only
 * the Agent registry would therefore under-report, and the user would be told
 * "done" while a row survives. Both are consulted; either one means live.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to test.
 * @returns whether this process still holds the session.
 */
function isLive(ctx, sessionId) {
	try {
		if (ctx.get('sessions')?.get?.(sessionId) !== undefined) return true
	} catch {
		// No session store in this composition: fall through to the agent check.
	}
	try {
		return ctx.get('agents')?.get?.(sessionId) !== undefined
	} catch {
		return false
	}
}

/**
 * Read one session's durable header, live-first.
 *
 * Two sources, because a session may be only one of them:
 *
 * - `ctx.sessions.get(id).header` — the live in-memory header (a public field on
 *   the Session, not a getter).
 * - `ctx.sessionPersistence.list()` — snapshots shaped
 *   `{ header, revision, sizeBytes }`, which is exactly how the workspace
 *   registry builds its own index (`dsh-workspace/lib/index.js:893`).
 *
 * `header.origin === 'subagent'` is the marker that matters. The sidebar hides
 * every subagent row (`sessionVisible` returns false for it), and better-sidebar
 * creates each Side Chat thread as a durable subagent child — `origin:
 * 'subagent'`, parent set, title prefixed `Side: `
 * (dsh-better-sidebar/src/sidechat-routes.ts:309-313). Deleting such a session
 * leaves the Side Chat tab orphaned, so it must be refused even though the
 * sidebar offers no menu row for it.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to inspect.
 * @returns the header, or undefined when neither source has it.
 */
async function sessionHeader(ctx, sessionId) {
	try {
		const live = ctx.get('sessions')?.get?.(sessionId)
		if (live?.header !== undefined) return live.header
	} catch {
		// No session store: fall through to index / persistence.
	}
	const index = ctx?.[Symbol.for('dsh-session-studio.corpusIndex')]
	if (index?.initialized === true && index.home === dshHome()) {
		const cached = index.headersById?.get?.(sessionId)
		if (cached !== undefined) return cached
		return undefined
	}
	const persistence = ctx.get('sessionPersistence')
	if (typeof persistence?.stat === 'function') {
		try {
			const snap = await persistence.stat(sessionId)
			const header = snap?.header ?? snap
			return header?.id === sessionId ? header : undefined
		} catch {
			return undefined
		}
	}
	try {
		const snapshots = await persistence?.list?.()
		if (!Array.isArray(snapshots)) return undefined
		for (const snapshot of snapshots) {
			// Tolerate both shapes: the documented `{ header }` snapshot and a
			// bare header, which is what an older backend returned.
			const header = snapshot?.header ?? snapshot
			if (header?.id === sessionId) return header
		}
		return undefined
	} catch {
		// A storage fault must not be read as "not a subagent": the guard below
		// only refuses on a POSITIVE match, so an unreadable header deletes.
		return undefined
	}
}

/**
 * Refuse to delete a subagent-origin session, which includes every Side Chat
 * thread.
 *
 * The sidebar never renders a row for one of these, so the user cannot normally
 * reach this plugin's menu on them — but the route is reachable directly, and a
 * guard that only exists in the UI is not a guard. Refusing here keeps a Side
 * Chat tab from being orphaned, which is the concrete harm: better-sidebar
 * resolves those tabs by session id, so removing the session leaves a tab that
 * can never load.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to check.
 * @throws with code `subagent-session` when the session is subagent-origin.
 */
async function refuseSubagent(ctx, sessionId) {
	const header = await sessionHeader(ctx, sessionId)
	if (!isChildOrigin(header?.origin)) return
	const parent = typeof header.parentSession === 'string' ? header.parentSession : undefined

	// If the parent ancestor is already gone from persistence & live stores,
	// this child is an orphan and may be deleted directly.
	if (parent !== undefined) {
		let cur = header
		const seen = new Set()
		let hasSurvivingParent = false
		while (typeof cur?.parentSession === 'string') {
			if (seen.has(cur.id)) break
			seen.add(cur.id)
			const p = await sessionHeader(ctx, cur.parentSession)
			if (p === undefined) {
				hasSurvivingParent = false
				break
			}
			hasSurvivingParent = true
			if (!isChildOrigin(p.origin)) break
			cur = p
		}
		if (!hasSurvivingParent) return
	}

	const label = header.origin === 'side' ? '侧边对话（side）' : '子代理（subagent）'
	const error = new Error(
		`这是一个${label}会话，不能直接删除。`
		+ (parent === undefined ? '' : '它属于会话 ' + parent + '；')
		+ '删除会让侧边对话标签页或父会话残留一个打不开的孤儿。请改为删除它的父会话。',
	)
	error.code = 'subagent-session'
	error.parentSession = parent
	throw error
}

/**
 * Announce a trashed session the way the Session Controller does.
 *
 * The Client drops a Session row from its catalog through the
 * `api-session/removed` relay (`dsh-api-session-controller` client.js:3618 ->
 * `handleSessionRemoved` -> a `remove` mutation, which `projectList()` then
 * projects out), so emitting the event is the right way to tell the browser.
 *
 * It is necessary but not sufficient on its own: the Host re-adds the row on
 * the next pull whenever the session is still LIVE in the `SessionStore`,
 * because the catalog is `persisted ∪ live` and the live contribution wins by
 * id. That is why `destroySession` evicts before it removes anything, and why
 * this relay is the second half of a pair rather than the fix by itself.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the deleted session.
 * @returns whether the relay was emitted.
 */
function announceRemoval(ctx, sessionId) {
	try {
		ctx.emit('api-session/removed', sessionId)
		return true
	} catch {
		// An older harness without the event still gets the filesystem delete;
		// its sidebar just needs a reconnect to catch up.
		return false
	}
}

/**
 * Find every stored session whose `parentSession` chain starts at one session.
 *
 * WHY THE DISK, NOT THE CATALOG. `subagents.listDescendants` is driven by the
 * parent log's own `subagentCatalog` projection, which only records children
 * the parent actually spawned in this lineage. A child whose catalog entry was
 * never written, or whose parent log has already been moved to the trash, is
 * invisible to it — and those are exactly the children that get orphaned. The
 * persistence listing carries every stored header, including each child's own
 * `parentSession`, so walking it finds them all.
 *
 * `listDescendants` is still consulted first because it is the supported API and
 * it knows about children that have no directory yet.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the root session.
 * @returns the descendant ids, parents before children.
 */
async function findSubagentDescendants(ctx, sessionId) {
	const found = []
	const seen = new Set()
	const queue = [sessionId]
	const push = (id) => {
		if (typeof id !== 'string' || id === '' || id === sessionId || seen.has(id)) return false
		seen.add(id)
		found.push(id)
		queue.push(id)
		return true
	}

	// Never invoke `subagents.listDescendants` on a cold session: it calls
	// `sessionQuery.observeSession`, which decompresses & replays the entire
	// multi-megabyte conversation log just to throw it away. For a LIVE parent,
	// read its in-memory `subagentCatalog` directly (zero disk I/O).
	try {
		const live = ctx.get('sessions')?.get?.(sessionId)
		if (live !== undefined) {
			const catalog = ctx.get('sessionProjections')?.snapshot?.(live)?.values?.subagentCatalog
				?? live.readonlyView?.()?.getStates?.()?.states?.subagentCatalog
			if (Array.isArray(catalog)) {
				for (const entry of catalog) push(entry?.id ?? entry?.sessionId)
			}
		}
	} catch {
		// Projection seam absent; header lineage + live store below still find every child.
	}

	// Build O(1) parent->children lookup from the warm corpus index (or a single
	// persistence listing when running without an attached index).
	const index = ctx?.[Symbol.for('dsh-session-studio.corpusIndex')]
	let persistedByParent
	if (index?.initialized === true && index.home === dshHome()) {
		persistedByParent = index.childrenByParent
	} else {
		persistedByParent = new Map()
		try {
			const listed = await ctx.get('sessionPersistence')?.list?.()
			if (Array.isArray(listed)) {
				for (const snapshot of listed) {
					const header = snapshot?.header ?? snapshot
					if (!isChildOrigin(header?.origin) || typeof header.parentSession !== 'string') continue
					let set = persistedByParent.get(header.parentSession)
					if (set === undefined) {
						set = new Set()
						persistedByParent.set(header.parentSession, set)
					}
					set.add(header.id)
				}
			}
		} catch {
			// Storage fault: fall back to live store only.
		}
	}

	// Overlay live in-memory child sessions (captures unmaterialized children with no directory yet).
	const liveByParent = new Map()
	try {
		for (const liveSession of ctx.get('sessions')?.list?.() ?? []) {
			const header = liveSession?.header
			if (!isChildOrigin(header?.origin) || typeof header.parentSession !== 'string') continue
			let set = liveByParent.get(header.parentSession)
			if (set === undefined) {
				set = new Set()
				liveByParent.set(header.parentSession, set)
			}
			set.add(header.id)
		}
	} catch {
		// No live session store.
	}

	// Single-pass BFS over the O(1) adjacency maps (parents before children).
	let head = 0
	while (head < queue.length && found.length < 512) {
		const parentId = queue[head++]
		const persistedKids = persistedByParent.get(parentId)
		if (persistedKids !== undefined) {
			for (const cid of persistedKids) {
				push(cid)
				if (found.length >= 512) break
			}
		}
		if (found.length >= 512) break
		const liveKids = liveByParent.get(parentId)
		if (liveKids !== undefined) {
			for (const cid of liveKids) {
				push(cid)
				if (found.length >= 512) break
			}
		}
	}
	return found
}

/**
 * Destroy one session's durable bytes, along with every subagent session under it.
 *
 * The cascade is the fix for the real gap: deleting a parent used to leave each
 * child's log directory and projection cache on disk forever, and those orphans
 * are unreachable through the UI — the sidebar never renders a subagent row, and
 * this plugin refuses to delete one directly. The only moment a child can be
 * reclaimed is while its parent is being removed, so it happens here.
 *
 * A child that fails to delete does not fail the parent's delete: the user asked
 * to remove one session, and reporting failure because an already-broken child
 * could not be removed would be worse than reporting the partial result.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to destroy.
 * @returns the parent's result plus what happened to each child.
 */
/**
 * Compute parent->child depth for a list of descendant ids rooted at `rootId`
 * so eviction and JSONL deletion always execute strictly deepest-first.
 */
async function computeDescendantDepths(ctx, rootId, childIds) {
	const depths = new Map()
	depths.set(rootId, 0)
	const remaining = new Set(childIds)
	const index = ctx?.[Symbol.for('dsh-session-studio.corpusIndex')]
	const parentOf = new Map()
	for (const cid of childIds) {
		const hdr = ctx.get('sessions')?.get?.(cid)?.header ?? index?.headersById?.get?.(cid)
		if (typeof hdr?.parentSession === 'string') parentOf.set(cid, hdr.parentSession)
	}
	let changed = true
	while (remaining.size > 0 && changed) {
		changed = false
		for (const cid of [...remaining]) {
			const pid = parentOf.get(cid)
			if (pid !== undefined && depths.has(pid)) {
				depths.set(cid, depths.get(pid) + 1)
				remaining.delete(cid)
				changed = true
			}
		}
	}
	// Fallback for any child discovered via subagentCatalog without a parentSession link.
	for (const cid of remaining) depths.set(cid, 1)
	return depths
}

async function purgeSession(ctx, sessionId) {
	const index = ctx?.[Symbol.for('dsh-session-studio.corpusIndex')]
	if (typeof index?.sync === 'function') await index.sync()

	const activity = await sessionActivity(ctx, sessionId)
	if (activity.length > 0) {
		const error = new Error('这个会话仍在运行，无法删除。请先停止它。')
		error.code = 'session-running'
		error.activity = activity
		throw error
	}

	// Refuse a child-origin session (subagent or native side chat) when its
	// parent ancestor is still alive. Orphans whose parent is gone may be deleted.
	await refuseSubagent(ctx, sessionId)

	// Collect the descendants BEFORE the parent is evicted: the in-memory
	// projection is gone once the parent leaves the store.
	const children = await findSubagentDescendants(ctx, sessionId)

	if (children.length === 0) {
		const result = await destroySession(ctx, sessionId)
		return { ...result, cascaded: [] }
	}

	// Gate all children concurrently before touching any durable state.
	const childStates = await Promise.all(children.map(async (child) => {
		try {
			const childActivity = await sessionActivity(ctx, child)
			if (childActivity.length > 0) return { child, running: true }
			return { child, running: false }
		} catch (error) {
			return { child, error }
		}
	}))

	const idleChildren = childStates.filter((s) => !s.running && s.error === undefined).map((s) => s.child)
	const depths = await computeDescendantDepths(ctx, sessionId, idleChildren)

	// Run parent + all idle children through the SINGLE unified pipeline:
	// - Evict & delete JSONL strictly deepest-first (`depth` DESC)
	// - Merge parent + all idle SQLite children into ONE atomic SQLite transaction
	const batchOut = await destroyBatch(ctx, [sessionId, ...idleChildren], {
		depths,
		cascadeIds: new Set(idleChildren),
	})

	const parentOutcome = batchOut.get(sessionId)
	if (parentOutcome?.error !== undefined) throw parentOutcome.error

	const cascaded = childStates.map((s) => {
		if (s.running) return { sessionId: s.child, removed: false, reason: '这个子会话仍在运行，已跳过它的删除。' }
		if (s.error !== undefined) return { sessionId: s.child, removed: false, reason: String(s.error?.message ?? s.error) }
		const out = batchOut.get(s.child)
		if (out?.error !== undefined) {
			return { sessionId: s.child, removed: false, reason: String(out.error?.message ?? out.error) }
		}
		return {
			sessionId: s.child,
			removed: true,
			removedDirs: out?.removedDirs ?? 0,
			removedSqlite: out?.removedSqlite === true,
			...(Array.isArray(out?.warnings) && out.warnings.length > 0 ? { warnings: out.warnings } : {}),
		}
	})

	return { ...parentOutcome, cascaded }
}

/**
 * Read and validate the request body.
 *
 * @param request - the incoming Fetch request.
 * @returns the validated session id.
 * @throws when the body is absent or the id is not a session id.
 */
async function readSessionId(request) {
	let body
	try {
		body = await request.json()
	} catch {
		const error = new Error('请求体不是合法的 JSON。')
		error.code = 'bad-request'
		throw error
	}
	const sessionId = body?.sessionId
	if (!isSessionId(sessionId)) {
		const error = new Error('请求缺少合法的 sessionId。')
		error.code = 'bad-request'
		throw error
	}
	return sessionId
}

/**
 * Map a thrown error to an HTTP status and a stable response code.
 *
 * @param error - the thrown value.
 * @returns the status and response body.
 */
function failureOf(error) {
	const code = typeof error?.code === 'string' ? error.code : 'purge-failed'
	// 409 for refusals: the request was well-formed, but the session or database
	// state forbids the operation right now.
	const status = code === 'bad-request'
		? 400
		: code === 'session-running'
			|| code === 'subagent-session'
			|| code === 'sqlite-session'
			|| code === 'marker-busy'
			|| code === 'sqlite-busy'
			|| code === 'sqlite-not-ready'
			|| code === 'sqlite-unsupported'
			|| code === 'sqlite-trigger-unknown'
			? 409
			: code === 'session-not-found' ? 404 : 500
	return {
		status,
		body: {
			ok: false,
			code,
			message: String(error?.message ?? error),
			...error?.parentSession === undefined ? {} : { parentSession: error.parentSession },
		},
	}
}

/**
 * Host plugin body: contribute the authenticated routes.
 *
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
	// Attach the lazy in-memory corpus index (header + lineage + directory paths)
	// and keep it updated incrementally when sessions are created in this process.
	const index = createCorpusIndex(ctx)
	try {
		ctx[CORPUS_INDEX_KEY] = index
	} catch {
		// Non-extensible context mock: operations fall back seamlessly.
	}
	if (typeof ctx.on === 'function') {
		ctx.effect(() => ctx.on('session/created', (session) => {
			if (session?.header !== undefined) index.add(session.header)
		}), 'dsh-session-studio: corpus index live updates')
	}

	// Fire-and-forget startup sweep for leftover `*.studio-deleting` markers (delete-only, never restore).
	void cleanupStaleMarkerStaging(ctx)

	ctx.effect(() => ctx.connection.fetch.register({
		path: EXPORT_ZIP_ROUTE,
		methods: ['POST'],
		requestBody: 'buffered',
		fetch: async (request) => {
			try {
				const body = await readBody(request)
				const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter(isSessionId) : []
				if (ids.length === 0) throw badRequest('请求缺少合法的 sessionIds。')
				if (ids.length > MAX_DELETE_MANY) {
					throw badRequest(`单次最多导出 ${MAX_DELETE_MANY} 个会话。`)
				}
				const mode = body?.mode === 'full' ? 'full' : 'qa'
				const titles = typeof body?.titles === 'object' && body.titles !== null ? body.titles : {}
				const frontmatter = body?.frontmatter === true
				const exported = await exportSessions(ctx, ids, { mode, titles, frontmatter })

				const zipEntries = exported.files.map((f) => ({ filename: f.filename, content: f.markdown }))
				if (exported.errors.length > 0) {
					const errLines = exported.errors.map((e) => `${e.sessionId}\t${e.message}`).join('\n') + '\n'
					zipEntries.push({ filename: '_export-errors.txt', content: errLines })
				}
				const zipBytes = buildZipBuffer(zipEntries)

				const d = new Date()
				const pad = (n) => String(n).padStart(2, '0')
				const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
				const failedIds = exported.errors.map((e) => e.sessionId).filter(isSessionId).slice(0, 40)

				return new Response(zipBytes, {
					status: 200,
					headers: {
						'Content-Type': 'application/zip',
						'Content-Disposition': `attachment; filename="deepseek-sessions-${stamp}.zip"`,
						'X-DSH-Export-Failed': failedIds.join(','),
						'X-DSH-Export-Failed-Count': String(exported.errors.length),
					},
				})
			} catch (error) {
				const { status, body } = failureOf(error)
				return Response.json(body, { status })
			}
		},
	}), 'dsh-session-studio: export zip route')

	ctx.effect(() => ctx.connection.fetch.register({
		path: DELETE_ROUTE,
		methods: ['POST'],
		requestBody: 'buffered',
		fetch: async (request) => {
			// Connection admits this request (loopback/Origin fence plus the
			// browser-session cookie) before it reaches here.
			try {
				const sessionId = await readSessionId(request)
				const result = await purgeSession(ctx, sessionId)
				return Response.json({ ok: true, ...result })
			} catch (error) {
				const { status, body } = failureOf(error)
				return Response.json(body, { status })
			}
		},
	}), 'dsh-session-studio: delete route')

	ctx.effect(() => ctx.connection.fetch.register({
		path: API_ROUTE,
		methods: ['POST'],
		requestBody: 'buffered',
		fetch: async (request) => {
			try {
				const body = await readBody(request)
				const action = body?.action
				if (typeof action !== 'string') throw badRequest('请求缺少 action。')
				return Response.json({ ok: true, ...await runAction(ctx, action, body) })
			} catch (error) {
				const { status, body } = failureOf(error)
				return Response.json(body, { status })
			}
		},
	}), 'dsh-session-studio: api route')
}

/**
 * Dispatch one API action.
 *
 * The action set is closed on purpose: a route reachable from the browser must
 * not be a generic filesystem primitive, and an unknown action has to be a
 * loud 400 rather than a silent success.
 *
 * @param ctx - the plugin context.
 * @param action - the requested action.
 * @param body - the validated request body.
 * @returns the action's result.
 */
async function runAction(ctx, action, body) {
	switch (action) {
		case 'list': {
			const [sessions, state, workspaces, snapScan, sqliteStorage] = await Promise.all([
				listSessionsForUi(ctx, { refreshSizes: body?.refresh === true }),
				readState(),
				inspectWorkspaces(ctx),
				scanRewindSnapshots(),
				readSqliteStorageInfo(ctx),
			])
			const storedSet = new Set(sessions.map((s) => s.sessionId))
			for (const row of sessions) {
				row.snapshotBytes = snapScan.bytesBySession.get(row.sessionId) ?? 0
			}
			let orphanSnapBytes = 0
			const orphanSnapIds = []
			for (const [sid, bytes] of snapScan.bytesBySession) {
				if (!storedSet.has(sid)) {
					orphanSnapIds.push(sid)
					orphanSnapBytes += bytes
				}
			}
			return {
				sessions,
				settings: state.settings,
				workspaces,
				sqliteStorage,
				rewindSnapshots: {
					totalBytes: snapScan.totalBytes,
					sessionCount: snapScan.bytesBySession.size,
					orphanCount: orphanSnapIds.length,
					orphanBytes: orphanSnapBytes,
				},
			}
		}
		case 'compactSqlite': {
			return compactSqliteStorage(ctx)
		}
		case 'inspect': {
			if (!isSessionId(body?.sessionId)) throw badRequest('请求缺少合法的 sessionId。')
			return inspectSession(ctx, body.sessionId)
		}
		case 'delete': {
			if (!isSessionId(body?.sessionId)) throw badRequest('请求缺少合法的 sessionId。')
			return purgeSession(ctx, body.sessionId)
		}
		case 'deleteMany': {
			const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter(isSessionId) : []
			if (ids.length === 0) throw badRequest('请求缺少合法的 sessionIds。')
			if (ids.length > MAX_DELETE_MANY) {
				throw badRequest(`单次批量删除最多支持 ${MAX_DELETE_MANY} 个会话，当前请求了 ${ids.length} 个。`)
			}
			return deleteMany(ctx, ids)
		}
		case 'settings': {
			if (typeof body?.workspaceAutoOrder === 'boolean') {
				return withStateLock(async () => {
					const state = await readState()
					state.settings.workspaceAutoOrder = body.workspaceAutoOrder
					await writeState(state)
					return { settings: state.settings }
				})
			}
			const state = await readState()
			return { settings: state.settings }
		}
		case 'listOrphans': {
			const orphans = await listOrphanedSubagents(ctx)
			const index = ctx?.[CORPUS_INDEX_KEY]
			return { orphans: orphans.map((h) => {
				const snap = index?.snapshotById?.get?.(h.id)
				return {
					sessionId: h.id,
					parentSession: h.parentSession,
					createdAt: h.createdAt,
					cwd: typeof h.cwd === 'string' ? h.cwd : undefined,
					sizeBytes: Number.isFinite(snap?.sizeBytes) ? snap.sizeBytes : undefined,
					storageKind: isSqliteSnapshot(snap) ? 'sqlite' : 'jsonl',
				}
			}) }
		}
		case 'sweepOrphans': {
			if (body?.dryRun === true) {
				const orphans = await listOrphanedSubagents(ctx)
				return { dryRun: true, count: orphans.length, orphans: orphans.map((h) => h.id) }
			}
			return sweepOrphans(ctx)
		}
		case 'cleanSnapshots': {
			const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter(isSessionId) : undefined
			if (ids !== undefined) {
				if (ids.length === 0) throw badRequest('请求缺少合法的 sessionIds。')
				if (ids.length > MAX_DELETE_MANY) {
					throw badRequest(`单次最多清理 ${MAX_DELETE_MANY} 个会话的回退快照。`)
				}
				return cleanSnapshots(ctx, { sessionIds: ids })
			}
			return cleanSnapshots(ctx, { all: true })
		}
		case 'exportSessions': {
			const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter(isSessionId) : []
			if (ids.length === 0) throw badRequest('请求缺少合法的 sessionIds。')
			if (ids.length > MAX_DELETE_MANY) {
				throw badRequest(`单次最多导出 ${MAX_DELETE_MANY} 个会话。`)
			}
			const mode = body?.mode === 'full' ? 'full' : 'qa'
			const titles = typeof body?.titles === 'object' && body.titles !== null ? body.titles : {}
			const frontmatter = body?.frontmatter === true
			return exportSessions(ctx, ids, { mode, titles, frontmatter })
		}
		case 'batchArchive': {
			const ids = Array.isArray(body?.sessionIds) ? body.sessionIds.filter(isSessionId) : []
			if (ids.length === 0) throw badRequest('请求缺少合法的 sessionIds。')
			if (ids.length > MAX_DELETE_MANY) {
				throw badRequest(`单次最多操作 ${MAX_DELETE_MANY} 个会话。`)
			}
			if (typeof body?.archived !== 'boolean') throw badRequest('请求缺少布尔字段 archived。')
			return batchArchive(ctx, ids, body.archived)
		}
		case 'deleteWorkspace': {
			const wid = body?.workspaceId
			if (typeof wid !== 'string' || wid.trim() === '') throw badRequest('请求缺少合法的 workspaceId。')
			return removeWorkspace(ctx, wid)
		}
		default: {
			throw badRequest(`未知的 action：${action}`)
		}
	}
}

/**
 * Build one bad-request error.
 *
 * @param message - the message to surface.
 * @returns the error, tagged for `failureOf`.
 */
function badRequest(message) {
	const error = new Error(message)
	error.code = 'bad-request'
	return error
}

/**
 * Read and validate a JSON request body.
 *
 * @param request - the incoming Fetch request.
 * @returns the parsed body.
 * @throws with code `bad-request` when it is not JSON.
 */
async function readBody(request) {
	try {
		return await request.json()
	} catch {
		throw badRequest('请求体不是合法的 JSON。')
	}
}

/**
 * Whether a stored subagent session has lost its root ancestor.
 *
 * Walks the `parentSession` chain with a cycle guard so nested grandchild
 * orphans whose intermediate parent is itself orphaned are caught in one pass
 * instead of needing multiple sweeps.
 *
 * @param header - candidate session header.
 * @param headersById - map of every currently stored session header by id.
 * @returns true when the subagent belongs to no surviving non-subagent parent.
 */
function isOrphanSubagent(header, headersById) {
	if (!isChildOrigin(header?.origin)) return false
	let cur = header
	const seen = new Set()
	while (typeof cur?.parentSession === 'string') {
		if (seen.has(cur.id)) return false
		seen.add(cur.id)
		const parent = headersById.get(cur.parentSession)
		if (parent === undefined) return true
		if (!isChildOrigin(parent.origin)) return false
		cur = parent
	}
	return false
}

/**
 * The session list the management page renders.
 *
 * Every field comes from a service the harness already maintains: the header
 * (origin, parent, cwd) from persistence, the byte size from the same snapshot,
 * and liveness from the two in-memory stores. Nothing here is recomputed from
 * the log, which would mean decoding every session on every page load.
 *
 * @param ctx - the plugin context.
 * @param options.refreshSizes - when true, re-stat every JSONL log file so disk
 * sizes reflect recent writes without triggering a full-corpus scan.
 * @returns one row per stored session, plus the orphan flag.
 */
async function listSessionsForUi(ctx, { refreshSizes = false } = {}) {
	let snapshots = []
	const index = ctx?.[CORPUS_INDEX_KEY]
	if (typeof index?.sync === 'function') {
		await index.sync()
		snapshots = [...index.snapshotById.values()]
	} else {
		try {
			const listed = await ctx.get('sessionPersistence')?.list?.()
			if (Array.isArray(listed)) snapshots = listed
		} catch {
			snapshots = []
		}
	}

	// Keep disk sizes accurate for live or freshly created sessions (and on
	// explicit refresh) via lightweight `stat()` — zero log decompression.
	const persist = ctx.get('sessionPersistence')
	const toRefresh = []
	for (let i = 0; i < snapshots.length; i++) {
		const snap = snapshots[i]
		const id = (snap?.header ?? snap)?.id
		if (typeof id !== 'string') continue
		if (isSqliteSnapshot(snap)) continue
		if (refreshSizes || !Number.isFinite(snap?.sizeBytes) || isLive(ctx, id)) {
			toRefresh.push({ idx: i, id, snap })
		}
	}
	if (toRefresh.length > 0) {
		await mapLimited(toRefresh, IO_CONCURRENCY, async ({ idx, id, snap }) => {
			const logPath = typeof snap?.location?.path === 'string' ? snap.location.path : undefined
			if (logPath !== undefined) {
				try {
					const info = await stat(logPath)
					if (Number.isFinite(info?.size)) {
						const updated = { ...snap, sizeBytes: info.size }
						snapshots[idx] = updated
						index?.snapshotById?.set?.(id, updated)
						return
					}
				} catch {
					// Fall through to persistence.stat when the file path changed.
				}
			}
			if (typeof persist?.stat === 'function') {
				try {
					const fresh = await persist.stat(id)
					if (fresh !== undefined) {
						snapshots[idx] = fresh
						index?.add?.(fresh)
					}
				} catch {
					// Keep previous snapshot metadata when stat is unavailable.
				}
			}
		})
	}

	const hasAnySqlite = snapshots.some(isSqliteSnapshot)
	const sqliteSizes = hasAnySqlite ? await readSqliteSessionSizes(ctx) : new Map()
	const sqliteAvailable = sqliteBackend(ctx) !== undefined

	const headersById = new Map()
	for (const snapshot of snapshots) {
		const header = snapshot?.header ?? snapshot
		if (typeof header?.id === 'string') headersById.set(header.id, header)
	}
	const rows = []
	for (const snapshot of snapshots) {
		const header = snapshot?.header ?? snapshot
		if (typeof header?.id !== 'string') continue
		const parent = typeof header.parentSession === 'string' ? header.parentSession : undefined
		const sqlite = isSqliteSnapshot(snapshot)
		const sizeBytes = sqlite
			? (sqliteSizes.has(header.id) ? sqliteSizes.get(header.id) : (Number.isFinite(snapshot?.sizeBytes) ? snapshot.sizeBytes : undefined))
			: (Number.isFinite(snapshot?.sizeBytes) ? snapshot.sizeBytes : undefined)
		rows.push({
			sessionId: header.id,
			cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
			origin: header.origin,
			parentSession: parent,
			createdAt: header.createdAt,
			sizeBytes,
			live: isLive(ctx, header.id),
			storageKind: sqlite ? 'sqlite' : 'jsonl',
			deletable: !sqlite || sqliteAvailable,
			// An orphan is a subagent whose root ancestor is no longer stored anywhere:
			// exactly the residue a parent delete used to leave behind.
			orphan: isOrphanSubagent(header, headersById),
		})
	}
	rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
	return rows
}

/**
 * List every stored subagent session whose parent is gone.
 *
 * The 2026-10 audit found 11 of these on the real machine: children whose
 * parents were deleted by builds before the cascade existed (or whose parent
 * died some other way). They never render in the sidebar, so nothing in the UI
 * can ever reclaim them — this list is the only view that sees them. It drives
 * the `sweepOrphans` action.
 *
 * Uses the same orphan test as `listSessionsForUi` (root ancestor missing from
 * the stored id set), so the two can never disagree about what counts.
 *
 * @param ctx - the plugin context.
 * @returns the orphaned child headers, oldest first.
 */
async function listOrphanedSubagents(ctx) {
	let snapshots = []
	const index = ctx?.[CORPUS_INDEX_KEY]
	if (typeof index?.sync === 'function') {
		await index.sync()
		snapshots = [...index.snapshotById.values()]
	} else {
		try {
			const listed = await ctx.get('sessionPersistence')?.list?.()
			if (Array.isArray(listed)) snapshots = listed
		} catch {
			// A storage fault reads as no orphans: the sweep must never guess.
			return []
		}
	}
	const headersById = new Map()
	for (const snapshot of snapshots) {
		const header = snapshot?.header ?? snapshot
		if (typeof header?.id === 'string') headersById.set(header.id, header)
	}
	const orphans = []
	for (const snapshot of snapshots) {
		const header = snapshot?.header ?? snapshot
		if (typeof header?.id !== 'string') continue
		if (!isOrphanSubagent(header, headersById)) continue
		orphans.push(header)
	}
	orphans.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
	return orphans
}

/**
 * Unified deletion pipeline for single, cascaded, orphan-sweep, and bulk deletes.
 *
 * Guarantees:
 * 1. Accurate SQLite detection via `detectSqliteSession` (authoritative snapshot,
 *    `publishedRoutes`, and marker presence — never gated on `dirs.length === 0`).
 * 2. All SQLite concurrency gates (`creating`, `pendingCreates`, `writers`,
 *    non-closing `handles` Set, `warming`) checked BEFORE any eviction or marker rename.
 * 3. Eviction & JSONL deletion execute strictly deepest-first (`depth` DESC).
 * 4. All valid SQLite targets in the call (parent + idle children) merge into
 *    ONE atomic Pre-stage 2PC transaction; if it rolls back, NONE of those
 *    failed SQLite targets have their legacy dirs deleted or report success.
 * 5. Unconditional `findSessionDirs` rescan on ALL `evicted === true` targets.
 * 6. After successful deletion, notifies `persist.notifyFlushed?.(id)` and
 *    synchronously calls `persist.drainFlushed?.()` (no `await`).
 *
 * @param ctx - the plugin context.
 * @param ids - distinct, already activity-gated session ids to destroy.
 * @param options.depths - optional Map of `sessionId -> depth` (0 = root).
 * @returns Map of `sessionId -> destroyResult | { error }`.
 */
async function destroyBatch(ctx, ids, { depths } = {}) {
	const out = new Map()
	if (ids.length === 0) return out

	const index = ctx?.[Symbol.for('dsh-session-studio.corpusIndex')]
	const projTable = projectionCacheTable(ctx)
	const hasProjBarrier = typeof projTable?.delete === 'function'
	const hasBatchProjBarrier = typeof projTable?.deleteMany === 'function'
	const backend = sqliteBackend(ctx)
	const hasSqliteHandle = backend !== undefined
	const persist = ctx.get('sessionPersistence')

	// Phase 1: locate dirs, detect SQLite authoritatively, probe cache/snapshot existence,
	// and check SQLite concurrency gates before touching any state.
	const prepared = await mapLimited(ids, IO_CONCURRENCY, async (sessionId) => {
		try {
			const knownDir = index?.home === dshHome()
				? index.dirById?.get?.(encodeSegment(sessionId)) ?? index.dirById?.get?.(sessionId)
				: undefined
			const cachePath = projectionCachePath(sessionId)
			const snapshotDir = rewindSnapshotDir(sessionId)
			const locate = async () => {
				if (typeof knownDir === 'string') {
					try {
						if ((await stat(knownDir)).isDirectory()) return [knownDir]
					} catch {}
				}
				return findSessionDirs(sessionId)
			}
			const [dirs, cacheExisted, snapshotExisted, isSqlite] = await Promise.all([
				locate(),
				exists(cachePath),
				exists(snapshotDir),
				detectSqliteSession(ctx, sessionId, index),
			])
			if (isSqlite) {
				if (!hasSqliteHandle) return { sessionId, error: sqliteSessionError(sessionId) }
				await assertSqliteIdle(backend.sqlite, sessionId)
			}
			return {
				sessionId,
				depth: depths?.get?.(sessionId) ?? 0,
				dirs,
				isSqlite,
				cachePath,
				snapshotDir,
				cacheExisted,
				snapshotExisted,
				wasLive: isLive(ctx, sessionId),
				alreadyGone: !isSqlite && dirs.length === 0 && !cacheExisted && !snapshotExisted,
			}
		} catch (error) {
			return { sessionId, error }
		}
	})

	const valid = prepared.filter((p) => p.error === undefined)
	for (const p of prepared) if (p.error !== undefined) out.set(p.sessionId, { error: p.error })
	if (valid.length === 0) return out

	// Sort strictly deepest-first (`depth` DESC) so children are always evicted
	// and deleted before their ancestors (never relies on reversing a BFS queue).
	const depthOrdered = valid.slice().sort((a, b) => b.depth - a.depth)

	// Phase 2: evict all live sessions deepest-first (flush first, then detachEntered).
	for (const p of depthOrdered) {
		const sessionId = p.sessionId
		p.eviction = await evictFromLiveStore(ctx, sessionId)
	}

	// Phase 3: delete ALL valid SQLite sessions (parent + idle children) together
	// in ONE atomic Pre-stage 2PC fork-safe transaction.
	const sqliteIds = valid.filter((p) => p.isSqlite).map((p) => p.sessionId)
	let sqliteOut = new Map()
	if (sqliteIds.length > 0) {
		try {
			sqliteOut = await deleteSqliteSessions(ctx, sqliteIds)
		} catch (error) {
			for (const sid of sqliteIds) sqliteOut.set(sid, { error })
		}
	}

	// Phase 4: remove JSONL dirs/snapshots deepest-first (skipping any SQLite target
	// whose transaction failed/rolled back so legacy dirs are never deleted on rollback),
	// clear projection caches via FIFO barrier (or ONE shared reap window), and release
	// registry references including `registry.headers.delete`.
	const removable = depthOrdered.filter((p) => sqliteOut.get(p.sessionId)?.error === undefined)
	for (const p of depthOrdered) {
		const sq = sqliteOut.get(p.sessionId)
		if (sq?.error !== undefined) out.set(p.sessionId, { error: sq.error })
	}

	const batchProjPromise = hasBatchProjBarrier && removable.length > 1
		? projTable.deleteMany(removable.map((p) => p.sessionId)).catch(() => 0)
		: (hasProjBarrier && removable.length === 1
			? projTable.delete(removable[0].sessionId).catch(() => false)
			: Promise.resolve(0))

	const removed = []
	for (const p of removable) {
		const sq = sqliteOut.get(p.sessionId)
		try {
			const [dirRes, cacheRes, snapRes, regRes] = await Promise.all([
				Promise.all(p.dirs.map((d) => removeIfPresent(d))),
				(hasBatchProjBarrier || (hasProjBarrier && removable.length === 1))
					? Promise.resolve(false)
					: removeIfPresent(p.cachePath),
				removeIfPresent(p.snapshotDir),
				releaseRegistryReferences(ctx, p.sessionId),
			])
			let removedDirs = 0
			for (const ok of dirRes) if (ok) removedDirs++
			removed.push({
				...p,
				removedDirs,
				removedSqlite: (sq?.removedRows ?? 0) > 0,
				removedCache: (hasBatchProjBarrier || (hasProjBarrier && removable.length === 1)) ? p.cacheExisted : cacheRes,
				removedSnapshots: snapRes,
				released: regRes,
				warnings: Array.isArray(sq?.warnings) ? sq.warnings : [],
				revivedDirs: 0,
				revivedCache: false,
			})
		} catch (error) {
			removed.push({ ...p, error })
		}
	}

	const projDeleteResult = await batchProjPromise
	if (removable.length === 1 && hasProjBarrier && projDeleteResult === true && removed[0] !== undefined && removed[0].error === undefined) {
		removed[0].removedCache = true
	}

	// Phase 5: sweep stray on-disk cache files and UNCONDITIONALLY rescan
	// `findSessionDirs` for every evicted session to catch late-flushed revivals.
	if (hasBatchProjBarrier || (hasProjBarrier && removable.length === 1)) {
		await mapLimited(removed, IO_CONCURRENCY, async (r) => {
			if (r.error !== undefined) return
			const stray = await removeIfPresent(r.cachePath)
			if (stray) r.removedCache = true
			if (r.eviction.evicted === true) {
				const rescan = await findSessionDirs(r.sessionId)
				const postDirs = await Promise.all(rescan.map((d) => removeIfPresent(d)))
				for (const ok of postDirs) if (ok) r.revivedDirs++
				if (r.alreadyGone && stray) r.revivedCache = true
			}
		})
	} else {
		const evictedRows = removed.filter((r) => r.error === undefined && r.eviction.evicted === true)
		if (evictedRows.length > 0) {
			// ONE shared reap window for the whole batch instead of N * 300 ms!
			await sleep(reapWindowMs())
			await mapLimited(evictedRows, IO_CONCURRENCY, async (r) => {
				const rescan = await findSessionDirs(r.sessionId)
				const [postDirs, postCache] = await Promise.all([
					Promise.all(rescan.map((d) => removeIfPresent(d))),
					removeIfPresent(r.cachePath),
				])
				for (const ok of postDirs) if (ok) r.revivedDirs++
				if (postCache) {
					r.revivedCache = true
					if (r.alreadyGone) r.removedCache = true
				}
			})
		}
	}

	// Phase 6: prune corpus index, announce removals, notify search index flush
	// (sync `drainFlushed()`, never awaited), and build per-session results.
	let notifiedAny = false
	for (const r of removed) {
		if (r.error !== undefined) {
			out.set(r.sessionId, { error: r.error })
			continue
		}
		const sessionId = r.sessionId
		const eviction = r.eviction
		index?.remove?.(sessionId)
		const announced = announceRemoval(ctx, sessionId)
		try {
			if (typeof persist?.notifyFlushed === 'function') {
				persist.notifyFlushed(sessionId)
				notifiedAny = true
			}
		} catch {}
		out.set(sessionId, {
			sessionId,
			removedDirs: r.alreadyGone ? 0 : r.removedDirs,
			removedSqlite: r.removedSqlite === true,
			removedCache: r.removedCache,
			removedSnapshots: r.removedSnapshots,
			evicted: eviction.evicted, eviction: eviction.reason,
			flushed: eviction.flushed === true,
			released: r.released,
			announced,
			wasLive: r.wasLive,
			alreadyGone: r.alreadyGone,
			revived: r.revivedDirs > 0 || r.revivedCache,
			revivedDirs: r.revivedDirs,
			revivedCache: r.revivedCache,
			...(r.warnings.length > 0 ? { warnings: r.warnings } : {}),
		})
	}
	if (notifiedAny) {
		try { persist?.drainFlushed?.() } catch {}
	}
	return out
}

/**
 * Destroy every stored subagent session whose parent is gone.
 *
 * The child sessions are destroyed with the same engine as a row delete
 * (evict, files, re-check, registry), so a swept child leaves exactly as
 * little behind as one deleted through the menu. A child that turns out to be
 * running is skipped with its reason recorded — `rm`-ing the log of a running
 * agent tears its writes; it can be swept again once idle.
 *
 * @param ctx - the plugin context.
 * @returns per-session outcomes plus how many were actually removed.
 */
async function sweepOrphans(ctx) {
	const orphans = await listOrphanedSubagents(ctx)
	if (orphans.length === 0) return { swept: 0, skipped: 0, freedBytes: 0, outcomes: [] }

	const index = ctx?.[CORPUS_INDEX_KEY]
	const hasSqliteOrphan = orphans.some((h) => isSqliteSnapshot(index?.snapshotById?.get?.(h.id)))
	const sqliteSizes = hasSqliteOrphan ? await readSqliteSessionSizes(ctx) : new Map()
	const sizeById = new Map()
	for (const header of orphans) {
		const snap = index?.snapshotById?.get?.(header.id)
		const bytes = sqliteSizes.has(header.id) ? sqliteSizes.get(header.id) : snap?.sizeBytes
		if (Number.isFinite(bytes)) sizeById.set(header.id, bytes)
	}

	const checked = await mapLimited(orphans, IO_CONCURRENCY, async (header) => {
		try {
			const activity = await sessionActivity(ctx, header.id)
			return { header, running: activity.length > 0 }
		} catch (error) {
			return { header, error }
		}
	})

	const idleIds = checked.filter((c) => !c.running && c.error === undefined).map((c) => c.header.id)
	const batchOut = await destroyBatch(ctx, idleIds)

	let freedBytes = 0
	const outcomes = checked.map((c) => {
		if (c.running) {
			return {
				sessionId: c.header.id,
				removedDirs: 0,
				removed: false,
				reason: '这个孤儿子会话仍在运行，已跳过它的清理。',
			}
		}
		if (c.error !== undefined) {
			return {
				sessionId: c.header.id,
				removedDirs: 0,
				removed: false,
				reason: String(c.error?.message ?? c.error),
			}
		}
		const res = batchOut.get(c.header.id)
		if (res?.error !== undefined) {
			return {
				sessionId: c.header.id,
				removedDirs: 0,
				removed: false,
				reason: String(res.error?.message ?? res.error),
			}
		}
		const wasRemoved = (res?.removedDirs ?? 0) > 0 || res?.removedSqlite === true || res?.removedCache === true || res?.removedSnapshots === true
		if (wasRemoved) freedBytes += sizeById.get(c.header.id) ?? 0
		return { sessionId: c.header.id, ...res }
	})

	const swept = outcomes.filter((o) => (o.removedDirs ?? 0) > 0 || o.removedSqlite === true || o.removedCache === true || o.removedSnapshots === true).length
	return { swept, skipped: outcomes.length - swept, freedBytes, outcomes }
}

/**
 * Permanently delete many sessions using a phased batch pipeline without letting
 * one failure stop the rest.
 *
 * Syncs the corpus index once for the entire batch (avoiding O(K * N) full-corpus
 * scans), validates and activity-gates all candidates concurrently, cascades all
 * idle subagent descendants, and deletes them via `destroyBatch` with a single
 * FIFO projection-cache barrier and public registry calls.
 *
 * @param ctx - the plugin context.
 * @param sessionIds - the ids to permanently delete.
 * @returns per-id outcomes in input order and the totals.
 */
async function deleteMany(ctx, sessionIds) {
	const index = ctx?.[CORPUS_INDEX_KEY]
	if (typeof index?.sync === 'function') await index.sync()

	// Deduplicate while preserving per-row reporting for repeated ids.
	const uniqueIds = [...new Set(sessionIds)]
	const refusals = new Map()
	const eligibleParents = []

	await mapLimited(uniqueIds, IO_CONCURRENCY, async (sessionId) => {
		try {
			const activity = await sessionActivity(ctx, sessionId)
			if (activity.length > 0) {
				const error = new Error('这个会话仍在运行，无法删除。请先停止它。')
				error.code = 'session-running'
				throw error
			}
			await refuseSubagent(ctx, sessionId)
			eligibleParents.push(sessionId)
		} catch (error) {
			refusals.set(sessionId, error)
		}
	})

	// Collect all child descendants for eligible parents via the warm index
	// and compute per-node depths so eviction & JSONL removal run deepest-first.
	const eligibleSet = new Set(eligibleParents)
	const descendantSet = new Set()
	const depths = new Map()
	for (const parentId of eligibleParents) {
		depths.set(parentId, 0)
		const kids = await findSubagentDescendants(ctx, parentId)
		const treeDepths = await computeDescendantDepths(ctx, parentId, kids)
		for (const cid of kids) {
			if (!eligibleSet.has(cid)) descendantSet.add(cid)
			const d = treeDepths.get(cid) ?? 1
			if (!depths.has(cid) || d > depths.get(cid)) depths.set(cid, d)
		}
	}

	// Gate cascaded children on their own running activity concurrently.
	const idleDescendants = []
	if (descendantSet.size > 0) {
		const childChecks = await mapLimited([...descendantSet], IO_CONCURRENCY, async (cid) => {
			try {
				const activity = await sessionActivity(ctx, cid)
				return activity.length === 0 ? cid : undefined
			} catch {
				return undefined
			}
		})
		for (const cid of childChecks) if (cid !== undefined) idleDescendants.push(cid)
	}

	const allTargets = [...eligibleParents, ...idleDescendants]
	const destroyed = await destroyBatch(ctx, allTargets, { depths })

	const seenInOutput = new Set()
	const results = sessionIds.map((sessionId) => {
		const refused = refusals.get(sessionId)
		if (refused !== undefined) {
			return {
				sessionId,
				ok: false,
				code: typeof refused?.code === 'string' ? refused.code : 'purge-failed',
				message: String(refused?.message ?? refused),
			}
		}
		const res = destroyed.get(sessionId)
		if (res?.error !== undefined) {
			return {
				sessionId,
				ok: false,
				code: typeof res.error?.code === 'string' ? res.error.code : 'purge-failed',
				message: String(res.error?.message ?? res.error),
			}
		}
		const repeated = seenInOutput.has(sessionId)
		seenInOutput.add(sessionId)
		return {
			sessionId,
			ok: true,
			removedDirs: repeated ? 0 : (res?.removedDirs ?? 0),
			removedSqlite: repeated ? false : res?.removedSqlite === true,
			alreadyGone: repeated ? true : res?.alreadyGone === true,
		}
	})

	const failed = results.filter((r) => r.ok !== true).length
	return { results, total: results.length, failed, succeeded: results.length - failed }
}

/**
 * Measure every rewind snapshot directory under `<DSH_HOME>/rewind-snapshots`
 * using `pathSizeBytes` (no symlink following, bounded recursion depth).
 *
 * @returns `{ bytesBySession: Map<string, number>, totalBytes: number }`.
 */
async function scanRewindSnapshots() {
	const root = join(dshHome(), 'rewind-snapshots')
	const bytesBySession = new Map()
	let entries
	try {
		entries = await readdir(root, { withFileTypes: true })
	} catch {
		return { bytesBySession, totalBytes: 0 }
	}
	const dirs = entries.filter((e) => e.isDirectory() && isSessionId(e.name))
	let totalBytes = 0
	await mapLimited(dirs, IO_CONCURRENCY, async (entry) => {
		const size = await pathSizeBytes(join(root, entry.name))
		bytesBySession.set(entry.name, size)
		totalBytes += size
	})
	return { bytesBySession, totalBytes }
}

/**
 * Remove rewind snapshots ONLY (never touching conversation logs, caches, or
 * workspace records) so users can reclaim disk space while keeping chat history.
 *
 * @param ctx - the plugin context.
 * @param options.sessionIds - specific session ids to slim, or undefined for all.
 * @param options.all - when true, slim every idle session's rewind snapshot directory.
 * @returns `{ cleaned, skipped, freedBytes }`.
 */
async function cleanSnapshots(ctx, { sessionIds, all = false } = {}) {
	const scan = await scanRewindSnapshots()
	const targets = Array.isArray(sessionIds)
		? [...new Set(sessionIds)].filter((id) => scan.bytesBySession.has(id))
		: (all ? [...scan.bytesBySession.keys()] : [])
	if (targets.length === 0) return { cleaned: 0, skipped: 0, freedBytes: 0 }

	let cleaned = 0
	let skipped = 0
	let freedBytes = 0
	await mapLimited(targets, IO_CONCURRENCY, async (sessionId) => {
		try {
			const activity = await sessionActivity(ctx, sessionId)
			if (activity.length > 0) {
				skipped++
				return
			}
			const size = scan.bytesBySession.get(sessionId) ?? 0
			const removed = await removeIfPresent(rewindSnapshotDir(sessionId))
			if (removed) {
				cleaned++
				freedBytes += size
			}
		} catch {
			skipped++
		}
	})
	return { cleaned, skipped, freedBytes }
}

/**
 * Inspect registered workspaces for disk path existence (missing-folder check).
 *
 * @param ctx - the plugin context.
 * @returns workspace health rows.
 */
async function inspectWorkspaces(ctx) {
	const registry = ctx.get('workspaceRegistry')
	const list = typeof registry?.list === 'function' ? registry.list() : []
	if (!Array.isArray(list) || list.length === 0) return []
	return mapLimited(list, IO_CONCURRENCY, async (ws) => {
		const rec = ws?.record ?? ws
		const workspaceId = rec?.id ?? ws?.id ?? ws?.workspaceId
		const envId = rec?.defaultEnvironmentId ?? ws?.defaultEnvironmentId
		let envPath = ''
		if (typeof envId === 'string' && envId !== '' && typeof registry?.environments?.mainDirectory === 'function') {
			try {
				const resolved = registry.environments.mainDirectory(envId)
				if (typeof resolved === 'string') envPath = resolved
			} catch {
				// Best-effort Storage v3 environment directory resolution.
			}
		}
		const path =
			typeof rec?.path === 'string' && rec.path !== ''
				? rec.path
				: typeof ws?.path === 'string' && ws.path !== ''
					? ws.path
					: envPath
		const title = typeof rec?.title === 'string' && rec.title !== '' ? rec.title : path
		let pathExists = true
		if (path !== '') {
			try {
				pathExists = (await stat(path)).isDirectory()
			} catch {
				pathExists = false
			}
		}
		return {
			workspaceId,
			path,
			title,
			pathExists,
			sessionCount: Array.isArray(rec?.sessionIds) ? rec.sessionIds.length : 0,
		}
	})
}

/**
 * Archive or unarchive a batch of sessions through the public workspace registry.
 *
 * @param ctx - the plugin context.
 * @param sessionIds - ids to update.
 * @param archived - true to archive, false to unarchive.
 * @returns `{ succeeded, failed, results }`.
 */
async function batchArchive(ctx, sessionIds, archived) {
	const registry = ctx.get('workspaceRegistry')
	const method = archived ? 'archiveSession' : 'unarchiveSession'
	if (typeof registry?.[method] !== 'function') {
		throw badRequest('当前宿主未提供归档操作接口。')
	}
	const uniqueIds = [...new Set(sessionIds)]
	const results = []
	for (const sessionId of uniqueIds) {
		try {
			await registry[method](sessionId)
			results.push({ sessionId, ok: true })
		} catch (error) {
			results.push({ sessionId, ok: false, message: String(error?.message ?? error) })
		}
	}
	const failed = results.filter((r) => !r.ok).length
	return { succeeded: results.length - failed, failed, results }
}

/**
 * Remove a workspace entry through the public workspace registry (used for
 * cleaning up missing-directory workspaces).
 *
 * @param ctx - the plugin context.
 * @param workspaceId - workspace id to remove.
 * @returns `{ workspaceId, removed: true }`.
 */
async function removeWorkspace(ctx, workspaceId) {
	const registry = ctx.get('workspaceRegistry')
	if (typeof registry?.delete !== 'function') {
		throw badRequest('当前宿主未提供移除工作区接口。')
	}
	await registry.delete(workspaceId)
	return { workspaceId, removed: true }
}

/**
 * Format an epoch timestamp as `YYYY-MM-DD HH:mm` in local time.
 *
 * @param ts - epoch ms.
 * @returns formatted timestamp, or empty string.
 */
function formatExportTime(ts) {
	if (!Number.isFinite(ts) || ts <= 0) return ''
	const d = new Date(ts)
	const pad = (n) => String(n).padStart(2, '0')
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * Sanitize a conversation title into a safe cross-platform filename base.
 *
 * @param title - raw display title.
 * @param sessionId - fallback session id.
 * @returns safe filename stem (no extension).
 */
function safeExportStem(title, sessionId) {
	const cleaned = String(title ?? '')
		.replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 60)
	const shortId = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(-8)
	return cleaned !== '' ? `${cleaned}-${shortId || 'session'}` : (shortId || 'session')
}

/**
 * Extract readable Markdown from a message content array (or string).
 *
 * @param content - DSH message content blocks or plain text.
 * @param mode - `'qa'` (clean Q&A only) or `'full'` (includes reasoning & tool calls).
 * @returns rendered Markdown string.
 */
function renderContentBlocks(content, mode) {
	if (typeof content === 'string') return content.trim()
	if (!Array.isArray(content)) return ''
	const parts = []
	for (const block of content) {
		if (typeof block === 'string') {
			if (block.trim() !== '') parts.push(block.trim())
			continue
		}
		if (block === null || typeof block !== 'object') continue
		const kind = block.kind ?? block.type
		if (kind === 'text') {
			const text = typeof block.text === 'string' ? block.text.trim() : ''
			if (text !== '') parts.push(text)
		} else if (kind === 'reasoning' || kind === 'thinking') {
			if (mode !== 'full') continue
			const text = typeof block.text === 'string' ? block.text.trim() : (typeof block.thinking === 'string' ? block.thinking.trim() : '')
			if (text !== '') parts.push(`<details>\n<summary>思考过程</summary>\n\n${text}\n\n</details>`)
		} else if (kind === 'tool-call' || kind === 'tool_use') {
			if (mode !== 'full') continue
			const name = String(block.name ?? 'tool')
			const args = block.arguments ?? block.input
			const argStr = typeof args === 'string' ? args : (args !== undefined ? JSON.stringify(args) : '')
			const clipped = argStr.length > 300 ? `${argStr.slice(0, 300)}…` : argStr
			parts.push(`> 调用工具 \`${name}\`${clipped !== '' ? `：\`${clipped}\`` : ''}`)
		} else if (kind === 'image') {
			const label = block.name ?? block.attachment?.name ?? block.attachmentId ?? ''
			parts.push(label !== '' ? `*[图片：${label}]*` : '*[图片]*')
		} else if (kind === 'file' || kind === 'attachment') {
			const label = block.name ?? block.path ?? block.attachment?.name ?? ''
			parts.push(label !== '' ? `*[附件：${label}]*` : '*[附件]*')
		}
	}
	return parts.join('\n\n')
}

/** Escape HTML special characters inside `<summary>` labels. */
function escapeHtml(raw) {
	return String(raw ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
}

/** Wrap text in a Markdown fenced code block longer than any backtick run inside `text`. */
function fenced(text) {
	const matches = String(text ?? '').match(/`+/g)
	let maxLen = 2
	if (matches !== null) {
		for (const m of matches) if (m.length > maxLen) maxLen = m.length
	}
	const fence = '`'.repeat(Math.max(3, maxLen + 1))
	return `${fence}\n${text}\n${fence}`
}

/**
 * Convert a session header + event stream into a clean, readable Markdown note.
 *
 * Works identically on both JSONL and SQLite sessions.
 *
 * @param header - session header.
 * @param events - ordered session events.
 * @param options.mode - `'qa'` (clean Q&A only) or `'full'`.
 * @param options.title - optional preferred display title from Client.
 * @param options.frontmatter - whether to prepend YAML frontmatter.
 * @param options.maxToolResultChars - truncation limit for `tool/result` blocks.
 * @returns `{ title, filename, markdown, messageCount }`.
 */
function formatSessionMarkdown(header, events, { mode = 'qa', title, frontmatter = false, maxToolResultChars = 4000 } = {}) {
	let resolvedTitle = typeof title === 'string' && title.trim() !== '' ? title.trim() : ''
	for (const ev of events) {
		if (ev?.type === 'session/title') {
			const candidate = ev?.data?.title ?? ev?.data?.text
			if (typeof candidate === 'string' && candidate.trim() !== '') resolvedTitle = candidate.trim()
		}
	}
	if (resolvedTitle === '') resolvedTitle = header?.id ?? '未命名会话'

	const lines = []
	if (frontmatter === true) {
		lines.push(
			'---',
			`id: ${JSON.stringify(String(header?.id ?? ''))}`,
			`title: ${JSON.stringify(resolvedTitle)}`,
			...(typeof header?.cwd === 'string' && header.cwd !== '' ? [`cwd: ${JSON.stringify(header.cwd)}`] : []),
			...(Number.isFinite(header?.createdAt) ? [`created: ${JSON.stringify(new Date(header.createdAt).toISOString())}`] : []),
			`source: ${JSON.stringify('deepseek-harness')}`,
			`mode: ${JSON.stringify(mode)}`,
			'---',
			'',
		)
	}
	lines.push(
		`# ${resolvedTitle}`,
		'',
		`- 会话 ID：\`${header?.id ?? ''}\``,
		...(typeof header?.cwd === 'string' && header.cwd !== '' ? [`- 工作目录：\`${header.cwd}\``] : []),
		...(Number.isFinite(header?.createdAt) ? [`- 创建时间：${formatExportTime(header.createdAt)}`] : []),
		`- 导出模式：${mode === 'full' ? '完整记录（含思考与工具调用）' : '仅保留问答'}`,
		'',
		'---',
		'',
	)

	let messageCount = 0
	for (const ev of events) {
		if (ev === null || typeof ev !== 'object') continue
		// DSH v4 surface replacement filter (compatible with 0.2.x/0.3.x logs lacking `surfaceOp`).
		if (ev.surfaceOp !== undefined && ev.surfaceOp !== 'append') continue
		const ts = formatExportTime(ev.time)
		const tsSuffix = ts !== '' ? ` · ${ts}` : ''
		if (ev.type === 'user/message') {
			const srcKind = ev.data?.source?.kind
			if (srcKind !== undefined && srcKind !== 'user' && srcKind !== 'human') continue
			const content = ev.data?.content ?? ev.data?.message?.content
			const text = renderContentBlocks(content, mode)
			if (text === '') continue
			messageCount++
			lines.push(`## 用户${tsSuffix}`, '', text, '')
		} else if (ev.type === 'assistant/message') {
			const content = ev.data?.message?.content ?? ev.data?.content
			const text = renderContentBlocks(content, mode)
			if (text === '') continue
			messageCount++
			lines.push(`## 助手${tsSuffix}`, '', text, '')
		} else if (mode === 'full' && ev.type === 'tool/result') {
			const content = ev.data?.message?.content ?? ev.data?.content
			const text = renderContentBlocks(content, mode)
			if (text === '') continue
			const limit = Number.isFinite(maxToolResultChars) && maxToolResultChars > 0 ? maxToolResultChars : 4000
			const clipped = text.length > limit ? `${text.slice(0, limit)}\n…（已截断）` : text
			const toolName = escapeHtml(ev.data?.message?.source?.name ?? ev.data?.name ?? '工具结果')
			lines.push(`<details>\n<summary>${toolName}</summary>\n\n${fenced(clipped)}\n\n</details>`, '')
		}
	}

	if (messageCount === 0) {
		lines.push('*（该会话暂无可导出的对话内容）*', '')
	}

	return {
		title: resolvedTitle,
		filename: `${safeExportStem(resolvedTitle, header?.id)}.md`,
		markdown: lines.join('\n'),
		messageCount,
	}
}

/** CRC32 fallback table for Node versions older than 22.2 (where `zlib.crc32` is absent). */
let fallbackCrc32Table = null
function fallbackCrc32(buf) {
	if (fallbackCrc32Table === null) {
		fallbackCrc32Table = new Uint32Array(256)
		for (let i = 0; i < 256; i++) {
			let c = i
			for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
			fallbackCrc32Table[i] = c >>> 0
		}
	}
	let crc = 0xffffffff
	for (let i = 0; i < buf.length; i++) crc = fallbackCrc32Table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
	return (crc ^ 0xffffffff) >>> 0
}

function zipCrc32(buf) {
	return typeof zlib.crc32 === 'function' ? (zlib.crc32(buf) >>> 0) : fallbackCrc32(buf)
}

/**
 * Pack UTF-8 text files into a standard PKZIP archive using DEFLATE (method 8)
 * with UTF-8 filename flag (bit 11 = 0x0800).
 *
 * @param entries - `{ filename: string, content: string }[]`.
 * @returns `Uint8Array` containing the valid `.zip` file bytes.
 */
function buildZipBuffer(entries) {
	const now = new Date()
	const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f)
	const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()

	const localParts = []
	const centralParts = []
	let offset = 0

	for (const entry of entries) {
		const nameBytes = Buffer.from(String(entry.filename ?? 'session.md'), 'utf8')
		const rawBytes = Buffer.from(String(entry.content ?? ''), 'utf8')
		const crc = zipCrc32(rawBytes)
		const compressed = zlib.deflateRawSync(rawBytes)

		const local = Buffer.allocUnsafe(30 + nameBytes.length)
		local.writeUInt32LE(0x04034b50, 0)
		local.writeUInt16LE(20, 4)
		local.writeUInt16LE(0x0800, 6)
		local.writeUInt16LE(8, 8) // DEFLATE
		local.writeUInt16LE(dosTime, 10)
		local.writeUInt16LE(dosDate, 12)
		local.writeUInt32LE(crc, 14)
		local.writeUInt32LE(compressed.length, 18)
		local.writeUInt32LE(rawBytes.length, 22)
		local.writeUInt16LE(nameBytes.length, 26)
		local.writeUInt16LE(0, 28)
		nameBytes.copy(local, 30)
		localParts.push(local, compressed)

		const central = Buffer.allocUnsafe(46 + nameBytes.length)
		central.writeUInt32LE(0x02014b50, 0)
		central.writeUInt16LE(20, 4)
		central.writeUInt16LE(20, 6)
		central.writeUInt16LE(0x0800, 8)
		central.writeUInt16LE(8, 10)
		central.writeUInt16LE(dosTime, 12)
		central.writeUInt16LE(dosDate, 14)
		central.writeUInt32LE(crc, 16)
		central.writeUInt32LE(compressed.length, 20)
		central.writeUInt32LE(rawBytes.length, 24)
		central.writeUInt16LE(nameBytes.length, 28)
		central.writeUInt16LE(0, 30)
		central.writeUInt16LE(0, 32)
		central.writeUInt16LE(0, 34)
		central.writeUInt16LE(0, 36)
		central.writeUInt32LE(0, 38)
		central.writeUInt32LE(offset, 42)
		nameBytes.copy(central, 46)
		centralParts.push(central)

		offset += local.length + compressed.length
	}

	let centralSize = 0
	for (const c of centralParts) centralSize += c.length

	const eocd = Buffer.allocUnsafe(22)
	eocd.writeUInt32LE(0x06054b50, 0)
	eocd.writeUInt16LE(0, 4)
	eocd.writeUInt16LE(0, 6)
	eocd.writeUInt16LE(entries.length, 8)
	eocd.writeUInt16LE(entries.length, 10)
	eocd.writeUInt32LE(centralSize, 12)
	eocd.writeUInt32LE(offset, 16)
	eocd.writeUInt16LE(0, 20)

	return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]))
}

/**
 * Export one or more sessions as clean Markdown notes (JSONL & SQLite unified).
 * For live sessions, prefers `live.snapshotEvents()` (zero disk I/O), falling
 * back to `sessions.flush(live)` + `persist.open(id, 'read')`.
 *
 * @param ctx - the plugin context.
 * @param sessionIds - session ids to export.
 * @param options.mode - `'qa'` or `'full'`.
 * @param options.titles - optional map of `sessionId -> displayTitle`.
 * @param options.frontmatter - whether to prepend YAML frontmatter.
 * @returns `{ files, total, failed, errors }`.
 */
async function exportSessions(ctx, sessionIds, { mode = 'qa', titles = {}, frontmatter = false } = {}) {
	const persist = ctx.get('sessionPersistence')
	const sessionsStore = ctx.get('sessions')
	const uniqueIds = [...new Set(sessionIds)]
	const usedNames = new Set()
	const files = []
	const errors = []

	const outcomes = await mapLimited(uniqueIds, 6, async (sessionId) => {
		let handle
		try {
			const live = sessionsStore?.get?.(sessionId)
			if (live !== undefined && typeof live.snapshotEvents === 'function') {
				const raw = live.snapshotEvents()
				const events = Array.isArray(raw) ? raw : []
				const formatted = formatSessionMarkdown(live.header ?? { id: sessionId }, events, {
					mode,
					title: titles[sessionId],
					frontmatter,
				})
				return { ok: true, sessionId, ...formatted }
			}
			if (typeof persist?.open !== 'function') {
				throw badRequest('当前宿主不支持读取会话内容以导出。')
			}
			if (live !== undefined && typeof sessionsStore?.flush === 'function') {
				try { await sessionsStore.flush(live) } catch {}
			}
			handle = await persist.open(sessionId, 'read')
			const readRes = await handle.read(0)
			const events = Array.isArray(readRes?.events) ? readRes.events : []
			const formatted = formatSessionMarkdown(handle.header ?? { id: sessionId }, events, {
				mode,
				title: titles[sessionId],
				frontmatter,
			})
			return { ok: true, sessionId, ...formatted }
		} catch (error) {
			return { ok: false, sessionId, message: String(error?.message ?? error) }
		} finally {
			try { await handle?.close?.() } catch {}
		}
	})

	for (const item of outcomes) {
		if (!item.ok) {
			errors.push({ sessionId: item.sessionId, message: item.message })
			continue
		}
		let filename = item.filename
		let suffix = 2
		while (usedNames.has(filename.toLowerCase())) {
			filename = item.filename.replace(/\.md$/i, `-${suffix++}.md`)
		}
		usedNames.add(filename.toLowerCase())
		files.push({
			sessionId: item.sessionId,
			title: item.title,
			filename,
			markdown: item.markdown,
			messageCount: item.messageCount,
		})
	}

	return {
		files,
		total: uniqueIds.length,
		failed: errors.length,
		errors,
	}
}

/** Hard dependency: without Connection there is no authenticated route. */
export const inject = ['connection']
