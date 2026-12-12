// kb-lite DSH host plugin.
//
// All tool logic lives here. This module deliberately imports no
// @deepseek-ai/* packages: `applyPlugin(ctx, defineTool, opts)` receives the
// host's defineTool function from lib/index.js, which keeps everything here
// directly testable with a fake ctx/defineTool.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  EngineError,
  createChildProcessTransport,
  createEngineClient,
  resolvePythonPath,
} from './rpc.js'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_INGEST_TIMEOUT_MS = 300_000

// Load-time background sync: how long registration/boot keeps the event loop to
// itself before the pass starts, how often the dense warm-up is polled, and how
// long the pass waits for the model before giving up for this process.
const DEFAULT_SYNC_ON_LOAD_DELAY_MS = 250
const SYNC_ON_LOAD_DENSE_POLL_MS = 1_000
const DEFAULT_SYNC_ON_LOAD_DENSE_WAIT_MS = 60_000

const MAX_TOP_K = 50
const DEFAULT_TOP_K_SEARCH = 8
const DEFAULT_TOP_K_ASK = 5
const DEFAULT_MAX_FILES = 50
const MAX_MAX_FILES = 500
const DEFAULT_MAX_CHARS = 6000

const SEARCH_MODES = new Set(['auto', 'bm25', 'dense', 'hybrid'])

// Shared parameter fragments: the schema ships per tool, the source is one.
const KB_ROOT_PARAM = {
  kb_root: {
    type: 'string',
    description:
      'Absolute knowledge-base directory. Defaults to KB_LITE_ROOT or ~/.kb-lite.',
  },
}
const INCLUDE_SUPERSEDED_PARAM = {
  include_superseded: {
    type: 'boolean',
    description:
      'When false (default), documents whose front matter says status: superseded are down-weighted (x0.3). ' +
      'Set true to rank them normally.',
  },
}

/** Shared output renderer: never throws, always returns one text block. */
function renderJsonResult(_args, value) {
  let text
  try {
    text = JSON.stringify(value, null, 2)
  } catch {
    text = undefined
  }
  if (typeof text !== 'string') {
    try {
      text = String(value)
    } catch {
      text = '{"ok":false,"error":{"code":"render_failed","message":"result could not be rendered"}}'
    }
  }
  return [{ type: 'text', text }]
}

const TOOL_OUTPUT = {
  schema: { type: 'json' },
  render: renderJsonResult,
}

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}

function publicError(error) {
  const code =
    error && typeof error === 'object' && typeof error.code === 'string' && error.code
      ? error.code
      : 'internal_error'
  let message = 'unknown error'
  try {
    message = String(error && error.message ? error.message : error)
  } catch {
    message = 'unknown error'
  }
  return { code, message }
}

function resolveEnginePath(projectRoot, requested) {
  if (typeof requested === 'string' && requested.trim() !== '') {
    return path.isAbsolute(requested)
      ? path.normalize(requested)
      : path.resolve(projectRoot, requested)
  }
  // The engine lives under <package>/engine/. Accept the conventional names so
  // the Node and Python halves can evolve independently; kb_engine.py is the
  // canonical entry point.
  const candidates = [
    'kb_engine.py',
    'engine.py',
    'main.py',
    'server.py',
    'kb-lite.py',
    'kb_lite.py',
  ]
  for (const name of candidates) {
    const candidate = path.join(projectRoot, 'engine', name)
    if (fs.existsSync(candidate)) return candidate
  }
  return path.join(projectRoot, 'engine', 'kb_engine.py')
}

function packageRootFromModule() {
  try {
    return path.resolve(fileURLToPath(new URL('..', import.meta.url)))
  } catch {
    return process.cwd()
  }
}

/**
 * Whether the destructive `kb_clear` tool should be registered at all.
 *
 * Default is off: a session that never wipes a knowledge base should not carry
 * a delete-everything tool in its schema. Operators opt in per plugin row
 * (`config: { allowClear: true }`) or with `KB_LITE_ALLOW_CLEAR=1`.
 *
 * @param {object} [options]
 * @returns {boolean}
 */
function resolveAllowClear(options) {
  if (options && typeof options.allowClear === 'boolean') return options.allowClear
  const raw = process.env.KB_LITE_ALLOW_CLEAR
  if (typeof raw !== 'string' || raw.trim() === '') return false
  return ['1', 'true', 'yes', 'on'].includes(raw.trim().toLowerCase())
}

/**
 * Whether the plugin should run one background sync when it loads.
 *
 * Default is on: the index is derived data and a session should not have to
 * remember `kb_sync` before its first search. `KB_LITE_SYNC_ON_LOAD=0`
 * (or false/no/off) turns it off; an explicit `opts.syncOnLoad` boolean (the
 * plugin row's `config: { syncOnLoad: false }`) wins over the environment.
 *
 * @param {object} [options]
 * @returns {boolean}
 */
function resolveSyncOnLoad(options) {
  if (options && typeof options.syncOnLoad === 'boolean') return options.syncOnLoad
  const env = (options && options.env) || process.env
  const raw = env.KB_LITE_SYNC_ON_LOAD
  if (typeof raw !== 'string' || raw.trim() === '') return true
  return !['0', 'false', 'no', 'off'].includes(raw.trim().toLowerCase())
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    // A pending background sync must never keep the host process alive.
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
}

/**
 * Register the kb-lite tools on a DSH context. `kb_clear` is only registered
 * when `opts.allowClear` (or `KB_LITE_ALLOW_CLEAR`) turns it on.
 *
 * @param {object} ctx              DSH context (uses ctx.tools.register, ctx.effect)
 * @param {Function} defineTool     @deepseek-ai/dsh-tools defineTool
 * @param {object} [opts]
 * @param {string} [opts.kbRoot]    Default knowledge-base directory.
 * @param {string} [opts.projectRoot] Package root used to locate engine/kb_engine.py.
 * @param {string} [opts.enginePath] Explicit engine entry point.
 * @param {string} [opts.python]    Python executable (else KB_LITE_PYTHON, else python).
 * @param {string} [opts.cwd]       Engine child-process cwd. Default process.cwd().
 * @param {object} [opts.transport] Pre-built engine transport (tests/integration).
 * @param {Function} [opts.restart] Transport factory used for (re)starts.
 * @param {number} [opts.timeoutMs] Default request timeout (30 s).
 * @param {number} [opts.ingestTimeoutMs] Ingest timeout (300 s).
 * @param {boolean} [opts.allowClear] Register the destructive `kb_clear` tool.
 *   Default false, which keeps the tool out of the model's schema entirely.
 *   `KB_LITE_ALLOW_CLEAR=1` (or true/yes/on) has the same effect when the row
 *   carries no config.
 * @param {boolean} [opts.syncOnLoad] Run one background sync after registration.
 *   Default true; `KB_LITE_SYNC_ON_LOAD=0` (or false/no/off) turns it off. An
 *   explicit boolean wins over the environment. The sync is fire-and-forget:
 *   it never blocks or fails registration, and with no sync roots it is a
 *   no-op that does not even start the engine.
 * @param {number} [opts.syncOnLoadDelayMs] Delay before that pass starts (250 ms).
 * @param {number} [opts.syncOnLoadDenseWaitMs] How long the pass waits for the
 *   embedding model to finish loading before skipping itself (60 s).
 * @param {Function} [opts.log] Sink for background-sync notes. Default console.warn.
 * @returns {Function} dispose() - closes the engine; safe to call more than once.
 */
export function applyPlugin(ctx, defineTool, opts = {}) {
  if (typeof defineTool !== 'function') {
    throw new TypeError('applyPlugin requires defineTool from @deepseek-ai/dsh-tools')
  }
  if (!ctx || !ctx.tools || typeof ctx.tools.register !== 'function') {
    throw new TypeError('applyPlugin requires ctx.tools.register')
  }

  const options = opts && typeof opts === 'object' ? opts : {}
  const projectRoot = path.resolve(options.projectRoot ?? packageRootFromModule())
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS
  const ingestTimeoutMs = Number.isFinite(options.ingestTimeoutMs)
    ? options.ingestTimeoutMs
    : DEFAULT_INGEST_TIMEOUT_MS

  let client = null
  let disposed = false
  let cachedPython = null

  const syncOnLoadDelayMs = Number.isFinite(options.syncOnLoadDelayMs)
    ? Math.max(0, options.syncOnLoadDelayMs)
    : DEFAULT_SYNC_ON_LOAD_DELAY_MS
  const syncOnLoadDenseWaitMs = Number.isFinite(options.syncOnLoadDenseWaitMs)
    ? Math.max(0, options.syncOnLoadDenseWaitMs)
    : DEFAULT_SYNC_ON_LOAD_DENSE_WAIT_MS
  let syncOnLoadTimer = null
  // idle -> scheduled -> running -> done. One pass per process by construction:
  // the timer is cleared once it fires and nothing re-arms it.
  let loadSyncState = 'idle'

  function defaultKbRoot() {
    if (typeof options.kbRoot === 'string' && options.kbRoot.trim() !== '') {
      return path.resolve(options.kbRoot)
    }
    const fromEnv = process.env.KB_LITE_ROOT
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
      return path.resolve(fromEnv)
    }
    return path.join(os.homedir(), '.kb-lite')
  }

  function resolveKbRoot(value) {
    if (typeof value === 'string' && value.trim() !== '') return path.resolve(value)
    return defaultKbRoot()
  }

  function makeSpawnTransport() {
    const enginePath = resolveEnginePath(projectRoot, options.enginePath)
    if (!fs.existsSync(enginePath)) {
      throw new EngineError(
        'engine_not_found',
        `Python engine not found at ${enginePath}. Set opts.enginePath or install the engine/ directory.`,
      )
    }
    if (!cachedPython) {
      cachedPython = resolvePythonPath({
        python: options.python,
        env: options.env ?? process.env,
        probe: options.probePython,
      }).python
    }
    // Warm the embedding model lazily by default: the first `auto` search
    // answers from BM25 and loads the model in the background, so a session
    // never blocks ~14 s on the first query.
    const baseEnv = options.env ?? process.env
    const env = { ...baseEnv }
    if (env.KB_LITE_LAZY_DENSE === undefined) env.KB_LITE_LAZY_DENSE = '1'
    return createChildProcessTransport({
      argv: [cachedPython, enginePath],
      cwd: options.cwd ?? process.cwd(),
      env,
      spawnFn: options.spawnFn,
    })
  }

  function getClient() {
    if (disposed) throw new EngineError('engine_closed', 'kb-lite plugin has been disposed')
    if (client) return client
    const restart =
      typeof options.restart === 'function'
        ? options.restart
        : typeof options.createTransport === 'function'
          ? options.createTransport
          : options.transport
            ? undefined
            : makeSpawnTransport
    client = createEngineClient({
      transport: options.transport,
      restart,
      timeoutMs,
      backoffMs: options.backoffMs,
      restartLimit: options.restartLimit,
      killOnAbort: options.killOnAbort,
    })
    return client
  }

  function badRequest(message) {
    return new EngineError('bad_request', message)
  }

  function buildIngestParams(args) {
    const kbRoot = resolveKbRoot(args.kb_root)

    let rawPaths = args.paths
    if (typeof rawPaths === 'string') rawPaths = [rawPaths]
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
      throw badRequest('kb_ingest requires a non-empty paths array of absolute paths')
    }

    const paths = []
    for (const rawPath of rawPaths) {
      if (typeof rawPath !== 'string' || rawPath.trim() === '') {
        throw badRequest('kb_ingest paths entries must be non-empty strings')
      }
      const trimmed = rawPath.trim()
      if (path.isAbsolute(trimmed)) {
        paths.push(trimmed)
        continue
      }
      // Contract: paths must be absolute. We still try to be helpful: resolve a
      // relative path against the home directory, and if that does not exist,
      // say exactly what happened in the error text.
      const againstHome = path.resolve(os.homedir(), trimmed)
      if (fs.existsSync(againstHome)) {
        paths.push(againstHome)
        continue
      }
      throw new EngineError(
        'path_not_absolute',
        `kb_ingest paths must be absolute; '${trimmed}' was resolved against ` +
          `${os.homedir()} as '${againstHome}' and that path does not exist`,
      )
    }

    return {
      kb_root: kbRoot,
      paths,
      recursive: args.recursive !== false,
      force: args.force === true,
      prune: args.prune === true,
      max_files: clampInt(args.max_files, DEFAULT_MAX_FILES, 1, MAX_MAX_FILES),
      chunk_chars:
        args.chunk_chars === undefined || args.chunk_chars === null
          ? undefined
          : clampInt(args.chunk_chars, 1200, 200, 8000),
      chunk_overlap:
        args.chunk_overlap === undefined || args.chunk_overlap === null
          ? undefined
          : clampInt(args.chunk_overlap, 120, 0, 4000),
      with_embeddings:
        typeof args.with_embeddings === 'string' && args.with_embeddings.trim() !== ''
          ? args.with_embeddings.trim()
          : 'auto',
    }
  }

  function normalizeWeights(raw) {
    if (raw === undefined || raw === null) return undefined
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw badRequest(
        'weights must be an object like { "bm25": 1.0, "dense": 0.6, "boost": { "memory/": 1.3 } }',
      )
    }
    const out = {}
    for (const key of ['bm25', 'dense', 'rrf_k']) {
      if (raw[key] === undefined || raw[key] === null) continue
      const n = Number(raw[key])
      if (!Number.isFinite(n) || n < 0) {
        throw badRequest(`weights.${key} must be a non-negative number`)
      }
      out[key] = n
    }
    if (raw.boost !== undefined && raw.boost !== null) out.boost = raw.boost
    if (raw.recency !== undefined && raw.recency !== null) {
      if (typeof raw.recency !== 'object' || Array.isArray(raw.recency)) {
        throw badRequest('weights.recency must be an object like { "half_life_days": 30, "min": 0.25 }')
      }
      out.recency = raw.recency
    }
    if (raw.rerank !== undefined && raw.rerank !== null) {
      const ok = typeof raw.rerank === 'boolean' || (typeof raw.rerank === 'object' && !Array.isArray(raw.rerank))
      if (!ok) throw badRequest('weights.rerank must be a boolean or an object like { "top_n": 24 }')
      out.rerank = raw.rerank
    }
    return Object.keys(out).length > 0 ? out : undefined
  }

  function requireQuery(args, toolName) {
    if (typeof args.query !== 'string' || args.query.trim() === '') {
      throw badRequest(`${toolName} requires a non-empty query string`)
    }
    return args.query
  }

  function buildSearchParams(args) {
    const query = requireQuery(args, 'kb_search')
    let mode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : 'auto'
    if (mode === '') mode = 'auto'
    if (!SEARCH_MODES.has(mode)) {
      throw badRequest(`kb_search mode must be one of: ${[...SEARCH_MODES].join(', ')}`)
    }
    const weights = normalizeWeights(args.weights)
    return {
      kb_root: resolveKbRoot(args.kb_root),
      query,
      top_k: clampInt(args.top_k, DEFAULT_TOP_K_SEARCH, 1, MAX_TOP_K),
      mode,
      ...(weights ? { weights } : {}),
    }
  }

  function buildAskParams(args) {
    const weights = normalizeWeights(args.weights)
    return {
      kb_root: resolveKbRoot(args.kb_root),
      query: requireQuery(args, 'kb_ask'),
      top_k: clampInt(args.top_k, DEFAULT_TOP_K_ASK, 1, MAX_TOP_K),
      max_chars: clampInt(args.max_chars, DEFAULT_MAX_CHARS, 1, 200_000),
      ...(weights ? { weights } : {}),
    }
  }

  function buildStatsParams(args) {
    return { kb_root: resolveKbRoot(args.kb_root) }
  }

  function buildClearParams(args) {
    if (args.confirm !== true) {
      throw new EngineError(
        'confirm_required',
        'kb_clear requires confirm: true because it deletes the whole knowledge base',
      )
    }
    return { kb_root: resolveKbRoot(args.kb_root), confirm: true }
  }

  const builders = {
    ingest: buildIngestParams,
    search: buildSearchParams,
    ask: buildAskParams,
    stats: buildStatsParams,
    clear: buildClearParams,
  }

  async function runTool(op, rawArgs, exec) {
    try {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const params = builders[op](args)
      const engine = getClient()
      const result = await engine.request(op, params, {
        signal: exec && exec.signal ? exec.signal : undefined,
        timeoutMs: op === 'ingest' ? ingestTimeoutMs : timeoutMs,
      })
      const body =
        result && typeof result === 'object' && !Array.isArray(result) ? result : { result }
      return { ok: true, ...body }
    } catch (error) {
      return { ok: false, error: publicError(error) }
    }
  }

  // --- index freshness + memory-root sync -------------------------------------
  // The index is derived data: memory roots are authoritative. These helpers
  // answer "is the index older than the files?" without reading file contents,
  // and let one tool dump only the changed files back into the index.
  const DOC_EXTS = new Set(['.md', '.markdown', '.txt', '.pdf'])
  const SKIP_DIRS = new Set(['node_modules', '.git', '.kb-lite-memory', '.tmp-backup', 'dist'])

  function configuredSyncRoots(kbRoot) {
    if (Array.isArray(options.syncRoots) && options.syncRoots.length > 0) {
      return options.syncRoots.map((entry) => path.resolve(String(entry)))
    }
    const raw = (options.env ?? process.env).KB_LITE_SYNC_ROOTS
    if (typeof raw === 'string' && raw.trim() !== '') {
      return raw
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => path.resolve(entry))
    }
    // Third source: <kb_root>/sync-roots.json — editable without touching the
    // host process environment or restarting DSH.
    try {
      const parsed = JSON.parse(
        fs.readFileSync(path.join(kbRoot, 'sync-roots.json'), 'utf8').replace(/^\uFEFF/, ''),
      )
      const list = Array.isArray(parsed) ? parsed : parsed && parsed.roots
      if (Array.isArray(list)) {
        return list
          .map((entry) => String(entry).trim())
          .filter(Boolean)
          .map((entry) => path.resolve(entry))
      }
    } catch {}
    return []
  }

  function readSyncState(kbRoot) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(kbRoot, 'sync-state.json'), 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
    return {}
  }

  function writeSyncState(kbRoot, patch) {
    const next = { ...readSyncState(kbRoot), ...patch }
    try {
      fs.mkdirSync(kbRoot, { recursive: true })
      fs.writeFileSync(path.join(kbRoot, 'sync-state.json'), JSON.stringify(next, null, 2))
    } catch {}
    return next
  }

  function appendSyncLog(kbRoot, entry) {
    try {
      fs.mkdirSync(kbRoot, { recursive: true })
      fs.appendFileSync(path.join(kbRoot, 'sync-log.jsonl'), `${JSON.stringify(entry)}\n`)
    } catch {}
  }

  function indexBuiltAt(kbRoot) {
    try {
      return fs.statSync(path.join(kbRoot, 'manifest.json')).mtimeMs
    } catch {
      return 0
    }
  }

  function scanNewer(roots, sinceMs, maxFiles) {
    const files = []
    let newestMs = 0
    let newestPath = null
    const walk = (dir, depth) => {
      if (files.length >= maxFiles || depth > 8) return
      let entries
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) walk(full, depth + 1)
          continue
        }
        if (!entry.isFile()) continue
        if (!DOC_EXTS.has(path.extname(entry.name).toLowerCase())) continue
        let stat
        try {
          stat = fs.statSync(full)
        } catch {
          continue
        }
        if (stat.mtimeMs > newestMs) {
          newestMs = stat.mtimeMs
          newestPath = full
        }
        if (stat.mtimeMs > sinceMs) files.push(full)
        if (files.length >= maxFiles) return
      }
    }
    for (const root of roots) walk(root, 0)
    return { files, newestMs, newestPath }
  }

  // The freshness scan walks every sync root synchronously, so back-to-back
  // tool calls (search then ask) reuse one result for a short window.
  const FRESHNESS_TTL_MS = 3_000
  let lastFreshness = null

  async function freshness(kbRootArg) {
    const kbRoot = resolveKbRoot(kbRootArg)
    const now = Date.now()
    if (
      lastFreshness &&
      lastFreshness.kbRoot === kbRoot &&
      now - lastFreshness.at < FRESHNESS_TTL_MS
    ) {
      return lastFreshness.value
    }
    const roots = configuredSyncRoots(kbRoot)
    let value
    if (roots.length === 0) {
      value = { sync_roots: 0, newer_count: 0, indexed_at: null, last_sync_at: null }
    } else {
      const builtAt = indexBuiltAt(kbRoot)
      const scan = scanNewer(roots, builtAt, 5000)
      value = {
        sync_roots: roots.length,
        indexed_at: builtAt ? new Date(builtAt).toISOString() : null,
        index_age_ms: builtAt ? Date.now() - builtAt : null,
        newer_count: scan.files.length,
        newest_path: scan.newestPath,
        newest_at: scan.newestMs ? new Date(scan.newestMs).toISOString() : null,
        last_sync_at: readSyncState(kbRoot).last_sync_at ?? null,
      }
    }
    lastFreshness = { kbRoot, at: now, value }
    return value
  }

  async function withFreshness(value, rawArgs) {
    if (!value || value.ok !== true) return value
    try {
      return { ...value, ...(await freshness(rawArgs && rawArgs.kb_root)) }
    } catch {
      return value
    }
  }

  async function withStaleWarning(value, rawArgs) {
    if (!value || value.ok !== true) return value
    try {
      const fresh = await freshness(rawArgs && rawArgs.kb_root)
      const warnings = Array.isArray(value.warnings) ? [...value.warnings] : []
      if (fresh.newer_count > 0) {
        warnings.push(
          `index is older than ${fresh.newer_count} changed file(s) across ${fresh.sync_roots} sync root(s); ` +
            'call kb_sync to refresh (kb_search/kb_ask results may be stale)',
        )
      }
      return { ...value, ...fresh, warnings }
    } catch {
      return value
    }
  }

  /** Dump only the changed memory files into the index (no full rebuild). */
  async function runSync(rawArgs, exec, meta = {}) {
    const started = Date.now()
    try {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      const kbRoot = resolveKbRoot(args.kb_root)
      const roots = configuredSyncRoots(kbRoot)
      if (roots.length === 0) {
        return {
          ok: false,
          error: {
            code: 'no_sync_roots',
            message:
              'no sync roots configured; set KB_LITE_SYNC_ROOTS (path-delimiter separated) or opts.syncRoots',
          },
        }
      }
      const maxFiles = clampInt(args.max_files, 200, 1, MAX_MAX_FILES)
      const builtAt = indexBuiltAt(kbRoot)
      const scan = scanNewer(roots, builtAt, maxFiles)
      let ingest = null
      if (scan.files.length > 0) {
        const engine = getClient()
        ingest = await engine.request(
          'ingest',
          {
            kb_root: kbRoot,
            paths: scan.files,
            recursive: false,
            force: false,
            prune: args.prune === true,
            max_files: maxFiles,
            with_embeddings: 'auto',
          },
          {
            signal: exec && exec.signal ? exec.signal : undefined,
            timeoutMs: ingestTimeoutMs,
          },
        )
      }
      const finishedAt = new Date().toISOString()
      const state = writeSyncState(kbRoot, {
        last_sync_at: finishedAt,
        last_changed: scan.files.length,
      })
      appendSyncLog(kbRoot, {
        at: finishedAt,
        // `trigger` keeps an automatic pass distinguishable from a tool call in
        // sync-log.jsonl; the audit only reads `at`, so the field is additive.
        trigger: typeof meta.trigger === 'string' ? meta.trigger : 'tool',
        changed: scan.files.length,
        added: ingest?.added ?? 0,
        updated: ingest?.updated ?? 0,
        skipped: ingest?.skipped ?? 0,
        pending: ingest?.pending ?? 0,
        elapsed_ms: Date.now() - started,
      })
      return {
        ok: true,
        changed: scan.files.length,
        added: ingest?.added ?? 0,
        updated: ingest?.updated ?? 0,
        skipped: ingest?.skipped ?? 0,
        pending: ingest?.pending ?? 0,
        errors: Array.isArray(ingest?.errors) ? ingest.errors : [],
        indexed_at: indexBuiltAt(kbRoot) ? new Date(indexBuiltAt(kbRoot)).toISOString() : null,
        newest_path: scan.newestPath,
        last_sync_at: state.last_sync_at,
        elapsed_ms: Date.now() - started,
      }
    } catch (error) {
      return { ok: false, error: publicError(error) }
    }
  }

  // --- background sync on load ------------------------------------------
  // The index is derived data, so a session should not have to call kb_sync
  // before it can trust a search. One pass runs after registration, on a timer,
  // through the same runSync() the tool uses: same root resolution, same
  // scanNewer(), same ingest op, same sync-log.jsonl. It is fire-and-forget -
  // a failure is a console/engine.log line and nothing else - and it is a
  // silent no-op when no sync roots are configured (no engine is started).

  // Every sync pass (load-time and kb_sync) is chained on one promise, so two
  // passes never scan, ingest or rewrite sync-state.json at the same time. The
  // engine itself answers one request at a time, so the queue only keeps the
  // Node half from interleaving its own state writes; it adds no lock file and
  // cannot deadlock (each link settles with the pass it wraps).
  let syncTail = Promise.resolve()

  function withSyncLock(task) {
    const run = syncTail.then(() => task())
    syncTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  function backgroundNote(message) {
    try {
      if (typeof options.log === 'function') options.log(message)
      else console.warn(message)
    } catch {
      // A log sink that throws must not turn into a sync failure.
    }
  }

  /**
   * True when running the sync now cannot pull the embedding model into memory
   * inside the engine's request loop. The engine handles one request at a time,
   * so encoding inside the ingest would freeze the loop for the ~14 s load and
   * the session's first query would queue behind it. Instead we start the
   * warm-up `auto` search would start anyway (the load runs in a daemon thread,
   * the loop keeps answering BM25) and wait for it outside the engine.
   *
   * Returns true when syncing now is safe: no dense stack, model already
   * resident, load already attempted and failed (encode then fails fast and the
   * engine logs it), or the engine is unreachable (the sync reports that).
   */
  async function denseReadyForIngest(engine, budgetMs) {
    const deadline = Date.now() + budgetMs
    for (;;) {
      let probe
      try {
        probe = await engine.request('warmup', { wait: false }, { timeoutMs })
      } catch {
        return true
      }
      if (!probe || probe.dense !== true) return true
      if (probe.loaded === true) return true
      if (probe.loading !== true) return true
      // Still loading: waiting longer is cheaper than a stalled first query.
      if (disposed || Date.now() >= deadline) return false
      await sleep(SYNC_ON_LOAD_DENSE_POLL_MS)
    }
  }

  async function runLoadSync() {
    if (disposed || (loadSyncState !== 'scheduled' && loadSyncState !== 'idle')) return
    loadSyncState = 'running'
    try {
      const kbRoot = defaultKbRoot()
      // No roots configured: no-op. Checked before getClient() so the engine
      // process is not started for a session that never syncs anything.
      if (configuredSyncRoots(kbRoot).length === 0) return
      const engine = getClient()
      if (!(await denseReadyForIngest(engine, syncOnLoadDenseWaitMs))) {
        backgroundNote(
          '[kb-lite] load-time sync skipped: the embedding model is still loading; call kb_sync to retry',
        )
        return
      }
      const result = await withSyncLock(() => runSync({}, null, { trigger: 'load' }))
      if (!result || result.ok !== true) {
        const code = result && result.error ? result.error.code : 'unknown_error'
        backgroundNote(`[kb-lite] load-time sync failed (${code}); the index was left as it was`)
        return
      }
      // The freshness cache (3 s TTL) may hold pre-sync numbers.
      lastFreshness = null
    } catch (error) {
      if (!disposed) {
        const message = error && error.message ? error.message : String(error)
        backgroundNote(`[kb-lite] load-time sync failed: ${message}`)
      }
    } finally {
      loadSyncState = 'done'
    }
  }

  const toolDefinitions = [
    {
      name: 'kb_ingest',
      description:
        'Ingest local documents (Markdown, TXT, PDF) into the kb-lite knowledge base. ' +
        'paths must be absolute; directories are expanded recursively by default. ' +
        'Returns counts for added/updated/skipped files plus per-file errors and pending work.',
      output: TOOL_OUTPUT,
      parameters: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          required: true,
          description:
            'Absolute file or directory paths to ingest. Relative paths are rejected (they are only resolved against the home directory to report a useful error).',
        },
        ...KB_ROOT_PARAM,
        recursive: {
          type: 'boolean',
          description: 'Recursively expand directory paths (default true).',
        },
        force: {
          type: 'boolean',
          description: 'Re-parse and re-index unchanged files (default false).',
        },
        prune: {
          type: 'boolean',
          description:
            'Remove indexed documents whose files no longer exist under the given paths (default false).',
        },
        max_files: {
          type: 'integer',
          description:
            'Maximum files processed in one call, clamped to 1..500 (default 50). Extra files are reported as pending.',
        },
        chunk_chars: {
          type: 'integer',
          description:
            'Characters per chunk for this ingest, clamped to 200..8000 (default 1200). Changing it re-chunks every indexed document on the next ingest.',
        },
        chunk_overlap: {
          type: 'integer',
          description:
            'Characters shared by neighbouring chunks, clamped to 0..chunk_chars/2 (default 120). Changing it re-chunks every indexed document.',
        },
        with_embeddings: {
          type: 'string',
          description: 'Embedding policy: "auto" (default), "on", or "off".',
        },
      },
      async execute(args, exec) {
        const value = await runTool('ingest', args, exec)
        if (value && value.ok === true) {
          try {
            const kbRoot = resolveKbRoot(args && args.kb_root)
            const at = new Date().toISOString()
            writeSyncState(kbRoot, { last_ingest_at: at })
            appendSyncLog(kbRoot, {
              at,
              kind: 'ingest',
              added: value.added ?? 0,
              updated: value.updated ?? 0,
              skipped: value.skipped ?? 0,
            })
          } catch {}
        }
        return value
      },
    },
    {
      name: 'kb_search',
      description:
        'Search the kb-lite knowledge base and return ranked chunks with path, heading, line range, score and snippet. ' +
        'Uses BM25 by default and hybrid retrieval when embeddings are available.',
      output: TOOL_OUTPUT,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'Search query (Chinese or English).',
        },
        ...KB_ROOT_PARAM,
        top_k: {
          type: 'integer',
          description: 'Number of hits to return, clamped to 1..50 (default 8).',
        },
        mode: {
          type: 'string',
          description: 'Retrieval mode: auto (default), bm25, dense, or hybrid.',
        },
        weights: {
          type: 'json',
          description:
            'Optional ranking weights: { "bm25": 1.0, "dense": 0.6, "rrf_k": 60, ' +
            '"boost": { "<path substring>": multiplier }, ' +
            '"recency": { "half_life_days": 30, "min": 0.25, "max": 1.0 } }. ' +
            'boost 按最长匹配生效；recency 让旧文档按半衰期衰减。每个命中都带 score_detail 分解。',
        },
        ...INCLUDE_SUPERSEDED_PARAM,
      },
      async execute(args, exec) {
        return withStaleWarning(await runTool('search', args, exec), args)
      },
    },
    {
      name: 'kb_ask',
      description:
        'Retrieve the best evidence passages for a question, returned verbatim with source path, heading, line range and page. ' +
        'Use this before answering questions about documents in the knowledge base.',
      output: TOOL_OUTPUT,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: 'Question or query to retrieve evidence for.',
        },
        ...KB_ROOT_PARAM,
        top_k: {
          type: 'integer',
          description: 'Number of evidence passages, clamped to 1..50 (default 5).',
        },
        max_chars: {
          type: 'integer',
          description: 'Total character budget for evidence text (default 6000).',
        },
        weights: {
          type: 'json',
          description:
            'Optional ranking weights, same shape as kb_search: { "bm25", "dense", "rrf_k", ' +
            '"boost": { "<path substring>": multiplier }, "recency": { "half_life_days", "min", "max" } }.',
        },
        ...INCLUDE_SUPERSEDED_PARAM,
      },
      async execute(args, exec) {
        return withStaleWarning(await runTool('ask', args, exec), args)
      },
    },
    {
      name: 'kb_stats',
      description:
        'Report knowledge-base statistics: document/chunk counts, dense retrieval availability, size, update time, ' +
        'up to 50 indexed paths, plus `orphaned` (indexed but the source file is gone) and `superseded` ' +
        '(Markdown front matter says status: superseded) counts.',
      output: TOOL_OUTPUT,
      parameters: {
        ...KB_ROOT_PARAM,
      },
      async execute(args, exec) {
        return withFreshness(await runTool('stats', args, exec), args)
      },
    },
    {
      name: 'kb_sync',
      description:
        'Refresh the knowledge base from the configured memory roots: scans them for files changed since the ' +
        'index was built and ingests only those (no full rebuild). Reports changed/added/updated counts and ' +
        'appends one line to sync-log.jsonl, which the weekly audit reads. Roots come from KB_LITE_SYNC_ROOTS ' +
        '(path-delimiter separated) or the plugin config; the index is derived data, the roots stay authoritative. ' +
        'One pass of the same work also runs in the background when the plugin loads (KB_LITE_SYNC_ON_LOAD=0 ' +
        'disables that), so call this tool when a pass was skipped or when memory changed during the session.',
      output: TOOL_OUTPUT,
      parameters: {
        ...KB_ROOT_PARAM,
        max_files: {
          type: 'integer',
          description: 'Maximum changed files to ingest in this call, clamped to 1..500 (default 200).',
        },
        prune: {
          type: 'boolean',
          description: 'Also drop indexed documents whose files no longer exist under the sync roots (default false).',
        },
      },
      async execute(args, exec) {
        return withSyncLock(() => runSync(args, exec))
      },
    },
    {
      name: 'kb_clear',
      description:
        'Delete every document and index file in the kb-lite knowledge base. Requires confirm: true.',
      output: TOOL_OUTPUT,
      parameters: {
        confirm: {
          type: 'boolean',
          description: 'Must be true; otherwise the tool refuses to clear the knowledge base.',
        },
        ...KB_ROOT_PARAM,
      },
      async execute(args, exec) {
        return runTool('clear', args, exec)
      },
    },
  ]

  const clearEnabled = resolveAllowClear(options)
  const registeredTools = clearEnabled
    ? toolDefinitions
    : toolDefinitions.filter((definition) => definition.name !== 'kb_clear')

  for (const definition of registeredTools) {
    ctx.tools.register(defineTool(definition))
  }

  function dispose() {
    if (disposed) return
    disposed = true
    // A pass that has not started yet is cancelled; one already running hits
    // engine_closed and is swallowed by runLoadSync().
    if (syncOnLoadTimer) {
      clearTimeout(syncOnLoadTimer)
      syncOnLoadTimer = null
    }
    loadSyncState = 'done'
    if (!client) return
    const closing = client
    client = null
    return closing.close()
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      const pending = dispose()
      if (pending && typeof pending.then === 'function') pending.catch(() => {})
    })
  }

  // Fire-and-forget: registration and the first query never wait for it, and
  // nothing about the host boot depends on its outcome.
  if (resolveSyncOnLoad(options)) {
    loadSyncState = 'scheduled'
    syncOnLoadTimer = setTimeout(() => {
      syncOnLoadTimer = null
      void runLoadSync()
    }, syncOnLoadDelayMs)
    if (syncOnLoadTimer && typeof syncOnLoadTimer.unref === 'function') syncOnLoadTimer.unref()
  }

  return dispose
}
