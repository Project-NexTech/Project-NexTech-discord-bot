const fs = require('node:fs');
const path = require('node:path');
const { EmbedBuilder } = require('discord.js');
const sheetsManager = require('./sheets');

const LOG_PREFIX = '[ProgramReminders]';
const DATA_DIR = path.join(__dirname, '..', 'data');
const LIVE_STATE_PATH = path.join(DATA_DIR, 'program-reminder-state.json');
// Test mode (PROGRAM_REMINDER_TEST_USER_ID) keeps its own state so reminders
// "sent" to the test user never suppress the real ones after switching to live.
const TEST_STATE_PATH = path.join(DATA_DIR, 'program-reminder-state.test.json');
// Read whole rows so newly added program columns are never cut off.
const SIGNUP_SHEET_RANGE = '\'Signup Sheet\'!1:30';

const DEFAULT_POLL_MINUTES = 10;
const DEFAULT_OFFSETS_HOURS = [24, 2];
const DEFAULT_TIME_ZONE = 'America/Los_Angeles';
const DEFAULT_REGION_TIME_ZONES = {
	'San Diego': 'America/Los_Angeles',
	'Houston': 'America/Chicago',
	'Cleveland': 'America/New_York',
	'Dhaka': 'Asia/Dhaka',
};
const VALID_MODES = ['channel', 'dm', 'both'];
const HOUR_MS = 60 * 60 * 1000;
const PRUNE_AFTER_MS = 2 * 24 * HOUR_MS;
const SNOWFLAKE_PATTERN = /^\d{17,20}$/;
const EMBED_COLOR = 0x5865F2;

const MONTHS = {
	jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
	jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

// Column A labels (without the trailing colon) of the program field rows.
const SHEET_FIELDS = [
	'date', 'weekday', 'comment', 'status', 'course', 'region',
	'supervisor', 'time', 'credit', 'location', 'note',
];

// ---------------------------------------------------------------------------
// Pure helpers (no Discord / Sheets I/O) — exported for unit testing
// ---------------------------------------------------------------------------

/**
 * Parse a Signup Sheet date such as "Dec 12, 2026" (full month names work too).
 * @param {string} value
 * @returns {{ year: number, month: number, day: number }|null} null for
 *   placeholders like "Mon XX, XXXX" or anything that isn't a real date
 */
function parseProgramDate(value) {
	const match = /^\s*([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})\s*$/.exec(String(value ?? ''));
	if (!match) return null;

	const month = MONTHS[match[1].slice(0, 3).toLowerCase()];
	if (!month) return null;

	const day = Number(match[2]);
	const year = Number(match[3]);
	const check = new Date(Date.UTC(year, month - 1, day));
	if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;

	return { year, month, day };
}

/**
 * Parse the start of a Signup Sheet time range ("3:45 PM to 5:30 PM").
 * @param {string} value
 * @returns {{ hour: number, minute: number }|null} 24-hour start time
 */
function parseStartTime(value) {
	const match = /^\s*(\d{1,2}):(\d{2})\s*([AaPp])\.?\s*[Mm]\.?/.exec(String(value ?? ''));
	if (!match) return null;

	const hour12 = Number(match[1]);
	const minute = Number(match[2]);
	if (hour12 < 1 || hour12 > 12 || minute > 59) return null;

	const isPm = match[3].toLowerCase() === 'p';
	return { hour: (hour12 % 12) + (isPm ? 12 : 0), minute };
}

/**
 * @param {string} timeZone
 * @returns {boolean} whether Intl recognises the IANA zone
 */
function isValidTimeZone(timeZone) {
	if (!timeZone || typeof timeZone !== 'string') return false;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone });
		return true;
	}
	catch {
		return false;
	}
}

const partsFormatterCache = new Map();

function getPartsFormatter(timeZone) {
	if (!partsFormatterCache.has(timeZone)) {
		partsFormatterCache.set(timeZone, new Intl.DateTimeFormat('en-US', {
			timeZone,
			hourCycle: 'h23',
			year: 'numeric',
			month: '2-digit',
			day: '2-digit',
			hour: '2-digit',
			minute: '2-digit',
			second: '2-digit',
		}));
	}
	return partsFormatterCache.get(timeZone);
}

/**
 * Offset of a time zone from UTC at a given instant (local minus UTC, in ms).
 * @param {number} utcMs
 * @param {string} timeZone
 * @returns {number}
 */
function getTimeZoneOffsetMs(utcMs, timeZone) {
	const parts = {};
	for (const part of getPartsFormatter(timeZone).formatToParts(new Date(utcMs))) {
		parts[part.type] = part.value;
	}
	const localAsUtc = Date.UTC(
		Number(parts.year),
		Number(parts.month) - 1,
		Number(parts.day),
		Number(parts.hour) % 24,
		Number(parts.minute),
		Number(parts.second),
	);
	return localAsUtc - (utcMs - (utcMs % 1000));
}

/**
 * Convert a wall-clock time in an IANA time zone to a UTC timestamp. Uses Intl
 * only, so the result doesn't depend on the server's own time zone. Two passes
 * so instants near a DST change resolve with the offset in force at that time.
 * @param {{ year: number, month: number, day: number, hour: number, minute: number }} local
 * @param {string} timeZone - IANA zone, e.g. 'America/Los_Angeles'
 * @returns {number} UTC milliseconds
 */
function zonedTimeToUtc({ year, month, day, hour, minute }, timeZone) {
	const wallClockAsUtc = Date.UTC(year, month - 1, day, hour, minute);
	const firstOffset = getTimeZoneOffsetMs(wallClockAsUtc, timeZone);
	let utcMs = wallClockAsUtc - firstOffset;
	const secondOffset = getTimeZoneOffsetMs(utcMs, timeZone);
	if (secondOffset !== firstOffset) {
		utcMs = wallClockAsUtc - secondOffset;
	}
	return utcMs;
}

/**
 * Short zone label (e.g. "PST", "CDT", "GMT+6") at a given instant.
 * @param {number} utcMs
 * @param {string} timeZone
 * @returns {string}
 */
function getTimeZoneAbbreviation(utcMs, timeZone) {
	const parts = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'short' })
		.formatToParts(new Date(utcMs));
	return parts.find(part => part.type === 'timeZoneName')?.value || timeZone;
}

/**
 * Build the region → time zone map: the built-in defaults, with entries from
 * the PROGRAM_REMINDER_REGION_TIMEZONES JSON layered on top. Keys are
 * lower-cased; entries with an unknown IANA zone are dropped with a warning.
 * @param {string} [overridesJson]
 * @returns {Object<string, string>}
 */
function buildRegionTimeZoneMap(overridesJson) {
	let overrides = {};
	if (overridesJson && overridesJson.trim()) {
		try {
			const parsed = JSON.parse(overridesJson);
			if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
				overrides = parsed;
			}
			else {
				console.warn(`${LOG_PREFIX} ⚠️ PROGRAM_REMINDER_REGION_TIMEZONES must be a JSON object — using the built-in defaults`);
			}
		}
		catch (error) {
			console.warn(`${LOG_PREFIX} ⚠️ PROGRAM_REMINDER_REGION_TIMEZONES is not valid JSON (${error.message}) — using the built-in defaults`);
		}
	}

	const map = {};
	for (const [region, timeZone] of Object.entries({ ...DEFAULT_REGION_TIME_ZONES, ...overrides })) {
		if (!isValidTimeZone(timeZone)) {
			console.warn(`${LOG_PREFIX} ⚠️ Ignoring unknown time zone "${timeZone}" for region "${region}"`);
			continue;
		}
		map[region.trim().toLowerCase()] = timeZone;
	}
	return map;
}

/**
 * Map a Signup Sheet region ("San Diego (US 1)") to an IANA zone.
 * @param {string} region
 * @param {Object<string, string>} regionTimeZones - from buildRegionTimeZoneMap
 * @param {string} fallbackTimeZone
 * @returns {string}
 */
function resolveTimeZone(region, regionTimeZones, fallbackTimeZone) {
	const name = String(region ?? '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
	return (name && regionTimeZones[name]) || fallbackTimeZone;
}

/**
 * Parse PROGRAM_REMINDER_OFFSETS_HOURS ("24,2") into positive hour offsets.
 * @param {string} [value]
 * @returns {number[]} sorted largest first, deduplicated
 */
function parseOffsetsHours(value) {
	const offsets = String(value ?? '')
		.split(',')
		.map(part => parseFloat(part))
		.filter(hours => Number.isFinite(hours) && hours > 0);
	const unique = [...new Set(offsets)].sort((a, b) => b - a);
	return unique.length > 0 ? unique : [...DEFAULT_OFFSETS_HOURS];
}

/**
 * Parse the column-oriented Signup Sheet into programs. Label rows are found
 * from column A rather than hard-coded: names start on the row after "Note:"
 * and end before the row containing "(max"; the program UUID is on the row
 * after that. Each person's role is the column A label of their row (unlabeled
 * rows inherit the label above them, so rows under "Volunteers:" are volunteers).
 * @param {string[][]} rows - row-major values from 'Signup Sheet'!1:30
 * @returns {{ programs: Object[], error: string|null }}
 */
function parseSignupSheet(rows) {
	if (!Array.isArray(rows) || rows.length === 0) {
		return { programs: [], error: 'the sheet returned no rows' };
	}

	const cell = (rowIndex, columnIndex) => String(rows[rowIndex]?.[columnIndex] ?? '').trim();
	const labelOf = (rowIndex) => cell(rowIndex, 0).replace(/:\s*$/, '').trim();

	// Field rows: first occurrence of each label, stopping at "Note:" (the
	// carpool blocks further down reuse labels such as "Location:").
	const fieldRows = {};
	let noteRow = -1;
	for (let r = 0; r < rows.length && noteRow === -1; r++) {
		const key = labelOf(r).toLowerCase();
		if (SHEET_FIELDS.includes(key) && fieldRows[key] === undefined) {
			fieldRows[key] = r;
		}
		if (key === 'note') {
			noteRow = r;
		}
	}
	if (noteRow === -1) {
		return { programs: [], error: 'no "Note:" label found in column A' };
	}
	if (fieldRows.date === undefined || fieldRows.time === undefined) {
		return { programs: [], error: 'no "Date:" or "Time:" label found in column A' };
	}

	let maxRow = -1;
	for (let r = noteRow + 1; r < rows.length; r++) {
		if ((rows[r] || []).some(value => String(value ?? '').includes('(max'))) {
			maxRow = r;
			break;
		}
	}
	if (maxRow === -1) {
		return { programs: [], error: 'no "(max N signups)" row found below "Note:"' };
	}
	const idRow = maxRow + 1;

	const nameRows = [];
	let currentRole = 'Volunteers';
	for (let r = noteRow + 1; r < maxRow; r++) {
		const label = labelOf(r);
		if (label) {
			currentRole = label;
		}
		nameRows.push({ rowIndex: r, role: currentRole });
	}

	const columnCount = Math.max(...rows.map(row => (Array.isArray(row) ? row.length : 0)));
	const programs = [];
	for (let c = 1; c < columnCount; c++) {
		const field = (key) => (fieldRows[key] === undefined ? '' : cell(fieldRows[key], c));
		const date = field('date');
		if (!date) continue;

		const people = [];
		for (const { rowIndex, role } of nameRows) {
			const name = cell(rowIndex, c);
			if (name) {
				people.push({ name, role });
			}
		}

		const time = field('time');
		const location = field('location');
		programs.push({
			id: cell(idRow, c) || `${date}|${time}|${location}`,
			column: c,
			date,
			weekday: field('weekday'),
			comment: field('comment'),
			status: field('status'),
			course: field('course'),
			region: field('region'),
			supervisor: field('supervisor'),
			time,
			credit: field('credit'),
			location,
			note: field('note'),
			people,
		});
	}

	return { programs, error: null };
}

/**
 * @param {Object} program - from parseSignupSheet
 * @returns {string|null} why the program gets no reminders, or null if it does
 */
function getSkipReason(program) {
	if (/no program/i.test(program.status)) return 'status is NO PROGRAM';
	if (/cancel/i.test(program.comment) || /cancel/i.test(program.note)) return 'canceled';
	if (program.people.length === 0) return 'no signups';
	return null;
}

/**
 * @param {Object} program - from parseSignupSheet
 * @param {Object<string, string>} regionTimeZones - from buildRegionTimeZoneMap
 * @param {string} fallbackTimeZone
 * @returns {{ startsAt: number, timeZone: string }|null} null if the date or
 *   time can't be parsed (e.g. "Mon XX, XXXX" placeholders)
 */
function computeProgramStart(program, regionTimeZones, fallbackTimeZone) {
	const date = parseProgramDate(program.date);
	const time = parseStartTime(program.time);
	if (!date || !time) return null;

	const timeZone = resolveTimeZone(program.region, regionTimeZones, fallbackTimeZone);
	return { startsAt: zonedTimeToUtc({ ...date, ...time }, timeZone), timeZone };
}

/**
 * Stable per-person key for sent-state (same normalization as name matching).
 * @param {string} name
 * @returns {string}
 */
function personKey(name) {
	return sheetsManager.normalizeName(name);
}

/**
 * Sent-state for a program, ignoring it if the program has been rescheduled
 * since (a different start time means the earlier reminders no longer apply).
 * @returns {Object<string, string[]>} offset (hours) → person keys
 */
function getSentOffsets(state, programId, startsAt) {
	const entry = state.programs[programId];
	return entry && entry.startsAt === startsAt ? (entry.sent || {}) : {};
}

/**
 * Decide which reminder posts are due. For each person, an offset is due when
 * `now >= start - offset` and it is closer to the start than anything already
 * sent to them. If several are due at once, only the closest is sent and the
 * others are recorded as skipped. People sharing a due offset share one post.
 * @param {Array<{ program: Object, startsAt: number, timeZone: string }>} entries
 * @param {{ programs: Object }} state
 * @param {number} nowMs
 * @param {number[]} offsetsHours
 * @returns {Array<{ program, startsAt, timeZone, offsetHours, recipients }>}
 *   each recipient is { name, role, key, skippedOffsets }
 */
function planReminders(entries, state, nowMs, offsetsHours) {
	const posts = new Map();

	for (const { program, startsAt, timeZone } of entries) {
		if (nowMs >= startsAt) continue; // never remind for a program that already started

		const sent = getSentOffsets(state, program.id, startsAt);
		const seenKeys = new Set();

		for (const person of program.people) {
			const key = personKey(person.name);
			if (!key || seenKeys.has(key)) continue;
			seenKeys.add(key);

			const sentOffsets = Object.keys(sent)
				.map(Number)
				.filter(offset => Array.isArray(sent[offset]) && sent[offset].includes(key));
			const closestSent = sentOffsets.length > 0 ? Math.min(...sentOffsets) : Infinity;
			const due = offsetsHours.filter(offset => offset < closestSent && nowMs >= startsAt - offset * HOUR_MS);
			if (due.length === 0) continue;

			const chosen = Math.min(...due);
			const postKey = `${program.id}|${chosen}`;
			if (!posts.has(postKey)) {
				posts.set(postKey, { program, startsAt, timeZone, offsetHours: chosen, recipients: [] });
			}
			posts.get(postKey).recipients.push({
				...person,
				key,
				skippedOffsets: due.filter(offset => offset !== chosen),
			});
		}
	}

	return [...posts.values()].sort((a, b) => a.startsAt - b.startsAt);
}

/**
 * Record a delivered post in the state (mutates `state`): its offset and any
 * skipped offsets are marked done for every recipient.
 * @param {{ programs: Object }} state
 * @param {Object} post - from planReminders
 */
function markPostSent(state, post) {
	const { program, startsAt } = post;
	let entry = state.programs[program.id];
	if (!entry || entry.startsAt !== startsAt) {
		entry = { startsAt, course: program.course, date: program.date, sent: {} };
		state.programs[program.id] = entry;
	}

	for (const recipient of post.recipients) {
		for (const offset of [post.offsetHours, ...recipient.skippedOffsets]) {
			const list = entry.sent[offset] || (entry.sent[offset] = []);
			if (!list.includes(recipient.key)) {
				list.push(recipient.key);
			}
		}
	}
}

/**
 * Drop state for programs that started more than 2 days ago (mutates `state`).
 * @returns {number} entries removed
 */
function pruneState(state, nowMs) {
	let removed = 0;
	for (const [programId, entry] of Object.entries(state.programs)) {
		if (!(entry?.startsAt > nowMs - PRUNE_AFTER_MS)) {
			delete state.programs[programId];
			removed++;
		}
	}
	return removed;
}

function truncate(text, max) {
	const value = String(text);
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * Message content + allowedMentions for a reminder post. People are grouped
 * by role in sheet order; anyone without a Discord match is plain text.
 * @param {Object} program
 * @param {Array<{ name, role, discordId }>} resolved - discordId null when unmatched
 * @param {{ startsAt: number, testUserId?: string }} options - when testUserId is
 *   set, every ping is replaced by that user and real names stay as text
 * @returns {{ content: string, allowedMentions: Object }}
 */
function buildReminderContent(program, resolved, { startsAt, testUserId }) {
	const groups = new Map();
	for (const person of resolved) {
		const display = !testUserId && person.discordId ? `<@${person.discordId}>` : person.name;
		if (!groups.has(person.role)) {
			groups.set(person.role, []);
		}
		groups.get(person.role).push(display);
	}

	const roster = [...groups].map(([role, names]) => `${role}: ${names.join(', ')}`).join(' · ');
	const lines = [
		`⏰ **Reminder:** ${program.course || 'Your program'} starts <t:${Math.floor(startsAt / 1000)}:R>`,
		roster,
	];
	if (testUserId) {
		lines.push(`🧪 Test mode: pinging <@${testUserId}> instead of the volunteers above.`);
	}

	const users = testUserId
		? [testUserId]
		: [...new Set(resolved.filter(person => person.discordId).map(person => person.discordId))];

	return {
		content: truncate(lines.join('\n'), 2000),
		allowedMentions: { parse: [], users },
	};
}

/**
 * @param {Object} post - from planReminders
 * @param {string} sheetUrl
 * @returns {EmbedBuilder}
 */
function buildReminderEmbed(post, sheetUrl) {
	const { program, startsAt, timeZone } = post;
	const unix = Math.floor(startsAt / 1000);
	const zone = getTimeZoneAbbreviation(startsAt, timeZone);

	const embed = new EmbedBuilder()
		.setColor(EMBED_COLOR)
		.setTitle(truncate(`Program reminder: ${program.course || 'Program'}`, 256))
		.setDescription(`Starts <t:${unix}:F> (<t:${unix}:R>)`);
	if (sheetUrl) {
		embed.setURL(sheetUrl);
	}

	const fields = [
		{ name: 'Date', value: [program.weekday, program.date].filter(Boolean).join(', '), inline: true },
		{ name: 'Time', value: `${program.time} (${zone})`, inline: true },
		{ name: 'Location', value: program.location, inline: false },
		{ name: 'Region', value: program.region, inline: true },
		{ name: 'Supervisor', value: program.supervisor, inline: true },
		{ name: 'Comment', value: program.comment, inline: false },
		{ name: 'Note', value: program.note, inline: false },
		{ name: 'Signup Sheet', value: sheetUrl ? `[Open the Signup Sheet](${sheetUrl})` : '', inline: false },
	];
	embed.addFields(
		fields
			.filter(field => field.value)
			.map(field => ({ ...field, value: truncate(field.value, 1024) })),
	);

	return embed;
}

// ---------------------------------------------------------------------------
// Runtime (Discord + Sheets I/O)
// ---------------------------------------------------------------------------

let config = null;
let reminderState = { programs: {} };
let isPolling = false;
const warnedKeys = new Set();
const dryRunLogged = new Set();

function warnOnce(key, message) {
	if (warnedKeys.has(key)) return;
	warnedKeys.add(key);
	console.warn(`${LOG_PREFIX} ⚠️ ${message}`);
}

/**
 * Read all PROGRAM_REMINDER_* settings from the environment.
 * @param {Object} [env]
 */
function loadConfig(env = process.env) {
	let defaultTimeZone = (env.PROGRAM_REMINDER_DEFAULT_TZ || '').trim() || DEFAULT_TIME_ZONE;
	if (!isValidTimeZone(defaultTimeZone)) {
		console.warn(`${LOG_PREFIX} ⚠️ PROGRAM_REMINDER_DEFAULT_TZ "${defaultTimeZone}" is not a valid time zone — using ${DEFAULT_TIME_ZONE}`);
		defaultTimeZone = DEFAULT_TIME_ZONE;
	}

	let mode = (env.PROGRAM_REMINDER_MODE || '').trim().toLowerCase() || 'channel';
	if (!VALID_MODES.includes(mode)) {
		console.warn(`${LOG_PREFIX} ⚠️ PROGRAM_REMINDER_MODE "${mode}" is not one of ${VALID_MODES.join(' | ')} — using channel`);
		mode = 'channel';
	}

	let dryRun = env.PROGRAM_REMINDER_DRY_RUN === 'true';
	const testUserId = (env.PROGRAM_REMINDER_TEST_USER_ID || '').trim();
	if (testUserId && !SNOWFLAKE_PATTERN.test(testUserId)) {
		// Fail safe: a typo here must never fall through to pinging real volunteers.
		console.warn(`${LOG_PREFIX} ⚠️ PROGRAM_REMINDER_TEST_USER_ID "${testUserId}" is not a valid Discord user ID — forcing dry run so no real volunteers are pinged`);
		dryRun = true;
	}

	return {
		mode,
		dryRun,
		testUserId: testUserId || null,
		channelId: (env.PROGRAM_REMINDER_CHANNEL_ID || '').trim(),
		offsetsHours: parseOffsetsHours(env.PROGRAM_REMINDER_OFFSETS_HOURS),
		defaultTimeZone,
		regionTimeZones: buildRegionTimeZoneMap(env.PROGRAM_REMINDER_REGION_TIMEZONES),
		statePath: testUserId ? TEST_STATE_PATH : LIVE_STATE_PATH,
	};
}

function readState(statePath) {
	try {
		if (fs.existsSync(statePath)) {
			const data = JSON.parse(fs.readFileSync(statePath, 'utf8'));
			if (data && typeof data.programs === 'object' && data.programs !== null) {
				return { programs: data.programs };
			}
		}
	}
	catch (error) {
		console.error(`${LOG_PREFIX} Error loading state file:`, error);
	}
	return { programs: {} };
}

function saveState() {
	try {
		fs.mkdirSync(path.dirname(config.statePath), { recursive: true });
		fs.writeFileSync(config.statePath, JSON.stringify(reminderState, null, 2), 'utf8');
	}
	catch (error) {
		console.error(`${LOG_PREFIX} Error saving state file:`, error);
	}
}

function describeProgram(program) {
	return `${program.course || 'Program'} on ${program.date} ${program.time}`.trim();
}

function getSheetUrl() {
	const sheetId = process.env.EVENTS_SHEET_ID;
	return sheetId ? `https://docs.google.com/spreadsheets/d/${sheetId}/edit` : null;
}

/**
 * Fetch the reminder channel, warning once (not every poll) if it's unusable.
 * @returns {Promise<import('discord.js').TextBasedChannel|null>}
 */
async function resolveReminderChannel(client) {
	const { channelId } = config;
	let problem = null;
	let channel = null;

	if (!channelId) {
		problem = 'PROGRAM_REMINDER_CHANNEL_ID is not set';
	}
	else if (!SNOWFLAKE_PATTERN.test(channelId)) {
		problem = `PROGRAM_REMINDER_CHANNEL_ID "${channelId}" is not a valid channel ID`;
	}
	else {
		channel = await client.channels.fetch(channelId).catch(() => null);
		if (!channel) {
			problem = `channel ${channelId} could not be fetched (wrong ID, or the bot can't see it)`;
		}
		else if (!channel.isTextBased()) {
			problem = `channel ${channelId} is not a text channel`;
			channel = null;
		}
	}

	if (problem) {
		const consequence = config.dryRun
			? 'dry run continues, but nothing could be posted'
			: 'skipping reminders (nothing is marked sent) until this is fixed';
		warnOnce(`channel:${problem}`, `${problem} — ${consequence}.`);
	}
	return channel;
}

/**
 * Log names that couldn't be pinged to LOG_CHANNEL_ID. Never throws.
 */
async function logUnpingableNames(client, post, names) {
	try {
		const logChannelId = process.env.LOG_CHANNEL_ID;
		if (!logChannelId) {
			console.warn(`${LOG_PREFIX} LOG_CHANNEL_ID not set — no Discord match for: ${names.join(', ')}`);
			return;
		}

		const logChannel = client.channels.cache.get(logChannelId)
			|| await client.channels.fetch(logChannelId).catch(() => null);
		if (!logChannel) {
			console.warn(`${LOG_PREFIX} Log channel not found — no Discord match for: ${names.join(', ')}`);
			return;
		}

		const embed = new EmbedBuilder()
			.setColor(0xFEE75C)
			.setTitle('Program reminder: names not pinged')
			.setDescription('These signups have no Discord match on the verification sheet (or left the server), so they appeared as plain text.')
			.addFields(
				{ name: 'Program', value: truncate(describeProgram(post.program), 1024), inline: false },
				{ name: 'Reminder', value: `${post.offsetHours}h before start`, inline: true },
				{ name: 'Names', value: truncate(names.join('\n'), 1024), inline: false },
			)
			.setTimestamp();

		await logChannel.send({ embeds: [embed], allowedMentions: { parse: [] } });
	}
	catch (error) {
		console.error(`${LOG_PREFIX} Could not send log message:`, error);
	}
}

/**
 * DM each pinged person (or only the test user) the reminder. Best-effort:
 * closed DMs are logged, not retried.
 */
async function sendReminderDms(client, post, resolved, embed) {
	const unix = Math.floor(post.startsAt / 1000);
	let content = `⏰ **Reminder:** ${post.program.course || 'Your program'} starts <t:${unix}:R>`;
	if (config.testUserId) {
		content += `\n🧪 Test mode: this DM would go to ${resolved.map(person => person.name).join(', ')}.`;
	}

	const userIds = config.testUserId
		? [config.testUserId]
		: [...new Set(resolved.filter(person => person.discordId).map(person => person.discordId))];

	for (const userId of userIds) {
		try {
			const user = await client.users.fetch(userId);
			await user.send({ content, embeds: [embed] });
		}
		catch (error) {
			console.warn(`${LOG_PREFIX} Could not DM ${userId} for ${describeProgram(post.program)}: ${error.message}`);
		}
	}
}

/**
 * Resolve, then send (or dry-run log) one reminder post. Sent-state is only
 * written after the channel post succeeds.
 */
async function deliverPost(client, channel, post, nameIndex) {
	const { matched } = sheetsManager.resolveNamesWithIndex(post.recipients.map(person => person.name), nameIndex);
	const matchByName = new Map(matched.map(match => [match.name, match]));
	const resolved = post.recipients.map(person => {
		const match = matchByName.get(person.name);
		return {
			...person,
			discordId: match && !match.left ? match.discordId : null,
			left: Boolean(match?.left),
		};
	});
	const unpingable = resolved
		.filter(person => !person.discordId)
		.map(person => (person.left ? `${person.name} (left the server)` : person.name));

	const message = buildReminderContent(post.program, resolved, { startsAt: post.startsAt, testUserId: config.testUserId });
	const embed = buildReminderEmbed(post, getSheetUrl());

	if (config.dryRun) {
		const logKey = `${post.program.id}|${post.startsAt}|${post.offsetHours}|${post.recipients.map(person => person.key).sort().join(',')}`;
		if (dryRunLogged.has(logKey)) return;
		dryRunLogged.add(logKey);

		console.log(`${LOG_PREFIX} [DRY RUN] Would send the ${post.offsetHours}h reminder (mode: ${config.mode}) for ${describeProgram(post.program)}:`);
		console.log(JSON.stringify({ ...message, embeds: [embed.toJSON()] }, null, 2));
		if (unpingable.length > 0) {
			console.log(`${LOG_PREFIX} [DRY RUN] No Discord match (would be logged to LOG_CHANNEL_ID): ${unpingable.join(', ')}`);
		}
		return;
	}

	if (config.mode !== 'dm') {
		try {
			await channel.send({ ...message, embeds: [embed] });
		}
		catch (error) {
			console.error(`${LOG_PREFIX} ❌ Failed to post the reminder for ${describeProgram(post.program)} — will retry next poll:`, error.message);
			return;
		}
	}
	if (config.mode !== 'channel') {
		await sendReminderDms(client, post, resolved, embed);
	}

	markPostSent(reminderState, post);
	saveState();
	console.log(`${LOG_PREFIX} ✅ Sent the ${post.offsetHours}h reminder for ${describeProgram(post.program)} (${post.recipients.length} people)`);

	if (unpingable.length > 0) {
		await logUnpingableNames(client, post, unpingable);
	}
}

async function runPoll(client) {
	const now = Date.now();

	const spreadsheetId = process.env.EVENTS_SHEET_ID;
	if (!spreadsheetId) {
		warnOnce('no-sheet', 'EVENTS_SHEET_ID is not set — program reminders cannot read the Signup Sheet.');
		return;
	}

	// Check the channel before reading the sheet so a bad channel costs no API calls.
	let channel = null;
	if (config.mode !== 'dm') {
		channel = await resolveReminderChannel(client);
		if (!channel && !config.dryRun) return;
	}

	if (!config.dryRun && pruneState(reminderState, now) > 0) {
		saveState();
	}

	const response = await sheetsManager.safeApiCall(
		() => sheetsManager.sheets.spreadsheets.values.get({
			spreadsheetId,
			range: SIGNUP_SHEET_RANGE,
		}),
		'programReminders (read Signup Sheet)',
	);
	if (!response || !response.data) {
		console.error(`${LOG_PREFIX} ❌ Could not read the Signup Sheet — will retry next poll`);
		return;
	}

	const { programs, error } = parseSignupSheet(response.data.values || []);
	if (error) {
		warnOnce(`layout:${error}`, `Could not parse the Signup Sheet: ${error}`);
		return;
	}

	const entries = [];
	for (const program of programs) {
		if (getSkipReason(program)) continue;

		const start = computeProgramStart(program, config.regionTimeZones, config.defaultTimeZone);
		if (!start) {
			// Only flag unparseable times on upcoming programs, not old columns or placeholders.
			const date = parseProgramDate(program.date);
			if (date && Date.UTC(date.year, date.month - 1, date.day) + 2 * 24 * HOUR_MS > now) {
				warnOnce(`time:${program.id}`, `Skipping ${describeProgram(program)}: can't parse the start time "${program.time}"`);
			}
			continue;
		}
		entries.push({ program, ...start });
	}

	const posts = planReminders(entries, reminderState, now, config.offsetsHours);
	if (posts.length === 0) return;

	// Only read the verification sheet when something is actually due.
	const nameIndex = await sheetsManager.buildVerificationNameIndex();
	if (!nameIndex) {
		console.error(`${LOG_PREFIX} ❌ Could not build the verification name index — ${posts.length} reminder(s) will retry next poll`);
		return;
	}

	for (const post of posts) {
		await deliverPost(client, channel, post, nameIndex);
	}
}

async function pollProgramReminders(client) {
	if (isPolling) return; // a slow poll must not overlap the next one
	isPolling = true;
	try {
		await runPoll(client);
	}
	catch (error) {
		console.error(`${LOG_PREFIX} ❌ Poll failed:`, error);
	}
	finally {
		isPolling = false;
	}
}

/**
 * Start polling the Signup Sheet and posting program reminders.
 * @param {import('discord.js').Client} client
 * @param {number} [intervalMinutes]
 */
function startProgramReminders(client, intervalMinutes = DEFAULT_POLL_MINUTES) {
	config = loadConfig();
	reminderState = readState(config.statePath);

	const flags = [
		`every ${intervalMinutes} minutes`,
		`offsets ${config.offsetsHours.map(hours => `${hours}h`).join('/')}`,
		`mode ${config.mode}`,
	];
	if (config.dryRun) flags.push('DRY RUN');
	if (config.testUserId) flags.push(`test user ${config.testUserId}`);
	console.log(`${LOG_PREFIX} Starting program reminders (${flags.join(', ')})`);

	pollProgramReminders(client);
	setInterval(() => {
		pollProgramReminders(client);
	}, intervalMinutes * 60 * 1000);
}

module.exports = {
	startProgramReminders,
	// Pure helpers, exported for unit testing
	parseProgramDate,
	parseStartTime,
	isValidTimeZone,
	zonedTimeToUtc,
	getTimeZoneAbbreviation,
	buildRegionTimeZoneMap,
	resolveTimeZone,
	parseOffsetsHours,
	parseSignupSheet,
	getSkipReason,
	computeProgramStart,
	planReminders,
	markPostSent,
	pruneState,
	buildReminderContent,
	buildReminderEmbed,
	loadConfig,
};
