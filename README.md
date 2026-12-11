# Remote CLI Bridge for Cindy

Remote CLI Bridge is an independent Cindy plugin that connects a **local Cindy chat** to CLI agents running under your account on an SSH host. It uses Cindy's ACP engine interface and starts the installed CLI over SSH on demand. It ships no remote daemon, vendor binary, credential, or proxy configuration from any real machine.

Supported CLIs include **Codex**, **Claude Code**, **Antigravity**, **Grok Build**, **OpenCode** (including GLM and OpenRouter), **Kimi Code**, **Qwen Code**, **DeepSeek Harness**, **MiniMax Code**, and **CodeBuddy**.

[Source code](https://github.com/ross2006/remote-cli-bridge) · [Downloads](https://github.com/ross2006/remote-cli-bridge/releases)

## Supported connectors

| Cindy entry | Remote CLI | Models and usage |
| --- | --- | --- |
| Remote Codex | `codex app-server --listen stdio://` | Live models, turn tokens, and available account rate limits |
| Remote Claude CLI | `claude --bare -p` | Profile-specific models and turn tokens. Configure a supported headless credential on the SSH host. |
| Remote OpenCode | `opencode acp` | Models configured in that OpenCode account, including Z.AI GLM and OpenRouter, plus reported turn tokens |
| Remote ACP | `agy acp`, `grok agent stdio`, `kimi acp`, `qwen --acp`, `dsh --profile acp`, `mcode acp`, `codebuddy --acp`, or a custom ACP v1 command | Models and usage reported by the CLI. Supported Antigravity logins with CLI 1.5.22+ also expose account quota. |

The public Claude adapter uses supported programmatic authentication. Each CLI manages its own credentials and billing on the SSH host. To use GLM or OpenRouter, connect that service in the remote OpenCode installation and put its exact model IDs in the profile. [Z.AI setup for OpenCode](https://docs.z.ai/devpack/tool/opencode) · [OpenCode providers](https://opencode.ai/docs/providers)

## Configure and manage accounts

1. Install and authenticate the CLI on each SSH host under the remote OS user you will connect with. Ensure the CLI is in that user's noninteractive PATH, or put its absolute path in `command`. Configure the verified host key in the local `knownHostsFile`.
2. Copy [profiles.example.json](profiles.example.json) to `~/.config/cindy-remote-cli/profiles.json`. Add a named profile per host and account. Profile IDs such as `claude-west` and `claude-east` identify separate connections, even when they use the same CLI. Use different remote OS users or different remote launchers with separate auth and data directories when two accounts use the same VPS. Keep these launchers and all credentials on their respective hosts.
3. Install the `.cindy` package through **Plugins → Add plugin → Install from file**. Review the Node permission prompt. Open **Settings → Providers**, select the applicable connector, and add each profile as a **separate provider**. Choose **Connect a remote profile** and enter the local **profile ID**. This field takes a name from the file. Do not enter a key or a password.
4. Pick an independent provider in **New → Local**. Manage each provider's model switches in its own **Settings → Providers** page. A profile's optional `models` array enforces exactly which IDs that connection accepts. For example, a Claude profile may keep Haiku and a separate Claude profile may keep Sonnet. The parent connector publishes a shared inventory for Cindy's picker. An individual profile refuses any model outside its own allowlist. **Usage details** reflects data the selected account's CLI makes available.

Cindy 0.1.172 limits each connector's account records to 32. The generic Remote ACP connector shares that limit across its drivers. Keep older `version: 1` files for single-account connections or migrate to `version: 2` to give each account a separate provider.

The `driver` field accepts `codex`, `claude`, `opencode`, `antigravity`, `grok`, `kimi`, `qwen`, `deepseek`, `minimax`, and `codebuddy`. For another ACP v1 CLI, set `driver` to `acp` and provide `command` and `acpArgs`. The working directory `cwd` defaults to `/tmp` on the SSH host. Reopening a native ACP conversation requires the CLI to advertise resume or load. This release forwards text prompts.

## Network and tool boundaries

- Use a dedicated loopback SOCKS5 port with a single, trusted upstream and no direct or failover routes. Configure this in Clash or another compatible proxy before connecting. Provide that upstream's exit address as `proxy.expectedPeer`. The connector checks the SOCKS exit over HTTPS to a numeric address before starting SSH and checks the peer seen by the SSH host before launching the CLI. Use the pinned listener for **all** traffic on that port. A general rule-based listener can route the public probe and the SSH destination differently, and the destination can see an incorrect source address before the remote check aborts.
- `direct: true` is an explicit opt-in for connections where the remote host may see your direct source address. Omit it for a proxied profile. The plugin never falls back from SOCKS to direct SSH. SOCKS itself can see your source address.
- Cindy's host briefing, working directory and registered tools are not passed through. The bridge sends the final user text block and filters common IPv4, IPv6, DNS configuration lines and local paths. This is a filter for common patterns, not a data-loss prevention system. The text and any tool summary you choose to send are visible to the SSH host and the configured inference service. Remote agents may use their own remote workspace and remote tools according to their CLI settings.
- The bridge declines local terminal, filesystem and permission requests from remote ACP servers. In Codex it uses the read-only remote sandbox and no automatic approvals. It does not mount your Mac workspace. Use an SSH account and a remote directory you trust.

### Run the Mac sample analysis

Set a free port such as `"samplePort": 18457` on the engine profile. The remote SSH account needs loopback remote forwarding, with `GatewayPorts no` or `clientspecified`. The endpoint is bound to loopback on both ends and guarded by a random per-connection URL. Use different remote ports for simultaneous chats. Native ACP engines must advertise HTTP MCP to use this option.

Open a new chat and ask the agent to call **run_sample_analysis** once and explain the difference between the two group means. The built-in tool uses synthetic data and accepts no paths, files, or commands. Results go under `~/.config/cindy-remote-cli/results/<run-id>/`. A completed turn saves `summary.json`, the interpretation when text was returned, and usage when the CLI provided token counts. Expected means are 10 and 14. This tool is independent of any local installation of Python.

## Reasoning effort and model visibility

Choose an effort from the model's Customize menu when the remote CLI advertises supported levels. Codex reads the App Server model catalog. Claude Code reads the headless model catalog and remote effort setting when available. Native ACP connectors expose the selected model's `thought_level` options when their CLI supports them. The available levels depend on the remote account, model, and CLI version.

Cindy currently manages closed ACP models under **Settings → Providers → Models → Disabled**. Turning off a model removes it from the chat picker. The per-profile `models` list also limits the models the bridge accepts for that account.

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
