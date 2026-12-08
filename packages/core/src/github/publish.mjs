// Writes as the factory's App, with no App key on the developer's machine (D21, D62).
//
// The CLI queues the App's writes (the issue body, comments, issue artifacts) and
// publishes them in one batch: it stores the batch as a commit with no parent under
// refs/factory-foreman/publish/<id>/batch in the target repo, with the developer's
// own login, then dispatches the publish workflow in the publisher repo, which holds
// the App's key in an environment secret. The workflow checks that whoever
// dispatched it can write to the target repo, reads the batch at that commit, makes
// each write as the App, and stores the results next to the batch, under .../result.
//
// One batch per command where it can be: a write whose result the command needs
// (a new artifact's number) or any other GitHub call publishes what's queued first,
// so writes and reads keep their order.
import { Refusal } from '../errors.mjs'

// The one publisher (D62). Built in, not read from a repo's config: the bot login is what
// makes records trusted, so a branch mustn't be able to name another one.
export const PUBLISHER = Object.freeze({ repo: 'alexabreu/factory-foreman', workflow: 'publish.yml', bot: 'my-factory-foreman[bot]' })

// The writes the workflow makes, and the fields each takes. Nothing else is published.
export const OPS = Object.freeze({
  'set-body': [ 'issue', 'body' ],
  comment: [ 'issue', 'body' ],
  'create-artifact': [ 'issue', 'name', 'body' ],
  'edit-artifact': [ 'issue', 'artifact', 'body' ],
})
export const MAX_OPS = 50
// How long a command waits for one publish run, queued time included.
const WATCH_TIMEOUT = 15 * 60_000
// GitHub's limit on an issue body or comment. Artifacts take longer documents.
const MAX_BODY = 65_536
const MAX_ARTIFACT = 1_000_000
export const REPO = /^[\w.-]+\/[\w.-]+$/
export const BATCH_REF = /^refs\/factory-foreman\/publish\/([a-z0-9-]{8,64})\/batch$/

// A batch as the workflow accepts it, or an error saying why not. Used on both sides.
export function checkBatch(batch, repo) {
  if (!batch || batch.version !== 1) throw new Error('The batch isn\'t version 1.')
  if (batch.repo !== repo) throw new Error(`The batch is for ${batch.repo}, not ${repo}.`)
  if (!Array.isArray(batch.ops) || !batch.ops.length || batch.ops.length > MAX_OPS) throw new Error(`A batch holds 1 to ${MAX_OPS} writes.`)
  batch.ops.forEach((op, i) => {
    const fields = OPS[op?.op]
    if (!fields) throw new Error(`Write ${i + 1} is "${op?.op}", which the publish workflow doesn't make.`)
    const extra = Object.keys(op).filter((k) => k !== 'op' && !fields.includes(k))
    if (extra.length) throw new Error(`Write ${i + 1} (${op.op}) has fields it doesn't take: ${extra.join(', ')}.`)
    for (const k of fields) {
      const v = op[k]
      const ok = k === 'issue' || k === 'artifact' ? Number.isInteger(v) && v > 0 : typeof v === 'string' && v.length > 0 && v.length <= (k === 'name' ? 100 : op.op.endsWith('artifact') ? MAX_ARTIFACT : MAX_BODY)
      if (!ok) throw new Error(`Write ${i + 1} (${op.op}) has a bad ${k}.`)
    }
  })
  return batch.ops
}

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`
const tail = (text, n = 6) => String(text).trim().split('\n').slice(-n).join(' / ')

// The CLI's side. `run` is gh as the developer; `say` reports each batch while it waits.
export function publishQueue({ repo, run, publisher = PUBLISHER, newBatchId = newId, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), say = (line) => process.stderr.write(`${line}\n`) }) {
  const queue = []
  const api = (args, input) => run([ 'api', ...args ], input === undefined ? {} : { input: JSON.stringify(input) })
  const json = async (args, input) => JSON.parse(await api(args, input))

  async function store(id, batch) {
    const blob = await json([ '-X', 'POST', `repos/${repo}/git/blobs`, '--input', '-' ], { content: Buffer.from(JSON.stringify(batch, null, 2)).toString('base64'), encoding: 'base64' })
    const tree = await json([ '-X', 'POST', `repos/${repo}/git/trees`, '--input', '-' ], { tree: [ { path: 'batch.json', mode: '100644', type: 'blob', sha: blob.sha } ] })
    const commit = await json([ '-X', 'POST', `repos/${repo}/git/commits`, '--input', '-' ], { message: `factory-foreman publish ${id}`, tree: tree.sha, parents: [] })
    await json([ '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-' ], { ref: `refs/factory-foreman/publish/${id}/batch`, sha: commit.sha })
    return commit.sha
  }

  async function results(id) {
    let sha
    try {
      sha = (await api([ `repos/${repo}/git/ref/factory-foreman/publish/${id}/result`, '--jq', '.object.sha' ])).trim()
    } catch (error) {
      if (/HTTP 404|Not Found/.test(error.stderr ?? error.message)) return null
      throw error
    }
    const content = (await api([ `repos/${repo}/contents/results.json?ref=${sha}`, '--jq', '.content' ])).replace(/\s/g, '')
    return JSON.parse(Buffer.from(content, 'base64').toString('utf8'))
  }

  // The run a dispatch started, by the batch id in its name, for a gh that doesn't print its URL.
  async function findRun(id) {
    for (let i = 0; i < 10; i++) {
      const runs = JSON.parse(await run([ 'run', 'list', '-R', publisher.repo, '--workflow', publisher.workflow, '--limit', '20', '--json', 'databaseId,displayTitle' ]))
      const found = runs.find((r) => r.displayTitle.includes(id))
      if (found) return String(found.databaseId)
      await sleep(3000)
    }
    throw new Error(`Dispatched the publish workflow for batch ${id} but can't find its run in ${publisher.repo}.`)
  }

  // Why a run failed before it stored results: its first error annotation (the workflow's ::error:: line).
  async function runError(runId) {
    try {
      const jobs = JSON.parse(await run([ 'run', 'view', runId, '-R', publisher.repo, '--json', 'jobs' ])).jobs ?? []
      for (const job of jobs) {
        const notes = JSON.parse(await api([ `repos/${publisher.repo}/check-runs/${job.databaseId}/annotations` ]))
        const note = notes.find((n) => n.annotation_level === 'failure' && !/^Process completed with exit code/.test(n.message))
        if (note) return note.message
      }
    } catch { /* the run's URL is in the message either way */ }
    return 'the run failed before storing its results'
  }

  // One batch: the ops are taken off the queue before anything waits, so a call
  // made meanwhile can't publish them again.
  async function publishBatch() {
    const taken = queue.splice(0, MAX_OPS)
    const ops = taken.map((t) => t.op)
    let link = null
    try {
      const id = newBatchId()
      const sha = await store(id, { version: 1, repo, ops })
      let out
      try {
        out = await run([ 'workflow', 'run', publisher.workflow, '-R', publisher.repo, '-f', `repo=${repo}`, '-f', `ref=refs/factory-foreman/publish/${id}/batch`, '-f', `sha=${sha}` ])
      } catch (error) {
        throw new Refusal(`Couldn't start the publish workflow in ${publisher.repo} (it needs write access there): ${tail(error.stderr || error.message, 2)}`)
      }
      link = `https://github.com/${publisher.repo}/actions`
      const runId = out.match(/\/actions\/runs\/(\d+)/)?.[1] ?? (await findRun(id))
      link = `https://github.com/${publisher.repo}/actions/runs/${runId}`
      say(`Publishing ${ops.length} write(s) as the App: ${link}`)
      let failed = null
      try {
        await run([ 'run', 'watch', runId, '-R', publisher.repo, '--exit-status', '--interval', '3' ], { timeout: WATCH_TIMEOUT })
      } catch (error) {
        failed = error
      }
      if (failed?.killed && !(await results(id))) throw new Refusal(`The publish run hasn't finished after ${WATCH_TIMEOUT / 60_000} minutes and may still post ${ops.length} write(s): ${link}. Don't run this again until it's done.`)
      const got = await results(id)
      const done = got?.results?.length ?? 0
      // A complete, clean result counts even when watching the run failed (a dropped connection, say).
      if (failed && !(got && !got.error && done === ops.length)) {
        const why = got?.error ?? (await runError(runId))
        throw new Refusal(`Publishing as the App failed after ${done} of ${ops.length} write(s): ${why} (https://github.com/${publisher.repo}/actions/runs/${runId})`)
      }
      if (got?.error || done !== ops.length) throw new Refusal(`Publishing as the App stopped after ${done} of ${ops.length} write(s): ${got?.error ?? 'its results are incomplete'} (https://github.com/${publisher.repo}/actions/runs/${runId})`)
      taken.forEach((t, i) => t.resolve(got.results[i]))
      return got.results
    } catch (caught) {
      // Once the workflow is started, a failure here doesn't stop the run from posting.
      const error = link && !(caught instanceof Refusal) ? new Refusal(`Lost track of the publish run after starting it (${caught.message}); its writes may still post: ${link}. Check it before running this again.`) : caught
      // The command stops here; what didn't publish is reported, not retried later.
      for (const t of [ ...taken, ...queue.splice(0) ]) t.reject(error)
      throw error
    }
  }

  // Publishes everything queued, one batch at a time; a flush already under way finishes first.
  let current = null
  async function flush() {
    const all = []
    for (;;) {
      while (current) await current.catch(() => {})
      if (!queue.length) return all
      current = publishBatch()
      try {
        all.push(...(await current))
      } finally {
        current = null
      }
    }
  }

  // Whether this login can start the publish workflow (write access to the publisher repo).
  async function canDispatch() {
    return (await run([ 'api', `repos/${publisher.repo}`, '--jq', '.permissions.push' ])).trim() === 'true'
  }

  return {
    publisher,
    canDispatch,
    // Queues a write, checked now so a bad one fails where it's made; the promise
    // settles with its result once it's published (or rejects if it never is).
    enqueue(op) {
      checkBatch({ version: 1, repo, ops: [ op ] }, repo)
      let entry
      const done = new Promise((resolve, reject) => { entry = { op, resolve, reject } })
      done.catch(() => {})
      queue.push(entry)
      return done
    },
    flush,
  }
}
