/* 관리자 페이지용: 로그인과 통계 조회. 비밀번호는 Vercel 환경 변수 ADMIN_PASSWORD 에 있습니다. */
const crypto = require("crypto");
const { askedFields, hasRedis, redis, toObj, day, sha, same, sign, ip, body } = require("./_lib");

const DAY = 86400e3, LOGIN_DAYS = 30, MAX_FAIL = 10;
const cookie = (v, age) => `saicut_admin=${v}; Path=/api; Max-Age=${age}; HttpOnly; Secure; SameSite=Strict`;

/* 경로별 문의 집계가 생기기 전의 방문 기록을 한 번만 채워 넣습니다. 방문마다 q 표시가 있어 두 번 세지 않습니다 */
async function backfill() {
  if ((await redis([["EXISTS", "v:q:done"]]))[0]) return;
  const [ids] = await redis([["ZRANGE", "v:log", 0, -1]]);
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    const rows = (await redis(part.map(x => ["HGETALL", "v:s:" + x]))).map(toObj);
    const todo = [];
    rows.forEach((s, j) => {
      const e = Object.keys(s).filter(k => /^e\d+$/.test(k) && s[k] === "k:kakao").sort()[0];
      if (e && !s.q) todo.push(["v:s:" + part[j], "v:d:" + day(Number(e.slice(1))), askedFields(s, Number(e.slice(1)))]);
    });
    const fresh = await redis(todo.map(t => ["HSETNX", t[0], "q", 1]));
    await redis(todo.filter((_, j) => fresh[j]).flatMap(t => t[2].map(f => ["HINCRBY", t[1], f, 1])));
  }
  await redis([["SET", "v:q:done", 1]]);
}

const loggedIn = (req, pw) => {
  const m = /(?:^|;\s*)saicut_admin=(\d+)\.([a-f0-9]{64})/.exec(req.headers.cookie || "");
  return Boolean(m && Number(m[1]) >= Date.now() && same(m[2], sign(m[1], pw)));
};

/* 홍보 링크: v:links 에 코드와 이름을 보관 */
const ABC = "bcdfghjkmnpqrstvwxz23456789", MAX_LINKS = 50;
async function editLinks(b, res) {
  if (b.unlink) { await redis([["HDEL", "v:links", String(b.unlink)]]); return res.status(200).json({ ok: true }); }
  const name = String(b.link).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 30);
  if (!name) return res.status(400).json({ error: "name" });
  if ((await redis([["HLEN", "v:links"]]))[0] >= MAX_LINKS) return res.status(400).json({ error: "full" });
  const code = Array.from({ length: 5 }, () => ABC[crypto.randomInt(ABC.length)]).join("");
  await redis([["HSETNX", "v:links", code, JSON.stringify({ name, t: Date.now() })]]);
  return res.status(200).json({ ok: true, code });
}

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
      if (b.link || b.unlink) return loggedIn(req, pw) ? await editLinks(b, res) : res.status(401).json({ error: "login" });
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

    if (!loggedIn(req, pw)) return res.status(401).json({ error: "login" });

    await backfill();
    const q = Number(new URL(req.url, "http://x").searchParams.get("days"));
    const days = [1, 7, 30, 90].includes(q) ? q : 7;
    const now = Date.now();
    const list = from => Array.from({ length: days }, (_, i) => day(now - (from + days - 1 - i) * DAY));
    const cur = list(0), prev = list(days);
    const week = Array.from({ length: 14 }, (_, i) => day(now - (13 - i) * DAY)); /* 앞 7일은 그 전 주 */
    const out = await redis([
      ...cur.concat(prev).map(d => ["HGETALL", "v:d:" + d]),
      ["PFCOUNT", ...cur.map(d => "v:u:" + d)],
      ["PFCOUNT", ...prev.map(d => "v:u:" + d)],
      ["ZREMRANGEBYSCORE", "v:log", 0, now - 90 * DAY],
      ["ZREVRANGE", "v:log", 0, 99],
      ["HGETALL", "v:links"],
      ["ZRANGE", "v:log", 0, 0, "WITHSCORES"],
      ...week.map(d => ["HGETALL", "v:d:" + d]),
      ["PFCOUNT", ...week.slice(7).map(d => "v:u:" + d)],
      ["PFCOUNT", ...week.slice(0, 7).map(d => "v:u:" + d)]
    ]);
    const rows = out.slice(0, days * 2).map(toObj);
    const [uv, uvPrev, , ids, linkRows, oldest, ...wk] = out.slice(days * 2);

    const sum = rs => {
      const t = {};
      for (const r of rs) for (const k in r) t[k] = (t[k] || 0) + Number(r[k]);
      return t;
    };
    const total = sum(rows.slice(0, days)), before = sum(rows.slice(days));
    const group = (p, t = total) => Object.keys(t).filter(k => k.startsWith(p)).map(k => [k.slice(p.length), t[k]]).sort((a, b) => b[1] - a[1]);
    const kpi = (t, u) => ({ visitors: u, visits: t.vs || 0, views: t.pv || 0, kakao: t["k:kakao"] || 0, fresh: t.nw || 0 });

    const asked = Object.fromEntries(group("q:"));
    const inquiries = [...new Set([...group("s:").map(x => x[0]), ...Object.keys(asked)])]
      .map(s => ({ src: s, visits: total["s:" + s] || 0, asked: asked[s] || 0 }))
      .sort((a, b) => b.asked - a.asked || b.visits - a.visits);

    const links = Object.entries(toObj(linkRows)).map(([code, v]) => {
      const { name, t } = typeof v === "string" ? JSON.parse(v) : v;
      return { code, name, t, visits: total["lv:" + code] || 0, asked: total["lq:" + code] || 0 };
    }).sort((a, b) => b.asked - a.asked || b.visits - a.visits || b.t - a.t);

    /* 최근 7일 요약 재료. 기록이 14일 전부터 있을 때만 그 전 7일과 비교합니다 */
    const wrows = wk.slice(0, 14).map(toObj), wNow = sum(wrows.slice(7)), wOld = sum(wrows.slice(0, 7));
    const side = (t, u) => ({ visitors: u, visits: t.vs || 0, asked: group("q:", t).reduce((a, x) => a + x[1], 0), sources: group("s:", t), videos: group("y:", t) });
    const weekly = { compare: oldest.length > 1 && day(Number(oldest[1])) <= week[0], now: side(wNow, wk[14]), old: side(wOld, wk[15]) };

    const since = Date.parse(cur[0] + "T00:00:00+09:00");
    const log = (await redis(ids.map(i => ["HGETALL", "v:s:" + i]))).map(toObj).filter(s => Number(s.t) >= since).map(s => ({
      t: Number(s.t), end: Number(s.end || s.t), src: s.src, dev: s.dev, os: s.os, c: s.c, city: s.city, fresh: s.new === "1" || s.new === 1,
      ev: Object.keys(s).filter(k => /^e\d+$/.test(k)).sort().map(k => String(s[k]))
    }));
    return res.status(200).json({
      days, now, kpi: kpi(total, uv), prev: kpi(before, uvPrev),
      daily: cur.map((d, i) => ({ d, visits: Number(rows[i].vs || 0), views: Number(rows[i].pv || 0) })),
      hours: Array.from({ length: 24 }, (_, h) => total["h:" + String(h).padStart(2, "0")] || 0),
      pages: group("p:"), sources: group("s:"), devices: group("d:"), countries: group("c:"), clicks: group("k:"), videos: group("y:"), inquiries, links, weekly,
      askedTotal: Object.values(asked).reduce((a, n) => a + n, 0), askedPages: group("qp:"), askedVideos: group("qv:"), log
    });
  } catch (e) {
    console.error(e.message);
    return res.status(500).json({ error: "server" });
  }
};
