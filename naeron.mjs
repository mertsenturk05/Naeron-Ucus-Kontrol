// NAERON — SUNUCU SÜRÜMÜ (GitHub Actions)
// Telefondaki v3 ile aynı kurallar:
//  - yeni / değişen / kalkan uçuşlar anında bildirilir
//  - 16:30, 17:00, 17:30, 18:00: yarına uçuş yoksa "Yarın Uçuş Yok"
//  - 18:30: uçuş olsa da olmasa da gün özeti
// Kişisel bilgiler koda yazılmaz; hepsi GitHub Secrets'tan gelir.
import { chromium } from "playwright";
import fs from "fs";
import path from "path";

const WEB = "https://app.naeron.com/me/";
const FLIGHTS_ENDPOINT = "FlightSchool/Legacy/schools/mobileScheduleMonthly";
const DATA_DIR = ".naeron";
const STATE_FILE = path.join(DATA_DIR, "state.json");
const PROFILE_DIR = path.join(DATA_DIR, "profile");

const env = name => {
  const v = (process.env[name] || "").trim();
  if (!v) throw new Error(`Eksik secret: ${name}`);
  return v;
};
const CFG = {
  username: env("NAERON_USERNAME"),
  password: env("NAERON_PASSWORD"),
  userID: Number(env("NAERON_USER_ID")),
  schoolID: Number(process.env.NAERON_SCHOOL_ID || 9),
  sGroups: (process.env.NAERON_SGROUPS || "").split(",").map(s => Number(s.trim())).filter(Boolean),
  telegramToken: env("TELEGRAM_TOKEN"),
  chatID: env("TELEGRAM_CHAT_ID")
};
const MODE = (process.env.MODE || "normal").trim().toLowerCase();
const IS_SCHEDULED = process.env.GITHUB_EVENT_NAME === "schedule" || (process.env.GITHUB_EVENT_NAME === "workflow_dispatch" && MODE === "normal");

// LOG — herkese açık depoda isim/uçuş detayı yazılmaz, sadece sayılar
const log = m => console.log(`[${new Date().toLocaleTimeString("tr-TR")}] ${m}`);

// DURUM
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, "utf8")); }
  catch (_) { return {}; }
}
function saveState(s) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(s));
}

// TARİH / SAAT (TZ=Europe/Istanbul workflow'da ayarlı)
const pad = n => String(n).padStart(2, "0");
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
function getTomorrow() { const d = new Date(); d.setDate(d.getDate() + 1); return ymd(d); }
const formatDateTR = s => { const p = s.split("-"); return `${p[2]}.${p[1]}.${p[0]}`; };
function utcTime(m) { const n = Number(m); return Number.isFinite(n) ? `${pad(Math.floor(n / 60))}:${pad(n % 60)}` : "--:--"; }
function formatDuration(m) {
  if (m == null || m === "") return "-";
  const n = Math.round(Number(m));
  if (!Number.isFinite(n) || n < 0) return String(m);
  return `${pad(Math.floor(n / 60))}:${pad(n % 60)}`;
}

function getReportSlot() {
  if (!IS_SCHEDULED) return null;
  const d = new Date(), m = d.getHours() * 60 + d.getMinutes();
  if (m >= 990 && m < 1020) return "16:30";
  if (m >= 1020 && m < 1050) return "17:00";
  if (m >= 1050 && m < 1080) return "17:30";
  if (m >= 1080 && m < 1110) return "18:00";
  if (m >= 1110 && m < 1140) return "18:30";
  return null;
}
const REPORT_SLOT = getReportSlot();
const IS_FINAL = REPORT_SLOT === "18:30" || MODE === "final";

// TELEGRAM
async function sendTelegram(text) {
  const r = await fetch(`https://api.telegram.org/bot${CFG.telegramToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: CFG.chatID, text })
  });
  const j = await r.json().catch(() => null);
  if (!j || j.ok !== true) throw new Error("Telegram gönderim hatası: " + (j && j.description || r.status));
  log("Telegram mesajı gönderildi.");
}

// UÇUŞ BİÇİMLEME
const getFlightID = f => String(f?.m_ID ?? f?.flightID ?? f?.flightId ?? f?.id ?? "");
function formatFlight(f) {
  return [
    `🛩️ Uçak: ${f.aircraftName_ || "-"}`,
    `📋 Görev: ${f.dutyName_ || "-"}`,
    `📅 Tarih: ${f.flightDate ? formatDateTR(String(f.flightDate).slice(0, 10)) : "-"}`,
    `⏰ Saat: ${utcTime(f.takeof)} - ${utcTime(f.landing)} UTC`,
    `👨‍✈️ Hoca: ${f.instructorName_ || "-"}`,
    `⏱️ Süre: ${formatDuration(f.duration)}`,
    `📍 Kalkış-İniş: ${f.baseFromName_ || "-"} → ${f.baseToName_ || "-"}`,
    `🆔 Uçuş ID: ${getFlightID(f) || "-"}`
  ].join("\n");
}
const LABELS = {
  flightDate: "Tarih", planDate: "Plan tarihi", takeof: "Kalkış saati (UTC)",
  landing: "İniş saati (UTC)", aircraftName_: "Uçak", instructorName_: "Hoca",
  studentName_: "Öğrenci", dutyName_: "Görev", duration: "Süre",
  baseFromName_: "Kalkış meydanı", baseToName_: "İniş meydanı", type: "Uçuş türü",
  flightPlanSent: "Uçuş planı gönderim durumu", canceled: "İptal durumu",
  pTakeof: "Planlanan kalkış saati", pLanding: "Planlanan iniş saati"
};
function snapshot(f) {
  const s = {};
  for (const k of Object.keys(LABELS)) s[k] = f?.[k] == null ? "" : String(f[k]).trim();
  return s;
}
function displayValue(k, v) {
  if (v === "" || v == null) return "-";
  if (k === "flightDate" || k === "planDate") return /^\d{4}-\d{2}-\d{2}/.test(v) ? formatDateTR(v.slice(0, 10)) : v;
  if (["takeof", "landing", "pTakeof", "pLanding"].includes(k)) { const n = Number(v); return Number.isFinite(n) ? utcTime(n) + " UTC" : v; }
  if (k === "duration") return formatDuration(v);
  if (k === "flightPlanSent" || k === "canceled") {
    const x = v.toLowerCase();
    if (["1", "true", "yes"].includes(x)) return "Evet";
    if (["0", "false", "no"].includes(x)) return "Hayır";
  }
  return v;
}
const sortFlights = fl => fl.slice().sort((a, b) => Number(a.takeof) - Number(b.takeof));

// NAERON
async function waitRuntime(page) {
  await page.waitForFunction(
    () => window.NaeronRuntime && window.NaeronRuntime.client &&
          typeof window.NaeronRuntime.client.api === "function",
    null, { timeout: 60000 }
  );
}

async function callFlights(page, payload) {
  return page.evaluate(async ({ endpoint, payload }) => {
    try {
      const res = await window.NaeronRuntime.client.api(endpoint, payload, { method: "POST" });
      const data = res && res.data && typeof res.data === "object" ? res.data : res;
      if (!data || !Array.isArray(data.flights)) {
        return { ok: false, error: "Beklenmeyen yanıt biçimi: " + JSON.stringify(Object.keys(data || {})) };
      }
      return { ok: true, flights: data.flights };
    } catch (e) {
      return { ok: false, code: e && e.code, status: e && e.status, error: String(e && e.message ? e.message : e) };
    }
  }, { endpoint: FLIGHTS_ENDPOINT, payload });
}

async function loginViaRuntime(page) {
  return page.evaluate(async ({ username, password, schoolID }) => {
    try {
      const r = await window.NaeronRuntime.login({
        username, password,
        schoolID, school: schoolID, schoolCode: "afa", domain: "afa.naeron.com",
        userType: "student", type: "student", accountType: "student", loginType: "student",
        remember: true, rememberMe: true
      });
      return { ok: true, keys: r && typeof r === "object" ? Object.keys(r) : typeof r };
    } catch (e) {
      let src = "";
      try {
        const a = window.NaeronRuntime.client.auth;
        src = Function.prototype.toString.call(a._performLogin).slice(0, 2500);
      } catch (_) {}
      return { ok: false, code: e && e.code, error: String(e && e.message ? e.message : e), src };
    }
  }, { username: CFG.username, password: CFG.password, schoolID: CFG.schoolID });
}

// Giriş ekranını elle doldurur gibi: Okul → AFA, Öğrenci, kullanıcı adı, şifre, Giriş yap
async function loginViaForm(page) {
  log("Giriş formu dolduruluyor...");
  const pw = page.locator('input[type="password"]').first();
  await pw.waitFor({ state: "visible", timeout: 30000 });

  // Okul seçimi (yerel <select> ise)
  const selects = page.locator("select");
  for (let i = 0; i < await selects.count(); i++) {
    const sel = selects.nth(i);
    const value = await sel.evaluate(el => {
      const o = Array.from(el.options).find(o => /afa|atlantic/i.test(o.textContent || ""));
      return o ? o.value : null;
    });
    if (value != null) { await sel.selectOption(value); log("Okul seçildi."); break; }
  }

  // Öğrenci sekmesi
  const tab = page.getByText("Öğrenci", { exact: true }).first();
  if (await tab.count()) { await tab.click().catch(() => {}); }

  // Kullanıcı adı: Şifre alanından önceki görünür metin alanı
  let user = page.getByLabel("Kullanıcı Adı");
  if (!(await user.count())) {
    user = page.locator('input:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])').filter({ visible: true }).last();
  }
  await user.first().fill(CFG.username);
  await pw.fill(CFG.password);

  await page.getByRole("button", { name: /giriş yap/i }).first().click();

  // Giriş tamamlanınca oturum açılır
  await page.waitForFunction(async () => {
    try {
      const a = window.NaeronRuntime && window.NaeronRuntime.client && window.NaeronRuntime.client.auth;
      return !!(a && await a.isAuthenticated());
    } catch (_) { return false; }
  }, null, { timeout: 45000, polling: 1000 }).catch(() => {});

  // Ekranda hata mesajı var mı?
  const err = await page.locator('[role="alert"], .error, .alert, .toast').allInnerTexts().catch(() => []);
  if (err.length) log("Giriş ekranı mesajı: " + err.join(" | ").slice(0, 200));
}

async function login(page) {
  log("Naeron oturumu yok, giriş yapılıyor...");
  const r = await loginViaRuntime(page);
  if (r.ok) {
    log("Naeron girişi başarılı (doğrudan).");
  } else {
    log(`Doğrudan giriş olmadı (${r.code || "-"}): ${r.error}`);
    if (r.src) console.log("TEŞHİS _performLogin:\n" + r.src);
    await page.goto(WEB, { waitUntil: "domcontentloaded", timeout: 60000 });
    try {
      await loginViaForm(page);
    } catch (e) {
      const inputs = await page.locator("input, select, button").evaluateAll(els =>
        els.map(e => `${e.tagName.toLowerCase()}[type=${e.type || ""}][name=${e.name || ""}][id=${e.id || ""}] ${(e.innerText || e.placeholder || "").slice(0, 30)}`)
      ).catch(() => []);
      console.log("TEŞHİS form alanları:\n" + inputs.join("\n"));
      throw new Error("Giriş formu doldurulamadı: " + String(e.message || e).slice(0, 200));
    }
  }
  await page.goto(WEB, { waitUntil: "domcontentloaded", timeout: 60000 });
  await waitRuntime(page);
}

async function getTomorrowFlights(tomorrow) {
  const y = Number(tomorrow.slice(0, 4)), mo = Number(tomorrow.slice(5, 7));
  const payload = {
    startDate: `${y}-${pad(mo)}-01`,
    endDate: new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10),
    userID: CFG.userID, userType: "student",
    sGroups: CFG.sGroups, clientStudents: []
  };

  const ctx = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true, locale: "tr-TR", timezoneId: "Europe/Istanbul"
  });
  try {
    const page = ctx.pages()[0] || await ctx.newPage();
    await page.goto(WEB, { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitRuntime(page);

    let r = await callFlights(page, payload);
    if (!r.ok) {
      log(`İlk istek başarısız (${r.code || r.status || "-"}): ${r.error}`);
      await login(page);
      r = await callFlights(page, payload);
    }
    if (!r.ok) throw new Error(`Naeron uçuş verisi alınamadı (${r.code || r.status || "-"}): ${r.error}`);

    log("Aylık toplam uçuş kaydı: " + r.flights.length);
    const tf = r.flights.filter(f => f.flightDate && String(f.flightDate).slice(0, 10) === tomorrow);
    log("Yarının uçuş sayısı: " + tf.length);
    return tf;
  } finally {
    await ctx.close();
  }
}

// DEĞİŞİKLİK TAKİBİ
async function processState(state, flights, tomorrow) {
  const current = {};
  for (const f of flights) { const id = getFlightID(f); if (id) current[id] = snapshot(f); }
  const prev = state.seenDate === tomorrow && state.flights ? state.flights : {};

  const curIDs = Object.keys(current), prevIDs = Object.keys(prev);
  const added = curIDs.filter(id => !prevIDs.includes(id));
  const removed = prevIDs.filter(id => !curIDs.includes(id));
  log(`Yeni: ${added.length}, kalkan: ${removed.length}`);

  const addedFlights = sortFlights(flights.filter(f => added.includes(getFlightID(f))));
  if (addedFlights.length) {
    await sendTelegram(
      `✈️ Yarın ${addedFlights.length} Uçuşun Var\n\n` +
      addedFlights.map((f, i) => `${i + 1}. UÇUŞ\n\n${formatFlight(f)}`).join("\n\n━━━━━━━━━━━━━━\n\n")
    );
  }
  if (removed.length) {
    await sendTelegram(["❌ Planlanan uçuş listeden kalktı", `Kalan uçuş sayısı: ${curIDs.length}`, "",
      ...removed.map(id => `🆔 Uçuş ID: ${id}`)].join("\n"));
  }
  for (const id of curIDs) {
    if (!prev[id]) continue;
    const changes = Object.keys(LABELS)
      .filter(k => (prev[id][k] ?? "") !== (current[id][k] ?? ""))
      .map(k => `• ${LABELS[k]}: ${displayValue(k, prev[id][k] ?? "")} → ${displayValue(k, current[id][k] ?? "")}`);
    if (!changes.length) continue;
    const f = flights.find(x => getFlightID(x) === id);
    await sendTelegram(["🔄 PLANLI UÇUŞ BİLGİSİ DEĞİŞTİ", `🆔 Uçuş ID: ${id}`, "", ...changes, "",
      "📋 Güncel uçuş bilgileri:", formatFlight(f)].join("\n"));
  }

  state.seenDate = tomorrow;
  state.flights = current;
  saveState(state);
}

async function sendEmptyReportIfNeeded(state, flights) {
  if (!REPORT_SLOT || REPORT_SLOT === "18:30" || flights.length > 0) return;
  const t = today();
  if (!state.emptyReports || state.emptyReports.date !== t) state.emptyReports = { date: t, slots: [] };
  if (state.emptyReports.slots.includes(REPORT_SLOT)) return;
  await sendTelegram("❌✈️ Yarın Uçuş Yok!\n\nℹ️ Henüz yarına planlı uçuşun yok!");
  state.emptyReports.slots.push(REPORT_SLOT);
  saveState(state);
  log("Uçuş yok bildirimi gönderildi: " + REPORT_SLOT);
}

async function sendFinalSummary(state, flights, tomorrow) {
  const t = today();
  if (state.finalDate === t) { log("Gün özeti bugün zaten gönderilmiş."); return; }
  const header = `📋 GÜN ÖZETİ — Yarın (${formatDateTR(tomorrow)})`;
  if (flights.length) {
    await sendTelegram(`${header}\n\n✈️ Yarın ${flights.length} Uçuşun Var\n\n` +
      sortFlights(flights).map((f, i) => `${i + 1}. UÇUŞ\n\n${formatFlight(f)}`).join("\n\n━━━━━━━━━━━━━━\n\n"));
  } else {
    await sendTelegram(`${header}\n\n❌✈️ Yarın Uçuş Yok!\n\nℹ️ Henüz yarına planlı uçuşun yok!`);
  }
  state.finalDate = t;
  saveState(state);
  log("Gün özeti gönderildi.");
}

// ANA PROGRAM
const state = loadState();
try {
  log(`Mod: ${MODE} | Tetikleyici: ${process.env.GITHUB_EVENT_NAME || "elle"} | Rapor dilimi: ${REPORT_SLOT || "yok"}`);
  const tomorrow = getTomorrow();
  const flights = await getTomorrowFlights(tomorrow);

  if (MODE === "test") {
    await sendTelegram(`🧪 Sunucu testi başarılı\nYarın (${formatDateTR(tomorrow)}) için ${flights.length} uçuş görünüyor.`);
  } else {
    await processState(state, flights, tomorrow);
    await sendEmptyReportIfNeeded(state, flights);
    if (IS_FINAL) await sendFinalSummary(state, flights, tomorrow);
  }
  if (state.lastError) { delete state.lastError; saveState(state); }
  log("TAMAMLANDI");
} catch (e) {
  const msg = String(e?.message || e);
  console.error("HATA: " + msg);
  // Aynı hatayı her 10 dakikada bir göndermesin: günde bir kez
  const key = today() + "|" + msg;
  if (state.lastError !== key) {
    try { await sendTelegram("⚠️ Naeron sunucu kontrolü hata verdi\n" + msg); } catch (_) {}
    state.lastError = key;
    saveState(state);
  }
  process.exitCode = 1;
}
