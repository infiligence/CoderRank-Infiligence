/*
 * InfiAssess code runner.
 *
 * Endpoints:
 *   GET  /health                      → { ok, languages }
 *   POST /run    {language,code,stdin} → { ok, stage, stdout, stderr, exitCode, timedOut }
 *   POST /batch  {language,code,inputs:[..]} → compile ONCE, run each input
 *                                       → { ok, stage, compileError, results:[{stdout,...}] }
 *   POST /tests  {token,key,tests:[{input,output}]} → store hidden test cases (admin push)
 *   POST /grade  {key,language,code}   → run code vs stored tests → { passed, total }
 *                                       (never returns the test-case contents)
 *
 * At most RUNNER_MAX_CONCURRENT (default 4) /run, /batch and /grade jobs execute
 * at once; the rest wait in a FIFO queue, and 503 is returned when it is full.
 *
 * ⚠️  Executes untrusted code — run behind the hardened container (read-only FS,
 * dropped caps, limits). NOT a full sandbox; block egress before public exposure.
 */
const http = require('http')
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

// Cloud Run (and most PaaS) inject PORT — honour it first, then RUNNER_PORT for
// local docker-compose, then the default.
const PORT = process.env.PORT || process.env.RUNNER_PORT || 5055
const ADMIN_TOKEN = process.env.RUNNER_ADMIN_TOKEN || 'infiassess-runner-admin'
const RUN_TIMEOUT_MS = 5000
const COMPILE_TIMEOUT_MS = 10000
const MAX_OUTPUT = 100 * 1024
const MAX_CONCURRENT = Math.max(1, parseInt(process.env.RUNNER_MAX_CONCURRENT, 10) || 4)
const MAX_QUEUE = 100
const KILL_GRACE_MS = 2000

// Test cases pushed by the admin: { key: [{input, output}] }.
// Persisted to disk (RUNNER_DATA_DIR, a mounted volume in Docker) so they
// survive restarts. Falls back to in-memory if the dir isn't writable.
const DATA_DIR = process.env.RUNNER_DATA_DIR || path.join(os.tmpdir(), 'infiassess-runner')
const TESTS_FILE = path.join(DATA_DIR, 'tests.json')

function loadTests() {
  try { return JSON.parse(fs.readFileSync(TESTS_FILE, 'utf8')) } catch { return {} }
}
function persistTests() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(TESTS_FILE, JSON.stringify(TESTS))
  } catch (e) {
    console.warn('[infiassess-runner] could not persist tests:', e.message)
  }
}

const TESTS = loadTests()

const LANGS = {
  python: { file: 'main.py', run: ['python3', 'main.py'] },
  javascript: { file: 'main.js', run: ['node', 'main.js'] },
  c: { file: 'main.c', compile: ['cc', 'main.c', '-o', 'main', '-lm'], run: ['./main'] },
  cpp: { file: 'main.cpp', compile: ['c++', 'main.cpp', '-o', 'main'], run: ['./main'] },
  java: { file: 'Main.java', compile: ['javac', 'Main.java'], run: ['java', 'Main'] },
}

function json(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  })
  res.end(JSON.stringify(obj))
}

function runProcess(cmd, args, { cwd, stdin, timeout }) {
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let outputLimitExceeded = false
    let killed = false
    let graceTimer
    let child
    try {
      // Own process group, so everything the program starts can be killed.
      child = spawn(cmd, args, { cwd, detached: true })
    } catch (e) {
      return resolve({ stdout: '', stderr: String(e.message), code: -1, timedOut: false, spawnError: true })
    }
    const finish = result => {
      clearTimeout(timer)
      clearTimeout(graceTimer)
      if (outputLimitExceeded) result.outputLimitExceeded = true
      resolve(result)
    }
    const kill = () => {
      if (killed) return
      killed = true
      try { process.kill(-child.pid, 'SIGKILL') } catch (e) { child.kill('SIGKILL') }
      // A process that left the group can hold the pipes open and stop 'close'
      // from firing, which would occupy a job slot for ever.
      graceTimer = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        finish({ stdout, stderr, code: null, timedOut })
      }, KILL_GRACE_MS)
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    const capture = (current, data) => {
      const next = current + data.toString()
      if (next.length <= MAX_OUTPUT) return next
      outputLimitExceeded = true
      kill()
      return next.slice(0, MAX_OUTPUT)
    }
    child.stdout.on('data', d => { stdout = capture(stdout, d) })
    child.stderr.on('data', d => { stderr = capture(stderr, d) })
    child.on('error', e => finish({ stdout, stderr: stderr || String(e.message), code: -1, timedOut, spawnError: true }))
    child.on('close', code => finish({ stdout, stderr, code, timedOut }))
    // The program may exit without reading its input (EPIPE).
    child.stdin.on('error', () => {})
    if (stdin != null) { try { child.stdin.write(stdin) } catch (e) { /* ignore */ } }
    try { child.stdin.end() } catch (e) { /* ignore */ }
  })
}

// Write source + compile once. Returns { dir, spec, compileError } (compileError set on failure).
async function prepare(language, code) {
  const spec = LANGS[language]
  if (!spec) throw new Error(`Unsupported language: ${language}`)
  if (typeof code !== 'string' || !code.trim()) throw new Error('No code provided')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iarun-'))
  fs.writeFileSync(path.join(dir, spec.file), code)
  let compileError = null
  let compilerFailed = false // the runner's fault or limits, not a code error
  if (spec.compile) {
    const c = await runProcess(spec.compile[0], spec.compile.slice(1), { cwd: dir, timeout: COMPILE_TIMEOUT_MS })
    if (c.spawnError) { compileError = `Toolchain unavailable: ${c.stderr}`; compilerFailed = true }
    else if (c.timedOut) { compileError = c.stderr || 'Compilation timed out'; compilerFailed = true }
    else if (c.code !== 0) compileError = c.stderr || 'Compilation failed'
  }
  return { dir, spec, compileError, compilerFailed }
}

function execOnce(dir, spec, stdin) {
  return runProcess(spec.run[0], spec.run.slice(1), { cwd: dir, stdin, timeout: RUN_TIMEOUT_MS })
}

function cleanup(dir) { fs.rm(dir, { recursive: true, force: true }, () => {}) }

async function handleRun(p, res) {
  let prep
  try { prep = await prepare(p.language, p.code) } catch (e) { return json(res, 400, { error: e.message }) }
  try {
    if (prep.compileError) return json(res, 200, { ok: false, stage: 'compile', stderr: prep.compileError, stdout: '' })
    const r = await execOnce(prep.dir, prep.spec, p.stdin || '')
    const ok = !r.timedOut && !r.outputLimitExceeded && r.code === 0
    return json(res, 200, { ok, stage: 'run', stdout: r.stdout, stderr: r.stderr, exitCode: r.code, timedOut: r.timedOut, outputLimitExceeded: r.outputLimitExceeded })
  } finally { cleanup(prep.dir) }
}

// Compile once, run every input.
async function handleBatch(p, res) {
  let prep
  try { prep = await prepare(p.language, p.code) } catch (e) { return json(res, 400, { error: e.message }) }
  try {
    if (prep.compileError) return json(res, 200, { ok: false, stage: 'compile', compileError: prep.compileError, runnerError: prep.compilerFailed || undefined, results: [] })
    const inputs = Array.isArray(p.inputs) ? p.inputs : []
    const results = []
    for (const stdin of inputs) {
      const r = await execOnce(prep.dir, prep.spec, stdin || '')
      results.push({ stdout: r.stdout, stderr: r.stderr, exitCode: r.code, timedOut: r.timedOut, outputLimitExceeded: r.outputLimitExceeded })
    }
    return json(res, 200, { ok: true, stage: 'run', results })
  } finally { cleanup(prep.dir) }
}

// Grade against stored (hidden) test cases; returns only pass/total.
async function handleGrade(p, res) {
  const tests = TESTS[p.key]
  if (!Array.isArray(tests)) return json(res, 200, { graded: false, reason: 'no-tests', passed: 0, total: 0 })
  let prep
  try { prep = await prepare(p.language, p.code) } catch (e) { return json(res, 200, { graded: false, reason: e.message, passed: 0, total: tests.length }) }
  try {
    if (prep.compileError) return json(res, 200, { graded: true, passed: 0, total: tests.length, compileError: true })
    let passed = 0
    for (const tc of tests) {
      const r = await execOnce(prep.dir, prep.spec, tc.input || '')
      if (!r.timedOut && String(r.stdout).trim() === String(tc.output).trim()) passed++
    }
    return json(res, 200, { graded: true, passed, total: tests.length })
  } finally { cleanup(prep.dir) }
}

function handleTests(p, res) {
  if (p.token !== ADMIN_TOKEN) return json(res, 403, { error: 'forbidden' })
  if (!p.key || !Array.isArray(p.tests)) return json(res, 400, { error: 'key and tests required' })
  TESTS[p.key] = p.tests.map(t => ({ input: String(t.input || ''), output: String(t.output || '') }))
  persistTests()
  return json(res, 200, { ok: true, key: p.key, count: TESTS[p.key].length })
}

// ── Concurrency limit ─────────────────────────────────────────────────────
let activeJobs = 0
const waiting = [] // FIFO of resolvers

// Resolves when a slot is free; null when the queue is already full.
function acquireSlot() {
  if (activeJobs < MAX_CONCURRENT) { activeJobs++; return Promise.resolve() }
  if (waiting.length >= MAX_QUEUE) return null
  return new Promise(resolve => waiting.push(resolve))
}

// Hand the slot straight to the next waiter, if any.
function releaseSlot() {
  const next = waiting.shift()
  if (next) next()
  else activeJobs--
}

function limited(handler) {
  return async (p, res) => {
    let clientGone = false
    res.on('close', () => { clientGone = true })
    const slot = acquireSlot()
    if (!slot) return json(res, 503, { error: 'Runner busy' })
    await slot
    try {
      // Don't run code for a caller who gave up while queued.
      if (!clientGone) await handler(p, res)
    } finally {
      releaseSlot()
    }
  }
}

const ROUTES = { '/run': limited(handleRun), '/batch': limited(handleBatch), '/grade': limited(handleGrade), '/tests': handleTests }

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') return json(res, 204, {})
  if (req.method === 'GET' && req.url === '/health') return json(res, 200, { ok: true, languages: Object.keys(LANGS) })
  if (req.method === 'POST' && ROUTES[req.url]) {
    let body = ''
    req.on('data', d => { body += d; if (body.length > 4 * 1024 * 1024) req.destroy() })
    req.on('end', () => {
      let p
      try { p = JSON.parse(body) } catch { return json(res, 400, { error: 'Invalid JSON' }) }
      Promise.resolve(ROUTES[req.url](p, res)).catch(e => json(res, 500, { error: String(e.message) }))
    })
    return
  }
  json(res, 404, { error: 'Not found' })
})

server.listen(PORT, () => {
  console.log(`[infiassess-runner] http://localhost:${PORT}  languages=${Object.keys(LANGS).join(',')}  maxConcurrent=${MAX_CONCURRENT}  data=${DATA_DIR}  loadedKeys=${Object.keys(TESTS).length}`)
})
