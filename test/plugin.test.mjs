#!/usr/bin/env node
// Unit tests for lib/plugin.js: a fake DSH ctx + in-memory engine transport.
// No Python process and no @deepseek-ai/* package is required.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { applyPlugin } from '../lib/plugin.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 2_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(1)
  }
  throw new Error(`waitFor timed out: ${label}`)
}

function makeFakeCtx() {
  return {
    tools: {
      registered: [],
      register(definition) {
        this.registered.push(definition)
        return () => {}
      },
    },
    effects: [],
    effect(fn) {
      const cleanup = fn(() => {})
      this.effects.push(cleanup)
      return cleanup
    },
  }
}

function makeFakeTransport() {
  const lineListeners = new Set()
  const exitListeners = new Set()
  const transport = {
    written: [],
    requests: [],
    killed: false,
    killedCount: 0,
    stderr: '',
    handler: null,
    respond(message) {
      const line = typeof message === 'string' ? message : JSON.stringify(message)
      for (const listener of [...lineListeners]) listener(line)
    },
    exit(info = {}) {
      for (const listener of [...exitListeners]) {
        listener({ code: 1, signal: null, error: null, ...info })
      }
    },
    onLine(cb) {
      lineListeners.add(cb)
      return () => lineListeners.delete(cb)
    },
    onExit(cb) {
      exitListeners.add(cb)
      return () => exitListeners.delete(cb)
    },
    write(line) {
      transport.written.push(line)
      const request = JSON.parse(line)
      transport.requests.push(request)
      if (transport.handler) transport.handler(request, (message) => transport.respond(message))
    },
    kill() {
      transport.killed = true
      transport.killedCount += 1
    },
    stderrTail() {
      return transport.stderr
    },
  }
  return transport
}

function installToolset(transport, options = {}) {
  const ctx = makeFakeCtx()
  const dispose = applyPlugin(ctx, (definition) => definition, {
    transport,
    timeoutMs: 1_000,
    // Hermetic default: the load-time background sync is on in production and
    // would reach whatever KB_LITE_SYNC_ROOTS the developer's shell carries.
    syncOnLoad: false,
    ...options,
  })
  const byName = Object.fromEntries(ctx.tools.registered.map((d) => [d.name, d]))
  return { ctx, dispose, byName }
}

/** A memory root with one file plus an empty kb_root, both under a temp dir. */
function makeSyncFixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-lite-load-sync-'))
  const docs = path.join(base, 'memory')
  fs.mkdirSync(docs, { recursive: true })
  const doc = path.join(docs, 'a.md')
  fs.writeFileSync(doc, '# A\n\nhello world\n', 'utf8')
  return { base, docs, doc, kbRoot: path.join(base, '.kb-lite') }
}

function readSyncLog(kbRoot) {
  const text = fs.readFileSync(path.join(kbRoot, 'sync-log.jsonl'), 'utf8')
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

function autoRespond(transport, resultByOp = {}) {
  transport.handler = (request, respond) => {
    const result =
      typeof resultByOp[request.op] === 'function'
        ? resultByOp[request.op](request)
        : (resultByOp[request.op] ?? {})
    respond({ id: request.id, ok: true, result })
  }
}

test('registers the five kb tools by default and leaves kb_clear out', () => {
  const transport = makeFakeTransport()
  const { ctx, dispose, byName } = installToolset(transport)

  try {
    const names = ctx.tools.registered.map((definition) => definition.name).sort()
    assert.deepEqual(names, ['kb_ask', 'kb_ingest', 'kb_search', 'kb_stats', 'kb_sync'])
    assert.equal(byName.kb_clear, undefined, 'kb_clear must not be registered by default')

    for (const definition of ctx.tools.registered) {
      assert.deepEqual(Object.keys(definition).sort(), [
        'description',
        'execute',
        'name',
        'output',
        'parameters',
      ])
      assert.equal(typeof definition.description, 'string')
      assert.ok(definition.description.length > 20)
      assert.equal(typeof definition.execute, 'function')
      assert.equal(definition.output.schema.type, 'json')
      assert.equal(typeof definition.output.render, 'function')
      const blocks = definition.output.render({}, { ok: true, hits: [] })
      assert.deepEqual(blocks, [{ type: 'text', text: JSON.stringify({ ok: true, hits: [] }, null, 2) }])
      assert.equal(typeof definition.parameters, 'object')
    }

    // Render must never throw, even for values JSON cannot serialise.
    const circular = {}
    circular.self = circular
    const blocks = byName.kb_stats.output.render({}, circular)
    assert.equal(blocks.length, 1)
    assert.equal(blocks[0].type, 'text')
    assert.equal(typeof blocks[0].text, 'string')
  } finally {
    dispose()
  }
})

test('kb_search forwards {op:"search"} with clamped top_k and default mode', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport)
  try {
    transport.handler = (request, respond) => {
      respond({ id: request.id, ok: true, result: { hits: [] } })
    }

    const high = await byName.kb_search.execute({
      query: '网络共享',
      top_k: 9999,
      kb_root: 'C:/kb/root',
    })
    assert.equal(high.ok, true)
    assert.deepEqual(high.hits, [])
    assert.equal(transport.requests.length, 1)
    assert.equal(transport.requests[0].op, 'search')
    assert.equal(transport.requests[0].params.query, '网络共享')
    assert.equal(transport.requests[0].params.top_k, 50)
    assert.equal(transport.requests[0].params.mode, 'auto')
    assert.equal(transport.requests[0].params.kb_root, path.resolve('C:/kb/root'))

    const low = await byName.kb_search.execute({ query: 'x', top_k: -12, mode: 'bm25' })
    assert.equal(low.ok, true)
    assert.equal(transport.requests[1].params.top_k, 1)
    assert.equal(transport.requests[1].params.mode, 'bm25')
  } finally {
    await dispose()
  }
})

test('kb_search forwards weights (bm25/dense/rrf_k/boost/recency)', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport)
  try {
    transport.handler = (request, respond) => {
      respond({ id: request.id, ok: true, result: { hits: [] } })
    }
    const weights = {
      bm25: 2,
      dense: 0.5,
      rrf_k: 40,
      boost: { 'memory/': 1.3, '_templates/': 0.2 },
      recency: { half_life_days: 30, min: 0.5 },
    }
    const ok = await byName.kb_search.execute({ query: 'x', kb_root: 'C:/kb/root', weights })
    assert.equal(ok.ok, true)
    assert.deepEqual(transport.requests[0].params.weights, weights)

    const bad = await byName.kb_search.execute({ query: 'x', weights: { bm25: -1 } })
    assert.equal(bad.ok, false)
    assert.match(String(bad.error?.message || ''), /non-negative/)

    const badRecency = await byName.kb_search.execute({ query: 'x', weights: { recency: 'half' } })
    assert.equal(badRecency.ok, false)
  } finally {
    await dispose()
  }
})

test('kb_root defaults to KB_LITE_ROOT or ~/.kb-lite and opts.kbRoot overrides both', async () => {
  const saved = process.env.KB_LITE_ROOT
  try {
    delete process.env.KB_LITE_ROOT
    const transport = makeFakeTransport()
    const first = installToolset(transport)
    autoRespond(transport, { stats: { docs: 0 } })
    try {
      const result = await first.byName.kb_stats.execute({})
      assert.equal(result.ok, true)
      assert.equal(
        transport.requests[0].params.kb_root,
        path.join(os.homedir(), '.kb-lite'),
      )
    } finally {
      await first.dispose()
    }

    const envRoot = path.join(os.tmpdir(), 'kb-lite-env-root')
    process.env.KB_LITE_ROOT = envRoot
    const envTransport = makeFakeTransport()
    const second = installToolset(envTransport)
    autoRespond(envTransport, { stats: { docs: 0 } })
    try {
      await second.byName.kb_stats.execute({})
      assert.equal(envTransport.requests[0].params.kb_root, path.resolve(envRoot))
    } finally {
      await second.dispose()
    }

    delete process.env.KB_LITE_ROOT
    const explicitRoot = path.join(os.tmpdir(), 'kb-lite-explicit-root')
    const thirdTransport = makeFakeTransport()
    const third = installToolset(thirdTransport, { kbRoot: explicitRoot })
    autoRespond(thirdTransport, { stats: { docs: 0 } })
    try {
      await third.byName.kb_stats.execute({})
      assert.equal(thirdTransport.requests[0].params.kb_root, path.resolve(explicitRoot))
    } finally {
      await third.dispose()
    }
  } finally {
    if (saved === undefined) delete process.env.KB_LITE_ROOT
    else process.env.KB_LITE_ROOT = saved
  }
})

test('kb_ingest forwards protocol params and requires absolute paths', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport, {
    kbRoot: path.join(os.tmpdir(), 'kb-lite-ingest-root'),
  })
  try {
    autoRespond(transport, { ingest: { added: 1, updated: 0, skipped: 0, errors: [], pending: 0, docs: [], elapsed_ms: 1 } })
    const absolute = path.join(os.tmpdir(), 'kb-lite-doc.md')
    const result = await byName.kb_ingest.execute({
      paths: [absolute],
      recursive: false,
      force: true,
      max_files: 9_999,
      with_embeddings: 'off',
    })
    assert.equal(result.ok, true)
    assert.equal(result.added, 1)
    const params = transport.requests[0].params
    assert.deepEqual(params.paths, [absolute])
    assert.equal(params.kb_root, path.resolve(path.join(os.tmpdir(), 'kb-lite-ingest-root')))
    assert.equal(params.recursive, false)
    assert.equal(params.force, true)
    assert.equal(params.max_files, 500)
    assert.equal(params.with_embeddings, 'off')

    const relative = `definitely-missing-${Date.now()}-${Math.random().toString(16).slice(2)}.md`
    const rejected = await byName.kb_ingest.execute({ paths: [relative] })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'path_not_absolute')
    assert.match(rejected.error.message, /must be absolute/)
    assert.ok(rejected.error.message.includes(os.homedir()))
    assert.equal(transport.requests.length, 1, 'relative path must not reach the engine')
  } finally {
    await dispose()
  }
})

test('tool calls return {ok:false,error} instead of throwing when the transport fails', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport)
  try {
    transport.write = () => {
      throw new Error('pipe closed')
    }
    const result = await byName.kb_search.execute({ query: 'anything' })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'engine_write_failed')
    assert.match(result.error.message, /pipe closed/)
  } finally {
    await dispose()
  }
})

test('engine ok:false is surfaced as a structured tool error', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport)
  try {
    transport.handler = (request, respond) => {
      respond({
        id: request.id,
        ok: false,
        error: { code: 'ingest_path_missing', message: 'no such path' },
      })
    }
    const result = await byName.kb_ingest.execute({ paths: [path.join(os.tmpdir(), 'nope.md')] })
    assert.equal(result.ok, false)
    assert.deepEqual(result.error, {
      code: 'ingest_path_missing',
      message: 'no such path',
    })
  } finally {
    await dispose()
  }
})

test('kb_clear is opt-in through opts.allowClear or KB_LITE_ALLOW_CLEAR', () => {
  const explicit = installToolset(makeFakeTransport(), { allowClear: true })
  try {
    assert.deepEqual(
      explicit.ctx.tools.registered.map((definition) => definition.name).sort(),
      ['kb_ask', 'kb_clear', 'kb_ingest', 'kb_search', 'kb_stats', 'kb_sync'],
    )
  } finally {
    explicit.dispose()
  }

  const previous = process.env.KB_LITE_ALLOW_CLEAR
  process.env.KB_LITE_ALLOW_CLEAR = 'on'
  const fromEnv = installToolset(makeFakeTransport())
  try {
    assert.equal(typeof fromEnv.byName.kb_clear?.execute, 'function')

    // An explicit allowClear: false must beat the env switch.
    const forcedOff = installToolset(makeFakeTransport(), { allowClear: false })
    try {
      assert.equal(forcedOff.byName.kb_clear, undefined, 'opts.allowClear=false must win over KB_LITE_ALLOW_CLEAR')
    } finally {
      forcedOff.dispose()
    }
  } finally {
    fromEnv.dispose()
    if (previous === undefined) delete process.env.KB_LITE_ALLOW_CLEAR
    else process.env.KB_LITE_ALLOW_CLEAR = previous
  }
})

test('kb_clear refuses without confirm and forwards confirm:true when given', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport, { allowClear: true })
  try {
    autoRespond(transport, { clear: { cleared: true, removed_docs: 0 } })

    const guarded = await byName.kb_clear.execute({})
    assert.equal(guarded.ok, false)
    assert.equal(guarded.error.code, 'confirm_required')
    assert.equal(transport.requests.length, 0, 'unconfirmed clear must not reach the engine')

    const cleared = await byName.kb_clear.execute({ confirm: true })
    assert.equal(cleared.ok, true)
    assert.equal(cleared.cleared, true)
    assert.equal(transport.requests[0].op, 'clear')
    assert.equal(transport.requests[0].params.confirm, true)
  } finally {
    await dispose()
  }
})

test('exec.signal abort cancels the request and kills the engine child', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport)
  try {
    transport.handler = () => {}
    const controller = new AbortController()
    const pending = byName.kb_search.execute(
      { query: 'slow query' },
      { signal: controller.signal },
    )
    await waitFor(() => transport.requests.length === 1, 2_000, 'request sent')
    controller.abort()
    const result = await pending
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'engine_aborted')
    assert.equal(transport.killed, true)
  } finally {
    await dispose()
  }
})

test('ingest uses the long timeout and dispose() closes the engine', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport, { ingestTimeoutMs: 25 })
  try {
    transport.handler = () => {}
    const timedOut = await byName.kb_ingest.execute({
      paths: [path.join(os.tmpdir(), 'kb-lite-timeout.md')],
    })
    assert.equal(timedOut.ok, false)
    assert.equal(timedOut.error.code, 'engine_timeout')

    assert.equal(typeof dispose, 'function')
    const pendingDispose = dispose()
    assert.ok(pendingDispose && typeof pendingDispose.then === 'function')
    await pendingDispose
    assert.equal(transport.killed, true)
    await dispose() // idempotent
  } finally {
    await dispose()
  }
})

test('kb_ask clamps top_k and forwards max_chars', async () => {
  const transport = makeFakeTransport()
  const { byName, dispose } = installToolset(transport)
  try {
    autoRespond(transport, {
      ask: { evidence: [{ path: 'x.md', text: 'hello' }], total_chars: 5, mode_used: 'bm25' },
    })
    const result = await byName.kb_ask.execute({ query: 'hi', top_k: 500, max_chars: 1234 })
    assert.equal(result.ok, true)
    assert.equal(result.evidence[0].text, 'hello')
    const params = transport.requests[0].params
    assert.equal(params.top_k, 50)
    assert.equal(params.max_chars, 1234)
    assert.equal(params.query, 'hi')
  } finally {
    await dispose()
  }
})

// --- background sync on load ------------------------------------------------
// The pass is fire-and-forget: these tests drive it with a zero delay and then
// wait for the engine requests / sync-log line it produces.

test('the load-time sync is on by default and reuses the kb_sync engine path', async () => {
  const saved = process.env.KB_LITE_SYNC_ON_LOAD
  delete process.env.KB_LITE_SYNC_ON_LOAD
  const fixture = makeSyncFixture()
  const transport = makeFakeTransport()
  autoRespond(transport, {
    // No dense stack: nothing can be loaded inside the ingest, start now.
    warmup: () => ({ ok: false, dense: false, loaded: false, loading: false }),
    ingest: { added: 1, updated: 0, skipped: 0, errors: [], pending: 0 },
  })
  const ctx = makeFakeCtx()
  const dispose = applyPlugin(ctx, (definition) => definition, {
    transport,
    timeoutMs: 1_000,
    ingestTimeoutMs: 5_000,
    kbRoot: fixture.kbRoot,
    syncRoots: [fixture.docs],
    syncOnLoadDelayMs: 0,
  })
  try {
    await waitFor(
      () => transport.requests.some((request) => request.op === 'ingest'),
      2_000,
      'load-time ingest request',
    )
    const ingest = transport.requests.find((request) => request.op === 'ingest')
    assert.equal(ingest.params.kb_root, path.resolve(fixture.kbRoot))
    assert.deepEqual(ingest.params.paths, [fixture.doc], 'only the changed file is ingested')
    assert.equal(ingest.params.recursive, false)
    assert.equal(ingest.params.force, false)
    assert.equal(ingest.params.with_embeddings, 'auto')

    await waitFor(
      () => fs.existsSync(path.join(fixture.kbRoot, 'sync-log.jsonl')),
      2_000,
      'sync-log line',
    )
    const entries = readSyncLog(fixture.kbRoot)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].trigger, 'load')
    assert.equal(entries[0].changed, 1)
    assert.equal(entries[0].added, 1)

    // One pass per process lifetime, even after it finished.
    await sleep(50)
    assert.equal(
      transport.requests.filter((request) => request.op === 'ingest').length,
      1,
      'the load-time sync must run once, not on a timer loop',
    )
  } finally {
    await dispose()
    if (saved === undefined) delete process.env.KB_LITE_SYNC_ON_LOAD
    else process.env.KB_LITE_SYNC_ON_LOAD = saved
    fs.rmSync(fixture.base, { recursive: true, force: true })
  }
})

test('KB_LITE_SYNC_ON_LOAD=0 turns the load-time sync off, and syncOnLoad wins over the env', async () => {
  const saved = process.env.KB_LITE_SYNC_ON_LOAD
  const fixture = makeSyncFixture()
  try {
    process.env.KB_LITE_SYNC_ON_LOAD = '0'
    const offTransport = makeFakeTransport()
    const off = installToolset(offTransport, {
      kbRoot: fixture.kbRoot,
      syncRoots: [fixture.docs],
      syncOnLoadDelayMs: 0,
    })
    try {
      await sleep(50)
      assert.equal(offTransport.requests.length, 0, 'no engine request when the switch is 0')
    } finally {
      await off.dispose()
    }

    // The row config is authoritative in both directions.
    process.env.KB_LITE_SYNC_ON_LOAD = '1'
    const forcedOffTransport = makeFakeTransport()
    const forcedOff = installToolset(forcedOffTransport, {
      kbRoot: fixture.kbRoot,
      syncRoots: [fixture.docs],
      syncOnLoad: false,
      syncOnLoadDelayMs: 0,
    })
    try {
      await sleep(50)
      assert.equal(
        forcedOffTransport.requests.length,
        0,
        'syncOnLoad: false must win over KB_LITE_SYNC_ON_LOAD=1',
      )
    } finally {
      await forcedOff.dispose()
    }

    const forcedOnTransport = makeFakeTransport()
    autoRespond(forcedOnTransport, {
      warmup: () => ({ ok: false, dense: false, loaded: false, loading: false }),
      ingest: { added: 1, updated: 0, skipped: 0, errors: [], pending: 0 },
    })
    process.env.KB_LITE_SYNC_ON_LOAD = '0'
    const forcedOn = installToolset(forcedOnTransport, {
      kbRoot: fixture.kbRoot,
      syncRoots: [fixture.docs],
      syncOnLoad: true,
      syncOnLoadDelayMs: 0,
    })
    try {
      await waitFor(
        () => forcedOnTransport.requests.some((request) => request.op === 'ingest'),
        2_000,
        'syncOnLoad: true beats KB_LITE_SYNC_ON_LOAD=0',
      )
    } finally {
      await forcedOn.dispose()
    }
  } finally {
    if (saved === undefined) delete process.env.KB_LITE_SYNC_ON_LOAD
    else process.env.KB_LITE_SYNC_ON_LOAD = saved
    fs.rmSync(fixture.base, { recursive: true, force: true })
  }
})

test('the load-time sync is a silent no-op when no sync roots are configured', async () => {
  const saved = process.env.KB_LITE_SYNC_ROOTS
  const savedRoot = process.env.KB_LITE_ROOT
  delete process.env.KB_LITE_SYNC_ROOTS
  const fixture = makeSyncFixture()
  const transport = makeFakeTransport()
  const notes = []
  const { dispose } = installToolset(transport, {
    kbRoot: fixture.kbRoot, // no sync-roots.json here either
    syncOnLoad: true,
    syncOnLoadDelayMs: 0,
    log: (message) => notes.push(message),
  })
  try {
    await sleep(50)
    assert.equal(transport.requests.length, 0, 'no engine process or request without roots')
    assert.deepEqual(notes, [], 'an unconfigured sync is not a failure')
  } finally {
    await dispose()
    if (saved === undefined) delete process.env.KB_LITE_SYNC_ROOTS
    else process.env.KB_LITE_SYNC_ROOTS = saved
    if (savedRoot === undefined) delete process.env.KB_LITE_ROOT
    else process.env.KB_LITE_ROOT = savedRoot
    fs.rmSync(fixture.base, { recursive: true, force: true })
  }
})

test('a failing load-time sync only logs a note and leaves the tools working', async () => {
  const fixture = makeSyncFixture()
  const transport = makeFakeTransport()
  const originalWrite = transport.write
  const notes = []
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on('unhandledRejection', onRejection)
  transport.write = () => {
    throw new Error('pipe closed')
  }
  const { byName, dispose } = installToolset(transport, {
    kbRoot: fixture.kbRoot,
    syncRoots: [fixture.docs],
    syncOnLoad: true,
    syncOnLoadDelayMs: 0,
    log: (message) => notes.push(message),
  })
  try {
    await waitFor(() => notes.length > 0, 2_000, 'load-time sync failure note')
    assert.match(notes[0], /load-time sync failed/)
    assert.match(notes[0], /engine_write_failed/)
    await sleep(20)
    assert.deepEqual(rejections, [], 'the background pass must not reject anything')

    // The session is unaffected: the same transport answers a tool call later.
    transport.write = originalWrite
    autoRespond(transport, { stats: { docs: 0 } })
    const stats = await byName.kb_stats.execute({})
    assert.equal(stats.ok, true)
    assert.equal(stats.docs, 0)
  } finally {
    process.removeListener('unhandledRejection', onRejection)
    await dispose()
    fs.rmSync(fixture.base, { recursive: true, force: true })
  }
})

test('the load-time sync and a manual kb_sync never ingest at the same time', async () => {
  const fixture = makeSyncFixture()
  const transport = makeFakeTransport()
  let active = 0
  let maxActive = 0
  transport.handler = (request, respond) => {
    if (request.op === 'ingest') {
      active += 1
      maxActive = Math.max(maxActive, active)
      setTimeout(() => {
        active -= 1
        respond({
          id: request.id,
          ok: true,
          result: { added: 1, updated: 0, skipped: 0, errors: [], pending: 0 },
        })
      }, 30)
      return
    }
    respond({
      id: request.id,
      ok: true,
      result: { ok: false, dense: false, loaded: false, loading: false },
    })
  }
  const { byName, dispose } = installToolset(transport, {
    kbRoot: fixture.kbRoot,
    syncRoots: [fixture.docs],
    syncOnLoad: true,
    syncOnLoadDelayMs: 0,
    ingestTimeoutMs: 5_000,
  })
  try {
    await waitFor(() => active === 1, 2_000, 'load-time ingest in flight')
    const manual = await byName.kb_sync.execute({})
    assert.equal(manual.ok, true)
    assert.equal(manual.trigger, undefined, 'the tool result keeps its shape')
    assert.equal(maxActive, 1, 'two sync passes must not share the engine concurrently')
    assert.equal(
      transport.requests.filter((request) => request.op === 'ingest').length,
      2,
      'both passes still do their own work, one after the other',
    )
    const triggers = readSyncLog(fixture.kbRoot).map((entry) => entry.trigger)
    assert.deepEqual(triggers, ['load', 'tool'])
  } finally {
    await dispose()
    fs.rmSync(fixture.base, { recursive: true, force: true })
  }
})

test('the load pass waits for the embedding model instead of stalling a query', async () => {
  const fixture = makeSyncFixture()
  const transport = makeFakeTransport()
  const notes = []
  // The model never finishes loading inside this pass's budget.
  autoRespond(transport, {
    warmup: () => ({ ok: true, dense: true, loaded: false, loading: true }),
    ingest: { added: 1 },
  })
  const { dispose } = installToolset(transport, {
    kbRoot: fixture.kbRoot,
    syncRoots: [fixture.docs],
    syncOnLoad: true,
    syncOnLoadDelayMs: 0,
    syncOnLoadDenseWaitMs: 50,
    log: (message) => notes.push(message),
  })
  try {
    await waitFor(() => notes.length > 0, 3_000, 'skip note')
    assert.match(notes[0], /still loading/)
    assert.equal(
      transport.requests.filter((request) => request.op === 'ingest').length,
      0,
      'an ingest that would force a 14 s model load must not run',
    )
  } finally {
    await dispose()
    fs.rmSync(fixture.base, { recursive: true, force: true })
  }
})
