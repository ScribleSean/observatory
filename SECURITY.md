# Security and privacy

Observatory runs on your own computers. It has no account, no hosted service and no network listener other than the dashboard on 127.0.0.1.

## What talks to what

- The dashboard server (`serve-local.mjs`) binds to 127.0.0.1. It answers only requests addressed to `127.0.0.1:<port>` or `localhost:<port>`, refuses cross-site reads, accepts only GET and HEAD, and serves only the built pages, `combined.json`, `summary.json` (made from it) and `views.json` (the saved views). It has no write routes and runs no commands.
- The hub connects to each spoke with your existing SSH alias. It runs one fixed command that reads `usage.json` and one that writes `combined.incoming.json`, which the spoke merges itself. SSH runs in batch mode with strict host key checking and no agent, X11 or port forwarding. No Node or other program from this project is needed on the spoke for this.
- Observatory reads Codex limits by asking the installed Codex client, and Claude Code limits with Claude Code's own `/usage` command. It reads Gemini limits with the installed Antigravity CLI's `agy usage` command, only on a Mac where that tool is already set up, and in a sandbox that cannot open a browser. All three use the sign-in those apps already have. To estimate a limit with no live reading, it counts request times in those tools' local logs and keeps no text from them. Observatory does not read or store credentials. **Sign in to Claude** in the panel runs Claude Code's own `claude auth login --claudeai`, and Claude Code handles the browser sign-in and stores its credentials as usual. The panel's progress file holds one plain line and a time, never claude's output or account details. `npm run doctor` opens a TLS connection to Anthropic to see whether the certificate is trusted, and closes it before any request is sent. A certificate file recorded by setup stays in your settings file and is passed to Claude Code only as `NODE_EXTRA_CA_CERTS`. Setup reads two values from the `env` block of Claude Code's own settings file when your shell does not set them (`NODE_EXTRA_CA_CERTS` and `CLAUDE_CODE_CERT_STORE`), never changes that file, and prints nothing from it.
- Observatory makes no model requests.

## What is saved

`usage.json` and `combined.json` hold daily and hourly totals, model names, limit readings and the time each was observed. For each agent session they also hold its title, as the tool named it, plus its counts, model names and the folder names of the repositories it wrote to. They do not hold prompts, responses, window titles, commands, file paths or credentials.

Each session also keeps whether it ran interactively or headless, the kind of its first prompt (such as review or build, not the prompt itself) and the folder name of the git repository it ran in. A working folder that is not a git repository is not kept. These three are kept with titles off too, and name untitled sessions. The daily history behind the dashboard keeps, per computer, tool and day, the totals, the spend split by model, kind of work, how sessions ran and repository folder name, and the 30 largest sessions with a hashed id. Commit ids stay in a private store on that computer and are not copied into a snapshot.

Session titles are on by default. They stay on your computers, but with several computers they travel to the hub over your own SSH connection and back in `combined.json`. Set `"sessions": { "titles": false }` to replace each title with a short hash, keyed with a random secret that is made once per install and never leaves the computer. A hub with titles off also hashes the titles it receives from the other computers before it writes `combined.json`.

The collector keeps a private cache in the data folder (`private-ledger/`) so it can resume reading the agents' transcripts where it stopped. The cache holds file locations, working folders, read positions and short hashes of tool inputs. It is never copied into `usage.json` or `combined.json` and never leaves the computer. The title hash secret is kept next to it.

The tests feed the readers synthetic logs that contain private text and check that the text does not appear in the output.

Local processes running as your user can read these files. That is the trust boundary. Do not expose the dashboard port to a network.

## Reporting a problem

For a security problem, use **Report a vulnerability** on the repository's Security tab, so it stays private until it is fixed. For anything else, open an issue. Never attach real usage records. Use synthetic examples.
