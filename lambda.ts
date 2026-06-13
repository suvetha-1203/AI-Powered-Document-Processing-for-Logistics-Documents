import { processBlueskyeDocuments, ProcessBlueskyeDocumentsInput } from "./blueskyeHelper";

interface LambdaEvent extends ProcessBlueskyeDocumentsInput {}

interface LambdaResponse {
    statusCode: number;
    body: string;
}

export const handler = async (event: LambdaEvent): Promise<LambdaResponse> => {
    console.log("[Lambda] Blueskye booking-confirmation extraction started");
    console.log("[Lambda] Event:", JSON.stringify(event));

    try {
        const results = await processBlueskyeDocuments({
            prefix:     event.prefix,
            objectKeys: event.objectKeys
        });

        const succeeded = results.filter((r) => r.egsFields).length;
        const failed    = results.filter((r) => r.error).length;
        const parseErr  = results.filter((r) => r.parseError && !r.error).length;

        console.log(
            `[Lambda] Done — total: ${results.length}, ` +
            `success: ${succeeded}, failed: ${failed}, parseErrors: ${parseErr}`
        );

        return {
            statusCode: 200,
            body: JSON.stringify({ results })
        };
    } catch (err: any) {
        console.error("[Lambda] Fatal error:", err);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: err.message ?? "Internal error" })
        };
    }
};