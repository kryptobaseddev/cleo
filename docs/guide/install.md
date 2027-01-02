# Installing CLEO

CLEO is the AI-native development orchestration platform by Cleocode.

## Requirements

- **Node.js >= 24.16.0** (required for SQLite 3.53.0+ WAL-reset support)
- **git** (required for worktree and version-control features)
- **npm** (ships with Node.js) or **pnpm**

## One-liner (macOS / Linux)

```sh
curl -fsSL https://raw.githubusercontent.com/kryptobaseddev/cleo/main/scripts/install.sh | sh
```

The installer:
1. Detects your OS and architecture
2. Verifies Node.js >= 24.16.0 (prints install hints if missing)
3. Runs `npm install -g @cleocode/cleo`
4. Verifies `cleo --version`
5. On first install, hands off to `cleo` (the TUI setup wizard)

### Options

Pass options after `--` when piping, or as arguments when running locally:

```sh
# Preview what the installer would do — no changes made
sh scripts/install.sh --dry-run

# Auto-install Node via fnm if missing or too old
sh scripts/install.sh --with-node

# Use pnpm global install instead of npm
sh scripts/install.sh --pnpm

# Pin a specific version
sh scripts/install.sh --version 2026.5.126

# Skip the wizard hand-off (useful in CI)
sh scripts/install.sh --skip-wizard
```

## Windows (PowerShell)

Open PowerShell 5.1+ or PowerShell 7+ (as your user — no administrator required in most cases):

```powershell
iwr -useb https://raw.githubusercontent.com/kryptobaseddev/cleo/main/scripts/install.ps1 | iex
```

Or run locally:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 [options]
```

Options mirror the shell installer: `-DryRun`, `-WithNode`, `-UsePnpm`, `-SkipWizard`, `-Version`.

### Windows TUI support

- **Windows Terminal 1.11+** or **VS Code integrated terminal** — full TUI support
- **Legacy cmd.exe / ConHost** — best-effort (may show rendering artifacts)
- **WSL2 (Ubuntu)** — recommended for the richest experience (use the Linux one-liner above)

## npm / pnpm (direct — all platforms)

If you already have Node >= 24.16.0:

```sh
# npm
npm install -g @cleocode/cleo

# pnpm
pnpm add -g @cleocode/cleo

# Verify
cleo --version
```

## Upgrading

Re-run any of the above commands. The installer is idempotent — re-running upgrades in place.

## After installing

```sh
cleo          # open the TUI (first run launches the setup wizard)
cleo --help   # command reference
cleo login    # sign in to Cleo Nexus or connect an LLM provider
```

## Background maintenance (the steward)

`cleo init` and `cleo upgrade` install one scheduler unit per machine that runs
`cleo maintain` every six hours. That pass checks that every registered
project's store can be read and is at its current schema, and changes no
memory. Consolidating BRAIN memory is separate and on request only:
`cleo maintain --consolidate` says what it would change, and `--yes` starts it.
`cleo doctor` names a pass that failed, never ran or could not read some
projects. The unit pins the absolute path of the node
binary and of the CLEO CLI that ran the init or upgrade, so a node switch
(nvm, fnm) or a moved global install cannot break it through `PATH`: re-run
`cleo upgrade` (or `cleo maintain --install-unit`) after switching node and the
unit is re-pinned. Both commands report the outcome in `stewardUnit`.

| Platform | Unit |
|----------|------|
| macOS | LaunchAgent `~/Library/LaunchAgents/io.cleocode.maintain.plist` (`gui/<uid>`) |
| Linux / WSL | systemd user units `~/.config/systemd/user/cleo-maintain.service` and `cleo-maintain.timer` |
| Windows | none installed; create the task by hand (below) |

The unit is installed or re-pinned only by a global install (the CLI package
under `npm root -g`, `pnpm root -g`, the running node's own
`<prefix>/lib/node_modules` as with Homebrew, nvm, mise or fnm, or Volta's
package dir; never inside the CLEO worktrees dir or a CLEO source checkout)
running with your real `HOME`. A source checkout, a worktree build or a sandbox
`HOME` reports `skipped` and leaves the machine's unit alone; so do a CI job
(`CI=true`) and `CLEO_STEWARD_UNIT_DISABLE=1`. Every refusal is recorded with
its reason: when a real install was refused (sandbox `HOME`, an off switch) and
no unit is installed, `cleo briefing` shows `W_STEWARD_UNIT not-installed`; a dev
checkout's refusal stays quiet. A machine where the unit cannot be installed
(no systemd user manager, a failed `launchctl bootstrap`, Windows) is recorded,
and `cleo briefing` shows a `W_STEWARD_UNIT` line with the fix; `W_STEWARD_UNIT stale-path` means the pinned node or CLI no longer exists
(a pruned node version, a replaced install): run `cleo upgrade` again.
`maintain.log` is rotated to `maintain.log.1` past 5 MB.

**Uninstall:** `cleo maintain --uninstall-unit` unloads and removes the unit and
records the opt-out, so later `cleo init` and `cleo upgrade` runs leave it off.
`cleo maintain --install-unit` installs it again.

**Windows (Task Scheduler):** in PowerShell, with the paths `cleo upgrade`
reports in `stewardUnit.nodePath` and `stewardUnit.cliPath`:

```powershell
schtasks /Create /TN "CLEO\maintain" /SC HOURLY /MO 6 /TR "\"<nodePath>\" \"<cliPath>\" maintain" /F
# after upgrading node or cleo, run the same command again to re-pin the paths
schtasks /Delete /TN "CLEO\maintain" /F   # uninstall
```

## Troubleshooting

### `cleo: command not found` after install

Your npm global bin directory is not in `PATH`. Find it:

```sh
echo "$(npm prefix -g)/bin"   # on Windows: npm prefix -g
```

Add the output to your shell's `PATH` in `~/.bashrc` / `~/.zshrc`:

```sh
export PATH="$(npm prefix -g)/bin:$PATH"
```

Open a new terminal and retry.

### Permission denied during install

Use a Node version manager to avoid permission issues entirely:

```sh
# fnm (all platforms, recommended)
curl -fsSL https://fnm.vercel.app/install | sh
fnm install 24.16.0
fnm use 24.16.0
# Then re-run the installer
```

Or fix the npm global prefix (permanent fix, no sudo):

```sh
mkdir -p "$HOME/.npm-global"
npm config set prefix "$HOME/.npm-global"
export PATH="$HOME/.npm-global/bin:$PATH"   # add to ~/.bashrc or ~/.zshrc
```

### Node version too old

```sh
node --version   # must be >= 24.16.0
```

Use fnm, nvm, or your platform package manager to upgrade.

---

> **Note**: This installer NEVER enables or starts the systemd daemon.
> Daemon lifecycle is managed by the CLEO postinstall hook per internal policy.
