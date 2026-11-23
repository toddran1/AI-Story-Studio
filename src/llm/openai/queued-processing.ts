import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { toFile, type OpenAI } from "openai";
import { z } from "zod";
import { atomicWriteJson } from "../../storage/atomic-write.js";
import { readJsonIfExists } from "../../storage/story-files.js";
import { fingerprint } from "../../utils/hash.js";
import { ConfigurationError, ProviderError } from "../../pipeline/errors.js";

export const queuedOpenAiModes = ["standard", "2h", "8h", "24h"] as const;
export type QueuedOpenAiMode = typeof queuedOpenAiModes[number];

const processing = new AsyncLocalStorage<{ mode: QueuedOpenAiMode; directory: string }>();
export const withQueuedOpenAi = <T>(mode: QueuedOpenAiMode, directory: string, run: () => Promise<T>) =>
  processing.run({ mode, directory }, run);

export async function createOpenAiResponse(client: OpenAI, request: OpenAI.Responses.ResponseCreateParamsNonStreaming & { model: string }) {
  const scope = processing.getStore();
  if (!scope || scope.mode === "standard") return client.responses.create(request);
  const { mode, directory } = scope;
  if (mode !== "24h" && !/^gpt-(?:6\.2-(?:astra|sol)|6\.1-terra|6-luna)(?:-\d{4}-\d{2}-\d{2})?$/.test(request.model)) {
    throw new ConfigurationError(`OpenAI model ${request.model} does not support the ${mode} discounted background window. Choose Standard or configure a supported model.`);
  }

  const path = join(directory, `${fingerprint({ mode, request })}.json`);
  const saved = await readJsonIfExists(path);
  const checkpoint = z.object({ id: z.string(), submittedAt: z.number() });
  const pending = saved === undefined ? undefined : checkpoint.parse(saved);
  const submittedAt = pending?.submittedAt ?? Date.now();
  const deadline = submittedAt + (mode === "24h" ? 25 : mode === "8h" ? 9 : 3) * 3_600_000;
  const wait = async () => {
    if (Date.now() >= deadline) throw failure(request.model, "OpenAI processing exceeded its completion window.");
    await sleep(15_000);
  };

  if (mode === "24h") {
    let batch;
    if (pending) {
      batch = await client.batches.retrieve(pending.id);
    } else {
      const row = { custom_id: "stage", method: "POST", url: "/v1/responses", body: request };
      const file = await client.files.create({ purpose: "batch", file: await toFile(Buffer.from(JSON.stringify(row) + "\n"), "stage.jsonl") });
      batch = await client.batches.create({ endpoint: "/v1/responses", input_file_id: file.id, completion_window: "24h" });
      await atomicWriteJson(path, { id: batch.id, submittedAt });
    }
    while (["validating", "in_progress", "finalizing", "cancelling"].includes(batch.status)) {
      await wait();
      batch = await client.batches.retrieve(batch.id);
    }
    if (!batch.output_file_id) throw failure(request.model, `OpenAI Batch ended with status ${batch.status}.`, batch.id);
    const output = await (await client.files.content(batch.output_file_id)).text();
    const row = JSON.parse(output.trim());
    if (row.custom_id !== "stage" || row.response?.status_code !== 200) {
      throw failure(request.model, "OpenAI Batch did not return a successful stage response.", batch.id);
    }
    const response = row.response.body as OpenAI.Responses.Response;
    response.output_text = response.output.flatMap(item => item.type === "message" ? item.content.flatMap(part => part.type === "output_text" ? [part.text] : []) : []).join("");
    return completed(response, request.model, "batch");
  }

  const parameters = {
    ...request, background: true, store: true, service_tier: "default" as const,
    background_options: { completion_window: mode },
  };
  let response = pending ? await client.responses.retrieve(pending.id) : await client.responses.create(parameters);
  if (!pending) await atomicWriteJson(path, { id: response.id, submittedAt });
  while (response.status === "queued" || response.status === "in_progress") {
    await wait();
    response = await client.responses.retrieve(response.id);
  }
  return completed(response, request.model, `background_${mode}`);
}

function completed(response: OpenAI.Responses.Response, model: string, rate: string) {
  if (response.status !== "completed") {
    throw failure(model, `OpenAI response ended with status ${response.status ?? "unknown"}.`, response.id);
  }
  return { ...response, processingRate: rate };
}

function failure(model: string, message: string, requestId?: string) {
  return new ProviderError(message, { provider: "openai", model, requestId, retryable: false });
}
