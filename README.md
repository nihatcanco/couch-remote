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

**Several VS Code windows**

- One URL controls every open VS Code window. Pick the window at the top of the page. Each entry shows whether a
  session is running (▶) or paused (⏸), and how many changes it has.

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
3. Open the **Remote Control** view in the Activity Bar (the phone icon) and click **Start Server**.
4. Click **Show QR code** and scan it with your phone, or copy the URL. The device must be on the same network, or see
   *Access from outside your network*. The URL contains the access token after `#token=`. The page stores the token
   and removes it from the address bar.

The status bar shows the server state and the number of connected clients. Click it to open the Remote Control view.

## The Remote Control view

The view in the Activity Bar shows:

- Whether the server runs, whether this window hosts it, and how many devices are connected. Start and stop it here.
- The addresses of this machine, with a QR code, **Copy URL** and **Open in Browser**. The QR code stays hidden until
  you click **Show QR code**, because it contains the token (useful when you share your screen).
- The VS Code windows that are available through the server.
- **Start with VS Code** (the `remoteControl.autoStart` setting), **Regenerate token**, **Settings** and **Show log**.

## Several VS Code windows

The first window that starts the server owns the port; it is the *hub*. Every other window joins it automatically, and
the web page shows a window picker:

- A joining window does not open a port on the network. It runs a small server on `127.0.0.1` only, on a random port.
  The hub forwards actions for that window to it.
- A window that opens later joins within a few seconds.
- If the hub window closes, another window takes over the port within a few seconds. The page reconnects by itself.
- **Remote Control: Stop Server**, from any window, stops the server for all windows. No window takes over.
- Set `remoteControl.joinRunningServer` to `false` in a workspace to keep that window out of the picker.

All windows use the same access token, so the URL stays the same.

Add `&tab=scm` to the URL to open the Source Control tab directly.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `remoteControl.host` | `0.0.0.0` | Bind address. `0.0.0.0` allows other devices on the network. `127.0.0.1` allows only this machine. |
| `remoteControl.port` | `7878` | Port of the server. |
| `remoteControl.autoStart` | `false` | Start the server when VS Code starts. |
| `remoteControl.joinRunningServer` | `true` | Make this window available through a server that another VS Code window already runs. |

The environment variable `VSCODE_REMOTE_CONTROL_TOKEN` sets a fixed token instead of the stored one. This is
useful for scripts and automated tests.

## Commands

- **Remote Control: Start Server**
- **Remote Control: Stop Server** (all windows)
- **Remote Control: Show Connection URL**
- **Remote Control: Regenerate Access Token**. This disconnects all connected clients. All windows switch to the new token.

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
- `GET /api/hello` identifies the server (no token needed). Windows use it to find a running hub.
- `GET /api/state` returns `{"result": {"windows": [...]}}`. Each window has an `id`, a `name`, its `folders`, and
  its `debug` and `scm` state.
- `GET /api/events` is the event stream, with these events:
  - `state`: the full state of all windows, sent on every change.
  - `output`: a batch of new debug console lines. Each line has a `windowId`.
  - `output-backlog`: the buffered console lines, sent once on connect.
- `POST /api/rpc` with the body `{"window": "<window id>", "method": "...", "params": {...}}` returns
  `{"result": ...}` or `{"error": "..."}`. Without `window`, the hub window runs the method.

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
  -d '{"window":"<window id>","method":"debug.start","params":{"folder":"file:///path/to/project","name":"Launch Program"}}' \
  http://192.168.1.20:7878/api/rpc
```

## Project layout

- `src/extension.ts`: activation, commands, status bar, and the choice of role (hub, joined window, or off).
- `src/local.ts`: this window's state and actions.
- `src/hub.ts`: the window that owns the port. It serves the page, combines all windows' state and forwards actions.
- `src/peer.ts`: a window that joined a hub. It pushes its state and receives actions on `127.0.0.1`.
- `src/server.ts`: HTTP server, token check, event stream, and a small JSON client.
- `src/debug.ts`: debug session tracking (a debug adapter tracker) and DAP requests.
- `src/scm.ts`: wrapper around the built-in Git extension API, and diffs with the `git` CLI.
- `src/gitTypes.ts`: the subset of the Git extension API types that the extension uses.
- `src/panel.ts`, `media/panel.js`, `media/panel.css`: the Remote Control view in the Activity Bar.
- `media/index.html`: the web UI for other devices (one file, no build step).
- `media/vendor/qrcode.js`: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 by Kazuhiko Arase, MIT license.

## Limitations

- Only launch configurations stored in `.vscode/launch.json` or the `.code-workspace` file are listed. Configurations in
  user settings are not listed.
- Breakpoints cannot be added or removed remotely yet.
- Restarting a session that is not the active one stops it and starts it again with its resolved configuration.
- Windows only join a hub on the same machine. With VS Code Remote (SSH, containers, WSL), the extension runs on the
  remote side, so windows on different hosts each need their own server.
