import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
import {test} from 'node:test'
import {createContext, SourceTextModule, SyntheticModule} from 'node:vm'
import {readSubnameHistoryPage} from '../src/core/subnameHistory.ts'

const label = (id) => `0x${id.toString(16).padStart(64, '0')}`
const event = (blockNumber, logIndex, id) => ({blockNumber, logIndex, label: label(id)})

test('continues across contiguous bounded ranges through the deployment block', async () => {
  const ranges = []
  const firstBlock = 611n
  const head = 25_003n
  const events = [event(firstBlock, 0, 1), event(head, 0, 2)]
  const read = async (from, through) => {
    ranges.push([from, through])
    assert.ok(through - from + 1n <= 5_000n)
    return events.filter(({blockNumber}) => blockNumber >= from && blockNumber <= through)
  }
  let result = await readSubnameHistoryPage(firstBlock, head, null, read)
  assert.deepEqual(result.labels, [label(2)])
  while (result.older && ranges.length < 5) {
    result = await readSubnameHistoryPage(firstBlock, head, result.older, read)
    if (result.older) assert.deepEqual(result.labels, [])
  }
  assert.deepEqual(result, {labels: [label(1)], older: null})
  assert.deepEqual(ranges, [[20_004n, 25_003n], [15_004n, 20_003n], [10_004n, 15_003n], [5_004n, 10_003n], [611n, 5_003n]])
})

test('resumes at the exact log position when one block spans several pages', async () => {
  const block = 501n
  const events = Array.from({length: 29}, (_, index) => event(block, index, index + 1))
  const read = async () => [...events].reverse()
  const newest = await readSubnameHistoryPage(block, block, null, read)
  assert.deepEqual(newest.labels, events.slice(5).reverse().map(({label}) => label))
  assert.deepEqual(newest.older, {from: block, through: block, beforeIndex: 5})
  const oldest = await readSubnameHistoryPage(block, block, newest.older, read)
  assert.deepEqual(oldest, {labels: events.slice(0, 5).reverse().map(({label}) => label), older: null})
})

test('coalesces duplicate events and repeated label changes on a page', async () => {
  const repeated = event(2n, 0, 15)
  const events = [event(1n, 1, 15), repeated, event(1n, 0, 13), repeated]
  const page = await readSubnameHistoryPage(1n, 2n, null, async () => events)
  assert.deepEqual(page, {labels: [label(15), label(13)], older: null})
})

test('an empty recent page retains the path to older history', async () => {
  const page = await readSubnameHistoryPage(1n, 5_001n, null, async () => [])
  assert.deepEqual(page, {labels: [], older: {from: 1n, through: 1n, beforeIndex: Infinity}})
  assert.deepEqual(await readSubnameHistoryPage(1n, 5_001n, page.older, async () => []), {labels: [], older: null})
})

test('a node read failure leaves the same cursor available for retry', async () => {
  const page = await readSubnameHistoryPage(1n, 5_001n, null, async () => [])
  await assert.rejects(readSubnameHistoryPage(1n, 5_001n, page.older, async () => {
    throw new Error('History unavailable')
  }), /History unavailable/)
  const recovered = await readSubnameHistoryPage(1n, 5_001n, page.older, async (from, through) => {
    assert.deepEqual([from, through], [1n, 1n])
    return [event(1n, 0, 1)]
  })
  assert.deepEqual(recovered, {labels: [label(1)], older: null})
})

test('returns an empty history when the deployment is newer than the head', async () => {
  const page = await readSubnameHistoryPage(2n, 1n, null, async () => assert.fail('Unexpected event request'))
  assert.deepEqual(page, {labels: [], older: null})
})

async function historyClient() {
  const endpoint = {rpc: 'https://node.invalid/rpc', chainId: 1}
  const head = {number: 5_001n, hash: label(5_001)}
  const requests = []
  const zeroAddress = '0x' + '0'.repeat(40)
  const owner = '0x' + '1'.repeat(40)
  const resolver = '0x' + '2'.repeat(40)
  let revision = 0
  const client = {
    async getBlock(query) {
      requests.push(['block', query])
      return {...head}
    },
    async getContractEvents(query) {
      requests.push(['logs', query])
      return [event(query.toBlock, 0, 1), event(query.toBlock, 1, 2)].map(({label, ...position}) => ({
        ...position, args: {label}, removed: false,
      }))
    },
    async readContract(query) {
      requests.push(['call', query])
      switch (query.functionName) {
        case 'owner': return query.args[0].endsWith(label(2)) ? zeroAddress : owner
        case 'resolver': return resolver
        case 'addr': return zeroAddress
        case 'name': return 'pay.alice.znn'
        default: assert.fail('Unexpected contract call')
      }
    },
  }
  const modules = {
    vue: {reactive: (value) => value},
    'viem/ens': {getEnsAddress: null, getEnsName: null, getEnsText: null},
    viem: {concat: (values) => values.join('/'), keccak256: (value) => value, zeroAddress, createPublicClient: null, http: null},
    '../abi': {
      eNSRegistryAbi: [], exponentialPremiumPriceOracleAbi: [], publicResolverAbi: [],
      reverseRegistrarAbi: [], zNSControllerAbi: [], zNSPriceFeedAbi: [], zNSRegistrarAbi: [],
    },
    '@zvm/web/evm': {publicClient: () => client, zvmChain: null},
    '@zvm/web/config': {config: {}},
    './endpoint': {endpoint, endpointRevision: () => revision},
    './chain': {chain: {}},
    './deployment': {deploymentFor: () => ({chainId: 1, startBlock: 1, contracts: {ENSRegistry: 'registry'}})},
    './names': {
      nodeOf: (name) => name === 'pay.alice.znn' ? `alice.znn/${label(1)}` : name,
      parse: (full) => ({full, problem: null}),
      tokenId: null,
    },
    './subnameHistory': {readSubnameHistoryPage},
  }
  const context = createContext()
  const source = readFileSync(new URL('../src/core/zns.ts', import.meta.url), 'utf8')
  const module = new SourceTextModule(stripTypeScriptTypes(source), {context})
  await module.link(name => {
    const values = modules[name]
    assert.ok(values, 'Unexpected module ' + name)
    return new SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value)
    }, {context})
  })
  await module.evaluate()
  return {subnamesOf: module.namespace.subnamesOf, head, client, requests, changeSelection: () => revision++}
}

test('the shipped adapter reads live owners and optional records at the same snapshot', async () => {
  const {subnamesOf, requests, head} = await historyClient()
  const page = await subnamesOf('alice.znn')
  assert.equal(page.blockNumber, head.number)
  assert.equal(page.next.head.hash, head.hash)
  assert.equal(page.rows.length, 1)
  assert.equal(page.rows[0].full, 'pay.alice.znn')
  assert.equal(page.rows[0].addr, null)
  const [logs] = requests.filter(([kind]) => kind === 'logs').map(([, query]) => query)
  assert.deepEqual([logs.address, logs.eventName, logs.args.node, logs.fromBlock, logs.toBlock], ['registry', 'NewOwner', 'alice.znn', 2n, head.number])
  const calls = requests.filter(([kind]) => kind === 'call').map(([, query]) => query)
  assert.equal(calls.length, 5)
  assert.ok(calls.every(query => query.blockNumber === head.number))
})

test('the shipped adapter requires the same name, selection and head when continuing', async () => {
  const {subnamesOf, requests, head, changeSelection} = await historyClient()
  const page = await subnamesOf('alice.znn')
  const count = requests.length
  await assert.rejects(subnamesOf('other.znn', page.next), /another name or node/)
  assert.equal(requests.length, count)
  head.hash = label(6_000)
  await assert.rejects(subnamesOf('alice.znn', page.next), /history changed/)
  assert.equal(requests.length, count + 1)
  changeSelection()
  await assert.rejects(subnamesOf('alice.znn', page.next), /another name or node/)
  assert.equal(requests.length, count + 1)
})

test('an endpoint selection during a read prevents publication of the in-flight page', async () => {
  const {subnamesOf, client, changeSelection} = await historyClient()
  const original = client.getContractEvents
  client.getContractEvents = query => {
    changeSelection()
    return original(query)
  }
  await assert.rejects(subnamesOf('alice.znn'), /selected node changed/)
})
