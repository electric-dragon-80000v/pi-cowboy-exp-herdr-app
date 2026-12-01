# Expererimental Herdr App plugin for pi-cowboy

## DISCLAIMER: This plugin is for demonstration purposes only it is not going to be maintained or supported

A standalone [pi-cowboy](https://github.com/electric-dragon-80000v/pi-cowboy) plugin that runs subagents in Herdr App terminals.

Herdr App runs pi inside a herdr-core (`hc`) terminal: `HC_TERMINAL_ID` is set and `HERDR_ENV` is not. Herdr-core runs the terminals; Herdr App's window arranges them in spaces. This plugin registers `herdr-core` as a multiplexer of its own: terminals over the `hc` CLI, and their spaces over the `herdr-app` CLI.

## Install

From this repository, install the source directory with Pi:

```sh
pi install .
```

## Detection

A process is hosted by herdr-core when `HC_TERMINAL_ID` is non-empty and `HERDR_ENV` is not `1`.

Only one multiplexer drives a session, and herdr always wins. Pi-cowboy asks its built-in `herdr` first, and this plugin also declines whenever `HERDR_ENV=1`: a herdr session opened inside a Herdr App terminal carries both marks, and its children must stay filed under the herdr pane rather than under the desktop terminal beneath it. Naming `herdr-core` in `multiplexer` cannot override that.

## Behavior

- **Spaces.** A spawn with a worktree gets that checkout's own space, as the TUI gives it a workspace: the space already showing the folder, or a new one named for the branch (`herdr-app do space.new --name <branch> --folder <checkout> --focus false`). The window starts that space's terminal itself — the machine's own shell, never an argv this plugin picks — so the agent's terminal sits beside the chat that spawned it instead of beneath it. Spot 1 takes the space's root terminal while no agent lives in the space, and renames its tab `🐄 <title>`; a second agent in the same checkout takes a tab of its own, and a spawn without a worktree joins the space its chat is shown in. Spaces are matched by folder, so renaming one changes nothing.
- **Launch.** Herdr starts the terminal with the account's own login shell — `$SHELL -l`, the shell a Herdr App terminal opens, with no rc-narrowing flags — in the spawn's worktree, and the harness's kind is typed into it, as for herdr panes. Worktree creation, harness selection and readiness go through pi-cowboy's normal spawn path.
- **Labels.** `cowboy=1`, `cowboy.agent=<branch>`, `cowboy.checkout`, `cowboy.repo`, written with `hc label` onto the terminal Herdr created; Herdr's own `herdr.space` and `herdr.tab` labels stay. Ownership requires both the terminal address and the agent label to match.
- **Status.** Read from the agent's OSC 7501 reports via `hc get`. A harness that reports nothing reads as `unknown`.
- **Steering.** Refused while the shell is in front, while the agent reports no status (an approval dialog cannot be ruled out), and while it reports `blocked`. Sends for `idle` and `working` are guarded by `hc send --if`. The send's own result is read too: a message hc typed into a program that never then reported `working` gets the TUI's repair — one more Enter, never at a shell prompt, a statusless program or an approval dialog — and the program's own `working` report decides between submitted and not submitted, naming the status and turn, so text left sitting in a composer is never passed off as delivered. A steer into an agent already `working` joins the turn in flight, where no transition is expected.
- **OpenCode.** opencode reports no OSC 7501 status, so the agent surface refuses every message into it. The plugin derives `opencode-herdr-core` for that harness: opencode's own launch, with a steer that pastes the message and its Enter into the process holding the terminal's foreground and lets the multiplexer re-check that pid as it writes — the delivery Freebuff's harness uses, and one that needs no status because nothing is guessed from one. Name it as the harness (`opencode-herdr-core`, configured in `[harness.opencode-herdr-core]`); the plain `opencode` harness keeps refusing, as it should.
- **Focus.** The placement's tab, as the TUI focuses the tab an agent lives in: `herdr-app do tab.select --id <tab>`. A placement started with no window to place it has no tab, so `herdr-app do agent.focus --terminal <id>` shows it beneath its parent.
- **Cleanup.** Only the terminal the attempt started, still carrying its label, is killed, and only after `hc` reports it `finished`. The checkout's space is closed with the association, and the worktree is removed only once that terminal is gone and no other live cowboy terminal works in it. A terminal that survives the kill keeps its worktree and its space, and the release reports failure. Pi-cowboy's worktree retention rules apply unchanged.

## Limitations

- **A space needs the running window.** With no window, `hc run` still starts the terminal, filed under the chat as a sub-agent: it runs and is steerable, but it has no space of its own. A window that is closed places nothing; a window that appears later shows only what it is told about.

- **`HC_*` environment entries are not reserved.** Pi-cowboy reserves `HC_` for `harness.<id>.env` entries in the multiplexer it ships itself; a plugin cannot add a reserved prefix, so do not configure an `HC_*` entry. One named `HC_TERMINAL_ID` would point the child at a terminal other than the chat that spawned it.
- **A statusless program is not a cleanup refusal.** Pi-cowboy's recovered-cleanup gate treats a pane reporting no status as settled. The runtime reads such a program as `unknown`, so a recovered agent whose program reports no OSC 7501 status is removable rather than refused. Do not force cleanup of an agent you believe is still working.
- **Steering needs OSC 7501 status.** Pi 1.6.0 reports it. Claude Code and Codex do not unless configured to, so steering them is refused rather than guessed. OpenCode is the exception above: its own variant pastes instead of asking.
- **Start budget.** `start` waits up to 15 s for the agent to take the foreground. A harness that takes longer can be observed as already exited.
- **Cleanup order.** Release kills the terminal before removing the worktree. If git then fails to remove the worktree, it is no longer discoverable through `hc` labels, though `git worktree list` still shows it.
- **The placement shell is the machine's own.** Pi-cowboy's launchers are POSIX shell functions read back with `typeset -f`, so a shell that is not bash- or zsh-like (fish, nu) cannot take them. The built-in herdr multiplexer has the same constraint; neither chooses a shell for the user.
- **Sibling detection** counts only cowboy-labelled terminals, by their launch cwd.

## Development

```sh
pnpm run typecheck      # tsc6 --noEmit
pnpm test               # vitest run
pnpm run lint           # oxlint
pnpm run format:check   # prettier
pnpm run build          # plugin.js
```

`test/hc-host.test.ts` drives the runtime against an in-memory `hc` (`test/helpers/hc-fake.ts`), pinning the command lines it issues and what it does with the answers. Nothing there talks to a real core or starts a real agent; the suite that did that lived in pi-cowboy's own step-integration harness, whose scaffolding is not part of this repository.
