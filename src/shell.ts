// A lexical reader for shell command lines. It exists for guards, not for execution: it recovers the
// words a shell would see, so a guard can decide on a program and its arguments instead of on raw
// text. Quotes are removed (a quoted program is still that program; quoted prose is still data), a
// simple `NAME=value` assignment is expanded where its variable is read, and whatever a `-c` script,
// `eval`, `$(…)`, backticks, a process substitution, a subshell or a shell heredoc runs is parsed as
// commands in its own right. It is not a shell: arithmetic, globs, and interpreters other than shells
// are opaque to it.

export type Word = { text: string; nested: List[] }
export type Redirect = { op: string; fd: string; target: Word | null; heredoc: string | null }
export type Simple = { assignments: Array<{ name: string; value: Word }>; words: Word[]; redirects: Redirect[]; nested: List[]; group: List | null }
export type Pipeline = { stages: Simple[] }
export type Item = { op: string | null; pipeline: Pipeline }
export type List = { items: Item[] }

type Tok = { t: "word"; w: Word } | { t: "op"; op: string } | { t: "redir"; op: string; fd: string; target: Word | null; delimiter: string | null; body: string | null }
type RedirTok = Extract<Tok, { t: "redir" }>

export const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "mksh", "busybox"])

// The base name of a program word.
export function base(word: string): string {
  return word.replace(/^.*\//, "")
}

// The index just past the closer matching the opener at `open`, skipping quoted text.
function balanced(src: string, open: number, openCh: string, closeCh: string): number {
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (c === "\\") {
      i++
      continue
    }
    if (c === "'" || c === '"') {
      i++
      while (i < src.length && src[i] !== c) i++
      continue
    }
    if (c === openCh) depth++
    else if (c === closeCh && --depth === 0) return i + 1
  }
  return src.length
}

const readSingle = (src: string, i: number, into: Word): number => {
  i++
  while (i < src.length && src[i] !== "'") into.text += src[i++]
  return i + 1
}

// The end of a backtick substitution starting at `i`, and the script it holds.
function backtick(src: string, i: number): { end: number; script: string } {
  let j = i + 1
  while (j < src.length && src[j] !== "`") j += src[j] === "\\" ? 2 : 1
  return { end: Math.min(j + 1, src.length), script: src.slice(i + 1, j) }
}

function lex(src: string): Tok[] {
  const toks: Tok[] = []
  let word: Word | null = null
  let pending: RedirTok | null = null
  const heredocs: RedirTok[] = []
  const ensure = (): Word => (word ??= { text: "", nested: [] })
  // A finished word is the target of the redirection before it, or an argument.
  const flush = () => {
    if (!word) return
    if (pending) {
      if (pending.op.startsWith("<<")) pending.delimiter = word.text
      else pending.target = word
      pending = null
    } else toks.push({ t: "word", w: word })
    word = null
  }
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === " " || c === "\t" || c === "\r") {
      flush()
      i++
      continue
    }
    // A comment starts a word; what follows it is never a command.
    if (c === "#" && !word) {
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    if (c === "'") {
      i = readSingle(src, i, ensure())
      continue
    }
    if (c === '"') {
      i++
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length && '$"`\\\n'.includes(src[i + 1])) {
          if (src[i + 1] !== "\n") ensure().text += src[i + 1]
          i += 2
        } else if (src[i] === "$" && src[i + 1] === "(") {
          const end = balanced(src, i + 1, "(", ")")
          ensure().nested.push(parse(src.slice(i + 2, end - 1)))
          ensure().text += src.slice(i, end)
          i = end
        } else if (src[i] === "`") {
          const { end, script } = backtick(src, i)
          ensure().nested.push(parse(script))
          ensure().text += src.slice(i, end)
          i = end
        } else ensure().text += src[i++]
      }
      i++
      continue
    }
    if (c === "\\") {
      i++
      if (i < src.length && src[i] !== "\n") ensure().text += src[i]
      i++
      continue
    }
    // Arithmetic is a value, not a command.
    if (c === "$" && src[i + 1] === "(" && src[i + 2] === "(") {
      const end = src.indexOf("))", i + 3)
      const stop = end < 0 ? src.length : end + 2
      ensure().text += src.slice(i, stop)
      i = stop
      continue
    }
    if ((c === "$" && src[i + 1] === "(") || ((c === "<" || c === ">") && src[i + 1] === "(")) {
      const end = balanced(src, i + 1, "(", ")")
      ensure().nested.push(parse(src.slice(i + 2, end - 1)))
      ensure().text += src.slice(i, end)
      i = end
      continue
    }
    if (c === "`") {
      const { end, script } = backtick(src, i)
      ensure().nested.push(parse(script))
      ensure().text += src.slice(i, end)
      i = end
      continue
    }
    if (c === "\n" || c === ";") {
      flush()
      let op = ";"
      if (c === ";" && (src[i + 1] === ";" || src[i + 1] === "&")) op = src.slice(i, i + 2)
      i += op.length
      toks.push({ t: "op", op })
      // A heredoc's body follows the end of the line its `<<` was read on.
      if (c === "\n") {
        for (const h of heredocs.splice(0)) {
          const lines: string[] = []
          while (i < src.length) {
            const eol = src.indexOf("\n", i)
            const line = src.slice(i, eol < 0 ? src.length : eol)
            i = eol < 0 ? src.length : eol + 1
            if (line === h.delimiter) break
            lines.push(line)
          }
          h.body = lines.join("\n")
        }
      }
      continue
    }
    if (c === "&" || c === "|") {
      flush()
      if (c === "&" && src[i + 1] === ">") {
        const op = src[i + 2] === ">" ? ">>" : ">"
        toks.push({ t: "redir", op, fd: "", target: null, delimiter: null, body: null })
        pending = toks[toks.length - 1] as RedirTok
        i += op === ">>" ? 3 : 2
        continue
      }
      const op = c + (src[i + 1] === c ? c : c === "|" && src[i + 1] === "&" ? "&" : "")
      i += op.length
      toks.push({ t: "op", op })
      continue
    }
    if (c === "(" || c === ")" || (c === "{" && !word) || (c === "}" && !word)) {
      flush()
      toks.push({ t: "op", op: c })
      i++
      continue
    }
    if (c === "<" || c === ">") {
      // Digits glued to the operator are its file descriptor: `2>&1`.
      // (Read through a cast: closures assign `word`, which the type checker cannot follow.)
      const glued = word as Word | null
      const fd = glued && /^\d+$/.test(glued.text) ? glued.text : ""
      if (fd) word = null
      else flush()
      let op = c
      const two = src.slice(i, i + 2)
      const three = src.slice(i, i + 3)
      if (three === "<<-" || three === "<<<") op = three
      else if (["<<", ">>", ">&", "<&", ">|", "<>"].includes(two)) op = two
      i += op.length
      const tok: RedirTok = { t: "redir", op, fd, target: null, delimiter: null, body: null }
      if (op.startsWith("<<")) heredocs.push(tok)
      toks.push(tok)
      pending = tok
      continue
    }
    ensure().text += c
    i++
  }
  flush()
  return toks
}

const emptySimple = (): Simple => ({ assignments: [], words: [], redirects: [], nested: [], group: null })

// The commands of a token stream, up to an unmatched closer.
function read(toks: Tok[], from: number): { list: List; pos: number } {
  const items: Item[] = []
  let stages: Simple[] = []
  let simple: Simple | null = null
  let op: string | null = null
  const current = (): Simple => (simple ??= emptySimple())
  const closeSimple = () => {
    if (!simple) return
    simple.nested.push(...simple.words.flatMap((w) => w.nested), ...simple.assignments.flatMap((a) => a.value.nested))
    for (const r of simple.redirects) if (r.target) simple.nested.push(...r.target.nested)
    stages.push(simple)
    simple = null
  }
  const closePipeline = () => {
    closeSimple()
    if (!stages.length) return
    items.push({ op: op ?? (items.length ? ";" : null), pipeline: { stages } })
    stages = []
    op = null
  }
  let i = from
  for (; i < toks.length; i++) {
    const tok = toks[i]
    if (tok.t === "word") {
      if (!(simple as Simple | null)?.words.length && /^[A-Za-z_]\w*=/.test(tok.w.text)) {
        const eq = tok.w.text.indexOf("=")
        current().assignments.push({ name: tok.w.text.slice(0, eq), value: { text: tok.w.text.slice(eq + 1), nested: tok.w.nested } })
      } else current().words.push(tok.w)
      continue
    }
    if (tok.t === "redir") {
      current().redirects.push({ op: tok.op, fd: tok.fd, target: tok.target, heredoc: tok.body })
      continue
    }
    switch (tok.op) {
      case "|":
      case "|&":
        closeSimple()
        break
      case ";":
      case "&&":
      case "||":
      case "&":
      case ";;":
      case ";&":
        closePipeline()
        op = tok.op
        break
      case "(":
      case "{": {
        closeSimple()
        if (stages.length) closePipeline()
        const inner = read(toks, i + 1)
        i = inner.pos - 1
        stages = [{ ...emptySimple(), group: inner.list }]
        closePipeline()
        break
      }
      case ")":
      case "}":
        closePipeline()
        return { list: { items }, pos: i + 1 }
    }
  }
  closePipeline()
  for (const item of items) for (const s of item.pipeline.stages) adoptScript(s)
  return { list: { items }, pos: i }
}

// Parse a command line. `$IFS` separates words by default, as whitespace does.
export function parse(src: string): List {
  return read(lex(String(src ?? "").replace(/\$\{?IFS\}?/g, " ")), 0).list
}

// Wrappers whose options may stand between them and the program they run, and the options that take
// the next word as their value (`sudo -u root shutdown`).
const WRAPPERS = new Set(["sudo", "doas", "env", "time", "nohup", "exec", "command", "builtin", "nice", "ionice", "strace", "ltrace", "xargs", "timeout", "setsid", "stdbuf", "flock"])
const WRAPPER_OPTIONS_WITH_VALUE: Record<string, RegExp> = {
  sudo: /^--?(u|g|h|p|C|r|t|T|D|U|P|R)(=.*)?$/,
  doas: /^--?(u|C)(=.*)?$/,
  env: /^(-u|--unset|-C|--chdir|-S|--split-string)$/,
  time: /^(-o|--output|-f|--format)$/,
  nice: /^(-n|--adjustment)$/,
  ionice: /^(-c|-n|-p|--class|--classdata|--pid)$/,
  strace: /^(-o|-e|-p|-s|--output|--expr|--pid|--string)$/,
  ltrace: /^(-o|-e|-p|-s|--output|--expr|--pid|--string)$/,
  xargs: /^(-I|-n|-P|-s|-L|-d|-E|-a)$/,
  timeout: /^(-s|-k|--signal|--kill-after)$/,
  setsid: /^(-w|--wait)$/,
  stdbuf: /^(-i|-o|-e|--input|--output|--error)$/,
  flock: /^(-w|-E|--wait|--conflict-exit-code)$/,
}
const ASSIGNMENT = /^[A-Za-z_]\w*=/

// A word with every variable it names replaced by a known value. `unknown` says a reference was left
// as written: a variable nobody assigned, a parameter such as `$?`, or an expansion with a modifier
// (`${x:-y}`), whose result the reader does not compute.
export function resolve(text: string, vars: Record<string, string>): { text: string; unknown: boolean } {
  let unknown = false
  const out = text.replace(/\$(?:\{([A-Za-z_]\w*)([^}]*)\}|([A-Za-z_]\w*)|(.))/gs, (whole, braced?: string, rest?: string, name?: string) => {
    const key = braced ?? name
    if (key != null && !rest) {
      const value = vars[key]
      if (value != null) return value
    }
    unknown = true
    return whole
  })
  return { text: out, unknown }
}

export type Run = { program: string; args: Word[]; unresolved: boolean; simple: Simple }

// What a simple command runs: past assignments, wrappers and their options, and `cd <dir>`. `program`
// is the base name; with `unresolved` the program word names something through an expansion, so the
// reader cannot say what runs.
export function run(s: Simple, vars: Record<string, string>): Run | null {
  let i = 0
  const words = s.words
  while (i < words.length) {
    const text = words[i].text
    if (ASSIGNMENT.test(text)) {
      i++
      continue
    }
    const { text: value, unknown } = resolve(text, vars)
    if (unknown) return { program: value, args: words.slice(i + 1), unresolved: true, simple: s }
    const name = base(value)
    // `command -v NAME` (and `-V`) looks a name up and prints where it is; it runs nothing, so it is
    // not unwrapped to the name it is given, which may be a variable (`command -v "$t"`).
    if (name === "command" && /^-[vV]$/.test(words[i + 1]?.text ?? "")) return { program: name, args: words.slice(i + 1), unresolved: false, simple: s }
    if (name === "cd") {
      i += 2
      continue
    }
    const valued = WRAPPER_OPTIONS_WITH_VALUE[name]
    if (valued || WRAPPERS.has(name)) {
      i++
      let duration: boolean | null = name === "timeout" ? true : null
      while (i < words.length) {
        const next = words[i].text
        if (/^--[\w-]+=/.test(next)) i++
        else if (valued?.test(next)) i += 2
        else if (next.startsWith("-")) i++
        else if ((name === "env" || name === "sudo") && ASSIGNMENT.test(next)) i++
        else if (duration) {
          i++ // the duration, then the command
          duration = false
        } else break
      }
      continue
    }
    return { program: name, args: words.slice(i + 1), unresolved: false, simple: s }
  }
  return null
}

// The script a simple command hands to a shell: `sh -c <script>` or `eval <words>`.
export function shellScript(s: Simple): string | null {
  const first = s.words[0]
  if (!first) return null
  const name = base(first.text)
  const rest = s.words.slice(1)
  if (name === "eval") return rest.map((w) => w.text).join(" ")
  if (SHELLS.has(name)) {
    const at = rest.findIndex((w) => w.text === "-c")
    if (at >= 0 && rest[at + 1]) return rest[at + 1].text
  }
  return null
}

// Every script the simple command runs through a shell, including one handed to a shell that is
// itself an argument (`find . -exec sh -c '…' +`, `xargs bash -c '…'`), and the heredoc a shell reads.
export function scripts(s: Simple): string[] {
  const out: string[] = []
  const own = shellScript(s)
  if (own != null) out.push(own)
  for (let k = 1; k < s.words.length; k++) {
    if (SHELLS.has(base(s.words[k].text)) && s.words[k + 1]?.text === "-c" && s.words[k + 2]) out.push(s.words[k + 2].text)
  }
  if (SHELLS.has(run(s, {})?.program ?? "")) for (const r of s.redirects) if (r.heredoc != null && r.op.startsWith("<<")) out.push(r.heredoc)
  return out
}

// A script is a command of the simple command's own.
function adoptScript(s: Simple) {
  for (const script of scripts(s)) s.nested.push(parse(script))
}

const live = (p: Pipeline) => p.stages.filter((s) => s.words.length || s.group)

// Assignment builtins make their arguments known where the variable is read.
const ASSIGNMENT_BUILTINS = new Set(["export", "local", "declare", "typeset", "readonly"])

// Every simple command of a line, in reading order, each with the pipeline it belongs to. Assignments
// are expanded in that order into `vars`, which the caller owns.
export function eachSimple(list: List, vars: Record<string, string>, fn: (run: Run | null, stages: Simple[], simple: Simple) => void): void {
  const walkPipeline = (p: Pipeline) => {
    const stages = live(p)
    for (const s of p.stages) {
      const r = run(s, vars)
      const assigned: Array<{ name: string; value: string }> = s.assignments.map((a) => ({ name: a.name, value: a.value.text }))
      if (r && ASSIGNMENT_BUILTINS.has(r.program)) {
        for (const w of s.words) {
          const m = /^[A-Za-z_]\w*=/.exec(w.text)
          if (m) assigned.push({ name: w.text.slice(0, m[0].length - 1), value: w.text.slice(m[0].length) })
        }
      }
      for (const a of assigned) {
        const { text, unknown } = resolve(a.value, vars)
        if (!unknown) vars[a.name] = text
      }
      fn(r, stages, s)
      if (s.group) eachSimple(s.group, vars, fn)
      for (const n of s.nested) eachSimple(n, vars, fn)
    }
  }
  for (const item of list.items) walkPipeline(item.pipeline)
}

// Every pipeline of a line with at least two stages, including those inside scripts and substitutions.
export function eachPipeline(list: List, fn: (stages: Simple[]) => void): void {
  const walkPipeline = (p: Pipeline) => {
    const stages = live(p)
    if (stages.length > 1) fn(stages)
    for (const s of p.stages) {
      if (s.group) eachPipeline(s.group, fn)
      for (const n of s.nested) eachPipeline(n, fn)
    }
  }
  for (const item of list.items) walkPipeline(item.pipeline)
}

// Every list of a line: its items in order, with the operator that joins each to the one before it
// (null for the first). The lists a group, a script or a substitution holds are visited as well.
export function eachList(list: List, fn: (items: Item[]) => void): void {
  fn(list.items)
  const walkPipeline = (p: Pipeline) => {
    for (const s of p.stages) {
      if (s.group) eachList(s.group, fn)
      for (const n of s.nested) eachList(n, fn)
    }
  }
  for (const item of list.items) walkPipeline(item.pipeline)
}
