/* 홈페이지가 보내는 방문 신호를 저장합니다. IP 주소는 저장하지 않습니다. */
const { askedFields, toObj, hasRedis, redis, day, hour, ip, body } = require("./_lib");

const PAGES = ["home", "about", "video", "actor", "price"];
const CLICKS = ["kakao", "kakao_add", "youtube", "instagram", "email", "video"];
const BOT = /bot|crawl|spider|slurp|preview|scrap|headless|lighthouse|facebookexternalhit|monitor|curl|wget|python/i;
const KEEP = 90 * 86400; /* 개별 방문 기록 보관 기간: 90일 */

const LINK = /^[bcdfghjkmnpqrstvwxz2-9]{5}$/;

const hits = new Map();
const tooMany = key => {
  const m = Math.floor(Date.now() / 60000);
  if (hits.size > 5000) hits.clear();
  const h = hits.get(key);
  if (!h || h.m !== m) { hits.set(key, { m, n: 1 }); return false; }
  return ++h.n > 60;
};

const source = (utm, ref, ua, host) => {
  const s = utm.toLowerCase();
  let h = "";
  try { h = new URL(ref).hostname.toLowerCase(); } catch {}
  if (h === host) h = "";
  const t = s || h;
  if (/kakao/.test(t)) return "카카오톡";
  if (/instagram|^ig$/.test(t)) return "인스타그램";
  if (/youtu/.test(t)) return "유튜브";
  if (/naver/.test(t)) return "네이버";
  if (/google/.test(t)) return "구글";
  if (/daum/.test(t)) return "다음";
  if (/facebook|^fb/.test(t)) return "페이스북";
  if (/(^|\.)t\.co$|twitter|(^|\.)x\.com$/.test(t)) return "X";
  if (t) return t.replace(/^www\./, "").slice(0, 40);
  if (/KAKAOTALK/i.test(ua)) return "카카오톡";
  if (/Instagram/i.test(ua)) return "인스타그램";
  if (/NAVER\(/i.test(ua)) return "네이버";
  return "직접 방문";
};
const device = ua => /iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua)) ? "태블릿" : /Mobi|iPhone|Android/i.test(ua) ? "모바일" : "PC";
const os = ua => /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Mac OS/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : "기타";
const clean = (s, n) => String(s || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).end();
  const ua = String(req.headers["user-agent"] || "");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase();
  let from = "";
  try { from = new URL(req.headers.origin || req.headers.referer).host.toLowerCase(); } catch {}
  if (!hasRedis() || !ua || BOT.test(ua) || from !== host || tooMany(ip(req))) return res.status(204).end();

  const b = body(req);
  const id = /^[a-z0-9]{16,40}$/;
  if (!id.test(b.s) || !id.test(b.v)) return res.status(400).end();

  const now = Date.now(), d = "v:d:" + day(now), sk = "v:s:" + b.s;
  try {
    if (b.t === "leave") {
      /* 이미 있는 방문에만 머문 시간을 갱신 */
      if ((await redis([["EXISTS", sk]]))[0]) await redis([["HSET", sk, "end", now]]);
      return res.status(204).end();
    }
    const cmds = [];
    const inc = f => cmds.push(["HINCRBY", d, f, 1]);
    let ev;
    if (b.t === "view" && PAGES.includes(b.p)) {
      ev = "p:" + b.p;
      inc("pv"); inc(ev);
    } else if (b.t === "click" && CLICKS.includes(b.p)) {
      const name = b.p === "video" ? clean(b.n, 60) : "";
      if (b.p === "video" && !name) return res.status(400).end();
      ev = name ? "y:" + name : "k:" + b.p;
      inc(ev);
    } else return res.status(400).end();

    let fresh1 = {};
    const [first] = await redis([["HSETNX", sk, "t", now]]);
    if (first) {
      /* 관리자 페이지에서 만든 홍보 링크(?utm_source=코드)인지 확인 */
      const code = LINK.test(b.u) && (await redis([["HEXISTS", "v:links", b.u]]))[0] ? b.u : "";
      const src = source(code ? "" : clean(b.u, 40), String(b.r || "").slice(0, 500), ua, host.split(":")[0]);
      fresh1 = { src, lk: code };
      const country = clean(req.headers["x-vercel-ip-country"], 2) || "??";
      let city = "";
      try { city = clean(decodeURIComponent(req.headers["x-vercel-ip-city"] || ""), 40); } catch {}
      const dev = device(ua);
      inc("vs"); inc("s:" + src); inc("d:" + dev); inc("c:" + country); inc("h:" + hour(now));
      if (b.f) inc("nw");
      if (code) { inc("lv:" + code); cmds.push(["HSET", sk, "lk", code]); }
      cmds.push(["HSET", sk, "src", src, "dev", dev, "os", os(ua), "c", country, "city", city, "new", b.f ? 1 : 0]);
      cmds.push(["EXPIRE", sk, KEEP], ["ZADD", "v:log", now, b.s]);
    }
    /* 문의를 누른 방문은 한 번만, 들어온 경로별로 셉니다 (q:경로) */
    if (ev === "k:kakao") {
      const [fresh, row] = await redis([["HSETNX", sk, "q", 1], ["HGETALL", sk]]);
      if (fresh) askedFields({ ...toObj(row), ...fresh1 }, now).forEach(inc);
    }
    cmds.push(["HSET", sk, "e" + now, ev, "end", now]);
    cmds.push(["PFADD", "v:u:" + day(now), b.v], ["EXPIRE", "v:u:" + day(now), 400 * 86400]);
    await redis(cmds);
  } catch (e) { console.error(e.message); }
  res.status(204).end();
};
