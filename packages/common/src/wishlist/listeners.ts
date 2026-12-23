import { getCredentials } from "../credentials/store";
import { createNativeClient } from "../navidrome/native";
import { uncheckedUsers } from "./trial";

/** Null when Navidrome isn't set up. */
export async function uncheckedListeners(
	checked: string[],
	since: number,
): Promise<string[] | null> {
	const creds = await getCredentials("navidrome");
	if (!creds) return null;
	const users = await createNativeClient(creds).users();
	return uncheckedUsers(users, creds.user, checked, new Date(since));
}
