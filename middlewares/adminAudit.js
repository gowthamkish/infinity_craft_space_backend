// Audit-log every admin mutation (method/path/status only, no bodies/PII).
const AdminAuditLog = require("../models/AdminAuditLog");
module.exports = (req, res, next) => {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next();
  res.on("finish", () => {
    if (!req.user?._id) return;
    AdminAuditLog.create({
      adminId: req.user._id, method: req.method,
      path: String(req.originalUrl || req.url).split("?")[0].slice(0, 300),
      statusCode: res.statusCode, ip: req.ip,
    }).catch(() => {});
  });
  return next();
};
