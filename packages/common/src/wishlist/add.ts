import { randomUUID } from "node:crypto";

import { db } from "@lyterion/db";
import { libraryFile, recording } from "@lyterion/db/schema/library";
import { migrationRun } from "@lyterion/db/schema/run";
import { and, eq, isNotNull, sql } from "drizzle-orm";

import { runningWishRuns } from "../pipeline/live";
import { triggerTask } from "../pipeline/start";
import {
	CUSTOM_LINK_PREFIX,
	CUSTOM_TRACK_PREFIX,
	WISHLIST_RUN_KIND,
} from "./custom";
import { quickWish, type WishMeta } from "./resolve";
import { TRIAL_PREFIX } from "./trial";

// Trigger.dev reads priority as seconds ahead in the queue: someone waiting at the player jumps the backlog.
export const WISHLIST_PRIORITY_S = 3600;

export type WishPayload = { runId: number; recordingId: string };
export type WishAddPayload = WishPayload & { input: string };

export type WishDeps = {
	quick?: (input: string) => Promise<WishMeta>;
	trigger?: (
		id: string,
		payload: WishAddPayload | WishPayload,
	) => Promise<void>;
};

/** The id the recording keeps in place of a Spotify track; a pasted link rides along so the youtube provider offers exactly it. */
export function customTrackId(meta: WishMeta, id: string): string {
	return meta.linkUrl
		? `${CUSTOM_LINK_PREFIX}${meta.linkUrl}`
		: `${CUSTOM_TRACK_PREFIX}${id}`;
}

/**
 * A link or a name becomes one recording in its own one-track run. When the first look knows the length it goes straight
 * to the acquire ladder; otherwise it waits as `resolving` while the add task reads it with yt-dlp, so the player never
 * waits on that.
 */
export async function addWish(
	input: string,
	deps: WishDeps = {},
	{ trial = false }: { trial?: boolean } = {},
): Promise<{ runId: number; recordingId: string; meta: WishMeta }> {
	const meta = await (deps.quick ?? quickWish)(input);
	const known = meta.durationMs > 0;
	const id = randomUUID();
	const recordingId = `${trial ? TRIAL_PREFIX : "wish-"}${id}`;
	const { run, same } = await db.transaction(async (tx) => {
		// Two adds of the same thing at once: the second waits here and then finds the first.
		await tx.execute(
			sql`select pg_advisory_xact_lock(hashtext(${`${WISHLIST_RUN_KIND}:${input}`}))`,
		);
		const same = (await runningWishRuns(tx)).find(
			({ options }) =>
				options.input === input &&
				options.trial === trial &&
				typeof options.recordingId === "string",
		);
		if (same) return { run: same, same };
		const [run] = await tx
			.insert(migrationRun)
			.values({
				stages: {
					acquire: { status: "running", total: 1, done: 0, failed: 0 },
				},
				options: { kind: WISHLIST_RUN_KIND, input, trial, recordingId },
			})
			.returning();
		if (!run) throw new Error("could not start the run");
		await tx.insert(recording).values({
			id: recordingId,
			title: meta.title,
			artists: meta.artists,
			isrcs: meta.isrc ? [meta.isrc] : [],
			durationMs: meta.durationMs,
			preferredSpotifyTrackId: customTrackId(meta, id),
			status: known ? "queued" : "resolving",
		});
		return { run };
	});
	if (same)
		return {
			runId: run.id,
			recordingId: String(run.options.recordingId),
			meta,
		};
	try {
		const send =
			deps.trigger ??
			((id, payload) =>
				triggerTask(id, payload, { priority: WISHLIST_PRIORITY_S }));
		if (known) await send("acquire.recording", { runId: run.id, recordingId });
		else await send("wishlist.add", { runId: run.id, recordingId, input });
	} catch (err) {
		await db
			.update(migrationRun)
			.set({ status: "failed", finishedAt: new Date() })
			.where(eq(migrationRun.id, run.id));
		await db
			.update(recording)
			.set({ status: "missing" })
			.where(eq(recording.id, recordingId));
		throw err;
	}
	return { runId: run.id, recordingId, meta };
}

export type WishState = {
	status: "working" | "placed" | "review" | "missing" | "gone";
	stage: string;
	title?: string;
	artists?: string[];
	/** The song in Navidrome, once a scan has found the file. */
	songId?: string;
};

const WORKING = new Set([
	"resolving",
	"queued",
	"searching",
	"fetching",
	"verifying",
]);

/** Where a wishlist track is in the ladder, in the terms the player shows. */
export async function wishState(recordingId: string): Promise<WishState> {
	const [rec] = await db
		.select()
		.from(recording)
		.where(eq(recording.id, recordingId))
		.limit(1);
	if (!rec?.id.startsWith("wish-")) return { status: "gone", stage: "gone" };
	const named = { title: rec.title, artists: rec.artists };
	if (WORKING.has(rec.status))
		return { status: "working", stage: rec.status, ...named };
	// `linked` is a placed file that Navidrome has scanned.
	if (rec.status === "placed" || rec.status === "linked") {
		const [file] = await db
			.select({ songId: libraryFile.navidromeSongId })
			.from(libraryFile)
			.where(
				and(
					eq(libraryFile.recordingId, rec.id),
					eq(libraryFile.owned, true),
					isNotNull(libraryFile.navidromeSongId),
				),
			)
			.limit(1);
		return {
			status: "placed",
			stage: rec.status,
			...named,
			...(file?.songId ? { songId: file.songId } : {}),
		};
	}
	if (rec.status === "review")
		return { status: "review", stage: rec.status, ...named };
	return { status: "missing", stage: rec.status, ...named };
}
