import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import nodemailer from "nodemailer";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 32 * 1024;
const FREE_DELIVERY_THRESHOLD = 499;
const DELIVERY_FEE = 40;
const rateBuckets = new Map();

const indexHtml = await readFile(path.join(ROOT, "index.html"), "utf8");
const productBlock = indexHtml.match(/const products = \[([\s\S]*?)\]\.map/);
if (!productBlock) throw new Error("Could not read the menu catalog from index.html");

const menu = new Map();
for (const match of productBlock[1].matchAll(/\{\s*id:\s*'([^']+)',\s*name:\s*'([^']+)',\s*category:\s*'([^']+)',\s*price:\s*(\d+)/g)) {
  menu.set(match[1], { id: match[1], name: match[2], category: match[3], price: Number(match[4]) });
}
if (!menu.size) throw new Error("The menu catalog is empty");

function sendJson(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(body));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
    "'": "&#39;"
  })[character]);
}

function formatMoney(amount) {
  return "NT$" + Number(amount).toLocaleString("zh-TW");
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("訂單資料過大，請重新送出。");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("訂單資料格式不正確，請重新送出。");
  }
}

function isRateLimited(request) {
  const now = Date.now();
  const key = request.socket.remoteAddress || "unknown";
  const recent = (rateBuckets.get(key) || []).filter(time => now - time < 60_000);
  if (recent.length >= 8) {
    rateBuckets.set(key, recent);
    return true;
  }
  recent.push(now);
  rateBuckets.set(key, recent);
  if (rateBuckets.size > 2_000) {
    for (const [ip, times] of rateBuckets) {
      if (!times.some(time => now - time < 60_000)) rateBuckets.delete(ip);
    }
  }
  return false;
}

function validateOrder(body) {
  const customer = body && body.customer;
  if (!customer || typeof customer !== "object") throw new Error("請填寫訂購者資料。");

  const name = String(customer.name || "").trim();
  const email = String(customer.email || "").trim();
  const phone = String(customer.phone || "").trim();
  const address = String(customer.address || "").trim();
  const service = body.service;

  if (!name || name.length > 80) throw new Error("請填寫有效的姓名。");
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("Email 需包含一個 @ 符號，且不能有空白。");
  if (!/^[0-9()+\- ]{7,24}$/.test(phone)) throw new Error("請填寫有效的聯絡電話。");
  if (service !== "delivery" && service !== "pickup") throw new Error("請選擇外送或自取。");
  if (service === "delivery" && (!address || address.length > 1_000)) throw new Error("請填寫外送地址（最多 1000 字）。");
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 40) throw new Error("購物車內容不正確。");

  const quantities = new Map();
  for (const entry of body.items) {
    const product = menu.get(String(entry.id || ""));
    const quantity = Number(entry.quantity);
    if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 30) {
      throw new Error("訂單包含無效餐點或數量。");
    }
    quantities.set(product.id, (quantities.get(product.id) || 0) + quantity);
  }

  const items = [...quantities].map(([id, quantity]) => ({ ...menu.get(id), quantity }));
  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const deliveryFee = service === "delivery" && subtotal > 0 && subtotal < FREE_DELIVERY_THRESHOLD ? DELIVERY_FEE : 0;
  return {
    id: "HY-" + randomUUID().slice(0, 8).toUpperCase(),
    customer: { name, email, phone, address },
    service,
    items,
    subtotal,
    deliveryFee,
    total: subtotal + deliveryFee,
    createdAt: new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei" })
  };
}

function buildEmailContent(order, storeCopy) {
  const itemRows = order.items.map(item =>
    "<tr><td>" + escapeHtml(item.name) + "</td><td>" + item.quantity + "</td><td>" +
    formatMoney(item.price) + "</td><td>" + formatMoney(item.price * item.quantity) + "</td></tr>"
  ).join("");
  const deliveryDetails = order.service === "delivery"
    ? "<p><strong>外送地址：</strong>" + escapeHtml(order.customer.address) + "</p>"
    : "<p><strong>取餐方式：</strong>到店自取</p>";
  const customerDetails = storeCopy
    ? "<p><strong>訂購者：</strong>" + escapeHtml(order.customer.name) + "</p>" +
      "<p><strong>Email：</strong>" + escapeHtml(order.customer.email) + "</p>" +
      "<p><strong>電話：</strong>" + escapeHtml(order.customer.phone) + "</p>" + deliveryDetails
    : deliveryDetails;
  const html = "<div style=\"font-family:Arial,'Noto Sans TC',sans-serif;color:#26372f;max-width:640px\">" +
    "<h2>照燒雞排｜" + (storeCopy ? "新訂單通知" : "訂單確認") + "</h2>" +
    "<p>訂單編號：" + escapeHtml(order.id) + "</p>" +
    "<p>建立時間：" + escapeHtml(order.createdAt) + "</p>" + customerDetails +
    "<table cellpadding=\"8\" cellspacing=\"0\" style=\"border-collapse:collapse;width:100%\">" +
    "<thead><tr><th align=\"left\">餐點</th><th>數量</th><th>單價</th><th>小計</th></tr></thead>" +
    "<tbody>" + itemRows + "</tbody></table>" +
    "<p>餐點小計：" + formatMoney(order.subtotal) + "</p>" +
    "<p>外送費：" + (order.deliveryFee ? formatMoney(order.deliveryFee) : "免費") + "</p>" +
    "<h3>合計：" + formatMoney(order.total) + "</h3>" +
    "<p>訂單已收到，付款與取餐／送達時間請依店家後續確認為準。</p></div>";
  const textItems = order.items.map(item =>
    "- " + item.name + " × " + item.quantity + "：" + formatMoney(item.price * item.quantity)
  ).join("\n");
  const text = [
    "照燒雞排｜" + (storeCopy ? "新訂單通知" : "訂單確認"),
    "訂單編號：" + order.id,
    "建立時間：" + order.createdAt,
    "訂購者：" + order.customer.name,
    "Email：" + order.customer.email,
    "電話：" + order.customer.phone,
    order.service === "delivery" ? "外送地址：" + order.customer.address : "取餐方式：到店自取",
    "",
    "餐點：",
    textItems,
    "",
    "餐點小計：" + formatMoney(order.subtotal),
    "外送費：" + (order.deliveryFee ? formatMoney(order.deliveryFee) : "免費"),
    "合計：" + formatMoney(order.total),
    "",
    "付款與取餐／送達時間請依店家後續確認為準。"
  ].join("\n");
  return { html, text };
}

async function sendOrderEmails(order) {
  const user = String(process.env.SMTP_USER || "").trim();
  const password = process.env.SMTP_PASS || "";
  const ownerInbox = String(process.env.ORDER_NOTIFICATION_TO || user).trim();
  if (!user || !password || !ownerInbox) {
    const error = new Error("店家尚未設定郵件服務，請稍後再試或直接聯絡店家。");
    error.statusCode = 503;
    throw error;
  }

  const port = Number(process.env.SMTP_PORT || 465);
  const secure = process.env.SMTP_SECURE
    ? process.env.SMTP_SECURE.toLowerCase() === "true"
    : port === 465;
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || "smtp.gmail.com",
    port,
    secure,
    auth: { user, pass: password }
  });
  const storeName = process.env.STORE_NAME || "照燒雞排";
  const customerContent = buildEmailContent(order, false);
  const ownerContent = buildEmailContent(order, true);
  try {
    await Promise.all([
      transporter.sendMail({
        from: { name: storeName, address: user },
        to: order.customer.email,
        replyTo: user,
        subject: storeName + "｜訂單確認 " + order.id,
        ...customerContent
      }),
      transporter.sendMail({
        from: { name: storeName, address: user },
        to: ownerInbox,
        replyTo: order.customer.email,
        subject: "新訂單 " + order.id + "｜" + order.customer.name,
        ...ownerContent
      })
    ]);
  } finally {
    transporter.close();
  }
}

async function handleOrder(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    return sendJson(response, 405, { error: "此路徑只接受 POST 訂單。" });
  }
  if (!String(request.headers["content-type"] || "").includes("application/json")) {
    return sendJson(response, 415, { error: "訂單資料必須使用 JSON 格式。" });
  }
  if (isRateLimited(request)) return sendJson(response, 429, { error: "送單次數太頻繁，請稍後再試。" });

  let order;
  try {
    order = validateOrder(await readJsonBody(request));
  } catch (error) {
    return sendJson(response, error.statusCode || 400, { error: error.message });
  }

  try {
    await sendOrderEmails(order);
    return sendJson(response, 201, { ok: true, orderId: order.id });
  } catch {
    console.error("Order email delivery failed.");
    return sendJson(response, 503, { error: "訂單郵件暫時無法寄送，請稍後重試或聯絡店家。" });
  }
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".jfif": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8"
};

async function serveStatic(request, response, pathname) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405, { Allow: "GET, HEAD" });
    return response.end("Method not allowed");
  }

  let relativePath;
  if (pathname === "/" || pathname === "/index.html") {
    relativePath = "index.html";
  } else if (pathname.startsWith("/assets/")) {
    relativePath = pathname.slice(1);
  } else {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return response.end("Not found");
  }

  const absolutePath = path.resolve(ROOT, relativePath);
  const allowedRoot = path.resolve(ROOT, "assets") + path.sep;
  if (relativePath.startsWith("assets/") && !absolutePath.startsWith(allowedRoot)) {
    response.writeHead(403);
    return response.end("Forbidden");
  }

  try {
    const data = await readFile(absolutePath);
    const contentType = mimeTypes[path.extname(absolutePath).toLowerCase()] || "application/octet-stream";
    response.writeHead(200, {
      "Content-Type": contentType,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": relativePath === "index.html" ? "no-cache" : "public, max-age=3600"
    });
    return response.end(request.method === "HEAD" ? undefined : data);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return response.end("Not found");
  }
}

const server = createServer(async (request, response) => {
  const pathname = new URL(request.url || "/", "http://localhost").pathname;
  if (pathname === "/api/orders") return handleOrder(request, response);
  if (pathname === "/api/health" && request.method === "GET") return sendJson(response, 200, { ok: true });
  return serveStatic(request, response, pathname);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("照燒雞排 server listening on port " + PORT);
});

