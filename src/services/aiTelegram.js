const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || "").trim();
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const DEFAULT_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();

const PREFERRED_MODELS = [
  String(process.env.GEMINI_MODEL || "").trim(),
  "gemini-3.5-flash-lite",
  "gemini-2.0-flash"
].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

function shouldTryNextModel(status, bodyText = "") {
  const lower = String(bodyText || "").toLowerCase();
  return (
    status === 404 ||
    status === 408 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    lower.includes("not_found") ||
    lower.includes("no longer available") ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("unavailable") ||
    lower.includes("timeout") ||
    lower.includes("quota")
  );
}

function summarizeSamplesForPrompt(rows = [], buckets = 6) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const size = Math.max(1, Math.ceil(rows.length / buckets));
  const summary = [];

  for (let i = 0; i < rows.length; i += size) {
    const chunk = rows.slice(i, i + size);
    const stat = (key, dec) => {
      const vals = chunk.map((r) => Number(r[key])).filter((v) => !Number.isNaN(v));
      const avg = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
      return {
        avg: Number(avg.toFixed(dec)),
        min: Number(Math.min(...vals).toFixed(dec)),
        max: Number(Math.max(...vals).toFixed(dec))
      };
    };

    summary.push({
      from: chunk[0].timestamp,
      to: chunk[chunk.length - 1].timestamp,
      count: chunk.length,
      temp_c: stat("temp_c", 1),
      ph: stat("ph", 2),
      tds_ppm: stat("tds_ppm", 0),
      turbidity_ntu: stat("turbidity_ntu", 1)
    });
  }

  return summary;
}

function buildFallbackDiagnosis({ deviceId, rows, thresholds, reasonShort = "" }) {
  const latest = rows[rows.length - 1] || null;
  if (!latest) {
    return {
      summary: `Chưa có dữ liệu cảm biến cho ${deviceId}.${reasonShort ? ` (${reasonShort})` : ""}`,
      diagnosis: "Không đủ mẫu đo để đánh giá chất lượng nước.",
      risk_level: "normal",
      actions: ["Kiểm tra kết nối ESP32 hoặc nhập dữ liệu cảm biến để phân tích."]
    };
  }

  const breaches = [];
  const checks = [
    ["temp_c", "Nhiệt độ", "°C"],
    ["ph", "Độ pH", ""],
    ["tds_ppm", "TDS", "ppm"],
    ["turbidity_ntu", "Độ đục", "NTU"]
  ];

  for (const [key, label, unit] of checks) {
    const val = Number(latest[key]);
    const th = thresholds?.[key];
    if (th && !Number.isNaN(val) && (val < Number(th.min) || val > Number(th.max))) {
      breaches.push(`${label} ${val}${unit ? ` ${unit}` : ""} (chuẩn ${th.min}–${th.max})`);
    }
  }

  return {
    summary:
      `Tổng hợp ${rows.length} mẫu (${deviceId}), mới nhất: Nhiệt độ ${latest.temp_c}°C, pH ${latest.ph}, TDS ${latest.tds_ppm} ppm, Độ đục ${latest.turbidity_ntu} NTU.` +
      (reasonShort ? ` [${reasonShort}]` : ""),
    diagnosis: breaches.length
      ? `Phát hiện thông số vượt ngưỡng: ${breaches.join(", ")}.`
      : "Các chỉ số cảm biến hiện tại nằm trong ngưỡng cho phép.",
    risk_level: breaches.length ? "danger" : "normal",
    actions: breaches.length
      ? [
          "Kiểm tra trực tiếp mẫu nước và vệ sinh/hiệu chuẩn cảm biến liên quan.",
          "Theo dõi sát biến động pH, độ đục và sục khí/xử lý nước kịp thời."
        ]
      : [
          "Duy trì chu kỳ quan trắc và theo dõi diễn biến theo ca ngày/đêm."
        ]
  };
}

async function callGeminiWithModel(modelName, promptText) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7500);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 450,
          responseMimeType: "application/json"
        }
      })
    });

    const rawText = await res.text();
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.shouldTryNext = shouldTryNextModel(res.status, rawText);
      throw err;
    }

    const json = JSON.parse(rawText);
    const candidateText = json?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const cleanedJson = candidateText.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
    const parsed = JSON.parse(cleanedJson);

    return {
      summary: String(parsed.summary || "").trim(),
      diagnosis: String(parsed.diagnosis || "").trim(),
      risk_level: ["normal", "warning", "danger"].includes(parsed.risk_level) ? parsed.risk_level : "normal",
      actions: Array.isArray(parsed.actions) ? parsed.actions.map((x) => String(x)) : []
    };
  } catch (err) {
    if (err?.name === "AbortError") {
      const timeoutErr = new Error("Timeout");
      timeoutErr.shouldTryNext = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

export async function runGeminiDiagnosis({ deviceId, rows = [], thresholds = {} }) {
  if (!GEMINI_API_KEY) {
    return buildFallbackDiagnosis({
      deviceId,
      rows,
      thresholds,
      reasonShort: "Chế độ đánh giá ngưỡng cục bộ"
    });
  }

  const bucketedSummary = summarizeSamplesForPrompt(rows, 6);
  const latest = rows[rows.length - 1] || null;

  const promptText = [
    "Chuyên gia quan trắc chất lượng nước. Trả về DUY NHẤT JSON:",
    '{"summary":"...","diagnosis":"...","risk_level":"normal|warning|danger","actions":["..."]}',
    `Thiết bị: ${deviceId} | Tổng mẫu phân tích: ${rows.length}`,
    `Ngưỡng: ${JSON.stringify(thresholds)}`,
    `Mẫu mới nhất: ${JSON.stringify(latest)}`,
    `Tóm tắt 6 chặng (avg/min/max): ${JSON.stringify(bucketedSummary)}`,
    "Viết ngắn gọn tiếng Việt."
  ].join("\n");

  for (const modelName of PREFERRED_MODELS) {
    try {
      return await callGeminiWithModel(modelName, promptText);
    } catch (err) {
      if (!err?.shouldTryNext) break;
    }
  }

  return buildFallbackDiagnosis({
    deviceId,
    rows,
    thresholds,
    reasonShort: "Đánh giá nhanh dự phòng"
  });
}

export async function sendTelegramMessage({ chatId, text }) {
  const targetChatId = String(chatId || DEFAULT_CHAT_ID || "").trim();
  if (!TELEGRAM_BOT_TOKEN) {
    return { ok: false, reason: "Thiếu TELEGRAM_BOT_TOKEN" };
  }
  if (!targetChatId) {
    return { ok: false, reason: "Thiếu Telegram Chat ID" };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);

  try {
    const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        chat_id: targetChatId,
        text,
        parse_mode: "Markdown"
      })
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      return { ok: false, reason: data.description || `Telegram HTTP ${res.status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err?.name === "AbortError" ? "Timeout gửi Telegram" : (err.message || "Lỗi gửi Telegram") };
  } finally {
    clearTimeout(timeout);
  }
}
