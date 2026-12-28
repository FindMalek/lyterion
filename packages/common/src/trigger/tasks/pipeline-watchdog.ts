import { db } from "@lyterion/db";
import { recording } from "@lyterion/db/schema/library";
import { logger, queues, schedules } from "@trigger.dev/sdk";
import { eq } from "drizzle-orm";

import { dispatchAcquire } from "../../acquire/dispatch";
import {
	failIfInFlight,
	IN_FLIGHT,
	inFlight,
	reapInFlight,
	waiting,
} from "../../acquire/queue";
import { finishRun, incrementStage } from "../../pipeline/advance";
import { runningLibraryRun, runningWishRuns } from "../../pipeline/live";
import { drained, neverAcquired, STALL_MS } from "../../pipeline/stall";
import { ACQUIRE_STAGE, closeRun } from "./acquire-recording";

async function reapWishRuns(before: Date): Promise<number[]> {
	const reaped: number[] = [];
	for (const run of await runningWishRuns()) {
		const id = String(run.options.recordingId);
		const [song] = await db
			.select({ status: recording.status, updatedAt: recording.updatedAt })
			.from(recording)
			.where(eq(recording.id, id));
		if (song && !IN_FLIGHT.some((status) => status === song.status))
			await closeRun(run.id);
		else if (run.startedAt < before && (!song || song.updatedAt < before)) {
			await failIfInFlight(id);
			await finishRun(run.id, "failed");
		} else continue;
		reaped.push(run.id);
	}
	return reaped;
}

/** Fails tracks whose task vanished and closes runs that have nothing left to do. Safe to call any time. */
export async function reapStalledRun(now = new Date()) {
	// A paused queue holds claimed tracks on purpose: they aren't lost, so nothing to reap until it resumes.
	const queue = await queues
		.retrieve({ type: "custom", name: "acquire" })
		.catch(() => null);
	const before = new Date(now.getTime() - STALL_MS);
	if (!queue?.paused) {
		const wishes = await reapWishRuns(before);
		if (wishes.length > 0) logger.warn("stalled wishlist runs", { wishes });
	}
	const run = await runningLibraryRun();
	if (!run) return null;
	if (neverAcquired(run, before)) {
		await finishRun(run.id, "failed");
		logger.warn("run never got to acquire", { runId: run.id });
		return { runId: run.id, reaped: 0, closed: true };
	}
	if (queue?.paused)
		return { runId: run.id, reaped: 0, closed: false, paused: true };
	const reaped = await reapInFlight(before);
	for (const _ of reaped)
		await incrementStage(run.id, ACQUIRE_STAGE, { failed: 1 });
	if (run.stages[ACQUIRE_STAGE]) await dispatchAcquire(run.id);
	const left = { inFlight: await inFlight(), waiting: await waiting() };
	const closed = drained(run.stages, left);
	if (closed) await closeRun(run.id);
	if (reaped.length > 0 || closed)
		logger.warn("stalled run", {
			runId: run.id,
			reaped: reaped.length,
			closed,
		});
	return { runId: run.id, reaped: reaped.length, closed };
}

export const pipelineWatchdogTask = schedules.task({
	id: "pipeline.watchdog",
	cron: "*/30 * * * *",
	maxDuration: 300,
	run: () => reapStalledRun(),
});
