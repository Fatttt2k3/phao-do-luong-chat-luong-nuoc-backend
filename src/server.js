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
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TELEGRAM_DEFAULT_CHAT_ID = process.env.TELEGRAM_DEFAULT_CHAT_ID || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 10;
const ALERT_COOLDOWN_MS = 20 * 60 * 1000;

// =========================================================================
// 1. KẾT NỐI MONGODB ATLAS (tái sử dụng connection cho Vercel Serverless)
// =========================================================================
let cachedDb = null;
let backfillDone = false;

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
    failedLoginAttempts: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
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
    isLocked: { type: Boolean, default: false },
    lastAutoAlertAt: { type: Date, default: null },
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

// Sổ lịch sử mã phao vĩnh viễn: KHÔNG BAO GIỜ tái sử dụng mã đã từng tạo
const deviceCodeRegistrySchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true, uppercase: true, trim: true },
    seq: { type: Number, required: true, index: true },
    status: { type: String, enum: ["active", "deleted"], default: "active" },
    createdAt: { type: Date, default: Date.now },
    deletedAt: { type: Date, default: null },
  },
  { versionKey: false }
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
const DeviceCodeRegistry =
  mongoose.models.DeviceCodeRegistry || mongoose.model("DeviceCodeRegistry", deviceCodeRegistrySchema);
const Telemetry = mongoose.models.Telemetry || mongoose.model("Telemetry", telemetrySchema);
const SimPlan = mongoose.models.SimPlan || mongoose.model("SimPlan", simPlanSchema);
const SimUsageLog = mongoose.models.SimUsageLog || mongoose.model("SimUsageLog", simUsageLogSchema);

// Đồng bộ ngược các mã phao cũ đang có trong devices vào sổ vĩnh viễn
async function backfillDeviceCodeRegistry() {
  if (backfillDone) return;
  const devices = await Device.find({}, { device_id: 1 }).lean();
  for (const d of devices) {
    const id = String(d.device_id || "").toUpperCase().trim();
    if (!id) continue;
    const m = /^PHAO0*(\d+)$/i.exec(id);
    const seq = m ? Number(m[1]) : 0;
    await DeviceCodeRegistry.updateOne(
      { device_id: id },
      { $setOnInsert: { device_id: id, seq, status: "active", createdAt: new Date() } },
      { upsert: true }
    );
  }
  backfillDone = true;
}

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

function requireDeviceAccess(paramName = "device_id") {
  return (req, res, next) => {
    const rawId =
      req.params?.[paramName] ??
      req.query?.[paramName] ??
      req.body?.[paramName] ??
      "";
    const deviceId = String(rawId || "").toUpperCase().trim();
    if (!deviceId) {
      return res.status(400).json({ ok: false, message: "Thiếu device_id." });
    }
    if (!canAccessDevice(req.user, deviceId)) {
      return res.status(403).json({ ok: false, message: "Bạn không có quyền truy cập thiết bị này." });
    }
    return next();
  };
}

app.use("/api", async (_req, res, next) => {
  try {
    await connectDB();
    await backfillDeviceCodeRegistry();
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
// 5. AUTH: ĐĂNG NHẬP & ĐỔI MẬT KHẨU CÁ NHÂN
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

  const isAdmin = user.role === "admin";
  if (!isAdmin && user.lockUntil && new Date(user.lockUntil).getTime() > Date.now()) {
    const minsLeft = Math.ceil((new Date(user.lockUntil).getTime() - Date.now()) / 60000);
    return res.status(423).json({
      ok: false,
      message: `Tài khoản tạm khóa do nhập sai nhiều lần. Vui lòng thử lại sau ${minsLeft} phút.`,
    });
  }

  const match = await bcrypt.compare(String(password), user.passwordHash);
  if (!match) {
    if (isAdmin) {
      return res.status(401).json({ ok: false, message: "Sai mật khẩu." });
    }
    user.failedLoginAttempts = Number(user.failedLoginAttempts || 0) + 1;
    if (user.failedLoginAttempts >= MAX_FAILED_LOGINS) {
      user.lockUntil = new Date(Date.now() + LOCK_MINUTES * 60 * 1000);
      await user.save();
      return res.status(423).json({
        ok: false,
        message: `Nhập sai ${MAX_FAILED_LOGINS} lần liên tiếp. Tài khoản bị khóa tạm ${LOCK_MINUTES} phút.`,
      });
    }
    await user.save();
    return res.status(401).json({
      ok: false,
      message: `Sai mật khẩu (${user.failedLoginAttempts}/${MAX_FAILED_LOGINS}).`,
    });
  }

  if (user.failedLoginAttempts > 0 || user.lockUntil) {
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    await user.save();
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

app.post("/api/auth/change-password", authRequired, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ ok: false, message: "Vui lòng nhập mật khẩu hiện tại và mật khẩu mới." });
  }
  if (String(newPassword).length < 6) {
    return res.status(400).json({ ok: false, message: "Mật khẩu mới phải có tối thiểu 6 ký tự." });
  }
  if (String(currentPassword) === String(newPassword)) {
    return res.status(400).json({ ok: false, message: "Mật khẩu mới phải khác mật khẩu hiện tại." });
  }

  const user = await User.findById(req.user.sub);
  if (!user || !user.isActive) {
    return res.status(404).json({ ok: false, message: "Không tìm thấy tài khoản hoặc tài khoản đã bị khóa." });
  }

  const match = await bcrypt.compare(String(currentPassword), user.passwordHash);
  if (!match) {
    return res.status(401).json({ ok: false, message: "Mật khẩu hiện tại không đúng." });
  }

  user.passwordHash = await bcrypt.hash(String(newPassword), 10);
  await user.save();
  return res.json({ ok: true, message: "Đổi mật khẩu thành công." });
});

// =========================================================================
// 6. QUẢN TRỊ NGƯỜI DÙNG (CRUD ĐẦY ĐỦ - Chỉ Admin)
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
    assignedDevices: Array.isArray(assignedDevices) ? assignedDevices.map((d) => String(d).toUpperCase().trim()).filter(Boolean) : [],
  });
  return res.status(201).json({
    ok: true,
    data: {
      id: created._id,
      _id: created._id,
      username: created.username,
      fullName: created.fullName,
      email: created.email,
      role: created.role,
      assignedDevices: created.assignedDevices,
      isActive: created.isActive,
    },
  });
});

app.patch("/api/users/:id", authRequired, requireRole("admin"), async (req, res) => {
  const { fullName, email, role, assignedDevices, isActive, password, unlock } = req.body || {};
  const target = await User.findById(req.params.id);
  if (!target) return res.status(404).json({ ok: false, message: "Không tìm thấy người dùng." });

  if (target.role === "admin" && ((role && role !== "admin") || isActive === false)) {
    const adminCount = await User.countDocuments({ role: "admin", isActive: true });
    if (adminCount <= 1) {
      return res.status(400).json({ ok: false, message: "Không thể hạ quyền hoặc khóa tài khoản Admin cuối cùng." });
    }
  }

  if (typeof fullName === "string" && fullName.trim()) target.fullName = fullName.trim();
  if (typeof email === "string") target.email = email.trim();
  if (["admin", "operator", "viewer"].includes(role)) target.role = role;
  if (Array.isArray(assignedDevices)) {
    target.assignedDevices = assignedDevices.map((d) => String(d).toUpperCase().trim()).filter(Boolean);
  }
  if (typeof isActive === "boolean") target.isActive = isActive;
  if (password && String(password).length >= 6) target.passwordHash = await bcrypt.hash(String(password), 10);
  if (unlock) {
    target.failedLoginAttempts = 0;
    target.lockUntil = null;
  }

  await target.save();
  const safe = target.toObject();
  delete safe.passwordHash;
  return res.json({ ok: true, data: safe });
});

app.delete("/api/users/:id", authRequired, requireRole("admin"), async (req, res) => {
  const targetId = String(req.params.id || "");
  if (targetId === String(req.user.sub)) {
    return res.status(400).json({ ok: false, message: "Không thể tự xóa chính tài khoản đang đăng nhập." });
  }
  const target = await User.findById(targetId);
  if (!target) return res.status(404).json({ ok: false, message: "Không tìm thấy người dùng." });

  if (target.role === "admin") {
    const adminCount = await User.countDocuments({ role: "admin", isActive: true });
    if (adminCount <= 1) {
      return res.status(400).json({ ok: false, message: "Không thể xóa tài khoản Admin cuối cùng." });
    }
  }

  await User.deleteOne({ _id: target._id });
  return res.json({ ok: true, deletedId: targetId });
});

// =========================================================================
// 7. ĐA THIẾT BỊ / ĐA AO (CRUD + MÃ PHAO TỰ SINH KHÔNG TÁI SỬ DỤNG)
// =========================================================================
app.get("/api/devices/next-code", authRequired, requireRole("admin"), async (_req, res) => {
  const [lastReg, allDevices] = await Promise.all([
    DeviceCodeRegistry.findOne().sort({ seq: -1 }).lean(),
    Device.find({}, { device_id: 1 }).lean(),
  ]);
  let maxSeq = Number(lastReg?.seq || 0);
  for (const d of allDevices) {
    const m = /^PHAO0*(\d+)$/i.exec(String(d.device_id || ""));
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  const nextSeq = maxSeq + 1;
  const device_id = `PHAO${String(nextSeq).padStart(3, "0")}`;
  return res.json({ ok: true, device_id, seq: nextSeq });
});

app.get("/api/devices", authRequired, async (req, res) => {
  const query = req.user.role === "admin"
    ? {}
    : { device_id: { $in: (req.user.assignedDevices || []).map((d) => d.toUpperCase()) } };
  const devices = await Device.find(query).sort({ device_id: 1 }).lean();
  res.json({ ok: true, data: devices });
});

app.post("/api/devices", authRequired, requireRole("admin"), async (req, res) => {
  const { device_id, pondName, areaCode, intervalSec, telegramChat, reportEveryHours, isLocked, thresholds } = req.body || {};
  if (!device_id || !pondName) {
    return res.status(400).json({ ok: false, message: "Thiếu device_id hoặc pondName." });
  }
  const id = String(device_id).toUpperCase().trim();

  // Chặn tuyệt đối tái sử dụng mã đã từng tạo (kể cả mã đã xóa)
  const [existedRegistry, existedDevice] = await Promise.all([
    DeviceCodeRegistry.findOne({ device_id: id }).lean(),
    Device.findOne({ device_id: id }).lean(),
  ]);
  if (existedRegistry || existedDevice) {
    return res.status(409).json({
      ok: false,
      message: `Mã phao ${id} đã từng được sử dụng. Hệ thống không cho phép tái sử dụng mã.`,
    });
  }

  const seqMatch = /^PHAO0*(\d+)$/i.exec(id);
  const lastReg = await DeviceCodeRegistry.findOne().sort({ seq: -1 }).lean();
  const seq = seqMatch ? Number(seqMatch[1]) : Number(lastReg?.seq || 0) + 1;

  await DeviceCodeRegistry.create({ device_id: id, seq, status: "active", createdAt: new Date() });

  const device = await Device.create({
    device_id: id,
    pondName: String(pondName).trim(),
    areaCode: String(areaCode || "KHU_A").trim(),
    intervalSec: Number(intervalSec || 5),
    ...(typeof telegramChat === "string" ? { telegramChat: telegramChat.trim() } : {}),
    ...(typeof reportEveryHours === "number" ? { reportEveryHours } : {}),
    ...(typeof isLocked === "boolean" ? { isLocked } : {}),
    ...(thresholds ? { thresholds } : {}),
  });

  await SimPlan.updateOne({ device_id: id }, { $setOnInsert: { device_id: id } }, { upsert: true });

  res.status(201).json({ ok: true, data: device });
});

app.patch("/api/devices/:device_id", authRequired, requireRole("admin"), async (req, res) => {
  const id = String(req.params.device_id || "").toUpperCase().trim();
  const { pondName, areaCode, intervalSec, telegramChat, reportEveryHours, isLocked, thresholds } = req.body || {};
  const update = {};
  if (typeof pondName === "string" && pondName.trim()) update.pondName = pondName.trim();
  if (typeof areaCode === "string" && areaCode.trim()) update.areaCode = areaCode.trim();
  if (typeof intervalSec === "number" && intervalSec >= 5) update.intervalSec = intervalSec;
  if (typeof telegramChat === "string") update.telegramChat = telegramChat.trim();
  if (typeof reportEveryHours === "number") update.reportEveryHours = reportEveryHours;
  if (typeof isLocked === "boolean") update.isLocked = isLocked;
  if (thresholds && typeof thresholds === "object") update.thresholds = thresholds;

  const updated = await Device.findOneAndUpdate({ device_id: id }, { $set: update }, { new: true }).lean();
  if (!updated) return res.status(404).json({ ok: false, message: "Không tìm thấy phao/thiết bị." });
  return res.json({ ok: true, data: updated });
});

app.delete("/api/devices/:device_id", authRequired, requireRole("admin"), async (req, res) => {
  const id = String(req.params.device_id || "").toUpperCase().trim();
  const purge = String(req.query.purge || "true").toLowerCase() !== "false";

  const dev = await Device.findOne({ device_id: id });
  if (!dev) return res.status(404).json({ ok: false, message: "Không tìm thấy phao/thiết bị." });
  if (dev.isLocked) {
    return res.status(400).json({ ok: false, message: `Phao ${id} đang bật khóa bảo vệ (isLocked). Hãy mở khóa trước khi xóa.` });
  }

  await Device.deleteOne({ device_id: id });
  await User.updateMany({ assignedDevices: id }, { $pull: { assignedDevices: id } });

  // Giữ nguyên mã trong sổ vĩnh viễn và đánh dấu deleted
  await DeviceCodeRegistry.updateOne(
    { device_id: id },
    { $set: { status: "deleted", deletedAt: new Date() }, $setOnInsert: { seq: 0, createdAt: new Date() } },
    { upsert: true }
  );

  let deletedTelemetry = 0;
  let deletedSim = 0;
  if (purge) {
    const [tRes, sRes] = await Promise.all([
      Telemetry.deleteMany({ device_id: id }),
      SimPlan.deleteOne({ device_id: id }),
      SimUsageLog.deleteMany({ device_id: id }),
    ]);
    deletedTelemetry = tRes.deletedCount || 0;
    deletedSim = sRes.deletedCount || 0;
  }

  return res.json({ ok: true, deletedDeviceId: id, purged: purge, deletedTelemetry, deletedSim });
});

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
      return { ...dev, status: isOnline ? "online" : "offline", latest, sim: sim || null };
    })
  );

  res.json({ ok: true, data: overview });
});

app.get("/api/config", authRequired, requireDeviceAccess("device_id"), async (req, res) => {
  const deviceId = String(req.query.device_id || "").toUpperCase().trim();
  const device = await Device.findOne({ device_id: deviceId }).lean();
  if (!device) return res.json({ ok: true, data: null });
  return res.json({ ok: true, data: device });
});

app.put("/api/config", authRequired, requireRole("admin", "operator"), requireDeviceAccess("device_id"), async (req, res) => {
  const { device_id, pondName, intervalSec, telegramChat, reportEveryHours, thresholds } = req.body || {};
  const id = String(device_id || "").toUpperCase().trim();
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
// 8. TELEMETRY & AUTO ALERT
// =========================================================================
async function maybeSendAutoTelegramAlert(dev, latestDoc) {
  if (!TELEGRAM_BOT_TOKEN || !dev || !latestDoc) return { triggered: false };
  const chatId = (dev.telegramChat || TELEGRAM_DEFAULT_CHAT_ID || "").trim();
  if (!chatId) return { triggered: false };

  const th = dev.thresholds || {};
  const breaches = [];
  for (const [key, label, unit] of [
    ["temp_c", "Nhiệt độ", "°C"],
    ["ph", "Độ pH", "pH"],
    ["tds_ppm", "TDS", "ppm"],
    ["turbidity_ntu", "Độ đục", "NTU"],
  ]) {
    const val = Number(latestDoc[key]);
    const item = th[key];
    if (item && Number.isFinite(val) && (val < item.min || val > item.max)) {
      breaches.push(`${label}: ${val} ${unit} (${item.min}–${item.max})`);
    }
  }
  if (!breaches.length) return { triggered: false };

  const cutoff = new Date(Date.now() - ALERT_COOLDOWN_MS);
  const locked = await Device.findOneAndUpdate(
    {
      device_id: dev.device_id,
      $or: [{ lastAutoAlertAt: null }, { lastAutoAlertAt: { $exists: false } }, { lastAutoAlertAt: { $lte: cutoff } }],
    },
    { $set: { lastAutoAlertAt: new Date() } },
    { new: true }
  );
  if (!locked) return { triggered: false, reason: "cooldown" };

  const text = [
    `🚨 TỰ ĐỘNG CẢNH BÁO — ${dev.pondName || dev.device_id} (${dev.device_id})`,
    `Vượt ngưỡng: ${breaches.join(" | ")}`,
    `Thời gian: ${new Date(latestDoc.timestamp).toLocaleString("vi-VN", { hour12: false })}`,
  ].join("\n");

  await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  return { triggered: true };
}

app.get("/api/telemetry", authRequired, requireDeviceAccess("device_id"), async (req, res) => {
  const deviceId = String(req.query.device_id || "").toUpperCase().trim();
  const limit = Math.min(1000, Math.max(1, Number(req.query.limit || 200)));
  const rows = await Telemetry.find({ device_id: deviceId }).sort({ timestamp: -1 }).limit(limit).lean();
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

  const dev = await Device.findOneAndUpdate(
    { device_id: id },
    { $set: { lastSeenAt: new Date() }, $setOnInsert: { pondName: id } },
    { upsert: true, new: true }
  ).lean();

  const measuredBytes = Number(net_bytes_tx || 0) + Number(net_bytes_rx || 0);
  const deltaMb = measuredBytes > 0 ? measuredBytes / (1024 * 1024) : 0.004;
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

  maybeSendAutoTelegramAlert(dev, doc).catch(() => {});
  return res.status(201).json({ ok: true, data: doc });
});

app.delete("/api/telemetry", authRequired, requireRole("admin", "operator"), requireDeviceAccess("device_id"), async (req, res) => {
  const deviceId = String(req.query.device_id || "").toUpperCase().trim();
  const result = await Telemetry.deleteMany({ device_id: deviceId });
  return res.json({ ok: true, deletedCount: result.deletedCount || 0 });
});

// =========================================================================
// 9. QUẢN LÝ SIM 4G & DUNG LƯỢNG GÓI CƯỚC
// =========================================================================
app.get("/api/sim", authRequired, async (req, res) => {
  const deviceId = req.query.device_id ? String(req.query.device_id).toUpperCase().trim() : null;
  if (deviceId) {
    if (!canAccessDevice(req.user, deviceId)) {
      return res.status(403).json({ ok: false, message: "Bạn không có quyền xem SIM của thiết bị này." });
    }
    const sim = await SimPlan.findOne({ device_id: deviceId }).lean();
    return res.json({ ok: true, data: sim });
  }
  if (req.user.role === "admin") {
    const sims = await SimPlan.find().sort({ device_id: 1 }).lean();
    return res.json({ ok: true, data: sims });
  }
  const allowed = (req.user.assignedDevices || []).map((d) => String(d).toUpperCase());
  const sims = await SimPlan.find({ device_id: { $in: allowed } }).sort({ device_id: 1 }).lean();
  return res.json({ ok: true, data: sims });
});

app.put("/api/sim", authRequired, requireRole("admin", "operator"), requireDeviceAccess("device_id"), async (req, res) => {
  const { device_id, phone, carrier, planName, quotaMb, usedMb, warnPct, resetDay } = req.body || {};
  const id = String(device_id || "").toUpperCase().trim();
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

app.post("/api/sim/usage", authRequired, requireRole("admin", "operator"), requireDeviceAccess("device_id"), async (req, res) => {
  const { device_id, deltaMb, source } = req.body || {};
  if (typeof deltaMb !== "number" || deltaMb < 0) {
    return res.status(400).json({ ok: false, message: "deltaMb không hợp lệ." });
  }
  const id = String(device_id || "").toUpperCase().trim();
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

app.post("/api/sim/reset", authRequired, requireRole("admin", "operator"), requireDeviceAccess("device_id"), async (req, res) => {
  const id = String(req.body?.device_id || "").toUpperCase().trim();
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
// 10. CHẨN ĐOÁN AI & CẢNH BÁO TELEGRAM
// =========================================================================
function buildRuleDiagnosis(dev, rows) {
  const latest = rows[0] || null;
  const thresholds = dev?.thresholds || {
    temp_c: { min: 25, max: 32 },
    ph: { min: 6.5, max: 8.5 },
    tds_ppm: { min: 100, max: 1000 },
    turbidity_ntu: { min: 0, max: 50 },
  };

  if (!latest) {
    return {
      risk_level: "normal",
      summary: `Chưa có dữ liệu cảm biến cho ${dev?.pondName || "thiết bị"}.`,
      diagnosis: "Cần chờ ESP32 gửi mẫu đo hoặc nhập dữ liệu lịch sử.",
      actions: ["Kiểm tra kết nối USB 4G và nguồn phao."],
    };
  }

  const breaches = [];
  const actions = [];
  for (const [key, label, unit] of [
    ["temp_c", "Nhiệt độ", "°C"],
    ["ph", "Độ pH", "pH"],
    ["tds_ppm", "TDS", "ppm"],
    ["turbidity_ntu", "Độ đục", "NTU"],
  ]) {
    const val = Number(latest[key]);
    const th = thresholds[key];
    if (th && (val < th.min || val > th.max)) {
      breaches.push(`${label} (${val} ${unit}, chuẩn ${th.min}–${th.max})`);
      actions.push(`Kiểm tra đầu dò và xử lý ${label} đang ngoài ngưỡng ${th.min}–${th.max} ${unit}.`);
    }
  }

  return {
    risk_level: breaches.length > 0 ? "danger" : "normal",
    summary: `Mẫu mới nhất: ${latest.temp_c}°C, pH ${latest.ph}, TDS ${latest.tds_ppm} ppm, Độ đục ${latest.turbidity_ntu} NTU.`,
    diagnosis: breaches.length ? `Phát hiện vượt ngưỡng tại: ${breaches.join("; ")}.` : "Tất cả thông số nằm trong ngưỡng an toàn.",
    actions: actions.length ? actions : ["Duy trì sục khí và theo dõi chu kỳ đo hiện tại."],
  };
}

app.get("/api/ai/diagnose", authRequired, requireDeviceAccess("device_id"), async (req, res) => {
  const deviceId = String(req.query.device_id || "").toUpperCase().trim();
  const [dev, rows] = await Promise.all([
    Device.findOne({ device_id: deviceId }).lean(),
    Telemetry.find({ device_id: deviceId }).sort({ timestamp: -1 }).limit(15).lean(),
  ]);

  const fallback = buildRuleDiagnosis(dev, rows);
  if (!GEMINI_API_KEY || !rows.length) {
    return res.json({ ok: true, data: fallback });
  }

  try {
    const prompt = [
      `Bạn là chuyên gia quan trắc chất lượng nước ao nuôi tôm. Phân tích thiết bị ${deviceId} (${dev?.pondName || deviceId}).`,
      `Ngưỡng: ${JSON.stringify(dev?.thresholds || {})}`,
      `15 mẫu gần nhất (mới nhất trước): ${JSON.stringify(rows)}`,
      `Trả về JSON thuần (không markdown): {"risk_level":"normal|warning|danger","summary":"...","diagnosis":"...","actions":["..."]}`,
    ].join("\n");

    const gRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json" },
        }),
      }
    );
    const gJson = await gRes.json();
    const rawTxt = gJson?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = JSON.parse(rawTxt);
    return res.json({
      ok: true,
      data: {
        risk_level: ["normal", "warning", "danger"].includes(parsed.risk_level) ? parsed.risk_level : fallback.risk_level,
        summary: parsed.summary || fallback.summary,
        diagnosis: parsed.diagnosis || fallback.diagnosis,
        actions: Array.isArray(parsed.actions) ? parsed.actions : fallback.actions,
      },
    });
  } catch {
    return res.json({ ok: true, data: fallback });
  }
});

app.post("/api/telegram/alert", authRequired, requireDeviceAccess("device_id"), async (req, res) => {
  try {
    const { device_id, type = "report", diagnosis } = req.body || {};
    const id = String(device_id || "").toUpperCase().trim();

    const [dev, rows, sim] = await Promise.all([
      Device.findOne({ device_id: id }).lean(),
      Telemetry.find({ device_id: id }).sort({ timestamp: -1 }).limit(15).lean(),
      SimPlan.findOne({ device_id: id }).lean(),
    ]);

    const latest = rows[0] || null;
    const diagData = diagnosis || (type === "diagnosis" ? buildRuleDiagnosis(dev, rows) : null);
    const chatId = (dev?.telegramChat || TELEGRAM_DEFAULT_CHAT_ID || "").trim();

    const header =
      type === "alert"
        ? `🚨 CẢNH BÁO AO NUÔI — ${dev?.pondName || id} (${id})`
        : type === "diagnosis"
          ? `🤖 CHẨN ĐOÁN AI — ${dev?.pondName || id} (${id})`
          : `📨 BÁO CÁO QUAN TRẮC — ${dev?.pondName || id} (${id})`;

    const lines = [
      header,
      latest ? `🌡 ${latest.temp_c}°C | 🧪 pH ${latest.ph} | 💧 TDS ${latest.tds_ppm} ppm | 🌫 Đục ${latest.turbidity_ntu} NTU` : "Chưa có mẫu đo mới nhất.",
      sim ? `📶 SIM 4G (${sim.planName}): ${Number(sim.usedMb || 0).toFixed(1)}/${sim.quotaMb} MB` : null,
      diagData?.summary ? `📋 ${diagData.summary}` : null,
      diagData?.diagnosis ? `🩺 ${diagData.diagnosis}` : null,
    ].filter(Boolean);

    if (!TELEGRAM_BOT_TOKEN || !chatId) {
      return res.status(200).json({ ok: true, sent: { ok: false, reason: "Thiếu TELEGRAM_BOT_TOKEN hoặc telegramChat" }, diagnosis: diagData });
    }

    const tgRes = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: lines.join("\n") }),
    });
    const tgJson = await tgRes.json().catch(() => ({}));

    return res.status(200).json({ ok: true, sent: { ok: Boolean(tgRes.ok && tgJson.ok), reason: tgJson.description || null }, diagnosis: diagData });
  } catch (err) {
    return res.status(500).json({ ok: false, message: err.message });
  }
});

// =========================================================================
// 11. KHỞI CHẠY (Local & Vercel Serverless)
// =========================================================================
if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Water Buoy Multi-Pond API running on http://localhost:${PORT}`);
  });
}

module.exports = app;
