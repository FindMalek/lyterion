import { apiEnv } from "@lyterion/env/presets/api";
import { configure as configureTrigger } from "@trigger.dev/sdk";
import type { Instrumentation } from "next";

export async function register() {
	// The SDK reads unprefixed TRIGGER_* vars, but every secret here is LYTERION_ prefixed.
	if (apiEnv.LYTERION_TRIGGER_SECRET_KEY) {
		configureTrigger({
			accessToken: apiEnv.LYTERION_TRIGGER_SECRET_KEY,
			baseURL: apiEnv.LYTERION_TRIGGER_API_URL,
		});
	}
	if (process.env.NEXT_RUNTIME !== "nodejs") return;
	await startTracing();
	// Printed on every boot until someone owns the instance, so only whoever can read the logs can claim it (#83).
	try {
		const { ensureSetupCode } = await import("@lyterion/common/onboarding");
		const code = await ensureSetupCode();
		if (code)
			console.log(
				`[onboarding] no owner yet. setup code: ${code} (open ${apiEnv.NEXT_PUBLIC_LYTERION_DASHBOARD_URL ?? "the dashboard"}/onboarding)`,
			);
	} catch (err) {
		console.error("[onboarding] could not create the setup code", err);
	}
}

// Traces go to the same OpenObserve as the failure logs, under the same switch and credentials.
async function startTracing() {
	const {
		LYTERION_O2_URL: url,
		LYTERION_O2_USER: user,
		LYTERION_O2_PASSWORD: password,
	} = apiEnv;
	if (apiEnv.LYTERION_DIAGNOSTICS !== "on" || !url || !user || !password)
		return;
	const { registerOTel, OTLPHttpProtoTraceExporter } = await import(
		"@vercel/otel"
	);
	registerOTel({
		serviceName: "lyterion-api",
		traceExporter: new OTLPHttpProtoTraceExporter({
			url: `${url.replace(/\/+$/, "")}/api/${encodeURIComponent(apiEnv.LYTERION_O2_ORG)}/v1/traces`,
			headers: {
				authorization: `Basic ${btoa(`${user}:${password}`)}`,
				"stream-name": apiEnv.LYTERION_O2_STREAM,
			},
		}),
	});
}

export const onRequestError: Instrumentation.onRequestError = async (
	error,
	request,
	context,
) => {
	if (process.env.NEXT_RUNTIME !== "nodejs") return;
	const { reportFailure } = await import("@lyterion/common/telemetry/report");
	await reportFailure(`${request.method} ${context.routePath}`, error, {
		routeType: context.routeType,
	});
};
