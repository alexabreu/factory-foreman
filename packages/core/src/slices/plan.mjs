// What a slice owns, read from the approved Design (and Shape): its acceptance
// criteria, its files and the contracts it builds.
import { Refusal } from '../errors.mjs'
import { changedKeys, structuralItems } from '../steps/structure.mjs'

export const sliceBranch = (issue, n) => `factory-foreman/${issue}-slice-${n}`
export const issueBranch = (issue) => `factory-foreman/${issue}`
export const iterationTag = (issue, n, k) => `factory-foreman/${issue}/slice-${n}/iter-${k}`

export function sliceOf(design, n) {
  const slice = design.slices.find((s) => s.n === n)
  if (!slice) throw new Refusal(`Slice ${n} isn't in the approved Design; it has slices ${design.slices.map((s) => s.n).join(', ')}.`)
  return slice
}

// A contract belongs to the slice it names, or else to every slice owning one
// of its files.
export function contractsFor(design, n) {
  const slice = sliceOf(design, n)
  return design.contracts.filter((c) => !c.error).map((c) => c.value).filter((c) => (c.slice !== undefined ? c.slice === n : (c.files ?? []).some((f) => slice.files.includes(f))))
}

// The plan for one slice: what it owns and what its tests must cover.
export function slicePlan({ shape, design }, n) {
  const slice = sliceOf(design, n)
  const criteria = shape.criteria.filter((c) => slice.acs.includes(c.id))
  const contracts = contractsFor(design, n)
  return {
    n,
    title: slice.title,
    acs: slice.acs,
    visual: criteria.filter((c) => c.visual).map((c) => c.id),
    criteria,
    files: slice.files,
    contracts,
    testIds: [ ...new Set(contracts.flatMap((c) => c.testIds)) ],
  }
}

// Which ACs a test file covers: AC-n in the file's name, or in the title of a
// test, it or describe block. A mention in a comment doesn't count.
const TITLE = /(?<![.\w$])(?:test|it|describe)(?:\.\w+)*\(\s*(['"`])((?:(?!\1).)*)\1/g
export function acsIn(text, name = '') {
  const found = new Set([ ...name.matchAll(/\bAC-\d+\b/g) ].map((m) => m[0]))
  for (const m of String(text).matchAll(TITLE)) for (const ac of m[2].matchAll(/\bAC-\d+\b/g)) found.add(ac[0])
  return found
}

// Which of the approved Design's slices an amendment touches: for a Shape, the
// slices owning a changed criterion; for a Design, the slices that changed, or
// that own (before or after) a contract, visual behavior or wireframe that did.
function owns(draft, n, { kind, item }) {
  const slice = draft.slices.find((s) => s.n === n)
  if (!slice || !item) return false
  if (kind === 'contract') return item.slice !== undefined ? item.slice === n : (item.files ?? []).some((f) => slice.files.includes(f))
  if (kind === 'visual' || kind === 'wireframe') return slice.acs.includes(item.id)
  return false
}
export function affectedSlices({ step, before, after, design }) {
  const changed = changedKeys(before, after)
  if (step === 'shape') return design ? design.slices.filter((s) => s.acs.some((a) => changed.has(a))).map((s) => s.n) : []
  const items = [ structuralItems(before), structuralItems(after) ]
  const numbers = [ ...new Set([ ...before.slices, ...after.slices ].map((s) => s.n)) ].sort((a, b) => a - b)
  return numbers.filter((n) => changed.has(`slice ${n}`) || [ ...changed ].some((k) => [ before, after ].some((d, i) => items[i].has(k) && owns(d, n, items[i].get(k)))))
}
