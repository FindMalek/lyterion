import { db } from "@lyterion/db";
import { libraryFile, recording } from "@lyterion/db/schema/library";
import {
	and,
	eq,
	inArray,
	isNull,
	TransactionRollbackError,
} from "drizzle-orm";

import type { NativeUser } from "../navidrome/native";
import {
	isTrial,
	type LibraryOptions,
	moveTrialAway,
	removalBlock,
	uncheckedUsers,
} from "./trial";

/** Remembered here, not only in the player: a player restored from an old backup can't have it removed. */
export async function keepTrial(recordingId: string): Promise<boolean> {
	if (!isTrial(recordingId)) return false;
	const rows = await db
		.update(recording)
		.set({ keptAt: new Date() })
		.where(eq(recording.id, recordingId))
		.returning({ id: recording.id });
	return rows.length > 0;
}

/** Null when the trial is already gone. */
export async function uncheckedSince(
	recordingId: string,
	checked: string[],
	users: () => Promise<NativeUser[]>,
): Promise<string[] | null> {
	const [rec] = await db
		.select({ createdAt: recording.createdAt })
		.from(recording)
		.where(eq(recording.id, recordingId))
		.limit(1);
	return rec ? uncheckedUsers(await users(), checked, rec.createdAt) : null;
}

export type RemoveResult = { removed: boolean; reason?: string };

export async function removeTrial(
	recordingId: string,
	options: LibraryOptions,
): Promise<RemoveResult> {
	if (!isTrial(recordingId)) return { removed: false, reason: "not a trial" };
	return db
		.transaction(async (tx) => {
			const files = await tx
				.select({ path: libraryFile.path, owned: libraryFile.owned })
				.from(libraryFile)
				.where(eq(libraryFile.recordingId, recordingId));
			const block = removalBlock(recordingId, files, options);
			if (block) return { removed: false, reason: block };
			await tx
				.delete(libraryFile)
				.where(eq(libraryFile.recordingId, recordingId));
			const gone = await tx
				.delete(recording)
				.where(
					and(
						eq(recording.id, recordingId),
						isNull(recording.keptAt),
						inArray(recording.status, [
							"placed",
							"linked",
							"skipped",
							"missing",
						]),
					),
				)
				.returning({ id: recording.id });
			if (gone.length === 0) tx.rollback();
			// Last, so a move that fails takes the rows back with it.
			await moveTrialAway(recordingId, options);
			return { removed: true };
		})
		.catch((err: unknown) => {
			if (err instanceof TransactionRollbackError)
				return {
					removed: false,
					reason: "kept, still downloading or already gone",
				};
			throw err;
		});
}
