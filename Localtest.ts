// ── MUST be first — loads .env.local before any other module runs ──
import * as dotenv from "dotenv";
import * as path from "path";
dotenv.config({ path: path.resolve(process.cwd(), ".env.local") });

// Only import AFTER dotenv has loaded the env vars
import { handler } from "./lambda";

const objectKeysRaw = process.env.OBJECT_KEYS;
const objectKeys = objectKeysRaw
    ? objectKeysRaw.split(",").map((k) => k.trim()).filter(Boolean)
    : undefined;

const testEvent = objectKeys?.length ? { objectKeys } : {};

(async () => {
    console.log("=".repeat(60));
    console.log("BLUESKYE BOOKING-CONFIRMATION — LOCAL TEST");
    console.log("=".repeat(60));
    console.log("Event:", JSON.stringify(testEvent, null, 2));
    console.log("=".repeat(60));

    const response = await handler(testEvent);

    console.log("\n[Response] Status:", response.statusCode);

    const body = JSON.parse(response.body);

    if (response.statusCode !== 200) {
        console.error("[Response] Error:", body.error);
        process.exit(1);
    }

    const { results } = body;
    console.log(`\n[Summary] Total files processed: ${results.length}`);
    console.log("─".repeat(60));

    for (const r of results) {
        if (r.error) {
            console.error(`❌  ${r.fileName}`);
            console.error(`    Error: ${r.error}`);
        } else if (r.parseError) {
            console.warn(`⚠️  ${r.fileName}`);
            console.warn(`    Parse error: ${r.parseError}`);
            console.warn(`    Raw answer:  ${r.rawBedrockAnswer}`);
        } else {
            console.log(`✅  ${r.fileName}`);
            console.log(
                "    EGS Fields:\n" +
                JSON.stringify(r.egsFields, null, 4)
                    .split("\n")
                    .map((l) => "    " + l)
                    .join("\n")
            );
        }
        console.log("─".repeat(60));
    }
})();