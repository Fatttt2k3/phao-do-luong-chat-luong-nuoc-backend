import { Router } from "express";
import {
  evaluateThresholds,
  sendTelegramMessage,
  formatAlertTelegram,
  formatReportTelegram,
  formatDiagnosisTelegram,
  diagnoseWithGemini
} from "../services/aiTelegram.js";

const router = Router();

// Thay thế getDeviceState(deviceId) bằng hàm đọc config + history từ MongoDB / store của dự án bạn
router.post("/alert", async (req, res) => {
  try {
    const deviceId = String(req.body?.device_id || "PHAO_01").trim();
    const type = String(req.body?.type || "alert").trim().toLowerCase();
    const { config, history } = await getDeviceState(deviceId);
    const recent = (history || []).slice(-20);
    const latest = recent[recent.length - 1] || null;
    const evaluation = latest
      ? evaluateThresholds(latest, config?.thresholds)
      : { level: "normal", alerts: [], warnings: [] };

    if (type === "diagnosis") {
      const diagnosis =
        req.body?.diagnosis && typeof req.body.diagnosis === "object"
          ? req.body.diagnosis
          : await diagnoseWithGemini({ deviceId, history: recent, config });
      const text = formatDiagnosisTelegram(deviceId, diagnosis, latest);
      const sent = await sendTelegramMessage(config?.telegramChat, text);
      return res.json({ ok: true, sent, diagnosis });
    }

    if (type === "report") {
      const text = formatReportTelegram(deviceId, latest, recent.length, evaluation);
      const sent = await sendTelegramMessage(config?.telegramChat, text);
      return res.json({ ok: true, sent });
    }

    if (!latest) {
      return res.status(400).json({ ok: false, message: "Chưa có dữ liệu cảm biến để gửi cảnh báo" });
    }
    const text = formatAlertTelegram(deviceId, latest, evaluation);
    const sent = await sendTelegramMessage(config?.telegramChat, text);
    return res.json({ ok: true, sent });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message || "Lỗi xử lý Telegram" });
  }
});


async function clearTelemetryByDevice(deviceId) {
    if (mongoConnected) {
      const result = await Telemetry.deleteMany({ device_id: deviceId });
      memoryStore.telemetry.delete(deviceId);
      return Number(result.deletedCount || 0);
    }
    const prev = memoryStore.telemetry.get(deviceId) || [];
    memoryStore.telemetry.delete(deviceId);
    return prev.length;
  }
  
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

export default router;