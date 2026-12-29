# Tasks from other programs

The bridge lets AI agents and scripts on your computer give Nanobrowser tasks and get the results back, over MCP or HTTP. The tasks run in your browser with the model you chose in Settings, for example a local one.

```
Claude Code, Hermes, a script  →  the bridge (127.0.0.1:8798)  →  Nanobrowser  →  your model
```

An extension cannot listen on a port, so the bridge does: a small Node program with no packages to install. It needs Node 24 or later. Only programs on this computer that have its token can use it, and websites are refused.

## Set it up

1. In Nanobrowser, choose your model in **Settings → Providers** and make it the default. Try one task in the side panel.
2. Copy the bridge to a folder of its own, `.task-bridge` in your home folder:

   ```
   node bridge/index.mjs --install
   ```

3. Start it. It shows the token. (On Windows, write the full path instead of `~`, here and below, such as `C:\Users\you\.task-bridge\index.mjs`.)

   ```
   node ~/.task-bridge/index.mjs
   ```

4. In **Settings → API**, turn on **Accept tasks** and paste the token. The page says **Connected** while the bridge runs.

An agent that uses the bridge over stdio starts it by itself, so you can stop the one you started in step 3. Keep it running for the HTTP API. Several agents can use the bridge at the same time, and your browser must be open.

## Connect an agent

**Claude Code**, for all your projects:

```
claude mcp add tasks --scope user -- node ~/.task-bridge/index.mjs --stdio
```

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
