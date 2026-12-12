// "Changed since vN, because …": the block an amended Shape or Design opens
// with. It names what was added, changed and removed against the version it
// amends, why, and the slices it touches. It is the factory's, not the draft's:
// the CLI writes it on posting and drops it wherever a posted version is read
// back as a draft, so it is never carried into the next version.

import { CHANGED_SINCE, squash, structuralItems } from './structure.mjs'

const OPEN = `<!-- ${CHANGED_SINCE} -->`
const CLOSE = `<!-- /${CHANGED_SINCE} -->`

// Text from a draft or a reason can't close the block or open a comment early.
const plain = (s) => squash(s).replace(/<!--/g, '&lt;!--')

// What a person would name as one item: the structural items (criteria,
// contracts, visual behaviors, slices, wireframes), then the wording around
// them: the lead, each slice's title, and the text of any other section.
function items(draft) {
  const out = new Map([ ...structuralItems(draft) ].map(([ k, v ]) => [ k, v.value ]))
  if (draft.lead) out.set('the lead', squash(draft.lead))
  for (const s of draft.slices) out.set(`slice ${s.n} title`, squash(s.title))
  // Sections read item by item count only as their items.
  const itemised = new Set([ 'Acceptance criteria', 'Contracts', 'Visual behaviors', 'Slices', 'Wireframes' ])
  for (const name of draft.sections.filter((s) => !itemised.has(s))) out.set(`section ${name}`, squash(draft.section(name)))
  return out
}

// Added, changed and removed items between two parsed drafts, in draft order.
export function changedItems(before, after) {
  const old = items(before)
  const now = items(after)
  // A slice added or removed is one item, not also its title.
  const own = (k) => !/^slice \d+ title$/.test(k)
  return {
    added: [ ...now.keys() ].filter((k) => !old.has(k) && own(k)),
    changed: [ ...now.keys() ].filter((k) => old.has(k) && old.get(k) !== now.get(k)),
    removed: [ ...old.keys() ].filter((k) => !now.has(k) && own(k)),
  }
}

// The block, Markdown with markers so it can be found and dropped again.
export function changesBlock({ step, previous, reason, changes, slices = [], minor = false }) {
  const list = (label, keys) => (keys.length ? [ `> - ${label}: ${keys.map(plain).join(', ')}` ] : [])
  const touches = minor
    ? 'Wording only: it keeps the approval, and no slice is affected.'
    : `Slices it touches: ${slices.length ? slices.join(', ') : 'none'}. Merged slices stay as they are. Once this version is approved, every open slice is stale until ${step === 'shape' ? 'the Design is amended against it and approved' : 'it is rebuilt against it'}.`
  return [
    OPEN,
    `> **Changed since ${previous}, because** ${plain(reason)}`,
    '>',
    ...list('Added', changes.added),
    ...list('Changed', changes.changed),
    ...list('Removed', changes.removed),
    ...(changes.added.length + changes.changed.length + changes.removed.length ? [] : [ '> - No item changed: whitespace or formatting only' ]),
    '>',
    `> ${touches}`,
    CLOSE,
    '',
    '',
  ].join('\n')
}
