import { PGlite } from "@electric-sql/pglite";
import { recording } from "@lyterion/db/schema/library";
import { migrationRun } from "@lyterion/db/schema/run";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { trigger, batchTrigger, cancel } = vi.hoisted(() => ({
	cancel: vi.fn(async (_: { filter: { taskIdentifier: string[] } }) => ({})),
	trigger: vi.fn(async (..._: unknown[]) => ({})),
	batchTrigger: vi.fn(async (..._: unknown[]) => ({})),
}));
vi.mock("@lyterion/env/server", () => ({
	env: {
		LYTERION_MUSIC_DIR: "/tmp",
		LYTERION_STAGING_DIR: "/tmp/lyterion-no-staging",
		LYTERION_STAGING_BUDGET_GB: 1,
		LYTERION_MIN_FREE_GB: 0,
	},
}));
vi.mock("@lyterion/db", async () => ({
	db: drizzle({ client: new PGlite() }),
}));
vi.mock("@trigger.dev/sdk", () => {
	const task = (options: object) => ({ ...options, trigger });
	return {
		task,
		schedules: { task },
		queue: (options: object) => options,
		queues: { retrieve: async () => ({ paused: false }) },
		tasks: { trigger, batchTrigger },
		runs: { bulk: { cancel } },
		idempotencyKeys: { create: async (key: string) => key },
		logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		configure: vi.fn(),
	};
});

import { db } from "@lyterion/db";
import { dispatchAcquire } from "../../acquire/dispatch";
import { markWaiting, releaseStaleClaims } from "../../acquire/queue";
import type { Provider } from "../../providers/types";
import { acquireOneSafely } from "../../trigger/tasks/acquire-recording";
import { reapStalledRun } from "../../trigger/tasks/pipeline-watchdog";
import { spotifySyncTask } from "../../trigger/tasks/spotify-sync";
import { addWish } from "../../wishlist/add";
import type { WishMeta } from "../../wishlist/resolve";
import { supersedeRuns } from "../start";

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

const add = (input: string) =>
	addWish(input, {
		quick: async () =>
			({ title: input, artists: ["a"], durationMs: 1000 }) as WishMeta,
		trigger: async () => {},
	});

async function libraryRun(stages = {}, startedAt = new Date()) {
	const [run] = await db
		.insert(migrationRun)
		.values({ options: { mode: "incremental" }, stages, startedAt })
		.returning();
	if (!run) throw new Error("no run");
	return run.id;
}

const song = (id: string, status: "queued" | "waiting", updatedAt?: Date) =>
	db.insert(recording).values({
		id,
		title: id,
		durationMs: 1000,
		preferredSpotifyTrackId: id,
		status,
		...(updatedAt ? { updatedAt } : {}),
	});

const runStatus = async (id: number) =>
	(await db.select().from(migrationRun).where(eq(migrationRun.id, id)))[0]
		?.status;
const songStatus = async (id: string) =>
	(await db.select().from(recording).where(eq(recording.id, id)))[0]?.status;

beforeAll(async () => {
	await migrate(db as never, {
		migrationsFolder: new URL("../../../../db/src/migrations", import.meta.url)
			.pathname,
	});
});

beforeEach(async () => {
	vi.clearAllMocks();
	await db.delete(migrationRun);
	await db.delete(recording);
});

describe("added songs next to a sync", () => {
	it("adds several while a sync runs, and the same one only once", async () => {
		await libraryRun();
		const [first, again] = await Promise.all([add("one"), add("one")]);
		const second = await add("two");
		expect(second.recordingId).not.toBe(first.recordingId);
		expect(again.recordingId).toBe(first.recordingId);
	});

	it("keeps an added song out of the sync's clean-up", async () => {
		await libraryRun();
		const { recordingId } = await add("one");
		await song("left-over", "queued");
		expect(await releaseStaleClaims()).toBe(1);
		expect(await songStatus(recordingId)).toBe("queued");
		await db
			.update(recording)
			.set({ status: "missing" })
			.where(eq(recording.id, recordingId));
		expect(await markWaiting()).toBe(1);
		expect(await songStatus(recordingId)).toBe("missing");
	});

	it("doesn't pull the sync's backlog into an added song's run", async () => {
		await libraryRun({ acquire: { total: 1, done: 0, failed: 0 } });
		await song("backlog", "waiting");
		const { runId, recordingId } = await add("one");
		await acquireOneSafely({ runId, recordingId }).catch(() => {});
		expect(await runStatus(runId)).toBe("done");
		expect(await songStatus("backlog")).toBe("waiting");
	});
});

describe("restarting a sync", () => {
	it("keeps a download of the stopped sync away from the new backlog", async () => {
		const old = await libraryRun({ acquire: { total: 1, done: 0, failed: 0 } });
		await song("downloading", "queued");
		const provider = {
			id: "youtube",
			phase: "A",
			search: async () => {
				await supersedeRuns();
				await song("backlog", "waiting");
				return [];
			},
		} as unknown as Provider;
		await acquireOneSafely({ runId: old, recordingId: "downloading" }, [
			provider,
		]);
		expect(await runStatus(old)).toBe("cancelled");
		expect(await songStatus("backlog")).toBe("waiting");
	});

	it("stops the sync and lets the added song finish", async () => {
		const sync = await libraryRun();
		const { runId } = await add("one");
		expect(await supersedeRuns()).toEqual([sync]);
		expect(await runStatus(runId)).toBe("running");
		expect(cancel.mock.calls[0]?.[0].filter.taskIdentifier).not.toContain(
			"acquire.recording",
		);
	});
});

describe("dead runs", () => {
	it("claims nothing for a run that was stopped", async () => {
		const id = await libraryRun({ acquire: { total: 1, done: 0, failed: 0 } });
		await song("backlog", "waiting");
		await supersedeRuns();
		expect(await dispatchAcquire(id)).toBe(0);
		expect(await songStatus("backlog")).toBe("waiting");
	});

	it("doesn't hand back a run from before runs kept their recording", async () => {
		await db.insert(migrationRun).values({
			options: { kind: "wishlist", input: "one", trial: false },
		});
		expect((await add("one")).recordingId).toMatch(/^wish-/);
	});

	it("leaves nothing in flight when an added song can't start", async () => {
		const failing = addWish("one", {
			quick: async () =>
				({ title: "one", artists: ["a"], durationMs: 1000 }) as WishMeta,
			trigger: async () => {
				throw new Error("404");
			},
		});
		await expect(failing).rejects.toThrow("404");
		const songs = await db.select().from(recording);
		expect(songs.map((s) => s.status)).toEqual(["missing"]);
	});

	it("picks the backlog up again when the first dispatch failed", async () => {
		await libraryRun({ acquire: { total: 1, done: 0, failed: 0 } });
		await song("backlog", "waiting");
		await reapStalledRun();
		expect(await songStatus("backlog")).toBe("queued");
	});

	it("closes an added song's run once the song is done, and a drained sync next to one still going", async () => {
		const sync = await libraryRun({
			acquire: { total: 1, done: 0, failed: 0 },
		});
		const placed = await add("one");
		const going = await add("two");
		await db
			.update(recording)
			.set({ status: "placed" })
			.where(eq(recording.id, placed.recordingId));
		await reapStalledRun();
		expect(await runStatus(placed.runId)).toBe("done");
		expect(await runStatus(going.runId)).toBe("running");
		expect(await runStatus(sync)).toBe("done");
	});

	it("fails a sync whose export couldn't start", async () => {
		trigger.mockRejectedValueOnce(new Error("404 page not found"));
		const { run } = spotifySyncTask as unknown as {
			run: () => Promise<unknown>;
		};
		await expect(run()).rejects.toThrow("404");
		const runs = await db.select().from(migrationRun);
		expect(runs.map((r) => r.status)).toEqual(["failed"]);
	});

	it("closes a run that never got to acquire, but not a young one", async () => {
		const id = await libraryRun({}, ago(5));
		await reapStalledRun();
		expect(await runStatus(id)).toBe("running");
		await db
			.update(migrationRun)
			.set({ startedAt: ago(7) })
			.where(eq(migrationRun.id, id));
		await reapStalledRun();
		expect(await runStatus(id)).toBe("failed");
	});

	it("fails an added song that stopped moving and leaves the sync alone", async () => {
		const sync = await libraryRun({
			acquire: { total: 1, done: 0, failed: 0 },
		});
		await song("syncing", "queued");
		const { runId, recordingId } = await add("one");
		await db
			.update(migrationRun)
			.set({ startedAt: ago(7) })
			.where(eq(migrationRun.id, runId));
		await reapStalledRun();
		expect(await runStatus(runId)).toBe("running");
		await db
			.update(recording)
			.set({ updatedAt: ago(7) })
			.where(eq(recording.id, recordingId));
		await reapStalledRun();
		expect(await runStatus(runId)).toBe("failed");
		expect(await songStatus(recordingId)).toBe("missing");
		expect(await runStatus(sync)).toBe("running");
		expect(await songStatus("syncing")).toBe("queued");
	});
});
