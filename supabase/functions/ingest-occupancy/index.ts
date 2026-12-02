const maxBodyBytes = 512 * 1024;

function errorResponse(status: number, message: string): Response {
  return Response.json({ message }, { status });
}

async function readEnvelope(request: Request): Promise<unknown> {
  if (!request.body) throw new SyntaxError("Expected JSON");
  const reader = request.body.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel();
        throw new RangeError("Request too large");
      }
      parts.push(new Uint8Array(value));
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(await new Blob(parts).text());
}

export async function ingestOccupancy(request: Request): Promise<Response> {
  if (request.method !== "POST") return errorResponse(405, "POST required");
  const token = request.headers.get("X-Device-Token");
  if (!token || token.length < 32 || token.length > 256) {
    return errorResponse(401, "Device credential required");
  }
  const type = (request.headers.get("Content-Type") ?? "").split(";")[0].trim()
    .toLowerCase();
  if (type !== "application/json") {
    return errorResponse(415, "Expected application/json");
  }
  let envelope;
  try {
    envelope = await readEnvelope(request);
  } catch (err) {
    return err instanceof RangeError
      ? errorResponse(413, "Request too large")
      : errorResponse(400, "Invalid JSON");
  }

  const base = Deno.env.get("SUPABASE_URL");
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}");
    const key = keys.default ?? Deno.env.get("SUPABASE_ANON_KEY");
    if (!base || !key) {
      return errorResponse(503, "Ingestion configuration unavailable");
    }
    const result = await fetch(`${base}/rest/v1/rpc/ingest_cafe_v3`, {
      method: "POST",
      headers: { apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify({ envelope, device_token: token }),
      signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) {
      // Never forward SQL diagnostics or an upstream response that could echo input.
      const messages: Record<number, string> = {
        400: "Invalid occupancy batch",
        401: "Invalid device credential",
        403: "Device cannot publish to this site or device ID",
        409: "Conflicting run, session, or sequence",
      };
      return errorResponse(
        messages[result.status] ? result.status : 503,
        messages[result.status] ?? "Ingestion temporarily unavailable",
      );
    }
    return Response.json(await result.json());
  } catch {
    return errorResponse(503, "Ingestion temporarily unavailable");
  }
}

Deno.serve(ingestOccupancy);
