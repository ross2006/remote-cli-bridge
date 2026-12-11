# Remote CLI Bridge for Cindy

Remote CLI Bridge is an independent Cindy plugin that connects a **local Cindy chat** to CLI agents running under your account on an SSH host. It uses Cindy's ACP engine interface and starts the installed CLI over SSH on demand. It ships no remote daemon, vendor binary, credential, or proxy configuration from any real machine.

[Source code](https://github.com/ross2006/remote-cli-bridge) · [Downloads](https://github.com/ross2006/remote-cli-bridge/releases)

## Support in 0.1.0

| Engine | Runtime on your SSH host | Models and usage |
| --- | --- | --- |
| Codex | A current Codex CLI with `codex app-server --listen stdio://` | Live model catalog, per-turn tokens and account rate-limit windows when the app server supplies them |
| Claude CLI | Anthropic's unmodified Claude Code with documented `--bare -p` and `stream-json` support | Configurable model list and per-turn tokens. Use an Anthropic-supported authentication method for headless integrations, such as an API key configured on the SSH host |
| Antigravity | Antigravity CLI 1.5+ with `agy acp` and its own saved login | ACP model discovery and usage fields when reported by the agent. Account quota through `agy usage --json` on 1.5.22+ when the login supplies it |
| Grok Build | Grok Build with `grok agent stdio` and its own cached sign-in | ACP model discovery and usage fields when reported by the agent. For account credit usage, use the vendor's `/usage` |

The public Claude adapter does not implement subscription login or the private subscription quota endpoint. Sign-in and billing are handled by the CLI and provider where the CLI runs. The plugin never asks for credentials in Cindy. Native ACP model lists may vary by CLI release and authentication; `models` lets you provide a list manually. Continuing a disconnected Antigravity or Grok conversation requires the CLI to advertise ACP resume or load. Text is supported in this release.

## Install and configure

1. Install the CLI on the remote host, and authenticate using its official workflow as the remote OS user that SSH will use. Ensure the executable is available to a noninteractive SSH command. Set `command` to its absolute path on the server if needed. A remote Claude installation that needs an environment variable can use a private, user-owned remote launcher that loads it and runs the original CLI. The launcher's path goes in `command`.
2. Copy [profiles.example.json](profiles.example.json) to `~/.config/cindy-remote-cli/profiles.json` on the Cindy computer. Keep only the engine blocks you want. Replace the example address, proxy exit, user, and key path. The `host` is a literal IPv4 or IPv6 address. The host key must already be verified and present in the configured `knownHostsFile`. Use a dedicated key for this host.
3. In Cindy 0.1.172 or later on macOS, open **Plugins → Add plugin → Install from file** and select the `.cindy` file. Review the Node permission prompt. Open **New → Local** and choose an engine beginning with **Remote ·**. Open **Usage details** in the chat for available account quota. Reopen the picker or refresh the plugin after a profile change.

For another ACP v1 CLI, use one of the two native ACP preset slots. Set its `command` and `acpArgs` in the local profile, then rename that provider in Cindy. The manifest exposes four slots, one for each preset. `cwd` defaults to `/tmp` on the SSH host and may be set to a dedicated remote directory if the CLI expects one.

## Network and tool boundaries

- Use a dedicated loopback SOCKS5 port with a single, trusted upstream and no direct or failover routes. Configure this in Clash or another compatible proxy before connecting. Provide that upstream's exit address as `proxy.expectedPeer`. The connector checks the SOCKS exit over HTTPS to a numeric address before starting SSH and checks the peer seen by the SSH host before launching the CLI. Use the pinned listener for **all** traffic on that port. A general rule-based listener can route the public probe and the SSH destination differently, and the destination can see an incorrect source address before the remote check aborts.
- `direct: true` is an explicit opt-in for connections where the remote host may see your direct source address. Omit it for a proxied profile. The plugin never falls back from SOCKS to direct SSH. SOCKS itself can see your source address.
- Cindy's host briefing, working directory and registered tools are not passed through. The bridge sends the final user text block and filters common IPv4, IPv6, DNS configuration lines and local paths. This is a filter for common patterns, not a data-loss prevention system. The text and any tool summary you choose to send are visible to the SSH host and the configured inference service. Remote agents may use their own remote workspace and remote tools according to their CLI settings.
- The bridge declines local terminal, filesystem and permission requests from remote ACP servers. In Codex it uses the read-only remote sandbox and no automatic approvals. It does not mount your Mac workspace. Use an SSH account and a remote directory you trust.

### Run the Mac sample analysis

Set a free port such as `"samplePort": 18457` on the engine profile. The remote SSH account needs loopback remote forwarding, with `GatewayPorts no` or `clientspecified`. The endpoint is bound to loopback on both ends and guarded by a random per-connection URL. Use different remote ports for simultaneous chats. Native ACP engines must advertise HTTP MCP to use this option.

Open a new chat and ask the agent to call **run_sample_analysis** once and explain the difference between the two group means. The built-in tool uses synthetic data and accepts no paths, files, or commands. Results go under `~/.config/cindy-remote-cli/results/<run-id>/`. A completed turn saves `summary.json`, the interpretation when text was returned, and usage when the CLI provided token counts. Expected means are 10 and 14. This tool is independent of any local installation of Python.

## Development and verification

```sh
node --test tests/*.test.cjs
python3 build.py
```

No runtime npm or Python dependency is required on the Cindy computer. The build uses Python's standard library to write the cartridge archive. The source includes protocol fixture tests for each CLI and a test of the real loopback MCP server. These tests don't log into real provider accounts. A separate isolated smoke run verified model listing and thread creation against a real Codex app server without sending a model prompt. Run a logged-in smoke test on your own configured SSH targets before relying on a given provider. The source is MIT-licensed and is unaffiliated with Cindy and the CLI vendors.

- [Cindy harness reference](https://github.com/makecindy/cindy/blob/v0.1.172/apps/desktop/resources/system-skills/cindy-plugin-creator/references/plugin-harnesses.md)
- [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- [Claude Code headless usage](https://code.claude.com/docs/en/headless) and [authentication policy](https://code.claude.com/docs/en/legal-and-compliance)
- [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/) and [quota monitoring](https://antigravity.google/docs/cli/commands/usage/)
- [Grok Build ACP](https://docs.grok.com/build/cli/headless-scripting)
