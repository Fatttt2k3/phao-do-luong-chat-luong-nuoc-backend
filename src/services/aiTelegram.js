import https from "node:https";

const DEFAULT_THRESHOLDS = {
  temp_c: { min: 25, max: 32 },
  ph: { min: 6.5, max: 8.5 },
  tds_ppm: { min: 100, max: 1000 },
  turbidity_ntu: { min: 0, max: 50 }
};

function postJsonHttps(hostname, path, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(bodyObj);
    const req = https.request(
      {
        hostname,
        port: 443,
        path,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...headers
        }
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let parsed = {};
          try {
            parsed = JSON.parse(raw || "{}");
          } catch (_) {}
          resolve({ status: res.statusCode || 500, data: parsed, raw });
        });
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

export function evaluateThresholds(reading, thresholds = DEFAULT_THRESHOLDS) {
  const th = { ...DEFAULT_THRESHOLDS, ...(thresholds || {}) };
  const alerts = [];
  const warnings = [];

  const checks = [
    { key: "temp_c", label: "Nhiệt độ", unit: "°C" },
    { key: "ph", label: "Độ pH", unit: "pH" },
    { key: "tds_ppm", label: "TDS", unit: "ppm" },
    { key: "turbidity_ntu", label: "Độ đục", unit: "NTU" }
  ];

  for (const c of checks) {
    const val = Number(reading?.[c.key]);
    const range = th[c.key] || DEFAULT_THRESHOLDS[c.key];
    if (Number.isNaN(val)) continue;
    const span = Math.max(0.01, range.max - range.min);
    const margin = span * 0.1;

    if (val < range.min || val > range.max) {
      alerts.push(`${c.label}: ${val} ${c.unit} (ngoài ngưỡng ${range.min}–${range.max})`);
    } else if (val < range.min + margin || val > range.max - margin) {
      warnings.push(`${c.label}: ${val} ${c.unit} (tiệm cận ngưỡng ${range.min}–${range.max})`);
    }
  }

  const level = alerts.length > 0 ? "danger" : warnings.length > 0 ? "warning" : "normal";
  return { level, alerts, warnings };
}

export async function sendTelegramMessage(chatId, text) {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/[\r\n\s]+/g, "");

  if (!token) {
    return { ok: false, skipped: true, reason: "Thiếu TELEGRAM_BOT_TOKEN trong .env" };
  }
  const targetChat = String(chatId || "").trim();
  if (!targetChat) {
    return { ok: false, skipped: true, reason: "Chưa cấu hình telegramChat cho thiết bị" };
  }

  const { status, data } = await postJsonHttps(
    "api.telegram.org",
    "/bot" + encodeURIComponent(token) + "/sendMessage",
    {},
    {
      chat_id: targetChat,
      text,
      parse_mode: "HTML"
    }
  );

  if (status < 200 || status >= 300 || !data.ok) {
    throw new Error(data.description || "Telegram API lỗi (" + status + ")");
  }
  return { ok: true, messageId: data.result?.message_id };
}

export function formatAlertTelegram(deviceId, reading, evaluation) {
  const icon = evaluation.level === "danger" ? "🚨" : "⚠️";
  const ts = reading.timestamp ? new Date(reading.timestamp).toLocaleString("vi-VN") : new Date().toLocaleString("vi-VN");
  const lines = [
    `${icon} <b>CẢNH BÁO CHẤT LƯỢNG NƯỚC — ${deviceId}</b>`,
    `🕒 Thời gian: <code>${ts}</code>`,
    `• Nhiệt độ: <b>${reading.temp_c} °C</b>`,
    `• Độ pH: <b>${reading.ph}</b>`,
    `• TDS: <b>${reading.tds_ppm} ppm</b>`,
    `• Độ đục: <b>${reading.turbidity_ntu} NTU</b>`,
    `📌 Vượt ngưỡng: ${evaluation.alerts.join(" | ") || "Không"}`
  ];
  if (evaluation.warnings.length) {
    lines.push(`⚡ Tiệm cận: ${evaluation.warnings.join(" | ")}`);
  }
  return lines.join("\n");
}

export function formatReportTelegram(deviceId, latest, count, evaluation) {
  const ts = latest?.timestamp ? new Date(latest.timestamp).toLocaleString("vi-VN") : new Date().toLocaleString("vi-VN");
  return [
    `📊 <b>BÁO CÁO QUAN TRẮC NƯỚC — ${deviceId}</b>`,
    `🕒 Mẫu gần nhất: <code>${ts}</code> (${count} mẫu gần đây)`,
    `• Nhiệt độ: <b>${latest?.temp_c ?? "--"} °C</b>`,
    `• Độ pH: <b>${latest?.ph ?? "--"}</b>`,
    `• TDS: <b>${latest?.tds_ppm ?? "--"} ppm</b>`,
    `• Độ đục: <b>${latest?.turbidity_ntu ?? "--"} NTU</b>`,
    `• Trạng thái: <b>${evaluation?.level?.toUpperCase() || "NORMAL"}</b>`
  ].join("\n");
}

export function formatDiagnosisTelegram(deviceId, diagnosisResult, latest) {
  const risk = String(diagnosisResult?.risk_level || "normal").toLowerCase();
  const icon = risk === "danger" ? "🚨" : risk === "warning" ? "⚠️" : "🤖";
  const riskLabel = risk === "danger" ? "NGUY CƠ CAO" : risk === "warning" ? "CẦN THEO DÕI" : "BÌNH THƯỜNG";
  const ts = latest?.timestamp
    ? new Date(latest.timestamp).toLocaleString("vi-VN")
    : new Date().toLocaleString("vi-VN");

  const actions = Array.isArray(diagnosisResult?.actions) ? diagnosisResult.actions : [];
  const actionLines = actions.length
    ? actions.map((a, idx) => `  ${idx + 1}. ${a}`).join("\n")
    : "  • Theo dõi thêm mẫu nước và kiểm tra cảm biến.";

  const sensorLine = latest
    ? `🌡️ T°: <b>${latest.temp_c} °C</b> | 🧪 pH: <b>${latest.ph}</b> | 💧 TDS: <b>${latest.tds_ppm} ppm</b> | 🌊 Đục: <b>${latest.turbidity_ntu} NTU</b>`
    : "Chưa có mẫu cảm biến gần nhất.";

  return [
    `${icon} <b>CHẨN ĐOÁN GEMINI AI — ${deviceId}</b>`,
    `🕒 Thời gian: <code>${ts}</code>`,
    `📌 Mức rủi ro: <b>${riskLabel}</b>`,
    `${sensorLine}`,
    ``,
    `📝 <b>Tóm tắt:</b> ${diagnosisResult?.summary || "--"}`,
    `🔍 <b>Nhận định:</b> ${diagnosisResult?.diagnosis || "--"}`,
    `🛠️ <b>Khuyến nghị xử lý:</b>`,
    actionLines
  ].join("\n");
}

export async function diagnoseWithGemini({ deviceId, history, config }) {
  const cleanKey = String(process.env.GEMINI_API_KEY || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/[\r\n\s]+/g, "");

  if (!cleanKey) {
    throw new Error("Thiếu GEMINI_API_KEY trong file .env");
  }

  const rawModel = String(process.env.GEMINI_MODEL || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .replace(/[^\w.-]/g, "");
  const cleanModel = rawModel || "gemini-3.8-flash";

  const recent = (history || []).slice(-12);
  const latest = recent[recent.length - 1] || null;
  const evaluation = latest ? evaluateThresholds(latest, config?.thresholds) : { level: "normal", alerts: [], warnings: [] };

  const prompt = [
    "Bạn là kỹ sư quan trắc chất lượng nước & nuôi trồng thủy sản.",
    "Hãy phân tích ngắn gọn, thực tế bằng tiếng Việt dựa trên dữ liệu cảm biến sau:",
    JSON.stringify({
      device_id: deviceId,
      thresholds: config?.thresholds || DEFAULT_THRESHOLDS,
      evaluation,
      latest_reading: latest,
      recent_samples: recent
    }, null, 2),
    "Trả về JSON thuần (không bọc ```json) gồm 4 trường:",
    '{"summary":"tóm tắt 1-2 câu","diagnosis":"nguyên nhân hoặc nhận định chính","risk_level":"normal|warning|danger","actions":["khuyến nghị 1","khuyến nghị 2","khuyến nghị 3"]}'
  ].join("\n");

  const apiPath = "/v1beta/models/" + encodeURIComponent(cleanModel) + ":generateContent";
  const { status, data: payload } = await postJsonHttps(
    "generativelanguage.googleapis.com",
    apiPath,
    { "x-goog-api-key": cleanKey },
    {
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        responseMimeType: "application/json"
      }
    }
  );

  if (status < 200 || status >= 300) {
    throw new Error(payload.error?.message || "Gemini API lỗi (" + status + ")");
  }

  const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
  try {
    return JSON.parse(rawText);
  } catch (_) {
    return {
      summary: rawText.slice(0, 300),
      diagnosis: "Xem chi tiết nhận định từ mô hình AI.",
      risk_level: evaluation.level,
      actions: ["Kiểm tra lại mẫu nước thực tế và hiệu chuẩn cảm biến nếu cần."]
    };
  }
}