#!/usr/bin/env node
// Shows which failures leave no trace: makes one outside call fail at a time, in a copy of the project, and compares what comes out.
import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { closing, languageOf, lineCounter, mask } from './code.mjs'

const HELP = `Usage: node fail.mjs --script <file> <file[:from-to] ...> [options]
       node fail.mjs --run "<command>" <file[:from-to] ...> [options]

Run it in the project folder. It copies the project to a temporary folder. There it makes one outside call fail
at a time (await …, fetch, file system, requests, …), runs the script again, and compares the output.
Your files are never touched. JavaScript, TypeScript and Python.

  --script <file>    A script of yours that uses the code and prints what the user would see. It is put into the
                     top folder of the copy, so it imports from "./src/…". .mjs, .js, .ts or .py
  --run <command>    Or a command that does the same
  --timeout <s>      Longest time for one run (default 20)
  --seconds <n>      Stop after this time and report what was found so far (default 100)
  --json             Print JSON`

const LINKED = ['node_modules', '.venv', 'venv', '.yarn', '.pnpm-store']
const MESSAGE = 'This call was made to fail'

const FILES = 'readFile|writeFile|appendFile|copyFile|rename|unlink|mkdir|readdir|rm|stat|open'
const NOT_OUTSIDE = /^(?:Promise\.(?:all|allSettled|race|any|resolve)|import|setTimeout|sleep|delay|asyncio\.(?:sleep|gather|wait|wait_for))$/

/** Calls that can fail for reasons outside the code: { start, end, line, call, text } */
export function calls(source, language, mark) {
  const code = mask(source, language), lineOf = lineCounter(source), found = []
  const add = (start, end, call, waits) => {
    if (NOT_OUTSIDE.test(call) || /^new[A-Z]/.test(call) || found.some((other) => start < other.end && end > other.start)) return
    const text = language === 'js'
      ? `${waits ? 'await (async ' : '('}() => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(mark)}, ''); throw Object.assign(new Error('${MESSAGE}'), { code: 'ECONNRESET' }) })()`
      : `(open(${JSON.stringify(mark)}, 'w').close(), (_ for _ in ()).throw(${errorOf(call)}))[1]`
    found.push({ start, end, line: lineOf(start), call, text })
  }
  // The whole of a.b(c).d(e), from the name on
  const chain = (at) => {
    let end = at
    const name = /^(?:new\s+)?[\w$]+(?:\s*\??\.\s*[\w$#]+)*/.exec(code.slice(at))
    if (!name) return
    end += name[0].length
    let called = false
    for (let part; (part = /^(?:<[\w\s,.[\]|]*>)?\s*(?:\?\.)?\(|^\s*\??\.\s*[\w$]+|^\[/.exec(code.slice(end))); ) {
      // What comes after a promise is how the code handles the failure, so it stays
      if (language === 'js' && called && /^\s*\??\.\s*(?:then|catch|finally)$/.test(part[0])) break
      const bracket = /[([]$/.test(part[0])
      if (bracket) called = true
      end = bracket ? closing(code, end + part[0].length - 1) : end + part[0].length
    }
    return called ? { end, call: name[0].replace(/\s+/g, '') } : undefined
  }
  for (const match of code.matchAll(/(?<![.\w$])await\s+/g)) {
    const from = match.index + match[0].length, whole = chain(from)
    if (whole) add(match.index, whole.end, whole.call, true)
  }
  const direct = language === 'js'
    ? new RegExp(`(?<![.\\w$])(?:fs\\.(?:${FILES})Sync|(?:${FILES})Sync|(?:execSync|execFileSync|fetch))\\s*\\(`, 'g')
    : /(?<![.\w])(?:(?:requests|httpx)\.(?:get|post|put|patch|delete|request)|urlopen|urllib\.request\.urlopen|open|subprocess\.(?:run|call|check_call|check_output|Popen)|\w+(?:\.\w+)*\.(?:execute|executemany|commit|sendmail|send_message|send_mail|charge|publish))\s*\(/g
  for (const match of code.matchAll(direct)) {
    const lineStart = code.lastIndexOf('\n', match.index) + 1
    if (/\b(?:function|def|import|async)\s*$/.test(code.slice(lineStart, match.index))) continue
    // with open(…) needs a real object, and still fails when the call does
    const whole = chain(match.index)
    if (!whole) continue
    // A promise that isn't awaited rejects, it doesn't throw
    if (/^fetch$/.test(whole.call)) {
      const first = closing(code, match.index + match[0].length - 1)
      if (!found.some((other) => match.index < other.end && first > other.start)) found.push({ start: match.index, end: first, line: lineOf(match.index), call: 'fetch', text: `(async () => { process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(mark)}, ''); throw Object.assign(new TypeError('fetch failed'), { cause: new Error('${MESSAGE}') }) })()` })
    } else add(match.index, whole.end, whole.call)
  }
  return found.sort((a, b) => a.start - b.start)
}

function errorOf(call) {
  const library = /^(requests|httpx|sqlite3|smtplib)\b/.exec(call)?.[1]
  const name = { requests: 'ConnectionError', httpx: 'ConnectError' }[library]
  return name ? `__import__('${library}').${name}('${MESSAGE}')` : `OSError('${MESSAGE}')`
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] })
}

export function copyProject(root, target) {
  const links = []
  let files
  try { files = git(root, 'ls-files', '-z', '-co', '--exclude-standard').split('\0').filter(Boolean) } catch { throw new Error('This folder is not in a git repository') }
  for (const file of files) {
    const from = path.join(root, file)
    if (!existsSync(from) || lstatSync(from).isDirectory()) continue
    mkdirSync(path.dirname(path.join(target, file)), { recursive: true })
    cpSync(from, path.join(target, file), { dereference: true })
  }
  const folders = new Set(['', ...files.map((file) => path.posix.dirname(file)).filter((folder) => folder !== '.')])
  for (const folder of folders) for (const name of LINKED) {
    const from = path.join(root, folder, name), to = path.join(target, folder, name)
    if (existsSync(from) && statSync(from).isDirectory() && !existsSync(to)) symlinkSync(from, to, 'junction'), links.push(to)
  }
  return () => {
    // The links go first, so that nothing behind them can be deleted
    for (const link of links) try { unlinkSync(link) } catch { rmSync(link) }
    if (links.some((link) => existsSync(link))) throw new Error(`Could not remove the links in ${target}. Delete that folder by hand, links first.`)
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

function run(command, cwd, timeout) {
  return new Promise((resolve) => {
    const windows = process.platform === 'win32'
    const { NODE_TEST_CONTEXT, ...env } = process.env
    const child = spawn(command, { cwd, shell: true, detached: !windows, env: { ...env, CI: '1', PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let output = '', timedOut = false
    const keep = (data) => { output = (output + data).slice(-20000) }
    child.stdout.on('data', keep), child.stderr.on('data', keep)
    const timer = setTimeout(() => {
      timedOut = true
      try { if (windows) execFileSync('taskkill', ['/pid', child.pid, '/t', '/f'], { stdio: 'ignore' }); else process.kill(-child.pid, 'SIGKILL') } catch {}
    }, timeout)
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, timedOut, output: output.trim() }) })
    child.on('error', (error) => { clearTimeout(timer); resolve({ code: 1, output: String(error) }) })
  })
}

// Things that change from run to run
const steady = (output) => output.replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, '<time>').replace(/\b\d+(?:\.\d+)?\s*m?s\b/g, '<time>').replace(/\r/g, '')

export async function audit(root, { command, script, targets, timeout = 20, seconds = Infinity, onProgress = () => {} }) {
  const end = Date.now() + seconds * 1000
  const parent = mkdtempSync(path.join(tmpdir(), 'error-audit-'))
  const target = path.join(parent, path.basename(root)), mark = path.join(parent, 'reached').replaceAll('\\', '/')
  mkdirSync(target)
  const clean = copyProject(root, target)
  let stopped = false
  const stop = () => { stopped = true }
  process.once('SIGINT', stop), process.once('SIGTERM', stop)
  try {
    if (script) {
      const name = `error-audit-script${path.extname(script)}`
      copyFileSync(script, path.join(target, name))
      command = path.extname(script) === '.py' ? `${process.platform === 'win32' ? 'python' : 'python3'} ${name}` : `"${process.execPath}" ${name}`
    }
    const go = () => run(command, target, timeout * 1000)
    const [first, second] = [await go(), await go()]
    if (first.timedOut || first.code !== 0) return { error: `The run ${first.timedOut ? 'took too long' : 'fails'} before anything was made to fail, in a copy of the project.`, output: first.output.slice(-3000) }
    if (steady(first.output) !== steady(second.output)) return { error: 'Two runs print different things, so nothing can be compared. Print only what stays the same.', output: `${first.output.slice(-1000)}\n---\n${second.output.slice(-1000)}` }
    const all = targets.flatMap(({ file, ranges }) => calls(readFileSync(path.join(target, file), 'utf8'), languageOf(file), mark).filter(({ line }) => !ranges || ranges.some(([from, to]) => line >= from && line <= to)).map((item) => ({ ...item, file })))
    const results = []
    for (const { file, start, end: until, line, call, text } of all) {
      if (stopped || Date.now() > end) break
      const place = path.join(target, file), source = readFileSync(place, 'utf8')
      writeFileSync(place, source.slice(0, start) + text + source.slice(until))
      const after = await go()
      writeFileSync(place, source)
      const reached = existsSync(mark)
      rmSync(mark, { force: true })
      const result = !reached ? 'not-reached' : after.timedOut ? 'hangs' : after.code !== 0 ? 'crashes' : steady(after.output) === steady(first.output) ? 'no-trace' : 'different'
      results.push({ file, line, call, result, output: result === 'not-reached' || result === 'no-trace' ? undefined : after.output.slice(-600) })
      onProgress(`${results.length}/${all.length}`)
    }
    return { normal: first.output.slice(-2000), possible: all.length, results }
  } finally {
    process.off('SIGINT', stop), process.off('SIGTERM', stop)
    clean()
    rmSync(mark, { force: true })
    if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true, force: true })
  }
}

const TITLES = {
  'no-trace': 'NO TRACE: the call failed, and the output is the same as when it works',
  'hangs': 'HANGS: the call failed, and the run never ended',
  'different': 'DIFFERENT: the call failed, and this came out. Would the user understand it? Is anything in it untrue?',
  'crashes': 'STOPS WITH AN ERROR: fine if something above it catches that',
  'not-reached': 'NOT REACHED: the script never gets to this call, so nothing is known about it',
}
export function print({ error, output, normal, possible, results }) {
  if (error) return `${error}\n\n${output}`
  const indent = (text) => text.split('\n').slice(-8).map((line) => `      ${line}`).join('\n')
  const out = [`${results.length} of ${possible} outside calls made to fail, one at a time.`, '', 'When everything works:', indent(normal)]
  if (results.length < possible) out.splice(1, 0, 'Out of time. Name fewer lines, or use a higher --seconds.')
  for (const [kind, title] of Object.entries(TITLES)) {
    const list = results.filter((item) => item.result === kind)
    if (list.length) out.push('', title, ...list.map((item) => `  ${item.file}:${item.line}  ${item.call}()${item.output ? `\n${indent(item.output)}` : ''}`))
  }
  if (!possible) out.push('', 'No outside call found in these files.')
  return out.join('\n')
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { script: { type: 'string' }, run: { type: 'string' }, timeout: { type: 'string', default: '20' }, seconds: { type: 'string', default: '100' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) return console.log(HELP)
  if (!values.script === !values.run) throw new Error('Use --script <file> or --run "<command>". See --help')
  const script = values.script && path.resolve(values.script)
  if (script && (!existsSync(script) || !languageOf(script))) throw new Error(`Not a script that I can run: ${values.script}`)
  const timeout = Number(values.timeout), seconds = Number(values.seconds)
  if (!(timeout > 0) || !(seconds > 0)) throw new Error('--timeout and --seconds must be numbers above 0')
  const root = process.cwd()
  const targets = positionals.map((item) => {
    const match = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(item)
    return { file: path.relative(root, path.resolve(root, match[1])).replaceAll('\\', '/'), ranges: match[2] && [[Number(match[2]), Number(match[3] ?? match[2])]] }
  })
  if (!targets.length) throw new Error('Name the files whose calls should fail')
  for (const { file } of targets) {
    if (file.startsWith('..') || !existsSync(path.join(root, file)) || !languageOf(file)) throw new Error(`Not a JavaScript, TypeScript or Python file of this project: ${file}`)
  }
  const result = await audit(root, { command: values.run, script, targets, timeout, seconds, onProgress: (text) => process.stderr.isTTY && process.stderr.write(`\r${text}   `) })
  console.log(values.json ? JSON.stringify(result, null, 2) : print(result))
  if (result.error) process.exitCode = 2
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) main().catch((error) => { console.error(error.message); process.exitCode = 2 })
