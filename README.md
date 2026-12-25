# Tmux Tab Restore

[![CI](https://github.com/DavidTimar1/VSCode-Tmux-Restore/actions/workflows/ci.yml/badge.svg)](https://github.com/DavidTimar1/VSCode-Tmux-Restore/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/DavidTimar1/VSCode-Tmux-Restore?sort=semver)](https://github.com/DavidTimar1/VSCode-Tmux-Restore/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A VS Code extension for Remote-SSH windows. It remembers which tmux session each terminal tab is attached to, and reopens those tabs, attached to the same sessions, on request. It runs on the Linux server (a workspace extension) and needs bash, tmux and `/proc`. It keeps a history of saved tab collections, and you pick which one to restore.

Restore reattaches the tmux sessions that are still running. It does not bring back what a session contained: a session lost to a server reboot comes back as a new, empty session.

## Contents

- [Background](#background)
- [Is this safe?](#is-this-safe)
- [Quick start](#quick-start)
- [How it works](#how-it-works)
- [Commands and icons](#commands-and-icons)
- [Read the detection log](#read-the-detection-log)
- [Building and releasing](#building-and-releasing)
- [License and contributing](#license-and-contributing)

## Background

This is a hobby project. I keep my terminal tabs attached to tmux sessions on a Remote-SSH server, and VS Code forgets those tabs when the window reloads. This extension saves them and brings them back. I have limited time for it, but contributions are welcome.

## Is this safe?

The extension runs only on the remote host, never on your local machine. It calls `tmux list-clients` and `tmux list-sessions` and reads `/proc` to find which session a tab belongs to, and when you restore it types `tmux new-session -A -s '<session>'` into a new terminal. It opens no network connection and has no telemetry. The saved collections stay in two places, both yours: a file in VS Code Server's workspace storage on the server, readable by your user only, and VS Code's own workspace state on your computer.

Do not take my word for it. Paste this repository into an AI and ask:

- [Ask Claude](https://claude.ai/new?q=Is%20https%3A//github.com/DavidTimar1/VSCode-Tmux-Restore%20safe%2C%20will%20it%20spy%20on%20me%2C%20does%20it%20send%20anything%20over%20the%20network%2C%20and%20what%20does%20it%20run%20on%20my%20server%3F)
- [Ask ChatGPT](https://chatgpt.com/?q=Is%20https%3A//github.com/DavidTimar1/VSCode-Tmux-Restore%20safe%2C%20will%20it%20spy%20on%20me%2C%20does%20it%20send%20anything%20over%20the%20network%2C%20and%20what%20does%20it%20run%20on%20my%20server%3F)

## Quick start

1. Download the latest `.vsix` file from the [Releases page](https://github.com/DavidTimar1/VSCode-Tmux-Restore/releases).
2. Open a Remote-SSH window. In the Extensions view, open the `...` menu and choose `Install from VSIX...`, then pick the file. It needs VS Code 1.93 or newer, and installs on the remote server.
3. Reload the window if asked.

## How it works

- Finds the tmux session of each terminal tab by matching the tab's shell process against `tmux list-clients` on every tmux socket of your user.
- Saves tab name, session and socket (the socket only when it is not the default one) as a collection: its tabs, when it was saved, and whether you saved it or it was saved automatically.
- Saves automatically when a tab opens or closes (after 2 s) and every 30 s. It also saves 2 s and 6 s after a command starting with `tmux` is started in a tab (needs VS Code shell integration; without it the 30 s save still covers it). Each window keeps one automatic collection of its own and updates it while tabs are added or moved. When a tab goes away, that collection is left as it was and a new one starts; tabs closed within 10 minutes of each other share that new one. Automatic saves never edit a collection from an earlier window session.
- When no tab is attached to tmux, nothing is written, by hand or automatically.
- The newest 20 automatic and the newest 20 saved by you are kept. `Save tabs` only adds a collection and removes none.
- Tabs that are not attached to tmux are not saved.
- Restore always shows a list of the collections, newest first: when each was saved (in UTC, because the server does not know your timezone), by you or automatically, how many tabs, their names, and how many of their sessions still run in tmux. Type a tab name to filter. Automatic collections holding the same sessions are listed once. Choosing one restores it at once; Escape does nothing.
- Restore opens one bash terminal per saved entry, each as its own tab in the main editor area, named with the name the tab had when saved (a tab named after the session, `tmux`, a shell such as `bash`, or your default shell gets the session name instead), and types `tmux new-session -A -s '<session>'`. A missing session is created. After you detach, the tab keeps its bash prompt. Save also records each tab's editor group and its position in that group, read from the open editor tabs (a terminal is matched to its tab by name). Restore opens tabs in that order, each in its saved group, so groups and tab order come back; skipped (already open) sessions can shift positions slightly. A terminal that matches no editor tab is taken to sit in the terminal panel and reopens in the panel, after the editor tabs; panel splits reopen as separate panel tabs. An editor tab whose label differs from its terminal name would also reopen in the panel. Moving or reordering terminal tabs triggers an automatic save.
- Restore skips sessions that are already attached in a tab of this window.
- The collections are kept per workspace in two full copies. Every save writes both, and each is refilled from the other when it is missing, empty, older or unreadable. An unreadable file is renamed and kept.
  - On the server: `collections.json` in the extension's workspace storage (`~/.vscode-server/data/User/workspaceStorage/<id>/local.tmux-tab-restore/`). It survives window reloads, server reboots and losing your computer's VS Code data, and is what a window on another computer reads. Removing VS Code Server or its data deletes it.
  - On your computer: VS Code's own workspace state. It survives window reloads and reinstalling VS Code Server. Removing VS Code's data on that computer deletes it.
  - With no folder open, only the copy on your computer exists.
  - A list saved by version 0.1.x becomes a collection once.

Limits:

- On a host without `/proc` the commands show a message and do nothing.
- Replaying typed commands and the layout of split terminals in the panel are not supported (panel splits reopen as separate panel tabs). Editor groups, tab order and panel tabs are restored.

## Commands and icons

- `Tmux Restore: Save tabs`: after a confirmation dialog that lists the tabs as `name (session)`, adds a new collection; Cancel or Escape writes nothing. With no tmux tab open it says so and offers Restore.
- `Tmux Restore: Restore tabs`: shows the list of collections; the one you choose is reopened.
- `Tmux Restore: Show detection log`: opens the "Tmux Restore" output channel.

The editor title bar (top right, next to the split editor icon) has two icons: a save icon that runs `Save tabs` and a history icon that runs `Restore tabs`.

## Read the detection log

Run `Tmux Restore: Show detection log`. Every save and restore writes, per terminal:

- the tab name and its shell PID;
- every tmux socket queried, with the number of clients found on it;
- the result: the matched session, or the reason it failed;
- the tab's place: `editor group <g>, index <i>`, or `no editor tab matched, saved as a panel tab` with the terminal tab labels VS Code reported (the tab then reopens in the panel).

Failure reasons:

- `processId undefined`: the tab has no shell process the extension can see (extension terminal, not started yet, or no answer within 3 s).
- `no tmux on PATH of the extension host`: tmux is not found by the extension host.
- `no tmux clients attached on any socket`: tmux has no client on the default socket or in the socket directory (`${TMUX_TMPDIR:-/tmp}/tmux-<uid>/`).
- `no ancestor match`: clients exist, but none descends from this tab's shell PID. Compare the shell PID with the client PIDs listed above it.

## Building and releasing

With Node 20 or newer installed, from the project root:

```bash
npm ci
npx tsc -p .
npm test
npx --no-install vsce package --no-dependencies
```

This writes `tmux-tab-restore-<version>.vsix`. Releases are built by GitHub Actions when a `v*` tag matching `VERSION` is pushed, and the `.vsix` is attached to the GitHub release.

## License and contributing

Licensed under the [MIT License](LICENSE). Contributions are welcome: open an issue or a pull request.
