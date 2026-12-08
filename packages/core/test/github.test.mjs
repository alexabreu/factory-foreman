import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Refusal } from '../src/errors.mjs'
import { createGitHub } from '../src/github/gh.mjs'
import { checkBatch, publishQueue } from '../src/github/publish.mjs'
import { publishRun } from '../src/github/publish-run.mjs'

function recorder(outputs = {}) {
  const calls = []
  const run = async (args, opts = {}) => {
    calls.push({ args, ...opts })
    const key = Object.keys(outputs).find((k) => args.join(' ').startsWith(k))
    return key ? outputs[key] : ''
  }
  return { calls, run }
}

// A stand-in for gh as the developer, for the publish queue: stores batches, dispatches
// runs, and serves the results a run would leave.
function publisherWorld({ fail = null, watchFails = false, canPush = true } = {}) {
  const calls = []
  const refs = new Map()
  let n = 0
  const run = async (args, { input } = {}) => {
    calls.push({ args, input })
    const line = args.join(' ')
    if (/^api -X POST repos\/o\/r\/git\/(blobs|trees|commits)/.test(line)) return JSON.stringify({ sha: `${'s'.repeat(39)}${++n % 10}` })
    if (line.startsWith('api -X POST repos/o/r/git/refs')) { const body = JSON.parse(input); refs.set(body.ref, body.sha); return '{}' }
    if (line.startsWith('workflow run')) {
      const ref = args[args.indexOf('-f', args.indexOf('-f') + 1) + 1].slice(4)
      const batch = calls.filter((c) => /git\/blobs/.test(c.args.join(' '))).at(-1)
      const ops = JSON.parse(Buffer.from(JSON.parse(batch.input).content, 'base64').toString()).ops
      const results = ops.map((op, i) => (fail?.at === i ? null : op.op === 'create-artifact' ? { op: op.op, artifact: 40 + i } : { op: op.op })).filter((r, i) => !fail || i < fail.at)
      refs.set(ref.replace(/batch$/, 'result'), { results, ...(fail ? { error: fail.error } : {}) })
      return `https://github.com/p/ff/actions/runs/${900 + n}\n`
    }
    if (line.startsWith('run watch')) { if (fail || watchFails) throw Object.assign(new Error('run failed'), { stderr: 'exit 1' }); return '' }
    if (line === 'api repos/p/ff --jq .permissions.push') return `${canPush}\n`
    if (line === 'api user --jq .login') return 'ana\n'
    if (line.startsWith('api repos/o/r/git/ref/factory-foreman/publish/')) {
      const got = refs.get(`refs/${args[1].replace(/^repos\/o\/r\/git\/ref\//, '')}`)
      if (!got) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 404' })
      return `result-${args[1]}\n`
    }
    if (line.startsWith('api repos/o/r/contents/results.json')) {
      const ref = args[1].match(/ref=result-repos\/o\/r\/git\/ref\/(.*)$/)[1]
      return Buffer.from(JSON.stringify(refs.get(`refs/${ref}`))).toString('base64')
    }
    return ''
  }
  const said = []
  const publish = publishQueue({ repo: 'o/r', run, publisher: { repo: 'p/ff', workflow: 'publish.yml', bot: 'b[bot]' }, newBatchId: () => `batch-${calls.length.toString().padStart(4, '0')}`, say: (l) => said.push(l) })
  return { calls, run, publish, said, gh: createGitHub({ repo: 'o/r', run, publish, botLogin: 'b[bot]' }) }
}
const batches = (calls) => calls.filter((c) => /git\/blobs/.test(c.args.join(' '))).map((c) => JSON.parse(Buffer.from(JSON.parse(c.input).content, 'base64').toString()))

test('App writes are queued and published in one batch before the next GitHub call; reads stay the developer\'s', async () => {
  const { calls, gh } = publisherWorld()
  await gh.setBody(7, 'new body')
  await gh.comment(7, 'hello', 'app')
  await gh.editArtifact(7, 3, 'v2')
  assert.equal(calls.length, 0)
  await gh.issue(7)
  assert.deepEqual(batches(calls).map((b) => b.ops.map((o) => o.op)), [ [ 'set-body', 'comment', 'edit-artifact' ] ])
  assert.deepEqual(batches(calls)[0], { version: 1, repo: 'o/r', ops: [ { op: 'set-body', issue: 7, body: 'new body' }, { op: 'comment', issue: 7, body: 'hello' }, { op: 'edit-artifact', issue: 7, artifact: 3, body: 'v2' } ] })
  const dispatch = calls.find((c) => c.args[0] === 'workflow')
  assert.deepEqual(dispatch.args.slice(0, 5), [ 'workflow', 'run', 'publish.yml', '-R', 'p/ff' ])
  assert.ok(dispatch.args.includes('repo=o/r'))
  assert.match(dispatch.args.find((a) => a.startsWith('ref=')), /^ref=refs\/factory-foreman\/publish\/batch-\d+\/batch$/)
  // The batch commit has no parent, so no branch carries it.
  assert.deepEqual(JSON.parse(calls.find((c) => /git\/commits/.test(c.args.join(' '))).input).parents, [])
  assert.deepEqual(calls.at(-1).args, [ 'issue', 'view', '7', '-R', 'o/r', '--json', 'number,title,body,url,state' ])
  // The developer's own writes go straight out.
  await gh.comment(7, 'mine', 'user')
  assert.deepEqual(JSON.parse(calls.at(-1).input), { body: 'mine' })
})

test('a new artifact publishes at once and returns its number; flush sends what\'s left', async () => {
  const { calls, gh } = publisherWorld()
  await gh.comment(7, 'first', 'app')
  assert.equal(await gh.createArtifact(7, 'Shape', 'body'), 41)
  await gh.comment(7, 'after', 'app')
  await gh.flush()
  assert.deepEqual(batches(calls).map((b) => b.ops.map((o) => o.op)), [ [ 'comment', 'create-artifact' ], [ 'comment' ] ])
  await gh.flush()
  assert.equal(batches(calls).length, 2)
})

test('a failed publish run is a refusal saying how far it got, and the rest is dropped', async () => {
  const { calls, gh } = publisherWorld({ fail: { at: 1, error: 'comment on #7 failed: HTTP 403' } })
  await gh.setBody(7, 'x')
  await gh.comment(7, 'y', 'app')
  await assert.rejects(gh.flush(), (e) => e instanceof Refusal && /failed after 1 of 2 write\(s\): comment on #7 failed: HTTP 403/.test(e.message))
  await gh.flush()
  assert.equal(batches(calls).length, 1)
})

test('without a publisher, App writes are refused rather than posted as the developer', async () => {
  const { calls, run } = recorder()
  const gh = createGitHub({ repo: 'o/r', run, publish: null, botLogin: null })
  await assert.rejects(gh.setBody(7, 'x'), Refusal)
  await assert.rejects(gh.appReady(), /No publisher is set up/)
  assert.equal(calls.length, 0)
})

test('reads made at once after a queued write publish it once, and each waits for it', async () => {
  const { calls, gh, said } = publisherWorld()
  await gh.comment(7, 'record', 'app')
  await Promise.all([ gh.issue(7), gh.comments(7), gh.artifacts(7) ])
  assert.equal(batches(calls).length, 1)
  const dispatched = calls.findIndex((c) => c.args[0] === 'workflow')
  assert.ok(calls.findIndex((c) => c.args[0] === 'issue') > dispatched)
  assert.match(said[0], /^Publishing 1 write\(s\) as the App: https:\/\/github\.com\/p\/ff\/actions\/runs\/\d+$/)
})

test('more than 50 writes go out in batches of 50, in order', async () => {
  const { calls, gh } = publisherWorld()
  for (let i = 0; i < 120; i++) await gh.comment(7, `c${i}`, 'app')
  await gh.flush()
  assert.deepEqual(batches(calls).map((b) => b.ops.length), [ 50, 50, 20 ])
  assert.equal(batches(calls)[2].ops.at(-1).body, 'c119')
})

test('a bad write is refused where it is made, not at the next GitHub call', async () => {
  const { calls, gh } = publisherWorld()
  await assert.rejects(gh.comment(7, 'x'.repeat(70_000), 'app'), /bad body/)
  await gh.issue(7)
  assert.equal(batches(calls).length, 0)
})

test('appReady refuses early when this login can\'t start the publish workflow', async () => {
  await assert.rejects(publisherWorld({ canPush: false }).gh.appReady(), /needs write access there; @ana doesn't have it/)
  await publisherWorld().gh.appReady()
})

test('a complete clean result counts even when watching the run failed', async () => {
  const { gh } = publisherWorld({ watchFails: true })
  assert.equal(await gh.createArtifact(7, 'Shape', 'x'), 40)
})

test('the publish workflow takes only the four writes, each with its own fields, for its own repo', () => {
  const ok = { version: 1, repo: 'o/r', ops: [ { op: 'comment', issue: 7, body: 'x' } ] }
  assert.equal(checkBatch(ok, 'o/r').length, 1)
  assert.throws(() => checkBatch(ok, 'o/other'), /is for o\/r, not o\/other/)
  for (const [ ops, why ] of [
    [ [], /1 to 50 writes/ ],
    [ [ { op: 'merge-pr', issue: 7 } ], /doesn't make/ ],
    [ [ { op: 'comment', issue: 7, body: 'x', who: 'user' } ], /fields it doesn't take: who/ ],
    [ [ { op: 'comment', issue: '7', body: 'x' } ], /bad issue/ ],
    [ [ { op: 'create-artifact', issue: 7, name: '', body: 'x' } ], /bad name/ ],
    [ [ { op: 'edit-artifact', issue: 7, artifact: 0, body: 'x' } ], /bad artifact/ ],
    [ [ { op: 'set-body', issue: 7, body: 'x'.repeat(70_000) } ], /bad body/ ],
  ]) assert.throws(() => checkBatch({ ...ok, ops }, 'o/r'), why)
})

// gh as the App inside the workflow, for publishRun.
function appWorld({ published = false, permission = 'write', at = 'a'.repeat(40), ops = [ { op: 'set-body', issue: 7, body: 'b' }, { op: 'create-artifact', issue: 7, name: 'Shape', body: 's' }, { op: 'comment', issue: 7, body: 'c' } ], failOn = null } = {}) {
  const calls = []
  const run = async (args, { input } = {}) => {
    calls.push({ args, input })
    const line = args.join(' ')
    if (failOn && line.startsWith(failOn)) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 403: Resource not accessible by integration' })
    if (line.includes('/collaborators/')) return `${permission}\n`
    if (line.startsWith('api repos/o/r/git/ref/factory-foreman/publish/abcdef12-34/result')) { if (published) return '{}'; throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' }) }
    if (line.startsWith('api repos/o/r/git/ref/')) return JSON.stringify({ object: { sha: at } })
    if (line.startsWith('api repos/o/r/contents/batch.json')) return 'blobsha\n'
    if (line.startsWith('api repos/o/r/git/blobs/blobsha')) return Buffer.from(JSON.stringify({ version: 1, repo: 'o/r', ops })).toString('base64')
    if (line.startsWith('issue artifact create')) return 'https://github.com/o/r/issues/7/artifacts/12\n'
    if (line.startsWith('api -X POST repos/o/r/issues/7/comments')) return JSON.stringify({ id: 5, html_url: 'u' })
    if (/^api -X POST repos\/o\/r\/git\//.test(line)) return JSON.stringify({ sha: 'r'.repeat(40) })
    return ''
  }
  const env = { REPO: 'o/r', REF: 'refs/factory-foreman/publish/abcdef12-34/batch', SHA: 'a'.repeat(40), ACTOR: 'ana', RUN_URL: 'https://x/runs/1' }
  return { calls, run, env }
}

test('the workflow makes the batch\'s writes as its own login and stores the results next to the batch', async () => {
  const { calls, run, env } = appWorld()
  const out = await publishRun({ env, run, log: () => {} })
  assert.deepEqual(out.results, [ { op: 'set-body' }, { op: 'create-artifact', artifact: 12 }, { op: 'comment', id: 5, url: 'u' } ])
  assert.ok(calls.some((c) => c.args.join(' ') === 'api repos/o/r/collaborators/ana/permission --jq .permission'))
  const ref = JSON.parse(calls.at(-1).input)
  assert.equal(ref.ref, 'refs/factory-foreman/publish/abcdef12-34/result')
  assert.deepEqual(JSON.parse(calls.find((c) => /git\/commits/.test(c.args.join(' '))).input).parents, [ 'a'.repeat(40) ])
})

test('the workflow refuses a dispatcher who can\'t write, a moved ref, bad inputs and a bad batch, before writing', async () => {
  for (const [ world, env, why ] of [
    [ appWorld({ permission: 'read' }), {}, /@ana can't write to o\/r \(read\)/ ],
    [ appWorld({ at: 'b'.repeat(40) }), {}, /is at bbbbbbbbbbbb, not aaaaaaaaaaaa/ ],
    [ appWorld(), { REF: 'refs/heads/main' }, /REF isn't/ ],
    [ appWorld(), { SHA: 'abc' }, /SHA isn't/ ],
    [ appWorld(), { ACTOR: 'a b' }, /ACTOR isn't/ ],
    [ appWorld({ ops: [ { op: 'merge-pr', issue: 7 } ] }), {}, /doesn't make/ ],
    [ appWorld({ published: true }), {}, /was already published/ ],
  ]) {
    await assert.rejects(publishRun({ env: { ...world.env, ...env }, run: world.run, log: () => {} }), why)
    assert.ok(!world.calls.some((c) => /issue (edit|artifact)|issues\/7\/comments|-X POST repos\/o\/r\/git\//.test(c.args.join(' '))), String(why))
  }
})

test('a write that fails stops the batch; what ran and why are stored', async () => {
  const { calls, run, env } = appWorld({ failOn: 'issue artifact create' })
  await assert.rejects(publishRun({ env, run, log: () => {} }), /create-artifact on #7 failed: HTTP 403/)
  const stored = JSON.parse(Buffer.from(JSON.parse(calls.find((c) => /-X POST repos\/o\/r\/git\/blobs/.test(c.args.join(' '))).input).content, 'base64').toString())
  assert.deepEqual(stored.results, [ { op: 'set-body' } ])
  assert.match(stored.error, /create-artifact on #7 failed/)
  assert.ok(!calls.some((c) => /issues\/7\/comments/.test(c.args.join(' '))))
})

test('history comes back oldest first; comments flatten across pages', async () => {
  const { run } = recorder({
    'issue artifact view': JSON.stringify({ number: 2, name: 'Shape', versions: [ { version: 2, body: 'b' }, { version: 1, body: 'a' } ] }),
    'api --paginate': JSON.stringify([ [ { id: 1, user: { login: 'a', type: 'User' }, body: 'x', created_at: 't' } ], [ { id: 2, user: { login: 'b[bot]', type: 'Bot' }, body: 'y', created_at: 'u' } ] ]),
  })
  const gh = createGitHub({ repo: 'o/r', run })
  assert.deepEqual((await gh.history(7, 2)).versions.map((v) => v.version), [ 1, 2 ])
  assert.deepEqual((await gh.comments(7)).map((c) => [ c.id, c.login, c.type ]), [ [ 1, 'a', 'User' ], [ 2, 'b[bot]', 'Bot' ] ])
})

test('permission: not a collaborator is none, other failures are errors', async () => {
  const fail = (stderr) => async () => { const e = new Error('gh failed'); e.stderr = stderr; throw e }
  assert.equal(await createGitHub({ repo: 'o/r', run: fail('gh: Not Found (HTTP 404)') }).permission('x'), 'none')
  await assert.rejects(createGitHub({ repo: 'o/r', run: fail('connection reset') }).permission('x'), /gh failed/)
})

test('issue: a missing issue is null, other failures are errors', async () => {
  const fail = (stderr) => async () => { const e = new Error('gh failed'); e.stderr = stderr; throw e }
  assert.equal(await createGitHub({ repo: 'o/r', run: fail('GraphQL: Could not resolve to an issue or pull request with the number of 9. (repository.issue)') }).issue(9), null)
  await assert.rejects(createGitHub({ repo: 'o/r', run: fail('connection reset') }).issue(9), /gh failed/)
})

test('ensureTag creates a tag, accepts one already at that commit through an annotated tag, and refuses one elsewhere', async () => {
  const fail = (stderr) => Object.assign(new Error(`gh failed: ${stderr}`), { stderr })
  const C = 'c'.repeat(40)
  const make = (answers) => {
    const calls = []
    const run = async (args) => { calls.push(args); const a = answers.shift(); if (a instanceof Error) throw a; return a ?? '' }
    return { calls, gh: createGitHub({ repo: 'o/r', run, botLogin: null }) }
  }
  // Created, as the developer, under refs/tags/.
  let { calls, gh } = make([ '' ])
  await gh.ensureTag('factory-foreman-assets/7/cccccccccccc', C)
  assert.deepEqual(calls[0], [ 'api', '-X', 'POST', 'repos/o/r/git/refs', '-f', 'ref=refs/tags/factory-foreman-assets/7/cccccccccccc', '-f', `sha=${C}` ])
  // Already there at the commit, directly or through an annotated tag object.
  ;({ calls, gh } = make([ fail('HTTP 422: Reference already exists'), `commit ${C}\n` ]))
  await gh.ensureTag('factory-foreman-assets/7/cccccccccccc', C)
  assert.equal(calls[1][1], 'repos/o/r/git/ref/tags/factory-foreman-assets/7/cccccccccccc')
  ;({ calls, gh } = make([ fail('HTTP 422: Reference already exists'), `tag ${'d'.repeat(40)}\n`, `commit ${C}\n` ]))
  await gh.ensureTag('t', C)
  assert.equal(calls[2][1], `repos/o/r/git/tags/${'d'.repeat(40)}`)
  // At another commit: an error naming it.
  ;({ gh } = make([ fail('HTTP 422: Reference already exists'), `commit ${'e'.repeat(40)}\n` ]))
  await assert.rejects(gh.ensureTag('t', C), /already points at eeeeeeeeeeee/)
  // Any other failure, a 422 rule violation included, is the POST's own error.
  ;({ calls, gh } = make([ fail('HTTP 422: Repository rule violations found') ]))
  await assert.rejects(gh.ensureTag('t', C), /Repository rule violations/)
  assert.equal(calls.length, 1)
  ;({ gh } = make([ fail('HTTP 422: Reference already exists'), fail('HTTP 404: Not Found') ]))
  await assert.rejects(gh.ensureTag('t', C), /Reference already exists/)
})
