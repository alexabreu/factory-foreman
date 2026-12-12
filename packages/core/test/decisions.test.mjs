import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

// The decision log is the factory's own record: one sequence, one row per id, statuses from its legend,
// and every supersede recorded on both rows.
const log = readFileSync(new URL('../../../docs/decisions.md', import.meta.url), 'utf8')
const lines = log.split(/\r?\n/).filter((line) => /^\|\s*D\d/.test(line))
const rows = lines.map((line) => {
  const cells = line.split('|').slice(1, -1).map((cell) => cell.trim())
  const [ id, decision, status, source ] = cells
  return { line, cells, id, n: Number(id.slice(1)), decision, status, source, text: `${decision} ${source}` }
})
const DATE = String.raw`\d{1,2} [A-Z][a-z]{2}`
const STATUS = new RegExp(String.raw`^(Decided, ${DATE}( \([^)]+\))?|Provisional, ${DATE}|Proposed, ${DATE}|Superseded by D\d+)(; partly superseded by D\d+( and D\d+)*)?$`)
// "Supersedes D30's order and D34" names D30 and D34; "Supersedes D10, after D23" names only D10:
// the list ends at a full stop, a semicolon, or a comma that doesn't lead to another id.
const supersedes = (r) => [ ...r.text.matchAll(/supersedes ([^.;]*)/gi) ]
  .flatMap(([ , clause ]) => [ ...clause.split(/,(?!\s*(?:and\s+)?D\d)/)[0].matchAll(/\bD(\d+)\b/g) ])
  .map(([ , n ]) => Number(n))
const supersededBy = (r) => [ ...r.status.matchAll(/[Ss]uperseded by D(\d+)( and D(\d+))*/g) ]
  .flatMap(([ match ]) => [ ...match.matchAll(/D(\d+)/g) ].map(([ , n ]) => Number(n)))

test('every row parses, and ids run from D1 with no gaps or repeats', () => {
  assert.ok(rows.length > 0, 'no decision rows found')
  for (const r of rows) assert.ok(r.cells.length === 4 && /^D\d+$/.test(r.id), `malformed row: ${r.line.slice(0, 40)}`)
  assert.deepEqual(rows.map((r) => r.n), rows.map((_, i) => i + 1))
})

test('every status is one the legend defines', () => {
  for (const r of rows) assert.match(r.status, STATUS, `D${r.n}: "${r.status}"`)
})

test('a superseded row names a later row that says it supersedes it', () => {
  for (const r of rows) {
    for (const by of supersededBy(r)) {
      const later = rows.find((x) => x.n === by)
      assert.ok(later && later.n > r.n, `D${r.n} is superseded by D${by}, which isn't a later row`)
      assert.ok(supersedes(later).includes(r.n), `D${by} doesn't say it supersedes D${r.n}`)
    }
  }
})

test('a row that supersedes another is marked on that row', () => {
  for (const r of rows) {
    for (const old of supersedes(r)) {
      const earlier = rows.find((x) => x.n === old)
      assert.ok(earlier && earlier.n < r.n, `D${r.n} supersedes D${old}, which isn't an earlier row`)
      assert.ok(supersededBy(earlier).includes(r.n), `D${r.n} supersedes D${old}, but D${old}'s status doesn't say so`)
    }
  }
})
