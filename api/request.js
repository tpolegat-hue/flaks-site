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
      || typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id) || !["uk","ru"].includes(lang)) return fail(400);
  const ip = req.headers["x-real-ip"] || req.socket?.remoteAddress || "unknown";
  if (!acceptRequest(ip)) return fail(429);
  const data = Buffer.from(content, "base64");
  if (data.toString("base64") !== content || !validFile(ext, data)) return fail(400);
  const filename = "request-" + id + "." + ext;
  const title = "flaks.com.ua · Запит ціни з файлом";
  const details = [
    title, "Мова: " + lang, "Ім’я: " + name, "Телефон: " + phone, "№ " + id
  ].join("\n");
  const text = details + "\nКоментар: " + note;
  const emailEnabled = Boolean(process.env.RESEND_API_KEY);
  const telegramEnabled = Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID);
  if (!emailEnabled && !telegramEnabled) return fail(503);

  const [email, telegram] = await Promise.allSettled([
    emailEnabled && sendEmail({id, phone, title, text, filename, content}),
    telegramEnabled && sendTelegram({details, text, filename, data})
  ]);
  const emailAccepted = email.status === "fulfilled" && email.value === true;
  const telegramAccepted = telegram.status === "fulfilled" && telegram.value === true;
  if (!emailAccepted && !telegramAccepted) return fail(502);
  return res.status(200).json({ok:true, emailAccepted, telegramAccepted});
}

async function sendEmail({id, phone, title, text, filename, content}) {
  const result = await fetch("https://api.resend.com/emails", {
    method: "POST",
    signal: AbortSignal.timeout(8500),
    headers: {
      Authorization: "Bearer " + process.env.RESEND_API_KEY,
      "Content-Type": "application/json",
      "Idempotency-Key": "rfq-" + id
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM || "FLAKS <onboarding@resend.dev>",
      to: [process.env.ORDER_TO_EMAIL || "tpolegat@gmail.com"],
      subject: title + " · " + phone,
      text,
      attachments: [{filename, content}]
    })
  });
  return result.ok && Boolean((await result.json()).id);
}

async function sendTelegram({details, text, filename, data}) {
  const api = "https://api.telegram.org/bot" + process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  const signal = AbortSignal.timeout(8500);
  const document = new FormData();
  document.set("chat_id", chatId);
  document.set("document", new Blob([data]), filename);
  const longNote = text.length > 1024;
  document.set("caption", longNote ? details + "\nКоментар в окремому повідомленні" : text);
  const response = await fetch(api + "/sendDocument", {method:"POST", body:document, signal});
  if (!response.ok) return false;
  const message = await response.json();
  if (!message.ok || !message.result?.document?.file_id) return false;
  if (longNote) {
    // Preserve the entire comment and associate it with its document.
    const reply = await fetch(api + "/sendMessage", {
      method:"POST", signal,
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify({
        chat_id:chatId, text, disable_web_page_preview:true,
        reply_parameters:{message_id:message.result.message_id}
      })
    });
    return reply.ok && (await reply.json()).ok === true;
  }
  return true;
}
