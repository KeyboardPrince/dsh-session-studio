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

import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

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

/**
 * The trash directory, a SIBLING of `sessions/`.
 *
 * It must not live inside `sessions/`: the persistence backend enumerates
 * sessions by walking `<sessions>/<project>/<session>/`, so anything parked
 * there is still a session as far as the catalog, the workspace registry's
 * header index, and this plugin's own `findSessionDirs` are concerned. Parking
 * the trash outside the tree is what makes a trashed session genuinely
 * invisible rather than merely relocated — the same lesson the archive bug
 * taught, one level down.
 */
const TRASH_DIR_NAME = '.dsh-session-studio-trash'

/** Where this plugin keeps its own state. Never inside a session log. */
const STATE_DIR_NAME = '.dsh-session-studio'

/** Maximum number of sessions accepted in a single `deleteMany` request. */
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
 * Build a 409 error refusing filesystem-only deletion on a SQLite-stored session.
 *
 * @param sessionId - the SQLite-backed session id.
 * @returns refusal error tagged with `sqlite-session`.
 */
function sqliteSessionError(sessionId) {
	const error = new Error(
		`会话 ${sessionId} 保存在新版 DSH 的数据库存储中，当前无法按文件夹直接永久删除。请先使用归档功能，或等待插件适配数据库清理。`,
	)
	error.code = 'sqlite-session'
	return error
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
			if (header.origin === 'subagent' && typeof header.parentSession === 'string') {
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

/** The trash root: one directory per trashed session, holding its files. */
function trashRoot() {
	return join(dshHome(), TRASH_DIR_NAME)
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
	await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
	return true
}

/**
 * Move one path, creating the destination's parent, with a copy fallback.
 *
 * `rename` is the whole point of the trash: it is atomic within a filesystem,
 * so a session is either at its original path or in the trash and never
 * half-way. It fails with `EXDEV` when the two paths are on different
 * filesystems, which a `DSH_HOME` on another mount would cause; falling back
 * to copy-then-remove keeps the operation working, and the copy happens before
 * the original is touched so a failure leaves the session intact.
 *
 * @param from - the existing path.
 * @param to - the destination path.
 * @returns whether anything was moved.
 */
async function movePath(from, to) {
	if (!(await exists(from))) return false
	await mkdir(dirname(to), { recursive: true })
	try {
		await rename(from, to)
		return true
	} catch (error) {
		if (error?.code !== 'EXDEV') throw error
		await cp(from, to, { recursive: true, force: true })
		await rm(from, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 })
		return true
	}
}

/**
 * Read one trash entry's manifest.
 *
 * @param entryDir - the entry directory.
 * @returns the manifest, or undefined when it is missing or unreadable.
 */
async function readTrashManifest(entryDir) {
	try {
		const raw = await readFile(join(entryDir, 'meta.json'), 'utf8')
		const parsed = JSON.parse(raw)
		return typeof parsed === 'object' && parsed !== null ? parsed : undefined
	} catch {
		return undefined
	}
}

/**
 * List every trash entry, newest first.
 *
 * A directory without a readable manifest is still reported: it holds a moved
 * session's bytes, and hiding it would leave the user unable to see or reclaim
 * disk space. The manifest only supplies the display metadata.
 *
 * @returns the entries, newest first.
 */
async function listTrashEntries() {
	let names
	try {
		names = await readdir(trashRoot(), { withFileTypes: true })
	} catch (error) {
		if (error?.code === 'ENOENT') return []
		throw error
	}
	const root = trashRoot()
	const dirs = names.filter((dirent) => dirent.isDirectory() === true)
	const limit = 16
	const entries = new Array(dirs.length)
	let cursor = 0
	const workers = Array.from({ length: Math.min(limit, dirs.length) }, async () => {
		while (cursor < dirs.length) {
			const i = cursor++
			const dirent = dirs[i]
			const entryDir = join(root, dirent.name)
			const [manifest, hasSessionDir, hasProjection] = await Promise.all([
				readTrashManifest(entryDir),
				exists(join(entryDir, 'session')),
				exists(join(entryDir, 'projection.json')),
			])
			entries[i] = {
				entryId: dirent.name,
				entryDir,
				sessionId: typeof manifest?.sessionId === 'string' ? manifest.sessionId : undefined,
				title: typeof manifest?.title === 'string' ? manifest.title : '',
				trashedAt: typeof manifest?.trashedAt === 'number' ? manifest.trashedAt : undefined,
				sizeBytes: typeof manifest?.sizeBytes === 'number' ? manifest.sizeBytes : undefined,
				origin: manifest?.origin,
				parentSession: manifest?.parentSession,
				hasSessionDir,
				hasProjection,
			}
		}
	})
	await Promise.all(workers)
	entries.sort((a, b) => String(b.entryId).localeCompare(String(a.entryId)))
	return entries
}

/**
 * This plugin's own state file, holding annotations and settings.
 *
 * Deliberately a file of its own rather than the session log or the workspace
 * registry: tags, notes and priorities are UI state, and writing them into a
 * session log would put them in front of the model on the next turn, changing
 * what the conversation means.
 *
 * @returns the absolute state file path.
 */
function statePath() {
	return join(stateDir(), 'state.json')
}

/** The state shape when nothing has been stored yet. */
function emptyState() {
	return { version: 1, settings: { autoCleanDays: 0 }, annotations: {} }
}

/**
 * Read this plugin's state, tolerating absence and corruption.
 *
 * @returns the state, normalized so callers can index it without guards.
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
			version: 1,
			settings: { ...cache.state.settings },
			annotations: structuredClone(cache.state.annotations),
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
		version: 1,
		settings: {
			autoCleanDays: Number.isFinite(parsed?.settings?.autoCleanDays)
				? Math.max(0, Math.trunc(parsed.settings.autoCleanDays))
				: 0,
		},
		annotations: typeof parsed.annotations === 'object' && parsed.annotations !== null
			? parsed.annotations
			: {},
	}
	if (st?.mtimeMs !== undefined && st?.size !== undefined) {
		globalThis[cacheKey] = {
			path,
			mtimeMs: st.mtimeMs,
			size: st.size,
			state: {
				version: 1,
				settings: { ...normalized.settings },
				annotations: structuredClone(normalized.annotations),
			},
		}
	}
	return normalized
}

/**
 * Write this plugin's state atomically.
 *
 * A partial write here would lose every annotation at once, so the bytes go to
 * a temporary sibling first and the rename publishes them.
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
				version: 1,
				settings: { ...state.settings },
				annotations: structuredClone(state.annotations),
			},
		}
	} catch {
		delete globalThis[cacheKey]
	}
}

/**
 * The annotation record for one session, defaulted.
 *
 * @param state - the plugin state.
 * @param sessionId - the session.
 * @returns the normalized annotation.
 */
function annotationFor(state, sessionId) {
	const raw = state.annotations?.[sessionId]
	return {
		tags: Array.isArray(raw?.tags) ? raw.tags.filter((t) => typeof t === 'string') : [],
		note: typeof raw?.note === 'string' ? raw.note : '',
		priority: Number.isFinite(raw?.priority) ? raw.priority : 0,
	}
}

/**
 * Destroy one session's durable bytes.
 *
 * The original directory and cache file are REMOVED, which is what takes the
 * row out: the persistence backend finds sessions by walking
 * `<sessions>/<project>/<session>/`, so a session whose directory is gone from
 * that tree is simply not listed. Unlike a move to the trash, nothing is kept,
 * so this is irreversible — which is exactly what the row menu promises.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to destroy.
 * @returns what was removed, for the response and the tests.
 */
async function destroySession(ctx, sessionId) {
	const index = ctx?.[Symbol.for('dsh-session-studio.corpusIndex')]
	const knownDir = index?.home === dshHome() ? index.dirById?.get?.(encodeSegment(sessionId)) ?? index.dirById?.get?.(sessionId) : undefined
	const cachePath = projectionCachePath(sessionId)
	const snapshotDir = rewindSnapshotDir(sessionId)

	// Locate session directories (O(1) stat via index when known, parallel scan otherwise)
	// concurrently with cache and snapshot existence probes.
	const locateDirs = async () => {
		if (typeof knownDir === 'string') {
			try {
				if ((await stat(knownDir)).isDirectory()) return [knownDir]
			} catch {
				// Index path vanished; fall through to scan.
			}
		}
		return findSessionDirs(sessionId)
	}
	const [dirs, cacheExisted, snapshotExisted] = await Promise.all([
		locateDirs(),
		exists(cachePath),
		exists(snapshotDir),
	])

	// DSH 0.3.x SQLite guard: if there is no JSONL directory on disk, verify the
	// session is not stored in SQLite before evicting or treating it as already gone.
	if (dirs.length === 0) {
		let snap = index?.home === dshHome() ? index.snapshotById?.get?.(sessionId) : undefined
		if (snap === undefined) {
			try {
				snap = await ctx.get('sessionPersistence')?.stat?.(sessionId)
			} catch {
				snap = undefined
			}
		}
		if (snap !== undefined && snap !== null
			&& (snap.location?.kind === 'sqlite' || (typeof snap.eventCount === 'number' && snap.location === undefined))) {
			const error = new Error(
				`会话 ${sessionId} 保存在新版 DSH 的数据库存储中，当前无法按文件夹直接永久删除。请先使用归档功能，或等待插件适配数据库清理。`,
			)
			error.code = 'sqlite-session'
			throw error
		}
	}

	const wasLive = isLive(ctx, sessionId)

	// Detect the host's projection-cache KV table (`dsh-storage-domain`, identical
	// in DSH 0.2.x and 0.3.x). When present, `table.delete(id)` queues behind the
	// synchronous `session/disposed` flush on the exact same FIFO write chain —
	// zero blind 300 ms sleep, zero race window, and clears the in-memory table too.
	let projTable
	try {
		const fromSvc = ctx.get('sessionProjectionCache')?.table
		if (typeof fromSvc?.delete === 'function') projTable = fromSvc
	} catch {}
	if (projTable === undefined) {
		try {
			const fromDom = ctx.get('storageDomain')?.get?.('session_projcache')?.table?.('sessions')
			if (typeof fromDom?.delete === 'function') projTable = fromDom
		} catch {}
	}
	const hasProjBarrier = projTable !== undefined

	// EVICT FIRST, then delete. This is the step that actually removes the row,
	// and it must run before the files go: `detachEntered` emits
	// `session/disposed`, whose listeners can flush the session, and a flush
	// after the delete would recreate the log directory at the ORIGINAL path,
	// leaving a live-looking row for a session whose bytes are gone.
	const eviction = await evictFromLiveStore(ctx, sessionId)

	if (dirs.length === 0 && cacheExisted === false && snapshotExisted === false) {
		let revivedDirs = 0
		let revivedCache = false
		if (eviction.evicted === true) {
			if (hasProjBarrier) {
				let deletedFromTable = false
				try {
					deletedFromTable = (await projTable.delete(sessionId)) === true
				} catch {
					deletedFromTable = false
				}
				const strayRemoved = await removeIfPresent(cachePath)
				revivedCache = deletedFromTable || strayRemoved
				const rescan = await findSessionDirs(sessionId)
				const dirResults = await Promise.all(rescan.map((dir) => removeIfPresent(dir)))
				for (const ok of dirResults) if (ok) revivedDirs++
			} else {
				await sleep(reapWindowMs())
				const [rescan, cacheGone] = await Promise.all([
					findSessionDirs(sessionId),
					removeIfPresent(cachePath),
				])
				const dirResults = await Promise.all(rescan.map((dir) => removeIfPresent(dir)))
				for (const ok of dirResults) if (ok) revivedDirs++
				revivedCache = cacheGone
			}
		}
		const [removedSnapshots, released] = await Promise.all([
			removeIfPresent(snapshotDir),
			releaseRegistryReferences(ctx, sessionId),
		])
		index?.remove?.(sessionId)
		const announced = announceRemoval(ctx, sessionId)
		return {
			sessionId, removedDirs: 0, removedCache: revivedCache,
			removedSnapshots, evicted: eviction.evicted, eviction: eviction.reason,
			released, announced, wasLive, alreadyGone: true,
			revived: revivedDirs > 0 || revivedCache, revivedDirs, revivedCache,
		}
	}

	let removedDirs = 0
	let removedCache = false
	let removedSnapshots = false
	let revivedDirs = 0
	let revivedCache = false
	let released = []

	if (hasProjBarrier) {
		// Deterministic FIFO path: overlap directory removal, snapshot removal,
		// FIFO cache delete (runs strictly after dispose flush!), and registry release.
		const [dirResults, tableDeleted, snapRemoved, regReleased] = await Promise.all([
			Promise.all(dirs.map((dir) => removeIfPresent(dir))),
			(async () => {
				try {
					return (await projTable.delete(sessionId)) === true
				} catch {
					return false
				}
			})(),
			removeIfPresent(snapshotDir),
			releaseRegistryReferences(ctx, sessionId),
		])
		for (const ok of dirResults) if (ok) removedDirs++
		// Clean any out-of-band cache file that wasn't tracked in the table's memory map.
		const strayRemoved = await removeIfPresent(cachePath)
		removedCache = tableDeleted || strayRemoved || cacheExisted
		removedSnapshots = snapRemoved
		released = regReleased
		if (eviction.evicted === true) {
			// Verify no log directory was recreated while writer.close() drained (~0.1 ms).
			const postDirs = await Promise.all(dirs.map((dir) => removeIfPresent(dir)))
			for (const ok of postDirs) if (ok) revivedDirs++
		}
	} else {
		// Fallback path when the host does not expose the storage-domain table:
		// remove concurrently, then wait the grace window once if evicted.
		const [dirResults, cacheRemoved, snapRemoved] = await Promise.all([
			Promise.all(dirs.map((dir) => removeIfPresent(dir))),
			removeIfPresent(cachePath),
			removeIfPresent(snapshotDir),
		])
		for (const ok of dirResults) if (ok) removedDirs++
		removedCache = cacheRemoved
		removedSnapshots = snapRemoved

		if (eviction.evicted === true) {
			await sleep(reapWindowMs())
			const [postDirs, postCache] = await Promise.all([
				Promise.all(dirs.map((dir) => removeIfPresent(dir))),
				removeIfPresent(cachePath),
			])
			for (const ok of postDirs) if (ok) revivedDirs++
			if (postCache) revivedCache = true
		}

		released = await releaseRegistryReferences(ctx, sessionId)
	}

	index?.remove?.(sessionId)
	const announced = announceRemoval(ctx, sessionId)

	return {
		sessionId, removedDirs, removedCache, removedSnapshots,
		evicted: eviction.evicted, eviction: eviction.reason, flushed: eviction.flushed === true,
		released, announced, wasLive, alreadyGone: false,
		revived: revivedDirs > 0 || revivedCache, revivedDirs, revivedCache,
	}
}

/**
 * Restore one trashed session to where it came from.
 *
 * The directory goes back to the exact path recorded at trash time. Restoring
 * to a re-derived path instead would depend on the project key, which the
 * backend does not expose and which a renamed project would change — the
 * recorded path is the only ground truth.
 *
 * @param ctx - the plugin context.
 * @param entryDir - the trash entry directory.
 * @returns a description of what was restored.
 */
async function restoreTrashEntry(ctx, entryDir) {
	const manifest = await readTrashManifest(entryDir)
	const sessionId = typeof manifest?.sessionId === 'string' ? manifest.sessionId : undefined
	const originalDir = typeof manifest?.originalDir === 'string' ? manifest.originalDir : undefined
	if (originalDir === undefined) {
		const error = new Error('这条回收站记录缺少原始路径，无法恢复。')
		error.code = 'trash-unreadable'
		throw error
	}
	if (await exists(originalDir)) {
		// Restoring over a live directory would merge two sessions' logs. The
		// only honest answer is to refuse and say why.
		const error = new Error('原路径上已经有同名会话目录，无法恢复。')
		error.code = 'restore-conflict'
		throw error
	}
	const hasCachedProjection = typeof manifest.originalCachePath === 'string'
		&& await exists(join(entryDir, 'projection.json'))
	if (hasCachedProjection && await exists(manifest.originalCachePath)) {
		// Check BEFORE moving the session directory so a conflict leaves both
		// the live cache and the trash entry completely intact.
		const error = new Error('原路径上已经有同名投影缓存，无法恢复。')
		error.code = 'restore-conflict'
		throw error
	}

	const movedBack = await movePath(join(entryDir, 'session'), originalDir)
	let cacheRestored = false
	if (hasCachedProjection) {
		cacheRestored = await movePath(join(entryDir, 'projection.json'), manifest.originalCachePath)
	}

	// The registry's header index is rebuilt from `sessionPersistence.list()` at
	// startup only, and a restored session is not in it, so the workspace
	// membership has to be re-established explicitly. `attachSession` validates
	// the header's `cwd` against the workspace path and is the supported way in.
	let reattached = []
	if (typeof manifest.cwd === 'string') {
		const registry = ctx.get('workspaceRegistry')
		reattached = await reattachToWorkspace(registry, sessionId, manifest.cwd)
	}

	await rm(entryDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
	ctx?.[CORPUS_INDEX_KEY]?.reset?.()
	return { sessionId, restoredDir: originalDir, movedBack, cacheRestored, reattached }
}

/**
 * Re-attach a restored session to the workspace whose path matches its cwd.
 *
 * @param registry - the workspace registry, if any.
 * @param sessionId - the restored session.
 * @param cwd - the session's own working directory.
 * @returns the workspace titles that accepted the session.
 */
async function reattachToWorkspace(registry, sessionId, cwd) {
	if (registry === undefined || registry === null) return []
	const attached = []
	for (const workspace of registry.list?.() ?? []) {
		const path = workspace?.record?.path ?? workspace?.path
		if (typeof path !== 'string' || path !== cwd) continue
		if (typeof workspace.attachSession !== 'function') continue
		try {
			await workspace.attachSession(sessionId)
			attached.push(path)
		} catch {
			// The header may carry no cwd, or the path may no longer resolve:
			// the session is still restored, it just has no workspace group.
		}
	}
	return attached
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
	if (header?.origin !== 'subagent') return
	const parent = typeof header.parentSession === 'string' ? header.parentSession : undefined
	const error = new Error(
		'这是一个子代理（subagent）会话，不能删除。'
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
					if (header?.origin !== 'subagent' || typeof header.parentSession !== 'string') continue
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

	// Overlay live in-memory subagents (captures unmaterialized children with no directory yet).
	const liveByParent = new Map()
	try {
		for (const liveSession of ctx.get('sessions')?.list?.() ?? []) {
			const header = liveSession?.header
			if (header?.origin !== 'subagent' || typeof header.parentSession !== 'string') continue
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

	// Refuse a subagent-origin session — which includes every Side Chat thread —
	// before anything is touched. The sidebar hides those rows, so the plugin's
	// own menu is unreachable on them, but the route is not: a guard that lives
	// only in the UI is not a guard.
	await refuseSubagent(ctx, sessionId)

	// Collect the descendants BEFORE the parent is evicted: the in-memory
	// projection is gone once the parent leaves the store.
	const children = await findSubagentDescendants(ctx, sessionId)

	const result = await destroySession(ctx, sessionId)

	if (children.length === 0) return { ...result, cascaded: [] }

	// Phase 1: check all children's activity concurrently.
	const childStates = await Promise.all(children.map(async (child) => {
		try {
			const childActivity = await sessionActivity(ctx, child)
			if (childActivity.length > 0) {
				return { child, running: true }
			}
			return { child, running: false }
		} catch (error) {
			return { child, error }
		}
	}))

	// Phase 2: destroy idle children concurrently (using batch FIFO projcache delete
	// when available, or sharing a single reap window on fallback hosts).
	const idleChildren = childStates.filter((s) => !s.running && s.error === undefined).map((s) => s.child)
	const outcomesById = new Map()
	if (idleChildren.length === 1) {
		const only = idleChildren[0]
		try {
			const childResult = await destroySession(ctx, only)
			outcomesById.set(only, { sessionId: only, removed: true, removedDirs: childResult.removedDirs })
		} catch (error) {
			outcomesById.set(only, { sessionId: only, removed: false, reason: String(error?.message ?? error) })
		}
	} else if (idleChildren.length > 1) {
		let projTable
		try {
			const fromSvc = ctx.get('sessionProjectionCache')?.table
			if (typeof fromSvc?.deleteMany === 'function') projTable = fromSvc
		} catch {}
		if (projTable === undefined) {
			try {
				const fromDom = ctx.get('storageDomain')?.get?.('session_projcache')?.table?.('sessions')
				if (typeof fromDom?.deleteMany === 'function') projTable = fromDom
			} catch {}
		}
		if (projTable !== undefined) {
			// Phased batch destroy: evict all live children, remove dirs/snapshots
			// concurrently, and clear all caches in ONE FIFO `deleteMany` call!
			const prepared = await Promise.all(idleChildren.map(async (cid) => {
				const knownDir = index?.home === dshHome() ? index.dirById?.get?.(encodeSegment(cid)) ?? index.dirById?.get?.(cid) : undefined
				let dirs
				if (typeof knownDir === 'string') {
					try {
						dirs = (await stat(knownDir)).isDirectory() ? [knownDir] : await findSessionDirs(cid)
					} catch {
						dirs = await findSessionDirs(cid)
					}
				} else {
					dirs = await findSessionDirs(cid)
				}
				return { cid, dirs }
			}))
			const evictions = await Promise.all(prepared.map((p) => evictFromLiveStore(ctx, p.cid)))
			const [rmOutcomes] = await Promise.all([
				Promise.all(prepared.map(async (p, idx) => {
					try {
						const [dirRes] = await Promise.all([
							Promise.all(p.dirs.map((d) => removeIfPresent(d))),
							removeIfPresent(rewindSnapshotDir(p.cid)),
							releaseRegistryReferences(ctx, p.cid),
						])
						let removedDirs = 0
						for (const ok of dirRes) if (ok) removedDirs++
						return { cid: p.cid, dirs: p.dirs, evicted: evictions[idx].evicted, removedDirs }
					} catch (error) {
						return { cid: p.cid, error }
					}
				})),
				projTable.deleteMany(idleChildren).catch(() => 0),
			])
			await Promise.all(rmOutcomes.map(async (o) => {
				if (o.error !== undefined) {
					outcomesById.set(o.cid, { sessionId: o.cid, removed: false, reason: String(o.error?.message ?? o.error) })
					return
				}
				await removeIfPresent(projectionCachePath(o.cid))
				if (o.evicted === true && o.dirs.length > 0) {
					await Promise.all(o.dirs.map((d) => removeIfPresent(d)))
				}
				index?.remove?.(o.cid)
				announceRemoval(ctx, o.cid)
				outcomesById.set(o.cid, { sessionId: o.cid, removed: true, removedDirs: o.removedDirs })
			}))
		} else {
			// Fallback without `projTable.deleteMany`: destroy concurrently, sharing
			// a single reap wait instead of paying N * 300 ms serially.
			const prepared = await Promise.all(idleChildren.map(async (cid) => ({
				cid,
				dirs: await findSessionDirs(cid),
				cachePath: projectionCachePath(cid),
				snapshotDir: rewindSnapshotDir(cid),
			})))
			const evictions = await Promise.all(prepared.map((p) => evictFromLiveStore(ctx, p.cid)))
			const rmOutcomes = await Promise.all(prepared.map(async (p, idx) => {
				try {
					const [dirRes] = await Promise.all([
						Promise.all(p.dirs.map((d) => removeIfPresent(d))),
						removeIfPresent(p.cachePath),
						removeIfPresent(p.snapshotDir),
					])
					let removedDirs = 0
					for (const ok of dirRes) if (ok) removedDirs++
					return { ...p, evicted: evictions[idx].evicted, removedDirs }
				} catch (error) {
					return { ...p, error }
				}
			}))
			const anyEvicted = rmOutcomes.some((o) => o.error === undefined && o.evicted === true)
			if (anyEvicted) {
				await sleep(reapWindowMs())
				await Promise.all(rmOutcomes.filter((o) => o.error === undefined && o.evicted === true).map(async (o) => {
					const targets = o.dirs.length > 0 ? o.dirs : await findSessionDirs(o.cid)
					await Promise.all([
						...targets.map((d) => removeIfPresent(d)),
						removeIfPresent(o.cachePath),
					])
				}))
			}
			await Promise.all(rmOutcomes.map(async (o) => {
				if (o.error !== undefined) {
					outcomesById.set(o.cid, { sessionId: o.cid, removed: false, reason: String(o.error?.message ?? o.error) })
					return
				}
				await releaseRegistryReferences(ctx, o.cid)
				index?.remove?.(o.cid)
				announceRemoval(ctx, o.cid)
				outcomesById.set(o.cid, { sessionId: o.cid, removed: true, removedDirs: o.removedDirs })
			}))
		}
	}

	const cascaded = childStates.map((s) => {
		if (s.running) return { sessionId: s.child, removed: false, reason: '这个子会话仍在运行，已跳过它的删除。' }
		if (s.error !== undefined) return { sessionId: s.child, removed: false, reason: String(s.error?.message ?? s.error) }
		return outcomesById.get(s.child)
	})

	return { ...result, cascaded }
}

/**
 * Delete one trash entry permanently.
 *
 * @param entryDir - the trash entry directory.
 * @returns whether anything was removed.
 */
async function purgeTrashEntry(entryDir) {
	// The entry must live directly under the trash root: a crafted `entryId`
	// must not be able to name a directory anywhere else.
	const root = trashRoot()
	if (!entryDir.startsWith(root + '/') && !entryDir.startsWith(root + '\\')) {
		const error = new Error('回收站记录路径不合法。')
		error.code = 'bad-request'
		throw error
	}
	return removeIfPresent(entryDir)
}

/**
 * Apply the retention setting, permanently deleting entries past their age.
 *
 * @param ctx - the plugin context.
 * @param days - the retention window; 0 or less disables it.
 * @returns the entries that were purged.
 */
async function cleanTrash(ctx, days) {
	if (!Number.isFinite(days) || days <= 0) return []
	const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
	const expired = (await listTrashEntries()).filter((entry) => typeof entry.trashedAt === 'number' && entry.trashedAt < cutoff)
	const flags = await mapLimited(expired, IO_CONCURRENCY, async (entry) => {
		try {
			return (await purgeTrashEntry(entry.entryDir)) === true
		} catch {
			// A locked or already-removed entry: leave it for the next pass.
			return false
		}
	})
	return expired.filter((_, i) => flags[i]).map((e) => e.entryId)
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
	// 409 for both refusals: the request was well-formed, but the session is in
	// a state that forbids deletion (running work, or subagent origin).
	const status = code === 'bad-request'
		? 400
		: code === 'session-running' || code === 'subagent-session' || code === 'restore-conflict' || code === 'sqlite-session'
			? 409
			: code === 'session-not-found' || code === 'trash-unreadable' ? 404 : 500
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
			const [sessions, state, trash] = await Promise.all([
				listSessionsForUi(ctx, { refreshSizes: body?.refresh === true }),
				readState(),
				listTrashEntries(),
			])
			return { sessions, annotations: state.annotations, settings: state.settings, trash }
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
		case 'restore': {
			return restoreTrashEntry(ctx, trashEntryFor(body?.entryId))
		}
		case 'purgeTrash': {
			return { removed: await purgeTrashEntry(trashEntryFor(body?.entryId)) }
		}
		case 'emptyTrash': {
			const entries = await listTrashEntries()
			const flags = await mapLimited(entries, IO_CONCURRENCY, (entry) => purgeTrashEntry(entry.entryDir))
			return { purged: entries.filter((_, i) => flags[i]).map((e) => e.entryId) }
		}
		case 'annotate': {
			if (!isSessionId(body?.sessionId)) throw badRequest('请求缺少合法的 sessionId。')
			return annotate(ctx, body.sessionId, body)
		}
		case 'settings': {
			if (body?.autoCleanDays !== undefined) {
				const days = Number(body.autoCleanDays)
				if (!Number.isFinite(days) || days < 0) throw badRequest('autoCleanDays 必须是非负数字。')
				return withStateLock(async () => {
					const state = await readState()
					state.settings.autoCleanDays = Math.trunc(days)
					await writeState(state)
					return { settings: state.settings }
				})
			}
			const state = await readState()
			return { settings: state.settings }
		}
		case 'cleanTrash': {
			const state = await readState()
			return { purged: await cleanTrash(ctx, state.settings.autoCleanDays) }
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
 * Resolve a trash entry id to its directory, refusing anything outside the root.
 *
 * `isSessionId` alone is not enough: its character class accepts dots, so `'..'`
 * and `'.'` pass it and then collapse when joined onto the trash root, landing on
 * `<DSH_HOME>` itself. The containment check is what actually keeps a crafted id
 * inside the trash, and it must run here rather than only at the delete site —
 * restore resolves ids through this same door.
 *
 * @param entryId - the untrusted entry id.
 * @returns the absolute entry directory.
 */
function trashEntryFor(entryId) {
	if (!isSessionId(entryId)) throw badRequest('请求缺少合法的 entryId。')
	const root = trashRoot()
	const entryDir = join(root, entryId)
	if (!entryDir.startsWith(root + '/') && !entryDir.startsWith(root + '\\')) {
		throw badRequest('回收站记录路径不合法。')
	}
	return entryDir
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
	if (header?.origin !== 'subagent') return false
	let cur = header
	const seen = new Set()
	while (typeof cur?.parentSession === 'string') {
		if (seen.has(cur.id)) return false
		seen.add(cur.id)
		const parent = headersById.get(cur.parentSession)
		if (parent === undefined) return true
		if (parent.origin !== 'subagent') return false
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
		rows.push({
			sessionId: header.id,
			cwd: typeof header.cwd === 'string' ? header.cwd : undefined,
			origin: header.origin,
			parentSession: parent,
			createdAt: header.createdAt,
			sizeBytes: Number.isFinite(snapshot?.sizeBytes) ? snapshot.sizeBytes : undefined,
			live: isLive(ctx, header.id),
			storageKind: isSqliteSnapshot(snapshot) ? 'sqlite' : 'jsonl',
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
 * Destroy a batch of idle sessions using a phased concurrent pipeline:
 * 1. Locate directories (O(1) via index) + check SQLite guard + check artifacts
 * 2. Evict all live sessions concurrently (flush -> detachEntered)
 * 3. Remove directories/snapshots concurrently + clear projection caches in ONE
 *    FIFO `deleteMany` barrier (or ONE shared reap window on legacy hosts) +
 *    release registry references concurrently (skipping unrelated workspaces)
 * 4. Prune corpus index + emit `api-session/removed`
 *
 * @param ctx - the plugin context.
 * @param ids - distinct, already activity-gated session ids to destroy.
 * @returns Map of `sessionId -> destroyResult | { error }`.
 */
async function destroyBatch(ctx, ids) {
	const out = new Map()
	if (ids.length === 0) return out
	if (ids.length === 1) {
		try {
			out.set(ids[0], await destroySession(ctx, ids[0]))
		} catch (error) {
			out.set(ids[0], { error })
		}
		return out
	}

	const index = ctx?.[CORPUS_INDEX_KEY]
	const projTable = projectionCacheTable(ctx)
	const hasBatchProjBarrier = typeof projTable?.deleteMany === 'function'

	// Phase 1: locate dirs, verify SQLite guard, probe cache/snapshot existence.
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
			const [dirs, cacheExisted, snapshotExisted] = await Promise.all([
				locate(),
				exists(cachePath),
				exists(snapshotDir),
			])
			if (dirs.length === 0) {
				let snap = index?.home === dshHome() ? index.snapshotById?.get?.(sessionId) : undefined
				if (snap === undefined) {
					try { snap = await ctx.get('sessionPersistence')?.stat?.(sessionId) } catch { snap = undefined }
				}
				if (isSqliteSnapshot(snap)) return { sessionId, error: sqliteSessionError(sessionId) }
			}
			return {
				sessionId, dirs, cachePath, snapshotDir, cacheExisted, snapshotExisted,
				wasLive: isLive(ctx, sessionId),
				alreadyGone: dirs.length === 0 && !cacheExisted && !snapshotExisted,
			}
		} catch (error) {
			return { sessionId, error }
		}
	})

	const valid = prepared.filter((p) => p.error === undefined)
	for (const p of prepared) if (p.error !== undefined) out.set(p.sessionId, { error: p.error })
	if (valid.length === 0) return out

	// Phase 2: evict all live sessions concurrently (flush first, then detachEntered).
	const evictions = await mapLimited(valid, IO_CONCURRENCY, (p) => evictFromLiveStore(ctx, p.sessionId))
	for (let i = 0; i < valid.length; i++) valid[i].eviction = evictions[i]

	// Phase 3: remove dirs/snapshots, clear projection caches via single FIFO
	// batch barrier (or shared reap window), and release registry references.
	const batchProjPromise = hasBatchProjBarrier
		? projTable.deleteMany(valid.map((p) => p.sessionId)).catch(() => 0)
		: Promise.resolve(0)

	const removed = await mapLimited(valid, IO_CONCURRENCY, async (p) => {
		try {
			const [dirRes, cacheRes, snapRes, regRes] = await Promise.all([
				Promise.all(p.dirs.map((d) => removeIfPresent(d))),
				hasBatchProjBarrier ? Promise.resolve(false) : removeIfPresent(p.cachePath),
				removeIfPresent(p.snapshotDir),
				releaseRegistryReferences(ctx, p.sessionId),
			])
			let removedDirs = 0
			for (const ok of dirRes) if (ok) removedDirs++
			return {
				...p,
				removedDirs,
				removedCache: hasBatchProjBarrier ? p.cacheExisted : cacheRes,
				removedSnapshots: snapRes,
				released: regRes,
				revivedDirs: 0,
				revivedCache: false,
			}
		} catch (error) {
			return { ...p, error }
		}
	})

	await batchProjPromise

	if (hasBatchProjBarrier) {
		// Sweep any stray on-disk cache files and verify no dir revived for evicted sessions.
		await mapLimited(removed, IO_CONCURRENCY, async (r) => {
			if (r.error !== undefined) return
			const stray = await removeIfPresent(r.cachePath)
			if (stray) r.removedCache = true
			if (r.eviction.evicted === true) {
				const targets = r.dirs.length > 0 ? r.dirs : await findSessionDirs(r.sessionId)
				const postDirs = await Promise.all(targets.map((d) => removeIfPresent(d)))
				for (const ok of postDirs) if (ok) r.revivedDirs++
			}
		})
	} else {
		const evictedRows = removed.filter((r) => r.error === undefined && r.eviction.evicted === true)
		if (evictedRows.length > 0) {
			// ONE shared reap window for the whole batch instead of N * 300 ms!
			await sleep(reapWindowMs())
			await mapLimited(evictedRows, IO_CONCURRENCY, async (r) => {
				const targets = r.dirs.length > 0 ? r.dirs : await findSessionDirs(r.sessionId)
				const [postDirs, postCache] = await Promise.all([
					Promise.all(targets.map((d) => removeIfPresent(d))),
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

	// Phase 4: update index, announce removals, build exact per-session results.
	for (const r of removed) {
		if (r.error !== undefined) {
			out.set(r.sessionId, { error: r.error })
			continue
		}
		index?.remove?.(r.sessionId)
		const announced = announceRemoval(ctx, r.sessionId)
		out.set(r.sessionId, {
			sessionId: r.sessionId,
			removedDirs: r.alreadyGone ? 0 : r.removedDirs,
			removedCache: r.removedCache,
			removedSnapshots: r.removedSnapshots,
			evicted: r.eviction.evicted,
			eviction: r.eviction.reason,
			flushed: r.eviction.flushed === true,
			released: r.released,
			announced,
			wasLive: r.wasLive,
			alreadyGone: r.alreadyGone,
			revived: r.revivedDirs > 0 || r.revivedCache,
			revivedDirs: r.revivedDirs,
			revivedCache: r.revivedCache,
		})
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
	const sizeById = new Map()
	for (const header of orphans) {
		const snap = index?.snapshotById?.get?.(header.id)
		if (Number.isFinite(snap?.sizeBytes)) sizeById.set(header.id, snap.sizeBytes)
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
		const wasRemoved = (res?.removedDirs ?? 0) > 0 || res?.removedCache === true || res?.removedSnapshots === true
		if (wasRemoved) freedBytes += sizeById.get(c.header.id) ?? 0
		return { sessionId: c.header.id, ...res }
	})

	const swept = outcomes.filter((o) => (o.removedDirs ?? 0) > 0 || o.removedCache === true || o.removedSnapshots === true).length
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

	// Collect all subagent descendants for eligible parents via the warm index
	// (zero cold log decompression, zero extra persistence.list() calls).
	const eligibleSet = new Set(eligibleParents)
	const descendantSet = new Set()
	for (const parentId of eligibleParents) {
		for (const cid of await findSubagentDescendants(ctx, parentId)) {
			if (!eligibleSet.has(cid)) descendantSet.add(cid)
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
	const destroyed = await destroyBatch(ctx, allTargets)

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
			alreadyGone: repeated ? true : res?.alreadyGone === true,
		}
	})

	const failed = results.filter((r) => r.ok !== true).length
	return { results, total: results.length, failed, succeeded: results.length - failed }
}

/**
 * Store one session's tags, note and priority.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to annotate.
 * @param body - the fields to write.
 * @returns the stored annotation.
 */
async function annotate(ctx, sessionId, body) {
	return withStateLock(async () => {
		const state = await readState()
		const current = annotationFor(state, sessionId)
		const next = {
			tags: Array.isArray(body?.tags)
				? [...new Set(body.tags.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim()))].slice(0, 32)
				: current.tags,
			note: typeof body?.note === 'string' ? body.note.slice(0, 4000) : current.note,
			priority: Number.isFinite(body?.priority) ? Math.max(0, Math.trunc(body.priority)) : current.priority,
		}
		if (next.tags.length === 0 && next.note === '' && next.priority === 0) delete state.annotations[sessionId]
		else state.annotations[sessionId] = next
		await writeState(state)
		return { sessionId, annotation: next }
	})
}

/** Hard dependency: without Connection there is no authenticated route. */
export const inject = ['connection']
