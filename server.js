require('dotenv').config();
const express = require('express');
const { exec } = require('child_process');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const AUTH_TOKEN = process.env.AUTH_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

function checkAuth(req, res, next) {
  const token = req.headers['x-auth-token'];
  if (!AUTH_TOKEN || token !== AUTH_TOKEN) {
    return res.status(401).json({ error: 'توكن الدخول غير صحيح' });
  }
  next();
}

app.post('/api/propose', checkAuth, async (req, res) => {
  const { prompt } = req.body;
  if (!prompt) return res.status(400).json({ error: 'الطلب فارغ' });

  const instruction = `
أنت مساعد إدارة سيرفرات Linux و HTTPS داخل مشروع ServPilot.
حوّل طلب المستخدم إلى أمر Shell واحد دقيق.
أرجع JSON فقط بهذا الشكل:
{
  "command": "الأمر هنا",
  "explanation": "شرح قصير شنوة باش يعمل الأمر",
  "isDangerous": false
}
اجعل isDangerous = true إذا كان الأمر يحذف ملفات، يوقف خدمة حساسة، أو يغيّر Firewall/SSH.
الطلب: ${prompt}
`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: instruction }] }],
          generationConfig: { responseMimeType: 'application/json' }
        })
      }
    );

    const data = await response.json();
    if (!response.ok) {
      return res.status(500).json({ error: data.error?.message || 'خطأ في Gemini API' });
    }

    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    res.json(JSON.parse(rawText));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/execute', checkAuth, (req, res) => {
  const { command } = req.body;
  if (!command || typeof command !== 'string') {
    return res.status(400).json({ error: 'أمر غير صالح' });
  }

  exec(command, { timeout: 45000, maxBuffer: 1024 * 1024 * 5 }, (error, stdout, stderr) => {
    res.json({
      output: `${stdout || ''}${stderr || ''}`.trim() || (error ? error.message : 'تم التنفيذ بنجاح'),
      exitCode: error ? error.code || 1 : 0
    });
  });
});

app.post('/api/https-setup', checkAuth, (req, res) => {
  const { domain, targetPort } = req.body;
  const cleanDomain = (domain || '').trim();
  const port = Number(targetPort) || PORT;

  if (!/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(cleanDomain)) {
    return res.status(400).json({ error: 'اكتب دومين صحيح مثل: app.example.com' });
  }

  const shellCmd = `
set -e
if ! command -v caddy >/dev/null 2>&1; then
  sudo apt-get update -y && sudo apt-get install -y caddy
fi
printf "%s {\n  reverse_proxy 127.0.0.1:%d\n}\n" "${cleanDomain}" "${port}" | sudo tee /etc/caddy/Caddyfile > /dev/null
sudo systemctl reload caddy || sudo systemctl restart caddy
echo "HTTPS جاهز على https://${cleanDomain}"
`;

  exec(shellCmd, { timeout: 90000, maxBuffer: 1024 * 1024 * 5 }, (error, stdout, stderr) => {
    res.json({
      output: `${stdout || ''}${stderr || ''}`.trim() || (error ? error.message : 'تم إعداد HTTPS'),
      exitCode: error ? error.code || 1 : 0
    });
  });
});

app.listen(PORT, () => {
  console.log(`ServPilot All-in-One running on port ${PORT}`);
});
