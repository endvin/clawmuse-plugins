Usage Auto Resume schedules a continue prompt for the same Codex, Claude, or Antigravity agent when a usage limit stops its work. Known resets have a two-minute buffer. Codex and Claude require fresh account and usage checks before sending; Antigravity follows the notice's reset without account or quota verification.

The Auto Resume sidebar screen groups reservations by day, showing time, status, conversation, provider and workspace. Switch a reservation off, delay it by ten minutes, enter another time, or turn the displayed reservations off together. Verification waits show the next check time.

When a reservation is created, updated, paused, canceled, or sent, the plugin updates an inline status card directly inside the conversation timeline and shows a live status control above the composer while a schedule is active. Inline controls pause or resume the reservation, delay it by ten minutes, or open the full schedule screen. When the host supports plugin notifications, new live schedules and delivery failures also send a notification.

## Setup

Select the host that runs your agents, open **Settings → Host → Plugins → Browse**, and install **Usage Auto Resume**. Each host manages the plugin independently.

Requires Paseo daemon and app 0.12.0 or later, plugins enabled, existing CLI logins and a running daemon host. Built-in and derived providers start on; per-provider switches apply immediately. Turning a provider off cancels its pending reservations. Turning it back on does not restore them.

Claude on macOS reads the selected profile’s Keychain or fallback credential file. API-key and external billing routes are excluded.

## Data and limits

The plugin reads agent state, recent notices, provider configuration and CLI credentials. Claude quota checks use the local CLI. Codex account requests use OAuth tokens. Tokens are never saved in jobs or logged. Reservations are stored locally. Resume prompts reach the existing agent's provider through Paseo.

New messages, active turns, archived agents and pending permissions cancel resumes. Unverified Codex/Claude authentication or usage waits. Reservations survive restarts. Checks start when the plugin loads on hosts with a dedicated plugin connection. Older hosts wait for an agent event or for you to open Auto Resume. Subagent continuation depends on the parent's tools.

ClawMuse adds a durable text queue: save follow-ups while quota is exhausted; the existing continue prompt completes first, then queued messages run one turn at a time. Manage the queue from the composer or Auto Resume.
