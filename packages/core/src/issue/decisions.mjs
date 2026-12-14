// Decisions live in one place: a "Decisions" artifact on the issue, a table the
// App writes, a new version at each checkpoint and approval, so GitHub keeps
// its history. The issue body only says how many there are and where.
//
// Another checkpoint or approval may write at the same moment, and either
// write could drop the other's rows. So each write holds every row any
// App-written version has held, plus ours, and is checked again, as the
// Changelog is. A table left in the issue body by an older version of
// factory-foreman is carried into the artifact the first time it's written.
//
// Each decision says why it was made and what else was considered (D80). Rows
// written before that have four cells; they're read as rows with the two new
// cells empty, so a row is the same row whichever version holds it.
import { Refusal } from '../errors.mjs'
import { byBot } from './records.mjs'
import { cell, getSection } from './sections.mjs'

export const DECISIONS = 'Decisions'
const HEADER = '| Date | Decision | Why | Considered | By | Step |\n| --- | --- | --- | --- | --- | --- |'

// A row from a note carries the note's id, hidden, so writing that note again
// (a retry after a write that partly landed) doesn't add it twice.
const idMark = (id) => `<!-- note:${String(id).replace(/[^\w-]/g, '')} -->`
export const decisionRow = (r) => `| ${cell(r.date)} | ${cell(r.text)}${r.id ? ` ${idMark(r.id)}` : ''} | ${cell(r.why ?? '')} | ${cell(r.considered ?? '')} | ${cell(r.by)} | ${cell(r.step ?? '')} |`

// A four-cell row (Date, Decision, By, Step) from before D80, upgraded with
// empty Why and Considered cells, as decisionRow writes them. Any other row
// is left as it is, so upgrading twice changes nothing.
export function upgradeRow(row) {
  const cells = row.replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim())
  if (cells.length !== 4) return row
  const [ date, decision, by, step ] = cells
  return `| ${date} | ${decision} |  |  | ${by} | ${step} |`
}

// Table rows (not the header or its rule) in a text, in order.
// A table's header is the row right before its separator (|---|, |:--|, |--:|).
const SEPARATOR = /^\|(\s*:?-+:?\s*\|)*\s*:?-+:?\s*\|?$/
export function tableRows(text) {
  const lines = String(text ?? '').split('\n').map((l) => l.replace(/\s+$/, ''))
  return lines.filter((l, i) => /^\|/.test(l) && !SEPARATOR.test(l) && !SEPARATOR.test(lines[i + 1] ?? ''))
}
// Decision rows, every one in today's format.
const decisionRows = (text) => tableRows(text).map(upgradeRow)

export const decisionsBody = (rows) => `# Decisions\n\n${HEADER}\n${rows.join('\n')}\n`

// Adds rows to the Decisions artifact; returns how many it holds.
export async function writeDecisions(github, n, rows, { body = '' } = {}) {
  const fresh = rows.map((r) => ({ row: decisionRow(r), mark: r.id ? idMark(r.id) : null }))
  // Rows a body table from before this artifact existed still holds.
  const legacy = decisionRows(getSection(body, 'decisions'))
  const named = async () => (await github.artifacts(n)).filter((a) => a.name === DECISIONS).map((a) => a.number).sort((a, b) => a - b)
  let numbers = await named()
  if (!numbers.length) {
    if (!fresh.length && !legacy.length) return 0
    const created = await github.createArtifact(n, DECISIONS, decisionsBody([ ...new Set([ ...legacy, ...fresh.map((f) => f.row) ]) ]), 'app')
    // Two writers may each have created one: the first is the one, and the
    // other's rows join it. A listing that doesn't show ours yet still has it.
    numbers = [ ...new Set([ ...await named(), created ]) ].filter((k) => k != null).sort((a, b) => a - b)
  }
  const number = numbers[0]
  // Another writer's duplicate artifact only gains rows while it's being created; read it once.
  const others = []
  for (const k of numbers.slice(1)) others.push(...(await github.history(n, k)).versions)
  for (let i = 0; ; i++) {
    const versions = (await github.history(n, number)).versions
    const seen = new Set()
    for (const v of [ ...versions, ...others ].filter((v) => byBot(v, github.botLogin))) decisionRows(v.body).forEach((r) => seen.add(r))
    for (const r of legacy) seen.add(r)
    const all = [ ...seen ]
    // A note already written, under any date or step, is there.
    for (const f of fresh) if (!all.includes(f.row) && !(f.mark && all.some((r) => r.includes(f.mark)))) all.push(f.row)
    // A latest version in the old format that holds every row needs no new version.
    const latest = new Set(decisionRows(versions.at(-1)?.body))
    if (all.every((r) => latest.has(r))) return all.length
    if (i === 3) throw new Refusal(`The ${DECISIONS} artifact on #${n} kept changing, so the new decisions aren't in it. Run the command again.`)
    await github.editArtifact(n, number, decisionsBody(all), 'app')
  }
}
