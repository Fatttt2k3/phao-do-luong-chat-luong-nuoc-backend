const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI || "";
const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-in-production";

// =========================================================================
// 1. KẾT NỐI MONGODB ATLAS (tái sử dụng connection cho Vercel Serverless)
// =========================================================================
let cachedDb = null;
async function connectDB() {
  if (cachedDb && mongoose.connection.readyState === 1) return cachedDb;
  if (!MONGODB_URI) throw new Error("Thiếu biến môi trường MONGODB_URI");
  cachedDb = await mongoose.connect(MONGODB_URI, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 8000,
  });
  return cachedDb;
}

// =========================================================================
// 2. SCHEMAS & MODELS
// =========================================================================
const userSchema = new mongoose.Schema(
  {
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
    fullName: { type: String, required: true, trim: true },
    email: { type: String, trim: true, default: "" },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ["admin", "operator", "viewer"], default: "viewer" },
    assignedDevices: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

const thresholdItemSchema = new mongoose.Schema(
  { min: { type: Number, required: true }, max: { type: Number, required: true } },
  { _id: false }
);

const deviceSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true, trim: true, uppercase: true },
    pondName: { type: String, required: true, trim: true },
    areaCode: { type: String, default: "KHU_A", trim: true },
    intervalSec: { type: Number, default: 5, min: 5, max: 3600 },
    telegramChat: { type: String, default: "" },
    reportEveryHours: { type: Number, default: 6, min: 1, max: 24 },
    thresholds: {
      temp_c: { type: thresholdItemSchema, default: () => ({ min: 25, max: 32 }) },
      ph: { type: thresholdItemSchema, default: () => ({ min: 6.5, max: 8.5 }) },
      tds_ppm: { type: thresholdItemSchema, default: () => ({ min: 100, max: 1000 }) },
      turbidity_ntu: { type: thresholdItemSchema, default: () => ({ min: 0, max: 50 }) },
    },
    lastSeenAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const telemetrySchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, index: true, uppercase: true, trim: true },
    timestamp: { type: Date, required: true, default: Date.now, index: true },
    temp_c: { type: Number, required: true },
    ph: { type: Number, required: true },
    tds_ppm: { type: Number, required: true },
    turbidity_ntu: { type: Number, required: true },
    net_bytes_tx: { type: Number, default: 0 },
    net_bytes_rx: { type: Number, default: 0 },
  },
  { versionKey: false }
);
telemetrySchema.index({ device_id: 1, timestamp: -1 });

const simPlanSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true, uppercase: true, trim: true },
    phone: { type: String, default: "", trim: true },
    carrier: { type: String, default: "Viettel", trim: true },
    planName: { type: String, default: "IOT60", trim: true },
    quotaMb: { type: Number, default: 6000, min: 1 },
    usedMb: { type: Number, default: 0, min: 0 },
    warnPct: { type: Number, default: 80, min: 10, max: 99 },
    resetDay: { type: Number, default: 1, min: 1, max: 28 },
    cycleStartAt: { type: Date, default: Date.now },
    lastSyncedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

const simUsageLogSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, index: true, uppercase: true },
    phone: { type: String, default: "" },
    deltaMb: { type: Number, required: true },
    totalUsedMb: { type: Number, required: true },
    source: { type: String, enum: ["modem_4g", "telemetry_est", "manual", "reset"], default: "manual" },
    recordedAt: { type: Date, default: Date.now, index: true },
  },
  { versionKey: false }
);

const User = mongoose.models.User || mongoose.model("User", userSchema);
const Device = mongoose.models.Device || mongoose.model("Device", deviceSchema);
const Telemetry = mongoose.models.Telemetry || mongoose.model("Telemetry", telemetrySchema);
const SimPlan = mongoose.models.SimPlan || mongoose.model("SimPlan", simPlanSchema);
const SimUsageLog = mongoose.models.SimUsageLog || mongoose.model("SimUsageLog", simUsageLogSchema);

// =========================================================================
// 3. MIDDLEWARE XÁC THỰC & PHÂN QUYỀN (RBAC)
// =========================================================================
function signToken(user) {
  return jwt.sign(
    {
      sub: String(user._id),
      username: user.username,
      role: user.role,
      assignedDevices: user.assignedDevices || [],
    },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function authRequired(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) {
    return res.status(401).json({ ok: false, message: "Thiếu token đăng nhập (Bearer token)." });
  }
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ ok: false, message: "Token không hợp lệ hoặc đã hết hạn." });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ ok: false, message: "Bạn không có quyền thực hiện thao tác này." });
    }
    return next();
  };
}

function canAccessDevice(user, deviceId) {
  if (!user) return false;
  if (user.role === "admin") return true;
  const target = String(deviceId || "").toUpperCase();
  return Array.isArray(user.assignedDevices) && user.assignedDevices.map((d) => d.toUpperCase()).includes(target);
}

// Middleware kết nối DB cho mọi request API
app.use("/api", async (_req, res, next) => {
  try {
    await connectDB();
    return next();
  } catch (err) {
    return res.status(500).json({ ok: false, message: `Lỗi kết nối MongoDB: ${err.message}` });
  }
});

// =========================================================================
// 4. API HEALTH CHECK
// =========================================================================
app.get("/api/health", (_req, res) => {
  res.json({ ok: true, service: "water-buoy-multi-pond-api", timestamp: new Date().toISOString() });
});

// =========================================================================
// 5. AUTH: ĐĂNG NHẬP / THÔNG TIN USER
// =========================================================================
app.post("/api/auth/login", async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ ok: false, message: "Vui lòng nhập username và password." });
  }
  const user = await User.findOne({ username: String(username).trim().toLowerCase(), isActive: true });
  if (!user) {
    return res.status(401).json({ ok: false, message: "Sai tài khoản hoặc tài khoản đã bị khóa." });
  }
  const match = await bcrypt.compare(String(password), user.passwordHash);
  if (!match) {
    return res.status(401).json({ ok: false, message: "Sai mật khẩu." });
  }
  const token = signToken(user);
  return res.json({
    ok: true,
    token,
    user: {
      id: user._id,
      username: user.username,
      fullName: user.fullName,
      email: user.email,
      role: user.role,
      assignedDevices: user.assignedDevices,
    },
  });
});

app.get("/api/auth/me", authRequired, async (req, res) => {
  const user = await User.findById(req.user.sub).select("-passwordHash").lean();
  if (!user) return res.status(404).json({ ok: false, message: "Không tìm thấy người dùng." });
  return res.json({ ok: true, user });
});

// =========================================================================
// 6. QUẢN TRỊ NGƯỜI DÙNG (Chỉ Admin)
// =========================================================================
app.get("/api/users", authRequired, requireRole("admin"), async (_req, res) => {
  const users = await User.find().select("-passwordHash").sort({ createdAt: -1 }).lean();
  res.json({ ok: true, data: users });
});

app.post("/api/users", authRequired, requireRole("admin"), async (req, res) => {
  const { username, fullName, email, password, role, assignedDevices } = req.body || {};
  if (!username || !fullName || !password) {
    return res.status(400).json({ ok: false, message: "Thiếu username, fullName hoặc password." });
  }
  const normalizedUser = String(username).trim().toLowerCase();
  const exists = await User.findOne({ username: normalizedUser });
  if (exists) {
    return res.status(409).json({ ok: false, message: "Tên đăng nhập đã tồn tại." });
  }
  const passwordHash = await bcrypt.hash(String(password), 10);
  const created = await User.create({
    username: normalizedUser,
    fullName: String(fullName).trim(),
    email: String(email || "").trim(),
    passwordHash,
    role: ["admin", "operator", "viewer"].includes(role) ? role : "viewer",
    assignedDevices: Array.isArray(assignedDevices) ? assignedDevices.map((d) => String(d).toUpperCase().trim()) : [],
  });
  return res.status(201).json({
    ok: true,
    data: {
      id: created._id,
      username: created.username,
      fullName: created.fullName,
      role: created.role,
      assignedDevices: created.assignedDevices,
    },
  });
});

app.patch("/api/users/:id", authRequired, requireRole("admin"), async (req, res) => {
  const { fullName, role, assignedDevices, isActive, password } = req.body || {};
  const update = {};
  if (typeof fullName === "string") update.fullName = fullName.trim();
  if (["admin", "operator", "viewer"].includes(role)) update.role = role;
  if (Array.isArray(assignedDevices)) update.assignedDevices = assignedDevices.map((d) => String(d).toUpperCase().trim());
  if (typeof isActive === "boolean") update.isActive = isActive;
  if (password && String(password).length >= 6) update.passwordHash = await bcrypt.hash(String(password), 10);

  const updated = await User.findByIdAndUpdate(req.params.id, update, { new: true }).select("-passwordHash").lean();
  if (!updated) return res.status(404).json({ ok: false, message: "Không tìm thấy người dùng." });
  return res.json({ ok: true, data: updated });
});

// =========================================================================
// 7. ĐA THIẾT BỊ / ĐA AO & CẤU HÌNH
// =========================================================================
app.get("/api/devices", authRequired, async (req, res) => {
  const query = req.user.role === "admin"
    ? {}
    : { device_id: { $in: (req.user.assignedDevices || []).map((d) => d.toUpperCase()) } };
  const devices = await Device.find(query).sort({ device_id: 1 }).lean();
  res.json({ ok: true, data: devices });
});

app.post("/api/devices", authRequired, requireRole("admin"), async (req, res) => {
  const { device_id, pondName, areaCode, intervalSec, thresholds } = req.body || {};
  if (!device_id || !pondName) {
    return res.status(400).json({ ok: false, message: "Thiếu device_id hoặc pondName." });
  }
  const id = String(device_id).toUpperCase().trim();
  const device = await Device.findOneAndUpdate(
    { device_id: id },
    {
      $setOnInsert: { device_id: id },
      $set: {
        pondName: String(pondName).trim(),
        areaCode: String(areaCode || "KHU_A").trim(),
        intervalSec: Number(intervalSec || 5),
        ...(thresholds ? { thresholds } : {}),
      },
    },
    { upsert: true, new: true }
  ).lean();

  // Tự tạo bản ghi SIM mặc định nếu chưa có
  await SimPlan.updateOne({ device_id: id }, { $setOnInsert: { device_id: id } }, { upsert: true });

  res.status(201).json({ ok: true, data: device });
});

// Tổng quan đa ao kèm mẫu đo mới nhất + dung lượng SIM
app.get("/api/devices/overview", authRequired, async (req, res) => {
  const query = req.user.role === "admin"
    ? {}
    : { device_id: { $in: (req.user.assignedDevices || []).map((d) => d.toUpperCase()) } };
  const devices = await Device.find(query).sort({ device_id: 1 }).lean();

  const overview = await Promise.all(
    devices.map(async (dev) => {
      const [latest, sim] = await Promise.all([
        Telemetry.findOne({ device_id: dev.device_id }).sort({ timestamp: -1 }).lean(),
        SimPlan.findOne({ device_id: dev.device_id }).lean(),
      ]);
      const isOnline = dev.lastSeenAt
        ? Date.now() - new Date(dev.lastSeenAt).getTime() <= Math.max(60, dev.intervalSec * 6) * 1000
        : false;
      return {
        ...dev,
        status: isOnline ? "online" : "offline",
        latest,
        sim: sim || null,
      };
    })
  );

  res.json({ ok: true, data: overview });
});

// Tương thích endpoint cũ /api/config
app.get("/api/config", async (req, res) => {
  const deviceId = String(req.query.device_id || "PHAO_01").toUpperCase().trim();
  const device = await Device.findOne({ device_id: deviceId }).lean();
  if (!device) return res.json({ ok: true, data: null });
  return res.json({ ok: true, data: device });
});

app.put("/api/config", async (req, res) => {
  const { device_id, pondName, intervalSec, telegramChat, reportEveryHours, thresholds } = req.body || {};
  if (!device_id) return res.status(400).json({ ok: false, message: "Thiếu device_id." });
  const id = String(device_id).toUpperCase().trim();
  const update = {};
  if (typeof pondName === "string" && pondName.trim()) update.pondName = pondName.trim();
  if (typeof intervalSec === "number" && intervalSec >= 5) update.intervalSec = intervalSec;
  if (typeof telegramChat === "string") update.telegramChat = telegramChat.trim();
  if (typeof reportEveryHours === "number") update.reportEveryHours = reportEveryHours;
  if (thresholds && typeof thresholds === "object") update.thresholds = thresholds;

  const saved = await Device.findOneAndUpdate(
    { device_id: id },
    { $setOnInsert: { device_id: id, pondName: pondName || id }, $set: update },
    { upsert: true, new: true }
  ).lean();
  return res.json({ ok: true, data: saved });
});

// =========================================================================
// 8. TELEMETRY (tự cập nhật lastSeenAt & cộng dồn dung lượng SIM 4G)
// =========================================================================
app.get("/api/telemetry", async (req, res) => {
  const deviceId = String(req.query.device_id || "PHAO_01").toUpperCase().trim();
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 200)));
  const rows = await Telemetry.find({ device_id: deviceId })
    .sort({ timestamp: -1 })
    .limit(limit)
    .lean();
  res.json({ ok: true, data: rows.reverse() });
});

app.post("/api/telemetry", async (req, res) => {
  const { device_id, timestamp, temp_c, ph, tds_ppm, turbidity_ntu, net_bytes_tx, net_bytes_rx } = req.body || {};
  if (!device_id) return res.status(400).json({ ok: false, message: "Thiếu device_id." });

  const id = String(device_id).toUpperCase().trim();
  const ts = timestamp ? new Date(timestamp) : new Date();
  const doc = await Telemetry.create({
    device_id: id,
    timestamp: Number.isNaN(ts.getTime()) ? new Date() : ts,
    temp_c: Number(temp_c),
    ph: Number(ph),
    tds_ppm: Number(tds_ppm),
    turbidity_ntu: Number(turbidity_ntu),
    net_bytes_tx: Number(net_bytes_tx || 0),
    net_bytes_rx: Number(net_bytes_rx || 0),
  });

  // Cập nhật lastSeenAt cho thiết bị
  await Device.updateOne(
    { device_id: id },
    { $set: { lastSeenAt: new Date() }, $setOnInsert: { pondName: id } },
    { upsert: true }
  );

  // Cộng dồn lưu lượng SIM 4G (từ modem gửi lên hoặc ước lượng payload)
  const measuredBytes = Number(net_bytes_tx || 0) + Number(net_bytes_rx || 0);
  const deltaMb = measuredBytes > 0 ? measuredBytes / (1024 * 1024) : 0.004; // ~4KB ước lượng HTTP+TLS
  const sim = await SimPlan.findOneAndUpdate(
    { device_id: id },
    { $inc: { usedMb: deltaMb }, $set: { lastSyncedAt: new Date() }, $setOnInsert: { device_id: id } },
    { upsert: true, new: true }
  ).lean();

  if (measuredBytes > 0) {
    await SimUsageLog.create({
      device_id: id,
      phone: sim.phone || "",
      deltaMb: Number(deltaMb.toFixed(4)),
      totalUsedMb: Number((sim.usedMb || 0).toFixed(4)),
      source: "modem_4g",
    });
  }

  return res.status(201).json({ ok: true, data: doc });
});

app.delete("/api/telemetry", authRequired, requireRole("admin", "operator"), async (req, res) => {
  const deviceId = String(req.query.device_id || "").toUpperCase().trim();
  if (!deviceId) return res.status(400).json({ ok: false, message: "Thiếu device_id." });
  if (!canAccessDevice(req.user, deviceId)) {
    return res.status(403).json({ ok: false, message: "Bạn không có quyền xóa dữ liệu của thiết bị này." });
  }
  const result = await Telemetry.deleteMany({ device_id: deviceId });
  return res.json({ ok: true, deletedCount: result.deletedCount || 0 });
});

// =========================================================================
// 9. QUẢN LÝ SIM 4G & DUNG LƯỢNG GÓI CƯỚC
// =========================================================================
app.get("/api/sim", async (req, res) => {
  const deviceId = req.query.device_id ? String(req.query.device_id).toUpperCase().trim() : null;
  if (deviceId) {
    const sim = await SimPlan.findOne({ device_id: deviceId }).lean();
    return res.json({ ok: true, data: sim });
  }
  const sims = await SimPlan.find().sort({ device_id: 1 }).lean();
  return res.json({ ok: true, data: sims });
});

app.put("/api/sim", async (req, res) => {
  const { device_id, phone, carrier, planName, quotaMb, usedMb, warnPct, resetDay } = req.body || {};
  if (!device_id) return res.status(400).json({ ok: false, message: "Thiếu device_id." });
  const id = String(device_id).toUpperCase().trim();
  const update = { lastSyncedAt: new Date() };
  if (typeof phone === "string") update.phone = phone.trim();
  if (typeof carrier === "string") update.carrier = carrier.trim();
  if (typeof planName === "string") update.planName = planName.trim();
  if (typeof quotaMb === "number" && quotaMb > 0) update.quotaMb = quotaMb;
  if (typeof usedMb === "number" && usedMb >= 0) update.usedMb = usedMb;
  if (typeof warnPct === "number") update.warnPct = Math.min(99, Math.max(10, warnPct));
  if (typeof resetDay === "number") update.resetDay = Math.min(28, Math.max(1, resetDay));

  const sim = await SimPlan.findOneAndUpdate(
    { device_id: id },
    { $setOnInsert: { device_id: id }, $set: update },
    { upsert: true, new: true }
  ).lean();
  return res.json({ ok: true, data: sim });
});

app.post("/api/sim/usage", async (req, res) => {
  const { device_id, deltaMb, source } = req.body || {};
  if (!device_id || typeof deltaMb !== "number" || deltaMb < 0) {
    return res.status(400).json({ ok: false, message: "Thiếu device_id hoặc deltaMb không hợp lệ." });
  }
  const id = String(device_id).toUpperCase().trim();
  const sim = await SimPlan.findOneAndUpdate(
    { device_id: id },
    { $inc: { usedMb: deltaMb }, $set: { lastSyncedAt: new Date() }, $setOnInsert: { device_id: id } },
    { upsert: true, new: true }
  ).lean();

  await SimUsageLog.create({
    device_id: id,
    phone: sim.phone || "",
    deltaMb: Number(deltaMb.toFixed(4)),
    totalUsedMb: Number((sim.usedMb || 0).toFixed(4)),
    source: ["modem_4g", "telemetry_est", "manual"].includes(source) ? source : "manual",
  });

  return res.json({ ok: true, data: sim });
});

app.post("/api/sim/reset", async (req, res) => {
  const { device_id } = req.body || {};
  if (!device_id) return res.status(400).json({ ok: false, message: "Thiếu device_id." });
  const id = String(device_id).toUpperCase().trim();
  const sim = await SimPlan.findOneAndUpdate(
    { device_id: id },
    { $set: { usedMb: 0, cycleStartAt: new Date(), lastSyncedAt: new Date() } },
    { upsert: true, new: true }
  ).lean();

  await SimUsageLog.create({
    device_id: id,
    phone: sim.phone || "",
    deltaMb: 0,
    totalUsedMb: 0,
    source: "reset",
  });

  return res.json({ ok: true, data: sim });
});

// =========================================================================
// 10. KHỞI CHẠY (Local & Vercel Serverless)
// =========================================================================
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Water Buoy Multi-Pond API running on http://localhost:${PORT}`);
  });
}

module.exports = app;
