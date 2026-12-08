import { env } from "@/lib/env";

// Read per request so the Umami site stays runtime config: the image is built once in CI.
export const dynamic = "force-dynamic";

export function GET() {
	const url = env.LYTERION_UMAMI_URL?.replace(/\/+$/, "");
	const id = env.LYTERION_UMAMI_WEBSITE_ID;
	const body =
		url && id
			? `(function(){var s=document.createElement("script");s.defer=true;s.src=${JSON.stringify(`${url}/script.js`)};s.setAttribute("data-website-id",${JSON.stringify(id)});s.setAttribute("data-do-not-track","true");document.head.appendChild(s);})();\n`
			: "";
	return new Response(body, {
		headers: {
			"content-type": "text/javascript; charset=utf-8",
			"cache-control": "public, max-age=300",
		},
	});
}
