# dsh-git-commit-panel

English · [中文](README.md)

A DSH web GUI plugin: when the git repository of the current conversation's directory has unstaged or untracked changes, a **Git commit** section appears at the bottom of the built-in session panel in the top-right corner. Its summary row shows the branch, how many changes are pending and the added/removed line totals (e.g. `⑂ main 6 changed +61 -5`); clicking it expands the commit form in place — write the message yourself or let AI draft it, then commit, or commit and push right away.

The rules, stated directly: the section appears only when the current conversation's directory has unstaged or untracked changes; AI drafts are Conventional Commits — the first line is a `type(scope): subject` (scope optional), the type drawn from feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert, with the type and scope in English and the subject under 72 characters; a message you write is committed without a format check. There are exactly two actions: commit, and commit and push.

![The commit section](assets/commit-panel.png)

## What it does

- **Appears only when it matters.** A clean work tree hides the whole section, title included, leaving no gap.
- **Lives inside the session panel.** It registers as a section of the built-in session panel (`conversation.session.panel.section`) and sorts last by default — below dsh-context's context section and any other section. It collapses and drags like the other sections. Collapsed, its summary uses the session panel's native row style (no pill background, radius or shadow); clicking the row opens the commit form inline in the same section instead of in a separate floating card.
- **Bound to the current conversation's workspace.** The section always belongs to the directory of the conversation whose panel hosts it: switch conversations and it follows; another conversation's or another registered workspace's changes never take its place. It stays hidden while that directory has no unstaged changes, is not a git repository, or is not a registered workspace.
- **Write the message, or let AI draft it.** `Generate with AI` drafts from the branch, the changed-file summary and diff excerpts using the deployment's default model (not the model your conversation has selected); an optional hint tells it the intent a diff cannot show.
- **An empty box is not an error.** Press `Commit` or `Commit & Push` with nothing typed and the message is drafted first, then committed.
- **Commits, or commits and pushes.** `Stage all changes before committing` decides whether the work tree is staged wholesale (including untracked files) or only what is already in the index; a missing upstream comes back as an actionable error.
- **Local and workspace-gated.** The browser cannot run git in an arbitrary directory, and the routes are reachable from this machine only.
- **Speaks both languages**, following the GUI locale, and follows the interface theme in light and dark alike.

## Install

Requires DeepSeek Harness `0.3.0-rc.1` or newer (0.3.x line) and `git` on the host `PATH`. It uses the built-in session panel's `conversation.session.panel.section` slot, which arrived in 0.3.0. That floor is the plugin's `engines.dsh` declaration, which DSH uses for its install-time compatibility check.

The plugin is not published to npm; it ships from GitHub only. **Take the prebuilt release asset** — it already carries the built artifacts, so nothing runs a build script on your machine:

```sh
dsh plugin --profile web add https://github.com/135ty/dsh-git-commit-panel/releases/latest/download/dsh-git-commit-panel.tgz
```

That URL always resolves to the newest release, so a new version needs no README edit.

You can also install straight from the GitHub source (downloads the whole repo and builds locally; needs Node.js 24+):

```sh
# unpinned: always the default branch
dsh plugin --profile web add github:135ty/dsh-git-commit-panel

# pinned to a tag or commit — prefer this when installing from source
dsh plugin --profile web add github:135ty/dsh-git-commit-panel#v0.1.3

# a local checkout (development: a link dependency, live after a rebuild and a reload)
dsh plugin --profile web add E:/path/to/dsh-git-commit-panel
```

Then restart `dsh web`.

> **Install it from `dsh web` / the CLI only.** The DSH Desktop client's install boundary accepts nothing but `name@x.y.z` from npm, so a GitHub-sourced plugin cannot be installed there — a limit of that client, not of this plugin.

### A GitHub-source install needs one build approval

All three GitHub-source forms above install **sources**, and pnpm will not run a dependency's `prepare` script until it is allowed, so the first `add` fails and prints the names that need a decision. Put both into that profile's `pnpm-workspace.yaml` and re-run `add`:

```yaml
allowBuilds:
  dsh-git-commit-panel: true   # this plugin's prepare: tsc + esbuild
  esbuild: true                # the esbuild prepare uses needs its platform binary
```

That is why the prebuilt asset is the recommended one: the tarball already carries a built `lib/`, so nothing runs a build script on the user's machine and the approval is not needed. Pin a source install with `#v0.1.3` or `#<sha>` — otherwise a later `push` can change what an installed plugin runs without telling anyone.

## Development and verification

```sh
npm install          # brings the @deepseek-ai/dsh-* declarations typecheck resolves against
npm run verify       # typecheck + build + artifact contract check
npm run build        # build only: client (esbuild) -> lib/client.js, host (tsc declarations + esbuild) -> lib/index.js
npm run pack:release # pack the prebuilt release tarball and print the upload commands and asset URL
```

`lib/` is a build artifact and is committed: a GitHub-source install loads fine even when the repository's build script never ran.

Both halves bundle every `@deepseek-ai/*` import away — the host half runs on `node:fs`/`node:path` alone and the browser half requires only `react`, which the harness provides — so nothing has to be resolved at install time.

The browser harnesses drive a real Chromium (`playwright-core` is a dev dependency) against a running GUI, so they need a tokenised base URL; their artifacts land in `artifacts/`:

```sh
node scripts/verify-panel.mjs <base-url-with-token> [expected unstaged count]
node scripts/verify-workspace.mjs <base-url-with-token> <conversation workspace>
node scripts/verify-theme.mjs <base-url-with-token> <workspace path>
node scripts/verify-generate.mjs <base-url-with-token>   # needs a working default model
node scripts/verify-failure.mjs [base-url]               # brings its own scratch DSH_HOME
```

Only `verify-generate.mjs` spends a real model call; `verify-failure.mjs` boots against a deliberately invalid key (`sk-invalid-key-for-failure-path-test`). No real credential lives in this repository.

`verify-pack.mjs` needs no GUI: it exercises only the npm-report reader `pack:release` depends on.

```sh
npm run verify:pack
```

## License

MIT.
