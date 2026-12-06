import mongoose from "mongoose";

const TelemetrySchema = new mongoose.Schema(
  {
    device_id: { type: String, required: true, index: true },
    timestamp: { type: Date, default: Date.now, index: true },
    temp_c: { type: Number, required: true },
    ph: { type: Number, required: true },
    tds_ppm: { type: Number, required: true },
    turbidity_ntu: { type: Number, required: true }
  },
  { timestamps: true }
);

TelemetrySchema.index({ device_id: 1, timestamp: -1 });

export const Telemetry = mongoose.model("Telemetry", TelemetrySchema);