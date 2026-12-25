# Changelog

## [Unreleased]

- New `/wt-new [branch]`: create a worktree for the current session on demand,
  with the same base, path template, hooks and record as startup creation.
- New `/wt-rm [branch] [-f] [-D]`: remove this session's worktree (or the named
  branch) and clear its record; `-f`/`-D` pass `--force`/`--force-delete` to
  `wt remove` when you explicitly ask for them.
- The footer's `(...)` branch now follows the worktree's real HEAD (refreshed on
  each status update; detached HEAD renders as `detached@<sha>`). The record's
  `branch` stays the created branch, so `/wt-merge` never merges a branch the
  extension did not create.
- `before_agent_start` sets `systemPromptOptions.cwd` to the worktree path, so
  the prompt's `<cwd>` section no longer names the launch checkout. Tools keep
  Pi's session cwd, so the injected section still asks for absolute paths.

## [0.5.0]

- The footer's first line now names the session's worktree and its branch instead
  of the launch checkout, which never changes. Token stats, model and extension
  statuses are unchanged; without a worktree the built-in footer stays.
- `mergePrompt` is honoured: `false` (config or `PI_WT_WORKTREE_MERGE_PROMPT=0`)
  keeps the worktree and status line but never asks to merge.
- Merging takes a repo-wide lock (`<git-common-dir>/pi-worktree/merge.lock`) so
  two sessions cannot fast-forward the same target at once; a dead holder's lock
  is taken over, and the warning names the branch and PID that hold it.
- A failed `wt merge` now lists the conflicted files and what to do next instead
  of only repeating wt's first error line.
- The merge dialog warns when the local target is behind its upstream (already
  fetched refs only, no network fetch).
- New `/wt-diff`: branch ahead/behind its target, files changed vs base,
  uncommitted work, and target vs upstream.
- `/wt-clean` also lists worktrees git knows about that no pi-worktree record
  owns; they are listed only, never removed.
- Git layout lookups (git dir, common dir, primary worktree) are cached per cwd
  for the session instead of re-running `git rev-parse` on every status refresh.
- Config hardening: the user/project config files are read once per call, and a
  non-positive `createTimeoutMs` is ignored instead of passed to `pi.exec`.
- The config snapshot is cached per session, so a settling agent no longer re-reads
  the config files every turn.
- The footer's token totals now count `compaction` and `branch_summary` usage
  entries, so compacted sessions no longer show near-zero stats.
- The footer mirrors the built-in routing annotation (`→ <model>`) for
  virtual-model sessions, derived from the latest successful response.
- The footer renders a missing thinking level as "thinking off", matching the
  built-in footer.
- Footer takeover state (installed flag, tui handle, git-layout cache) is
  per-extension-instance instead of module-global, so two instances in one
  process cannot restore or keep each other's footer.
- The idle status line no longer appends "nothing" for a zero-zero work count.
- `/wt-clean` filters live-session records in the data layer by action, not by
  matching the rendered "in use" prefix.

## [0.4.0]

Breaking, for the default directory only — set `worktreePath` explicitly to keep
the old location.

- The default worktree directory moved out of the checkout:
  `{{ repo_path }}/.worktrees/{{ branch | sanitize }}` →
  `{{ repo_parent }}/.wt/{{ repo }}-{{ branch | sanitize }}`. Worktrees are now
  siblings of the repo, so `git status`, IDE indexing, repo-wide scans and any
  "exclude .worktrees" rule are no longer involved, and cleaning up is one
  `rm -rf .wt`. Existing worktrees keep working: records carry absolute paths, so
  the reap pass still finds and reclaims them where they are.
- New template variables `{{ repo_parent }}` / `{{ primary_worktree_parent }}`.
- Templates are now always resolved and normalized, so `{{ repo_path }}/../.wt/…`
  yields a clean absolute path instead of one containing `..`.
- New `/wt-clean` command: runs the reap pass on demand and prints one line per
  record (`would remove`, `kept`, `forget record`, `in use`). It is a dry run
  until you pass `--apply`.

## [0.3.0]

- Reap worktrees left behind by sessions that ended without a merge. Every
  startup now walks the records under `<git-common-dir>/pi-worktree/` and:
  forgets records whose directory is gone (plus `git worktree prune`), removes
  abandoned worktrees that hold no commits and no uncommitted files, and keeps —
  with a warning naming the branches — anything that holds work.
- Records now carry the owning PID, host, and last-touched time, so a live
  session is never disturbed: a PID is probed with signal 0 on the same host, a
  record from another machine is assumed live, and a record untouched for seven
  days counts as dead even if its PID was recycled.
- Quitting the session reclaims an empty worktree immediately instead of leaving
  it for the next startup. `reload`/`new`/`resume`/`fork` still hand the worktree
  over untouched.
- Records written before this version have no PID, so the first startup after
  upgrading clears the leftovers they describe — the exact case this fixes.
- New `reap` setting (default `true`, env `PI_WT_WORKTREE_REAP`) to turn the
  automatic cleanup off.
- Safety: no reap path passes `--force` or `--force-delete`. `wt remove` and
  `git branch -d` refuse a dirty worktree or an unmerged branch by themselves, so
  a wrong liveness probe can only fail to clean up, never discard work.

## [0.2.0]

- Label every ref with its role: `local <branch>` for the session branch,
  `remote <ref>` for the remote-tracking base, `local <target>` for the branch
  that gets fast-forwarded. The role is read from git, not guessed from the name
  (`feature/lr/4.3.8.2` stays local).
- Publish a footer status entry while a worktree is active, refreshed with the
  pending work at each settle.
- `/wt-status` prints one field per line instead of a single sentence.
- Fix: the merge question was asked at most once per session, so a session whose
  first turn changed nothing never asked again. It now tracks the amount already
  offered and asks again once that amount grows.
- Fix: untracked files created by project hooks before the agent started (copied
  local config, warm caches, marker files) no longer count as work, so a project
  that does not gitignore its hook output no longer gets a merge dialog after an
  empty task.

## [0.1.0]

Initial release, extracted from a local Pi extension into a package.

- Create an isolated worktree per Pi session with `wt switch --create`.
- Worktree directory defaults to `<primary worktree>/.worktrees/<branch>`, configurable
  by env `PI_WT_WORKTREE_PATH`, `<repo>/.pi/wt-worktree.json`, or
  `~/.pi/agent/wt-worktree.json` (template variables `{{ repo_path }}`,
  `{{ branch }}`, `{{ branch | sanitize }}`).
- Project hooks from `<repo>/.config/wt.toml` now run during creation instead of
  being skipped with `--no-hooks`; the pre-create notice lists them and flags
  unapproved ones.
- The merge prompt is skipped when the worktree carries no commits and no
  uncommitted files.
- Per-session state under `<git-common-dir>/pi-worktree/`, so `/reload` re-attaches
  and concurrent sessions do not clobber each other.
- No nested worktree when Pi starts inside a linked worktree.
