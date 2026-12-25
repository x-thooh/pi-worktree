# pi-worktree

A [Pi](https://pi.dev) extension that puts every session's work in its own
git worktree created by [wt (worktrunk)](https://worktrunk.dev), and merges it
back when the task is done.

```
startup ──► reap: forget records whose worktree is gone, remove abandoned
            worktrees that hold nothing, keep the ones that hold work
            │
            ▼
        wt switch --create pi/<stamp> --base <upstream> --path <template>
            │  (project hooks from .config/wt.toml run here: copy-local, mise trust,
            │   go-cache, codegraph …)
            ▼
        agent works inside <repo parent>/.wt/<repo>-<branch>
            ▼
task settles ──► has work?  ── no ──► stay quiet, worktree kept
                    │ yes
                    ▼
                 wt merge <branch> <target>   (squash + rebase + fast-forward + remove)

quit ───────► has work?  ── no ──► wt remove, record forgotten
                    │ yes ──► record kept, next startup reports it as abandoned
```

The main checkout stays untouched, so a parallel session, an IDE build, or
`git status` you ran five minutes ago is never disturbed.

## Install

```bash
pi install git:github.com/x-thooh/pi-worktree@v0.4.0   # pinned
pi install git:github.com/x-thooh/pi-worktree         # track main
```

Requirements: `wt` (worktrunk) >= 0.81 on `PATH`, and a git repo. Without `wt`
the extension disables itself with a single warning and never blocks a session.

Pi clones git packages over `https://github.com/…`. If that endpoint is not
reachable from your network, map GitHub to SSH once — the package then installs
and updates over SSH with no proxy:

```gitconfig
[url "git@github.com:"]
    insteadOf = https://github.com/
```

## Commands

| Command | Effect |
| --- | --- |
| `/wt-status` | Local branch, worktree path, base ref, merge target, pending work |
| `/wt-diff` | Branch ahead/behind its target, files changed vs base, uncommitted work, target vs upstream |
| `/wt-merge` | Merge the worktree branch back into its target branch now |
| `/wt-new [branch]` | Create a worktree for this session now (default branch `pi/<stamp>`); refuses when this session already holds one |
| `/wt-rm [branch] [-f] [-D]` | Remove a worktree (default: this session's); `-f` forces a dirty one, `-D` deletes an unmerged branch |
| `/wt-clean` | List leftover worktrees with a verdict each; `--apply` reclaims them |

## Reading the status

The footer's first line names the session's worktree, not the checkout Pi was
launched from — Pi's built-in footer reads both the path and the branch from the
launch cwd, which never changes after the worktree is created:

```text
~/.wt/pi-worktree-pi-20261115-130108-ysgo (pi/20261115-130108-ysgo)
```

The parenthesised branch is the worktree's real HEAD, refreshed at each status
update: after `git checkout other` inside the worktree the footer shows `(other)`,
and a detached HEAD shows `(detached@<sha>)`. `branch` in the record stays the
created `pi/<stamp>` branch, so `/wt-merge` always merges the branch the
extension created. The system prompt's `<cwd>` section is set to the worktree
path as well; Pi's own process cwd and tool defaults stay at the launch checkout
(Pi cannot change them), which is why the injected section asks for absolute paths.

The token stats, model and extension-status lines below it are unchanged. When a
session has no worktree (not a repo, or Pi started inside a linked worktree) the
built-in footer stays in place.

Every ref is labelled with its role, because three different branches are in play:

```
wt · local pi/20261115-130108-ysgo ← remote origin/master → local master 2 commits, 1 uncommitted file
```

| Label | Meaning |
| --- | --- |
| `local <branch>` | the throwaway branch created for this session; it has no upstream and is deleted after the merge |
| `← remote <ref>` | the remote-tracking base the branch was cut from, used only as a diff base |
| `→ local <target>` | the local branch `wt merge` fast-forwards |

The role comes from git (`git rev-parse --verify refs/remotes/<ref>`), not from the
shape of the name, so a local branch like `feature/lr/4.3.8.2` is still reported as
local. `/wt-status` prints one field per line; the same wording appears in the
creation notice, the merge dialog, and the system-prompt section that keeps the
agent inside the worktree.

## Worktree directory

Resolution order — first match wins:

| # | Source | Example |
| --- | --- | --- |
| 1 | env `PI_WT_WORKTREE_PATH` | `../wt/{{ branch \| sanitize }}` |
| 2 | `<repo>/.pi/wt-worktree.json` → `worktreePath` | `"{{ repo_parent }}/.wt/{{ repo }}-{{ branch \| sanitize }}"` |
| 3 | `~/.pi/agent/wt-worktree.json` → `worktreePath` | same |
| 4 | built-in default | `{{ repo_parent }}/.wt/{{ repo }}-{{ branch \| sanitize }}` |

`<repo>` is the primary worktree — the directory that holds `.git` — so the
default puts worktrees beside it, in a shared `.wt/` directory
(`/src/marketing` → `/src/.wt/marketing-pi-20261115-130108-ysgo`), even when the
session starts from a linked worktree. Keeping them out of the checkout means
`git status`, IDE indexing and repo-wide scans never see them, and cleanup is one
`rm -rf`. Relative templates resolve against the current directory. Template
variables:

| Variable | Value |
| --- | --- |
| `{{ repo_path }}` / `{{ primary_worktree_path }}` | absolute path of the primary worktree |
| `{{ repo_parent }}` / `{{ primary_worktree_parent }}` | its parent directory |
| `{{ repo }}` | its directory name |
| `{{ branch }}` | full branch name, e.g. `pi/20261115-130108-ysgo` |
| `{{ branch \| sanitize }}` | filesystem-safe form, e.g. `pi-20261115-130108-ysgo` |
| `{{ branch_sanitized }}` | same as the filter above |

Config files may be flat or wrapped in `wtWorktree`:

```json
{
  "worktreePath": "{{ repo_parent }}/.wt/{{ repo }}-{{ branch | sanitize }}",
  "hooks": true,
  "mergePrompt": true,
  "reap": true,
  "createTimeoutMs": 900000
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `worktreePath` | `{{ repo_parent }}/.wt/{{ repo }}-{{ branch \| sanitize }}` | directory template |
| `hooks` | `true` | run `<repo>/.config/wt.toml` project hooks during creation |
| `mergePrompt` | `true` | ask once when the agent settles |
| `reap` | `true` | reclaim worktrees left behind by dead sessions |
| `createTimeoutMs` | `900000` | budget for `wt switch`; project hooks can copy gigabytes |

Env overrides: `PI_WT_WORKTREE_PATH`, `PI_WT_WORKTREE_HOOKS` (`0`/`false`),
`PI_WT_WORKTREE_MERGE_PROMPT`, `PI_WT_WORKTREE_REAP`, `PI_WT_WORKTREE_TIMEOUT_MS`.

## Leftover worktrees

A session can end without a merge — quit, Ctrl-C, crash. The record it leaves in
`<git-common-dir>/pi-worktree/` carries the owning PID, host, and last-touched
time, and every startup reaps on four rules:

| Situation | Action |
| --- | --- |
| The worktree directory is gone | forget the record, `git worktree prune`; `git branch -d` the branch, which keeps it if it has unmerged commits |
| The owning session is alive | nothing — never touch a running session |
| The session is gone and the worktree is empty | `wt remove` it |
| The session is gone but the worktree has commits or files | keep it, warn with the branch names, never auto-merge |

A PID is only probed on the same host; a record from another machine is assumed
live. A record untouched for seven days counts as dead even if its PID was
recycled by an unrelated process. Quitting reclaims an empty worktree
immediately, which is the common case; anything holding work is left for you.

`/wt-clean` runs the same pass on demand and prints one line per record
(`would remove`, `kept`, `forget record`, `in use`); it changes nothing until you
pass `--apply`.

Nothing in the reap path passes `--force` or `--force-delete`. `wt remove` and
`git branch -d` both refuse a dirty or unmerged branch on their own, so a probe
that is wrong still cannot throw work away — it can only fail to clean up.

## Project hooks (`wt.toml`)

Creation goes through plain `wt switch --create … -y`, so the project's
`.config/wt.toml` hooks run exactly as they do for a manual switch:

| Phase | Runs |
| --- | --- |
| `pre-switch` | before the worktree exists |
| `pre-start` | after the worktree lands, blocking |
| `post-switch`, `post-start` | spawned in the background by wt |

Before creating, the extension reads `wt hook show --format json` and reports
which hooks will run and how many still need approval. Unapproved project hooks
are approved by `-y` (the same as answering "yes" to wt's prompt); set
`"hooks": false` to keep a project's hooks out of agent-run creation entirely.

## When it asks to merge

Only when the worktree actually carries work:

- commits ahead of the base ref (`git rev-list --count <base>..HEAD`), or
- uncommitted changes (`git status --porcelain`)

An empty worktree stays put, silently, with a one-line notification — no
dialog. The prompt runs `wt merge --branch <branch> <target>`: squash, rebase,
fast-forward the target, remove the worktree (and its branch). Declining keeps
everything; `/wt-merge` asks again on demand.

Untracked files that the project hooks produced before the agent started are
not counted as work, and the question returns as soon as the pending work grows.

Note that `wt merge` stages everything by default, hook output included, so
gitignore the files your hooks create (`.go`, `.codegraph`, local config) — that
is what the marketing repo's `.gitignore` does.

## Behaviour details

- **One worktree per Pi session.** State lives in
  `<git-common-dir>/pi-worktree/<session-id>.json`, so `/reload` re-attaches
  instead of creating a duplicate, and two sessions in one repo keep separate
  records.
- **No nesting.** If Pi starts inside a linked worktree, no second worktree is
  created.
- **Only on startup.** `reload`, `new`, `resume`, and `fork` re-attach to the
  persisted worktree; only a real quit reclaims, so a handover never loses the
  worktree.
- **Fail open.** Any extension error is logged and the session continues.

## Development

```bash
npm install
npm run typecheck && npm test
pi -e .        # load the local package for one session
python3 tests/e2e_rpc.py                 # drive a real Pi over RPC (spends tokens)
PI_WT_E2E_INSTALLED=1 python3 tests/e2e_rpc.py   # same, against the installed package
```

`tests/e2e_rpc.py` covers what the unit tests cannot: worktree creation with the
project hook, the footer status, the dialog appearing only when work exists, and
`/wt-merge` merging back and removing the worktree.

CI runs the type check and the tests on Node 22.19 and 24 (`.github/workflows/ci.yml`).
Node 22.19 is the floor because the pi 1.5.2 host types declare `>=22.19.0`; below
it npm silently resolves an older pi release and the type check fails on API
that does not exist there.

## License

MIT
