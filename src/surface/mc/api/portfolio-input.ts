import { parseDocument } from "yaml";
import { fail, notAllowed } from "./conversations";
import { z } from "zod";

async function parsePortfolioEdit<T>(req: Request, schema: z.ZodType<T>) {
  const reader = req.body?.getReader();
  if (!reader) return;
  const limit = 256 * 1024;
  const bytes = new Uint8Array(limit);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > limit - offset) { await reader.cancel(); return; }
      bytes.set(value, offset);
      offset += value.length;
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
    const data: unknown = JSON.parse(raw);
    const parsed = schema.safeParse(data);
    if (!parsed.success) return;
    const doc = parseDocument(raw, { logLevel: "error", prettyErrors: false });
    if (!doc.errors.length && !doc.warnings.length) return parsed.data;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  } finally {
    reader.releaseLock();
  }
}

export async function parseDeskEdit<T>(req: Request, schema: z.ZodType<T>, error: string) {
  if (req.method !== "POST") return notAllowed("POST");
  if (new URL(req.url).search) return fail(400, "Unexpected parameters.");
  if (req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return fail(415, "Expected JSON.");
  const id = z.uuid().safeParse(req.headers.get("X-Request-Id"));
  const edit = await parsePortfolioEdit(req, schema);
  if (!id.success || !edit) return fail(400, error);
  return { edit, requestId: id.data.toLowerCase() };
}
