import { env } from "@lyterion/env/server";
import { logger, queue, schedules, task } from "@trigger.dev/sdk";

import { uncheckedListeners } from "../../wishlist/listeners";
import { isRecorded, removeTrial } from "../../wishlist/remove";
import { purgeRemoved } from "../../wishlist/trial";
import { requestScan } from "./navidrome-scan";

const options = () => ({
	musicDir: env.LYTERION_MUSIC_DIR,
	librarySubdir: env.LYTERION_LIBRARY_SUBDIR,
});

// Its own queue: behind hour-long downloads the request would outlive its ttl. One at a time, so the purge never meets a removal halfway.
const removeQueue = queue({ name: "wishlist-remove", concurrencyLimit: 1 });

export const wishlistRemoveTask = task({
	id: "wishlist.remove",
	queue: removeQueue,
	maxDuration: 300,
	retry: { maxAttempts: 1 },
	run: async (payload: {
		recordingId: string;
		checked: string[];
		since: number;
	}) => {
		const { recordingId, checked, since } = payload;
		// Asked again: somebody can have opened Navidrome while this was queued.
		const unchecked = await uncheckedListeners(checked, since);
		if (unchecked?.length !== 0) {
			logger.info("trial stays", { recordingId, unchecked });
			return { removed: false, reason: "likes not read" };
		}
		const result = await removeTrial(recordingId, options());
		if (result.removed) await requestScan();
		logger.info("trial removal", { recordingId, ...result });
		return result;
	},
});

export const wishlistPurgeDaily = schedules.task({
	id: "wishlist.purge.daily",
	cron: "30 4 * * *",
	maxDuration: 300,
	queue: removeQueue,
	run: async () => {
		const result = await purgeRemoved(options(), isRecorded);
		if (result.restored) await requestScan();
		return result;
	},
});
