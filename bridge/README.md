# Tasks from other programs

The bridge lets AI agents and scripts on your computer give Nanobrowser tasks and get the results back, over MCP or HTTP. The tasks run in your browser with the model you chose in Settings, for example a local one.

```
Claude Code, Hermes, a script  →  the bridge (127.0.0.1:8798)  →  Nanobrowser  →  your model
```

An extension cannot listen on a port, so the bridge does: a small Node program with no packages to install. It needs Node 24 or later. Only programs on this computer that have its token can use it, and websites are refused.

## Set it up with Claude Code on a new computer

The browser, Nanobrowser, the bridge and Claude Code all run on the same computer. The commands work as written in PowerShell on Windows and in a terminal on macOS and Linux.

**You need** [Git](https://git-scm.com/downloads), [Node.js](https://nodejs.org/) 24 LTS or later, Chrome or Edge, [Claude Code](https://code.claude.com/docs/en/setup), and a model: a local one in LM Studio or Ollama, or a cloud provider's key.

1. **Get the code and build it:**

   ```
   git clone https://github.com/arayyrafay/nanobrowser-mcp.git
   cd nanobrowser-mcp
   npx pnpm@10.34.7 install
   npx pnpm@10.34.7 build
   ```

   If PowerShell says that running scripts is disabled, write `npx.cmd` instead of `npx`.

2. **Load it in the browser:** open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose the `dist` folder that the build made. Keep the folder: the browser loads the extension from it each time.

3. **Choose the model:** in Nanobrowser's **Settings → Providers**, add your model and make it the default. **Test models** tells whether it can be used. Try one task in the side panel before you go on.

4. **Install the bridge and start it**, still in the `nanobrowser-mcp` folder. It shows a token:

   ```
   node bridge/index.mjs --install
   node "$HOME/.task-bridge/index.mjs"
   ```

5. **Connect the two:** in **Settings → API**, turn on **Accept tasks**, paste the token and save it. The page says **Connected**. Now stop the bridge with Ctrl+C: Claude Code starts it by itself.

6. **Add it to Claude Code**, for all your projects:

   ```
   claude mcp add tasks --scope user -- node "$HOME/.task-bridge/index.mjs" --stdio
   ```

7. **Check it:** `claude mcp list` shows `tasks` as connected. Start a new Claude Code session with the browser open and ask, for example: _Use the tasks tool to find the latest Node.js LTS version._

Each computer has its own token. To update, run `git pull`, then steps 1 (without the clone) and 4 (only `--install`) again, and click the reload icon on the Nanobrowser card in the extensions page.

### If it does not work

| What you see | What to do |
| --- | --- |
| Settings → API says it is waiting for the bridge | Nothing runs the bridge: start a Claude Code session, or run the second command of step 4 |
| It says that the token was not accepted | Run the second command of step 4 again and paste the token it shows |
| Claude Code says that the service is not available | Open the browser, and check that Settings → API says **Connected** |
| Claude Code says that the service is not set up yet | No default model is set: see step 3 |
| A task stays at `waiting_for_owner` | Nanobrowser asks you for permission: open its side panel on the task's tab |
| `claude mcp list` shows that `tasks` failed | Remove it with `claude mcp remove tasks --scope user` and add it again with the full path to Node instead of `node`, such as `"C:\Program Files\nodejs\node.exe"` |

## Connect another agent

Do steps 1 to 5 above, then add the bridge to the agent. Several agents can use it at the same time. For the HTTP API, keep the bridge of step 4 running.

**Hermes**, in its `config.yaml` (`~/.hermes/config.yaml`), then `/reload mcp`:

```yaml
mcp_servers:
  tasks:
    command: 'node'
    args: ['C:\Users\you\.task-bridge\index.mjs', '--stdio']
```

**Any other MCP client**: the same command over stdio, or Streamable HTTP at `http://127.0.0.1:8798/mcp` with the header `Authorization: Bearer <token>`.

| Tool | What it does |
| --- | --- |
| `run_task` | Gives a task and waits for its result, 50 seconds unless `wait_seconds` says otherwise (240 at most) |
| `get_task` | The status of a task, and its result once it is finished |
| `send_message` | Answers a task's question, or carries it on with a follow-up |
| `stop_task` | Stops a task |

## HTTP API

```bash
curl http://127.0.0.1:8798/v1/tasks \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"task": "Find the latest Node.js LTS version", "wait_seconds": 120}'
```

```json
{ "task_id": "…", "status": "done", "outcome": "success", "result": "…" }
```

| Request | Body |
| --- | --- |
| `POST /v1/tasks` | `{ "task", "wait_seconds"? }` |
| `GET /v1/tasks/<task_id>?wait_seconds=60` | |
| `POST /v1/tasks/<task_id>/messages` | `{ "message", "wait_seconds"? }` |
| `POST /v1/tasks/<task_id>/stop` | |
| `GET /v1/status` | |

The status is `working`, `waiting_for_owner`, `needs_input`, `done`, `failed` or `stopped`. The answer is 200 for a task that is over and 202 for one that is not.

## What the tasks may do

- They start in **Ask** mode: before the agent submits, sends, deletes or uploads, it asks you, and the calling program sees `waiting_for_owner` until you answer in Nanobrowser. **Auto** mode, in Settings → API, lets it go ahead.
- No program can change the mode or approve anything for you. Payments, passwords and access grants stay your step in both modes.
- A program sees only the tasks given through the bridge, until the browser is closed. It cannot read your own conversations.

## What the calling agent can tell

The names, descriptions, statuses and errors it gets say nothing about a browser or Nanobrowser, and the model is told to give only the answer. Two limits: the answer is the model's own text, so a link or a site's name in it can be a hint; and an agent that may read files or list programs on your computer can find out what runs there.

## Files

`index.mjs` starts the bridge, `http.mjs` is the server, `mcp.mjs` the MCP side, `tasks.mjs` what a caller can do and read, `relay.mjs` the way to the extension, and `config.mjs` the port and token (`~/.task-bridge/config.json`). To get a new token, delete that file and start the bridge again. The extension's end is `src/extension/bridge.ts` and `bridge-tasks.ts`.
