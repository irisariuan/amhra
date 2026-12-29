/**
 * The two scripts the browser downloader runs inside YouTube's page.
 *
 * They are text, not functions: they run in the browser, and a compiled
 * function would carry helpers the page does not have.
 */

/** Name of the function the page calls with each piece of audio */
export const AUDIO_BINDING = "amhraAudio";

/** Where YouTube's answer about a video says which adverts to play */
const ADVERT_FIELDS = ["adPlacements", "adSlots", "playerAds", "adBreakHeartbeatParams"];

/**
 * Runs before YouTube's own code. Every time the player adds Opus audio to its
 * buffer, a copy is handed out.
 *
 * The adverts are taken out of YouTube's answer before the player reads it, so
 * it goes straight to the song. The answer is written into the page, and later
 * ones are fetched as JSON; both ways are covered.
 *
 * Messages are `stream|seconds|kind|base64`. Each MediaSource is its own stream
 * with its own length, which is what tells an advert's sound from the song's.
 */
export const CAPTURE_SCRIPT = `(() => {
	if (window.top !== window || typeof MediaSource === "undefined") return;
	const send = window.${AUDIO_BINDING};
	const withoutAdverts = (answer) => {
		if (answer && typeof answer === "object") {
			if (answer.playerResponse) withoutAdverts(answer.playerResponse);
			if (answer.playabilityStatus) for (const name of ${JSON.stringify(ADVERT_FIELDS)}) delete answer[name];
		}
		return answer;
	};
	let first;
	Object.defineProperty(window, "ytInitialPlayerResponse", {
		configurable: true,
		get: () => first,
		set: (answer) => { first = withoutAdverts(answer); },
	});
	const parse = JSON.parse;
	JSON.parse = function (...args) {
		return withoutAdverts(parse.apply(this, args));
	};
	const json = Response.prototype.json;
	Response.prototype.json = function () {
		return json.call(this).then(withoutAdverts);
	};
	let streams = 0;
	// Its own for each page, as the next page counts from one again.
	const page = Math.random().toString(36).slice(2);
	const urls = (window.__amhraStreams = new Map());
	const say = (info, kind, text) => send([info.stream, info.source.duration, kind, text].join("|"));
	const ids = new WeakMap();
	const idOf = (source) => {
		if (!ids.has(source)) ids.set(source, page + "-" + ++streams);
		return ids.get(source);
	};
	const createObjectURL = URL.createObjectURL;
	URL.createObjectURL = function (object) {
		const url = createObjectURL.call(this, object);
		if (object instanceof MediaSource) urls.set(url, idOf(object));
		return url;
	};
	const addSourceBuffer = MediaSource.prototype.addSourceBuffer;
	const audio = new WeakMap();
	MediaSource.prototype.addSourceBuffer = function (type) {
		const buffer = addSourceBuffer.call(this, type);
		if (/^audio\\//.test(type)) window.__amhraSound = type;
		if (/^audio\\/webm/.test(type)) {
			audio.set(buffer, { stream: idOf(this), source: this });
		}
		return buffer;
	};
	const appendBuffer = SourceBuffer.prototype.appendBuffer;
	SourceBuffer.prototype.appendBuffer = function (data) {
		const info = audio.get(this);
		// First, so that a full buffer that throws is not counted as added.
		appendBuffer.call(this, data);
		if (!info) return;
		const bytes = ArrayBuffer.isView(data)
			? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
			: new Uint8Array(data);
		let text = "";
		for (let i = 0; i < bytes.length; i += 32768) {
			text += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
		}
		say(info, "data", btoa(text));
	};
	const abort = SourceBuffer.prototype.abort;
	SourceBuffer.prototype.abort = function () {
		const info = audio.get(this);
		abort.call(this);
		if (info) say(info, "abort", "");
	};
})()`;

/** What {@link STEP_SCRIPT} answers */
export interface PageState {
	/** YouTube's verdict on this visitor and video, once the page has one */
	status: string | null;
	reason: string | null;
	live: boolean;
	title: string | null;
	/** The video's own length, in seconds */
	seconds: number;
	ad: boolean;
	/** The stream the player is playing, when it can be told */
	stream: string | null;
	/** The player shows the video asked for, and has started it */
	playing: boolean;
	ended: boolean;
	/** Where playback is, and up to where the player has loaded, in seconds */
	at: number;
	loaded: number;
	/** The kind of audio the player was last given */
	sound: string | null;
	error: string | null;
}

/**
 * Look at the player, and move the watching along.
 *
 * An advert that plays all the same is skipped with its button when it has one,
 * and jumped to its end when not. In the video itself, playback jumps to near the
 * end of what is already loaded, as dragging the time bar there would, so the
 * player asks for the next part sooner than it would by itself.
 */
export const STEP_SCRIPT = `(() => {
	const player = document.querySelector("#movie_player");
	const video = player && player.querySelector("video");
	const answer = (player && player.getPlayerResponse && player.getPlayerResponse())
		|| window.ytInitialPlayerResponse || {};
	const details = answer.videoDetails || {};
	const verdict = answer.playabilityStatus || {};
	const ad = !!player && player.classList.contains("ad-showing");
	const state = {
		status: verdict.status || null,
		reason: verdict.reason || null,
		live: !!details.isLive,
		title: details.title || null,
		seconds: Number(details.lengthSeconds) || 0,
		ad,
		stream: (video && window.__amhraStreams && window.__amhraStreams.get(video.src)) || null,
		playing: false,
		ended: false,
		at: 0,
		loaded: 0,
		sound: window.__amhraSound || null,
		error: video && video.error ? video.error.message || "code " + video.error.code : null,
	};
	if (!video) return state;
	video.muted = true;
	if (video.paused && !video.ended) video.play().catch(() => {});
	if (ad) {
		const skip = [...player.querySelectorAll('button[class*="skip"]')].find((button) => button.offsetParent);
		if (skip) skip.click();
		// Never the song, which can be in the player before the advert's sign is gone.
		const isSong = Math.abs(video.duration - state.seconds) <= 3;
		if (state.seconds > 0 && !isSong && Number.isFinite(video.duration) && video.duration - video.currentTime > 1) {
			video.currentTime = video.duration - 0.1;
		}
		return state;
	}
	if (video.readyState < 2) return state;
	state.playing = true;
	state.ended = video.ended;
	state.at = video.currentTime;
	if (player.setPlaybackQualityRange && !window.__amhraSmall) {
		window.__amhraSmall = true;
		player.setPlaybackQualityRange("tiny", "tiny");
	}
	for (let i = 0; i < video.buffered.length; i++) {
		if (video.buffered.start(i) > video.currentTime + 0.1) continue;
		const end = video.buffered.end(i);
		state.loaded = end;
		if (end - video.currentTime > 4) video.currentTime = end - 1;
	}
	return state;
})()`;
