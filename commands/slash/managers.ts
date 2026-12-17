import {
	InteractionContextType,
	MessageFlags,
	SlashCommandBuilder,
	type SlashCommandSubcommandBuilder,
} from "discord.js";
import { GLOBAL_SERVER_ID, guildSetting, replaceGuildSetting } from "../../lib/guildSetting";
import { type Command } from "../../lib/interaction";
import { languageText } from "../../lib/language";
import { dcb } from "../../lib/misc";
import { discordActor } from "../../lib/serverAccess";
import {
	applyServerPatch,
	managesRoles,
	MAX_ROLES,
	ROLE_FLAGS,
	SERVER_CHUNKS,
	type RoleFlag,
} from "../../lib/serverSettingPlan";

/** What each flag lets a role do, as the options and the list name it. */
const FLAG_TEXT: Record<RoleFlag, { label: string; description: string }> = {
	...SERVER_CHUNKS,
	roles: { label: "Manage roles", description: "Change which roles may change which settings." },
};

const flagOptions = (sub: SlashCommandSubcommandBuilder) => {
	for (const flag of ROLE_FLAGS) {
		sub.addBooleanOption((option) =>
			option.setName(flag).setDescription(FLAG_TEXT[flag].description.slice(0, 100)),
		);
	}
	return sub;
};

const labels = (flags: readonly RoleFlag[]) => flags.map((flag) => FLAG_TEXT[flag].label).join(", ");

/**
 * Which roles may change the server's settings, a chunk at a time
 * (lib/serverSettingPlan.ts). Administrators always may; this is how they let
 * others. The dashboard's Server settings page does the same.
 */
export default {
	data: new SlashCommandBuilder()
		.setName("managers")
		.setDescription("Choose which roles can change my settings in this server")
		.addSubcommand((sub) =>
			flagOptions(
				sub
					.setName("set")
					.setDescription("Say what a role may change; anything left out is not allowed")
					.addRoleOption((option) =>
						option.setName("role").setDescription("The role").setRequired(true),
					),
			),
		)
		.addSubcommand((sub) =>
			sub
				.setName("remove")
				.setDescription("Stop a role from changing any settings")
				.addRoleOption((option) =>
					option.setName("role").setDescription("The role").setRequired(true),
				),
		)
		.addSubcommand((sub) => sub.setName("list").setDescription("Show which roles can change what"))
		// Shown to everyone and checked when run, so a role given "Manage
		// roles" can use it as well as the administrators.
		.setContexts(InteractionContextType.Guild),
	async execute({ interaction, language }) {
		if (!interaction.guild)
			return await interaction.reply({
				content: languageText("server_only_command", language),
			});
		const guildId = interaction.guild.id;
		const current = guildSetting(guildId);
		const roles = current.roles ?? {};
		const reply = (id: string, replace?: Record<string, string>) =>
			interaction.reply({
				content: languageText(id, language, replace),
				flags: MessageFlags.Ephemeral,
				allowedMentions: { parse: [] },
			});

		const subcommand = interaction.options.getSubcommand();
		if (subcommand === "list") {
			const list = Object.entries(roles)
				.map(([id, flags]) => `<@&${id}>: ${labels(flags)}`)
				.join("\n");
			return list ? reply("managers_list", { list }) : reply("managers_none");
		}

		const member = await interaction.guild.members.fetch(interaction.user.id);
		const actor = await discordActor(member);
		if (!managesRoles(actor)) return reply("managers_forbidden");

		const role = interaction.options.getRole("role", true);
		// @everyone (whose id is the server's) and bot-managed roles are not given flags
		if (subcommand === "set" && (role.id === guildId || ("managed" in role && role.managed))) {
			return reply("managers_role_not_allowed");
		}
		const mention = `<@&${role.id}>`;
		// Read again after the awaits above, and send only this role, so an edit
		// saved meanwhile (dashboard or another /managers) is kept
		const latest = guildSetting(guildId);
		const fresh = latest.roles ?? {};
		let flags: RoleFlag[] = [];
		if (subcommand === "remove") {
			if (!fresh[role.id]) return reply("managers_not_listed", { role: mention });
		} else {
			flags = ROLE_FLAGS.filter((flag) => interaction.options.getBoolean(flag) === true);
			if (!flags.length) return reply("managers_no_flags");
			if (!fresh[role.id] && Object.keys(fresh).length >= MAX_ROLES) {
				return reply("managers_too_many");
			}
		}

		const patched = applyServerPatch(
			latest,
			{ rolePatch: { [role.id]: flags } },
			actor,
			"server",
			guildSetting(GLOBAL_SERVER_ID),
		);
		if ("error" in patched) {
			// Past managesRoles above, a 403 means a flag they do not hold themselves
			return reply(patched.status === 403 ? "managers_flag_not_held" : "managers_forbidden");
		}
		replaceGuildSetting(guildId, patched.next);
		dcb.log(
			`(Guild ID: ${guildId}) Role ${role.id} may now change [${flags.join(", ")}], set by ${interaction.user.id}`,
		);
		return subcommand === "remove"
			? reply("managers_removed", { role: mention })
			: reply("managers_set", { role: mention, flags: labels(flags) });
	},
} as Command<SlashCommandBuilder>;
