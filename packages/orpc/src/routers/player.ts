import { timingSafeEqual } from "node:crypto";
import { followedArtists } from "@lyterion/common/library/followed-artists";
import { playerSummary } from "@lyterion/common/library/player-summary";
import { createNativeClient } from "@lyterion/common/navidrome/native";
import { StartRunError, triggerTask } from "@lyterion/common/pipeline/start";
import { addWish, wishState } from "@lyterion/common/wishlist/add";
import { keepTrial } from "@lyterion/common/wishlist/remove";
import { quickWish, searchCandidates } from "@lyterion/common/wishlist/resolve";
import { isTrial, uncheckedUsers } from "@lyterion/common/wishlist/trial";
import { env } from "@lyterion/env/server";
import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { o } from "../procedures";
import { rateLimiters } from "../utils/rate-limiter";

/** keep-player's own token (LYTERION_PLAYER_TOKEN), not a dashboard session: it calls server to server. */
const playerProcedure = o.use(({ context, next }) => {
	const expected = env.LYTERION_PLAYER_TOKEN;
	if (!expected) throw new ORPCError("NOT_FOUND");
	const given = Buffer.from(context.headers.get("x-lyterion-token") ?? "");
	const want = Buffer.from(expected);
	if (given.length !== want.length || !timingSafeEqual(given, want)) {
		// A valid token is never throttled (the player polls); guessing one is.
		const guess = rateLimiters.strict.check(
			rateLimiters.strict.getIdentifier(context.headers, undefined),
		);
		if (!guess.success) throw new ORPCError("TOO_MANY_REQUESTS");
		throw new ORPCError("UNAUTHORIZED");
	}
	return next();
});

const trialInput = z.object({ recordingId: z.string().refine(isTrial) });

/** Late enough and the song may have been liked since the player asked. */
const REMOVE_TTL = "10m";

async function add(input: string, trial: boolean) {
	try {
		const { recordingId, meta } = await addWish(input, {}, { trial });
		return { recordingId, meta };
	} catch (err) {
		if (err instanceof StartRunError)
			throw new ORPCError("PRECONDITION_FAILED", { message: err.message });
		throw new ORPCError("BAD_REQUEST", {
			message: err instanceof Error ? err.message : String(err),
		});
	}
}

export const playerRouter = {
	summary: playerProcedure
		.route({ method: "GET", path: "/player/summary" })
		.handler(() => playerSummary()),
	// Who the owner follows on Spotify, for keep-player's "follow from spotify".
	followedArtists: playerProcedure
		.route({ method: "GET", path: "/player/followed-artists" })
		.handler(() => followedArtists()),
	// What a pasted link or name is, before anything is added (the preview card).
	wishlistPreview: playerProcedure
		.route({ method: "POST", path: "/player/wishlist/preview" })
		.input(z.object({ input: z.string().trim().min(2).max(300) }))
		.handler(async ({ input }) => {
			try {
				return await quickWish(input.input);
			} catch (err) {
				throw new ORPCError("BAD_REQUEST", {
					message: err instanceof Error ? err.message : String(err),
				});
			}
		}),
	// Songs a typed name could be, for the player to pick from.
	wishlistSearch: playerProcedure
		.route({ method: "POST", path: "/player/wishlist/search" })
		.input(z.object({ input: z.string().trim().min(2).max(300) }))
		.handler(({ input }) =>
			searchCandidates(input.input, {
				youtubeOptions: {
					cookiesPath: env.LYTERION_YTDLP_COOKIES_PATH,
					potProviderUrl: env.LYTERION_YTDLP_POT_PROVIDER_URL,
					binary: env.LYTERION_YTDLP_PATH,
				},
			}),
		),
	wishlistAdd: playerProcedure
		.route({ method: "POST", path: "/player/wishlist" })
		.input(z.object({ input: z.string().trim().min(2).max(300) }))
		.handler(({ input }) => add(input.input, false)),
	// A song to try (D-055), on its own route: an older Lyterion answers 404 instead of adding it for good.
	trialAdd: playerProcedure
		.route({ method: "POST", path: "/player/trial" })
		.input(z.object({ input: z.string().trim().min(2).max(300) }))
		.handler(({ input }) => add(input.input, true)),
	trialKeep: playerProcedure
		.route({ method: "POST", path: "/player/trial/keep" })
		.input(trialInput)
		.handler(async ({ input }) => ({
			kept: await keepTrial(input.recordingId),
		})),
	trialRemove: playerProcedure
		.route({ method: "POST", path: "/player/trial/remove" })
		.input(
			trialInput.extend({
				checked: z.array(z.string().max(255)).max(1000),
				since: z.number().int().positive(),
			}),
		)
		.handler(async ({ input: { recordingId, checked, since } }) => {
			const {
				LYTERION_NAVIDROME_URL: url,
				LYTERION_NAVIDROME_USER: user,
				LYTERION_NAVIDROME_PASSWORD: password,
			} = env;
			if (!url || !user || !password)
				throw new ORPCError("PRECONDITION_FAILED", {
					message: "navidrome isn't set up",
				});
			const navidrome = createNativeClient({ url, user, password });
			const unchecked = uncheckedUsers(
				await navidrome.users(),
				checked,
				new Date(since),
			);
			if (unchecked.length) return { asked: false, unchecked };
			try {
				await triggerTask(
					"wishlist.remove",
					{ recordingId },
					{ ttl: REMOVE_TTL },
				);
			} catch (err) {
				if (err instanceof StartRunError)
					throw new ORPCError("PRECONDITION_FAILED", { message: err.message });
				throw err;
			}
			return { asked: true, unchecked: [] };
		}),
	wishlistStatus: playerProcedure
		.route({ method: "POST", path: "/player/wishlist/status" })
		.input(z.object({ recordingId: z.string().min(1).max(100) }))
		.handler(({ input }) => wishState(input.recordingId)),
};
