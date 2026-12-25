# Usage Auto Resume

ClawMuse maintains this directory fork of [babo-jeonguk/paseo-usage-auto-resume](https://github.com/babo-jeonguk/paseo-usage-auto-resume) v1.2.1, imported at `5cb3f5cd161dcd847e2c4d9ee4185c46477b25dd`. The MIT license and upstream notices are retained.

A [Paseo](https://paseo.sh) plugin that automatically asks the same Codex, Claude, or Antigravity agent to continue unfinished work after a usage limit resets. Step away without coming back just to send “continue.”

![Automatic resume reservations grouped by day, with times, switches and conversation links](assets/auto-resume.png)

Actual Paseo web interface with sample reservations. Each row shows what is scheduled to continue or waiting for verification.

- **Pick up in the same conversation.** Resumes are scheduled automatically when a supported agent stops at a usage limit.
- **See what comes next.** Check upcoming resumes across providers and workspaces, including session and weekly resets. Reservations survive daemon and plugin restarts.
- **Adjust when you need to.** Skip one resume, turn the displayed reservations off together, or move a resume to a later time.

## Install and start

Requires **Paseo daemon and app 0.12.0 or later**, with plugins enabled, and the provider CLI already signed in on the daemon host. Select the host running your agents, open **Settings → Host → Plugins → Browse**, and install **Usage Auto Resume**. You can also install from the same directory with the CLI below.

| Provider    | Current behavior                                                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Codex       | Verifies the ChatGPT account, model and subscription usage before sending.                                                                 |
| Claude      | Verifies the claude.ai account, model and subscription usage. On macOS, reads the selected profile's Keychain or fallback credential file. |
| Antigravity | Uses the reset stated in the limit notice; account and usage verification are unavailable.                                                 |

API-key and external billing routes are excluded.

```bash
clawmuse plugin add clawmuse/usage-auto-resume
```

1. Open **Auto Resume** from the sidebar. An empty list is normal until an eligible limit stop is found.
2. Continue using your agents as usual. When a supported agent hits its limit, a resume reservation or verification wait appears automatically.
3. Keep the daemon host awake and running. A reset time in the notice is scheduled with a two-minute buffer without an initial usage lookup. Without a stated time, Codex and Claude look up the account/model usage to choose the schedule. Both require fresh account and usage checks before sending.

A verification wait shows the **next check time**, not a promised resume. If you send another message or the agent is running, archived or awaiting permission, the pending resume is canceled.

## Queue follow-up messages

Use the chat composer’s **补充队列** button to save text while the provider has no quota. The queue lives on the daemon host and remains there when the phone disconnects. Auto Resume sends its normal continue prompt first, then sends one saved message after each completed turn. You can also manage queues from **Auto Resume**.

See [behavior](docs/behavior.md) for pauses, uncertain deliveries, and recovery. The official ClawMuse listing includes the queue extension. It is not a built-in plugin and is not enabled automatically for other hosts.

## Switching an existing installation

Paseo refuses to install over an existing plugin id. Before switching sources, back up the installed source directory, `$PASEO_HOME/plugin-data/usage-auto-resume/` and `$PASEO_HOME/plugin-settings/usage-auto-resume/`. Disable the old plugin, remove its registration, restore the saved provider-settings directory, then install the official ClawMuse listing with the same `usage-auto-resume` id. Removing a managed installation deletes its downloaded source and provider settings; the source backup is also your rollback path. Resume jobs and accepted messages remain in `plugin-data`.

You can switch sources without restarting the daemon. Open **Auto Resume** to review the saved reservations.

## Adjust a resume

Each row shows the time, countdown or verification status, conversation title, provider and workspace.

- **Switch:** off skips this resume. Turn it back on before its time to restore it.
- **+10m / time:** delay by ten minutes or select the time to enter another one. The editor explains the allowed range. Changing the time turns the reservation on.
- **Header switch:** turn the displayed reservations off or back on together. A resume already being sent is left alone.
- **Open button:** go to the existing conversation.

For a verification wait, changing the time moves the next check.

## Choose providers

Open **Settings → Plugins → usage-auto-resume → Settings**. Built-in providers and profiles that extend them, such as `claude-main` or `codex-sub`, are listed with their account when available.

![Provider settings with account labels and individual switches](assets/provider-settings.png)

All supported providers start on, including newly added ones. Turning a provider off cancels its pending reservations, including skipped ones. Turning it back on does not restore canceled reservations. Settings apply immediately and are stored per daemon.

## Data and operating limits

The plugin reads agent state, recent limit notices, provider configuration and CLI credentials. Claude uses the local CLI’s `get_usage` control request. Codex checks its account usage endpoint. Neither check sends a model prompt. Tokens are never saved in jobs or logged. Resume prompts go through Paseo to the existing agent and its provider; reservations are stored locally.

Checks start when the plugin loads on hosts that provide a dedicated plugin connection. Older hosts wait for an agent event or for you to open Auto Resume. Unreadable authentication or usage keeps Codex/Claude in verification wait. Subagent continuation depends on the parent agent's tools.

See [behavior, data access and troubleshooting](docs/behavior.md) for retry rules, storage paths and other limits, or [development](docs/development.md) to contribute. Provider expansion and handoff ideas are tracked in [#3](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/3) and [#4](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/4).

## Credits and license

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md). Inspired by [chat-resume](https://github.com/panrafal/paseo-plugins/tree/main/chat-resume), [paseo-continuity](https://github.com/keefeere/paseo-continuity), [paseo-limits](https://github.com/ortschun/paseo-limits) and [paseo-defer](https://github.com/tomgrin10/paseo-defer).
