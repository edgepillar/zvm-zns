// Exercise the built name page with a read-only, loopback JSON-RPC fixture.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {existsSync, readFileSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {extname, resolve} from 'node:path'
import puppeteer from 'puppeteer-core'
import {decodeFunctionData, encodeEventTopics, encodeFunctionResult, labelhash, namehash, toHex, zeroAddress} from 'viem'
import {eNSRegistryAbi, publicResolverAbi, zNSControllerAbi, zNSRegistrarAbi} from '../src/abi.ts'

const deployment = JSON.parse(readFileSync(new URL('./subname-browser-deployment.json', import.meta.url), 'utf8'))
const {contracts} = deployment
const dist = process.argv[2]
assert.ok(dist && existsSync(resolve(dist, 'index.html')), 'Pass the Vite output built with the fixture deployment.')
const chrome = process.env.CHROME_BIN ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync)
assert.ok(chrome, 'Set CHROME_BIN to an installed Chrome or Chromium executable.')

const timestamp = 1_800_000_000
const head = 10_001n
let headHash = toHex(20_001n, {size: 32})
const alice = namehash('alice.znn')
const bravo = namehash('bravo.znn')
const pay = namehash('pay.alice.znn')
const stale = namehash('stale.bravo.znn')
const holder = '0x0000000000000000000000000000000000002001'
const linked = '0x0000000000000000000000000000000000002002'
const history = []
const resolverReads = []
const fixtureErrors = []
let olderUnavailable = false
let heldBravo = null

const bindings = new Map([
  [contracts.ENSRegistry, eNSRegistryAbi],
  [contracts.PublicResolver, publicResolverAbi],
  [contracts.ZNSController, zNSControllerAbi],
  [contracts.ZNSRegistrar, zNSRegistrarAbi],
])

function contractRead([call, block]) {
  const abi = bindings.get(call.to)
  assert.ok(abi, 'Unknown fixture contract')
  const {functionName, args} = decodeFunctionData({abi, data: call.data})
  const [node] = args ?? []
  const knownChild = node === pay || node === stale
  if (knownChild) {
    assert.equal(BigInt(block), head, 'Child calls use the selected snapshot block')
    resolverReads.push(functionName)
  }
  const result = {
    valid: true,
    available: false,
    nameExpires: BigInt(timestamp + 31_536_000),
    ownerOf: holder,
    owner: holder,
    resolver: knownChild ? contracts.PublicResolver : zeroAddress,
    rentPrice: {base: 10n ** 18n, premium: 0n},
    tokenURI: '',
    name: node === pay ? 'pay.alice.znn' : 'stale.bravo.znn',
    addr: linked,
  }[functionName]
  assert.notEqual(result, undefined, 'Unexpected fixture contract read: ' + functionName)
  return encodeFunctionResult({abi, functionName, args, result})
}

function newOwnerLog(parent, child, block) {
  return {
    address: contracts.ENSRegistry,
    blockNumber: toHex(block),
    blockHash: toHex(block + 100_000n, {size: 32}),
    transactionHash: toHex(block + 200_000n, {size: 32}),
    logIndex: '0x0',
    transactionIndex: '0x0',
    removed: false,
    topics: encodeEventTopics({abi: eNSRegistryAbi, eventName: 'NewOwner', args: {node: parent, label: labelhash(child)}}),
    data: '0x' + holder.slice(2).padStart(64, '0'),
  }
}

async function reply({id, method, params}) {
  const response = {id, jsonrpc: '2.0'}
  let result
  switch (method) {
    case 'eth_chainId': result = toHex(deployment.chainId); break
    case 'eth_blockNumber': result = toHex(head); break
    case 'eth_getBlockByNumber':
      assert.ok(params[0] === 'latest' || BigInt(params[0]) === head, 'Unexpected block lookup')
      result = {number: toHex(head), hash: headHash, timestamp: toHex(timestamp), baseFeePerGas: '0x10', transactions: []}
      break
    case 'eth_call':
      if (params[0].to === contracts.UniversalResolver) {
        return {...response, error: {code: 3, message: 'Fixture has no primary name'}}
      }
      result = contractRead(params)
      break
    case 'eth_getLogs': {
      const [filter] = params
      if (filter.address !== contracts.ENSRegistry) {
        assert.deepEqual(filter.address, [contracts.ZNSRegistrar, contracts.ZNSController])
        result = []
        break
      }
      const [topic, parent] = filter.topics
      assert.equal(topic, encodeEventTopics({abi: eNSRegistryAbi, eventName: 'NewOwner'})[0])
      assert.ok(parent === alice || parent === bravo, 'Logs are scoped to the selected parent')
      const from = BigInt(filter.fromBlock), to = BigInt(filter.toBlock)
      assert.ok(from >= 1n && from <= to && to <= head && to - from < 5_000n, 'History range exceeds the fixture limit')
      history.push([parent, from, to])
      if (parent === bravo && heldBravo) {
        const pending = heldBravo
        heldBravo = null
        await pending
        result = [newOwnerLog(bravo, 'stale', head)]
      } else if (parent === alice && from <= 4_000n && to >= 4_000n) {
        if (olderUnavailable) return {...response, error: {code: -32602, message: 'Historical reads are temporarily unavailable'}}
        result = [newOwnerLog(alice, 'pay', 4_000n)]
      } else result = []
      break
    }
    default: assert.fail('Unsupported RPC method: ' + method)
  }
  return {...response, result}
}

const types = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2'}
let requests = 0
const server = createServer(async (req, res) => {
  try {
    assert.ok(++requests <= 400, 'Fixture request cap exceeded')
    const {pathname} = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'POST' && pathname === '/fixture') {
      let body = ''
      for await (const chunk of req) {
        body += chunk.toString()
        assert.ok(body.length <= 65_536, 'Fixture RPC body cap exceeded')
      }
      const rpc = JSON.parse(body)
      const result = Array.isArray(rpc) ? await Promise.all(rpc.map(reply)) : await reply(rpc)
      res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(result))
    } else if (req.method === 'GET' && (pathname === '/' || pathname === '/favicon.svg' || /^\/assets\/[A-Za-z0-9_.-]+$/.test(pathname))) {
      const file = pathname === '/' ? 'index.html' : pathname.slice(1)
      res.writeHead(200, {'content-type': types[extname(file)] ?? 'application/octet-stream'}).end(await readFile(resolve(dist, file)))
    } else res.writeHead(404).end()
  } catch (error) {
    fixtureErrors.push(error.message)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})
server.maxConnections = 32
server.requestTimeout = 10_000
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`

let browser, releaseBravo = () => {}
try {
  browser = await puppeteer.launch({executablePath: chrome, headless: true, args: [
    '--no-sandbox', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run',
  ]})
  console.log('Browser: ' + await browser.version())
  const page = await browser.newPage()
  page.setDefaultTimeout(12_000)
  const browserErrors = []
  page.on('pageerror', error => browserErrors.push(error.message))
  await page.setRequestInterception(true)
  page.on('request', request => {
    const destination = new URL(request.url())
    if (destination.origin === origin || destination.protocol === 'data:') void request.continue()
    else {
      browserErrors.push('Unexpected request outside the fixture')
      void request.abort()
    }
  })
  const status = (text) => page.waitForFunction(expected => {
    const panel = [...document.querySelectorAll('section')].find(section => section.querySelector('h2')?.textContent === 'Subnames')
    return panel?.querySelector('[role="status"]')?.textContent.trim() === expected
  }, {}, text)
  const title = (text) => page.waitForFunction(expected => document.querySelector('[data-testid="title"]')?.textContent.trim() === expected, {}, text)
  const button = (text) => page.locator(`button::-p-text(${text})`)
  const older = () => button('Search older blocks').click()
  const partial = 'No subnames found so far.'
  const failed = 'Subname history could not be read.'
  const report = (name) => console.log('PASS ' + name)
  await page.goto(`${origin}/?rpc=${encodeURIComponent(origin + '/fixture')}#/name/alice.znn`)
  await status(partial)
  assert.deepEqual(history, [[alice, 5_002n, head]])
  report('Empty recent range leaves older history available')

  olderUnavailable = true
  await older()
  await status(failed)
  olderUnavailable = false
  await button('Retry read').click()
  await page.waitForSelector('a[href="#/name/pay.alice.znn"]', {visible: true})
  assert.deepEqual(history.slice(1), [[alice, 2n, 5_001n], [alice, 2n, 5_001n]])
  assert.deepEqual([...resolverReads].sort(), ['addr', 'name', 'owner', 'resolver'])
  report('Retry uses the same failed range and renders the recovered child')

  headHash = toHex(20_002n, {size: 32})
  await older()
  await status(failed)
  assert.equal(history.length, 3)
  await button('Refresh subnames').click()
  await status(partial)
  assert.equal(await page.$('a[href="#/name/pay.alice.znn"]'), null)
  report('Changed block stops continuation and refresh restarts the snapshot')

  await page.evaluate(() => {location.hash = '#/name/bravo.znn'})
  await title('bravo.znn')
  await status(partial)
  await older()
  await page.waitForNetworkIdle({idleTime: 250})
  await status(partial)
  await older()
  await status('None yet.')
  assert.deepEqual(history.filter(([parent]) => parent === bravo), [[bravo, 5_002n, head], [bravo, 2n, 5_001n], [bravo, 1n, 1n]])
  report('An empty list is definitive only after reaching deployment')

  heldBravo = new Promise(resolve => {releaseBravo = resolve})
  await Promise.all([
    page.waitForRequest(request => request.postData()?.includes('"eth_getLogs"') && request.postData()?.includes(bravo)),
    button('Refresh subnames').click(),
  ])
  await page.evaluate(() => {location.hash = '#/name/alice.znn'})
  await title('alice.znn')
  await status(partial)
  releaseBravo()
  await page.waitForNetworkIdle({idleTime: 250})
  await status(partial)
  assert.equal(await page.$('a[href="#/name/stale.bravo.znn"]'), null)
  report('Navigation discards the previous name response that arrives late')
  assert.deepEqual(fixtureErrors, [])
  assert.deepEqual(browserErrors, [])
} finally {
  releaseBravo()
  if (fixtureErrors.length) console.error('Fixture errors:', fixtureErrors)
  try {
    await browser?.close()
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
