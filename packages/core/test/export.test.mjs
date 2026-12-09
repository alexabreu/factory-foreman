import assert from 'node:assert/strict'
import { spawnSync, execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { exportAt, reportsUnder } from '../src/slices/gate.mjs'

// A repo with one commit and a pnpm-style node_modules: a package reached
// through a relative link into .pnpm, plus a Vite cache.
function repo() {
  const top = mkdtempSync(join(tmpdir(), 'ff-export-'))
  execFileSync('git', [ 'init', '-q', '-b', 'main' ], { cwd: top })
  writeFileSync(join(top, 'app.mjs'), 'export const app = 1\n')
  execFileSync('git', [ 'add', 'app.mjs' ], { cwd: top })
  execFileSync('git', [ '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'app' ], { cwd: top })
  mkdirSync(join(top, 'node_modules', '.pnpm', 'dep@1', 'node_modules', 'dep'), { recursive: true })
  writeFileSync(join(top, 'node_modules', '.pnpm', 'dep@1', 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
  symlinkSync('.pnpm/dep@1/node_modules/dep', join(top, 'node_modules', 'dep'), 'dir')
  mkdirSync(join(top, 'node_modules', '.vite', 'deps'), { recursive: true })
  const sha = execFileSync('git', [ 'rev-parse', 'HEAD' ], { cwd: top, encoding: 'utf8' }).trim()
  const calls = []
  const ctx = { env: {}, fail: false, exec: async (argv, opts = {}) => {
    calls.push(argv)
    if (ctx.fail && argv[0] === 'cp') { mkdirSync(argv.at(-1), { recursive: true }); return { code: 1, stdout: '', stderr: 'cp: clonefile failed' } }
    const r = spawnSync(argv[0], argv.slice(1), { cwd: opts.cwd ?? top, encoding: 'utf8', env: { ...process.env, ...(opts.env ?? {}) } })
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  } }
  const work = mkdtempSync(join(tmpdir(), 'ff-export-out-'))
  return { top, sha, ctx, calls, into: join(work, 'a'), done: () => { rmSync(top, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }) } }
}

test('exportAt links the installed packages by default', async () => {
  const r = repo()
  try {
    await exportAt(r.ctx, { sha: r.sha, into: r.into, top: r.top })
    assert.equal(lstatSync(join(r.into, 'node_modules')).isSymbolicLink(), true)
    assert.equal(r.calls.some((a) => a[0] === 'cp'), false)
  } finally { r.done() }
})

test('exportAt clones the installed packages with exportPackages "clone", so they resolve inside the export', { skip: process.platform !== 'darwin' && 'clones need APFS here' }, async () => {
  const r = repo()
  try {
    await exportAt(r.ctx, { sha: r.sha, into: r.into, top: r.top, packages: 'clone' })
    assert.equal(lstatSync(join(r.into, 'node_modules')).isSymbolicLink(), false)
    assert.equal(readFileSync(join(r.into, 'node_modules', 'dep', 'index.js'), 'utf8'), 'module.exports = 1\n')
    assert.ok(realpathSync(join(r.into, 'node_modules', 'dep')).startsWith(realpathSync(r.into)))
    assert.equal(existsSync(join(r.into, 'node_modules', '.vite')), false)
  } finally { r.done() }
})

test('exportAt refuses when the clone fails, and leaves no half-made copy', async () => {
  const r = repo()
  r.ctx.fail = true
  try {
    await assert.rejects(exportAt(r.ctx, { sha: r.sha, into: r.into, top: r.top, packages: 'clone' }), /Cloning .* failed \(exportPackages is "clone"\): cp: clonefile failed/)
    assert.equal(existsSync(join(r.into, 'node_modules')), false)
  } finally { r.done() }
})

test('reportsUnder finds reports a glob places under node_modules, and skips node_modules otherwise', () => {
  const root = mkdtempSync(join(tmpdir(), 'ff-reports-'))
  try {
    for (const f of [ 'node_modules/.ff-ac/unit.xml', 'test-results/ac.xml', 'test-results/deep/e2e.xml', 'node_modules/dep/test-results/dep.xml', 'src/x.xml' ]) {
      mkdirSync(join(root, f, '..'), { recursive: true })
      writeFileSync(join(root, f), '<testsuite/>')
    }
    const rel = (globs) => reportsUnder(root, globs).map((f) => f.slice(root.length + 1)).sort()
    assert.deepEqual(rel([ 'node_modules/.ff-ac/*.xml' ]), [ 'node_modules/.ff-ac/unit.xml' ])
    assert.deepEqual(rel([ 'test-results/**/*.xml' ]), [ 'test-results/ac.xml', 'test-results/deep/e2e.xml' ])
    assert.deepEqual(rel([ '**/*.xml' ]), [ 'src/x.xml', 'test-results/ac.xml', 'test-results/deep/e2e.xml' ])
    assert.deepEqual(rel([ 'missing/*.xml' ]), [])
    // Reports are deleted before each run, so a glob can't leave the copy.
    assert.throws(() => reportsUnder(root, [ '../reports/*.xml' ]), /leaves the repo/)
    assert.throws(() => reportsUnder(root, [ 'test-results/../../*.xml' ]), /leaves the repo/)
    assert.throws(() => reportsUnder(root, [ '/tmp/*.xml' ]), /leaves the repo/)
    // Nor reach a folder linked from outside it (node_modules in link mode).
    const outside = mkdtempSync(join(tmpdir(), 'ff-reports-out-'))
    try {
      mkdirSync(join(outside, '.ff-ac'))
      writeFileSync(join(outside, '.ff-ac', 'x.xml'), '<testsuite/>')
      symlinkSync(outside, join(root, 'linked'), 'dir')
      assert.throws(() => reportsUnder(root, [ 'linked/.ff-ac/*.xml' ]), /linked from outside the test copy/)
      assert.deepEqual(rel([ '**/*.xml' ]).filter((f) => f.startsWith('linked')), [])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
