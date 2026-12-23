export const config = {
  api: {
    bodyParser: { sizeLimit: "2mb" },
  },
};

// ---------------------------------------------------------------------------
// Demo limits. Change these numbers to loosen or tighten the free demo.
// ---------------------------------------------------------------------------
// How many diagnoses one visitor (one IP address) gets per window.
const PER_IP_LIMIT = 3;
// How many diagnoses one server instance allows in total per window,
// across all visitors. A safety cap if many different IPs hit the demo.
const GLOBAL_LIMIT = 100;
// Length of the window, in milliseconds (24 hours).
const WINDOW_MS = 24 * 60 * 60 * 1000;
// Largest photo accepted, as the length of the base64 data URL.
// The site shrinks photos to 1024px JPEG first, which is usually 150-500K.
const MAX_IMAGE_CHARS = 1_500_000;
// Sites allowed to call this endpoint from a browser, besides the site itself.
const ALLOWED_HOSTS = ["cafixi.com", "www.cafixi.com"];

// In-memory counters. They live as long as the server instance does, so a
// restart or a new instance starts from zero. This is a speed bump, not a
// hard wall: the hard cap on spend is the monthly limit in the OpenAI account.
const ipHits = new Map(); // ip -> array of timestamps
let globalHits = []; // timestamps

function prune(list, now) {
  return list.filter((t) => now - t < WINDOW_MS);
}

function clientIp(req) {
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real) return real.trim();
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd) return fwd.split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

function hostOf(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return new URL(value).host.toLowerCase();
  } catch {
    return null;
  }
}

// The request must come from the Cafixi site itself (or the same deployment,
// so Vercel previews work). Browsers always send Origin on a POST from a page.
function allowedOrigin(req) {
  const origin = req.headers.origin;
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase();
  const fromHost = hostOf(origin) || hostOf(req.headers.referer);
  if (!fromHost) return null;
  if (fromHost === host || ALLOWED_HOSTS.includes(fromHost)) {
    return origin || `https://${fromHost}`;
  }
  return null;
}

// Returns null when allowed, or the number of seconds to wait.
function takeSlot(ip, now) {
  globalHits = prune(globalHits, now);
  const mine = prune(ipHits.get(ip) || [], now);

  if (mine.length >= PER_IP_LIMIT) {
    ipHits.set(ip, mine);
    return { scope: "ip", retryAfter: Math.ceil((mine[0] + WINDOW_MS - now) / 1000) };
  }
  if (globalHits.length >= GLOBAL_LIMIT) {
    return { scope: "global", retryAfter: Math.ceil((globalHits[0] + WINDOW_MS - now) / 1000) };
  }

  mine.push(now);
  ipHits.set(ip, mine);
  globalHits.push(now);

  // Keep memory small: drop visitors whose window has passed.
  if (ipHits.size > 5000) {
    for (const [key, list] of ipHits) {
      const kept = prune(list, now);
      if (kept.length) ipHits.set(key, kept);
      else ipHits.delete(key);
    }
  }
  return null;
}

// Give a slot back when the AI call fails, so a real visitor isn't charged a try.
function releaseSlot(ip, at) {
  const mine = ipHits.get(ip);
  if (mine) {
    const i = mine.lastIndexOf(at);
    if (i !== -1) mine.splice(i, 1);
  }
  const g = globalHits.lastIndexOf(at);
  if (g !== -1) globalHits.splice(g, 1);
}

// Exported for tests.
export function _resetLimits() {
  ipHits.clear();
  globalHits = [];
}

const SYSTEM_PROMPT = `You are Cafixi, an expert automotive AI diagnostic assistant. Analyze the provided car photo together with the user-reported symptoms and return a structured triage.

Respond ONLY with valid JSON (no markdown, no code fences) using EXACTLY this shape:
{
  "issue": "<short issue name, e.g. 'Worn Brake Pads'>",
  "severity": "<one of: Safe, Inspection Required, Urgent>",
  "safeToDrive": <true|false>,
  "safeToDIY": <true|false>,
  "causes": ["<cause 1>", "<cause 2>", "<cause 3>"],
  "estimatedCost": {
    "parts": "<USD range, e.g. '$30-50'>",
    "labor": "<USD range, e.g. '$100-150'>",
    "diySavings": "<USD savings if user does it themselves, e.g. '~$100'>"
  }
}

Rules:
- Keep every string short (under 90 chars).
- 3 causes maximum, ordered from most to least likely.
- If the photo is unclear, not a car, or no clear issue is visible, set issue to "Unable to Diagnose" and put the reason in causes.
- This is educational triage — recommend a certified mechanic for safety-critical work.`;

export default async function handler(req, res) {
  const origin = allowedOrigin(req);
  res.setHeader("Vary", "Origin");
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  }

  if (req.method === "OPTIONS") return res.status(origin ? 204 : 403).end();
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }
  if (!origin) {
    return res.status(403).json({ error: "Please use the demo on cafixi.com." });
  }

  let slotAt = null;
  let ip = null;

  try {
    const { image, symptoms = [], description = "" } = req.body || {};

    if (!image || typeof image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) {
      return res.status(400).json({ error: "A car photo is required." });
    }
    if (image.length > MAX_IMAGE_CHARS) {
      return res.status(413).json({ error: "That photo is too large. Try a smaller one." });
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error("OPENAI_API_KEY is not set");
      return res.status(500).json({ error: "Server is not configured. Please contact support." });
    }

    ip = clientIp(req);
    const now = Date.now();
    const limited = takeSlot(ip, now);
    if (limited) {
      res.setHeader("Retry-After", String(limited.retryAfter));
      return res.status(429).json({
        code: limited.scope === "ip" ? "DEMO_LIMIT" : "DEMO_BUSY",
        error: limited.scope === "ip"
          ? "You've used your free diagnoses for today. Download the Cafixi app for more."
          : "The free demo is busy right now. Please try again later or use the Cafixi app.",
      });
    }
    slotAt = now;

    const symptomList = Array.isArray(symptoms)
      ? symptoms.filter((x) => typeof x === "string").slice(0, 8).map((x) => x.slice(0, 60))
      : [];
    const symptomText = symptomList.length
      ? `Reported symptoms: ${symptomList.join(", ")}.`
      : "No specific symptoms reported.";
    const desc = typeof description === "string" && description.trim()
      ? ` User notes: ${description.trim().slice(0, 400)}.`
      : "";
    const userText = `${symptomText}${desc} Please diagnose what's most likely wrong.`;

    const aiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "gpt-4o",
        max_tokens: 700,
        temperature: 0.3,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              { type: "text", text: userText },
              { type: "image_url", image_url: { url: image, detail: "low" } },
            ],
          },
        ],
      }),
    });

    if (!aiResponse.ok) {
      const errText = await aiResponse.text();
      console.error("OpenAI API error:", aiResponse.status, errText);
      releaseSlot(ip, slotAt);
      return res.status(502).json({ error: "The AI service is temporarily unavailable. Please try again." });
    }

    const payload = await aiResponse.json();
    const content = payload?.choices?.[0]?.message?.content;
    if (!content) {
      return res.status(502).json({ error: "Empty AI response. Please try again." });
    }

    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (e) {
      console.error("Failed to parse AI JSON:", content);
      return res.status(502).json({ error: "AI returned an unexpected format. Please try again." });
    }

    return res.status(200).json(parsed);
  } catch (err) {
    console.error("Handler error:", err);
    if (slotAt !== null) releaseSlot(ip, slotAt);
    return res.status(500).json({ error: "Something went wrong. Please try again." });
  }
}
