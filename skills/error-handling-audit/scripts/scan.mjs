#!/usr/bin/env node
// Finds places where a failure disappears. It only reads files.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { closing, isTestFile, languageOf, lineCounter, mask } from './code.mjs'

export const RULES = {
  'reports-success': ['high', 'The failure is caught and the caller is told that it worked.'],
  'swallowed': ['high', 'The failure is caught and nothing happens. Nobody will know.'],
  'finally-return': ['high', 'A return in a finally throws away the error, and any other result.'],
  'ignored-crash': ['high', 'A crash of the whole process is caught, and it runs on in an unknown state.'],
  'async-foreach': ['high', 'forEach waits for nothing. Errors in here reach nobody, and the code after it runs too early.'],
  'async-in-promise': ['medium', 'An error thrown in here never rejects the promise, so whoever waits for it waits forever.'],
  'unchecked-response': ['medium', 'fetch, requests and httpx do not fail on a 404 or 500. The status is never looked at.'],
  'unchecked-command': ['medium', 'The command can fail without an error: no check=True and no look at the exit code.'],
  'hidden-as-empty': ['medium', 'The failure becomes an empty value. The caller cannot tell "nothing there" from "it broke".'],
  'log-only': ['medium', 'The failure is logged and the code carries on as if it had worked.'],
  'lost-cause': ['low', 'A new error replaces the real one, and nothing says what the real one was.'],
  'swallowed-with-reason': ['low', 'The failure is ignored on purpose, with a comment. Check that the reason still holds.'],
}

const HELP = `Usage: node scan.mjs [folder or file ...] [--all] [--json]

Finds JavaScript, TypeScript and Python code that hides failures. It runs nothing, and skips tests.
  --all     Also show the findings of level low
To accept one, put this on the line above:  // audit-ignore: rule-name because …`

const LOG = /(?:\b(?:console|log|logger|logging|winston|pino|Sentry)\b|\b\w*[lL]og(?:ger)?|\.log)\s*\??\.\s*(?:trace|debug|info|log|warn|warning|error|exception|critical|fatal|dir)\s*\(|\bprint\s*\(|\b(?:traceback)\.\w+\s*\(/
const EMPTY = /^(?:null|undefined|void 0|\[\s*\]|\{\s*\}|\(\{\s*\}\)|false|0|None|False|''|""|``|dict\(\)|list\(\)|set\(\)|new (?:Map|Set)\(\)|)$/
const SUCCESS = /\b(?:ok|success|succeeded|sent|paid|saved)['"]?\s*:\s*(?:true|True)\b|\bstatus['"]?\s*:\s*(?:2\d\d\b|['"](?:ok|success)['"])|\bstatus\(\s*2\d\d\s*\)|\bsendStatus\(\s*2\d\d\s*\)/
// Asking whether something can be read is not hiding a failure
const PROBE = /\b(?:JSON\.parse|new URL|new RegExp|decodeURI\w*|atob|structuredClone|BigInt|new Intl|localStorage|sessionStorage|document|window|navigator|require(?:\.resolve)?|import|accessSync|statSync|lstatSync|existsSync|access|stat|lstat|unlink\w*|rmSync|rm|rmdir\w*|mkdir\w*|close|destroy|dispose|abort|kill|disconnect|releaseLock|cancel|removeListener|unref|z|invalidat\w*|refetch\w*|prefetch\w*|clipboard|play|track\w*|analytics|posthog)\s*(?:\(|\.|['"<]|\n\s*\.)/

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length

function scanJs(text, code, report) {
  const judge = (at, start, end, attempt, variable) => {
    const body = code.slice(start, end), original = text.slice(start, end)
    const plain = body.replace(/[;\s]/g, '')
    if (!plain) {
      if (/\/\/|\/\*/.test(original)) report('swallowed-with-reason', at)
      else if (!PROBE.test(attempt)) report('swallowed', at)
      return
    }
    const throws = /\bthrow\b|\breject\s*\(|\bnext\s*\(|\bprocess\.exit|\bprocess\.exitCode|\.fail\s*\(|\bPromise\.reject\b/.test(body)
    if (throws) {
      const thrown = /\bthrow\s+new\s+[\w$.]+\s*\(/.exec(body)
      if (thrown && variable && !new RegExp(`(?<![\\w$.])${variable.replace(/\$/g, '\\$')}(?![\\w$])`).test(body) && !PROBE.test(attempt)) report('lost-cause', start + thrown.index)
      if (thrown && variable === undefined && !PROBE.test(attempt)) report('lost-cause', start + thrown.index)
      return
    }
    if (SUCCESS.test(original) && !/\b(?:ok|success)\s*:\s*false\b/.test(body)) return report('reports-success', at)
    // What is left after logging and an empty return
    let rest = body
    for (let match; (match = LOG.exec(rest)); ) rest = rest.slice(0, match.index) + rest.slice(closing(rest, match.index + match[0].length - 1))
    const logged = rest !== body
    const returned = /\breturn\b([^;\n]*)/.exec(rest)
    const value = returned && text.slice(start, end).slice(body.lastIndexOf('return') + 6).split(/[;\n]/)[0].trim()
    const others = rest.replace(/\breturn\b[^;\n]*/g, '').replace(/\bthis\b|[;\s?.]/g, '')
    if (others) return
    if (returned) { if (EMPTY.test(value) && !PROBE.test(attempt) && /\bawait\b|\(/.test(attempt)) report('hidden-as-empty', at) }
    else if (logged && !PROBE.test(attempt)) report('log-only', at)
  }
  for (const match of code.matchAll(/(?<![.\w$])try\s*\{/g)) {
    const open = match.index + match[0].length - 1, close = closing(code, open)
    const handler = /^\s*catch\s*(?:\(\s*([\w$]*)[^)]*\)\s*)?\{/.exec(code.slice(close, close + 400))
    let after = close
    if (handler) {
      const start = close + handler[0].length
      after = closing(code, start - 1)
      judge(close + handler[0].indexOf('catch'), start, after - 1, text.slice(open + 1, close - 1), handler[1])
    }
    const last = /^\s*finally\s*\{/.exec(code.slice(after, after + 200))
    if (last) {
      const start = after + last[0].length, body = code.slice(start, closing(code, start - 1) - 1)
      const returned = /(?<![.\w$])return\b/.exec(body)
      if (returned && !/=>|\bfunction\b/.test(body.slice(0, returned.index))) report('finally-return', start + returned.index)
    }
  }
  for (const match of code.matchAll(/\.catch\s*\(/g)) {
    const open = match.index + match[0].length - 1, close = closing(code, open)
    const inner = code.slice(open + 1, close - 1)
    const lineStart = code.lastIndexOf('\n', match.index) + 1
    const attempt = text.slice(Math.max(0, Math.min(lineStart, statement(code, match.index))), match.index)
    const arrow = /^\s*(?:async\s*)?(?:\(\s*([\w$]*)[^)]*\)|([\w$]+))\s*=>\s*/.exec(inner)
    if (!arrow) continue
    const from = open + 1 + arrow[0].length, variable = arrow[1] ?? arrow[2]
    if (code[from] === '{') judge(match.index + 1, from + 1, closing(code, from) - 1, attempt, variable)
    else {
      const value = text.slice(from, close - 1).trim().replace(/,$/, '')
      if (SUCCESS.test(value)) report('reports-success', match.index + 1)
      else if (PROBE.test(attempt)) continue
      else if (/^(?:undefined|void 0)$/.test(value)) report(/=[^>]|\breturn\b/.test(attempt) ? 'hidden-as-empty' : 'swallowed', match.index + 1)
      else if (EMPTY.test(value)) report('hidden-as-empty', match.index + 1)
      else if (LOG.exec(code.slice(from, close - 1))?.index === 0) report('log-only', match.index + 1)
    }
  }
  for (const match of code.matchAll(/\.forEach\s*\(\s*async\b/g)) report('async-foreach', match.index + 1)
  for (const match of code.matchAll(/\bnew\s+Promise\s*(?:<[^>]*>\s*)?\(\s*async\b/g)) {
    const body = code.slice(match.index, closing(code, match.index + match[0].lastIndexOf('(')))
    if (!/\btry\s*\{/.test(body)) report('async-in-promise', match.index)
  }
  for (const match of code.matchAll(/\bprocess\s*\.\s*on\s*\(\s*(['"])/g)) {
    const from = match.index + match[0].length
    if (!/^(uncaughtException|unhandledRejection)\b/.test(text.slice(from))) continue
    const body = code.slice(from, closing(code, code.lastIndexOf('(', from)))
    if (/=>|\bfunction\b/.test(body) && !/\bexit|\bthrow\b|\babort\b|\bshutdown\w*|\bstop\w*|\bclose\w*|\bkill\b|\bterminate\w*|\bcrash\w*|\bfatal\w*/i.test(body)) report('ignored-crash', match.index)
  }
  for (const match of code.matchAll(/(?<![.\w$])await\s+(?:globalThis\.|window\.)?fetch\s*\(/g)) {
    if (/\bfunction\s+fetch\b|\b(?:const|let)\s+fetch\b|import[^;\n]*\bfetch\b/.test(code)) break
    const end = closing(code, match.index + match[0].length - 1)
    const before = code.slice(Math.max(0, match.index - 200), match.index)
    if (/^\s*\)\s*\.\s*(?:json|text|blob|arrayBuffer)\b/.test(code.slice(end)) && /\(\s*$/.test(before)) { report('unchecked-response', match.index); continue }
    const name = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=\n]+)?=\s*$/.exec(before)?.[1] ?? /(?<![.\w$])([\w$]+)\s*=\s*$/.exec(before)?.[1]
    if (!name) {
      if (/(^|[;{}\n])\s*$/.test(before) && !/^\s*\./.test(code.slice(end))) report('unchecked-response', match.index)
      continue
    }
    // Declared further up, so it can be looked at after this block, or before it in a loop
    const rest = /(?:const|let|var)\s+[\w$]+\s*(?::[^=\n]+)?=\s*$/.test(before) ? code.slice(end, block(code, match.index)) : code.slice(Math.max(0, match.index - 1500), match.index) + code.slice(end, end + 3000), use = name.replace(/\$/g, '\\$')
    const looked = new RegExp(`(?<![\\w$.])${use}\\s*\\??\\.\\s*(ok|status|statusText)\\b|(?<![.\\w$])return\\s+${use}\\b(?!\\s*\\.)|[(,]\\s*${use}\\s*[,)]|=\\s*${use}\\s*[;\\n]|\\{[^{}]*\\b(ok|status)\\b[^{}]*\\}\\s*=\\s*${use}\\b|[{,]\\s*${use}\\s*[,}]|:\\s*${use}\\b`)
    if (!looked.test(rest)) report('unchecked-response', match.index)
  }
}

/** Where the statement around `at` starts. */
function statement(code, at) {
  let depth = 0
  for (let i = at - 1; i >= 0; i--) {
    if (')]}'.includes(code[i])) depth++
    else if ('([{'.includes(code[i]) && !depth--) return i + 1
    else if (!depth && code[i] === ';') return i + 1
    else if (!depth && code[i] === '\n' && /^\s*[\w$]/.test(code.slice(i + 1)) && !/[=.,&|?:(+]\s*$/.test(code.slice(0, i).slice(-20))) return i + 1
  }
  return 0
}

/** Where the block around `at` ends. */
function block(code, at) {
  let depth = 0
  for (let i = at; i < code.length; i++) {
    if ('([{'.includes(code[i])) depth++
    else if (')]}'.includes(code[i]) && !depth--) { if (code[i] === '}') return i; depth = 0 }
  }
  return code.length
}

function scanPy(text, code, report) {
  const lines = code.split('\n'), original = text.split('\n'), starts = []
  for (let i = 0, at = 0; i < lines.length; at += lines[i].length + 1, i++) starts.push(at)
  const blockEnd = (index, indent) => {
    let last = index + 1
    while (last < lines.length && (!lines[last].trim() || indentOf(lines[last]) > indent)) last++
    return last
  }
  for (const [index, line] of lines.entries()) {
    const except = /^([ \t]*)except\b\s*([^:\n]*?)(?:\s+as\s+(\w+))?\s*:(.*)$/.exec(line)
    if (except) {
      const indent = except[1].length, last = blockEnd(index, indent)
      const body = [except[4], ...lines.slice(index + 1, last)].join('\n')
      const comment = original.slice(index, last).join('\n').includes('#')
      let first = index - 1
      while (first > 0 && !(indentOf(lines[first]) === indent && /^\s*try\s*:/.test(lines[first]))) first--
      const attempt = lines.slice(first + 1, index).filter((item) => indentOf(item) > indent).join('\n')
      const broad = !except[2] || /\b(?:Exception|BaseException)\b/.test(except[2])
      const at = starts[index] + indent
      if (/\braise\b|\bsys\.exit|\bexit\s*\(|\babort\s*\(|\bfail\s*\(/.test(body)) continue
      const plain = body.replace(/\b(pass|continue)\b|\.\.\.|["']/g, '').trim()
      if (!plain) {
        // Ignoring one named error is normal Python
        if (comment && broad) report('swallowed-with-reason', at)
        else if (broad && !/\.close\(|\bimport\b|\.unlink\(|\bos\.remove\(/.test(attempt)) report('swallowed', at)
        continue
      }
      const real = original.slice(index, last).join('\n')
      if (SUCCESS.test(real) || /\breturn\s+True\b/.test(body)) { if (broad || SUCCESS.test(real)) report('reports-success', at); continue }
      let rest = body, logged = false
      for (let match; (match = LOG.exec(rest)); logged = true) rest = rest.slice(0, match.index) + rest.slice(closing(rest, match.index + match[0].length - 1))
      const returned = /\breturn\b[ \t]*([^\n]*)/.exec(rest)
      if (rest.replace(/\breturn\b[^\n]*/g, '').replace(/\b(pass|continue)\b/g, '').trim()) continue
      const value = /\breturn\b[ \t]*([^\n#]*)/.exec(original.slice(index, last).join('\n'))?.[1].trim()
      if (returned) { if (broad && EMPTY.test(value)) report('hidden-as-empty', at) }
      else if (logged && broad) report('log-only', at)
      continue
    }
    const final = /^([ \t]*)finally\s*:/.exec(line)
    if (final) {
      const last = blockEnd(index, final[1].length)
      for (let i = index + 1; i < last; i++) {
        if (/^\s*(?:async\s+)?def\b/.test(lines[i])) break
        if (/^\s*return\b/.test(lines[i])) report('finally-return', starts[i] + indentOf(lines[i]))
      }
    }
  }
  // The end of the function around an offset
  const around = (at) => {
    let index = starts.findLastIndex((start) => start <= at)
    const indent = indentOf(lines[index])
    let end = index + 1
    while (end < lines.length && (!lines[end].trim() || indentOf(lines[end]) >= indent)) end++
    return end < lines.length ? starts[end] : code.length
  }
  for (const match of code.matchAll(/(?<![.\w])(requests|httpx)\.(get|post|put|patch|delete|request)\s*\(/g)) {
    const end = closing(code, match.index + match[0].length - 1)
    const start = code.lastIndexOf('\n', match.index) + 1
    const name = /^\s*(\w+)\s*(?::[^=]+)?=\s*(?:await\s+)?$/.exec(code.slice(start, match.index))?.[1]
    if (!name) { if (/^\s*\.\s*(json\(|text\b|content\b)/.test(code.slice(end)) || (/^\s*$/.test(code.slice(start, match.index)) && /^[ \t]*(\n|$)/.test(code.slice(end)))) report('unchecked-response', match.index); continue }
    const rest = code.slice(new RegExp(`\\b${name}\\s*=`).test(code.slice(Math.max(0, start - 1500), start)) ? Math.max(0, start - 1500) : end, around(match.index))
    if (!new RegExp(`\\b${name}\\.(raise_for_status|status_code|ok|is_success|is_error|reason)\\b|\\breturn\\s+${name}\\s*$|[(,]\\s*${name}\\s*[,)]`, 'm').test(rest)) report('unchecked-response', match.index)
  }
  for (const match of code.matchAll(/(?<![.\w])subprocess\.(run|call)\s*\(/g)) {
    const end = closing(code, match.index + match[0].length - 1), start = code.lastIndexOf('\n', match.index) + 1
    if (/\bcheck\s*=/.test(code.slice(match.index, end)) || /^\s*\.\s*(returncode|check_returncode)/.test(code.slice(end))) continue
    const before = code.slice(start, match.index), name = /^\s*(\w+)\s*=\s*$/.exec(before)?.[1]
    if (name ? match[1] === 'run' && !new RegExp(`\\b${name}\\.(returncode|check_returncode|stderr)\\b|\\breturn\\s+${name}\\b|[(,]\\s*${name}\\s*[,)]`).test(code.slice(end, around(match.index))) : /^\s*$/.test(before)) report('unchecked-command', match.index)
  }
}

export function scanText(file, text) {
  text = text.replaceAll('\r\n', '\n')
  const language = languageOf(file), code = mask(text, language), lineOf = lineCounter(text), lines = text.split('\n')
  const found = []
  const report = (rule, offset) => {
    const line = lineOf(offset)
    if ([lines[line - 1], lines[line - 2]].some((content) => new RegExp(`audit-ignore:?[^\\n]*\\b${rule}(?![\\w-])`).test(content ?? ''))) return
    found.push({ rule, severity: RULES[rule][0], file, line, code: lines[line - 1].trim().slice(0, 100) })
  }
  ;(language === 'py' ? scanPy : scanJs)(text, code, report)
  return found
}

const SKIP = new Set(['node_modules', 'vendor', 'dist', 'build', 'venv', '__pycache__', 'coverage', 'site-packages'])
const wanted = (file) => languageOf(file) && !isTestFile(file) && !/\.min\.js$/.test(file) && !file.split('/').some((part) => SKIP.has(part))
export function findFiles(root, folder = '') {
  try {
    return execFileSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], { cwd: path.join(root, folder), encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter((file) => file && wanted(file)).sort()
  } catch {}
  const files = []
  for (const entry of readdirSync(path.join(root, folder), { withFileTypes: true })) {
    const item = folder ? `${folder}/${entry.name}` : entry.name
    if (entry.isDirectory()) { if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) files.push(...findFiles(root, item)) }
    else if (wanted(item)) files.push(item)
  }
  return files
}

export function scan(root, files = findFiles(root)) {
  const problems = []
  let read = 0
  for (const file of files) {
    let text
    try { text = readFileSync(path.join(root, file), 'utf8') } catch { continue }
    if (text.length > 1e6) continue
    read++
    problems.push(...scanText(file, text))
  }
  const order = Object.keys(RULES)
  problems.sort((a, b) => order.indexOf(a.rule) - order.indexOf(b.rule) || a.file.localeCompare(b.file) || a.line - b.line)
  return { files: read, problems }
}

export function print({ files, problems }, all) {
  const out = [`${files} files read.`]
  const shown = problems.filter((item) => all || item.severity !== 'low')
  for (const rule of new Set(shown.map((item) => item.rule))) {
    const list = shown.filter((item) => item.rule === rule), [severity, why] = RULES[rule]
    out.push('', `${severity.toUpperCase()}  ${rule} (${list.length})`, `  ${why}`, ...list.map(({ file, line, code }) => `  ${file}:${line}  ${code}`))
  }
  if (!shown.length) out.push('', files ? 'No hidden failure was found.' : 'No JavaScript, TypeScript or Python files found.')
  if (shown.length < problems.length) out.push('', `${problems.length - shown.length} more of level low. Show them with --all.`)
  return out.join('\n')
}

if (process.argv[1] && import.meta.filename === path.resolve(process.argv[1])) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { all: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
    if (values.help) console.log(HELP)
    else {
      const files = positionals.filter((item) => languageOf(item)), folder = positionals.find((item) => !languageOf(item)) ?? '.'
      const result = scan(path.resolve(folder), files.length ? files : undefined)
      console.log(values.json ? JSON.stringify(result, null, 2) : print(result, values.all))
    }
  } catch (error) { console.error(error.message); process.exitCode = 2 }
}
