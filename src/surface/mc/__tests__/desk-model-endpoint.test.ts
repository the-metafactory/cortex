import { describe, expect, it } from "bun:test";
import { McSchema } from "../../../common/types/config";
import { modelJson, readApiKey } from "../desk/classify";
import { NOT_LOCAL_CONTENT } from "../desk/source-boundary";

const endpoint = { baseUrl: "https://model.example/v1/", model: "fixture", timeoutSeconds: 5, apiKeyEnv: "keychain:example-provider" };
const messages = [{ role: "user", content: "Classify a sample mail." }] satisfies Parameters<ReturnType<typeof modelJson>>[0];

describe("Desk endpoint model slots", () => {
  it("modelJson resolves the Keychain reference and omits temperature", async () => {
    const lookups: string[][] = [];
    const calls: { url: string; body: unknown; authorization: string | null }[] = [];
    const fetchImpl: typeof fetch = Object.assign(async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      calls.push({ url: request.url, body: await request.json(), authorization: request.headers.get("authorization") });
      return Response.json({ choices: [{ message: { content: '{"category":"bulk","reason":"A newsletter."}' } }] });
    }, { preconnect: fetch.preconnect });
    const readKey = (config: Parameters<typeof readApiKey>[0]) => readApiKey(config, {
      platform: "darwin", username: "tester",
      security: async (args) => { lookups.push(args); await Promise.resolve(); return { status: 0, stdout: "fixture-key\n" }; },
    });
    const run = modelJson(endpoint, fetchImpl, readKey, "model", 321);
    expect(await run(messages, 1000, NOT_LOCAL_CONTENT)).toEqual({ category: "bulk", reason: "A newsletter." });
    expect(calls).toEqual([{
      url: "https://model.example/v1/chat/completions",
      authorization: "Bearer fixture-key",
      body: { model: "fixture", messages, max_tokens: 321 },
    }]);
    expect(lookups).toEqual([["find-generic-password", "-s", "ai.meta-factory.cortex.cortex.example-provider", "-a", "tester", "-w"]]);
    expect(endpoint.apiKeyEnv).toBe("keychain:example-provider");
  });

  for (const result of [{ status: 44, stdout: "" }, { status: 1, stdout: "private-output" }, { status: 0, stdout: " \n" }]) {
    it(`refuses an unresolved Keychain item before fetch (status ${result.status})`, async () => {
      let called = false;
      const fetchImpl: typeof fetch = Object.assign(async () => { called = true; return new Response(); }, { preconnect: fetch.preconnect });
      const readKey = (config: Parameters<typeof readApiKey>[0]) => readApiKey(config, { platform: "darwin", username: "tester", security: () => result });
      expect(await readKey(endpoint)).toBeNull();
      await expect(modelJson(endpoint, fetchImpl, readKey)(messages, 1000, NOT_LOCAL_CONTENT)).rejects.toThrow("keychain:example-provider");
      expect(called).toBe(false);
    });
  }

  it("waits for Keychain resolution before calling the model and rereads changed keys", async () => {
    let finishLookup: (result: { status: number; stdout: string }) => void = () => { throw new Error("lookup has not started"); };
    let called = false;
    const fetchImpl: typeof fetch = Object.assign(async () => {
      called = true;
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }] });
    }, { preconnect: fetch.preconnect });
    const readKey = (config: Parameters<typeof readApiKey>[0]) => readApiKey(config, {
      platform: "darwin", username: "tester",
      security: () => new Promise(resolve => { finishLookup = resolve; }),
    });
    const run = modelJson(endpoint, fetchImpl, readKey);
    const pending = run(messages, 1000, NOT_LOCAL_CONTENT);
    await Promise.resolve();
    expect(called).toBe(false);
    finishLookup({ status: 0, stdout: "fixture-key\n" });
    expect(await pending).toEqual({ ok: true });
    called = false;
    const missing = run(messages, 1000, NOT_LOCAL_CONTENT);
    await Promise.resolve();
    finishLookup({ status: 44, stdout: "" });
    await expect(missing).rejects.toThrow(endpoint.apiKeyEnv);
    expect(called).toBe(false);
  });

  it("accepts Keychain references in each model slot and its local form on macOS", () => {
    const withLocal = { ...endpoint, local: { ...endpoint, sourcePolicy: "local" } };
    const parsed = McSchema.safeParse({ desk: {
      mail: { classifier: withLocal, digest: { model: withLocal }, waiting: { model: withLocal } },
      studio: { dir: "/tmp/desk-studio", filer: withLocal },
    } });
    expect(parsed.success).toBe(process.platform === "darwin");
    if (parsed.success) {
      const slots = [parsed.data.desk.mail.classifier, parsed.data.desk.mail.digest?.model, parsed.data.desk.mail.waiting?.model, parsed.data.desk.studio?.filer];
      for (const slot of slots) {
        expect(slot?.apiKeyEnv).toBe(endpoint.apiKeyEnv);
        expect(slot?.local?.apiKeyEnv).toBe(endpoint.apiKeyEnv);
      }
    }
  });

  it("rejects malformed references and retains mutually exclusive key sources", () => {
    for (const apiKeyEnv of ["keychain:", "keychain:with space", "keychain:../other", "env:KEY"]) {
      expect(McSchema.safeParse({ desk: { mail: { classifier: { ...endpoint, apiKeyEnv } } } }).success).toBe(false);
    }
    expect(McSchema.safeParse({ desk: { mail: { classifier: { ...endpoint, apiKeyEnv: "MODEL_KEY", apiKeyFile: "/tmp/key" } } } }).success).toBe(false);
    expect(McSchema.safeParse({ desk: { mail: { classifier: { ...endpoint, apiKeyEnv: "MODEL_KEY" } } } }).success).toBe(true);
  });
});
