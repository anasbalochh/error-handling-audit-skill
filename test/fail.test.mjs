import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { audit, calls } from '../skills/error-handling-audit/scripts/fail.mjs'

const folders = []
after(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true })))
function project(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'error-test-'))
  folders.push(root)
  for (const [file, text] of Object.entries(files)) mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), writeFileSync(path.join(root, file), text)
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  return root
}
const names = (source, language = 'js') => calls(source, language, 'x').map(({ call, line }) => `${line} ${call}`)

test('finds outside calls', () => {
  assert.deepEqual(names('const a = await db.query("x (")\nawait Promise.all([await one(), two()])\nconst b = await fetch(url).then((r) => r.json())'), ['1 db.query', '2 one', '3 fetch'])
  assert.deepEqual(names('fs.writeFileSync(a, b)\nfetch(url).then(run)\n// await a()\nasync function fetch() {}\nawait sleep(1)\nawait ready'), ['1 fs.writeFileSync', '2 fetch'])
  assert.deepEqual(names('r = requests.get(url).json()\nwith open(a) as f:\n    pass\nx = await client.get(url)\ndb.commit()\n# open(a)\ndef open(a): pass\n', 'py'), ['1 requests.get', '2 open', '4 client.get', '5 db.commit'])
})

const SHOP = {
  'package.json': '{ "type": "module" }',
  'shop.js': `export async function buy(api) {
  try { await api.charge() } catch (error) { console.log('charge problem') }
  await api.count().catch((error) => console.log('count problem'))
  try { await api.mail() } catch {}
  await api.save()
  await new Promise((resolve) => api.wait().then(resolve, () => {}))
  if (api.never) await api.refund()
  return 'Paid'
}
`,
}
const SCRIPT = `import { buy } from './shop.js'
const ok = async () => {}
console.log(await buy({ charge: ok, count: ok, mail: ok, save: ok, wait: ok, refund: ok }))
`

test('shows what comes out when each call fails, and leaves the project alone', async () => {
  const root = project(SHOP), other = project({ 'try.mjs': SCRIPT })
  const { results, normal } = await audit(root, { script: path.join(other, 'try.mjs'), targets: [{ file: 'shop.js' }] })
  assert.equal(normal, 'Paid')
  assert.deepEqual(results.map(({ call, result }) => [call, result]), [['api.charge', 'different'], ['api.count', 'different'], ['api.mail', 'no-trace'], ['api.save', 'crashes'], ['api.refund', 'not-reached']])
  assert.equal(results[1].output, 'count problem\nPaid')
  assert.equal(readFileSync(path.join(root, 'shop.js'), 'utf8'), SHOP['shop.js'])
  assert.equal(existsSync(path.join(root, 'error-audit-script.mjs')), false)
})

test('a failure that leaves the run waiting', async () => {
  const root = project({ 'package.json': '{ "type": "module" }', 'a.js': "const keep = setInterval(() => {}, 1000)\nlet done\nconst ready = new Promise((resolve) => { done = resolve })\nconst start = async () => { await load(); done() }\nconst load = async () => {}\nstart().catch(() => {})\nready.then(() => { clearInterval(keep); console.log('ready') })\n" })
  const { results } = await audit(root, { command: `"${process.execPath}" a.js`, targets: [{ file: 'a.js' }], timeout: 3 })
  assert.deepEqual(results.map(({ result }) => result), ['hangs'])
})

test('Python', async () => {
  const root = project({ 'app.py': "def load(path):\n    try:\n        with open(path) as file:\n            return file.read().strip()\n    except Exception:\n        return 'nothing new'\n\n\ndef keep(path):\n    try:\n        open(path, 'a').close()\n    except OSError:\n        pass\n", 'news.txt': 'news' })
  const other = project({ 'try.py': "from app import load, keep\nprint(load('news.txt'))\nkeep('news.txt')\n" })
  const { results, error, output } = await audit(root, { script: path.join(other, 'try.py'), targets: [{ file: 'app.py' }] })
  assert.equal(error, undefined, output)
  assert.deepEqual(results.map(({ line, result, output }) => [line, result, output]), [[3, 'different', 'nothing new'], [11, 'no-trace', undefined]])
})

test('says why it cannot compare', async () => {
  const root = project({ 'package.json': '{ "type": "module" }', 'a.js': 'await run()\nasync function run() {}\n', 'bad.js': 'process.exit(1)', 'random.js': 'console.log(Math.random())' })
  const targets = [{ file: 'a.js' }]
  assert.match((await audit(root, { command: `"${process.execPath}" bad.js`, targets })).error, /fails before anything/)
  assert.match((await audit(root, { command: `"${process.execPath}" random.js`, targets })).error, /print different things/)
})

test('the command', () => {
  const root = project(SHOP), other = project({ 'try.mjs': SCRIPT })
  const tool = path.resolve(import.meta.dirname, '../skills/error-handling-audit/scripts/fail.mjs')
  const run = (...args) => spawnSync(process.execPath, [tool, ...args], { cwd: root, encoding: 'utf8' })
  const good = run('--script', path.join(other, 'try.mjs'), 'shop.js:4')
  assert.equal(good.status, 0, good.stderr)
  assert.match(good.stdout, /1 of 1 outside calls[\s\S]*NO TRACE[\s\S]*shop\.js:4 {2}api\.mail\(\)/)
  for (const args of [[], ['shop.js'], ['--script', 'nope.mjs', 'shop.js'], ['--run', 'a'], ['--run', 'a', 'nope.js'], ['--run', 'a', 'shop.js', '--timeout', '0']]) assert.equal(run(...args).status, 2, args.join(' '))
})
