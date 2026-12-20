const attempts = new Map();
const maxBytes = 3 * 1024 * 1024;

function acceptRequest(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter(time => now - time < 600000);
  if (recent.length >= 5) return false;
  if (attempts.size >= 3000) attempts.delete(attempts.keys().next().value);
  attempts.set(ip, [...recent, now]);
  return true;
}

function validFile(ext, data) {
  const signature = data.subarray(0, 8).toString("hex");
  switch (ext) {
    case "pdf": return signature.startsWith("255044462d") && data.includes("%%EOF");
    case "png": return signature === "89504e470d0a1a0a" && data.includes("IEND");
    case "jpg":
    case "jpeg": return signature.startsWith("ffd8ff") && data.includes(Buffer.from([255, 217]));
    case "xls": return signature === "d0cf11e0a1b11ae1";
    case "xlsx": return signature.startsWith("504b0304") && data.includes("xl/workbook.xml")
      && data.includes("[Content_Types].xml") && !data.includes("vbaProject.bin");
    default: return false;
  }
}

module.exports = async function request(req, res) {
  const fail = status => res.status(status).json({ok:false});
  if (req.method !== "POST") return fail(405);
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") return fail(415);
  if (req.headers.origin && req.headers.origin !== "https://" + req.headers.host) return fail(403);
  const {phone, name, note, ext, content, lang, company, id} = req.body || {};
  if (company || typeof phone !== "string" || !/^\+?[\d ()-]{9,25}$/.test(phone)
      || !/^\d{9,15}$/.test(phone.replace(/\D/g, "")) || typeof name !== "string"
      || !name.trim() || name.length > 80 || typeof note !== "string" || note.length > 2000
      || typeof content !== "string" || !content.length || content.length > maxBytes * 4 / 3
      || !/^[a-f0-9-]{36}$/.test(id || "") || !["uk","ru"].includes(lang)) return fail(400);
  const ip = req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown";
  if (!acceptRequest(ip)) return fail(429);
  const data = Buffer.from(content, "base64");
  if (data.toString("base64") !== content || !validFile(ext, data)) return fail(400);
  const key = process.env.RESEND_API_KEY;
  if (!key) return fail(503);
  try {
    const result = await fetch("https://api.resend.com/emails", {
      method: "POST", signal: AbortSignal.timeout(8500),
      headers: {Authorization:"Bearer " + key, "Content-Type":"application/json", "Idempotency-Key":"rfq-" + id},
      body: JSON.stringify({
        from: process.env.RESEND_FROM || "FLAKS <onboarding@resend.dev>",
        to: [process.env.ORDER_TO_EMAIL || "tpolegat@gmail.com"],
        subject: "flaks.com.ua · Запит ціни з файлом · " + phone,
        text: ["Сайт: flaks.com.ua", "Мова: " + lang, "Ім’я: " + name, "Телефон: " + phone, "Коментар: " + note].join("\n"),
        attachments: [{filename:"request-" + id + "." + ext, content}]
      })
    });
    if (!result.ok || !(await result.json()).id) return fail(502);
    return res.status(200).json({ok:true});
  } catch {
    return fail(502);
  }
}
