# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm start              # Run bot using .env (dev machine)
npm run start-prod     # Run bot using prod.env (prod server or dev machine targeting prod)
npm run deploy-prod    # Deploy slash commands using prod.env

node deploy-commands.js          # Deploy slash commands to GUILD_ID (instant)
node deploy-commands.js --global # Deploy globally (propagates up to 1 hour)
node list-all-commands.js        # List commands currently registered with Discord
node delete-command.js           # Remove a specific command
node get-role-ids.js             # Print all role IDs from the guild
node generate-broadcast-list.js <input.csv>  # Build data/broadcast-list.csv from a CSV (skips first 6 rows, reads column B)

node create-all-project-groups.js            # One-time: create a channel for every Project Group Tracker tab (--dry-run to preview, --prod for prod.env)
```

There is no test suite (`npm test` is a placeholder). Lint config is in `eslint.config.js` (tabs for indent, Stroustrup braces, trailing commas required, semicolons required).

At runtime the process accepts a typed `stop` command on stdin to trigger a graceful shutdown that saves the member cache before exiting.

### Env files
- `.env` — development values loaded by `require('dotenv').config({ path: path.join(__dirname, '.env') })` in `index.js`. Loading from `__dirname` is intentional so the bot works regardless of CWD; do not change to plain `dotenv.config()`.
- `prod.env` — production values. `start-prod` / `deploy-prod` load it via Node's `--env-file` flag (not dotenv). This exists so the dev machine can deploy/start against production.
- `credentials.json` — Google service-account key, read directly by `utils/sheets.js`. Not in repo.

## Architecture

### Entry flow
`index.js` builds the `Client`, then dynamically loads every `.js` under `commands/*/` into `client.commands` and every `.js` under `events/` as a Discord event listener. Each command file must export `{ data, execute }` (and optionally `cooldown`, `autocomplete`, `continueVerification`). Folder grouping under `commands/` (admin/events/general/hours) is organizational only — `deploy-commands.js` walks the same structure.

### Two InteractionCreate listeners
`events/interactionCreate.js` AND `events/modalSubmit.js` both register `Events.InteractionCreate`. `modalSubmit.js` early-returns on anything that isn't a modal submit; `interactionCreate.js` handles buttons, autocomplete, and chat-input commands. When touching interaction routing, update the correct file — don't merge them unless you understand that both currently fire for every interaction.

### Verification state machine
`/verifyuser` can branch into asynchronous user prompts (single-name confirmation button, nickname conflict modal). State for the in-flight verification lives on `client.verificationPending` (a `Map` keyed by target user ID) and contains the resolved role objects, channel IDs, `targetMember`, `conflictingMember`, and a `timeoutId` for auto-expiry. Three files coordinate through this map:
- `commands/admin/verifyuser.js` — writes the pending entry, exposes `continueVerification()` for resumption.
- `events/interactionCreate.js` — handles the `single_name_continue_*`, `cancel_verification_*`, and `resolve_nickname_conflict_*` button IDs; clears the timeout and either calls `continueVerification` or opens the nickname modal.
- `events/modalSubmit.js` — consumes `nickname_conflict_*` submissions, applies roles/nicknames, deletes the pending entry.

Always clear `timeoutId` and delete the `verificationPending` entry on every terminal branch, or the next run for that user will see a stale session.

### Google Sheets access (`utils/sheets.js`)
Singleton `SheetsManager` wrapped around `googleapis`. Every API call goes through `safeApiCall(fn, opName)` which returns `null` on error instead of throwing — callers must null-check. When adding a new sheet operation, follow this pattern so a transient Sheets failure can't crash the bot. Sheet IDs come from env vars (`VOLUNTEERS_SHEET_ID`, `EVENTS_SHEET_ID`, `LEADERSHIP_SHEET_ID`, `VERIFICATION_SHEET_ID`); tab names are embedded in each method (e.g., `'Signup Sheet'`, `'Tracker'`, `'Hour Verification'`, `'Membership Status'`, `'#nextech-verify'`). The events `Signup Sheet` is **column-oriented** — each column is one event, rows 1–11 are fields. Name matching in `getMembershipStatus` uses case-insensitive + apostrophe-normalized + subsequence fuzzy matching to bridge the volunteer sheet (source of Discord IDs) with the membership status sheet.

### Project group membership (`utils/projectGroups.js`)
Shared by `/addtoprojectgroup` and `/verifyuser`'s optional `project_group` option. Resolution is channel-name-only: `slugify(input)` is matched directly against channel names. Channels are searched under `[PROJECT_GROUPS_CATEGORY_ID, PROJECT_GROUPS_CATEGORY_2_ID].filter(Boolean)` in that order (first match wins; the second category env var is optional). `slugify` here is the canonical copy — `createprojectgroup.js` imports it; `create-all-project-groups.js` keeps its own standalone copy on purpose. Autocomplete (`getProjectGroupAutocompleteChoices`, used by both commands) lists live channel names under the project group categories. The empty-state sentinel value is `'none'`, guarded in both consumers (same convention as the region autocomplete). Successful additions are logged as an embed to `LOG_CHANNEL_ID` — only actual adds, not "already had access". In `/verifyuser`, the add runs via `addVerifiedUserToProjectGroup` on all three terminal paths (direct, `continueVerification`, nickname-conflict modal in `modalSubmit.js`), with the input riding along as `userData.projectGroup`; the wrapper **never throws** — verification must succeed even when the group add fails.

### Member cache (`utils/memberCache.js`)
Singleton persisted to `data/member-cache.json`. Populated by `events/ready.js` via `guild.members.fetch({ force: true })` on startup and every 15 min. Bots are excluded. `gracefulExit` and the `uncaughtException` handler in `index.js` both call `memberCache.save()` so in-memory state survives restarts. `checkLeftUsers` in `sheets.js` refuses to run if `guild.members.cache.size === 0` to avoid false positives — preserve that guard.

### Calendar sync (`utils/calendarSync.js`)
`startCalendarSync(client, minutes)` polls `CALENDAR_ICAL_URL` and reconciles iCal VEVENTs containing "Info Session" with Discord `GuildScheduledEvent`s in a stage channel. UID→Discord-event-ID mapping persists to `data/event-mapping.json`.

### Hour approval sync (`utils/hourApprovalSync.js`)
When `HOUR_APPROVAL_ENABLED=true`, `startHourApprovalSync(client, minutes)` first calls `restoreHourApprovalSessions` (rebuilds live DM button sessions from disk and re-arms/expires their timers) then polls the **Hour Verification** tab on `EVENTS_SHEET_ID` for rows whose confirmer column is not one of the three terminal verdicts (`Approved`, `Changed`, `Denied`) within `HOUR_APPROVAL_LOOKBACK_DAYS` (default 30). **The first sync after each (re)start is a baseline pass**: every currently-pending row is recorded as notified WITHOUT a DM, so a restart never blasts the backlog — only rows that newly appear while the bot is running get DMed. For each new row, it DMs every resolved approver from the Leadership sheet with Approve/Change/Deny buttons.

**Session model** (`client.hourApprovalPending`): `Map<rowNumber, Map<approverId, session>>` — a nested map so one row can have multiple active DMs (one per approver). Each session stores `{ request, confirmerColumnIndex, approverId, approverSheetName, messageId, channelId, expiresAt, timeoutId }`. When one approver acts, `cancelAllSessionsForRow` edits all sibling DMs to strip buttons and show the outcome, then deletes the entire row entry. Always use `cancelAllSessionsForRow` (not `clearHourApprovalSession`) on terminal branches so siblings are cleaned up.

**Button/modal custom IDs** encode both row and approver: `hour_approve_${rowNumber}_${approverId}`, `hour_change_${rowNumber}_${approverId}`, `hour_deny_${rowNumber}_${approverId}`. Button handler `handleHourApprovalButton` (routed from `events/interactionCreate.js`) handles Approve directly and shows modals for Change and Deny. Modal handler `handleHourApprovalModal` (routed from `events/modalSubmit.js` via `handleHourApprovalModal`) handles both `hour_change_*` and `hour_deny_*` submissions.

**Verdicts:**
- **Approve** — writes `Approved` to the confirmer's column via `setConfirmerHourStatus`.
- **Change** — modal for revised hours → writes `Changed` to the confirmer's column + `oldHours->newHours` note (e.g. `2->1.5`) to the **Note** column via `setHourVerificationChangedNote` (Note column auto-detected from the `Note` header in row 2, column AU / index 46 by default, overridable via `HOUR_VERIFICATION_NOTES_COLUMN`). **The `X->Y` numbers must be at the START of the Notes cell** — the sheet's formulas parse them from the front — so `setHourVerificationChangedNote` writes the numbers first and preserves any earlier cell content after them (` | ` separator). The bot does **not** write columns B or C — the `Changed` verdict + note drive the sheet's own formulas.
- **Deny** — modal for a reason → writes `Denied` to the confirmer's column + the reason text to the **Note** column (`setHourVerificationNote`, which overwrites the cell).

**Confirmer resolution** (`getApproversForConfirmer` in `utils/sheets.js`): column F (default) may hold a single name, a comma-separated list, or a group label. `isGroupConfirmerLabel` (the single shared check — don't duplicate its logic elsewhere) only matches `ec/bd` / `ec / bd` shorthand or `anyone` combined with `ec`/`bd` (e.g. `Anyone on EC/BD`, `Anyone on the EC`). A bare `Executive Committee` or `Board of Directors` string (no `anyone`/`ec/bd`) is treated as a literal name lookup, not a group label — this was previously a bug where those bare phrases triggered the group DM behavior. Group labels expand to **all** EC/BD contacts with a Discord ID (`getECBDContacts`). Results are deduplicated by Discord ID. EC/BD group-label approvers write to column C (overall Verdict) since they have no named confirmer column (`confirmerColumnIndex = null`). Named confirmer approvers write to their own column under the header built from rows 1–2.

**Self-DM prevention**: `notifyApprovers` skips any approver whose name (case-insensitive) matches the volunteer's name (`request.name`), so EC/BD members are never DMed to approve their own submitted hours.

**DM embed** shows: Volunteer, Hours, Confirmer, Department, Date, Type, Link (column G of the Hour Verification sheet — `request.link`, or `'none'` if empty), Description.

Both the notified-row set and serializable session metadata persist in `data/hour-approval-state.json` via `persistState`; sessions are persisted on create/clear/expire so DM buttons sent before a restart stay actionable. When a session's `expiresAt` passes (timer fires, or detected stale on restart), `expireHourApprovalSession` strips the buttons and edits the DM to link the exact sheet cell (`buildHourVerificationCellUrl`, uses the cached Hour Verification gid).

`HOUR_APPROVAL_SESSION_HOURS` is parsed with `parseFloat` so fractional values (e.g. `0.02` for testing) work correctly.

### Random BD audit (`utils/hourAudit.js`)
After each finalized hour decision, `maybeTriggerHourAudit` (called from the three terminal branches in `hourApprovalSync.js`) rolls `Math.random() < HOUR_AUDIT_CHANCE` (NaN-checked default `0.025` — an explicit `0` disables, `1` always triggers; do NOT `||`-default it) and on a hit posts a BD review request to `NT_LEADERS_CHANNEL_ID` pinging `BD_ROLE_ID`. **Require direction is one-way**: `hourApprovalSync.js` → `hourAudit.js`, never the reverse (`parseHoursInput` is deliberately duplicated in `hourAudit.js` for this reason).

Session model: `client.hourAuditPending` is a **flat** `Map<rowNumber, session>` (one audit per row, unlike the nested approval map), persisted to `data/hour-audit-state.json` on every mutation and restored by `restoreHourAuditSessions` (called unconditionally from `events/ready.js`, even when `HOUR_APPROVAL_ENABLED` is off, so already-posted audit buttons stay actionable). Custom IDs: `hour_audit_claim_${rowNumber}`, `hour_audit_approve_/change_/deny_${rowNumber}` (the Change modal reuses `hour_audit_change_${rowNumber}`); routed as boolean-returning handlers right after the hour-approval handlers in both `InteractionCreate` listeners.

Claim gate is a **strict** `roles.cache.has(BD_ROLE_ID)` check (deliberately not `hasRequiredRole`, which auto-passes Administrators) plus a `user.id !== originalApproverId` self-review block; the claim mutates the session synchronously before any `await` to close the double-click race. `session.reviewerName` is the reviewer's **Leadership-sheet name** (matched by Discord ID via `getContacts()`, falling back to their Discord display name), so audit notes use the same names as the original approver's `approverSheetName`. `session.targetColumnIndex` is resolved at creation (per-approver column, else name-resolved via `resolveConfirmerColumnIndex`, else column C index 2) so a BD override writes to the **same cell** the original decision landed in — pass it straight to `setConfirmerHourStatus` with a null name so no re-resolution happens. Same-decision outcomes only append a note via `appendHourVerificationNote` (which preserves existing Note content with a ` | ` separator — unlike `setHourVerificationNote`, which overwrites); different-decision outcomes overwrite the verdict cell after a stale-cell guard (`getHourVerificationCellValue` must still equal the audited verdict). An override **to Changed** writes the Notes cell via `setHourVerificationChangedNote` so the new `X->Y` numbers lead the cell (sheet formulas parse from the front), with prior content and the `BD review:` annotation after them — never `appendHourVerificationNote` for changed hours.

### Program reminders (`utils/programReminders.js`)
When `PROGRAM_REMINDER_ENABLED=true`, `events/ready.js` calls `startProgramReminders(client, minutes)` (`PROGRAM_REMINDER_POLL_MINUTES`, default 10), which reads `'Signup Sheet'!1:30` on `EVENTS_SHEET_ID` each poll and posts ONE reminder per program per offset (`PROGRAM_REMINDER_OFFSETS_HOURS`, default `24,2`) in `PROGRAM_REMINDER_CHANNEL_ID`, pinging everyone signed up, grouped by role (`Materials: @x · Media: @y · Volunteers: @a, @b`). `PROGRAM_REMINDER_MODE` = `channel` (default) | `dm` | `both`.

**Sheet parsing** (`parseSignupSheet`) never hard-codes rows: field rows are found by their column A label (first occurrence, stopping at `Note:` — the carpool blocks below reuse `Location:`), names run from the row after `Note:` to the row containing `(max` (that row and the UUID row after it have a blank column A, so it's found by scanning every cell), and each person's role is their row's column A label (unlabeled rows inherit the label above → `Volunteers`). Program ID = the UUID row, else `date|time|location`. Skipped: Status contains `NO PROGRAM`, Comment/Note contains `cancel` (case-insensitive), no names, unparseable date/time (e.g. `Mon XX, XXXX`), or already started.

**Time zones**: region `San Diego (US 1)` → strip the ` (…)` suffix → built-in map (San Diego, Houston, Cleveland, Dhaka) overlaid by `PROGRAM_REMINDER_REGION_TIMEZONES` JSON, else `PROGRAM_REMINDER_DEFAULT_TZ`. `zonedTimeToUtc` converts wall-clock → UTC with `Intl` only (two-pass for DST) so it's independent of the server's TZ — don't swap in `new Date(string)` parsing. All parsing/planning helpers are pure and exported for unit tests.

**Due logic** (`planReminders`, per person): an offset is due when `now >= start − offset` and it's closer to the start than any offset already sent to that person. If several are due at once (bot offline, late signup), only the closest is sent and the others are marked done. People sharing a due offset share one post, so a late signup gets a small catch-up post containing only them. Name matching reuses `buildVerificationNameIndex` (built once per poll, only when a post is due) + `resolveNamesWithIndex`; `left: true` matches and unmatched names appear as plain text and are logged to `LOG_CHANNEL_ID` after a real send. `allowedMentions: { parse: [], users }` — never `@everyone`/roles.

**State**: `data/program-reminder-state.json` — `{ programs: { [id]: { startsAt, course, date, sent: { [offsetHours]: [normalizedName] } } } }`. Marked only after the channel post succeeds (DMs are best-effort). If a program's `startsAt` changes (rescheduled), its sent-state is ignored and reminders start over. Entries for programs that started >2 days ago are pruned.

**Safety switches**: an unset/invalid/unfetchable channel logs ONE warning and skips the poll without marking anything (in dry run it still logs). `PROGRAM_REMINDER_DRY_RUN=true` logs the exact payload once per process, sends nothing, and writes no state. `PROGRAM_REMINDER_TEST_USER_ID` replaces every ping/DM with that user (real names kept as text) and uses a separate `data/program-reminder-state.test.json` so test sends never suppress real reminders; a non-snowflake value forces dry run so a typo can't ping real volunteers.

### Health check
`index.js` has a Healthchecks.io URL and a `HEALTH_CHECK_INTERVAL` constant. Set to `0` currently, which disables pings — set to a positive millisecond value to re-enable.

### Role name conventions (relied on across commands)
Roles are matched by case-insensitive substring on `.name`, not by ID, except for the handful wired through env vars (`NT_MEMBER_ROLE_ID`, `NT_UNVERIFIED_ROLE_ID`, `COMBINED_UNVERIFIED_ROLE_ID`, `EC_ROLE_ID`, `VERIFICATION_TEAM_ROLE_ID`). Expected names: `NT Member`, `NT Enrolled`, `NT Unenrolled`, `NT Board of Advisors`, `NT Unverified` / `NexTech Unverified`, `Combined Unverified`, `Server Member`, `Online Member`, `Verification Team`, `NT Executive Committee`. Region roles must match `Name (CC #)` (e.g. `Ontario (CA 1)`); country roles must match `Name (CC)` (e.g. `Canada (CA)`). `/createregion` relies on this format for auto-numbering.

### Intents and partials
`GuildMembers` and `MessageContent` are privileged — must be enabled in the Discord developer portal. `Partials.Channel` is required so DMs (`messageCreate` DM forwarding) arrive.
