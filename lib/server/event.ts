import type { QueueItem } from "../custom";
import EventEmitter from "node:events";

export enum SongEditType {
	Pause = "pause",
	Resume = "resume",
	Skip = "skip",
	Stop = "stop",
	AddSong = "addSong",
	AddPlaylist = "addPlaylist",
	SetTime = "setTime",
	RemoveSong = "removeSong",
	SetVolume = "setVolume",
	SetCrossfade = "setCrossfade",
	SetQueue = "setQueue",
	Quit = "quit",
	Mute = "mute",
	Unmute = "unmute",
	Loop = "loop",
	SkipSegment = "skipSegment",
	AutoSuggest = "autoSuggest",
	RemoveRadioSong = "removeRadioSong",
	AutoSkip = "autoSkip",
	SetMainVolume = "setMainVolume",
	SetSpeed = "setSpeed",
	AddMixTrack = "addMixTrack",
	RemoveMixTrack = "removeMixTrack",
	SetMixTrack = "setMixTrack",
	SkipMixTrack = "skipMixTrack",
	AddMixSong = "addMixSong",
	RemoveMixSong = "removeMixSong",
	MoveMixSong = "moveMixSong",
}

export type ExpressEventDetail = {
	url?: string;
	sec?: number;
	index?: number;
	volume?: number;
	speed?: number;
	crossfadeMs?: number;
	skipFadeMs?: number;
	queue?: QueueItem[];
	time?: number;
	loop?: boolean;
};

export enum ActionType {
	Exit = "exit",
	ReloadCommands = "reload",
	ReloadSetting = "reloadSetting",
	/** Put the staged release in now. */
	ApplyUpdate = "applyUpdate",
	/** Restart on the same version. */
	Restart = "restart",
}

export class ExpressEvent extends EventEmitter {
	on(event: "reloadCommands", listener: () => void | Promise<void>): this;
	on(event: string, listener: (...args: any[]) => void | Promise<void>) {
		return super.on(event, listener);
	}
	emitReloadCommands() {
		return super.emit("reloadCommands");
	}
}

export const event = new ExpressEvent();
