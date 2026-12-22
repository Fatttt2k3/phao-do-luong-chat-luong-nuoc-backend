const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
require("dotenv").config();

const MONGODB_URI = process.env.MONGODB_URI || "";

async function run() {
  if (!MONGODB_URI) {
    throw new Error("Thiếu biến môi trường MONGODB_URI trong .env");
  }
  await mongoose.connect(MONGODB_URI);

  const userSchema = new mongoose.Schema(
    {
      username: { type: String, required: true, unique: true, lowercase: true },
      fullName: String,
      email: String,
      passwordHash: String,
      role: String,
      assignedDevices: [String],
      isActive: Boolean,
    },
    { timestamps: true }
  );

  const deviceSchema = new mongoose.Schema(
    {
      device_id: { type: String, required: true, unique: true, uppercase: true },
      pondName: String,
      areaCode: String,
      intervalSec: Number,
      telegramChat: String,
      reportEveryHours: Number,
      thresholds: Object,
      lastSeenAt: Date,
    },
    { timestamps: true }
  );

  const simSchema = new mongoose.Schema(
    {
      device_id: { type: String, required: true, unique: true, uppercase: true },
      phone: String,
      carrier: String,
      planName: String,
      quotaMb: Number,
      usedMb: Number,
      warnPct: Number,
      resetDay: Number,
      cycleStartAt: Date,
      lastSyncedAt: Date,
    },
    { timestamps: true }
  );

  const User = mongoose.models.User || mongoose.model("User", userSchema);
  const Device = mongoose.models.Device || mongoose.model("Device", deviceSchema);
  const SimPlan = mongoose.models.SimPlan || mongoose.model("SimPlan", simSchema);

  const seedUsers = [
    {
      username: "admin",
      fullName: "Quản trị hệ thống",
      email: "admin@local.test",
      password: process.env.SEED_ADMIN_PASS || "Admin@12345",
      role: "admin",
      assignedDevices: ["PHAO_01", "PHAO_02"],
    },
    {
      username: "kythuat",
      fullName: "Kỹ thuật viên ao nuôi",
      email: "tech@local.test",
      password: process.env.SEED_TECH_PASS || "Tech@12345",
      role: "operator",
      assignedDevices: ["PHAO_01"],
    },
    {
      username: "chu_ao",
      fullName: "Chủ ao (Chỉ xem)",
      email: "viewer@local.test",
      password: process.env.SEED_VIEWER_PASS || "View@12345",
      role: "viewer",
      assignedDevices: ["PHAO_01", "PHAO_02"],
    },
  ];

  for (const u of seedUsers) {
    const passwordHash = await bcrypt.hash(u.password, 10);
    await User.updateOne(
      { username: u.username },
      {
        $setOnInsert: { username: u.username },
        $set: {
          fullName: u.fullName,
          email: u.email,
          passwordHash,
          role: u.role,
          assignedDevices: u.assignedDevices,
          isActive: true,
        },
      },
      { upsert: true }
    );
  }

  const seedDevices = [
    {
      device_id: "PHAO_01",
      pondName: "Ao nuôi 01 (Chính)",
      areaCode: "KHU_A",
      intervalSec: 5,
      telegramChat: "",
      reportEveryHours: 6,
      thresholds: {
        temp_c: { min: 25.0, max: 32.0 },
        ph: { min: 6.5, max: 8.5 },
        tds_ppm: { min: 100, max: 1000 },
        turbidity_ntu: { min: 0, max: 50 },
      },
    },
    {
      device_id: "PHAO_02",
      pondName: "Ao nuôi 02 (Ao lắng)",
      areaCode: "KHU_A",
      intervalSec: 5,
      telegramChat: "",
      reportEveryHours: 6,
      thresholds: {
        temp_c: { min: 25.0, max: 32.0 },
        ph: { min: 6.5, max: 8.5 },
        tds_ppm: { min: 100, max: 1000 },
        turbidity_ntu: { min: 0, max: 50 },
      },
    },
  ];

  for (const d of seedDevices) {
    await Device.updateOne(
      { device_id: d.device_id },
      { $setOnInsert: d },
      { upsert: true }
    );
  }

  const seedSims = [
    {
      device_id: "PHAO_01",
      phone: "0980.101.001",
      carrier: "Viettel",
      planName: "IOT60",
      quotaMb: 6000,
      usedMb: 1420.5,
      warnPct: 80,
      resetDay: 1,
      cycleStartAt: new Date(),
      lastSyncedAt: new Date(),
    },
    {
      device_id: "PHAO_02",
      phone: "0980.101.002",
      carrier: "VNPT / VinaPhone",
      planName: "D500-IoT",
      quotaMb: 5000,
      usedMb: 4150.0,
      warnPct: 80,
      resetDay: 1,
      cycleStartAt: new Date(),
      lastSyncedAt: new Date(),
    },
  ];

  for (const s of seedSims) {
    await SimPlan.updateOne(
      { device_id: s.device_id },
      { $setOnInsert: s },
      { upsert: true }
    );
  }

  console.log("Seed hoàn tất: users (admin, kythuat, chu_ao), devices (PHAO_01, PHAO_02), sim_plans.");
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
