const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || "").trim();
const TELEGRAM_BOT_TOKEN = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
const DEFAULT_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || "").trim();

const PREFERRED_MODELS = [
  String(process.env.GEMINI_MODEL || "").trim(),
  "gemini-3.5-flash-lite",
  "gemini-2.0-flash",
  "gemini-1.5-flash"
].filter((v, idx, arr) => v && arr.indexOf(v) === idx);

function isTransientOrFallbackError(status, bodyText = "") {
  const lower = String(bodyText || "").toLowerCase();
  return (
    status === 404 ||
    status === 429 ||
    status === 500 ||
    status === 503 ||
    lower.includes("not_found") ||
    lower.includes("no longer available") ||
    lower.includes("high demand") ||
    lower.includes("overloaded") ||
    lower.includes("unavailable") ||
    lower.includes("quota")
  );
}

function buildFallbackDiagnosis({ deviceId, rows, thresholds, note = "" }) {
  const latest = rows[rows.length - 1] || null;
  if (!latest) {
    return {
      summary: `Chưa có dữ liệu cảm biến cho ${deviceId}.${note ? ` (${note})` : ""}`,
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
      `Mẫu gần nhất (${deviceId}): Nhiệt độ ${latest.temp_c}°C, pH ${latest.ph}, TDS ${latest.tds_ppm} ppm, Độ đục ${latest.turbidity_ntu} NTU.` +
      (note ? ` [${note}]` : ""),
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
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: promptText }] }],
      generationConfig: {
        temperature: 0.25,
        responseMimeType: "application/json"
      }
    })
  });

  const rawText = await res.text();
  if (!res.ok) {
    const err = new Error(rawText || `Gemini HTTP ${res.status}`);
    err.status = res.status;
    err.shouldTryNext = isTransientOrFallbackError(res.status, rawText);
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
}

export async function runGeminiDiagnosis({ deviceId, rows = [], thresholds = {} }) {
  if (!GEMINI_API_KEY) {
    return buildFallbackDiagnosis({
      deviceId,
      rows,
      thresholds,
      note: "Chưa cấu hình GEMINI_API_KEY — đánh giá tự động theo ngưỡng"
    });
  }

  const sampleSlice = rows.slice(-20).map((r) => ({
    timestamp: r.timestamp,
    temp_c: r.temp_c,
    ph: r.ph,
    tds_ppm: r.tds_ppm,
    turbidity_ntu: r.turbidity_ntu
  }));

  const promptText = [
    "Bạn là chuyên gia kỹ thuật quan trắc chất lượng nước nuôi trồng thủy sản/môi trường.",
    `Thiết bị: ${deviceId}`,
    `Ngưỡng cấu hình: ${JSON.stringify(thresholds)}`,
    `Dữ liệu mẫu gần nhất: ${JSON.stringify(sampleSlice)}`,
    'Hãy trả về duy nhất 1 object JSON hợp lệ theo cấu trúc: {"summary":"...","diagnosis":"...","risk_level":"normal|warning|danger","actions":["..."]}. Viết ngắn gọn, rõ ràng bằng tiếng Việt.'
  ].join("\n");

  let lastErr = null;
  for (const modelName of PREFERRED_MODELS) {
    try {
      return await callGeminiWithModel(modelName, promptText);
    } catch (err) {
      lastErr = err;
      if (!err.shouldTryNext) break;
    }
  }

  return buildFallbackDiagnosis({
    deviceId,
    rows,
    thresholds,
    note: lastErr?.shouldTryNext
      ? "Các model tạm thời không khả dụng — dùng đánh giá dự phòng"
      : (lastErr?.message || "Lỗi Gemini")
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

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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
}
