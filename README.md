# Repo Dashboard

A local dashboard to see and manage many project folders on one screen. Each folder can have git submodules. You can also run an AI agent (Claude Code, Cursor Agent or Codex) on any folder.

## Windows desktop app

Run `dist\Repo-Dashboard-Setup-2.3.0.exe`, then open **Repo Dashboard** from the Start menu or the desktop. It needs only git (and the tools you run from it: Claude / Cursor / Codex CLI, `dotnet`, `npm`, Python). Node.js and a browser are not needed for the dashboard itself.

- The installer is not code-signed, so Windows may show "Windows protected your PC". Click **More info → Run anyway**.
- **First start:** `config.json`, `secrets.json` and `automation-state.json` are copied from `D:\My dashbord` if they are there. You can import from another folder in ⚙ Settings → Desktop app. Screen preferences saved in the browser (theme, hidden repos, open cards, model choice) start fresh.
- **Closing the window** keeps the app in the system tray, so running projects, agents and automations continue. Quit with the tray icon → **Quit** (or Ctrl+Q); it asks first if something is running, then stops it.
- ⚙ Settings → **Desktop app**: close-to-tray, start with Windows, open the data folder.
- Links (Jira, GitLab, running projects) open in your normal browser. Alt shows the menu (reload, zoom, full screen).
- Your data is in `%APPDATA%\Repo Dashboard\data` and stays there when you update or uninstall. The log is `%APPDATA%\Repo Dashboard\server.log`.
- Do not run the browser version at the same time if you have live (not test mode) automations, or they run twice.

### Build the installer yourself

Needs Node.js 22 or newer for a clean build.

```bash
npm install
npm run desktop   # run the app from the source
npm run dist      # build dist\Repo-Dashboard-Setup-<version>.exe
```

## Browser version

```bash
node server.js
```

Or double-click `start-dashboard.bat`. Then open http://localhost:4545 in your browser.

The browser version needs no `npm install`. You only need Node.js (version 18 or newer) and git.

## Main features

- **Folders sidebar** — add folders (type a path, click Browse…, or "Scan" a parent folder to add all repos inside it). Give folders a group name to keep them together. Tick a folder to show it as a column.
- **Columns view** — one column per folder. The header shows the **root branch** (click it to switch). Each repo row shows its name and changed-file count (or ✓ clean) on the first line and its branch on the second, with labelled flags: **≠ others on qa** (branch differs from the other folders), **⇕ parent pointer** (submodule commit differs from the one in the parent repo), ↑ to push / ↓ to pull, upstream gone. Base branch, Jira and MR links sit on their own line. Open a row for the last commit, the actions (Branch, Pull, Push, Commit, History, Agent, ⋯) and the files. Very long file lists show the first 200 files with "Show all". Open a card to see each changed file (M/A/D/U/R and +/− lines). Click a file to see its changes in the side panel.
- **Compare view** — a table with repos as rows and folders as columns (sticky header and repo column; only the table scrolls sideways). A branch that differs from the other folders gets a **≠** marker and outline. "Not in this folder" (hatched), "not cloned" and "✓ clean" look different. Filter rows with *All repos / Branch differs / Has changes*. Long file lists open per cell with "Show files". **⇄ Switch in all…** lists every affected folder › repo with its current and new branch before anything runs.
- **All repos switch** — at the top of each column. ON = show every submodule. OFF = show only submodules with changes.
- **Staged Changes / Changes** — each card splits files like VS Code does. Staged files show HEAD → index. Changes show index → working files. Use the section header to stage or unstage everything, or click it to collapse.
- **Toolbar (Columns / Compare)** — the file filter (`/`), Auto refresh and Refresh only apply to these two views, so they sit in the toolbar above them. Keys `1`–`5` switch views.
- **Busy indicators** — when something is running you see a thin bar at the top and a "Working…" label, a spinner on the button you clicked, spinning refresh icons, and "🤖 N agents running" while an agent works. The 20-second background refresh does not show these.
- **Quick open** — open any folder or submodule in VS Code, Cursor, Explorer or a terminal. Pick your default editor in ⚙ Settings; the ⌘ buttons use it. Click a line number in a diff to open that line in your editor.

## AI agent panel (bottom)

- Pick a **Project** and a **Repo** (the root or a submodule), write a prompt, and click **Run**. Each run gets its own tab with live output. You can send a follow-up message in the same session. Tables, code blocks and lists in the answer are formatted.
- Type **/** in the prompt (or the follow-up box) to see the skills and commands of the selected agent — Claude Code, Cursor Agent or Codex. Project skills from `.agents/skills` are listed for every agent. Type **@** to search the files of the selected repo and mention one (you can type part of the name or the first letters, like `nmtc` for new-manual-timesheet.component). Use ↑ ↓ to move, Enter or Tab to insert, Esc to close.
- Agents: **Claude Code**, **Cursor Agent** (install in PowerShell with `irm 'https://cursor.com/install?win32=true' | iex`, then run `agent login`), and **Codex**.
- **Model** — choose next to the agent. For Claude: Default, ⚡ Haiku (cheapest and fastest), ⚖️ Sonnet, 🧠 Opus, 🚀 Fable (most powerful). For Cursor, "⟳ Get the model list from Cursor" loads the models on your account. You can also type any model ID. Your choice is remembered for each agent.
- **What the agent may do:** *Read-only* (only reads and explains), *Can edit files*, or *Full auto* (can also run commands without asking — be careful).
- ✨ **AI commit message** uses **Haiku** by default, so it uses very little of your plan. You can change this in ⚙ Settings.
- **Panel size** — drag the top edge (double-click to switch between full and half), or use the ▁ ▃ ▇ buttons. Drag the line between the prompt and the output to change the width. The size is remembered.

## File viewer

Click a file to open the side panel. Switch at the top:
- **Changes** — only what changed. *Side-by-side* (old on the left, new on the right) or *Unified*. Options: "Ignore whitespace" and "Wrap".
- **Raw file** — the whole file with line numbers. Changed lines are green and removed lines are marked in red. It scrolls to the first change.
- ↑ / ↓ (or `j` / `k`) go to the next or previous file, `v` switches Changes ↔ Raw, and ⤢ makes the panel wide. You can also Stage, Discard, Copy path or open the file from the panel.

## Branches and git

- Click a **branch chip** (⇄) or "⇄ Branch" to see all local and remote branches (with search). Click one to switch, or create a new branch from any base. If you have uncommitted changes you can choose *Stash, then switch* or *Keep my changes*.
- **⇄** in a column header switches many submodules of one folder at once. **⇄** in a Compare row switches one submodule in all folders at once.
- **Pull** (fast-forward only), **Push** (asks first), **Commit** box (Stage all, ✨ AI commit message, Commit & Push), and **History** (past commits — click one to see its changes).
- Hover a file row: `+` stage, `−` unstage, `↺` discard, `⌘` open in editor, `⧉` copy path.
- **Many files at once** — tick the checkbox in front of files (Shift+click selects a range), or tick the section header to select all. A bar shows **+ Stage / − Unstage / ↺ Discard N**. The **↺** in the "Changes" header discards everything in that section. You always see the file list and confirm first. Discarding from "Changes" keeps the staged part.
- The `⋯` menu has Fetch, Stash, Pop stash, Stage all / Unstage all, Explorer and Terminal. A folder's `⋯` menu has Fetch all and Pull all.

## Hide a submodule

Hover (or Tab to) a repo row and click **Hide** to hide it for now. The column header then shows "Show N hidden" — click it to show hidden rows (dimmed), and click **Unhide** to bring one back. The `⋯` menu also has Hide / Unhide. This is saved only in this browser.

## Which branch was this branch created from?

Each feature branch card shows a chip like **⤷ from qa**.
- How it is found: (1) when you create a branch in the dashboard, the base is saved; (2) otherwise from the git history (reflog); (3) otherwise a best guess (dashed chip with "?").
- A chip like **qa +23** means the base has 23 new commits that your branch does not have yet. Update before you merge.
- Click the chip to set the base yourself or choose Auto-detect. This is saved only on your computer, in the repo's `.git/config`.

## Jira tab

Click **Jira** in the top bar. The first time, connect with your site, email and API token (create one at https://id.atlassian.com/manage-profile/security/api-tokens). The token is saved only on this computer in `secrets.json` (ignored by git) and is never sent back to the browser.

- **Only my issues** switch (ON by default): every gadget only counts issues assigned to you. Turn it OFF to see the whole team.
- Dashboard **10869 (Cyber Squad - Dashboard)** is shown with live data — pie charts, stats tables and issue lists — in the same 3-column layout. Click a pie slice, legend item or table row to see those issues.
- Click `＋` to add more dashboards (paste the link or ID). The **👤 My open issues** tab lists all your open tickets by status.
- Under each issue, ⎇ chips show which folder or submodule has a branch for that ticket. Click one to jump to its card.
- The ⎇ button on an issue creates a branch named after the ticket in the submodules you tick.
- Data is kept for 1 minute. Click ⟳ Refresh to load it again now.
- Click a ticket to read it here: description, attachments, comments (and add one), status change. **⌕ Open ticket** opens any key. Ticket links elsewhere in the app open here too; Ctrl+click goes to Jira.
- In the GitLab tab, **Read MR** shows description, review comments with file and line, and **View code changes**.

## GitLab tab

Click **GitLab** in the top bar. Enter the GitLab URL (filled in from your repos, e.g. `http://gitlab.btl.com`) and a personal access token (scope `api`; use `read_api` if you only want to view). The token is saved in `secrets.json`.

- Each feature branch card shows **MR !123 → qa** with the pipeline (✓ ✗ ●) and conflicts. If the MR target is different from the branch it was created from, you see a **⚠ target ≠ qa** warning.
- No MR yet? Click **＋ MR**. The target is filled with the base branch, and the title uses the ticket key and last commit. A wrong target shows a red warning.
- **My MRs** and **To review** lists show the pipeline, merge status and **↓N behind** (how many new commits the target has).
- **⟳ Update** (when an MR is behind and has no conflicts):
  - *Reverse merge* (recommended) — merges the target into your branch and does a normal push. This happens in a temporary copy, so your local files are not touched.
  - *GitLab rebase* — rewrites the branch history.
  - *Test run* — only checks, does not push.
- **🤖 AI** on an MR: review the MR, explain why the pipeline failed and how to fix it (it reads the failed job logs), or ask any question. The answer appears in the AI panel.

### Automations (scheduler)

The **⚙️ Automations** tab runs rules on a schedule — every N minutes, or every day at set times (with a Monday–Friday option):
- *Auto-update MRs that are behind* — reverse merge or rebase, minimum commits behind, skip drafts, project filter.
- *Pipeline failed → AI reason* — once for each failed pipeline, using the cheap Haiku model.
- *Conflict alert*.

Safety:
- A rule made from a template starts in **Test mode** (it only writes to the log). Each rule shows a **◇ Test mode** or **● Live** badge, and in test mode its button reads "▶ Run now (test)". Check the Activity log, then use ✎ Edit to turn Test run off.
- The Activity log shows the result first (for example **Blocked — Push blocked by pre-push lint hook**, **Test run — nothing was pushed**, **Done — Pushed**), with the raw git/hook output behind "Raw output". Filter it by *Needs attention / Done / Test runs*.
- "▶ Run now" asks you before a real push.
- New log entries show a message and a desktop notification.
- Your repo's **git hooks (Husky) still run**. The dashboard copies `.husky/_` and links `node_modules` into the temporary copy, so commit-msg (Jira check) and pre-push (`npm run lint`) work as usual. If a hook says no, you see its message. "Conflict" is only shown when files really conflict (with their names).
- Automations only run while the dashboard server is running, and only on MRs you created. They never push to a target branch and never update an MR that has conflicts.

## Run tab (run projects without Visual Studio)

Click **▶ Run** in the top bar. The dashboard finds what can be run in each visible folder:
- **.NET APIs** (ASP.NET Core projects with a launch profile) — e.g. BrainPayroll.Api.Core (:53290), BrainPayroll.HangfireServer.Core (:53299), EmployeeLogin.Api.Core (:57962). Started with `dotnet run --launch-profile …`, the same as F5 in Visual Studio.
- **BrainPayroll Windows service** — each workspace's `BrainPayrollWindowsServices` project is built for .NET 10 and run in dashboard mode. It has its own status and live service logs. The installed Windows service is managed separately by Windows.
- **SharpSync** — runs in two steps, as its own README says: (1) `dotnet build -f net10.0 -p:Region=…`, (2) start `BrainPayroll.SharpSync.exe` from `binDebug
et10.0` (it loads its DLLs and Scripts from that folder). If the build fails, SharpSync is not started. Before it runs you see every database from `App.config` (server and database name, no passwords), the DummyRun / ReleaseChannel / Environment values, a warning if a shared server is in the list, and you pick the region (UK / AUS). You must tick a box to confirm.
- **npm start** for the Angular apps.
- **Python apps** — Django, FastAPI, Flask, Streamlit and plain scripts (see *Python projects* below).

For each project: ▶ Start, ■ Stop (stops the whole process tree), ⟳ Restart, 🌐 Open (when it is ready). The right side shows the live log with a filter, Copy, Clear, Auto-scroll and **Hide build warnings** (on by default). If the port is already in use (for example the API is already running in Visual Studio or in another folder) you are asked before starting. A green "N running" chip in the top bar shows what is still running. Projects stop when the dashboard server stops. Old .NET Framework projects (IIS Express) are not listed — they still need Visual Studio.

**🐞 Debugging in Visual Studio:** keep the folder's solution open in Visual Studio and set your breakpoints. Every time you start a .NET project here, that Visual Studio attaches to it by itself (see the 🐞 line in the log). If Visual Studio was not open at Start, open the solution and click **🐞 Debug**. Run Visual Studio and the dashboard the same way (both normal, or both as administrator).

Use **Config** beside a .NET project to edit its own `App.config`: appSettings and the attributes of other configuration sections, including `shielderConfiguration` / `cryptographyConfiguration`. Every current value is visible and editable. The **Connection strings** button at the top opens a separate form grouped by connection name, with individual fields for server, database, credentials and other options. Expand or collapse each connection, or use the controls for all groups; the open groups are remembered per project in this browser. Enter a SQL server once at the top and click **Apply to all SQL connections** to fill that server in each SQL connection of the selected project; existing ports are kept. The server entered at the top is also remembered per project in this browser. Saving writes connection values to `App.config`, keeps the rest of the XML, makes a timestamped backup beside the file, and asks you to restart a running project manually. If another tool changed the file while the editor was open, reopen it before saving.

Use **Environment** beside an npm UI project to edit its `.env` files or `src/environments/environment*.ts` source files through labelled controls. Boolean flags have dropdowns; other values have text fields. The generated `src/environments/.env.ts` file is not offered because `npm run env` replaces it on each start. Environment saves preserve the rest of the source, make a timestamped backup, and require a UI project restart to apply.

### Python projects

A folder (or a first-level folder inside it, or a submodule) is a Python project when it has `pyproject.toml`, `requirements.txt`, `setup.py`, `setup.cfg`, `Pipfile`, `manage.py` or `environment.yml`. The dashboard reads the code to see what it is and how to start it:

| Found | Started with (by the project's own Python) | Port |
|---|---|---|
| Django (`manage.py`) | `manage.py runserver 8000` | 8000 |
| FastAPI (`app = FastAPI()`) | `-m uvicorn app.main:app --port 8000` (adds `--app-dir src` for a `src/` layout) | 8000 |
| Flask (`app = Flask(__name__)`) | `-m flask --app app run --port 5000` | 5000 |
| Streamlit | `-m streamlit run app.py --server.port 8501 --server.headless true` | 8501 |
| Script | `main.py`, `app.py`, `run.py` or the file with `if __name__ == "__main__":` | none |

**Which Python:** the interpreter set in Python setup; otherwise a virtual environment in the project (`.venv`, `venv`, `env`, using `Scripts\python.exe` on Windows); otherwise Poetry's or Pipenv's environment; otherwise the `py` launcher / `python` on the PATH (the check then warns that there is no virtual environment). The venv's `Scripts` folder is put first on PATH, `PYTHONUNBUFFERED=1` makes the output appear live, and the `.env` values are loaded into the environment.

**▶ Start** first checks the environment. When everything is fine it starts straight away; otherwise it shows what needs attention, with **Start anyway**. **Python setup** shows the same check at any time:
- **Python** — found, its version, and whether it matches `requires-python` from `pyproject.toml`.
- **Virtual environment** — present, or **Create .venv** (`py -3 -m venv .venv`, or `uv venv` for uv projects).
- **Packages** — every package in `requirements.txt` (including `-r` files), `pyproject.toml` (`[project] dependencies` or Poetry) or `Pipfile` is compared with what is installed. **Install packages** runs `pip install -r requirements.txt` / `pip install -e .` in the venv, or `uv sync`, `poetry install`, `pipenv install --dev` when the project uses that tool and it is installed. **Set up everything** does both. The output shows in the live log.
- **Environment variables** — every variable in `.env.example` (or `.env.sample`, `.env.template`) must be in `.env` (or already set on the computer). **Create .env from example** copies the example (never over an existing file); **Environment** edits the `.env` values.
- **Port** — warns when the port is already in use.

**Start settings** (in Python setup, saved in `python-settings.json` in the data folder, not in the repo): the interpreter (full path to `python.exe`), the start command (what comes after `python`, for example `-m uvicorn app.main:app --reload --port 8001`), the port, the `.env` file name, and whether the dashboard loads `.env` (turn it off if the app loads it itself). Leave a box empty to use what was found. A project with changed settings shows a **custom** tag.

## Cost and billing safety

- The dashboard only runs agents with a **subscription login**: Claude = your claude.ai account, Cursor = `agent login`, Codex = your ChatGPT login.
- API key settings such as `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, Bedrock/Vertex, `CURSOR_API_KEY` and `OPENAI_API_KEY` are removed before an agent starts.
- Before every Claude run and AI commit message, the dashboard checks `claude auth status`. If you are not logged in with a claude.ai subscription (for example with an API key or Console), the run is **stopped before it starts**.
- If Cursor tries to use an API key, the run is stopped right away.
- The `≈$0.26` next to a result is only Claude CLI's **estimate** of the API cost. With a subscription you are not charged extra; it only counts toward your plan's usage limit. ⚙ Settings shows your login status.

## Settings

`config.json` stores your folders and agent paths (it is created the first time you run the dashboard). In ⚙ Settings you can set the Claude, Cursor and Codex CLI paths; leave them empty to find them automatically.

Before you use the Claude agent the first time, run `claude` in a terminal once and type `/login`.

The server only listens on `127.0.0.1`, so nobody else on the network can open it.

## "Self-signed certificate" error

Antivirus HTTPS scanning (here Bitdefender) or a company proxy re-signs internet traffic with its own certificate. Windows trusts it, but the agent tools do not by default. The dashboard fixes this for you: it exports the Windows trusted certificates to `ca-bundle.pem` and starts every agent with `NODE_USE_SYSTEM_CA=1` and `NODE_EXTRA_CA_CERTS`. Always start the dashboard with `start-dashboard.bat` so the dashboard itself also trusts them (needed for Jira).

## New files and nested repos

New (untracked) files are listed one by one, like in VS Code. A folder that is its own git repo but is not listed in `.gitmodules` on the current branch (for example `auth-sharp` on `qa`) is shown as its own card with a “not in .gitmodules” label.
