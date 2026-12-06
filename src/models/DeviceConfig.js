import mongoose from "mongoose";

const ThresholdSchema = new mongoose.Schema(
  {
    min: { type: Number, required: true },
    max: { type: Number, required: true }
  },
  { _id: false }
);

const DeviceConfigSchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, unique: true },
    intervalSec: { type: Number, default: 5 },
    telegramChat: { type: String, default: "" },
    reportEveryHours: { type: Number, default: 6 },
    thresholds: {
      temp_c: { type: ThresholdSchema, default: () => ({ min: 25, max: 32 }) },
      ph: { type: ThresholdSchema, default: () => ({ min: 6.5, max: 8.5 }) },
      tds_ppm: { type: ThresholdSchema, default: () => ({ min: 100, max: 1000 }) },
      turbidity_ntu: { type: ThresholdSchema, default: () => ({ min: 0, max: 50 }) }
    }
  },
  { timestamps: true }
);

export const DeviceConfig = mongoose.model("DeviceConfig", DeviceConfigSchema);