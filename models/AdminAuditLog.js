const mongoose = require("mongoose");
const schema = new mongoose.Schema({
  adminId: { type: mongoose.Schema.Types.ObjectId, ref: "User", index: true },
  method: String, path: String, statusCode: Number, ip: String,
  createdAt: { type: Date, default: Date.now, index: true },
});
module.exports = mongoose.models.AdminAuditLog || mongoose.model("AdminAuditLog", schema);
