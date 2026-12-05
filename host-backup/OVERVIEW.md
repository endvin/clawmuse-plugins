# Host backup and restore

Create a local snapshot of ClawMuse sessions, host and plugin settings, schedules, and registered project and workspace files. Git metadata and uncommitted files are included. ClawMuse saves agent records and, on hosts that have it, a consistent copy of the SQLite session-history database. The plugin also captures native session directories it finds for Codex, Claude Code, and Pi.

Install on each compatible ClawMuse host where you want backups. The minimum version is 1.6.1-beta.5. Open Host backup and restore in the host's plugin settings and select Back up. The snapshot stays on that host. Set `CLAWMUSE_BACKUP_DIR` in the host service environment to use a dedicated external location. Snapshots include project files and host keys. Use owner-only access and an encrypted disk.

Choose a snapshot and confirm restore. After the plugin schedules the restore, stop the host service normally. Read `restore-status.json` in the backup directory, then start the service once the restore finishes. It verifies the snapshot and keeps the files it replaces. Use the original ClawMuse version, operating system, and absolute paths. See the [offline restore instructions](OVERVIEW.zh-CN.md#恢复) if the host service can no longer start.
