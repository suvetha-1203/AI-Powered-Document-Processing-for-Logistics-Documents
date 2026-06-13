import {
    TextractClient,
    StartDocumentTextDetectionCommand,
    GetDocumentTextDetectionCommand
} from "@aws-sdk/client-textract";

import {
    S3Client,
    ListObjectsV2Command
} from "@aws-sdk/client-s3";

import {
    DynamoDBClient,
    GetItemCommand
} from "@aws-sdk/client-dynamodb";

import {
    BedrockRuntimeClient,
    InvokeModelCommand
} from "@aws-sdk/client-bedrock-runtime";

const BLUESKYE_FOLDER_PREFIX = "blueskye/";
const DOCUMENT_ID            = "booking-confirmation";
const PROMPT_ID              = "blueskye";

const BATCH_SIZE                = 10;
const DELAY_BETWEEN_BATCHES_MS  = 5_000;
const DELAY_BEFORE_EACH_FILE_MS = 2_000;


const region = process.env.REGION || process.env.AWS_REGION || "ap-southeast-1";

const textractClient = new TextractClient({ region });
const s3Client       = new S3Client({ region });
const dynamoClient   = new DynamoDBClient({ region });
const bedrockClient  = new BedrockRuntimeClient({ region });

// ─────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────

export interface ProcessBlueskyeDocumentsInput {
    prefix?: string;
    objectKeys?: string[];
}

export interface EgsFields {
    vessel: string | null;
    voyage: string | null;
    port_of_load: string | null;
    eta_port_of_load: string | null;
    etd_port_of_load: string | null;
    port_of_discharge: string | null;
    eta_destination: string | null;
    carrier_name: string | null;
    booking_ref_no: string | null;
    empty_pickup: {
        company_name: string | null;
        address_line1: string | null;
        address_line2: string | null;
        city_postcode: string | null;
    };
    containers: {
        total_quantity: number | null;
        container_type: string | null;
    };
    references: {
        job_ref_no: string | null;
        shipper_ref_no: string | null;
        job_ref_no_list: string[];
    };
}

export interface BlueskyeDocumentResult {
    fileName: string;
    s3Key: string;
    extractedText?: string;
    egsFields?: EgsFields;
    rawBedrockAnswer?: string;
    parseError?: string;
    error?: string;
}

// ─────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

const getS3Bucket = (): string => {
    const bucket = process.env.BOOKING_CONFIRMATION_EXTRACTION_DEV_S3_BUCKET;
    if (!bucket) throw new Error("Missing env var: BOOKING_CONFIRMATION_EXTRACTION_DEV_S3_BUCKET");
    return bucket;
};

const getDynamoTable = (): string => {
    const table = process.env.BOOKING_CONFIRMATION_EXTRACTION_DEV_DYNAMODB_TABLE;
    if (!table) throw new Error("Missing env var: BOOKING_CONFIRMATION_EXTRACTION_DEV_DYNAMODB_TABLE");
    return table;
};

// ─────────────────────────────────────────────
// S3
// ─────────────────────────────────────────────

const listFilesFromFolder = async (prefix: string): Promise<string[]> => {
    const keys: string[] = [];
    let continuationToken: string | undefined;

    do {
        const response = await s3Client.send(
            new ListObjectsV2Command({
                Bucket: getS3Bucket(),
                Prefix: prefix,
                ContinuationToken: continuationToken
            })
        );

        for (const item of response.Contents ?? []) {
            if (item.Key && !item.Key.endsWith("/")) {
                keys.push(item.Key);
            }
        }

        continuationToken = response.NextContinuationToken;
    } while (continuationToken);

    return keys;
};

// ─────────────────────────────────────────────
// DYNAMODB
// ─────────────────────────────────────────────

const getPromptFromDynamo = async (): Promise<string> => {
    const response = await dynamoClient.send(
        new GetItemCommand({
            TableName: getDynamoTable(),
            Key: {
                document_id: { S: DOCUMENT_ID },
                prompt_id:   { S: PROMPT_ID }
            }
        })
    );

    const prompt = response.Item?.prompt?.S;

    if (!prompt) {
        throw new Error(
            `Blueskye prompt not found in DynamoDB "${getDynamoTable()}" ` +
            `(document_id="${DOCUMENT_ID}", prompt_id="${PROMPT_ID}")`
        );
    }

    return prompt;
};

// ─────────────────────────────────────────────
// TEXTRACT
// ─────────────────────────────────────────────

const waitForTextractJob = async (jobId: string, s3Key: string): Promise<void> => {
    let jobStatus = "IN_PROGRESS";

    while (jobStatus === "IN_PROGRESS") {
        await sleep(3_000);

        const response = await textractClient.send(
            new GetDocumentTextDetectionCommand({ JobId: jobId })
        );

        jobStatus = response.JobStatus ?? "FAILED";
        console.log(`[Textract] ${s3Key} → ${jobStatus}`);

        if (jobStatus === "FAILED") {
            throw new Error(`Textract job FAILED for ${s3Key}`);
        }
        if (jobStatus === "PARTIAL_SUCCESS") {
            throw new Error(`Textract PARTIAL_SUCCESS for ${s3Key}`);
        }
    }
};

const getAllTextractBlocks = async (jobId: string): Promise<any[]> => {
    const blocks: any[] = [];
    let nextToken: string | undefined;

    do {
        const response = await textractClient.send(
            new GetDocumentTextDetectionCommand({ JobId: jobId, NextToken: nextToken })
        );
        blocks.push(...(response.Blocks ?? []));
        nextToken = response.NextToken;
    } while (nextToken);

    return blocks;
};

const extractTextWithTextract = async (s3Key: string): Promise<string> => {
    const bucket = getS3Bucket();
    console.log(`[Textract] Starting job for s3://${bucket}/${s3Key}`);

    const startResponse = await textractClient.send(
        new StartDocumentTextDetectionCommand({
            DocumentLocation: {
                S3Object: { Bucket: bucket, Name: s3Key }
            }
        })
    );

    const jobId = startResponse.JobId;
    if (!jobId) throw new Error(`Failed to start Textract job for ${s3Key}`);

    await waitForTextractJob(jobId, s3Key);

    const blocks = await getAllTextractBlocks(jobId);

    const extractedText = blocks
        .filter((b) => b.BlockType === "LINE" && typeof b.Text === "string")
        .map((b) => b.Text as string)
        .join("\n");

    if (!extractedText.trim()) {
        throw new Error(`No text extracted from ${s3Key}`);
    }

    return extractedText;
};

// ─────────────────────────────────────────────
// BEDROCK
// ─────────────────────────────────────────────

const invokeBedrockModel = async (fullPrompt: string): Promise<string> => {
    const modelId =
        process.env.BEDROCK_MODEL_ID ?? "anthropic.claude-3-5-sonnet-20241022-v2:0";

    const payload = {
        anthropic_version: "bedrock-2023-05-31",
        max_tokens: 1_500,
        messages: [{ role: "user", content: fullPrompt }]
    };

    const response = await bedrockClient.send(
        new InvokeModelCommand({
            modelId,
            contentType: "application/json",
            accept:      "application/json",
            body:        JSON.stringify(payload)
        })
    );

    const body   = JSON.parse(Buffer.from(response.body).toString("utf-8"));
    const answer = body?.content?.[0]?.text ?? "";
    return answer;
};

// ─────────────────────────────────────────────
// PER-FILE PROCESSING
// ─────────────────────────────────────────────

const processSingleFile = async (
    s3Key: string,
    prompt: string
): Promise<BlueskyeDocumentResult> => {
    await sleep(DELAY_BEFORE_EACH_FILE_MS);

    const fileName = s3Key.split("/").pop() ?? s3Key;

    try {
        const extractedText = await extractTextWithTextract(s3Key);

        const finalPrompt = prompt.replace(
            "{{DOCUMENT_TEXT}}",
            [`Document Name: ${fileName}`, "", extractedText].join("\n")
        );

        console.log(`[Bedrock] Sending to model for ${s3Key}`);

        const rawAnswer = await invokeBedrockModel(finalPrompt);

        const result: BlueskyeDocumentResult = { fileName, s3Key, extractedText };

        try {
            const cleanJson = rawAnswer
                .replace(/```json\s*/gi, "")
                .replace(/```\s*/g, "")
                .trim();

            const parsed     = JSON.parse(cleanJson);
            result.egsFields = parsed?.egs_fields ?? parsed;
        } catch (parseErr: any) {
            result.rawBedrockAnswer = rawAnswer;
            result.parseError       = parseErr.message;
        }

        return result;

    } catch (err: any) {
        console.error(`[Error] Failed processing ${s3Key}:`, err);
        return { fileName, s3Key, error: err.message ?? "Unknown error" };
    }
};

// ─────────────────────────────────────────────
// BATCH ORCHESTRATOR  (exported)
// ─────────────────────────────────────────────

export const processBlueskyeDocuments = async (
    input: ProcessBlueskyeDocumentsInput
): Promise<BlueskyeDocumentResult[]> => {

    const objectKeys =
        Array.isArray(input.objectKeys) && input.objectKeys.length > 0
            ? input.objectKeys
            : await listFilesFromFolder(input.prefix ?? BLUESKYE_FOLDER_PREFIX);

    if (!objectKeys.length) {
        throw new Error(
            `No files found under prefix "${input.prefix ?? BLUESKYE_FOLDER_PREFIX}"`
        );
    }

    const prompt = await getPromptFromDynamo();

    const results: BlueskyeDocumentResult[] = [];
    const totalBatches = Math.ceil(objectKeys.length / BATCH_SIZE);

    console.log(`[Blueskye] Processing ${objectKeys.length} file(s) in ${totalBatches} batch(es)`);

    for (let i = 0; i < objectKeys.length; i += BATCH_SIZE) {
        const batch    = objectKeys.slice(i, i + BATCH_SIZE);
        const batchNum = Math.floor(i / BATCH_SIZE) + 1;

        console.log(`[Blueskye] Batch ${batchNum}/${totalBatches} — ${batch.length} file(s)`);

        const batchResults = await Promise.all(
            batch.map((key) => processSingleFile(key, prompt))
        );

        results.push(...batchResults);

        if (i + BATCH_SIZE < objectKeys.length) {
            console.log(`[Blueskye] Waiting ${DELAY_BETWEEN_BATCHES_MS}ms before next batch…`);
            await sleep(DELAY_BETWEEN_BATCHES_MS);
        }
    }

    return results;
};