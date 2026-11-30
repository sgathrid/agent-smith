# Agent Smith <picture><source media="(prefers-color-scheme: dark)" srcset="docs/logo/smith-shades-opencode-shadow.svg" /><source media="(prefers-color-scheme: light)" srcset="docs/logo/smith-shades-opencode-shadow.svg" /><img alt="" src="docs/logo/smith-shades-opencode-shadow.svg" height="45" align="center" /></picture>

**Claude delegates. Other models work. You see it happen.**

Agent Smith brings Codex, OpenCode, agy, and Kimi into Claude Code's delegation workflow—with native task-list entries, live progress above your prompt, and worker transcripts inside your terminal.

- **Delegate across providers.** Ask Claude to hand off a review, implementation, or verification task in plain English.
- **Keep working.** Workers run in the background. Claude gets notified when they finish, without repeatedly asking for status.
- **See what they're doing.** Follow tool calls, see which workers have gone quiet, and inspect failures as they appear. Open `/forge` for the details.

> Have Codex review the changes on this branch. Call the worker Ada.

<img width="1624" height="1004" alt="Screenshot 2026-11-07 at 12 06 45 PM" src="https://github.com/user-attachments/assets/8165f273-912e-4f91-bba7-e4c593e2afb6" />


## Install

You need **Node.js 22.18+**, a current **Claude Code**, and at least one worker CLI (`codex`, `opencode`, `agy`, or `kimi`) installed and authenticated. Agent Smith uses those CLIs and their configured accounts. Claude models are off by default, whether through the `claude` provider or a Claude model served by agy, opencode or kimi: they are hidden from `list_capabilities` and refused at spawn. Set `AGENT_SMITH_ALLOW_CLAUDE=1` in the environment that starts Claude Code to allow them. Kimi Code CLI (`kimi`) is installed from [MoonshotAI/kimi-code](https://github.com/MoonshotAI/kimi-code).

Install for **all your projects**:

```sh
claude plugin install agent-smith --marketplace sgathrid/agent-smith
```

Or from inside Claude Code: `/plugin install agent-smith --marketplace sgathrid/agent-smith`.

Restart Claude Code. The plugin bundles its runtime; no clone or npm install is needed.

**Only one repository?** Run the same command from inside it with a scope:

- `--scope local`: just you, in this repository.
- `--scope project`: everyone who clones it. Commit `.claude/settings.json`.

Pick one scope. Installing in two means two copies to keep updated.

<details>
<summary>If your Claude Code doesn't recognize <code>--marketplace</code></summary>

Add the marketplace, then install the plugin:

```text
/plugin marketplace add sgathrid/agent-smith
/plugin install agent-smith@agent-smith
```

The combined install requires Claude Code v2.1.275+ inside a session or v2.1.292+ from the shell. See [Claude Code's plugin installation guide](https://code.claude.com/docs/en/discover-plugins#add-a-marketplace-and-install-in-one-command).

</details>

### Updates

Update the scope you installed in, then restart Claude Code.

In a session, open `/plugin`, go to **Installed**, select Agent Smith in that scope, and choose **Update now**. Or use your shell, refreshing the marketplace first:

```sh
claude plugin marketplace update agent-smith
claude plugin update agent-smith@agent-smith --scope user    # all projects
claude plugin update agent-smith@agent-smith --scope local   # run inside the repository
claude plugin update agent-smith@agent-smith --scope project # run inside the repository
```

Always pass `--scope`. Without it, a command run inside a repository can update that repository's install and leave your user-wide one behind.

To update automatically, run `/plugin`, open **Marketplaces**, select `agent-smith` and choose **Enable auto-update**. Otherwise Agent Smith shows a short session-start toast naming the new version (`agent-smith v0.5.0 available · /plugin`); update in `/plugin`, then restart Claude Code. It skips that check when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set.

**Upgrading to 0.5.0:** `resume_job` and `steer_job` were replaced by `follow_up` and `steer`. If your Claude Code permission allowlist includes `mcp__plugin_agent-smith_agent-smith__resume_job` or `mcp__plugin_agent-smith_agent-smith__steer_job`, update those entries to `mcp__plugin_agent-smith_agent-smith__follow_up` and `mcp__plugin_agent-smith_agent-smith__steer`.

To remove it: `claude plugin uninstall agent-smith@agent-smith --scope <scope>`, run inside the repository for `local` or `project`.

## Try it

Start with a review in a repository that has changes:

> Use Agent Smith to have Codex review my diff for bugs and missing tests. Call the worker Ada. Don't change any files.

Ada appears in Claude Code's task list and the live worker band above your prompt. You can keep talking to Claude while the review runs.

When an agy worker starts sub-agents of its own, such as a `/swarm` team, the band lists them under its row and `/forge` shows them. You can open one to read what it did, but you cannot message or steer it.

| To… | Do this |
|---|---|
| See this session's workers | Run `/forge` |
| Inspect Ada's activity and report | Run `/forge Ada` |
| Open a worker from the live band | Press its number (`1`–`4`) with an empty prompt |
| Inspect a tool call | Press `Enter` on its row in the worker view |

When Ada finishes, Claude receives a completion notice and can read the report. Continue the same worker conversation:

> Ask Ada for a minimal reproducer for her top finding.

Follow-ups queue a message for a running worker (read at its next step on Claude, or when the turn ends on other providers) or start a new turn on an idle one. Steers interrupt a running worker right away.

## Put different models to work

**Build, review, fix:**

> Have agy implement 30-minute idle session expiry. Then have Codex review the diff, and send the findings back to the original agy worker to fix. Require `npm test` to pass.

**Verify a change:**

> Have GPT-6.1-Sol run the relevant tests for this change and report any failures. Don't edit the code.

**Get another perspective:**

> Have Deepseek Flash v4.1 in OpenCode review the proposed design for failure modes before we implement it.

**Second opinion from Moonshot:**

> Have Kimi review the diff for edge cases we missed. Don't edit anything.

Name the provider you want. Claude discovers the installed providers and available models; you don't need to write tool calls or pipeline JSON.

When you attach checks such as `npm test`, Agent Smith runs them after the worker exits and records whether they pass. A finished process and accepted work are tracked separately.

## Pair it with Construct

[Construct](construct/README.md) is a separate, optional plugin in this marketplace: user-invoked skills for understanding, designing, reviewing, debugging and verifying code in any repo. Its skills ask for "a reviewer on another model" when it matters, and Agent Smith is one way to have one.

```sh
claude plugin install construct --marketplace sgathrid/agent-smith
```

## How it fits into Claude Code

Agent Smith is a Claude Code plugin: a delegation skill, an MCP server that runs the provider CLIs, and an integrated terminal UI. Workers appear in the **native task list**; the live band and `/forge` show their activity, results, and check output.

These are external workers integrated into Claude Code, not sessions created by its built-in `Agent` tool. Each uses its own provider's permissions. In particular, **agy runs unrestricted by default** and can be restricted, while **Kimi is always unrestricted** — its print mode cannot prompt or be restricted, and read-only modes are not enforced for it. An explicit `unrestricted: true` is honoured without a prompt unless `AGENT_SMITH_CONFIRM_UNRESTRICTED=1` is set. Review restrictions otherwise vary by provider. See [provider permissions](docs/CONFIGURATION.md#harness-default-sources).

For parallel workers editing code, give each its own git worktree. Worker state and reports live in `.agent-smith/` within your project.

## Develop Agent Smith

Clone, install dependencies, and enable the local plugin:

```sh
git clone https://github.com/sgathrid/agent-smith.git
cd agent-smith
npm install
npm run setup:claude
claude
```

`setup:claude` builds and validates the plugin, enables it in this checkout's `.claude/settings.local.json`, and checks provider CLI compatibility. Authenticate your chosen provider separately, then try the review prompt above.

To use your local build in another project, run this from the Agent Smith checkout, then restart Claude Code in that project:

```sh
node scripts/agent-smith.mjs setup --local --repo /absolute/path/to/project
```

```sh
npm run verify         # Typecheck and tests with fake providers; no model calls
npm run smoke          # End-to-end MCP smoke test with fake providers
npm run build:plugin   # Rebuild the plugin after source changes
npm run bump           # Release: raise the version (patch; -- minor, -- major) and rebuild
```

Restart Claude Code to load the rebuilt plugin. For real provider testing, see the [smoke-test guide](docs/SMOKE.md).

Before you open a pull request that changes the plugin, run `npm run bump` (or `npm run bump -- minor`, `-- major`) to raise the version and rebuild, and commit the result. Users only receive a higher version, and CI checks both. [AGENTS.md](AGENTS.md) explains why, for people and coding agents alike.

## Reference

- [Configuration](docs/CONFIGURATION.md) — models, permissions, MCP tools, standalone CLI, and environment variables.
- [Terminal UI](the-codes/surfaces/mod/README.md) — worker views, keyboard controls, and session tracking.
- [Architecture](docs/ARCHITECTURE.md) — execution, progress, acceptance checks, and completion notifications.

<details>
<summary>Update, uninstall, and troubleshoot</summary>

**Update or uninstall?** Follow [Updates](#updates) above and use the scope you installed in. Restart Claude Code after updating.

**Update says you're current, but the toast keeps appearing?** Your copy of the marketplace is stale. Run `claude plugin marketplace update agent-smith`, then update again in the same scope.

**Provider unavailable?** Make sure its CLI runs and is authenticated in the shell you launch Claude Code from, then restart Claude Code. From a source checkout, `node scripts/agent-smith.mjs doctor` checks CLI compatibility, but does not test authentication or model access.

**No progress UI or completion notice?** Restart Claude Code after installation and check that Agent Smith is enabled in `/plugin`.

**Releasing a change?** Run `npm run bump` (or `-- minor`, `-- major`) and commit the result. Claude Code caches plugins by version.

</details>

[MIT licensed](LICENSE).
