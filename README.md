# Remote Control for VS Code

Control **Run & Debug** and **Source Control** of a VS Code window from your phone, tablet or another computer.
The extension runs a small HTTP server inside VS Code and serves a mobile-friendly web page. State changes are
pushed live to the page using Server-Sent Events.

## Features

**Run & Debug**

- List the launch configurations and compounds of every workspace folder. Start each one with **Debug** or **Run** (without debugging).
- See running sessions, including child sessions such as Node.js processes started by js-debug.
- Continue, pause, step over, step into, step out, restart and stop.
- When paused, see the reason and the call stack. Tap a frame to browse its scopes and variables.
- Live debug console output for each session, and an input to evaluate expressions in the paused frame.

**Source Control** (through VS Code's built-in Git extension)

- Branch, upstream and ahead/behind counts. Fetch, pull and push (push sets the upstream on first push).
- Staged, unstaged and merge changes. Stage, unstage and discard single files or all files.
- Tap a file to see its diff.
- Commit with a message. If nothing is staged, you can stage everything and commit.
- Switch branches, or create a branch from the current HEAD.
- Multiple repositories in one window.

## Getting started

1. `npm install`, then `npm run compile`.
2. Press <kbd>F5</kbd> in this folder to open an Extension Development Host, or build a `.vsix` with `npm run package` and
   install it with **Extensions: Install from VSIX…**.
3. Run **Remote Control: Start Server** from the Command Palette. Pick one of the listed URLs to copy it.
4. Open that URL on your other device. It must be on the same network, or see *Access from outside your network*.
   The URL contains the access token after `#token=`. The page stores the token and removes it from the address bar.

The status bar shows the server state and the number of connected clients. Click it to show the URLs again.

Add `&tab=scm` to the URL to open the Source Control tab directly.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `remoteControl.host` | `0.0.0.0` | Bind address. `0.0.0.0` allows other devices on the network. `127.0.0.1` allows only this machine. |
| `remoteControl.port` | `7878` | Port. Each VS Code window needs its own port if several windows run the server. |
| `remoteControl.autoStart` | `false` | Start the server when VS Code starts. |

The environment variable `VSCODE_REMOTE_CONTROL_TOKEN` sets a fixed token instead of the stored one. This is
useful for scripts and automated tests.

## Commands

- **Remote Control: Start Server**
- **Remote Control: Stop Server**
- **Remote Control: Show Connection URL**
- **Remote Control: Regenerate Access Token**. This disconnects all connected clients.

## Security

Anyone with the token can start your launch configurations, evaluate code in your debugger, discard changes and push.
Treat the token like a password.

- The server is off until you start it, unless you enable `remoteControl.autoStart`.
- Every API call needs the token. The token is 192 random bits, stored in VS Code's secret storage.
- Traffic is plain HTTP. On an untrusted network (public Wi-Fi), other devices can read the token and your code.
  Use one of the options below instead of exposing the port directly.
- Regenerate the token if you think someone else has seen it.
- The **Remote Control** output channel logs every action with the client's IP address.

### Access from outside your network

Do not forward the port on your router. Use one of these instead:

- **Tailscale** or another VPN: keep `host` at `0.0.0.0` and open the URL with the machine's VPN IP address.
- **SSH tunnel**: set `host` to `127.0.0.1`, then run `ssh -L 7878:localhost:7878 your-machine` and open
  `http://localhost:7878/#token=…` on the client.

## HTTP API

The web page uses this API. You can also call it from scripts.

- `GET /` serves the web UI (no token needed).
- `GET /api/state` returns the current state as JSON.
- `GET /api/events` is the event stream, with these events:
  - `state`: the full state, sent on every change.
  - `output`: a batch of new debug console lines.
  - `output-backlog`: the buffered console lines, sent once on connect.
- `POST /api/rpc` with the body `{"method": "...", "params": {...}}` returns `{"result": ...}` or `{"error": "..."}`.

Send the token as the `Authorization: Bearer <token>` header. EventSource cannot set headers, so the event stream also
accepts `?token=<token>`.

| Method | Params |
| --- | --- |
| `debug.start` | `folder` (workspace folder URI, omit for workspace-level configs), `name`, `noDebug` |
| `debug.action` | `sessionId`, `action`: `continue`, `pause`, `stepOver`, `stepInto`, `stepOut`, `restart`, `stop` |
| `debug.evaluate` | `sessionId`, `expression`, optional `frameId` |
| `debug.scopes` | `sessionId`, `frameId` |
| `debug.variables` | `sessionId`, `ref` |
| `debug.clearEnded` | none |
| `scm.stage`, `scm.unstage`, `scm.discard` | `root`, `paths` (absolute paths) |
| `scm.commit` | `root`, `message`, `stageAll` |
| `scm.setMessage` | `root`, `message` |
| `scm.fetch`, `scm.pull`, `scm.push`, `scm.branches` | `root` |
| `scm.checkout` | `root`, `ref` |
| `scm.createBranch` | `root`, `name` |
| `scm.diff` | `root`, `path`, `group`: `staged`, `changes` or `merge` |

Example:

```sh
curl -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"method":"debug.start","params":{"folder":"file:///path/to/project","name":"Launch Program"}}' \
  http://192.168.1.20:7878/api/rpc
```

## Project layout

- `src/extension.ts`: activation, commands, status bar, RPC routing.
- `src/server.ts`: HTTP server, token check, event stream.
- `src/debug.ts`: debug session tracking (a debug adapter tracker) and DAP requests.
- `src/scm.ts`: wrapper around the built-in Git extension API, and diffs with the `git` CLI.
- `src/gitTypes.ts`: the subset of the Git extension API types that the extension uses.
- `media/index.html`: the web UI (one file, no build step).

## Limitations

- Only launch configurations stored in `.vscode/launch.json` or the `.code-workspace` file are listed. Configurations in
  user settings are not listed.
- Breakpoints cannot be added or removed remotely yet.
- Restarting a session that is not the active one stops it and starts it again with its resolved configuration.
