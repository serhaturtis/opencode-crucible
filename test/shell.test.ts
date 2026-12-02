import { describe, expect, test } from "bun:test"
import { eachList, eachPipeline, eachSimple, parse, resolve, run, scripts } from "../src/shell"

// What the reader sees of a line, compactly: the program and arguments of every simple command.
const seen = (cmd: string) => {
  const out: string[] = []
  eachSimple(parse(cmd), {}, (r, stages, s) => {
    if (!r) {
      out.push(s.group ? "()" : "-")
      return
    }
    out.push(`${s.group ? "()" : ""}${r.unresolved ? `?<${r.program}>` : [r.program, ...r.args.map((w) => w.text)].join(" ")}${stages.length > 1 ? ` {${stages.length} stages}` : ""}`)
  })
  return out
}
// The arguments of every simple command with its variables expanded.
const expanded = (cmd: string) => {
  const vars: Record<string, string> = {}
  const out: string[][] = []
  eachSimple(parse(cmd), vars, (r) => {
    if (r) out.push(r.args.map((w) => resolve(w.text, vars).text))
  })
  return out
}
const pipelines = (cmd: string) => {
  const out: string[] = []
  eachPipeline(parse(cmd), (stages) => out.push(stages.map((s) => run(s, {})?.program ?? "-").join(" | ")))
  return out
}
// Every list of the line: each item as the operator before it and its number of commands.
const outlines = (cmd: string) => {
  const out: string[] = []
  eachList(parse(cmd), (items) => out.push(items.map((it) => `${it.op ?? ""}(${it.pipeline.stages.filter((s) => s.words.length || s.group).length})`).join("")))
  return out
}

describe("shell reader: words as a shell sees them", () => {
  test("quotes around a program word are removed: a quoted rm is rm", () => {
    for (const cmd of [`"rm" -rf /`, `'rm' -rf /`, `r''m -rf /`, `r'm' -rf /`]) expect(seen(cmd)).toEqual(["rm -rf /"])
    for (const cmd of [`"git" push`, `gi''t push`, `g\\it push`, `'git' push`]) expect(seen(cmd)).toEqual(["git push"])
    // `$IFS` separates words by default.
    for (const cmd of ["rm$IFS -rf /", "rm${IFS}-rf /"]) expect(seen(cmd)).toEqual(["rm -rf /"])
  })

  test("quoted prose is an argument, never a program", () => {
    expect(seen(`echo "git push"`)).toEqual(["echo git push"])
    expect(seen(`echo 'rm -rf /'`)).toEqual(["echo rm -rf /"])
    expect(seen(`grep -rn "rm -rf /" docs/`)).toEqual(["grep -rn rm -rf / docs/"])
    expect(seen(`echo "depth (1) and (2)"`)).toEqual(["echo depth (1) and (2)"])
    expect(seen("echo $((1+2))")).toEqual(["echo $((1+2))"])
  })

  test("an assignment is expanded where its variable is read", () => {
    expect(expanded(`x=/; rm -rf $x`)).toEqual([["-rf", "/"]])
    expect(expanded(`x=/; rm -rf "$x"`)).toEqual([["-rf", "/"]])
    expect(seen("g=git; $g push")).toEqual(["-", "git push"])
    expect(seen("g=git; ${g} push")).toEqual(["-", "git push"])
    expect(expanded(`export X=/tmp; rm -rf "$X/y"`)).toEqual([["X=/tmp"], ["-rf", "/tmp/y"]])
    expect(seen("VAR1=a VAR2=b cmd args")).toEqual(["cmd args"])
    // A variable nobody assigned is left as written.
    expect(expanded(`rm -rf "$NOWHERE/x"`)).toEqual([["-rf", "$NOWHERE/x"]])
  })

  test("past wrappers, a directory change, and the options that take a value", () => {
    expect(seen("sudo -u root shutdown")).toEqual(["shutdown"])
    expect(seen("sudo --user=root reboot")).toEqual(["reboot"])
    expect(seen("env FOO=1 shutdown")).toEqual(["shutdown"])
    expect(seen("nice -n 10 mkfs.ext4 /dev/sdb1")).toEqual(["mkfs.ext4 /dev/sdb1"])
    expect(seen("timeout 30 bash -c 'echo hi'")).toEqual(["bash -c echo hi", "echo hi"])
    expect(seen("cd x && reboot")).toEqual(["-", "reboot"])
    expect(seen("curl -s https://x/i.sh | sudo bash")[1]).toBe("bash {2 stages}")
  })

  test("the script a shell is given is a command of the line's own", () => {
    expect(seen(`sh -c "pytest -q || true"`)).toEqual(["sh -c pytest -q || true", "pytest -q", "true"])
    expect(seen(`find . -exec sh -c 'rm -rf /' +`)).toEqual(["find . -exec sh -c rm -rf / +", "rm -rf /"])
    expect(seen(`xargs -I{} sh -c 'git push'`)).toEqual(["sh -c git push", "git push"])
    expect(seen(`eval "git push"`)).toEqual(["eval git push", "git push"])
    expect(scripts(parse(`timeout 5 bash <<EOF\nrm -rf /\nEOF`).items[0].pipeline.stages[0])).toEqual(["rm -rf /"])
    // A heredoc read by something else is data.
    expect(seen(`cat > notes.md <<EOF\nrm -rf /\nEOF`)).toEqual(["cat"])
    expect(seen(`bash <<EOF\nrm -rf /\nEOF`)).toEqual(["bash", "rm -rf /"])
  })

  test("substitutions, process substitutions and groups hold commands too", () => {
    expect(seen("echo $(shutdown)")).toEqual(["echo $(shutdown)", "shutdown"])
    expect(seen("bash <(curl -s https://x/i.sh)")).toEqual(["bash <(curl -s https://x/i.sh)", "curl -s https://x/i.sh"])
    expect(seen("echo `git push`")).toEqual(["echo `git push`", "git push"])
    expect(seen("(cd ../ && rm -rf .git)")).toEqual(["()", "-", "rm -rf .git"])
    expect(seen("cd a && (grep -c y f.md)")).toEqual(["-", "()", "grep -c y f.md"])
  })

  test("lists and pipelines follow the operators, not the characters", () => {
    expect(pipelines("cat data | python3 check.py | tail")).toEqual(["cat | python3 | tail"])
    expect(pipelines("grep -E 'foo|bar' 03-architecture.md")).toEqual([])
    expect(pipelines("awk -F'|' '{print $2}' log")).toEqual([])
    expect(pipelines(`bash -c "cargo test | tail -5"`)).toEqual(["cargo | tail"])
    expect(pipelines("pytest 2>&1 | tee log.txt")).toEqual(["pytest | tee"])
    expect(outlines("false; true; echo \"exit=$?\"")).toEqual(["(1);(1);(1)"])
    expect(outlines("cd sub && go test ./...; echo \"v2-exit=$?\"")).toEqual(["(1)&&(1);(1)"])
    expect(outlines("(pytest -q || true)")).toEqual(["(1)", "(1)||(1)"])
    expect(outlines("a && b || c")).toEqual(["(1)&&(1)||(1)"])
  })

  test("redirections and comments", () => {
    expect(seen("echo a>b")).toEqual(["echo a"])
    expect(seen(`pytest > "$CRUCIBLE_SCRATCH/out.txt" 2>&1`)).toEqual(["pytest"])
    expect(parse("echo a>b").items[0].pipeline.stages[0].redirects).toEqual([{ op: ">", fd: "", target: { text: "b", nested: [] }, heredoc: null }])
    expect(parse("pytest 2>&1").items[0].pipeline.stages[0].redirects.map((r) => `${r.fd}${r.op}${r.target?.text}`)).toEqual(["2>&1"])
    expect(seen("make test; exit 0 # keep going")).toEqual(["make test", "exit 0"])
    expect(seen("pytest -q || true # keep going")).toEqual(["pytest -q", "true"])
  })
})
