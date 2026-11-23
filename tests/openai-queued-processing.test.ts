import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type OpenAI from "openai";
import { createOpenAiResponse, withQueuedOpenAi } from "../src/llm/openai/queued-processing.js";

const request = { model: "gpt-6.2-sol", input: "Chapter prompt", store: false };
const response = { id: "resp_one", status: "completed", output_text: "Result", output: [] };

describe("queued OpenAI processing", () => {
  it("uses the regular Responses call by default", async () => {
    const create = vi.fn().mockResolvedValue(response);
    const client = { responses: { create } } as unknown as OpenAI;
    expect(await createOpenAiResponse(client, request)).toEqual(response);
    expect(create).toHaveBeenCalledWith(request);
  });

  it.each(["2h", "8h"] as const)("saves and retrieves the same %s response on resume", async (mode) => {
    const directory = await mkdtemp(join(tmpdir(), "openai-queued-"));
    const create = vi.fn().mockResolvedValue(response);
    const retrieve = vi.fn().mockResolvedValue(response);
    const client = { responses: { create, retrieve } } as unknown as OpenAI;
    try {
      const execute = () => withQueuedOpenAi(mode, directory, () => createOpenAiResponse(client, request));
      expect(await execute()).toMatchObject({ processingRate: `background_${mode}` });
      await execute();
      expect(create).toHaveBeenCalledExactlyOnceWith({
        ...request, store: true, background: true, service_tier: "default",
        background_options: { completion_window: mode },
      });
      expect(retrieve).toHaveBeenCalledExactlyOnceWith(response.id);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("submits a Responses batch and reads the output text", async () => {
    const directory = await mkdtemp(join(tmpdir(), "openai-batch-"));
    const output = { ...response, output_text: undefined, output: [{ type: "message", content: [{ type: "output_text", text: "Result" }] }] };
    const create = vi.fn().mockResolvedValue({ id: "batch_one", status: "completed", output_file_id: "output" });
    const client = {
      batches: { create },
      files: {
        create: vi.fn().mockResolvedValue({ id: "input" }),
        content: vi.fn().mockResolvedValue(new Response(JSON.stringify({
          custom_id: "stage", response: { status_code: 200, body: output },
        }))),
      },
    } as unknown as OpenAI;
    try {
      const result = await withQueuedOpenAi("24h", directory, () => createOpenAiResponse(client, request));
      expect(create).toHaveBeenCalledExactlyOnceWith({ endpoint: "/v1/responses", input_file_id: "input", completion_window: "24h" });
      expect(result).toMatchObject({ output_text: "Result", processingRate: "batch" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
