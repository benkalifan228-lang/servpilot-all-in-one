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

    const result = await askGemini(prompt, mode);
    return res.status(200).json(result);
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
