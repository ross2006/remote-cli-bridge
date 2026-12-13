# Remote CLI Bridge for Cindy

One **Remote CLI Bridge** provider connects Cindy to CLI agents over SSH. Each account keeps its own login on the SSH host, model allowlist, chat history and usage. The bridge starts the CLI on demand. There is no Cindy installation or bridge daemon on the SSH host.

## Follow a workspace command

Expand the command in Cindy to see the filtered input, job reference, elapsed time and output preview. A long Mac command updates its original card while the CLI polls Wait. The preview uses complete lines from the captured output, so programs that buffer output may show only elapsed time. A nonzero exit marks the card as failed. The final result shows the exit code, elapsed time and combined stdout and stderr. Commands with no output say so explicitly. Long previews are shortened. Save full results to a file in the workspace.

These cards cover tools executed through the bridge. Tools internal to an external CLI may not be reported. Cross-device tasks use the controller's result and may lack a numeric exit code. Permission requests still use the original arguments. Commands and output can become part of Cindy chat history. Keep sensitive data out of commands and printed output even with filtering enabled.

### If Claude Code requests a missing host tool

During a cross-device task, a skill or model may request a native shell or file tool that the remote CLI does not provide. When the CLI explicitly confirms the tool was unavailable, Cindy shows a failed tool card and the session can continue through the approved workspace tools. The bridge never reruns the command on another computer. It still stops the task if the CLI exposes unexpected tools or cannot confirm the rejection. Check saved outputs before retrying an interrupted task.

## Set up a connection

1. Install and sign in to your CLI under the remote OS user. Check noninteractive SSH access, the CLI path and the host key. Use a dedicated, trusted account. Separate users or launchers with independent data directories are needed for multiple logins on the same host.
2. Install the .cindy file using **Plugins → Add plugin → Install from file**. Review the Node permission. On a Mac, go to **Settings → Providers → Remote CLI Bridge → Add account**. The bridge opens a temporary page on this Mac in your default browser. You can select an existing proxied profile or add a new SSH connection.
3. Choose your CLI, enter a recognizable account label, server IP, SSH username, port and private key **path**. Enter your dedicated SOCKS5 port and expected exit IP. Never paste a private key, password or access token. Enable project commands only if needed. **连接并绑定** checks the proxy and remote CLI, saves the profile locally and binds it to the Cindy account. The check cannot guarantee model access or subscription validity.
4. Start a local chat with the desired account. Use the model switches in Providers. Cindy manages disabled models under **Disabled**. Use the account's `models` list for a strict allowlist. Choose reasoning effort when the active CLI reports supported levels. Usage details depend on the CLI and account. Missing usage does not mean zero consumption.

**Available** means the connector can accept account setup. An account must be bound to start a chat. The login page listens on loopback only. It closes on binding, cancellation or after ten minutes. If the page expires, start again from Add account. To edit a saved connection, use **Open plugin**. On hosts without the Mac setup page, use the plugin editor and enter your saved profile ID in Cindy's account dialog.

Profiles live in `~/.config/cindy-remote-cli/profiles.json`. The editor keeps stored addresses, SSH usernames and key paths off the page. Blank fields for these values preserve existing settings. To change an already bound account's SSH route, add a new profile and bind it separately. Legacy, direct and demo profiles remain file-managed. Advanced users can refer to [profiles.example.json](profiles.example.json). Its addresses are placeholders.

### Upgrading from 0.1.x

Version 0.2 uses one provider declaration and keeps the original Claude account key. Reconnect former Codex, OpenCode and ACP accounts under Remote CLI Bridge using the same profile IDs. Older chats bound to a removed provider may require a new chat. The plugin never rewrites old Cindy account records. All CLI types share a limit of **32 accounts** and a catalog of **200 models**. Cindy can still show each connected account separately. The catalog merges identical model IDs and shows common effort levels. The active session rechecks model and effort choices against its own account.

## Drivers

| Driver | Remote command and features |
| --- | --- |
| `claude` | Claude Code print mode with model and effort selection, turn tokens and reported rate limits. For a compatible signed-in CLI set `claudeAuth` to `existing`. The legacy default `bare` requires credentials supported by that CLI's bare mode. |
| `codex` | Codex app-server with model selection, reasoning effort, turn tokens and account rate limits when available. |
| `opencode` | OpenCode ACP, including GLM and OpenRouter configured on the host. Use exact model IDs. |
| `antigravity`, `grok` | Antigravity and Grok Build ACP. Compatible Antigravity versions also report quota. |
| `kimi`, `qwen`, `deepseek`, `minimax`, `codebuddy` | Kimi Code, Qwen Code, DeepSeek Harness, MiniMax Code and CodeBuddy ACP. Model controls and tokens depend on the CLI. |
| `acp` | Another ACP v1 CLI. Supply `command` and `acpArgs`. |

Use `command` for an absolute executable path if needed. The remote `cwd` defaults to `/tmp`. Reopening an ACP conversation requires resume or load support. The bridge accepts text prompts. It sends the last user text block and drops the Cindy host briefing.

## Projects and permissions

**General command access.** The Mac runner accepts arbitrary shell pipelines, installed command-line tools, compilers and project scripts, subject to the sandbox. There is no language or executable allowlist. Check availability with `command -v`. Tools must work offline and cannot require SSH, private account files, GUI automation or access outside the permitted roots.

It searches system tools, Apple Command Line Tools, standard Homebrew and MacPorts installations, common runtime managers and local binary directories. Those tool directories are readable inside the sandbox. Keep credentials out of them. For another tool, place a self-contained distribution in `~/.local/opt/<tool>/bin` or the project's `.tools/bin`. Scripts inside the project can also be invoked by relative path. External symlinks do not grant access to their destination. Shell startup files, background services and the user's environment are not inherited.

- **Chat only** is the default. A remote CLI may have tools on its own host. It has no bridge access to your project in this mode.
- **Selected Mac project** is opt-in. Set a free `workspacePort` above 1023, open a new local chat and choose a specific project folder under your home directory. The bridge starts a restricted command runner at that exact root. For example, ask for a summary of `3/scores.csv` saved as `3/summary.txt`. Review each requested command in Cindy. Commands can modify and delete project files. Keep backups and keep sensitive data outside the project. The runner uses macOS sandbox-exec, a temporary home, UTC, selected installed runtimes and a network deny rule. It blocks common SSH and credential paths. System tools and packages must already be installed and readable. It does not scan subfolders to choose a working directory. A changed root or workspace mode requires a new chat.
- **Allow remote use** supports same-account Claude Code tasks when a Claude profile is configured. Enable it in Cindy on the bridge computer if desired. The initiating computer supplies its Cindy executor. The plugin checks that endpoint, keeps its bearer credential locally, sends only selected tool descriptions and filtered text results to the CLI, and requests approval through Cindy. Permissions and isolation on the initiating computer depend on its own executor. The bridge computer's local project runner is never a fallback. Guest tasks, host-only tasks and cross-device requests to other drivers are rejected. A mixed catalog can show the switch on an unsupported account.
- **Synthetic demo** is separate. Set `samplePort` instead of `workspacePort` and start a message with `/sample` to request `run_sample_analysis`. Results are written under `~/.config/cindy-remote-cli/results/`. Ordinary prompts cannot run this example.

Tools require SSH loopback remote forwarding with GatewayPorts set to no or clientspecified. Use different ports for simultaneous connections to the same host. The bridge creates a random per-session endpoint. The task host and its administrator must be trusted. Native ACP drivers must support HTTP MCP and permit the tool. Codex runs with a read-only remote sandbox. The bridge denies arbitrary client-side requests from third-party ACP servers.

The plugin has no fixed wall-clock limit on a prompt. Longer foreground Mac commands return a job ID after 30 seconds. The CLI should poll **Wait** until completion. Cancel, turn end and closing a session stop outstanding commands. Avoid detached background work. Connection setup and probes have deadlines. Cindy, the CLI, SSH or an upstream service may still interrupt a run. Check saved outputs before retrying. Tool input and output sizes are bounded. Write large results to project files and return summaries.

## Privacy and trust

Use a single trusted upstream on a dedicated loopback SOCKS5 port with no direct route or failover. Set `proxy.expectedPeer` to the expected exit address. The bridge checks the exit via HTTPS to a numeric destination and checks the peer seen by the SSH host before starting the CLI. If the proxy routes these destinations differently, SSH can expose the wrong address before the second check fails. The plugin never falls back to direct SSH. The optional `direct: true` explicitly exposes the connection's source address to the SSH host.

The bridge filters common IP addresses, DNS configuration, regional settings, local paths and credential patterns from outgoing text. Filtering cannot reliably catch encoded secrets or all location clues. Prompts and approved tool output can reach the SSH host and model service. Treat files as untrusted input and review commands before allowing them. Use a trusted project and a trusted remote CLI.

## Development

Run `node --test tests/*.test.cjs` and `python3 build.py --source`. The packager includes only named files, strips local timestamps and rejects example SSH targets outside documentation ranges. Tests use protocol fixtures and local loopback connections. The Mac workspace test runs on macOS. No vendor account is required for the test suite. The plugin has no runtime npm dependency. This independent MIT-licensed project is unaffiliated with Cindy or the CLI vendors.

[Cindy harness reference](https://github.com/makecindy/cindy/blob/v0.1.172/apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-harnesses.md) · [Claude Code](https://code.claude.com/docs/en/headless) · [OpenCode providers](https://opencode.ai/docs/providers)
