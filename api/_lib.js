const crypto = require("crypto");

/* Vercel에 Upstash Redis를 연결하면 자동으로 들어오는 값들 (앞에 접두어가 붙어도 찾습니다) */
const env = names => {
  for (const n of names) {
    if (process.env[n]) return process.env[n];
    const k = Object.keys(process.env).find(k => k.endsWith("_" + n) && process.env[k]);
    if (k) return process.env[k];
  }
  return "";
};
const redisUrl = () => env(["KV_REST_API_URL", "UPSTASH_REDIS_REST_URL"]).replace(/\/$/, "");
const redisToken = () => env(["KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_TOKEN"]);
const hasRedis = () => Boolean(redisUrl() && redisToken());

async function redis(cmds) {
  if (!cmds.length) return [];
  const r = await fetch(redisUrl() + "/pipeline", {
    method: "POST",
    headers: { Authorization: "Bearer " + redisToken(), "Content-Type": "application/json" },
    body: JSON.stringify(cmds)
  });
  if (!r.ok) throw new Error("redis " + r.status);
  return (await r.json()).map(x => {
    if (x.error) throw new Error("redis " + x.error);
    return x.result;
  });
}

const toObj = a => {
  if (!Array.isArray(a)) return a || {};
  const o = {};
  for (let i = 0; i < a.length; i += 2) o[a[i]] = a[i + 1];
  return o;
};

/* 한국 시간 기준 날짜와 시각 */
const kst = ms => new Date(ms + 9 * 3600e3).toISOString();
const day = ms => kst(ms).slice(0, 10);
const hour = ms => kst(ms).slice(11, 13);

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
const sign = (msg, key) => crypto.createHmac("sha256", key).update(String(msg)).digest("hex");

const ip = req => String(req.headers["x-real-ip"] || req.headers["x-forwarded-for"] || "").split(",")[0].trim();
const body = req => {
  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    return b && typeof b === "object" ? b : {};
  } catch { return {}; }
};

/* 문의한 방문 하나가 날짜별 집계에 더하는 항목: 경로(q:), 홍보 링크(lq:), 문의 전에 본 페이지(qp:)와 영상(qv:) */
const askedFields = (row, until) => {
  const seen = Object.keys(row).filter(k => /^e\d+$/.test(k) && Number(k.slice(1)) <= until).sort().map(k => String(row[k]));
  const f = ["q:" + (row.src || "직접 방문")];
  if (row.lk) f.push("lq:" + row.lk);
  for (const e of new Set(seen)) if (e.startsWith("p:")) f.push("qp:" + e.slice(2)); else if (e.startsWith("y:")) f.push("qv:" + e.slice(2));
  return f;
};

module.exports = { askedFields, hasRedis, redis, toObj, day, hour, sha, same, sign, ip, body };
