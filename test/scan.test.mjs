import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scanText } from '../skills/error-handling-audit/scripts/scan.mjs'

const js = (body) => scanText('a.ts', body).map(({ rule }) => rule)
const py = (body) => scanText('a.py', body).map(({ rule }) => rule)

const BAD = [
  ['swallowed', 'try { await save(a) } catch {}'],
  ['swallowed', 'try { await save(a) } catch (error) { }'],
  ['swallowed', 'await save(a).catch(() => {})'],
  ['swallowed', 'save(a).catch(() => undefined)'],
  ['swallowed-with-reason', 'try { await save(a) } catch { /* the next run saves it */ }'],
  ['reports-success', 'try { await pay(a) } catch (error) { console.error(error); return { ok: true } }'],
  ['reports-success', 'try { await pay(a) } catch (error) { res.status(200).json({}) }'],
  ['reports-success', 'pay(a).catch(() => ({ success: true }))'],
  ['log-only', 'try { await pay(a) } catch (error) { console.error("failed", error) }'],
  ['log-only', 'try { await pay(a) } catch (error) { this.logger.warn(error); }'],
  ['log-only', 'pay(a).catch(console.error)\npay(a).catch((error) => console.error(error))'],
  ['hidden-as-empty', 'async function f() { try { return await load(a) } catch (error) { console.error(error)\n return [] } }'],
  ['hidden-as-empty', 'const a = await load().catch(() => null)'],
  ['finally-return', 'function f() { try { return run() } finally { return 1 } }'],
  ['async-foreach', 'list.forEach(async (item) => { await save(item) })'],
  ['async-in-promise', 'return new Promise(async (resolve) => { resolve(await load()) })'],
  ['ignored-crash', "process.on('uncaughtException', (error) => { console.error(error) })"],
  ['unchecked-response', 'const response = await fetch(url)\nconst data = await response.json()'],
  ['unchecked-response', 'const data = await (await fetch(url)).json()'],
  ['unchecked-response', "await fetch(url, { method: 'POST' })"],
  ['lost-cause', "try { await load() } catch (error) { throw new Error('Could not load') }"],
]
for (const [rule, body] of BAD) test(`${rule}: ${body}`, () => assert.deepEqual(js(body), [rule]))

const GOOD = [
  'try { await save(a) } catch (error) { throw new Error("Could not save", { cause: error }) }',
  'try { await save(a) } catch (error) { console.error(error); throw error }',
  'try { await save(a) } catch (error) { console.error(error); next(error) }',
  'try { await save(a) } catch (error) { failed.push(a) }',
  'try { await save(a) } catch (error) { return { ok: false, error } }',
  'try { return JSON.parse(text) } catch { return null }',
  'try { return new URL(text) } catch { return undefined }',
  'try { await fs.unlink(file) } catch {}',
  'await Promise.all(list.map(async (item) => save(item)))',
  'const response = await fetch(url)\nif (!response.ok) throw new Error(response.status)',
  'const { ok } = await fetch(url)',
  'const response = await fetch(url)\nreturn check(response)',
  'const response = await fetch(url)\nreturn response',
  'let response\ntry { response = await fetch(url) } catch (error) { throw error }\nif (!response.ok) throw new Error()',
  'const a = z.string().optional().catch(() => undefined)',
  'const a = z\n  .string()\n  .catch(() => undefined)',
  'utils.list.invalidate({ id }).catch(() => undefined)',
  "process.on('uncaughtException', (error) => { console.error(error); process.exit(1) })",
  'const text = "try { a() } catch {}" // try { a() } catch {}',
  'try { await run() } finally { list.map(() => { return 1 }) }',
  '// audit-ignore: log-only the page works without it\npay(a).catch((error) => console.error(error))',
]
for (const body of GOOD) test(`fine: ${body}`, () => assert.deepEqual(js(body), []))

const PY_BAD = [
  ['swallowed', 'try:\n    save(a)\nexcept Exception:\n    pass\n'],
  ['swallowed', 'try:\n    save(a)\nexcept: pass\n'],
  ['swallowed-with-reason', 'try:\n    save(a)\nexcept Exception:\n    pass  # the next run saves it\n'],
  ['log-only', 'try:\n    save(a)\nexcept Exception as error:\n    logger.error("failed: %s", error)\n'],
  ['hidden-as-empty', 'def f():\n    try:\n        return load(a)\n    except Exception as error:\n        print(error)\n        return []\n'],
  ['reports-success', 'def f():\n    try:\n        pay(a)\n    except Exception:\n        return True\n'],
  ['reports-success', 'def f():\n    try:\n        pay(a)\n    except PayError:\n        return {"status": "ok"}\n'],
  ['finally-return', 'def f():\n    try:\n        run()\n    finally:\n        return 1\n'],
  ['unchecked-response', 'def f():\n    response = requests.get(url)\n    return response.json()\n'],
  ['unchecked-response', 'def f():\n    return requests.get(url).json()\n'],
  ['unchecked-command', 'def f():\n    subprocess.run(["a"])\n'],
]
for (const [rule, body] of PY_BAD) test(`Python ${rule}: ${JSON.stringify(body)}`, () => assert.deepEqual(py(body), [rule]))

const PY_GOOD = [
  'try:\n    value = data[key]\nexcept KeyError:\n    pass\n',
  'try:\n    save(a)\nexcept Exception:\n    logger.exception("failed")\n    raise\n',
  'def f():\n    try:\n        return int(a)\n    except ValueError:\n        return None\n',
  'def f():\n    response = requests.get(url)\n    response.raise_for_status()\n    return response.json()\n',
  'subprocess.run(["a"], check=True)\n',
  'def f():\n    r = requests.get(url)\n    while r.ok and r.json():\n        r = requests.get(url)\n    return r.json()\n',
  'def f():\n    result = subprocess.run(["a"])\n    return result.returncode\n',
  'try:\n    save(a)\nexcept Exception as error:\n    failed.append(error)\n',
]
for (const body of PY_GOOD) test(`Python fine: ${JSON.stringify(body)}`, () => assert.deepEqual(py(body), []))
