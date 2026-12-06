import "dotenv/config";
import express from "express";
import cors from "cors";
import mongoose from "mongoose";
import {
  evaluateThresholds,
  sendTelegramMessage,
  formatAlertTelegram,
  formatReportTelegram,
  formatDiagnosisTelegram,
  diagnoseWithGemini
} from "./services/aiTelegram.js";

const app = express();
const PORT = Number(process.env.PORT || 4000);
const DEVICE_API_KEY = String(process.env.DEVICE_API_KEY || "").trim();

app.use(cors());
app.use(express.json({ limit: "2mb" }));

const DEFAULT_THRESHOLDS = {
  temp_c: { min: 25, max: 32 },
  ph: { min: 6.5, max: 8.5 },
  tds_ppm: { min: 100, max: 1000 },
  turbidity_ntu: { min: 0, max: 50 }
};

// MongoDB Schemas
const telemetrySchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, index: true },
    timestamp: { type: Date, default: Date.now, index: true },
    temp_c: { type: Number, required: true },
    ph: { type: Number, required: true },
    tds_ppm: { type: Number, required: true },
    turbidity_ntu: { type: Number, required: true }
  },
  { versionKey: false }
);

const configSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true },
    intervalSec: { type: Number, default: 5 },
    telegramChat: { type: String, default: "" },
    reportEveryHours: { type: Number, default: 6 },
    thresholds: { type: Object, default: () => ({ ...DEFAULT_THRESHOLDS }) }
  },
  { versionKey: false }
);

const Telemetry = mongoose.models.Telemetry || mongoose.model("Telemetry", telemetrySchema);
const DeviceConfig = mongoose.models.DeviceConfig || mongoose.model("DeviceConfig", configSchema);

// Bộ nhớ dự phòng khi chưa kết nối được MongoDB Atlas
const memoryStore = {
  telemetry: new Map(),
  configs: new Map()
};

let mongoConnected = false;

async function connectMongo() {
  const uri = String(process.env.MONGODB_URI || "").trim();
  if (!uri) {
    console.warn("[MongoDB] Thiếu MONGODB_URI trong .env — chạy chế độ bộ nhớ tạm.");
    return;
  }
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 6000 });
    mongoConnected = true;
    console.log("[MongoDB] Đã kết nối MongoDB Atlas thành công.");
  } catch (err) {
    mongoConnected = false;
    console.error("[MongoDB] Lỗi kết nối:", err.message);
  }
}

function defaultConfigFor(deviceId) {
  return {
    device_id: deviceId,
    intervalSec: 5,
    telegramChat: "",
    reportEveryHours: 6,
    thresholds: JSON.parse(JSON.stringify(DEFAULT_THRESHOLDS))
  };
}

async function getConfigByDevice(deviceId) {
  if (mongoConnected) {
    let doc = await DeviceConfig.findOne({ device_id: deviceId }).lean();
    if (!doc) {
      doc = await DeviceConfig.create(defaultConfigFor(deviceId));
      doc = doc.toObject();
    }
    return {
      device_id: doc.device_id,
      intervalSec: doc.intervalSec ?? 5,
      telegramChat: doc.telegramChat ?? "",
      reportEveryHours: doc.reportEveryHours ?? 6,
      thresholds: { ...DEFAULT_THRESHOLDS, ...(doc.thresholds || {}) }
    };
  }

  if (!memoryStore.configs.has(deviceId)) {
    memoryStore.configs.set(deviceId, defaultConfigFor(deviceId));
  }
  return memoryStore.configs.get(deviceId);
}

async function saveConfigByDevice(payload) {
  const deviceId = String(payload.device_id || "PHAO_01").trim();
  const next = {
    device_id: deviceId,
    intervalSec: Number(payload.intervalSec) > 0 ? Number(payload.intervalSec) : 5,
    telegramChat: String(payload.telegramChat || "").trim(),
    reportEveryHours: Number(payload.reportEveryHours) > 0 ? Number(payload.reportEveryHours) : 6,
    thresholds: { ...DEFAULT_THRESHOLDS, ...(payload.thresholds || {}) }
  };

  if (mongoConnected) {
    await DeviceConfig.findOneAndUpdate(
      { device_id: deviceId },
      { $set: next },
      { upsert: true, new: true }
    );
  }
  memoryStore.configs.set(deviceId, next);
  return next;
}

async function getHistoryByDevice(deviceId, limit = 60) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 60));
  if (mongoConnected) {
    const rows = await Telemetry.find({ device_id: deviceId })
      .sort({ timestamp: -1 })
      .limit(safeLimit)
      .lean();
    return rows.reverse();
  }
  const arr = memoryStore.telemetry.get(deviceId) || [];
  return arr.slice(-safeLimit);
}

async function insertTelemetryRecords(deviceId, records) {
  const cleanDocs = records
    .map((r) => ({
      device_id: String(r.device_id || deviceId).trim(),
      timestamp: r.timestamp ? new Date(r.timestamp) : new Date(),
      temp_c: Number(r.temp_c),
      ph: Number(r.ph),
      tds_ppm: Number(r.tds_ppm),
      turbidity_ntu: Number(r.turbidity_ntu)
    }))
    .filter(
      (d) =>
        !Number.isNaN(d.temp_c) &&
        !Number.isNaN(d.ph) &&
        !Number.isNaN(d.tds_ppm) &&
        !Number.isNaN(d.turbidity_ntu)
    );

  if (!cleanDocs.length) return [];

  if (mongoConnected) {
    await Telemetry.insertMany(cleanDocs);
  } else {
    const prev = memoryStore.telemetry.get(deviceId) || [];
    memoryStore.telemetry.set(deviceId, [...prev, ...cleanDocs].slice(-500));
  }
  return cleanDocs;
}

// 1. Health check
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, mongoConnected, time: new Date().toISOString() });
});

// 2. Lấy dữ liệu cảm biến
app.get("/api/telemetry", async (req, res) => {
  try {
    const deviceId = String(req.query.device_id || "PHAO_01").trim();
    const limit = Number(req.query.limit || 60);
    const data = await getHistoryByDevice(deviceId, limit);
    res.json({ ok: true, data });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// 3. Nhận dữ liệu từ ESP32
app.post("/api/telemetry", async (req, res) => {
  try {
    if (DEVICE_API_KEY) {
      const incomingKey = String(req.headers["x-api-key"] || req.body?.api_key || "").trim();
      if (incomingKey !== DEVICE_API_KEY) {
        return res.status(401).json({ ok: false, message: "Sai DEVICE_API_KEY" });
      }
    }

    const deviceId = String(req.body?.device_id || "PHAO_01").trim();
    const inserted = await insertTelemetryRecords(deviceId, [req.body]);
    if (!inserted.length) {
      return res.status(400).json({ ok: false, message: "Dữ liệu cảm biến không hợp lệ" });
    }

    const latest = inserted[0];
    const config = await getConfigByDevice(deviceId);
    const evaluation = evaluateThresholds(latest, config.thresholds);

    if (evaluation.level === "danger" && config.telegramChat) {
      const alertText = formatAlertTelegram(deviceId, latest, evaluation);
      sendTelegramMessage(config.telegramChat, alertText).catch((e) =>
        console.error("[Telegram Alert]", e.message)
      );
    }

    res.json({ ok: true, data: latest, evaluation });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// 4. Import hàng loạt (Excel / JSON / XML từ Web)
app.post("/api/telemetry/bulk", async (req, res) => {
  try {
    const deviceId = String(req.body?.device_id || "PHAO_01").trim();
    const rows = Array.isArray(req.body?.records)
      ? req.body.records
      : Array.isArray(req.body?.data)
        ? req.body.data
        : [];
    const inserted = await insertTelemetryRecords(deviceId, rows);
    res.json({ ok: true, insertedCount: inserted.length });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// 5. Lấy & Lưu cấu hình thiết bị
app.get("/api/config", async (req, res) => {
  try {
    const deviceId = String(req.query.device_id || "PHAO_01").trim();
    const config = await getConfigByDevice(deviceId);
    res.json({ ok: true, data: config });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.post("/api/config", async (req, res) => {
  try {
    const saved = await saveConfigByDevice(req.body || {});
    res.json({ ok: true, data: saved });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

// 6. Chẩn đoán Gemini AI
app.get("/api/ai/diagnose", async (req, res) => {
  try {
    const deviceId = String(req.query.device_id || "PHAO_01").trim();
    const [config, history] = await Promise.all([
      getConfigByDevice(deviceId),
      getHistoryByDevice(deviceId, 12)
    ]);
    const diagnosis = await diagnoseWithGemini({ deviceId, history, config });
    res.json({ ok: true, data: diagnosis });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message || "Lỗi chẩn đoán Gemini AI" });
  }
});

// 7. Gửi Báo cáo / Cảnh báo / Chẩn đoán lên Telegram
app.post("/api/telegram/alert", async (req, res) => {
  try {
    const deviceId = String(req.body?.device_id || "PHAO_01").trim();
    const type = String(req.body?.type || "alert").trim().toLowerCase();
    const [config, history] = await Promise.all([
      getConfigByDevice(deviceId),
      getHistoryByDevice(deviceId, 20)
    ]);

    const latest = history[history.length - 1] || null;
    const evaluation = latest
      ? evaluateThresholds(latest, config.thresholds)
      : { level: "normal", alerts: [], warnings: [] };

    if (type === "diagnosis") {
      const diagnosis =
        req.body?.diagnosis && typeof req.body.diagnosis === "object"
          ? req.body.diagnosis
          : await diagnoseWithGemini({ deviceId, history: history.slice(-12), config });
      const text = formatDiagnosisTelegram(deviceId, diagnosis, latest);
      const sent = await sendTelegramMessage(config.telegramChat, text);
      return res.json({ ok: true, sent, diagnosis });
    }

    if (type === "report") {
      const text = formatReportTelegram(deviceId, latest, history.length, evaluation);
      const sent = await sendTelegramMessage(config.telegramChat, text);
      return res.json({ ok: true, sent });
    }

    if (!latest) {
      return res.status(400).json({ ok: false, message: "Chưa có dữ liệu cảm biến để gửi cảnh báo" });
    }
    const text = formatAlertTelegram(deviceId, latest, evaluation);
    const sent = await sendTelegramMessage(config.telegramChat, text);
    return res.json({ ok: true, sent });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message || "Lỗi gửi Telegram" });
  }
});

// Trả về JSON 404 chuẩn nếu gọi sai đường dẫn API
app.use("/api", (req, res) => {
  res.status(404).json({ ok: false, message: `Không tìm thấy đường dẫn ${req.method} ${req.originalUrl}` });
});

await connectMongo();
app.listen(PORT, () => {
  console.log(`[Server] Phao Nuoc Backend đang chạy tại http://localhost:${PORT}`);
});