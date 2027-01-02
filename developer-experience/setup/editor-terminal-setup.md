---
title: macOS Developer Environment Setup
description: "A keyboard-driven macOS development environment: Ansible provisioning, a fast zsh and Starship setup, modern CLI replacements, and Git and SSH configuration that keeps work and personal identities apart."
date: 2026-03-06
lastVerified: 2027-01-02
tags: ["developer-experience", setup]
---
# macOS Developer Environment Setup

A keyboard-driven development environment for macOS that can be rebuilt from a repository instead of from memory. It is tuned for Apple Silicon and aims for a shell that starts in under 100ms.

> [!NOTE]
> This is an earlier iteration of my setup. [System Setup](./system-setup.md) is a newer version built on mise, and the [mac-setup](https://github.com/sujeet-pro/mac-setup) repository has since dropped Ansible. What follows still works as a reference for the shell, Git and SSH choices.

Three principles shape it:

1. **Declarative automation.** An Ansible playbook installs the tools and symlinks the configuration files, so a fresh machine needs one command after bootstrapping.
2. **Context separation.** Git's `includeIf` loads a different identity for `~/work/` and `~/personal/`; SSH config maps hosts to identity files.
3. **Modern CLI replacements.** `eza` for `ls`, `bat` for `cat`, `ripgrep` for `grep`, plus `fzf` for fuzzy search and `zoxide` for directory jumping.

```mermaid
flowchart TB
    subgraph "Bootstrap"
        A[Install Homebrew] --> B[Install Ansible]
        B --> C[Clone dot-files repo]
        C --> D[Run Ansible playbook]
    end

    subgraph "Ansible Roles"
        D --> E[homebrew role]
        D --> F[dotfiles role]
        E --> G[CLI tools + GUI apps]
        F --> H[Symlink configs]
        F --> I[VS Code extensions]
    end

    subgraph "Runtime"
        H --> J[.zshrc]
        H --> K[.gitconfig]
        H --> L[starship.toml]
        J --> M[Version managers]
        J --> N[Shell plugins]
        K --> O[Conditional includes]
    end
```

*Bootstrap flow: Homebrew → Ansible → tool installation + config symlinking. Runtime loads shell config, git profiles, and prompt.*

Paths below assume Apple Silicon and `/opt/homebrew`; on Intel, use `/usr/local`.

## Shell Configuration

The `.zshrc` is organised into numbered sections that load in dependency order: version managers before the tools that depend on them, plugins that hook the line editor last.

### PATH and Homebrew

```zsh title=".zshrc" collapse={1-8}
########################################
# ~/.zshrc - Sujeet's shell configuration
########################################

########################################
# 0. Early environment / Homebrew setup
########################################

# Static Homebrew paths (faster than eval "$(brew shellenv)")
export HOMEBREW_PREFIX="/opt/homebrew"
export HOMEBREW_CELLAR="/opt/homebrew/Cellar"
export HOMEBREW_REPOSITORY="/opt/homebrew"

export PATH="$HOME/.local/bin:$PATH"
export PATH="$HOMEBREW_PREFIX/bin:$HOMEBREW_PREFIX/sbin:$PATH"
export FPATH="$HOMEBREW_PREFIX/share/zsh/site-functions:$FPATH"
```

**Why static paths over `brew shellenv`**: `eval "$(brew shellenv)"` spawns a subprocess on every shell start. The cost is small on a current Homebrew (around 10ms in a quick test on Apple Silicon), but the paths never change, so there is no reason to keep asking.

### Version Managers

The config supports four language ecosystems via dedicated version managers:

| Language   | Manager | Root Directory | Init Mechanism                            |
| ---------- | ------- | -------------- | ----------------------------------------- |
| Go         | goenv   | `~/.goenv`     | `eval "$(goenv init -)"`                  |
| Python     | pyenv   | `~/.pyenv`     | `eval "$(pyenv init -)"`                  |
| Java (JVM) | SDKMAN  | `~/.sdkman`    | `source "$SDKMAN_DIR/bin/sdkman-init.sh"` |
| Node.js    | fnm     | `~/.fnm`       | `eval "$(fnm env --use-on-cd)"`           |

```zsh title=".zshrc" collapse={1-3, 8-10, 15-17, 22-24}
# --- Go (goenv) ---
export GOENV_ROOT="$HOME/.goenv"
export PATH="$GOENV_ROOT/bin:$PATH"
if command -v goenv &>/dev/null; then
  eval "$(goenv init -)"
fi

# --- Python (pyenv) ---
export PYENV_ROOT="$HOME/.pyenv"
export PATH="$PYENV_ROOT/bin:$PATH"
if command -v pyenv &>/dev/null; then
  eval "$(pyenv init -)"
fi

# --- Java (SDKMAN) ---
export SDKMAN_DIR="$HOME/.sdkman"
if [ -s "$SDKMAN_DIR/bin/sdkman-init.sh" ]; then
  source "$SDKMAN_DIR/bin/sdkman-init.sh"
fi

# --- Node.js (fnm) ---
export FNM_DIR="$HOME/.fnm"
if command -v fnm &>/dev/null; then
  eval "$(fnm env --use-on-cd)"
fi
```

The 100ms target is the part to check rather than believe: initialising SDKMAN and pyenv eagerly on every shell works against it. `time zsh -i -c exit` gives a quick measurement.

**Why fnm over nvm/Volta**: fnm (Fast Node Manager) is written in Rust and initializes in a few milliseconds, while sourcing nvm commonly adds hundreds of milliseconds to shell startup. The `--use-on-cd` flag auto-switches versions when entering directories with `.nvmrc` or `.node-version` files. nodejs.org lists fnm among its recommended installation methods (nvm is the default shown for macOS).

> **Migration note**: Volta was previously recommended here but has been unmaintained since November 2025. The Volta maintainers recommend migrating to mise. Existing Volta installations continue to work but won't receive updates for OS changes or ecosystem breakages.

### History Configuration

```zsh title=".zshrc"
export HISTFILE="$HOME/.zsh_history"
export HISTSIZE=100000
export SAVEHIST=100000

setopt EXTENDED_HISTORY        # Write format ':start:elapsed;command'
setopt SHARE_HISTORY           # Share across all sessions (implies INC_APPEND_HISTORY)
setopt HIST_EXPIRE_DUPS_FIRST  # Expire duplicates first when trimming
setopt HIST_IGNORE_ALL_DUPS    # Delete old duplicate when new is added
setopt HIST_FIND_NO_DUPS       # Don't show duplicates in search
setopt HIST_IGNORE_SPACE       # Don't record commands starting with space
setopt HIST_SAVE_NO_DUPS       # Don't write duplicates to file
setopt HIST_REDUCE_BLANKS      # Strip extra whitespace
setopt HIST_VERIFY             # Expand history before executing
```

**Why 100K entries**: Disk is cheap; losing a command you ran six months ago is expensive. The deduplication options (`HIST_IGNORE_ALL_DUPS`, `HIST_SAVE_NO_DUPS`, `HIST_FIND_NO_DUPS`) prevent bloat from repeated commands.

**Why `SHARE_HISTORY` alone**: It implicitly enables `INC_APPEND_HISTORY`. Setting both can cause conflicts. `EXTENDED_HISTORY` adds timestamps, enabling time-based search and forensics.

### Prefix-Based History Search

```zsh title=".zshrc"
bindkey '^[[A' history-beginning-search-backward   # Up arrow
bindkey '^[[B' history-beginning-search-forward    # Down arrow
```

Type `git co` then press Up—cycles through all history entries starting with `git co`. This is more useful than generic reverse search for common prefixes.

### Completion System

```zsh title=".zshrc"
# Rebuild completion cache only once per day
autoload -Uz compinit
if [ "$(date +'%j')" != "$(stat -f '%Sm' -t '%j' ~/.zcompdump 2>/dev/null)" ]; then
  compinit
  touch ~/.zcompdump  # compinit leaves the mtime alone if the dump is still valid
else
  compinit -C  # Skip security check, use cache
fi

zstyle ':completion:*' menu select
zstyle ':completion:*' matcher-list 'm:{a-z}={A-Z}' 'r:|=*' 'l:|=*'
zstyle ':completion:*' completer _expand_alias _complete _approximate

setopt COMPLETE_IN_WORD
setopt AUTO_MENU
setopt AUTO_LIST
```

**Why daily cache**: a plain `compinit` scans every completion directory and runs a security check on each startup, even when it can reuse the cached `~/.zcompdump`. The date check does the full run once per day; `compinit -C` skips the check for new completion files and the security check on subsequent loads.

The `matcher-list` lets lowercase input match uppercase names and adds partial-word (substring) matching. `menu select` shows a navigable menu when multiple completions exist. The `completer` style adds approximate matching and alias expansion.

## Modern CLI Replacements

These tools are faster, have better defaults, and produce more readable output than their UNIX predecessors. All are written in Rust or Go for performance.

| Legacy | Replacement | Key Improvements                                              |
| ------ | ----------- | ------------------------------------------------------------- |
| `ls`   | `eza`       | Git status, icons (Nerd Font), tree view, color by type       |
| `cat`  | `bat`       | Syntax highlighting, line numbers, Git integration            |
| `grep` | `ripgrep`   | Respects `.gitignore`, parallel search, faster on large trees |
| `find` | `fd`        | Simpler syntax, respects `.gitignore`, regex by default       |
| `find` | `fzf`       | Interactive fuzzy finder for files, history, anything         |
| `cd`   | `zoxide`    | Frecency-based jumping, learns from usage                     |
| `man`  | `tldr`      | Concise examples instead of verbose manuals                   |

> **Note on eza**: eza is the community-maintained fork of exa, which was marked unmaintained in September 2023. eza receives active updates including new Nerd Fonts icon support.

### Aliases

```zsh title=".zshrc"
# eza aliases (requires Nerd Font)
alias ll="eza -lah --icons"
alias tree="eza --tree --level=2 --icons"

# Ask an LLM for a shell command (aichat's execute mode)
alias ai="aichat -e"

# Directory navigation
alias ..="cd .."
alias ...="cd ../.."

# Git shortcuts
alias gs="git status"
alias gl="git log --oneline --graph --decorate"
alias gcl='git checkout $(git branch | fzf | sed "s/^[* ]*//")'      # Local branch picker
alias gcr='git checkout $(git branch -r | fzf | sed "s/^[* ]*//" | sed "s/origin\///")'  # Remote branch picker
```

The `gcl` and `gcr` aliases pipe branch lists through `fzf` for interactive selection—eliminates typing branch names.

### Fuzzy Finder Integration

```zsh title=".zshrc"
if command -v fzf &>/dev/null; then
  source <(fzf --zsh)
fi
```

This enables (as of fzf v0.48.0+):

- `Ctrl+R`: Fuzzy search command history
- `Ctrl+T`: Fuzzy search files in current directory
- `Alt+C`: Fuzzy search and cd into directories

The `fzf --zsh` syntax is the modern shell integration method introduced in v0.48.0. It uses fzf's built-in file walker instead of spawning `find`, improving performance.

### Directory Jumping with zoxide

```zsh title=".zshrc"
if command -v zoxide &>/dev/null; then
  eval "$(zoxide init zsh)"
fi
```

After visiting directories, `z <pattern>` jumps to the most frecent (frequent + recent) match. `z proj` might jump to `~/work/my-project` if you visit it often.

**Frecency algorithm**: Each directory starts with a score of 1, incremented on each access. At query time the score is weighted by how recently the directory was accessed. When the total score exceeds `_ZO_MAXAGE` (default: 10000), all scores are scaled down so the total is ~90% of that limit, and directories below score 1 are pruned.

> **Dependency**: zoxide v0.9.8+ requires fzf v0.51.0+ for interactive selection. Update fzf if `zi` (interactive mode) fails.

## Shell Plugins

### Autosuggestions

```zsh title=".zshrc"
if [ -f "$HOMEBREW_PREFIX/share/zsh-autosuggestions/zsh-autosuggestions.zsh" ]; then
  source "$HOMEBREW_PREFIX/share/zsh-autosuggestions/zsh-autosuggestions.zsh"
fi
```

Shows grayed-out suggestions as you type, based on history. Press Right Arrow to accept.

### Syntax Highlighting

```zsh title=".zshrc"
# Must be sourced last for best compatibility
if [ -f "$HOMEBREW_PREFIX/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh" ]; then
  source "$HOMEBREW_PREFIX/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh"
fi
```

Colors commands, options, and paths as you type. Invalid commands appear red before you hit Enter.

**Why last**: The plugin hooks into the line editor. Loading it after other plugins ensures it sees the final state of each line.

## Starship Prompt

Starship is a Rust-based prompt that computes its modules in parallel and renders quickly. Configuration lives in `~/.config/starship.toml`.

### Core Configuration

```toml title="starship.toml"
add_newline = true
command_timeout = 800
scan_timeout = 50

format = """
$directory$git_branch$git_status$python$nodejs$golang$java
$character"""
```

The prompt shows: directory → git branch → git status → active language version → newline → prompt character.

### Prompt Character

```toml title="starship.toml"
[character]
success_symbol = "[❯](bold green) "
error_symbol = "[❯](bold red) "
vimcmd_symbol = "[❮](bold yellow) "
```

The character changes color based on exit code—instant visual feedback for failed commands.

### Git Status Symbols

```toml title="starship.toml"
[git_status]
format = "[($all_status$ahead_behind )]($style)"
conflicted = "≠"
ahead = "⇡"
behind = "⇣"
diverged = "⇕"
untracked = "…"
stashed = "⚑"
modified = "✚"
staged = "●"
renamed = "»"
deleted = "✖"
```

These symbols appear only when relevant. A clean repo shows nothing; a repo with staged and modified files shows `✚●` (`$all_status` lists modified before staged).

### Language Version Indicators

```toml title="starship.toml"
[python]
symbol = "\ue235 "
format = "[$symbol$version]($style) "

[nodejs]
symbol = "⬢ "
format = "[$symbol$version]($style) "

[golang]
symbol = "\ue627 "
format = "[$symbol$version]($style) "

[java]
symbol = "☕ "
format = "[$symbol$version]($style) "
```

Starship detects language context via marker files (`package.json`, `go.mod`, `pom.xml`, etc.) and displays the active version. This requires a Nerd Font for icon rendering.

## Git Configuration

The Git setup uses conditional includes to load different identities based on repository path.

### Base Configuration

```ini title=".gitconfig" collapse={1-14}
########################################
# ~/.gitconfig - Global Git config
########################################
#
# Directory conventions:
#   - All work repos under:     ~/work/
#   - All personal repos under: ~/personal/
#
# Git will automatically load:
#   - ~/.gitconfig-work      if repo lives under ~/work/
#   - ~/.gitconfig-personal  if repo lives under ~/personal/
########################################

[user]
    name = Sujeet
    # Email NOT set here—forces work/personal to specify
    useConfigOnly = true  # otherwise Git may guess user@hostname

[init]
    defaultBranch = main

[push]
    autoSetupRemote = true
    default = simple
    useForceIfIncludes = true

[pull]
    rebase = true

[fetch]
    prune = true

[rebase]
    autoStash = true

[rerere]
    enabled = true
    autoupdate = true

[column]
    ui = auto

[branch]
    sort = -committerdate

[commit]
    verbose = true

[alias]
    co = checkout
    br = branch
    st = status -sb
    ci = commit
    lg = log --oneline --graph --decorate --all
```

**Why no email in base config**: Together with `user.useConfigOnly = true`, this forces explicit configuration per context (without that setting, Git can fall back to an address guessed from the username and hostname). Committing with the wrong email to a work repo (or vice versa) is a compliance issue in some organizations.

**Why `pull.rebase = true`**: Creates a linear history by replaying local commits on top of upstream changes. Cleaner than merge commits for feature branches. `rebase.autoStash` handles uncommitted changes automatically.

**Why `push.useForceIfIncludes = true`** (Git 2.30+): Makes `--force-with-lease` safer by also checking that the remote-tracking tip has been integrated into your local branch (via its reflog), preventing overwrites when something (for example a background fetch) updated the tracking ref but you never merged or rebased those commits.

**Why `rerere.enabled = true`**: "Reuse Recorded Resolution" remembers how you resolved merge conflicts and auto-applies the same resolution next time. Essential for long-running branches with repeated rebases.

**Why `fetch.prune = true`**: Automatically removes remote-tracking references to deleted branches. Keeps `git branch -r` clean.

**Why `branch.sort = -committerdate`**: Shows most recently committed branches first in `git branch` output. More useful than alphabetical sorting.

### Conditional Includes

```ini title=".gitconfig"
[includeIf "gitdir:~/work/"]
    path = ~/.gitconfig-work

[includeIf "gitdir:~/personal/"]
    path = ~/.gitconfig-personal

# Alternative: match by remote URL (Git 2.36+)
# [includeIf "hasconfig:remote.*.url:git@github.com:mycompany/**"]
#     path = ~/.gitconfig-company
```

Git evaluates `gitdir:` against the repository's `.git` directory path. Any repo under `~/work/` loads `.gitconfig-work`; repos under `~/personal/` load `.gitconfig-personal`.

**Available conditions** (as of Git 2.98):

| Condition                 | Since    | Use Case                    |
| ------------------------- | -------- | --------------------------- |
| `gitdir:`                 | Git 2.13 | Match by repo path          |
| `gitdir/i:`               | Git 2.13 | Case-insensitive (Windows)  |
| `onbranch:`               | Git 2.23 | Match by current branch     |
| `hasconfig:remote.*.url:` | Git 2.36 | Match by remote URL pattern |
| `worktree:`, `worktree/i:` | Git 2.56 | Match by working tree path  |
| `hostname:`               | Git 2.98 | Match by machine hostname   |

The `hasconfig:remote.*.url:` condition is useful when repos aren't organized by directory but by remote (e.g., all `github.com/mycompany/*` repos should use work email regardless of local path).

### Personal Profile

```ini title=".gitconfig-personal"
[user]
    name = Sujeet
    email = contact@sujeet.pro
```

### Work Profile

```ini title=".gitconfig-work"
[user]
    name = Sujeet
    email = sujeet@company-name.com
```

## SSH Configuration

SSH config maps hosts to identity files, enabling different keys for different services.

```ini title=".ssh/config"
Host github.com
  HostName github.com
  User git
  IdentityFile ~/.ssh/id_ed25519_personal

Host bitbucket.org
  HostName bitbucket.org
  User git
  IdentityFile ~/.ssh/id_ed25519_work
```

**Why Ed25519**: Smaller keys (256-bit vs RSA's 2048+), faster operations, and no known weaknesses. Ed25519 is now the default recommendation from GitHub and GitLab. RSA is only needed for legacy systems that don't support modern algorithms.

**Key generation**:

```bash
ssh-keygen -t ed25519 -C "your_email@example.com"
```

This pattern extends to any service: add a `Host` block with the appropriate `IdentityFile`. For high-security environments, consider hardware security keys (YubiKey) which store the private key on the device.

## Editor Setup

### VS Code Configuration

```json title=".vscode/settings.json"
{
  "editor.fontFamily": "'JetBrains Mono', Menlo, Monaco, 'Courier New', monospace",
  "editor.fontSize": 16,
  "editor.fontLigatures": true,
  "terminal.integrated.fontFamily": "'JetBrainsMono Nerd Font'",
  "terminal.integrated.fontSize": 14,
  "files.associations": {
    "**/.gitconfig-work": "properties",
    "**/.gitconfig-personal": "properties",
    "**/starship.toml": "toml",
    "**/.aws/credentials": "ini",
    "**/.aws/config": "ini"
  }
}
```

**Why separate fonts**: The editor uses JetBrains Mono (ligatures, readability). The integrated terminal uses the Nerd Font variant for icon support in `eza`, `starship`, etc.

### Recommended Extensions

| Extension                   | Purpose                   |
| --------------------------- | ------------------------- |
| `anthropic.claude-code`     | AI coding assistant       |
| `astro-build.astro-vscode`  | Astro framework support   |
| `bradlc.vscode-tailwindcss` | Tailwind CSS IntelliSense |
| `dbaeumer.vscode-eslint`    | ESLint integration        |
| `esbenp.prettier-vscode`    | Code formatting           |
| `humao.rest-client`         | HTTP client in editor     |
| `mrmlnc.vscode-json5`       | JSON5 syntax support      |
| `tamasfe.even-better-toml`  | TOML language support     |

## Automated Setup with Ansible

The entire configuration is applied via a single Ansible playbook.

### Prerequisites

This needs Git and macOS 15 or later on Apple Silicon, which is what Homebrew fully supports. Homebrew plans to stop running on Intel in or after September 2027.

```bash
# 1. Install Homebrew
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"

# 2. Install Ansible
brew install ansible

# 3. Clone the dot-files repo
git clone https://github.com/your-username/dot-files.git ~/dot-files
cd ~/dot-files
```

### Running the Playbook

```bash
ansible-playbook setup.yml --ask-become-pass
```

The playbook:

1. **Homebrew role**: Installs the CLI tools (formulae) and GUI applications (casks)
2. **Dotfiles role**: Creates directories, symlinks configs, sets SSH permissions, installs VS Code extensions

### Homebrew Packages

The list does not include goenv, pyenv or SDKMAN from the shell section; install those separately.

```yaml title="roles/homebrew/vars/main.yml"
homebrew_formulae:
  - aichat
  - ansible
  - awscli
  - bat
  - eza
  - fd
  - fnm
  - fzf
  - httpie
  - ripgrep
  - starship
  - tlrc
  - tree
  - zoxide
  - zsh-autosuggestions
  - zsh-syntax-highlighting

homebrew_casks:
  - cursor
  - visual-studio-code
  # chatgpt-atlas removed: discontinued by OpenAI, Homebrew cask disabled
  - claude
  - claude-code
  - zoom
  - maccy
  - rectangle
  - font-jetbrains-mono
  - font-jetbrains-mono-nerd-font
```

### Dotfiles Symlinking

```yaml title="roles/dotfiles/vars/main.yml"
dotfiles_links:
  - src: ".zshrc"
    dest: ".zshrc"
  - src: ".gitconfig"
    dest: ".gitconfig"
  - src: ".gitconfig-personal"
    dest: ".gitconfig-personal"
  - src: ".gitconfig-work"
    dest: ".gitconfig-work"
  - src: ".config/starship.toml"
    dest: ".config/starship.toml"
  - src: ".ssh/config"
    dest: ".ssh/config"
```

Symlinks point from `~/.zshrc` → `~/dot-files/.zshrc`. Changes in either location reflect immediately. The repo is the source of truth; push changes to propagate across machines.

## Productivity Applications

### Window Management

**Rectangle** (`rectangle` cask): Keyboard-driven window tiling. `Ctrl+Option+←` snaps to left half; `Ctrl+Option+→` snaps to right. Eliminates mouse-based window arrangement.

### Clipboard Manager

**Maccy** (`maccy` cask): Clipboard history with fuzzy search. `Cmd+Shift+C` opens history; type to filter; Enter to copy, Option+Enter to paste. Essential when copying multiple items.

### AI Tools

| Tool                 | Purpose                                          |
| -------------------- | ------------------------------------------------ |
| `aichat`             | CLI interface to multiple LLMs, aliased to `ai`  |
| Claude (desktop app) | Conversational AI assistant                      |
| Claude Code          | AI coding agent for terminal                     |
| ChatGPT Atlas        | Discontinued; stopped working on 9 August 2026   |

## Takeaways

- Keep the machine's definition in a repository: symlinked configs and a package list beat a checklist.
- Set `user.useConfigOnly` and leave the email out of the base Git config, so a missing identity fails loudly.
- Git identity follows the directory, but the SSH key follows the host. Keep the two rules separate in your head.
- Every `eval` in `.zshrc` is paid for on each new shell. Measure before adding another.

## References

- [Git Configuration Documentation](https://git-scm.com/docs/git-config) - Official Git config reference including conditional includes
- [Zsh Options](https://zsh.sourceforge.io/Doc/Release/Options.html) - Complete list of setopt flags
- [Zsh Completion System](https://zsh.sourceforge.io/Doc/Release/Completion-System.html) - compinit and zstyle reference
- [Starship Configuration](https://starship.rs/config/) - Prompt customization reference
- [fzf Shell Integration](https://junegunn.github.io/fzf/shell-integration/) - Modern shell setup (v0.48.0+)
- [zoxide Algorithm](https://github.com/ajeetdsouza/zoxide/wiki/Algorithm) - Frecency ranking explanation
- [fnm Documentation](https://github.com/Schniz/fnm) - Fast Node Manager setup and usage
- [eza Documentation](https://eza.rocks/) - Modern ls replacement (exa fork)
- [Ansible Homebrew Module](https://docs.ansible.com/ansible/latest/collections/community/general/homebrew_module.html) - Package installation
- [Volta Deprecation Notice](https://github.com/volta-cli/volta/issues/2080) - Migration guidance to mise
