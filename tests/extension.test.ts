// Tests for the pure helpers and the pending-work probe. Run with `bun run test`.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import {
  acquireMergeLock,
  buildSection,
  cachedConfig,
  defaultPidProbe,
  describeReapEntries,
  footerLines,
  footerPath,
  routedModelOf,
  hasWork,
  isBaseline,
  loadConfig,
  parseRemoveArgs,
  parseStatus,
  pendingWork,
  reapDecision,
  refLabel,
  refreshHead,
  renderTemplate,
  sanitize,
  sessionAlive,
  shouldOfferMerge,
  statusLine,
  unmanagedWorktrees,
  workSignature,
  worktreePathFor,
} from "../src/extension.ts"
import type { WorktreeState } from "../src/extension.ts"

/** Minimal ExtensionAPI stub: only `exec` is used by the code under test. */
const fakePi = {
  exec: async (cmd: string, args: string[], opts: { cwd?: string } = {}) => {
    try {
      const stdout = execFileSync(cmd, args, { cwd: opts.cwd, encoding: "utf8", stdio: "pipe" })
      return { code: 0, stdout, stderr: "" }
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string }
      return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }
    }
  },
} as unknown as ExtensionAPI

test("sanitize turns a branch into a directory name", () => {
  assert.equal(sanitize("pi/20261115-130108-ysgo"), "pi-20261115-130108-ysgo")
  assert.equal(sanitize("feature/lr/4.3.8.2"), "feature-lr-4.3.8.2")
  assert.equal(sanitize("a  b"), "a-b")
  assert.equal(sanitize("--x--"), "x")
})

test("renderTemplate expands variables and the sanitize filter", () => {
  const vars = { repo_path: "/repo", branch: "pi/1" }
  assert.equal(renderTemplate("{{ repo_path }}/.worktrees/{{ branch | sanitize }}", vars), "/repo/.worktrees/pi-1")
  assert.equal(renderTemplate("{{branch}}", vars), "pi/1")
  assert.equal(renderTemplate("{{ missing }}", vars), "")
})

test("worktreePathFor can place worktrees beside the repo and normalizes ..", () => {
  assert.equal(
    worktreePathFor("{{ repo_parent }}/.wt/{{ repo }}-{{ branch | sanitize }}", "/src/repo", "/src/repo", "pi/1"),
    "/src/.wt/repo-pi-1",
  )
  assert.equal(
    worktreePathFor("{{ repo_path }}/../.wt/{{ branch | sanitize }}", "/src/repo", "/src/repo/sub", "pi/1"),
    "/src/.wt/pi-1",
  )
})

test("worktreePathFor resolves relative templates against the cwd", () => {
  assert.equal(
    worktreePathFor("{{ repo_path }}/.worktrees/{{ branch | sanitize }}", "/repo", "/repo", "pi/1"),
    "/repo/.worktrees/pi-1",
  )
  assert.equal(worktreePathFor("../wt/{{ branch | sanitize }}", "/repo", "/repo", "pi/1"), "/wt/pi-1")
  // trailing slash must not leave the repo name empty
  assert.equal(worktreePathFor("{{ repo_parent }}/.wt/{{ repo }}", "/src/repo/", "/src/repo", "pi/1"), "/src/.wt/repo")
})

test("loadConfig layers project file over user file and env over both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-cfg-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  const saved = { ...process.env }
  try {
    git("init", "-q", "-b", "main", ".")
    mkdirSync(join(dir, ".pi"), { recursive: true })
    writeFileSync(
      join(dir, ".pi", "wt-worktree.json"),
      JSON.stringify({ worktreePath: "/from/project/{{ branch | sanitize }}", mergePrompt: false, createTimeoutMs: -5 }),
    )
    const cfg = await loadConfig(fakePi, dir)
    assert.equal(cfg.worktreePath, "/from/project/{{ branch | sanitize }}")
    assert.equal(cfg.pathSource, ".pi/wt-worktree.json")
    assert.equal(cfg.mergePrompt, false)
    assert.equal(cfg.createTimeoutMs, 900_000) // a negative value is ignored, not applied

    process.env.PI_WT_WORKTREE_MERGE_PROMPT = "1"
    process.env.PI_WT_WORKTREE_REAP = "off"
    process.env.PI_WT_WORKTREE_TIMEOUT_MS = "1234"
    const env = await loadConfig(fakePi, dir)
    assert.equal(env.mergePrompt, true)
    assert.equal(env.reap, false)
    assert.equal(env.createTimeoutMs, 1234)
  } finally {
    for (const k of ["PI_WT_WORKTREE_MERGE_PROMPT", "PI_WT_WORKTREE_REAP", "PI_WT_WORKTREE_TIMEOUT_MS"]) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test("pendingWork counts commits ahead of base and uncommitted files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-test-"))
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    writeFileSync(join(dir, "a.txt"), "one\n")
    git("add", "-A")
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init")
    git("checkout", "-q", "-b", "work")

    const clean = worktreeState(dir)
    assert.deepEqual(await pendingWork(fakePi, clean), { commits: 0, files: 0 })
    assert.equal(hasWork(await pendingWork(fakePi, clean)), false)

    writeFileSync(join(dir, "a.txt"), "two\n")
    assert.deepEqual(await pendingWork(fakePi, clean), { commits: 0, files: 1 })

    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-am", "change")
    assert.deepEqual(await pendingWork(fakePi, clean), { commits: 1, files: 0 })
    assert.equal(hasWork(await pendingWork(fakePi, clean)), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("parseStatus keeps renames from eating the next entry", () => {
  // -z framing: "XY path\0", a rename adds its source path as its own record
  const raw = "?? hook.txt\0 M a.txt\0R  new.txt\0old.txt\0"
  assert.deepEqual(parseStatus(raw), [
    { code: "??", file: "hook.txt" },
    { code: " M", file: "a.txt" },
    { code: "R ", file: "new.txt" },
  ])
})

test("isBaseline covers a file and everything below a directory entry", () => {
  const st = worktreeState("/x")
  st.baseline = [".go", "mise.local.toml"]
  assert.equal(isBaseline(st, ".go"), true)
  assert.equal(isBaseline(st, ".go/pkg/mod/x"), true)
  assert.equal(isBaseline(st, ".gomod"), false)
  assert.equal(isBaseline(st, "mise.local.toml"), true)
  assert.equal(isBaseline(worktreeState("/x"), "anything"), false)
})

test("hook output present at creation does not count as work", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-baseline-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    writeFileSync(join(dir, "a.txt"), "one\n")
    git("add", "-A")
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init")

    // what a pre-start hook leaves behind in a project that does not gitignore it
    writeFileSync(join(dir, "pre-start.txt"), "marker\n")
    const st = worktreeState(dir)
    st.baseline = ["pre-start.txt"]
    assert.deepEqual(await pendingWork(fakePi, st), { commits: 0, files: 0 })
    assert.equal(hasWork(await pendingWork(fakePi, st)), false)

    // the agent's own new file still counts
    writeFileSync(join(dir, "hello.txt"), "hi\n")
    assert.deepEqual(await pendingWork(fakePi, st), { commits: 0, files: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("parseRemoveArgs accepts one branch and the force flags", () => {
  assert.deepEqual(parseRemoveArgs(""), { branch: undefined, force: false, forceDelete: false })
  assert.deepEqual(parseRemoveArgs(" pi/a "), { branch: "pi/a", force: false, forceDelete: false })
  assert.deepEqual(parseRemoveArgs("-f pi/a -D"), { branch: "pi/a", force: true, forceDelete: true })
  assert.throws(() => parseRemoveArgs("--bogus"))
  assert.throws(() => parseRemoveArgs("a b"))
})

test("refLabel names the role from git, not from the shape of the name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-refs-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    writeFileSync(join(dir, "a.txt"), "one\n")
    git("add", "-A")
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init")
    git("branch", "feature/lr/4.3.8.2")
    git("update-ref", "refs/remotes/origin/main", "HEAD")

    // a local branch with slashes must not be mistaken for a remote-tracking ref
    assert.equal(await refLabel(fakePi, dir, "feature/lr/4.3.8.2"), "local feature/lr/4.3.8.2")
    assert.equal(await refLabel(fakePi, dir, "origin/main"), "remote origin/main")
    assert.equal(await refLabel(fakePi, dir, "origin/main", false), "local origin/main")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("statusLine separates the local branch, its base and the local target", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-status-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    writeFileSync(join(dir, "a.txt"), "one\n")
    git("add", "-A")
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init")

    const st = worktreeState(dir)
    st.branch = "pi/20261115-130108-ysgo"
    st.base = "origin/main"
    st.baseIsRemote = true
    const line = await statusLine(fakePi, st)
    assert.match(line, /local pi\/20261115-130108-ysgo/)
    assert.match(line, /remote origin\/main/)
    assert.match(line, /local main/)

    const withWork = await statusLine(fakePi, st, { commits: 2, files: 1 })
    assert.match(withWork, /2 commits, 1 uncommitted file/)

    // zero-zero work must not append "nothing" to the footer status line
    const idle = await statusLine(fakePi, st, { commits: 0, files: 0 })
    assert.equal(idle.includes("nothing"), false)
    assert.equal(idle.includes("2 commits"), false)
    const unknown = await statusLine(fakePi, st, null)
    assert.equal(unknown.includes("nothing"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("buildSection states the role of the branch, the base and the target", () => {
  const st = worktreeState("/x")
  st.branch = "pi/1"
  st.base = "origin/main"
  st.baseIsRemote = true
  const section = buildSection(st)
  assert.match(section, /Local branch: pi\/1/)
  assert.match(section, /Base: origin\/main, a remote-tracking branch/)
  assert.match(section, /Merge target: main, a local branch/)

  st.baseIsRemote = false
  st.base = "feature/lr/4.3.8.2"
  st.target = "feature/lr/4.3.8.2"
  assert.match(buildSection(st), /Base: feature\/lr\/4\.3\.8\.2, a local branch/)
})

test("footerLines includes compaction and branch_summary usage", () => {
  // The footer's usageTotals must count every entry type the pi runtime emits;
  // sessions that were compacted otherwise show near-zero token counts.
  const entries = [
    { type: "message", message: { role: "assistant", usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } } } },
    { type: "compaction", usage: { input: 500, output: 200, cacheRead: 10, cacheWrite: 5, cost: { total: 0.01 } } },
    { type: "branch_summary", usage: { input: 300, output: 100, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } } },
  ]
  const ctx: any = {
    sessionManager: { getEntries: () => entries, getSessionName: () => undefined },
    model: { id: "m", provider: "p", reasoning: false },
    thinkingLevel: undefined,
    getContextUsage: () => ({ percent: 5.0, contextWindow: 100000, tokens: 5000 }),
  }
  const theme = { fg: (_: string, t: string) => t }
  const st: any = { path: "/wt", branch: "pi/1", base: "main", target: "main", pathSource: "test", createdAt: 0 }
  const lines = footerLines(240, theme, ctx, new Map(), st)
  const stats = lines[1] ?? ""
  assert.match(stats, /↑900/, `line2 should count input from all entry types: ${stats}`)
  assert.match(stats, /↓350/, `line2 should count output from all entry types: ${stats}`)
})

test("refreshHead follows the worktree's real HEAD, including detached", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-head-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    git("config", "user.email", "t@example.com")
    git("config", "user.name", "t")
    writeFileSync(join(dir, "a.txt"), "hi")
    git("add", ".")
    git("commit", "-qm", "init")
    git("checkout", "-qb", "other")
    const st = { path: dir, branch: "pi/created" } as WorktreeState
    await refreshHead(fakePi, st)
    assert.equal(st.head, "other", "footer should follow a branch switched inside the worktree")
    git("checkout", "-q", "--detach", "HEAD")
    await refreshHead(fakePi, st)
    assert.match(st.head ?? "", /^detached@[0-9a-f]+$/)
    assert.equal(st.branch, "pi/created", "the record identity must stay the created branch")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("footerLines prefers the live HEAD over the created branch name", () => {
  const ctx: any = {
    sessionManager: { getEntries: () => [], getSessionName: () => undefined },
    model: { id: "m", provider: "p", reasoning: false },
    thinkingLevel: undefined,
    getContextUsage: () => null,
  }
  const theme = { fg: (_: string, t: string) => t }
  const st: any = { path: "/tmp/x", branch: "pi/created", head: "other", base: "main", target: "main", pathSource: "t", createdAt: 0 }
  assert.match(footerLines(240, theme, ctx, new Map(), st)[0] ?? "", /\(other\)$/)
  st.head = undefined
  assert.match(footerLines(240, theme, ctx, new Map(), st)[0] ?? "", /\(pi\/created\)$/)
})

test("cachedConfig reads the config files once per session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-cachedcfg-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    mkdirSync(join(dir, ".pi"), { recursive: true })
    writeFileSync(join(dir, ".pi", "wt-worktree.json"), JSON.stringify({ mergePrompt: false }))
    const first = await cachedConfig(fakePi, dir)
    assert.equal(first.mergePrompt, false)
    // The first call is cached: removing the file must not change the answer.
    rmSync(join(dir, ".pi", "wt-worktree.json"))
    const second = await cachedConfig(fakePi, dir)
    assert.equal(second.mergePrompt, false, "cached config must not be re-read")
    // A different cwd gets its own snapshot, so the cache is not global.
    assert.notEqual(await cachedConfig(fakePi, "/nonexistent/other"), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("routedModelOf resolves the physical model of a virtual selection", () => {
  const ctx: any = {
    model: { id: "virtual", provider: "p", api: "pi-virtual", reasoning: true },
    thinkingLevel: "high",
    sessionManager: {
      getEntries: () => [
        { type: "message", message: { role: "assistant", model: "old-model", stopReason: "stop" } },
        { type: "message", message: { role: "assistant", model: "real-model", stopReason: "stop", thinkingLevel: "high" } },
        // a failed request keeps the virtual model on its message and must be skipped
        { type: "message", message: { role: "assistant", model: "virtual", stopReason: "error" } },
      ],
    },
  }
  assert.deepEqual(routedModelOf(ctx), { modelId: "real-model", thinkingLevel: "high" })

  // A physical model selection never routes, even when responses exist.
  const physical: any = { ...ctx, model: { id: "real-model", provider: "p", api: "anthropic-messages", reasoning: true } }
  assert.equal(routedModelOf(physical), null)

  // No successful response yet: nothing to show.
  const fresh: any = { ...ctx, sessionManager: { getEntries: () => [] } }
  assert.equal(routedModelOf(fresh), null)
})

test("footerLines shows the routed model annotation", () => {
  const ctx: any = {
    sessionManager: {
      getEntries: () => [
        { type: "message", message: { role: "assistant", model: "real-model", stopReason: "stop", thinkingLevel: "low" } },
      ],
      getSessionName: () => undefined,
    },
    model: { id: "virtual", provider: "p", api: "pi-virtual", reasoning: true },
    thinkingLevel: "high",
    getContextUsage: () => ({ percent: 1.0, contextWindow: 100000, tokens: 1000 }),
  }
  const theme = { fg: (_: string, t: string) => t }
  const st: any = { path: "/wt", branch: "pi/1", base: "main", target: "main", pathSource: "test", createdAt: 0 }
  const lines = footerLines(240, theme, ctx, new Map(), st)
  const stats = lines[1] ?? ""
  assert.match(stats, /→ real-model/, `routed model annotation absent: ${stats}`)

  const physical: any = { ...ctx, model: { ...ctx.model, api: "anthropic-messages" } }
  const plain = footerLines(240, theme, physical, new Map(), st)[1] ?? ""
  assert.equal(plain.includes("→"), false, `should not show arrow for a physical model: ${plain}`)
})

test("footerLines shows the thinking level the way the built-in footer does", () => {
  const theme = { fg: (_: string, t: string) => t }
  const st: any = { path: "/wt", branch: "pi/1", base: "main", target: "main", pathSource: "test", createdAt: 0 }
  const base: any = {
    sessionManager: { getEntries: () => [], getSessionName: () => undefined },
    model: { id: "m", provider: "p", reasoning: true },
    getContextUsage: () => ({ percent: 1.0, contextWindow: 100000, tokens: 1000 }),
  }
  const withLevel = footerLines(240, theme, { ...base, thinkingLevel: "high" }, new Map(), st)[1] ?? ""
  assert.match(withLevel, /m • high/)
  // built-in: state.thinkingLevel || "off" — a missing level is "thinking off"
  const missing = footerLines(240, theme, { ...base, thinkingLevel: undefined }, new Map(), st)[1] ?? ""
  assert.match(missing, /m • thinking off/)
  const off = footerLines(240, theme, { ...base, thinkingLevel: "off" }, new Map(), st)[1] ?? ""
  assert.match(off, /m • thinking off/)
  // a non-reasoning model shows no level at all
  const noReasoning = footerLines(240, theme, { ...base, model: { ...base.model, reasoning: false } }, new Map(), st)[1] ?? ""
  assert.equal(noReasoning.includes("•"), false, `non-reasoning model must not show a level: ${noReasoning}`)
})

test("footerPath shows the worktree and its branch, with ~ for home", () => {
  assert.equal(
    footerPath("/Users/t/.wt/repo-pi-1", "pi/1", null, "/Users/t"),
    "~/.wt/repo-pi-1 (pi/1)",
  )
  assert.equal(
    footerPath("/Users/t/.wt/repo-pi-1", "pi/1", "my task", "/Users/t"),
    "~/.wt/repo-pi-1 (pi/1) • my task",
  )
  // outside home stays absolute, and a sibling prefix is not mistaken for home
  assert.equal(footerPath("/opt/repo", "pi/1", null, "/Users/t"), "/opt/repo (pi/1)")
  assert.equal(footerPath("/Users/t2/repo", "pi/1", null, "/Users/t"), "/Users/t2/repo (pi/1)")
})

test("the merge lock is exclusive and freed on release", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-worktree-lock-"))
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: "pipe" })
  try {
    git("init", "-q", "-b", "main", ".")
    const first = await acquireMergeLock(fakePi, dir, "pi/a")
    assert.equal(first.ok, true)
    const second = await acquireMergeLock(fakePi, dir, "pi/b")
    assert.equal(second.ok, false)
    if (second.ok === false) assert.equal(second.holder?.branch, "pi/a")
    if (first.ok) first.release()
    const third = await acquireMergeLock(fakePi, dir, "pi/b")
    assert.equal(third.ok, true)
    if (third.ok) third.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("unmanagedWorktrees lists worktrees without a pi-worktree record", () => {
  const porcelain = [
    "worktree /src/repo",
    "HEAD abc",
    "branch refs/heads/main",
    "",
    "worktree /src/.wt/repo-pi-1",
    "HEAD def",
    "branch refs/heads/pi/1",
    "",
    "worktree /src/.wt/hand-made",
    "HEAD ghi",
    "branch refs/heads/experiment",
    "",
    "worktree /src/.wt/detached",
    "HEAD jkl",
    "detached",
    "",
  ].join("\n")
  const un = unmanagedWorktrees(porcelain, new Set(["pi/1"]))
  assert.deepEqual(
    un.map((e) => [e.branch, e.path]),
    [
      ["experiment", "/src/.wt/hand-made"],
      [null, "/src/.wt/detached"],
    ],
  )
})

test("the merge question returns when the pending work grows", () => {
  const empty = { commits: 0, files: 0 }
  const oneFile = { commits: 0, files: 1 }
  const twoFiles = { commits: 0, files: 2 }

  assert.equal(shouldOfferMerge(empty, null), false) // nothing to merge, stay quiet
  assert.equal(shouldOfferMerge(oneFile, null), true) // first offer
  assert.equal(shouldOfferMerge(oneFile, workSignature(oneFile)), false) // declined, same amount
  assert.equal(shouldOfferMerge(twoFiles, workSignature(oneFile)), true) // grew, ask again
  assert.equal(shouldOfferMerge(null, null), false)
})

test("pendingWork reports nothing for a missing worktree", async () => {
  const gone = worktreeState("/nonexistent/pi-worktree")
  assert.equal(await pendingWork(fakePi, gone), null)
  assert.equal(hasWork(null), false)
})

function worktreeState(path: string): WorktreeState {
  return {
    branch: "pi/test",
    path,
    base: "main",
    target: "main",
    pathSource: "test",
    createdAt: 0,
  }
}

// --- Reclaiming what dead sessions leave behind -------------------------------

test("reapDecision forgets a record whose worktree is already gone", () => {
  assert.equal(reapDecision({ exists: false, alive: true, work: { commits: 1, files: 1 } }), "drop-record")
  assert.equal(reapDecision({ exists: false, alive: false, work: null }), "drop-record")
})

test("reapDecision never touches a live session's worktree", () => {
  assert.equal(reapDecision({ exists: true, alive: true, work: { commits: 3, files: 2 } }), "none")
  assert.equal(reapDecision({ exists: true, alive: true, work: { commits: 0, files: 0 } }), "none")
})

test("reapDecision removes an abandoned worktree only when it holds nothing", () => {
  assert.equal(reapDecision({ exists: true, alive: false, work: { commits: 0, files: 0 } }), "remove-worktree")
  // Unreadable counts are treated as work: never delete on a guess.
  assert.equal(reapDecision({ exists: true, alive: false, work: null }), "keep")
  assert.equal(reapDecision({ exists: true, alive: false, work: { commits: 1, files: 0 } }), "keep")
  assert.equal(reapDecision({ exists: true, alive: false, work: { commits: 0, files: 2 } }), "keep")
})

test("sessionAlive trusts a same-host pid", () => {
  const st = { pid: 4242, host: "here", createdAt: 1_000, lastSeen: 2_000 }
  assert.equal(sessionAlive(st, { host: "here", now: 3_000, probe: () => true }), true)
  assert.equal(sessionAlive(st, { host: "here", now: 3_000, probe: () => false }), false)
})

test("sessionAlive cannot probe another host and assumes the session lives", () => {
  const st = { pid: 4242, host: "elsewhere", createdAt: 1_000, lastSeen: 2_000 }
  assert.equal(sessionAlive(st, { host: "here", now: 3_000, probe: () => false }), true)
})

test("sessionAlive treats a pid-less record and a stale one as gone", () => {
  const opts = { host: "here", now: 10_000, probe: () => true }
  // Written before 0.3.0: no pid, so nobody who is running now owns it.
  assert.equal(sessionAlive({ createdAt: 1_000 }, opts), false)
  // Live pid but untouched for longer than the cutoff: the pid was reused.
  assert.equal(sessionAlive({ pid: 1, host: "here", createdAt: 1_000, lastSeen: 2_000 }, { ...opts, staleAfterMs: 100 }), false)
  // Same record inside the cutoff: the probe decides.
  assert.equal(sessionAlive({ pid: 1, host: "here", createdAt: 9_000, lastSeen: 9_900 }, { ...opts, staleAfterMs: 100 }), true)
})

test("the default pid probe sees this process", () => {
  assert.equal(defaultPidProbe(process.pid), true)
})

test("describeReapEntries words a dry run differently from an applied pass", () => {
  const report = {
    entries: [
      { branch: "pi/a", path: "/x/a", action: "remove-worktree" as const, work: { commits: 0, files: 0 }, note: "empty" },
      { branch: "pi/b", path: "/x/b", action: "keep" as const, work: { commits: 2, files: 0 }, note: "2 commits" },
      { branch: "pi/c", path: "/x/c", action: "drop-record" as const, work: null, note: "directory gone" },
      { branch: "pi/d", path: "/x/d", action: "none" as const, work: null, note: "session alive" },
    ],
    removed: ["pi/a"],
    dropped: 1,
    orphanBranches: [],
    kept: ["pi/b"],
    failed: [],
  }
  assert.deepEqual(describeReapEntries(report, true), [
    "would remove  pi/a  (empty)",
    "kept  pi/b  (2 commits)",
    "forget record  pi/c  (directory gone)",
    "in use  pi/d  (session alive)",
  ])
  assert.equal(describeReapEntries(report, false)[0], "removed  pi/a  (empty)")
  assert.equal(describeReapEntries(report, false)[2], "forgot record  pi/c  (directory gone)")

  // /wt-clean drops live sessions by action, not by matching the rendered text
  const withoutLive = describeReapEntries(report, true, { skipActions: ["none"] })
  assert.equal(withoutLive.some((l) => l.includes("pi/d")), false)
  assert.equal(withoutLive.length, 3)
})
