import { env } from "@lyterion/env/server";
import { logger, task } from "@trigger.dev/sdk";

import { removeTrial } from "../../wishlist/remove";
import { purgeRemoved } from "../../wishlist/trial";
import { requestScan } from "./navidrome-scan";

// Its own queue: behind hour-long downloads the request would outlive its ttl.
export const wishlistRemoveTask = task({
	id: "wishlist.remove",
	queue: { name: "wishlist-remove", concurrencyLimit: 1 },
	maxDuration: 300,
	retry: { maxAttempts: 1 },
	run: async ({ recordingId }: { recordingId: string }) => {
		const options = {
			musicDir: env.LYTERION_MUSIC_DIR,
			librarySubdir: env.LYTERION_LIBRARY_SUBDIR,
		};
		const result = await removeTrial(recordingId, options);
		if (result.removed) await requestScan();
		const purged = await purgeRemoved(options);
		logger.info("trial removal", { recordingId, ...result, purged });
		return { ...result, purged };
	},
});
