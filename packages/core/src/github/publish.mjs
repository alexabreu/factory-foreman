// Writes as the factory's App, with no App key on the developer's machine (D21, D62).
//
// The CLI queues the App's writes (the issue body, comments, issue artifacts, media,
// slice merges, the feature PR)
// and publishes them in one batch: it uploads the batch to the target repo as a raw
// blob, kept by refs/factory-foreman/publish/<id>/batch (a blob has no author or
// commit: the developer's login writes no history), then dispatches the publish
// workflow in the publisher repo, which holds the App's key in an environment
// secret. The workflow checks that whoever dispatched it can write to the target
// repo, reads that blob, makes each write as the App, and stores the results in a
// commit of its own under .../result.
//
// Media (D66): the CLI builds each media commit locally, with the App as author
// and committer, so its links are known before anything is published. A
// store-media write uploads nothing itself: the CLI has uploaded the files as raw
// blobs, and the App makes the same commit from them, checks it has the commit id
// the CLI expects, and keeps it by refs/factory-foreman/media/<n>/<commit>.
//
// Merges (D68): a merge-slice write names a slice PR and the head that was approved.
// The workflow checks, as the App, that the PR is that slice's, into the issue
// branch, still at that head and approved there (CI is the CLI's check), then merges it through
// GitHub's asynchronous merge API held to that head, and waits for the result.
//
// The feature PR (D81): a feature-pr write names only the issue. The workflow checks,
// as the App, that every slice of the approved Design was merged and recorded by the
// App and that factory-foreman/<n> is at the last one's merge; it builds the title and
// body from the issue's trusted records, then opens the branch into the default
// branch, or updates the PR it opened before. The team's review merges it.
//
// One batch per command where it can be: a write whose result the command needs
// (a new artifact's number) or any other GitHub call publishes what's queued first,
// so writes and reads keep their order.
import { Refusal } from '../errors.mjs'

// The one publisher (D62). Built in, not read from a repo's config: the bot login is what
// makes records trusted, so a branch mustn't be able to name another one.
// The author is the bot's own git identity (its user id is 354154416), for media commits.
export const PUBLISHER = Object.freeze({ repo: 'alexabreu/factory-foreman', workflow: 'publish.yml', bot: 'my-factory-foreman[bot]', author: Object.freeze({ name: 'my-factory-foreman[bot]', email: '354154416+my-factory-foreman[bot]@users.noreply.github.com' }) })

// The writes the workflow makes, and the fields each takes. Nothing else is published.
export const OPS = Object.freeze({
  'set-body': [ 'issue', 'body' ],
  comment: [ 'issue', 'body' ],
  'create-artifact': [ 'issue', 'name', 'body' ],
  'edit-artifact': [ 'issue', 'artifact', 'body' ],
  'store-media': [ 'issue', 'commit', 'date', 'files' ],
  // The workflow checks the slice's approval and CI itself before it merges (D68).
  'merge-slice': [ 'issue', 'slice', 'pr', 'sha' ],
  // The workflow builds the PR from the issue's records and checks every slice is merged (D81).
  'feature-pr': [ 'issue' ],
})
const MAX_MEDIA_FILES = 100
const SHA1 = /^[0-9a-f]{40}$/
// A media commit's date, to the second, as the CLI wrote it into the commit.
const DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/
const MEDIA_PATH = /^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/
export const mediaMessage = (n) => `factory-foreman media for #${n}`
export const MAX_OPS = 50
// How long a command waits for one publish run, queued time included.
const WATCH_TIMEOUT = 15 * 60_000
// GitHub's limit on an issue body or comment (a PR's too). Artifacts take longer documents.
export const MAX_BODY = 65_536
const MAX_ARTIFACT = 1_000_000
export const REPO = /^[\w.-]+\/[\w.-]+$/
export const BATCH_REF = /^refs\/factory-foreman\/publish\/([a-z0-9-]{8,64})\/batch$/

// The files of a store-media write: 1 to 100 distinct paths, each a blob id.
function checkMediaFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_MEDIA_FILES) return false
  const paths = new Set()
  for (const f of files) {
    if (!f || typeof f !== 'object' || Object.keys(f).sort().join() !== 'blob,path') return false
    if (typeof f.path !== 'string' || !MEDIA_PATH.test(f.path) || f.path.split('/').some((p) => /^\.+$/.test(p)) || paths.has(f.path)) return false
    if (typeof f.blob !== 'string' || !SHA1.test(f.blob)) return false
    paths.add(f.path)
  }
  // A path can't be both a file and a folder.
  return ![ ...paths ].some((p) => [ ...paths ].some((q) => q.startsWith(`${p}/`)))
}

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
      const ok = k === 'issue' || k === 'artifact' || k === 'slice' || k === 'pr' ? Number.isInteger(v) && v > 0
        : k === 'commit' || k === 'sha' ? typeof v === 'string' && SHA1.test(v)
          : k === 'date' ? typeof v === 'string' && DATE.test(v)
            : k === 'files' ? checkMediaFiles(v)
              : typeof v === 'string' && v.length > 0 && v.length <= (k === 'name' ? 100 : op.op.endsWith('artifact') ? MAX_ARTIFACT : MAX_BODY)
      if (!ok) throw new Error(`Write ${i + 1} (${op.op}) has a bad ${k}.`)
    }
  })
  return batch.ops
}

// Uploads bytes as a blob of the repo, as this gh login, and returns its id. A
// blob is only content: it names no author and belongs to no commit.
export async function uploadBlob(run, repo, bytes) {
  const out = JSON.parse(await run([ 'api', '-X', 'POST', `repos/${repo}/git/blobs`, '--input', '-' ], { input: JSON.stringify({ content: Buffer.from(bytes).toString('base64'), encoding: 'base64' }) }))
  if (!SHA1.test(out?.sha ?? '')) throw new Error(`Uploading a blob to ${repo} returned no blob id.`)
  return out.sha
}

const newId = () => `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`
const tail = (text, n = 6) => String(text).trim().split('\n').slice(-n).join(' / ')

// The CLI's side. `run` is gh as the developer; `say` reports each batch while it waits.
export function publishQueue({ repo, run, publisher = PUBLISHER, newBatchId = newId, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), say = (line) => process.stderr.write(`${line}\n`) }) {
  const queue = []
  const api = (args, input) => run([ 'api', ...args ], input === undefined ? {} : { input: JSON.stringify(input) })
  const json = async (args, input) => JSON.parse(await api(args, input))

  // The batch as a blob, kept by a ref: no commit, so nothing is written under the developer's name.
  async function store(id, batch) {
    const blob = await uploadBlob(run, repo, Buffer.from(JSON.stringify(batch, null, 2)))
    await json([ '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-' ], { ref: `refs/factory-foreman/publish/${id}/batch`, sha: blob })
    return blob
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

  async function runStatus(runId) {
    return (await run([ 'run', 'view', runId, '-R', publisher.repo, '--json', 'status', '--jq', '.status' ])).trim()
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
      const until = Date.now() + WATCH_TIMEOUT
      try {
        await run([ 'run', 'watch', runId, '-R', publisher.repo, '--exit-status', '--interval', '3' ], { timeout: WATCH_TIMEOUT })
      } catch (error) {
        failed = error
      }
      // gh run watch can give up while the run is still going (a dropped request, say):
      // then wait for the run itself, through dropped reads too, before judging it by its results.
      let timedOut = Boolean(failed?.killed)
      let got = null
      while (failed && !timedOut) {
        try {
          got = await results(id)
          if (got || (await runStatus(runId)) === 'completed') break
        } catch { /* gh dropped this read too: try again until the deadline */ }
        if (Date.now() > until) timedOut = true
        else await sleep(3000)
      }
      got ??= await results(id)
      if (timedOut && !got) throw new Refusal(`The publish run hasn't finished after ${WATCH_TIMEOUT / 60_000} minutes and may still post ${ops.length} write(s): ${link}. Don't run this again until it's done.`)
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
