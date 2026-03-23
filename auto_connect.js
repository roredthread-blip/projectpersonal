
const { io } = require("socket.io-client");

const USERNAME = process.env.TIKTOK_USER || "academygaming"; // TikTok kullanıcı adın
const URL = "http://localhost:3000";

const socket = io(URL, { transports: ["polling", "websocket"] });

socket.on("connect", () => {
  console.log("✅ AutoConnect: UI socket bağlandı:", socket.id);
  console.log("▶ AutoConnect: TikTok'a bağlanılıyor:", USERNAME);
  socket.emit("connectToTiktok", USERNAME);
});

socket.on("tiktokStatus", (payload) => {
  console.log("📣 AutoConnect status:", payload);
});
