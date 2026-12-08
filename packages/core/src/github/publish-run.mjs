// The publish workflow's side of publish.mjs: makes one batch of the App's writes.
// It runs with the App's installation token for the target repo as gh's login, so
// each write goes out as this login ('user' below means the App itself here).
//
// Inputs come from the environment, never from the command line:
//   REPO    the target repo, owner/name
//   REF     refs/factory-foreman/publish/<id>/batch
//   SHA     the batch commit the dispatcher stored
//   ACTOR   who dispatched the run (github.actor)
//   RUN_URL this run, for the results
import { pathToFileURL } from 'node:url'
import { createGitHub, ghRunner } from './gh.mjs'
import { BATCH_REF, REPO, checkBatch } from './publish.mjs'

const WRITE = new Set([ 'admin', 'maintain', 'write' ])

export async function publishRun({ env, run = ghRunner({ env }), log = console.log }) {
  const { REPO: repo, REF: ref, SHA: sha, ACTOR: actor, RUN_URL: runUrl = '' } = env
  if (!REPO.test(repo ?? '')) throw new Error('REPO isn\'t owner/name.')
  const id = BATCH_REF.exec(ref ?? '')?.[1]
  if (!id) throw new Error('REF isn\'t refs/factory-foreman/publish/<id>/batch.')
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('SHA isn\'t a full commit id.')
  if (!/^[\w-]+(\[bot\])?$/.test(actor ?? '')) throw new Error('ACTOR isn\'t a GitHub login.')
  const api = async (args, input) => JSON.parse(await run([ 'api', ...args ], input === undefined ? {} : { input: JSON.stringify(input) }))
  const github = createGitHub({ repo, run, botLogin: null })

  // Whoever dispatched the run must be able to write to the target repo themselves.
  const permission = await github.permission(actor)
  if (!WRITE.has(permission)) throw new Error(`@${actor} can't write to ${repo} (${permission}), so the App won't write there for them.`)
  // The batch is the commit the ref names now, so nobody else's batch is read.
  const at = (await api([ `repos/${repo}/git/ref/${ref.replace(/^refs\//, '')}` ])).object?.sha
  if (at !== sha) throw new Error(`${ref} is at ${String(at).slice(0, 12)}, not ${sha.slice(0, 12)}.`)
  // A batch is published once: a re-run of an old run would post its writes again.
  try {
    await run([ 'api', `repos/${repo}/git/ref/factory-foreman/publish/${id}/result` ])
    throw new Error(`Batch ${id} was already published (its result is stored); a batch isn't published twice.`)
  } catch (error) {
    if (!/HTTP 404|Not Found/.test(error.stderr ?? '')) throw error
  }
  // Read as a blob, which serves files the contents API won't (over 1 MB).
  const file = await github.blob(sha, 'batch.json')
  if (!file) throw new Error(`There's no batch.json at ${sha.slice(0, 12)}.`)
  const ops = checkBatch(JSON.parse(file.toString('utf8')), repo)

  const results = []
  let error = null
  for (const op of ops) {
    try {
      let result = {}
      if (op.op === 'set-body') await github.setBody(op.issue, op.body, 'user')
      else if (op.op === 'comment') result = await github.comment(op.issue, op.body, 'user')
      else if (op.op === 'create-artifact') result = { artifact: await github.createArtifact(op.issue, op.name, op.body, 'user') }
      else await github.editArtifact(op.issue, op.artifact, op.body, 'user')
      results.push({ op: op.op, ...result })
      log(`${results.length}. ${op.op} on #${op.issue}: done`)
    } catch (failure) {
      error = `${op.op} on #${op.issue} failed: ${String(failure.stderr || failure.message).trim().split('\n').slice(-2).join(' / ')}`
      log(error)
      break
    }
  }

  // The results sit next to the batch, for the CLI to read.
  const body = { version: 1, batch: sha, actor, run: runUrl, results, ...(error ? { error } : {}) }
  const blob = await api([ '-X', 'POST', `repos/${repo}/git/blobs`, '--input', '-' ], { content: Buffer.from(JSON.stringify(body, null, 2)).toString('base64'), encoding: 'base64' })
  const tree = await api([ '-X', 'POST', `repos/${repo}/git/trees`, '--input', '-' ], { tree: [ { path: 'results.json', mode: '100644', type: 'blob', sha: blob.sha } ] })
  const commit = await api([ '-X', 'POST', `repos/${repo}/git/commits`, '--input', '-' ], { message: `factory-foreman publish ${id}: results`, tree: tree.sha, parents: [ sha ] })
  await api([ '-X', 'POST', `repos/${repo}/git/refs`, '--input', '-' ], { ref: `refs/factory-foreman/publish/${id}/result`, sha: commit.sha })
  if (error) throw new Error(error)
  return body
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  publishRun({ env: process.env }).catch((error) => {
    process.stderr.write(`::error::${error.message.replace(/[\r\n]+/g, ' ')}\n`)
    process.exitCode = 1
  })
}
