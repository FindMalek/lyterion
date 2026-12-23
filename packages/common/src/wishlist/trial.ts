import {
	mkdir,
	readdir,
	rename,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import path from "node:path";

import { insideLibrary } from "../library/inside";
import type { NativeUser } from "../navidrome/native";

export const TRIAL_PREFIX = "wish-trial-";
const TRIAL_ID = /^wish-trial-[0-9a-f-]{36}$/;
const FINDS_DIR = "_finds";
const REMOVED_DIR = ".removed";
export const REMOVED_KEEP_DAYS = 30;

export type LibraryOptions = { musicDir: string; librarySubdir: string };

export const isTrial = (recordingId: string) => TRIAL_ID.test(recordingId);

/** Every trial has a folder of its own: two of the same song never share a path, and removing one can't reach another's file. */
export const trialFolder = (recordingId: string) =>
	isTrial(recordingId) ? path.join(FINDS_DIR, recordingId) : null;

export type TrialFile = { path: string; owned: boolean };

/** Null when the files are the trial's own and nothing else, otherwise why they must stay. */
export function removalBlock(
	recordingId: string,
	files: TrialFile[],
	options: LibraryOptions,
): string | null {
	const folder = trialFolder(recordingId);
	if (!folder) return "not a trial";
	const subdir = path.join(options.librarySubdir, folder);
	const foreign = files.some(
		(file) =>
			!file.owned || !insideLibrary(file.path, options.musicDir, subdir),
	);
	return foreign ? "it has a file outside its own folder" : null;
}

/** Who used Navidrome since the song came without the player having read their likes: one of them may have liked it. */
export function uncheckedUsers(
	users: NativeUser[],
	self: string,
	checked: string[],
	since: Date,
): string[] {
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	// An answer without the account that asked isn't the whole list.
	if (!users.some((user) => same(user.userName, self)))
		throw new Error("navidrome didn't list its users");
	const idle = ({ lastAccessAt }: NativeUser) =>
		lastAccessAt === null ||
		(typeof lastAccessAt === "string" && new Date(lastAccessAt) < since);
	return users
		.filter(
			(user) =>
				!checked.some((name) => same(name, user.userName)) && !idle(user),
		)
		.map((user) => user.userName);
}

/** Files in the trial's folder that Lyterion didn't put there (D-012). */
export async function strayFiles(
	recordingId: string,
	files: TrialFile[],
	options: LibraryOptions,
): Promise<string[]> {
	const folder = trialFolder(recordingId);
	if (!folder) throw new Error(`not a trial: ${recordingId}`);
	const root = path.join(options.musicDir, options.librarySubdir, folder);
	const entries = await readdir(root, {
		recursive: true,
		withFileTypes: true,
	}).catch((err: NodeJS.ErrnoException) => {
		if (err.code === "ENOENT") return [];
		throw err;
	});
	const stems = files.map(
		(file) => `${file.path.slice(0, -path.extname(file.path).length)}.`,
	);
	return entries
		.filter((entry) => !entry.isDirectory())
		.map((entry) => path.join(entry.parentPath, entry.name))
		.filter(
			(file) =>
				!/^(\.|cover\.jpg)/.test(path.basename(file)) &&
				!stems.some((stem) => file.startsWith(stem)),
		);
}

/** Moves a trial's folder out of Navidrome's sight, where it can be taken back for 30 days. */
export async function moveTrialAway(
	recordingId: string,
	options: LibraryOptions,
	now = new Date(),
): Promise<boolean> {
	const folder = trialFolder(recordingId);
	if (!folder) throw new Error(`not a trial: ${recordingId}`);
	const root = path.join(options.musicDir, options.librarySubdir);
	const removed = path.join(root, REMOVED_DIR);
	await mkdir(removed, { recursive: true });
	await writeFile(path.join(removed, ".ndignore"), "");
	const source = path.join(root, folder);
	try {
		// Before the move, so a folder in there always has its 30 days ahead.
		await utimes(source, now, now);
		await rename(source, path.join(removed, recordingId));
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		// Throws when the music folder isn't mounted, which must not pass for a removal.
		await stat(path.join(root, FINDS_DIR));
		return false;
	}
	return true;
}

export async function moveTrialBack(
	recordingId: string,
	options: LibraryOptions,
): Promise<void> {
	const folder = trialFolder(recordingId);
	if (!folder) throw new Error(`not a trial: ${recordingId}`);
	const root = path.join(options.musicDir, options.librarySubdir);
	await rename(
		path.join(root, REMOVED_DIR, recordingId),
		path.join(root, folder),
	);
}

/** A song that still has its recording was cut off halfway through its removal: it goes back. */
export async function purgeRemoved(
	options: LibraryOptions,
	recorded: (recordingId: string) => Promise<boolean>,
	now = new Date(),
): Promise<{ purged: number; restored: number }> {
	const removed = path.join(
		options.musicDir,
		options.librarySubdir,
		REMOVED_DIR,
	);
	const before = now.getTime() - REMOVED_KEEP_DAYS * 86_400_000;
	let purged = 0;
	let restored = 0;
	for (const name of await readdir(removed).catch(() => [])) {
		if (!isTrial(name)) continue;
		if (await recorded(name)) {
			await moveTrialBack(name, options);
			restored++;
			continue;
		}
		const dir = path.join(removed, name);
		if ((await stat(dir)).mtimeMs >= before) continue;
		await rm(dir, { recursive: true, force: true });
		purged++;
	}
	return { purged, restored };
}
