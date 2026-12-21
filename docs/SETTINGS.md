# Settings

Observatory reads one file, `observatory.config.json`, next to `package.json`. Setup writes it if there is none. Run `npm run setup` after a change. With several computers, each computer has its own file.

## Sources

A source is read only while it is `true` under `sources`.

| Key | What it reads |
| --- | --- |
| `claudeLimits` | Claude limits, through the installed Claude Code |
| `claudeCode` | Claude Code tokens and sessions from `~/.claude/projects` |
| `codexLimits` | Codex limits, through the installed Codex client |
| `codex` | Codex tokens, settings and sessions from `~/.codex` |
| `screenTime` | ActivityWatch on 127.0.0.1 |
| `grokLimits` | Grok, from the files under `grok` (see below) |
| `sessions` | Live Claude Code and Codex sessions, from process names, working folders and git facts. A session with a live process counts as running. Not available on Windows |
| `wsl` | On a Windows PC, the Claude Code and Codex logs inside WSL, counted toward that PC. See [Several computers](SEVERAL-COMPUTERS.md#wsl-on-the-pc) |

## Other options

- `dashboard.port`: the dashboard's port, 5601 by default.
- `dataFolder`: where history is kept. The default is `~/Library/Application Support/Observatory` on a Mac, `%LOCALAPPDATA%\Observatory` on Windows and `$XDG_DATA_HOME/observatory` (or `~/.local/share/observatory`) on Linux.
- `codexPath`: an absolute path to the `codex` program, when Observatory should not look for it itself.
- `"glance": { "accent": true }`: draws the Mac menu bar icon in the accent color instead of the system's monochrome.
- `"sessions": { "titles": false }`: keeps a short hash instead of each session title. See [SECURITY.md](../SECURITY.md).
- `"sessions": { "roles": { "tidepool notes": "Researcher" } }`: maps the start of your own session titles to a role. Roles are Chief of staff, Builder, Reviewer, Designer, Researcher, Runner, Sweeper and Ops. Without a match, the role comes from a `Role:` prefix in the title, how the session ran or the kind of work it did.
- `hub.spokes`: other computers to combine into one view. See [Several computers](SEVERAL-COMPUTERS.md).
- `activity`: screen time detail on a Mac. `apps` holds your own rules that name apps and sites, and `hosts` limits which ActivityWatch watchers are read. See [Screen time](SCREEN-TIME.md).

## Engines

`engines` sets each limit tile to `"auto"` (the default), `"off"`, or `"on"` (keep a free plan's own allowance on screen):

```json
"engines": { "codex": "off" }
```

On `auto`, an engine reads Off instead of an old number when its client is signed out, when the account reports a free plan, or when it has had no reading for a day. When Claude Code is signed out, the menu bar icon reads Sign in and names the computer.

## Grok

Set `"grokLimits": true` under `sources` and point `grok` at local files. Both paths are optional. Nothing is sent anywhere.

```json
"grok": {
  "appFolder": "/absolute/path/to/the/Grok Bot app data folder",
  "requestLog": "/absolute/path/to/requests.jsonl"
}
```

`appFolder` gives the weekly limit the Grok Bot app last read. Grok has one weekly limit and no 5-hour one. `requestLog` is one JSON object per line with an ISO time in `at`. Only the count per day is kept. When the app's reading is a day old or its week is over, the requests since then carry it forward as an estimate.

## Gemini and other providers

Gemini's 5-hour and weekly limits come from the installed Antigravity CLI (`agy usage`), which uses its own sign-in. It is read on a Mac where that tool is installed and set up. Where the tool cannot be read, as on Windows and Linux, requests in its transcripts are counted. After a live reading on that computer they are also scaled into an estimate. `providers` holds the settings of each provider, by id. All are optional:

```json
"providers": { "gemini": { "limits": false, "path": "/absolute/path/to/agy" } }
```

- `limits`: `false` turns the provider off. Claude, Codex and Grok use their `sources` keys instead.
- `plan`: the plan to measure an estimate against when the provider does not say which one you have. Only Codex publishes a size, so it matters only there.
- `path`: the Antigravity CLI on a Mac, when Observatory does not find it.

## Estimates

A limit is read live from the provider's own tool when it can be. When it cannot, Observatory counts requests in that tool's local logs and marks the number "estimated". The count is scaled from the last live reading, or measured against the published limit in `scripts/plan-limits.mjs`. Requests made on another computer are not counted. An estimate leads the menu bar icon only while no provider has a live reading, and is then marked, as in "~60%". It is not forecast.

Some limits publish no size: Claude, Grok, and the 5-hour and weekly Gemini limits. Until the first live reading there is nothing to measure against, so the row shows the plain count of requests in that window's length, for example "37 requests" with "on this computer, limit not read yet". A count is not a percent. It has no bar, never leads the icon or the headline and is not forecast. With several computers, a live reading or an estimate from any of them comes before a count, and a count added up from two says "on 2 computers". The first live reading replaces it.

When a limit was never read, the row also says what to do, for example "Sign in to see this limit". While no limit was ever read, the icon says "Not read yet", the headline says "No limit read yet" and there is no bar under it. "Unknown" is for a limit that was read before and has no number now, or that a computer which could not be read may have read. With every limit turned off, both say "Off". "Not set up" means the tool is not installed on this computer.

Setup takes a first reading before it finishes and prints one line for each provider. It stops after 45 seconds, and a failed reading does not fail setup. While a provider that is set up has never been read, Observatory tries again after about a minute, up to three times, then goes back to every five minutes. It never asks a provider sooner than that provider's own wait after a failure.

Each provider is one file in `scripts/providers/`. The interface is described in `scripts/providers/index.mjs`.

## Networks with their own certificate authority

Some workplace and school networks inspect encrypted traffic with their own certificate. Claude Code then cannot sign in or renew its sign-in ("unable to get local issuer certificate").

Claude Code trusts an extra certificate file only through `NODE_EXTRA_CA_CERTS`. Set it in your shell profile to that network's PEM file, then run `npm run setup` again. The apps start at login without your shell, so setup records the file as `claude.caCertificates` and passes it to every Claude Code process Observatory starts. If you set `CLAUDE_CODE_CERT_STORE` (`system`, `bundled` or both), setup records it the same way as `claude.certStore`. When your shell sets neither, setup takes them from the `env` block of Claude Code's own settings file, which it only reads. Observatory does not change your shell profile or the system's trusted certificates.

`npm run doctor` checks the same things: Claude Code missing, signed out, a Console account instead of a subscription, or a certificate it cannot trust. An Anthropic Console sign-in, an API key or a cloud provider has no subscription limits, so sign in with `claude auth login --claudeai`.

## Self-check

After every run the hub checks what it read. A metric that reads Unknown or late on a computer that is on, with its source on, is a problem. Problems are kept in the data folder. One that lasts 30 minutes can file a ticket in a Markdown work queue (a table whose first column is the row number):

```json
"selfCheck": { "tickets": { "file": "/absolute/path/to/QUEUE.md", "lock": "/absolute/path/to/lock-program", "engine": "agent", "commit": true } }
```

- `lock` is optional: a program that prints `free` for `<lock> status` when no one holds it, and runs `<lock> run <owner> -- <command>` with the lock held. When it is not free, the ticket waits for the next run. A lock ending in `.js`, `.mjs` or `.cjs` runs with Node.
- `engine` is optional: the text for the table's Engine column, `agent` by default.
- `commit` commits only that file with git.
- A ticket is filed once per computer and metric, and again only if the queue no longer has it open and the problem is still there a day later. Filing stops after two minutes per run.

## Raw archive

`"archive": { "folder": "/absolute/path" }` keeps every reading as JSON Lines, one file per computer and day. See [Raw archive](RAW-ARCHIVE.md).

## How the numbers are made

- Collection runs every five minutes. `npm run tick` runs one by hand. **Refresh** in the panel reads every source again, and opening the panel on a reading more than a minute old does the same.
- The forecast is worked out once per reading and stored, so the dashboard, menu bar, tray and `npm run status` show the same words. It uses each limit's pace over the last hour and its average pace since the last reset. Once a few days of readings are stored, it gives a range from how far its own earlier forecasts missed. A window that has just reset reads "Too early to forecast" until a tenth of it has passed. `node scripts/harness/forecast-backtest.mjs --fictional` replays the forecast over made-up readings, and `--db` over your own.
- A commit counts for the session that last wrote in that repository in the 20 minutes before it, so commit counts are estimates. A commit pulled in, or made by hand in that time, can count too.
- Token totals leave out cache reads, which are shown on their own. Tokens are saved per day, so a day stays counted after Claude Code deletes its old transcripts.
- Limits are account-wide and are not added across computers. Token and screen time sums across computers are labeled "not deduplicated".
- On a Mac the percent used sits beside the menu bar icon. On Windows it leads the tray tooltip. An empty tube with no star means the limit is off.
