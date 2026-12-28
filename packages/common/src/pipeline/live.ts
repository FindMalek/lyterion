import { db } from "@lyterion/db";
import { recording } from "@lyterion/db/schema/library";
import { migrationRun } from "@lyterion/db/schema/run";
import { and, eq, notExists, type SQL, sql } from "drizzle-orm";

import { WISHLIST_RUN_KIND } from "../wishlist/custom";

const kind = sql`${migrationRun.options} ->> 'kind'`;
export const isLibraryRun = sql<boolean>`${kind} is distinct from ${WISHLIST_RUN_KIND}`;

export async function runningLibraryRun() {
	const [run] = await db
		.select()
		.from(migrationRun)
		.where(and(eq(migrationRun.status, "running"), isLibraryRun))
		.limit(1);
	return run ?? null;
}

export function runningWishRuns(tx: Pick<typeof db, "select"> = db) {
	return tx
		.select()
		.from(migrationRun)
		.where(
			and(eq(migrationRun.status, "running"), eq(kind, WISHLIST_RUN_KIND)),
		);
}

export function notHeldByWish(): SQL {
	return notExists(
		db
			.select({ one: sql`1` })
			.from(migrationRun)
			.where(
				and(
					eq(migrationRun.status, "running"),
					sql`${migrationRun.options} ->> 'recordingId' = ${recording.id}`,
				),
			),
	);
}
