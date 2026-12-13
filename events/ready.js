const { Events } = require('discord.js');
const sheetsManager = require('../utils/sheets');
const { startCalendarSync } = require('../utils/calendarSync');
const { startHourApprovalSync } = require('../utils/hourApprovalSync');
const { restoreHourAuditSessions } = require('../utils/hourAudit');
const { startProgramReminders } = require('../utils/programReminders');
const memberCache = require('../utils/memberCache');
const welcomeMessages = require('../utils/welcomeMessages');

module.exports = {
	name: Events.ClientReady,
	once: true,
	async execute(client) {
		console.log(`Ready! Logged in as ${client.user.tag}`);
		
		// Load persistent member cache from disk
		console.log('📂 Loading member cache from disk...');
		memberCache.load();

		// Load pending welcome-ping messages so they can still be cleaned up after a restart
		welcomeMessages.load();
		
		// Track guild member counts to only log when changed
		const guildMemberCounts = new Map();
		
		// Fetch all guild members to populate cache (for nickname conflict detection and broadcasts)
		const fetchAllMembers = async () => {
			try {
				for (const guild of client.guilds.cache.values()) {
					const previousCount = guildMemberCounts.get(guild.id);
					
					// Only log "Fetching" on initial load
					if (memberCache.isInitialLoad) {
						console.log(`🔄 Fetching members for guild: ${guild.name}...`);
					}
					
					const members = await guild.members.fetch({ force: true });
					
					// Only log if count changed or it's the initial load
					if (memberCache.isInitialLoad || previousCount !== members.size) {
						console.log(`✅ Cached ${members.size} members from guild: ${guild.name}`);
						guildMemberCounts.set(guild.id, members.size);
					}
					
					// Update persistent cache
					memberCache.updateFromGuild(members);
				}
				
				// Mark initial load as complete after first run
				if (memberCache.isInitialLoad) {
					memberCache.isInitialLoad = false;
				}
			}
			catch (error) {
				console.error('⚠️ Failed to fetch guild members:', error.message);
			}
		};

		// Initial fetch (even if we loaded from disk, we want fresh data)
		await fetchAllMembers();

		// Refresh member cache every 15 minutes to keep it warm
		setInterval(async () => {
			console.log('🔄 Refreshing member cache...');
			await fetchAllMembers();
		}, 15 * 60 * 1000); // 15 minutes
		
		// Initialize Google Sheets API
		try {
			await sheetsManager.initialize();
			console.log('✅ Google Sheets integration ready');
		}
		catch (error) {
			console.error('❌ Failed to initialize Google Sheets:', error.message);
		}

		// Start automatic calendar synchronization
		try {
			startCalendarSync(client, 5); // Check every 5 minutes
			console.log('✅ Calendar synchronization started');
		}
		catch (error) {
			console.error('❌ Failed to start calendar sync:', error.message);
		}

		// Start automatic hour approval notifications (if enabled)
		const hourApprovalRaw = process.env.HOUR_APPROVAL_ENABLED;
		const hourApprovalEnabled = hourApprovalRaw === 'true';
		if (hourApprovalEnabled) {
			try {
				const pollMinutes = parseInt(process.env.HOUR_APPROVAL_POLL_MINUTES, 10) || 5;
				await startHourApprovalSync(client, pollMinutes);
				console.log('✅ Hour approval sync started');
			}
			catch (error) {
				console.error('❌ Failed to start hour approval sync:', error.message);
			}
		}
		else if (hourApprovalRaw === undefined || hourApprovalRaw === null || hourApprovalRaw === '') {
			console.warn('⚠️ Hour approval sync is not running — HOUR_APPROVAL_ENABLED is not set in your .env file. Set it to true to enable DM notifications.');
		}
		else {
			console.log('ℹ️ Hour approval sync is intentionally disabled (HOUR_APPROVAL_ENABLED=false)');
		}

		// Restore BD audit sessions so audit buttons posted before a restart stay
		// actionable. Runs even when hour approval sync is disabled — already-posted
		// audits must still be resolvable.
		try {
			await restoreHourAuditSessions(client);
		}
		catch (error) {
			console.error('❌ Failed to restore hour audit sessions:', error.message);
		}

		// Start program reminder posts (if enabled)
		const programReminderRaw = process.env.PROGRAM_REMINDER_ENABLED;
		const programReminderEnabled = programReminderRaw === 'true';
		if (programReminderEnabled) {
			try {
				const pollMinutes = parseFloat(process.env.PROGRAM_REMINDER_POLL_MINUTES);
				startProgramReminders(client, pollMinutes > 0 ? pollMinutes : 10);
				console.log('✅ Program reminders started');
			}
			catch (error) {
				console.error('❌ Failed to start program reminders:', error.message);
			}
		}
		else if (programReminderRaw === undefined || programReminderRaw === null || programReminderRaw === '') {
			console.warn('⚠️ Program reminders are not running — PROGRAM_REMINDER_ENABLED is not set in your .env file. Set it to true to post reminders before programs.');
		}
		else {
			console.log('ℹ️ Program reminders are intentionally disabled (PROGRAM_REMINDER_ENABLED=false)');
		}

		// Start periodic check for users who left the server (if enabled)
		const checkLeftUsersEnabled = process.env.CHECK_LEFT_USERS_ENABLED === 'true';
		if (checkLeftUsersEnabled) {
			try {
				const checkLeftUsers = async () => {
					const guildId = process.env.GUILD_ID;
					const guild = await client.guilds.fetch(guildId);
					const result = await sheetsManager.checkLeftUsers(guild);
					console.log(`[LeftUsersCheck] Completed: ${result.checked} checked, ${result.marked} marked, ${result.unmarked || 0} unmarked`);
				};

				// Run immediately on startup
				checkLeftUsers();

				// Then run every 6 hours (21600000 ms)
				setInterval(checkLeftUsers, 2 * 60 * 60 * 1000);
				console.log('✅ Left users checker started (runs every 6 hours)');
			}
			catch (error) {
				console.error('❌ Failed to start left users checker:', error.message);
			}
		}
		else {
			console.log('ℹ️ Left users checker is disabled (CHECK_LEFT_USERS_ENABLED=false)');
		}
	},
};
