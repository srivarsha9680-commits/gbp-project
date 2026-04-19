import { Configuration, OpenAIApi } from "openai";

const configuration = new Configuration({
    apiKey: process.env.OPENAI_API_KEY,
});
const openai = new OpenAIApi(configuration);

// ─────────────────────────────────────────────
// RATE LIMITING
// ─────────────────────────────────────────────

// In-process sliding-window rate limiter (no external deps)
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.RATE_LIMIT_WINDOW_MS || "60000");
const RATE_LIMIT_MAX = parseInt(process.env.RATE_LIMIT_MAX || "10");

const ipMap = new Map(); // IP -> { timestamps: number[], lastPurge: number }

const purgeOldEntries = () => {
    const now = Date.now();
    for (const [ip, data] of ipMap.entries()) {
        if (now - data.lastPurge > RATE_LIMIT_WINDOW_MS) {
            data.timestamps = data.timestamps.filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
            data.lastPurge = now;
            if (data.timestamps.length === 0) {
                ipMap.delete(ip);
            }
        }
    }
};

const checkRateLimit = (ip) => {
    purgeOldEntries();
    const now = Date.now();
    if (!ipMap.has(ip)) {
        ipMap.set(ip, { timestamps: [now], lastPurge: now });
        return { allowed: true, remaining: RATE_LIMIT_MAX - 1 };
    }
    const data = ipMap.get(ip);
    data.timestamps = data.timestamps.filter(ts => now - ts < RATE_LIMIT_WINDOW_MS);
    if (data.timestamps.length >= RATE_LIMIT_MAX) {
        return { allowed: false, remaining: 0 };
    }
    data.timestamps.push(now);
    return { allowed: true, remaining: RATE_LIMIT_MAX - data.timestamps.length };
};

// ─────────────────────────────────────────────
// HANDLER
// ─────────────────────────────────────────────

export default async function handler(req, res) {
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Method not allowed" });
    }

    const ip = req.headers["x-forwarded-for"] || req.connection.remoteAddress || "unknown";
    const rateLimit = checkRateLimit(ip);

    res.setHeader("X-RateLimit-Limit", RATE_LIMIT_MAX.toString());
    res.setHeader("X-RateLimit-Remaining", rateLimit.remaining.toString());
    res.setHeader("X-RateLimit-Reset", (Date.now() + RATE_LIMIT_WINDOW_MS).toString());

    if (!rateLimit.allowed) {
        return res.status(429).json({ error: "Rate limit exceeded" });
    }

    try {
        const { messages } = req.body;
        if (!messages || !Array.isArray(messages)) {
            return res.status(400).json({ error: "Invalid request body" });
        }

        const completion = await openai.createChatCompletion({
            model: "gpt-3.5-turbo",
            messages,
            max_tokens: 1000,
            temperature: 0.7,
        });

        const reply = completion.data.choices[0].message.content;
        res.status(200).json({ reply });
    } catch (error) {
        console.error("OpenAI API error:", error);
        res.status(500).json({ error: "Internal server error" });
    }
}