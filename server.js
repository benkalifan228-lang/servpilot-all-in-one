const express = require("express");
const path = require("path");
const { exec } = require("child_process");

const app = express();
const PORT = process.env.PORT || 3000;
const AUTH_TOKEN = (process.env.AUTH_TOKEN || "servpilot2026").trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || "").trim();

app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

function isAuthorized(req) {
  const token = (
    req.headers["x-auth-token"] ||
    req.body?.token ||
    req.query?.token ||
    ""
  )
    .toString()
    .trim();
  return !AUTH_TOKEN || token === AUTH_TOKEN;
}

function isSafeCommand(command) {
  const cmd = (command || "").trim();
  if (!cmd) return false;

  const forbidden =
    /[;&|`$><]|\b(rm|mv|cp|dd|mkfs|shutdown|reboot|kill|pkill|chmod|chown|su|sudo|apt|yum|apk|pip|npm|curl|wget|nc|ssh|scp|git\s+push|git\s+reset)\b/i;
  if (forbidden.test(cmd)) return false;

  const allowedPrefix =
    /^(df\s+-h|free\s+-m|free\s+-h|ls(\s+-la|\s+-lh|\s+-a|\s+-l)?|pwd|uname(\s+-a)?|uptime|ps(\s+aux|\s+-ef)?|node\s+-v|whoami|date)\b/i;
  return allowedPrefix.test(cmd);
}

function parseGeminiResponse(rawText) {
  const text = (rawText || "").trim();
  if (!text) {
    return { reply: "لم يرد النموذج بنص.", command: null };
  }

  const bashMatch = text.match(/```(?:bash|sh|shell|zsh)\s*([\s\S]*?)```/i);
  const command = bashMatch
    ? bashMatch[1]
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean) || null
    : null;

  return {
    reply: text,
    command
  };
}

function buildSystemInstruction(mode) {
  if (mode === "code") {
    return (
      "أنت مساعد برمجة وهندسة أكواد خبير اسمك ServPilot AI، تعمل بأسلوب ChatGPT الواضح والمنظم. " +
      "أجب بالعربية بوضوح ودقة، واكتب الأكواد داخل كتل كود محددة اللغة (مثل ```javascript أو ```python أو ```html أو ```css أو ```bash)، واشرح الفكرة والخطوات باختصار عملي. " +
      "لا تقترح أمر Linux إلا إذا طلب المستخدم فحصاً أو تنفيذاً على السيرفر."
    );
  }

  return (
    "أنت مساعد ذكي شامل اسمك ServPilot AI، تجيب بأسلوب ChatGPT الواضح والودود على الأسئلة العامة وتساعد في مراقبة سيرفر Linux. " +
    "أجب بالعربية بوضوح واختصار. إذا طلب المستخدم فحصاً أو معلومة من السيرفر، اقترح أمراً واحداً فقط من أوامر القراءة البسيطة الآمنة (مثل df -h أو free -m أو ls -la أو ps aux أو node -v) داخل كتلة ```bash."
  );
}

function extractImageSubject(prompt) {
  const cleaned = (prompt || "")
    .replace(/^(ابحث\s+عن|أبحث\s+عن|اعرض\s+صورة\s+(ل|عن)?|صورة\s+(ل|عن)?|هات\s+صورة\s+(ل|عن)?|أعطني\s+صورة\s+(ل|عن)?|ما\s+هو|ما\s+هي|وش\s+هو|شنوة\s+هو|show\s+image\s+of|image\s+of|search\s+for)\s*/i, "")
    .replace(/[؟?!.،]+$/g, "")
    .trim();

  if (!cleaned || cleaned.length > 90) return "";
  if (/^(مساحة القرص|الذاكرة|رام|العمليات|الملفات|df -h|free -m|ls|ps aux)/i.test(cleaned)) {
    return "";
  }
  return cleaned;
}

async function searchWikimediaImage(query) {
  if (!query) return null;

  const searchUrl =
    "https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*" +
    "&generator=search&gsrnamespace=6&gsrlimit=5" +
    "&prop=imageinfo&iiprop=url|mime&iiurlwidth=900" +
    "&gsrsearch=" +
    encodeURIComponent(query);

  try {
    const res = await fetch(searchUrl, {
      headers: { "User-Agent": "ServPilotAI/2.4 (Render Web Service)" }
    });
    if (!res.ok) return null;

    const data = await res.json();
    const pages = Object.values(data?.query?.pages || {});

    for (const page of pages) {
      const info = page?.imageinfo?.[0];
      const mime = (info?.mime || "").toLowerCase();
      const url = info?.thumburl || info?.url || "";
      if (
        url &&
        !mime.includes("svg") &&
        /\.(jpe?g|png|webp)(\?|$)/i.test(url)
      ) {
        return {
          url,
          title: (page?.title || query).replace(/^File:/i, "").replace(/\.[^.]+$/, "")
        };
      }
    }
    return null;
  } catch (_) {
    return null;
  }
}

async function findImageForQuery(prompt, mode) {
  if (mode === "code") return null;
  const subject = extractImageSubject(prompt);
  if (!subject) return null;

  const direct = await searchWikimediaImage(subject);
  if (direct) return direct;

  if (!GEMINI_API_KEY) return null;

  try {
    const endpoint =
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent("gemini-3.5-flash-lite") +
      ":generateContent?key=" +
      encodeURIComponent(GEMINI_API_KEY);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                text: `Convert this search topic into 1 to 3 concise English image search keywords only, no punctuation: ${subject}`
              }
            ]
          }
        ]
      })
    });

    const data = await response.json().catch(() => ({}));
    const englishQuery =
      data?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text)
        .filter(Boolean)
        .join(" ")
        .trim() || "";

    if (!englishQuery) return null;
    return await searchWikimediaImage(englishQuery);
  } catch (_) {
    return null;
  }
}

async function askGemini(prompt, mode = "chat") {
  if (!GEMINI_API_KEY) {
    throw new Error("مفتاح GEMINI_API_KEY غير مضبوط على السيرفر.");
  }

  const models = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
  let lastError = "تعذر الاتصال بنموذج Gemini.";
  const systemInstruction = buildSystemInstruction(mode);

  for (const model of models) {
    const endpoint =
      "https://generativelanguage.googleapis.com/v1beta/models/" +
      encodeURIComponent(model) +
      ":generateContent?key=" +
      encodeURIComponent(GEMINI_API_KEY);

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: `${systemInstruction}\n\nطلب المستخدم: ${prompt}`
                }
              ]
            }
          ]
        })
      });

      const data = await response.json().catch(() => ({}));

      if (response.ok) {
        const rawText =
          data?.candidates?.[0]?.content?.parts
            ?.map((p) => p?.text)
            .filter(Boolean)
            .join("\n")
            .trim() || "";

        if (rawText) {
          return parseGeminiResponse(rawText);
        }
        lastError = "لم يرد النموذج بمحتوى نصي.";
      } else {
        lastError = data?.error?.message || `HTTP ${response.status}`;
      }
    } catch (err) {
      lastError = err?.message || "تعذر الوصول إلى خدمة Gemini.";
    }
  }

  throw new Error(lastError);
}

async function handleAsk(req, res) {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "توكن الدخول غير صحيح." });
    }

    const prompt = (req.body?.prompt || req.body?.message || "").toString().trim();
    const mode = req.body?.mode === "code" ? "code" : "chat";
    if (!prompt) {
      return res.status(400).json({ error: "يرجى كتابة طلب واضح." });
    }

    const [result, image] = await Promise.all([
      askGemini(prompt, mode),
      findImageForQuery(prompt, mode)
    ]);

    return res.status(200).json({
      ...result,
      image
    });
  } catch (err) {
    return res
      .status(500)
      .json({ error: err?.message || "حدث خطأ أثناء استدعاء Gemini." });
  }
}

function handleRun(req, res) {
  try {
    if (!isAuthorized(req)) {
      return res.status(401).json({ error: "توكن الدخول غير صحيح." });
    }

    const command = (req.body?.command || "").toString().trim();
    if (!isSafeCommand(command)) {
      return res.status(403).json({
        error:
          "هذا الأمر غير مسموح لأسباب الأمان. يُسمح فقط بأوامر المراقبة الآمنة مثل df -h و free -m و ls و ps aux و node -v."
      });
    }

    exec(
      command,
      { timeout: 8000, maxBuffer: 1024 * 512 },
      (err, stdout, stderr) => {
        const combined = [stdout, stderr].filter(Boolean).join("\n").trim();
        if (err && !combined) {
          return res
            .status(500)
            .json({ error: err?.message || "فشل تنفيذ الأمر." });
        }
        return res.status(200).json({
          output: combined || "تم التنفيذ بنجاح بدون مخرجات."
        });
      }
    );
  } catch (err) {
    return res
      .status(500)
      .json({ error: err?.message || "حدث خطأ أثناء تنفيذ الأمر." });
  }
}

app.post("/api/ask", handleAsk);
app.post("/ask", handleAsk);

app.post("/api/run", handleRun);
app.post("/run", handleRun);

app.use((req, res) => {
  if (req.method === "GET") {
    return res.sendFile(path.join(__dirname, "public", "index.html"));
  }
  return res.status(404).json({ error: "المسار غير موجود." });
});

app.listen(PORT, () => {
  console.log(`ServPilot AI running on port ${PORT}`);
});
