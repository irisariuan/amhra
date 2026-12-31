import { modLogRecords } from "./modLog";
import { playRecords } from "./playLimit";
import type { RecordStore } from "./records";
import { settingRecords } from "./settingStore";
import { ticketRecords } from "./tickets";
import { usageRecords } from "./usageHistory";
import { listenRecords } from "./voice/listenHistory";
// Loaded for the settings store each one makes: rows of one that is not there
// yet would look deleted.
import "./addedFonts";
import "./aiReview";
import "./botProfile";
import "./commandOff";
import "./dashboardLinkOwner";
import "./guildSetting";
import "./looks";
import "./lyrics";
import "./memberBlock";
import "./songBan";
import "./songLinks";
import "./userSetting";
import "./voice/proxyStore";

/** Everything that goes to the database, for lib/records.ts. */
export const recordStores: RecordStore[] = [
	settingRecords,
	ticketRecords,
	modLogRecords,
	usageRecords,
	listenRecords,
	playRecords,
];
