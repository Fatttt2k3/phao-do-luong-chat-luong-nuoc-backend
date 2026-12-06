import mongoose from "mongoose";

export async function connectDB(uri) {
  if (!uri) {
    throw new Error("Thiếu biến môi trường MONGODB_URI");
  }
  await mongoose.connect(uri);
  console.log("Đã kết nối MongoDB Atlas");
}