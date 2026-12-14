import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Refusal } from '../src/errors.mjs'
import { createGitHub } from '../src/github/gh.mjs'
import { checkBatch, publishQueue } from '../src/github/publish.mjs'
import { publishRun } from '../src/github/publish-run.mjs'
import { recordComment } from '../src/issue/records.mjs'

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
function publisherWorld({ fail = null, watchFails = false, canPush = true, lateRun = 0 } = {}) {
  const calls = []
  const refs = new Map()
  const late = new Map()
  let n = 0
  let polls = 0
  const run = async (args, { input } = {}) => {
    calls.push({ args, input })
    const line = args.join(' ')
    if (/^api -X POST repos\/o\/r\/git\/(blobs|trees|commits)/.test(line)) return JSON.stringify({ sha: `${'5'.repeat(39)}${++n % 10}` })
    if (line.startsWith('api -X POST repos/o/r/git/refs')) { const body = JSON.parse(input); refs.set(body.ref, body.sha); return '{}' }
    if (line.startsWith('workflow run')) {
      const ref = args[args.indexOf('-f', args.indexOf('-f') + 1) + 1].slice(4)
      const batch = calls.filter((c) => /git\/blobs/.test(c.args.join(' '))).at(-1)
      const ops = JSON.parse(Buffer.from(JSON.parse(batch.input).content, 'base64').toString()).ops
      const results = ops.map((op, i) => (fail?.at === i ? null : op.op === 'create-artifact' ? { op: op.op, artifact: 40 + i } : { op: op.op })).filter((r, i) => !fail || i < fail.at)
      ;(lateRun ? late : refs).set(ref.replace(/batch$/, 'result'), { results, ...(fail ? { error: fail.error } : {}) })
      return `https://github.com/p/ff/actions/runs/${900 + n}\n`
    }
    // A run that's still going: the first status read drops, then it says in_progress until the lateRun-th read says completed.
    if (line.startsWith('run view') && line.includes('--json status')) {
      if (++polls === 1) throw Object.assign(new Error('gh failed'), { stderr: 'connection reset' })
      if (polls < lateRun) return 'in_progress\n'
      for (const [ k, v ] of late) refs.set(k, v)
      return 'completed\n'
    }
    if (line.startsWith('run watch')) { if (fail || watchFails || lateRun) throw Object.assign(new Error('run failed'), { stderr: 'exit 1' }); return '' }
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
  const publish = publishQueue({ repo: 'o/r', run, sleep: async () => {}, publisher: { repo: 'p/ff', workflow: 'publish.yml', bot: 'b[bot]' }, newBatchId: () => `batch-${calls.length.toString().padStart(4, '0')}`, say: (l) => said.push(l) })
  return { calls, run, publish, said, gh: createGitHub({ repo: 'o/r', run, publish, botLogin: 'b[bot]' }) }
}
const batches = (calls) => calls.filter((c) => /git\/blobs/.test(c.args.join(' '))).map((c) => JSON.parse(Buffer.from(JSON.parse(c.input).content, 'base64').toString()))

test('a watch that gives up while the run is still going waits for the run, through a dropped read, then takes its results', async () => {
  const { calls, gh } = publisherWorld({ lateRun: 3 })
  await gh.comment(7, 'hello', 'app')
  await gh.flush()
  assert.equal(calls.filter((c) => c.args.join(' ').includes('--json status')).length, 3)
})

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
  // The batch is a blob kept by a ref: no tree or commit is made under the developer's login.
  assert.ok(!calls.some((c) => /git\/(trees|commits)/.test(c.args.join(' '))))
  const blob = calls.find((c) => /git\/blobs/.test(c.args.join(' ')))
  const ref = JSON.parse(calls.find((c) => /git\/refs/.test(c.args.join(' '))).input)
  assert.match(ref.ref, /^refs\/factory-foreman\/publish\/batch-\d+\/batch$/)
  assert.equal(`sha=${ref.sha}`, dispatch.args.find((a) => a.startsWith('sha=')))
  assert.ok(blob)
  assert.deepEqual(calls.at(-1).args, [ 'issue', 'view', '7', '-R', 'o/r', '--json', 'number,title,body,url,state' ])
  // The developer's own writes go straight out.
  await gh.comment(7, 'mine', 'user')
  assert.deepEqual(JSON.parse(calls.at(-1).input), { body: 'mine' })
})

test('media goes out in the same batch as the record that links it; asking whether it\'s stored publishes nothing', async () => {
  const { calls, gh } = publisherWorld()
  const C = 'c'.repeat(40)
  gh.storeMedia(7, { commit: C, date: '2026-12-09T00:00:00Z', files: [ { path: 'design/AC-1.png', blob: 'b'.repeat(40) } ] })
  await gh.comment(7, 'links it', 'app')
  assert.equal(await gh.mediaStored(7, C), false)
  assert.equal(batches(calls).length, 0)
  await gh.flush()
  assert.deepEqual(batches(calls).map((b) => b.ops.map((o) => o.op)), [ [ 'store-media', 'comment' ] ])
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

test('the publish workflow takes only the writes it makes, each with its own fields, for its own repo', () => {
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
function appWorld({ published = false, permission = 'write', at = 'a'.repeat(40), type = 'blob', made = null, ops = [ { op: 'set-body', issue: 7, body: 'b' }, { op: 'create-artifact', issue: 7, name: 'Shape', body: 's' }, { op: 'comment', issue: 7, body: 'c' } ], failOn = null } = {}) {
  const calls = []
  const run = async (args, { input } = {}) => {
    calls.push({ args, input })
    const line = args.join(' ')
    if (failOn && line.startsWith(failOn)) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 403: Resource not accessible by integration' })
    if (line.includes('/collaborators/')) return `${permission}\n`
    if (line.startsWith('api repos/o/r/git/ref/factory-foreman/publish/abcdef12-34/result')) { if (published) return '{}'; throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' }) }
    if (line.startsWith('api repos/o/r/git/ref/')) return JSON.stringify({ object: { sha: at, type } })
    if (line.startsWith(`api repos/o/r/git/blobs/${'a'.repeat(40)}`)) return Buffer.from(JSON.stringify({ version: 1, repo: 'o/r', ops })).toString('base64')
    if (made && line.startsWith('api -X POST repos/o/r/git/commits') && JSON.parse(input).message.startsWith('factory-foreman media')) return JSON.stringify({ sha: made })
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
  assert.deepEqual(JSON.parse(calls.find((c) => /git\/commits/.test(c.args.join(' '))).input).parents, [])
})

test('store-media makes the commit the CLI built, as the App, from the uploaded blobs, and keeps it by its ref', async () => {
  const C = 'c'.repeat(40)
  const op = { op: 'store-media', issue: 7, commit: C, date: '2026-12-09T00:00:00Z', files: [ { path: 'design/AC-1.png', blob: 'b'.repeat(40) } ] }
  const { calls, run, env } = appWorld({ ops: [ op, { op: 'comment', issue: 7, body: 'c' } ], made: C })
  const out = await publishRun({ env, run, log: () => {} })
  assert.deepEqual(out.results[0], { op: 'store-media', commit: C })
  const posts = calls.filter((c) => c.args[1] === '-X').map((c) => [ c.args[3], c.input && JSON.parse(c.input) ])
  assert.deepEqual(posts[0], [ 'repos/o/r/git/trees', { tree: [ { path: 'design/AC-1.png', mode: '100644', type: 'blob', sha: 'b'.repeat(40) } ] } ])
  const who = { name: 'my-factory-foreman[bot]', email: '354154416+my-factory-foreman[bot]@users.noreply.github.com', date: op.date }
  assert.deepEqual(posts[1][1], { message: 'factory-foreman media for #7\n', tree: 'r'.repeat(40), parents: [], author: who, committer: who })
  assert.deepEqual(posts[2][1], { ref: `refs/factory-foreman/media/7/${C}`, sha: C })
  // A ref already there is fine only if it holds this commit.
  const taken = appWorld({ ops: [ op ], made: C })
  taken.run = ((inner) => async (args, o) => { const line = args.join(' '); if (line.startsWith('api -X POST repos/o/r/git/refs') && JSON.parse(o.input).ref.includes('/media/')) throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 422: Reference already exists' }); return inner(args, o) })(taken.run)
  await assert.rejects(publishRun({ env: taken.env, run: taken.run, log: () => {} }), /already points at aaaaaaaaaaaa/)
  // A commit that comes out different is never kept, and the batch stops there.
  const other = appWorld({ ops: [ op, { op: 'comment', issue: 7, body: 'c' } ], made: 'd'.repeat(40) })
  await assert.rejects(publishRun({ env: other.env, run: other.run, log: () => {} }), /came out as dddddddddddd, not cccccccccccc/)
  assert.ok(!other.calls.some((c) => /media\/7|issues\/7\/comments/.test(c.input ?? c.args.join(' '))))
})

test('a batch refuses a bad store-media write before anything is made', async () => {
  const { checkBatch } = await import('../src/github/publish.mjs')
  const good = { op: 'store-media', issue: 7, commit: 'c'.repeat(40), date: '2026-12-09T00:00:00Z', files: [ { path: 'design/AC-1.png', blob: 'b'.repeat(40) } ] }
  assert.ok(checkBatch({ version: 1, repo: 'o/r', ops: [ good ] }, 'o/r'))
  for (const bad of [
    { commit: 'abc' }, { date: '2026-12-09T00:00:00.123Z' }, { files: [] },
    { files: [ { path: '../x', blob: 'b'.repeat(40) } ] }, { files: [ { path: 'a/../b', blob: 'b'.repeat(40) } ] }, { files: [ { path: '/a', blob: 'b'.repeat(40) } ] },
    { files: [ { path: 'a', blob: 'b'.repeat(40) }, { path: 'a', blob: 'c'.repeat(40) } ] }, { files: [ { path: 'a', blob: 'b'.repeat(40) }, { path: 'a/b', blob: 'c'.repeat(40) } ] },
    { files: [ { path: 'a', blob: 'x' } ] }, { files: [ { path: 'a', blob: 'b'.repeat(40), mode: '100755' } ] },
  ]) assert.throws(() => checkBatch({ version: 1, repo: 'o/r', ops: [ { ...good, ...bad } ] }, 'o/r'), /bad (commit|date|files)/, JSON.stringify(bad))
})

test('the workflow refuses a dispatcher who can\'t write, a moved ref, bad inputs and a bad batch, before writing', async () => {
  for (const [ world, env, why ] of [
    [ appWorld({ permission: 'read' }), {}, /@ana can't write to o\/r \(read\)/ ],
    [ appWorld({ at: 'b'.repeat(40) }), {}, /is at blob bbbbbbbbbbbb, not blob aaaaaaaaaaaa/ ],
    [ appWorld({ type: 'commit' }), {}, /is at commit aaaaaaaaaaaa, not blob/ ],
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
  await gh.ensureTag('factory-foreman/7-slice-1/iter-1', C)
  assert.deepEqual(calls[0], [ 'api', '-X', 'POST', 'repos/o/r/git/refs', '-f', 'ref=refs/tags/factory-foreman/7-slice-1/iter-1', '-f', `sha=${C}` ])
  // Already there at the commit, directly or through an annotated tag object.
  ;({ calls, gh } = make([ fail('HTTP 422: Reference already exists'), `commit ${C}\n` ]))
  await gh.ensureTag('factory-foreman/7-slice-1/iter-1', C)
  assert.equal(calls[1][1], 'repos/o/r/git/ref/tags/factory-foreman/7-slice-1/iter-1')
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

// A slice merge in the workflow (D68): the App checks the slice PR, its approval and
// CI itself, then merges through the asynchronous merge API held to that head.
function mergeWorld({ pr = {}, records = 'ana', reviews = [], config = { version: 1 }, ci = 'success', merge = 'merged', landed = true, uuid = 'u1', flaky = false, head = 'f'.repeat(40) } = {}) {
  const H = 'f'.repeat(40)
  const op = { op: 'merge-slice', issue: 7, slice: 1, pr: 9, sha: H }
  const world = appWorld({ ops: [ op ] })
  let merged = false
  const record = (login, at = H) => ({ id: 1, user: { login, type: 'User' }, body: recordComment('Approved **slice 1**.', { type: 'slice-approval', repo: 'o/r', issue: 7, slice: 1, pr: 9, head: at, approver: login }) })
  const inner = world.run
  world.run = async (args, o = {}) => {
    const line = args.join(' ')
    if (line.startsWith('pr view 9')) {
      world.calls.push({ args })
      return JSON.stringify({ number: 9, state: merged ? 'MERGED' : 'OPEN', isDraft: false, isCrossRepository: false, headRefName: 'factory-foreman/7-slice-1', headRefOid: head, baseRefName: 'factory-foreman/7', ...pr })
    }
    if (line === 'api repos/o/r --jq .default_branch') return 'main\n'
    if (line.startsWith('pr ready 9')) { world.calls.push({ args }); return '' }
    if (line.includes('/contents/factory-foreman.config.json')) {
      world.calls.push({ args })
      if (!config) throw Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' })
      return Buffer.from(JSON.stringify(config)).toString('base64')
    }
    if (line.includes('pulls/9/reviews')) return JSON.stringify([ reviews ])
    if (line.includes('issues/9/comments')) return JSON.stringify([ !records ? [] : typeof records === 'object' && !Array.isArray(records) ? [ records ] : [ record(...[].concat(records)) ] ])
    if (line.includes('/collaborators/eve/')) return 'read\n'
    if (line.includes('/check-runs')) return JSON.stringify([ { check_runs: [ { name: 'ci', status: 'completed', conclusion: ci } ] } ])
    if (line.includes('/commits/') && line.endsWith('/status')) return '{}'
    if (line.includes('pulls/9/merge-async/u1')) {
      world.calls.push({ args })
      if (flaky) { flaky = false; throw Object.assign(new Error('gh failed'), { stderr: 'HTTP 502: Bad Gateway' }) }
      if (merge === 'merged' && landed) merged = true
      return JSON.stringify({ status: merge, details: {} })
    }
    if (line.includes('pulls/9/merge-async')) { world.calls.push({ args, input: o.input }); return JSON.stringify({ status: 'pending', details: uuid ? { uuid } : {} }) }
    return inner(args, o)
  }
  return { ...world, H }
}
const asyncMerges = (calls) => calls.filter((c) => c.args.includes('PUT'))

test('merge-slice: the App merges an approved slice PR into its issue branch, only at that head', async () => {
  // CI isn't read here (the App can't read checks): red CI is the CLI's refusal.
  const { calls, run, env, H } = mergeWorld({ ci: 'failure' })
  const out = await publishRun({ env, run, log: () => {}, sleep: async () => {} })
  assert.deepEqual(out.results, [ { op: 'merge-slice', merged: H } ])
  const [ put ] = asyncMerges(calls)
  assert.deepEqual(put.args.slice(0, 5), [ 'api', '-H', 'X-GitHub-Api-Version: 2026-03-10', '-X', 'PUT' ])
  assert.equal(put.args[5], 'repos/o/r/pulls/9/merge-async')
  assert.deepEqual(JSON.parse(put.input), { sha: H, merge_method: 'merge', merge_action: 'direct_merge' })
  // The config is read from the default branch, which a writer can't change by pushing to the issue branch.
  assert.ok(calls.some((c) => c.args.join(' ') === 'api repos/o/r/contents/factory-foreman.config.json?ref=main --jq .content'))
  // A draft is marked ready only once the checks pass, just before the merge.
  const draft = mergeWorld({ pr: { isDraft: true } })
  await publishRun({ env: draft.env, run: draft.run, log: () => {}, sleep: async () => {} })
  assert.deepEqual(draft.calls.filter((c) => /^pr ready|merge-async$/.test(c.args.join(' ')) || c.args.includes('PUT')).map((c) => c.args[0] === 'pr' ? 'ready' : 'merge'), [ 'ready', 'merge' ])
  // A failed read while GitHub merges is read again.
  const flaky = mergeWorld({ flaky: true })
  assert.equal((await publishRun({ env: flaky.env, run: flaky.run, log: () => {}, sleep: async () => {} })).results[0].merged, H)
  // A second approver required: a teammate's GitHub review still counts.
  const second = mergeWorld({ records: null, config: { approvals: { requireSecondApprover: true } }, reviews: [ { user: { login: 'ben', type: 'User' }, state: 'APPROVED', commit_id: 'f'.repeat(40) } ] })
  assert.equal((await publishRun({ env: second.env, run: second.run, log: () => {}, sleep: async () => {} })).results[0].merged, H)
  // A teammate's review of that head counts the same as an approval record.
  const reviewed = mergeWorld({ records: null, reviews: [ { user: { login: 'ben', type: 'User' }, state: 'APPROVED', commit_id: 'f'.repeat(40) } ] })
  assert.equal((await publishRun({ env: reviewed.env, run: reviewed.run, log: () => {}, sleep: async () => {} })).results[0].merged, H)
})

test('merge-slice: the App refuses, before asking GitHub to merge, anything but an approved slice PR at that head', async () => {
  for (const [ world, why ] of [
    [ mergeWorld({ records: null }), /isn't approved at its head fffffff/ ],
    [ mergeWorld({ records: [ 'ana', 'd'.repeat(40) ] }), /isn't approved at its head/ ],
    [ mergeWorld({ head: 'e'.repeat(40) }), /head is eeeeeee, not fffffff/ ],
    [ mergeWorld({ pr: { headRefName: 'factory-foreman/7-slice-2' } }), /not slice 1 of #7 into factory-foreman\/7/ ],
    // Stacked on the slice below: the async API would merge that one too.
    [ mergeWorld({ pr: { baseRefName: 'factory-foreman/7-slice-0' } }), /not slice 1 of #7 into factory-foreman\/7/ ],
    [ mergeWorld({ pr: { baseRefName: 'main', headRefName: 'feature' } }), /not slice 1/ ],
    [ mergeWorld({ pr: { isCrossRepository: true } }), /comes from a fork/ ],
    [ mergeWorld({ reviews: [ { user: { login: 'eve', type: 'User' }, state: 'APPROVED', commit_id: 'f'.repeat(40) } ], records: null }), /isn't approved at its head/ ],
    [ mergeWorld({ reviews: [ { user: { login: 'bot', type: 'Bot' }, state: 'APPROVED', commit_id: 'f'.repeat(40) } ], records: null }), /isn't approved at its head/ ],
    // A record whose approver isn't the comment's author, or an edited one, doesn't count.
    [ mergeWorld({ records: { id: 1, user: { login: 'ben', type: 'User' }, body: recordComment('x', { type: 'slice-approval', repo: 'o/r', issue: 7, slice: 1, pr: 9, head: 'f'.repeat(40), approver: 'ana' }) } }), /isn't approved at its head/ ],
    [ mergeWorld({ records: { id: 1, user: { login: 'ana', type: 'User' }, created_at: '2026-12-10T00:00:00Z', updated_at: '2026-12-10T01:00:00Z', body: recordComment('x', { type: 'slice-approval', repo: 'o/r', issue: 7, slice: 1, pr: 9, head: 'f'.repeat(40), approver: 'ana' }) } }), /isn't approved at its head/ ],
    [ mergeWorld({ config: null }), /has no factory-foreman.config.json on main/ ],
    // A preset the App can't read might require a second approver: it counts as requiring one.
    [ mergeWorld({ config: { extends: [ '@org/preset' ] } }), /requires a second approver/ ],
    [ mergeWorld({ uuid: null }), /gave no request id/ ],
    [ mergeWorld({ pr: { state: 'CLOSED' } }), /is closed/ ],
    [ mergeWorld({ reviews: [ { user: { login: 'ben', type: 'User' }, state: 'CHANGES_REQUESTED', commit_id: 'f'.repeat(40) } ] }), /@ben requested changes on #9/ ],
    // The repo's own config asks for a second approver: an approval record doesn't count.
    [ mergeWorld({ config: { approvals: { requireSecondApprover: true } } }), /requires a second approver/ ],
  ]) {
    await assert.rejects(publishRun({ env: world.env, run: world.run, log: () => {}, sleep: async () => {} }), why)
    if (!/request id/.test(String(why))) assert.equal(asyncMerges(world.calls).length, 0, String(why))
    assert.ok(!world.calls.some((c) => c.args[0] === 'pr' && c.args[1] === 'ready'), String(why))
  }
})

test('merge-slice: a merge GitHub doesn\'t finish fails the write', async () => {
  const { run, env } = mergeWorld({ merge: 'failed' })
  await assert.rejects(publishRun({ env, run, log: () => {}, sleep: async () => {} }), /merge-slice on #7 failed: GitHub's merge of #9 ended failed/)
  // GitHub saying merged isn't enough: the PR must be merged, at that head.
  const unmerged = mergeWorld({ landed: false })
  await assert.rejects(publishRun({ env: unmerged.env, run: unmerged.run, log: () => {}, sleep: async () => {} }), /#9 is open at fffffff after the merge, not merged at fffffff/)
  // One still pending at the deadline fails too, and isn't reported merged.
  const queued = mergeWorld({ merge: 'enqueued' })
  await assert.rejects(publishRun({ env: queued.env, run: queued.run, log: () => {}, sleep: async () => {} }), /still in a merge queue; once it's merged, run the command again/)
  const slow = mergeWorld({ merge: 'pending' })
  let t = 0
  await assert.rejects(publishRun({ env: slow.env, run: slow.run, log: () => {}, sleep: async () => {}, now: () => (t += 60_000) }), /still pending/)
})

test('a batch refuses a bad merge-slice write', () => {
  const good = { op: 'merge-slice', issue: 7, slice: 1, pr: 9, sha: 'f'.repeat(40) }
  assert.ok(checkBatch({ version: 1, repo: 'o/r', ops: [ good ] }, 'o/r'))
  for (const bad of [ { sha: 'abc' }, { slice: 0 }, { pr: '9' }, { method: 'squash' } ]) assert.throws(() => checkBatch({ version: 1, repo: 'o/r', ops: [ { ...good, ...bad } ] }, 'o/r'), /bad (sha|slice|pr)|doesn't take: method/, JSON.stringify(bad))
})

// The feature PR in the workflow (D81): the issue branch into the default branch, opened or updated as the App.
function featureWorld({ prs = [] } = {}) {
  const op = { op: 'feature-pr', issue: 7, title: 'Counter (#7)', body: 'Closes #7' }
  const world = appWorld({ ops: [ op ] })
  const inner = world.run
  world.run = async (args, o = {}) => {
    const line = args.join(' ')
    if (line === 'api repos/o/r --jq .default_branch') return 'main\n'
    if (line.startsWith('pr list')) return JSON.stringify(prs)
    if (line.startsWith('pr create') || line.startsWith('api -X PATCH repos/o/r/pulls/')) { world.calls.push({ args, input: o.input }); return line.startsWith('pr create') ? 'https://github.com/o/r/pull/30\n' : '{}' }
    return inner(args, o)
  }
  return world
}

test('feature-pr: the App opens the issue branch into the default branch, or updates the open one; never a merged or misdirected one', async () => {
  const opened = featureWorld()
  assert.deepEqual((await publishRun({ env: opened.env, run: opened.run, log: () => {} })).results, [ { op: 'feature-pr', pr: 30, base: 'main', opened: true } ])
  const create = opened.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create')
  assert.deepEqual(create.args.slice(0, 10), [ 'pr', 'create', '-R', 'o/r', '--head', 'factory-foreman/7', '--base', 'main', '--title', 'Counter (#7)' ])
  assert.ok(!create.args.includes('--draft'))
  assert.equal(create.input, 'Closes #7')
  const open = featureWorld({ prs: [ { number: 31, state: 'OPEN', baseRefName: 'main', isCrossRepository: false } ] })
  assert.deepEqual((await publishRun({ env: open.env, run: open.run, log: () => {} })).results, [ { op: 'feature-pr', pr: 31, base: 'main', opened: false } ])
  assert.deepEqual(JSON.parse(open.calls.find((c) => c.args.includes('PATCH')).input), { title: 'Counter (#7)', body: 'Closes #7' })
  for (const [ prs, why ] of [
    [ [ { number: 31, state: 'MERGED', baseRefName: 'main', isCrossRepository: false } ], /factory-foreman\/7 was already merged \(#31\)/ ],
    [ [ { number: 31, state: 'OPEN', baseRefName: 'develop', isCrossRepository: false } ], /#31 is factory-foreman\/7 into develop, not main/ ],
  ]) {
    const world = featureWorld({ prs })
    await assert.rejects(publishRun({ env: world.env, run: world.run, log: () => {} }), why)
    assert.ok(!world.calls.some((c) => c.args[1] === 'create' || c.args.includes('PATCH')), String(why))
  }
  // A fork's PR from a branch of the same name isn't the feature PR: a new one opens.
  const fork = featureWorld({ prs: [ { number: 32, state: 'OPEN', baseRefName: 'main', isCrossRepository: true } ] })
  assert.equal((await publishRun({ env: fork.env, run: fork.run, log: () => {} })).results[0].pr, 30)
})

test('a batch refuses a bad feature-pr write', () => {
  const good = { op: 'feature-pr', issue: 7, title: 't', body: 'b' }
  assert.ok(checkBatch({ version: 1, repo: 'o/r', ops: [ good ] }, 'o/r'))
  for (const bad of [ { title: '' }, { title: 'x'.repeat(257) }, { body: 'x'.repeat(70_000) }, { base: 'main' } ]) assert.throws(() => checkBatch({ version: 1, repo: 'o/r', ops: [ { ...good, ...bad } ] }, 'o/r'), /bad (title|body)|doesn't take: base/, JSON.stringify(bad))
})
