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

  // منع السلاسل الخطيرة، التعديل، الحذف، أو الشبكات الخارجية
  const forbidden =
    /[;&|`$><]|\b(rm|mv|cp|dd|mkfs|shutdown|reboot|kill|pkill|chmod|chown|su|sudo|apt|yum|apk|pip|npm|curl|wget|nc|ssh|scp|git\s+push|git\s+reset)\b/i;
  if (forbidden.test(cmd)) return false;

  // السماح بأوامر المراقبة والقراءة الآمنة فقط
  const allowedPrefix =
    /^(df\s+-h|free\s+-m|free\s+-h|ls(\s+-la|\s+-lh|\s+-a|\s+-l)?|pwd|uname(\s+-a)?|uptime|ps(\s+aux|\s+-ef)?|node\s+-v|whoami|date)\b/i;
  return allowedPrefix.test(cmd);
}

function parseGeminiResponse(rawText) {
  const text = (rawText || "").trim();
  if (!text) {
    return { reply: "لم يرد النموذج بنص.", command: null };
  }

  const cmdMatch = text.match(/```(?:bash|sh|shell|zsh)?\s*([\s\S]*?)```/i);
  const command = cmdMatch
    ? cmdMatch[1]
        .trim()
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean) || null
    : null;

  const cleanReply = text
    .replace(/```(?:bash|sh|shell|zsh)?\s*([\s\S]*?)```/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    reply: cleanReply || (command ? `الأمر المقترح: ${command}` : text),
    command
  };
}

async function askGemini(prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("مفتاح GEMINI_API_KEY غير مضبوط على السيرفر.");
  }

  const models = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
  let lastError = "تعذر الاتصال بنموذج Gemini.";

  const systemInstruction =
    "أنت مساعد ذكي لمراقبة سيرفر Linux اسمك ServPilot AI. أجب بالعربية بوضوح واختصار، واقترح أمراً واحداً فقط من أوامر القراءة البسيطة (مثل df -h أو free -m أو ls -la أو ps aux أو node -v) بدون دمج عدة أوامر بـ && أو ; أو |، وضعه داخل كتلة كود ```bash ... ```.";

  for (const model of models) {
    const url = `[https://generativelanguage.googleapis.com/v1beta/models/$](https://generativelanguage.googleapis.com/v1beta/models/$){encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

    try {
      const response = await fetch(url, {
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
  if (!isAuthorized(req)) {
    return res.status(401).json({ error: "توكن الدخول غير صحيح." });
  }

  const prompt = (req.body?.prompt || req.body?.message || "").toString().trim();
  if (!prompt) {
    return res.status(400).json({ error: "يرجى كتابة طلب واضح." });
  }

  try {
    const result = await askGemini(prompt);
    return res.json(result);
  } catch (err) {
    return res
      .status(500)
      .json({ error: err?.message || "حدث خطأ أثناء استدعاء Gemini." });
  }
}

function handleRun(req, res) {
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
      return res.json({
        output: combined || "تم التنفيذ بنجاح بدون مخرجات."
      });
    }
  );
}

app.post("/api/ask", handleAsk);
app.post("/ask", handleAsk);

app.post("/api/run", handleRun);
app.post("/run", handleRun);

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`ServPilot AI running on port ${PORT}`);
});
