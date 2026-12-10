import type {Hex} from 'viem'

const BLOCKS_PER_PAGE = 5_000n
const EVENTS_PER_PAGE = 24

export interface SubnameHistoryCursor {
  from: bigint
  through: bigint
  beforeIndex: number
}

interface SubnameEvent {
  blockNumber: bigint | null
  logIndex: number | null
  label: Hex | undefined
  removed?: boolean
}

function rangeStart(firstBlock: bigint, through: bigint): bigint {
  const from = through - BLOCKS_PER_PAGE + 1n
  return from > firstBlock ? from : firstBlock
}

/** Resume within the last block when it contains more events than fit on one page. */
export async function readSubnameHistoryPage(
  firstBlock: bigint,
  head: bigint,
  cursor: SubnameHistoryCursor | null,
  readEvents: (from: bigint, through: bigint) => Promise<SubnameEvent[]>,
): Promise<{labels: Hex[]; older: SubnameHistoryCursor | null}> {
  const through = cursor?.through ?? head
  if (through < firstBlock) return {labels: [], older: null}
  const from = cursor?.from ?? rangeStart(firstBlock, through)
  const byPosition = new Map<string, {block: bigint; index: number; label: Hex}>()
  for (const {blockNumber, logIndex, label, removed} of await readEvents(from, through)) {
    if (removed || blockNumber === null || blockNumber < from || blockNumber > through ||
        logIndex === null || !Number.isSafeInteger(logIndex) || logIndex < 0 || !label || !/^0x[0-9a-f]{64}$/i.test(label)) {
      throw new Error('The node returned an event outside the requested subname history range.')
    }
    if (cursor && blockNumber === through && logIndex >= cursor.beforeIndex) continue
    const position = `${blockNumber}:${logIndex}`
    const normalized = label.toLowerCase() as Hex
    const prior = byPosition.get(position)
    if (prior && prior.label !== normalized) throw new Error('The node returned conflicting subname events.')
    byPosition.set(position, {block: blockNumber, index: logIndex, label: normalized})
  }

  const events = [...byPosition.values()].sort((a, b) =>
    a.block === b.block ? b.index - a.index : a.block > b.block ? -1 : 1)
  const page = events.slice(0, EVENTS_PER_PAGE)
  const boundary = page[page.length - 1]
  const older = events.length > page.length
    ? {from, through: boundary.block, beforeIndex: boundary.index}
    : from > firstBlock
      ? {from: rangeStart(firstBlock, from - 1n), through: from - 1n, beforeIndex: Infinity}
      : null
  return {labels: [...new Set(page.map(({label}) => label))], older}
}
