import "dotenv/config";
import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import { runGeminiDiagnosis, sendTelegramMessage } from "./services/aiTelegram.js";

const app = express();
const PORT = Number(process.env.PORT || 4000);
const MONGODB_URI = String(process.env.MONGODB_URI || "").trim();

app.use(cors());
app.use(express.json({ limit: "2mb" }));

let mongoConnected = false;

const memoryStore = {
  telemetry: new Map(), // device_id -> array of readings
  configs: new Map()    // device_id -> config object
};

const DEFAULT_THRESHOLDS = {
  temp_c: { min: 25.0, max: 32.0 },
  ph: { min: 6.5, max: 8.5 },
  tds_ppm: { min: 100, max: 1000 },
  turbidity_ntu: { min: 0, max: 50 }
};

function defaultConfig(deviceId) {
  return {
    device_id: deviceId,
    intervalSec: 5,
    telegramChat: String(process.env.TELEGRAM_CHAT_ID || "").trim(),
    reportEveryHours: 6,
    thresholds: structuredClone(DEFAULT_THRESHOLDS)
  };
}

const telemetrySchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, index: true },
    timestamp: { type: Date, required: true, default: Date.now, index: true },
    temp_c: { type: Number, required: true },
    ph: { type: Number, required: true },
    tds_ppm: { type: Number, required: true },
    turbidity_ntu: { type: Number, required: true }
  },
  { timestamps: true }
);

const configSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true },
    intervalSec: { type: Number, default: 5 },
    telegramChat: { type: String, default: "" },
    reportEveryHours: { type: Number, default: 6 },
    thresholds: { type: mongoose.Schema.Types.Mixed, default: () => structuredClone(DEFAULT_THRESHOLDS) }
  },
  { timestamps: true }
);

const Telemetry = mongoose.models.Telemetry || mongoose.model("Telemetry", telemetrySchema);
const DeviceConfig = mongoose.models.DeviceConfig || mongoose.model("DeviceConfig", configSchema);

async function connectMongo() {
  if (!MONGODB_URI) {
    console.warn("[MongoDB] Chưa cấu hình MONGODB_URI — đang dùng bộ nhớ tạm.");
    return;
  }
  try {
    await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    mongoConnected = true;
    console.log("[MongoDB] Đã kết nối MongoDB Atlas.");
  } catch (err) {
    mongoConnected = false;
    console.error("[MongoDB] Lỗi kết nối:", err.message);
  }
}

function sanitizeReading(raw, fallbackDeviceId) {
  const deviceId = String(raw?.device_id || fallbackDeviceId || "PHAO_01").trim();
  const parsedDate = raw?.timestamp ? new Date(raw.timestamp) : new Date();
  const ts = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

  const temp_c = Number(raw?.temp_c);
  const ph = Number(raw?.ph);
  const tds_ppm = Number(raw?.tds_ppm);
  const turbidity_ntu = Number(raw?.turbidity_ntu);

  if (!deviceId || [temp_c, ph, tds_ppm, turbidity_ntu].some((n) => Number.isNaN(n))) {
    return null;
  }

  return {
    device_id: deviceId,
    timestamp: ts,
    temp_c,
    ph,
    tds_ppm,
    turbidity_ntu
  };
}

async function getTelemetryRows(deviceId, limit = 200) {
  const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 200));
  if (mongoConnected) {
    const docs = await Telemetry.find({ device_id: deviceId })
      .sort({ timestamp: -1, _id: -1 })
      .limit(safeLimit)
      .lean();
    return docs.reverse();
  }
  const rows = memoryStore.telemetry.get(deviceId) || [];
  return rows.slice(-safeLimit);
}

async function insertTelemetryRows(deviceId, rawRows) {
  const cleanRows = (Array.isArray(rawRows) ? rawRows : [])
    .map((r) => sanitizeReading(r, deviceId))
    .filter(Boolean);

  if (!cleanRows.length) return 0;

  if (mongoConnected) {
    const inserted = await Telemetry.insertMany(cleanRows, { ordered: false });
    return inserted.length;
  }

  const existing = memoryStore.telemetry.get(deviceId) || [];
  const merged = [...existing, ...cleanRows]
    .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime())
    .slice(-1000);
  memoryStore.telemetry.set(deviceId, merged);
  return cleanRows.length;
}

async function clearTelemetryByDevice(deviceId) {
  if (mongoConnected) {
    const res = await Telemetry.deleteMany({ device_id: deviceId });
    memoryStore.telemetry.delete(deviceId);
    return Number(res.deletedCount || 0);
  }
  const prev = memoryStore.telemetry.get(deviceId) || [];
  memoryStore.telemetry.delete(deviceId);
  return prev.length;
}

async function loadDeviceConfig(deviceId) {
  const base = defaultConfig(deviceId);
  if (mongoConnected) {
    const doc = await DeviceConfig.findOne({ device_id: deviceId }).lean();
    if (!doc) return base;
    return {
      device_id: deviceId,
      intervalSec: Number(doc.intervalSec || base.intervalSec),
      telegramChat: String(doc.telegramChat ?? base.telegramChat),
      reportEveryHours: Number(doc.reportEveryHours || base.reportEveryHours),
      thresholds: {
        ...structuredClone(DEFAULT_THRESHOLDS),
        ...(doc.thresholds || {})
      }
    };
  }
  return memoryStore.configs.get(deviceId) || base;
}

async function saveDeviceConfig(payload) {
  const deviceId = String(payload?.device_id || "PHAO_01").trim();
  const current = await loadDeviceConfig(deviceId);
  const next = {
    device_id: deviceId,
    intervalSec: Number(payload?.intervalSec || current.intervalSec),
    telegramChat: payload?.telegramChat !== undefined ? String(payload.telegramChat).trim() : current.telegramChat,
    reportEveryHours: Number(payload?.reportEveryHours || current.reportEveryHours),
    thresholds: {
      ...structuredClone(DEFAULT_THRESHOLDS),
      ...current.thresholds,
      ...(payload?.thresholds || {})
    }
  };

  if (mongoConnected) {
    await DeviceConfig.findOneAndUpdate(
      { device_id: deviceId },
      { $set: next },
      { upsert: true, new: true }
    );
  } else {
    memoryStore.configs.set(deviceId, next);
  }
  return next;
}

function cleanTeleText(v) {
  return String(v ?? "").replace(/[*_`[\]]/g, "").trim();
}

function buildTelegramText({ deviceId, type, latest, thresholds, diagnosis }) {
  const header =
    type === "alert" ? `🚨 CẢNH BÁO NGUỒN NƯỚC — ${cleanTeleText(deviceId)}` :
    type === "diagnosis" ? `🤖 CHẨN ĐOÁN GEMINI AI — ${cleanTeleText(deviceId)}` :
    `📨 BÁO CÁO QUAN TRẮC — ${cleanTeleText(deviceId)}`;

  const sensorLine = latest
    ? `• Nhiệt độ: ${latest.temp_c}°C (ngưỡng ${thresholds.temp_c.min}–${thresholds.temp_c.max})\n` +
      `• Độ pH: ${latest.ph} (ngưỡng ${thresholds.ph.min}–${thresholds.ph.max})\n` +
      `• TDS: ${latest.tds_ppm} ppm (ngưỡng ${thresholds.tds_ppm.min}–${thresholds.tds_ppm.max})\n` +
      `• Độ đục: ${latest.turbidity_ntu} NTU (ngưỡng ${thresholds.turbidity_ntu.min}–${thresholds.turbidity_ntu.max})`
    : "• Chưa có bản ghi cảm biến mới nhất.";

  const actionsList = Array.isArray(diagnosis?.actions) && diagnosis.actions.length
    ? `\nKhuyến nghị:\n${diagnosis.actions.map((a) => `- ${cleanTeleText(a)}`).join("\n")}`
    : "";

  const diagLine = diagnosis
    ? `\n\nĐánh giá: ${cleanTeleText(diagnosis.summary || "")}\nNhận định: ${cleanTeleText(diagnosis.diagnosis || "")}${actionsList}`
    : "";

  return `${header}\n${sensorLine}${diagLine}`;
}

app.get("/api/health", (req, res) => {
  res.json({ ok: true, mongoConnected, time: new Date().toISOString() });
});

app.get("/api/telemetry", async (req, res) => {
  try {
    const deviceId = String(req.query?.device_id || "PHAO_01").trim();
    const limit = Number(req.query?.limit || 200);
    const data = await getTelemetryRows(deviceId, limit);
    res.json({ ok: true, device_id: deviceId, count: data.length, data });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi đọc dữ liệu cảm biến" });
  }
});

app.post("/api/telemetry", async (req, res) => {
  try {
    const rec = sanitizeReading(req.body, req.body?.device_id || "PHAO_01");
    if (!rec) {
      return res.status(400).json({ ok: false, message: "Dữ liệu cảm biến không hợp lệ" });
    }
    const insertedCount = await insertTelemetryRows(rec.device_id, [rec]);
    res.status(201).json({ ok: true, insertedCount, data: rec });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi lưu dữ liệu cảm biến" });
  }
});

app.post("/api/telemetry/bulk", async (req, res) => {
  try {
    const deviceId = String(req.body?.device_id || "PHAO_01").trim();
    const records = Array.isArray(req.body?.records) ? req.body.records : [];
    const insertedCount = await insertTelemetryRows(deviceId, records);
    res.json({ ok: true, device_id: deviceId, insertedCount });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi nhập hàng loạt dữ liệu" });
  }
});

app.delete("/api/telemetry", async (req, res) => {
  try {
    const deviceId = String(req.query?.device_id || req.body?.device_id || "").trim();
    if (!deviceId) {
      return res.status(400).json({ ok: false, message: "Thiếu device_id cần xóa dữ liệu" });
    }
    const deletedCount = await clearTelemetryByDevice(deviceId);
    res.json({ ok: true, device_id: deviceId, deletedCount });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi xóa dữ liệu" });
  }
});

app.get("/api/config", async (req, res) => {
  try {
    const deviceId = String(req.query?.device_id || "PHAO_01").trim();
    const data = await loadDeviceConfig(deviceId);
    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi tải cấu hình" });
  }
});

app.post("/api/config", async (req, res) => {
  try {
    const data = await saveDeviceConfig(req.body || {});
    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi lưu cấu hình" });
  }
});

app.get("/api/ai/diagnose", async (req, res) => {
  try {
    const deviceId = String(req.query?.device_id || "PHAO_01").trim();
    const [rows, cfg] = await Promise.all([
      getTelemetryRows(deviceId, 120),
      loadDeviceConfig(deviceId)
    ]);
    const data = await runGeminiDiagnosis({ deviceId, rows, thresholds: cfg.thresholds });
    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi chẩn đoán Gemini AI" });
  }
});

app.post("/api/telegram/alert", async (req, res) => {
  try {
    const deviceId = String(req.body?.device_id || "PHAO_01").trim();
    const type = String(req.body?.type || "report").trim();
    const [rows, cfg] = await Promise.all([
      getTelemetryRows(deviceId, 120),
      loadDeviceConfig(deviceId)
    ]);

    let diagnosis = req.body?.diagnosis || null;
    if (type === "diagnosis" && !diagnosis) {
      diagnosis = await runGeminiDiagnosis({ deviceId, rows, thresholds: cfg.thresholds });
    }

    const latest = rows[rows.length - 1] || null;
    const text = buildTelegramText({ deviceId, type, latest, thresholds: cfg.thresholds, diagnosis });
    const sent = await sendTelegramMessage({ chatId: cfg.telegramChat, text });

    res.json({ ok: true, sent, diagnosis });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi gửi thông báo Telegram" });
  }
});

await connectMongo();

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`[Backend] Đang chạy tại cổng ${PORT}`);
  });
}

export default app;
