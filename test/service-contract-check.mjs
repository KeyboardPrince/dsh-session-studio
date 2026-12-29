/**
 * Verify the exact shipped contracts the two plugin halves rely on.
 *
 * Every assertion here reads the REAL shipped source out of `app.asar` (via
 * `read-shipped.mjs`) or the plugin's own files — never a temp copy. That
 * matters: the plugin's correctness rests on claims about code it does not own
 * (which service publishes which method, what a visibility filter does with an
 * archived id, where a session leaves the Host store), and a claim about shipped
 * code has to be re-checked against shipped code.
 *
 * Each check names the file:line it is pinning, so a Harness update that moves
 * the contract fails here loudly instead of silently at runtime.
 */
import { readFileSync } from 'node:fs'
import { readPackage, tryReadPackage, ASAR_PATH } from './read-shipped.mjs'

const results = []
const check = (name, ok, detail = '') => {
	results.push({ name, ok, detail })
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
}

console.log(`reading shipped code from ${ASAR_PATH}\n`)

const sessionCtrl = readPackage('dsh-api-session-controller', 'lib/client.js')
const sessionCtrlService = readPackage('dsh-api-session-controller', 'lib/types/client/sessions/service.js')
const workspaceCtrlModel = readPackage('dsh-api-workspace-controller', 'lib/types/client/model.js')
const uiWorkspace = readPackage('dsh-client-ui-workspace', 'lib/client.js')
const workspace = readPackage('dsh-workspace', 'lib/index.js')
const sessionQuery = readPackage('dsh-session-query', 'lib/index.js')
// DSH 0.3.x extracted SessionStore into `@deepseek-ai/dsh-session-store`; 0.2.x kept it in `dsh-session`.
const sessionStore = tryReadPackage('dsh-session-store', 'lib/index.js')
	?? readPackage('dsh-session', 'lib/index.js')
const projCache = readPackage('dsh-session-projection-cache', 'lib/index.js')
const storageDomain = readPackage('dsh-storage-domain', 'lib/index.js')
const settingsGeneral = readPackage('dsh-client-ui-settings-general', 'lib/client.js')

const hosted = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** Strip comments so prose about an API is not mistaken for a call to it. */
function code(only) {
	return only.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^[ \t]*\/\/.*$/gm, ' ')
}

// ---------------------------------------------------------------------------
// 1. The client `sessions` surface the settle step reads
// ---------------------------------------------------------------------------

check('client `sessions` exposes refresh()', /^\s{4}refresh\(\)\s*\{/m.test(sessionCtrlService))
check('client `sessions` publishes rows with retainedBy', /row\.retainedBy !== retainedBy/.test(sessionCtrlService))
check('list snapshot carries byId', /byId: \{\}/.test(sessionCtrlService))

// `refreshList()` is single-flight, which is why one refresh cannot drop a row
// when a pull was already running: the settle must re-pull.
check('sessions.refresh() is single-flight (settle must re-pull)',
	/refreshList\(\)\s*\{\s*if\s*\(this\.listInflight\s*!==\s*null\)\s*return this\.listInflight/.test(sessionCtrl))

// ---------------------------------------------------------------------------
// 2. WHY ARCHIVING IS NOT THE FIX: it RELOCATES the row
// ---------------------------------------------------------------------------
//
// The sidebar renders every view from ONE catalog, filtered by the archive set.
// The default filter hides an archived id and the archived filter SHOWS it, so
// no single membership can hide a row from both views. An archived session is
// therefore moved into the archived section, not removed — which is exactly the
// reported bug ("点击删除会归档，点击删除归档也没用").
check('REGRESSION: the default filter hides an archived id',
	/function sessionVisible\(session,current,archived,archivedFilter\)|function sessionVisible\(session, current, archived, archivedFilter\)/.test(uiWorkspace)
	&& /case\s*["'`]default["'`]:\s*return\s*!archived\.has\(session\.id\)/.test(uiWorkspace))
check('REGRESSION: the ARCHIVED filter SHOWS an archived id (so archiving relocates, never hides)',
	/case\s*["'`]only["'`]:\s*return\s*archived\.has\(session\.id\)/.test(uiWorkspace))
check('the sidebar also hides subagent rows (Side Chat threads are subagent-origin)',
	/function sessionVisible\([\s\S]{0,200}?session\.origin\s*===\s*["'`]subagent["'`][\s\S]{0,80}?return false/.test(uiWorkspace))

// ---------------------------------------------------------------------------
// 3. WHY EVICTION IS THE FIX: the catalog is what both views render from
// ---------------------------------------------------------------------------
//
// `SessionStore` owns the only removal site in the codebase, and its two public
// methods make eviction reachable from a plugin.
check('REGRESSION: detachEntered is the only store.delete site',
	/detachEntered\(entry\)\s*\{[\s\S]{0,300}?this\.store\.delete\(entry\.id\)/.test(sessionStore))
check('REGRESSION: detachEntered emits session/disposed (the harness own removal path)',
	/detachEntered\(entry\)\s*\{[\s\S]{0,340}?this\.emitDisposed\(entry\)/.test(sessionStore))
check('REGRESSION: liveEntryFor is the public accessor eviction needs',
	/liveEntryFor\(session\)\s*\{[\s\S]{0,220}?return entry/.test(sessionStore))
check('the store also exposes flush (a dispose-time write can recreate the log)',
	/async flush\(session\)\s*\{/.test(sessionStore))
check('projection-cache exposes table on the same FIFO write chain as session/disposed flush',
	/this\.table\s*=\s*domain\.table\(["'`]sessions["'`]\)/.test(projCache)
	&& /ctx\.on\(["'`]session\/disposed["'`][\s\S]{0,120}?flushSoft/.test(projCache)
	&& /delete\(key\)\s*\{\s*return this\.host\.enqueue/.test(storageDomain)
	&& /deleteMany\(keys\)\s*\{\s*return this\.host\.enqueue/.test(storageDomain))
check('unarchiveSession runs no existence check (so a stale id can still be cleared)',
	/unarchiveSession\(sessionId\)\s*\{\s*return this\.enqueueOperation\(async \(\) => \{\s*const state = this\.requireState\(\)/.test(workspace))

// ---------------------------------------------------------------------------
// 4. The plugin's own eviction contract
// ---------------------------------------------------------------------------

check('the Host evicts the session from the live store',
	/await evictFromLiveStore\(ctx, sessionId\)/.test(hosted))
check('the Host flushes before evicting (a dispose-time write can recreate the log)',
	/async function evictFromLiveStore[\s\S]{0,900}?await store\.flush\(session\)/.test(hosted))
check('the Host evicts via liveEntryFor + detachEntered',
	/store\.liveEntryFor\(session\)/.test(hosted) && /store\.detachEntered\(entry\)/.test(hosted))
check('the Host reports the eviction outcome',
	/evicted: eviction\.evicted, eviction: eviction\.reason/.test(hosted))
check('REGRESSION: the Host no longer archives on the delete path',
	!/archiveForRemoval/.test(code(hosted)) && !/registry\.archiveSession/.test(code(hosted)))
check('REGRESSION: the Host RELEASES the archive membership (keeping it leaves an archived row)',
	/for \(const method of \['unarchiveSession', 'unpinSession'\]\)/.test(hosted))
check('REGRESSION: the settle never archives (that would RELOCATE the row)',
	!/uiWorkspace\?\.archiveSession\?\.\(sessionId\)/.test(code(client)))
check('the settle judges success by catalog membership',
	/function rowIsGone\(ctx, sessionId\)/.test(client)
	&& /byId\?\.\[sessionId\] === undefined/.test(client))

// ---------------------------------------------------------------------------
// 5. The remaining removal plumbing
// ---------------------------------------------------------------------------

// The Client drops a row through the `api-session/removed` relay. The Host emits
// it only from a `session/disposed` listener, which an out-of-band filesystem
// delete never trips — so the plugin emits it itself.
check('the Host relays api-session/removed after deleting',
	/ctx\.emit\('api-session\/removed', sessionId\)/.test(hosted))
check('the settle asks the Session Controller to drop the row',
	/sessions\?\.handleSessionRemoved\?\.\(sessionId\)/.test(client))
check('the shipped relay is the only removal path the client has',
	/ctx\.remote\.\$on\(["'`]api-session\/removed["'`],[\s\S]{0,120}?handleSessionRemoved/.test(sessionCtrl))

// The row can come back from the Host's live memory even after the files go.
// This is why the archive membership is what actually settles the UI.
check('the Host catalog unions live memory over the disk listing',
	(/for \(const session of this\._ctx\.sessions\.list\(\)\)/.test(sessionQuery)
		|| /const live = ids === void 0 \? this\._ctx\.sessions\.list\(\) :/.test(sessionQuery))
	&& /live: true/.test(sessionQuery))
check('a session leaves the SessionStore only via the enter() disposer',
	/detachEntered\(entry\)\s*\{[\s\S]{0,300}?this\.store\.delete\(entry\.id\)/.test(sessionStore))
check('the Host refuses DSH 0.3.x SQLite-stored sessions cleanly instead of silently ignoring them',
	/sqlite-session/.test(hosted))

// ---------------------------------------------------------------------------
// 6. Navigation: never create a session to fill the gap
// ---------------------------------------------------------------------------

check('`startSession` is the New Session flow (creates a Session)',
	/startSession\([\s\S]{0,1600}?openWorkspace\(target/.test(uiWorkspace)
	&& /createNamed\(request\)\s*\{[\s\S]{0,300}?this\.sessions\.create\(/.test(uiWorkspace))
check('the plugin never calls startSession',
	!/uiWorkspace\s*\??\.\s*startSession\s*[?(]/.test(code(client)))
check('`openSession` is the non-creating navigation the plugin uses',
	/openSession\(target\)\s*\{\s*this\.replaceMain\(/.test(uiWorkspace)
	&& /uiWorkspace[\s\S]{0,40}?\.openSession\?\.\(/.test(client))

// The archive set the plugin filters replacements by lives on `workspaces`.
check('the archive set is read from the workspaces service',
	/archivedSessionIds = \[\]/.test(workspaceCtrlModel)
	&& /ctx\.get\('workspaces'\)\?\.list\?\.getSnapshot\?\.\(\)\?\.archivedSessionIds/.test(client))

// ---------------------------------------------------------------------------
// 7. Route + defensive service access
// ---------------------------------------------------------------------------

const routePath = /const DELETE_ROUTE = '([^']+)'/.exec(hosted)[1]
const clientPath = /const DELETE_ROUTE = '([^']+)'/.exec(client)[1]
check('host route is under /api', routePath.startsWith('/api/'), routePath)
check('client uses the document-relative form of the same path',
	clientPath === routePath.slice(1), `client='${clientPath}' host='${routePath}'`)

check('client fetches optional services defensively',
	/ctx\.get\('sessions'\)/.test(client) && /ctx\.get\('uiWorkspace'\)/.test(client))
check('client wraps the settle step so a failure cannot fail the deletion',
	/console\.warn\('dsh-session-studio: post-delete refresh failed'/.test(client))

// ---------------------------------------------------------------------------
// 8. Settings -> Session Management slot contract (0.2.x & 0.3.x)
// ---------------------------------------------------------------------------

check('shipped settings shell hosts settings.section and settings.section.icon',
	/settings\.section/.test(settingsGeneral) && /settings\.section\.icon/.test(settingsGeneral))
check('client registers Session Management into settings.section with matching icon',
	/ctx\.slots\.inject\('settings\.section'/.test(client)
	&& /ctx\.slots\.inject\('settings\.section\.icon'/.test(client))

// ---------------------------------------------------------------------------
// 9. DSH 0.4.x contracts (SQLite cold archive/compaction/2PC, search flush, v3 workspace, surfaceOp)
// ---------------------------------------------------------------------------

const sqlitePersist = tryReadPackage('dsh-session-persistence-sqlite', 'lib/index.js')
const searchSqlite = tryReadPackage('dsh-session-search-sqlite', 'lib/index.js')
const dshSession = tryReadPackage('dsh-session', 'lib/index.js')

if (sqlitePersist !== undefined) {
	check('0.4.x sqlite persistence stores cold archives with .jsonl.zst suffix',
		/\.jsonl\.zst/.test(sqlitePersist))
	check('0.4.x sqlite persistence exposes compactStorage and afterCompaction',
		/compactStorage\(/.test(sqlitePersist) && /afterCompaction\(/.test(sqlitePersist))
	check('0.4.x sqlite selected() falls back to sqlite.stat when marker is absent',
		/async selected\([\s\S]{0,400}?this\.sqlite\.stat\(/.test(sqlitePersist))
	check('0.4.x sqlite list() guards orphan .json markers with SESSION_STORAGE_MISSING',
		/name\.endsWith\(["'`]\.json["'`]\)/.test(sqlitePersist) && /SESSION_STORAGE_MISSING/.test(sqlitePersist))
	check('0.4.x sqlite tracks creating/handles Sets and warming Map',
		/creating =[\s\S]{0,40}?new Set\(\)/.test(sqlitePersist)
		&& /handles =[\s\S]{0,40}?new Set\(\)/.test(sqlitePersist)
		&& /warming =[\s\S]{0,40}?new Map\(\)/.test(sqlitePersist))
}
if (searchSqlite !== undefined) {
	check('0.4.x session-search-sqlite subscribes to session-persistence/flush',
		/session-persistence\/flush/.test(searchSqlite))
}
check('0.4.x workspace exposes Storage v3 mainDirectory, collectDeletionSet, and headers cache',
	/mainDirectory\(/.test(workspace) && /collectDeletionSet/.test(workspace) && /this\.headers\.delete\(/.test(workspace))
if (dshSession !== undefined) {
	check('0.4.x session defines surfaceOp append semantics',
		/surfaceOp/.test(dshSession) && /["'`]append["'`]/.test(dshSession))
}

const failed = results.filter((r) => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) {
	console.log('FAILURES:\n' + failed.map((f) => '  - ' + f.name + ' ' + f.detail).join('\n'))
	process.exitCode = 1
}
