import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
	moveTrialAway,
	purgeRemoved,
	removalBlock,
	trialFolder,
	uncheckedUsers,
} from "../trial";

const ONE = "wish-trial-11111111-1111-4111-8111-111111111111";
const TWO = "wish-trial-22222222-2222-4222-8222-222222222222";
const OPTIONS = { musicDir: "/music", librarySubdir: "lyterion" };
const at = (id: string, file: string) => `/music/lyterion/_finds/${id}/${file}`;

describe("removalBlock (D-055)", () => {
	it("lets a trial go only when every file is its own, in its own folder", () => {
		const own = { path: at(ONE, "A/B/01 x.opus"), owned: true };
		expect(removalBlock(ONE, [own], OPTIONS)).toBeNull();
		for (const files of [
			[own, { path: at(TWO, "A/B/01 x.opus"), owned: true }],
			[{ ...own, owned: false }],
			[{ path: "/music/lyterion/A/B/01 x.opus", owned: true }],
			[{ path: at(ONE, "../../A/01 x.opus"), owned: true }],
		])
			expect(removalBlock(ONE, files, OPTIONS)).toMatch(/outside/);
	});

	it("refuses anything that isn't a trial id", () => {
		for (const id of [
			ONE.replace("trial-", ""),
			"wish-trial-..",
			`${ONE}/..`,
			"",
		]) {
			expect(trialFolder(id)).toBeNull();
			expect(removalBlock(id, [], OPTIONS)).toBe("not a trial");
		}
	});
});

it("names whoever used navidrome since the song came and wasn't checked", () => {
	const since = new Date("2026-12-10T00:00:00Z");
	const users = [
		{ userName: "Owner", lastAccessAt: "2026-12-20T00:00:00Z" },
		{ userName: "partner", lastAccessAt: "2026-12-11T00:00:00Z" },
		{ userName: "old guest", lastAccessAt: "2026-10-01T00:00:00Z" },
		{ userName: "never", lastAccessAt: null },
	];
	expect(uncheckedUsers(users, "owner", ["OWNER"], since)).toEqual(["partner"]);
	expect(uncheckedUsers(users, "owner", ["owner", "Partner"], since)).toEqual(
		[],
	);
	const odd = [...users, { userName: "undated" }];
	expect(uncheckedUsers(odd, "owner", ["owner", "partner"], since)).toEqual([
		"undated",
	]);
	expect(() => uncheckedUsers([], "owner", ["owner"], since)).toThrow(/list/);
});

describe("moving a trial away", () => {
	let options = OPTIONS;
	let root = "";
	beforeEach(async () => {
		const musicDir = await mkdtemp(path.join(tmpdir(), "trial-"));
		options = { musicDir, librarySubdir: "lyterion" };
		root = path.join(musicDir, "lyterion");
		for (const id of [ONE, TWO]) {
			await mkdir(path.join(root, "_finds", id, "A/B"), { recursive: true });
			await writeFile(path.join(root, "_finds", id, "A/B/01 x.opus"), id);
			await writeFile(path.join(root, "_finds", id, "A/B/01 x.lrc"), "la");
		}
	});
	afterEach(() => rm(options.musicDir, { recursive: true, force: true }));

	it("takes the song and its lyrics, leaves the same song kept under another id, and can be taken back for 30 days", async () => {
		const now = new Date("2026-12-23T10:00:00Z");
		const daysOn = (days: number) =>
			new Date(now.getTime() + days * 86_400_000);
		expect(await moveTrialAway(ONE, options, now)).toBe(true);
		expect(await readdir(path.join(root, "_finds"))).toEqual([TWO]);
		expect(await purgeRemoved(options, daysOn(29))).toBe(0);
		const kept = path.join(root, ".removed", ONE, "A/B");
		expect(await readFile(path.join(kept, "01 x.opus"), "utf8")).toBe(ONE);
		expect((await readdir(kept)).sort()).toEqual(["01 x.lrc", "01 x.opus"]);
		expect(await purgeRemoved(options, daysOn(31))).toBe(1);
		expect(await readdir(path.join(root, ".removed"))).toEqual([".ndignore"]);
		expect(await moveTrialAway(ONE, options)).toBe(false);
		await rm(root, { recursive: true });
		await expect(moveTrialAway(TWO, options)).rejects.toThrow(/ENOENT/);
	});
});
