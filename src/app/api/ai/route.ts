import { createHash, timingSafeEqual } from "node:crypto";
import { ratelimit } from "@/lib/ratelimit";

// Ask DeepSeek V4.1 Flash 1214 (via DeepRelay). Plain text in, plain text out:
//   requests.post("https://qrdown.vercel.app/api/ai", "your prompt", headers={"key": "secret code"}).text

const DEEPRELAY_URL = "https://api.deeprelay.ai/v1/chat/completions";
const MODEL = "deeprelay/deepseek-v4.1-flash-1214";
const MAX_PROMPT_CHARS = 100_000;

// The model may think before it answers
export const maxDuration = 300;

const sha256 = (value: string) => createHash("sha256").update(value).digest();

const text = (body: string, status = 200) =>
  new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });

export async function POST(req: Request) {
  const apiKey = process.env.DEEPRELAY_API_KEY;
  if (!apiKey) return text("Error: DEEPRELAY_API_KEY is not set on the server", 500);

  // Every request must send the secret code. Without one configured, refuse everything.
  const secret = process.env.AI_PASSWORD;
  if (!secret) return text("Error: AI_PASSWORD is not set on the server", 500);

  try {
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "127.0.0.1";
    const { success } = await ratelimit.limit(`ai:${ip}`);
    if (!success) return text("Error: too many requests, try again in a minute", 429);

    // Checked after the rate limit so the code can't be guessed quickly
    if (!timingSafeEqual(sha256(req.headers.get("key") ?? ""), sha256(secret))) {
      return text("Error: wrong or missing secret code", 401);
    }

    const prompt = (await req.text()).trim();
    if (!prompt) return text("Error: send your prompt as the request body", 400);
    if (prompt.length > MAX_PROMPT_CHARS) {
      return text(`Error: prompt is over ${MAX_PROMPT_CHARS} characters`, 413);
    }

    const res = await fetch(DEEPRELAY_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(280_000),
    });
    const data = await res.json().catch(() => null);

    if (!res.ok) {
      console.error("DeepRelay error:", res.status, data?.error);
      return text(`Error: DeepRelay ${res.status}: ${data?.error?.message ?? "request failed"}`, 502);
    }

    const answer = data?.choices?.[0]?.message?.content;
    return answer ? text(answer) : text("Error: the model returned no answer", 502);
  } catch (error) {
    console.error("AI endpoint error:", error);
    return text("Error: could not get an answer", 502);
  }
}
