import path from "node:path";

// D-012: only files Lyterion wrote, and only inside its own subtree.
export function insideLibrary(
	file: string,
	musicDir: string,
	librarySubdir: string,
): boolean {
	const root = path.resolve(musicDir, librarySubdir) + path.sep;
	return path.resolve(file).startsWith(root);
}
