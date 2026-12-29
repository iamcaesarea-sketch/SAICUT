/* 관리자 페이지용: 로그인과 통계 조회. 비밀번호는 Vercel 환경 변수 ADMIN_PASSWORD 에 있습니다. */
const { hasRedis, redis, toObj, day, sha, same, sign, ip, body } = require("./_lib");

const DAY = 86400e3, LOGIN_DAYS = 30, MAX_FAIL = 10;
const cookie = (v, age) => `saicut_admin=${v}; Path=/api; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict`;

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  const pw = process.env.ADMIN_PASSWORD || "";
  const missing = [];
  if (!hasRedis()) missing.push("redis");
  if (pw.length < 8) missing.push("password");
  if (missing.length) return res.status(503).json({ error: "setup", missing });

  try {
    if (req.method === "POST") {
      const b = body(req);
      if (b.logout) { res.setHeader("Set-Cookie", cookie("", 0)); return res.status(200).json({ ok: true }); }
      const fk = "v:fail:" + sha(ip(req) + pw).slice(0, 24);
      /* 시도할 때마다 먼저 세고, 10분에 10번을 넘으면 막습니다 */
      const [n] = await redis([["INCR", fk], ["EXPIRE", fk, 600]]);
      if (n > MAX_FAIL) return res.status(429).json({ error: "locked" });
      if (typeof b.password !== "string" || !same(b.password, pw)) return res.status(401).json({ error: "wrong" });
      await redis([["DEL", fk]]);
      const exp = Date.now() + LOGIN_DAYS * DAY;
      res.setHeader("Set-Cookie", cookie(exp + "." + sign(exp, pw), LOGIN_DAYS * 86400));
      return res.status(200).json({ ok: true });
    }
    if (req.method !== "GET") return res.status(405).end();

    const m = /(?:^|;\s*)saicut_admin=(\d+)\.([a-f0-9]{64})/.exec(req.headers.cookie || "");
    if (!m || Number(m[1]) < Date.now() || !same(m[2], sign(m[1], pw))) return res.status(401).json({ error: "login" });

    const q = Number(new URL(req.url, "http://x").searchParams.get("days"));
    const days = [1, 7, 30, 90].includes(q) ? q : 7;
    const now = Date.now();
    const list = from => Array.from({ length: days }, (_, i) => day(now - (from + days - 1 - i) * DAY));
    const cur = list(0), prev = list(days);
    const out = await redis([
      ...cur.concat(prev).map(d => ["HGETALL", "v:d:" + d]),
      ["PFCOUNT", ...cur.map(d => "v:u:" + d)],
      ["PFCOUNT", ...prev.map(d => "v:u:" + d)],
      ["ZREMRANGEBYSCORE", "v:log", 0, now - 90 * DAY],
      ["ZREVRANGE", "v:log", 0, 99]
    ]);
    const rows = out.slice(0, days * 2).map(toObj);
    const [uv, uvPrev, , ids] = out.slice(days * 2);

    const sum = rs => {
      const t = {};
      for (const r of rs) for (const k in r) t[k] = (t[k] || 0) + Number(r[k]);
      return t;
    };
    const total = sum(rows.slice(0, days)), before = sum(rows.slice(days));
    const group = p => Object.keys(total).filter(k => k.startsWith(p)).map(k => [k.slice(p.length), total[k]]).sort((a, b) => b[1] - a[1]);
    const kpi = (t, u) => ({ visitors: u, visits: t.vs || 0, views: t.pv || 0, kakao: t["k:kakao"] || 0, fresh: t.nw || 0 });

    const since = Date.parse(cur[0] + "T00:00:00+09:00");
    const log = (await redis(ids.map(i => ["HGETALL", "v:s:" + i]))).map(toObj).filter(s => Number(s.t) >= since).map(s => ({
      t: Number(s.t), end: Number(s.end || s.t), src: s.src, dev: s.dev, os: s.os, c: s.c, city: s.city, fresh: s.new === "1" || s.new === 1,
      ev: Object.keys(s).filter(k => /^e\d+$/.test(k)).sort().map(k => String(s[k]))
    }));
    return res.status(200).json({
      days, now, kpi: kpi(total, uv), prev: kpi(before, uvPrev),
      daily: cur.map((d, i) => ({ d, visits: Number(rows[i].vs || 0), views: Number(rows[i].pv || 0) })),
      hours: Array.from({ length: 24 }, (_, h) => total["h:" + String(h).padStart(2, "0")] || 0),
      pages: group("p:"), sources: group("s:"), devices: group("d:"), countries: group("c:"), clicks: group("k:"), videos: group("y:"), log
    });
  } catch (e) {
    console.error(e.message);
    return res.status(500).json({ error: "server" });
  }
};
