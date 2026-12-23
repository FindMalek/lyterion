import { db } from "@lyterion/db";
import { libraryFile, recording } from "@lyterion/db/schema/library";
import {
	and,
	eq,
	inArray,
	isNull,
	TransactionRollbackError,
} from "drizzle-orm";

import {
	isTrial,
	type LibraryOptions,
	moveTrialAway,
	moveTrialBack,
	removalBlock,
	strayFiles,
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

export async function isRecorded(recordingId: string): Promise<boolean> {
	const rows = await db
		.select({ id: recording.id })
		.from(recording)
		.where(eq(recording.id, recordingId));
	return rows.length > 0;
}

export type RemoveResult = { removed: boolean; reason?: string };

export async function removeTrial(
	recordingId: string,
	options: LibraryOptions,
): Promise<RemoveResult> {
	if (!isTrial(recordingId)) return { removed: false, reason: "not a trial" };
	let moved = false;
	return db
		.transaction(async (tx) => {
			const files = await tx
				.select({ path: libraryFile.path, owned: libraryFile.owned })
				.from(libraryFile)
				.where(eq(libraryFile.recordingId, recordingId));
			const block = removalBlock(recordingId, files, options);
			if (block) return { removed: false, reason: block };
			if ((await strayFiles(recordingId, files, options)).length)
				return {
					removed: false,
					reason: "its folder has files we didn't write",
				};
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
			moved = await moveTrialAway(recordingId, options);
			return { removed: true };
		})
		.catch(async (err: unknown) => {
			if (moved) await moveTrialBack(recordingId, options);
			if (err instanceof TransactionRollbackError)
				return {
					removed: false,
					reason: "kept, still downloading or already gone",
				};
			throw err;
		});
}
