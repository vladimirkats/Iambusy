// Voice input: the browser's own speech recognition (Chrome, Edge, Safari) and a small
// parser that turns a spoken phrase into a task: title, due date, priority and domain.

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
export const voiceSupported = Boolean(Recognition);

export const VOICE_LANGS = [
  ["en-US", "English"],
  ["it-IT", "Italiano"],
  ["ru-RU", "Русский"],
  ["he-IL", "עברית"],
];

export function voiceLang() {
  try {
    const saved = localStorage.getItem("voiceLang");
    if (saved) return saved;
  } catch {}
  const nav = (navigator.language || "en").slice(0, 2);
  return { it: "it-IT", ru: "ru-RU", he: "he-IL", iw: "he-IL" }[nav] || "en-US";
}
export function setVoiceLang(l) {
  try { localStorage.setItem("voiceLang", l); } catch {}
}

// How long a pause ends the phrase, and how long to wait for the first word.
export const SILENCE_MS = 2500;
const FIRST_WORD_MS = 8000;

/**
 * Listens until the speaker pauses (SILENCE_MS after the last word) or stop() is called.
 * Browsers end recognition on their own after a short pause (Safari on iPhone often does);
 * then it starts again and keeps adding to the same phrase.
 * onText(text, final) is called as words arrive; onPause(msLeft) while waiting out a pause.
 * Resolves with the whole text.
 */
export function listen({ lang = voiceLang(), onText, onPause } = {}) {
  let rec = null;
  let done = false;
  let finish = () => {};
  const promise = new Promise((resolve, reject) => {
    if (!Recognition) return reject(new Error("Voice input isn't supported in this browser. Try Chrome or Safari."));
    let before = ""; // text from earlier recognition sessions
    let sessionFinal = "";
    let interim = "";
    let lastWord = 0;
    const startedAt = Date.now();
    let restarts = 0;
    const text = () => [before, sessionFinal + interim].map((x) => x.trim()).filter(Boolean).join(" ");
    let timer = null;
    finish = () => {
      if (done) return;
      done = true;
      clearInterval(timer);
      try { rec?.stop(); } catch {}
      resolve(text());
    };
    // Checks the clock: ends after a pause, or when nobody spoke at all.
    timer = setInterval(() => {
      const now = Date.now();
      if (!lastWord) {
        if (now - startedAt > FIRST_WORD_MS) finish();
        return;
      }
      const left = SILENCE_MS - (now - lastWord);
      if (left <= 0) finish();
      else if (left < SILENCE_MS - 700) onPause?.(left);
    }, 200);

    const begin = () => {
      rec = new Recognition();
      rec.lang = lang;
      rec.interimResults = true;
      rec.continuous = true;
      rec.maxAlternatives = 1;
      sessionFinal = "";
      interim = "";
      rec.onresult = (e) => {
        let fin = "";
        interim = "";
        // Rebuild from all results: some browsers resend earlier ones.
        for (let i = 0; i < e.results.length; i++) {
          const r = e.results[i];
          if (r.isFinal) fin += r[0].transcript;
          else interim += r[0].transcript;
        }
        sessionFinal = fin;
        lastWord = Date.now();
        onText?.(text(), false);
      };
      rec.onerror = (e) => {
        if (done) return;
        if (e.error === "no-speech" || e.error === "aborted") return; // onend decides what's next
        done = true;
        clearInterval(timer);
        const msg =
          e.error === "not-allowed" || e.error === "service-not-allowed"
            ? "Microphone access is blocked. Allow it in the browser settings."
            : e.error === "network"
              ? "Voice recognition needs an internet connection."
              : "Voice input failed. Try again.";
        if (text()) resolve(text());
        else reject(new Error(msg));
      };
      rec.onend = () => {
        if (done) return;
        // The browser stopped by itself. Keep listening while the pause is still short.
        before = text();
        sessionFinal = "";
        interim = "";
        const quietFor = lastWord ? Date.now() - lastWord : Date.now() - startedAt;
        const limit = lastWord ? SILENCE_MS : FIRST_WORD_MS;
        if (quietFor < limit && restarts < 20) {
          restarts++;
          try {
            begin();
          } catch {
            finish();
          }
        } else finish();
      };
      rec.start();
    };
    begin();
  });
  return {
    promise,
    stop: () => finish(),
    abort: () => {
      done = true;
      try { rec?.abort(); } catch {}
    },
  };
}

// ---------- phrase parser ----------
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const plus = (base, n) => { const d = new Date(base); d.setDate(d.getDate() + n); return d; };
const nextWeekday = (base, wd) => { const add = ((wd - base.getDay() + 7) % 7) || 7; return plus(base, add); };

// Words are matched as whole words in any script (\b does not work for Cyrillic or Hebrew).
const L = "\\p{L}";
const word = (src) => new RegExp(`(?<![${L}])(?:${src})(?![${L}])`, "iu");

const DAY_WORDS = [
  // [regex source, offset in days]
  ["the day after tomorrow|day after tomorrow|dopodomani|послезавтра|מחרתיים", 2],
  ["tomorrow|domani|завтра|מחר", 1],
  ["today|tonight|this evening|oggi|stasera|сегодня|вечером|היום|הערב", 0],
];
const NEXT_WEEK = "next week|la settimana prossima|la prossima settimana|settimana prossima|prossima settimana|на следующей неделе|следующей неделе|בשבוע הבא";
// Sunday = 0 … Saturday = 6
const WEEKDAYS = [
  ["sunday|domenica|воскресенье|воскресеньям|יום ראשון", 0],
  ["monday|lunedì|lunedi|понедельник|יום שני", 1],
  ["tuesday|martedì|martedi|вторник|יום שלישי", 2],
  ["wednesday|mercoledì|mercoledi|среду|среда|יום רביעי", 3],
  ["thursday|giovedì|giovedi|четверг|יום חמישי", 4],
  ["friday|venerdì|venerdi|пятницу|пятница|יום שישי", 5],
  ["saturday|sabato|субботу|суббота|שבת", 6],
];
const IN_DAYS = /(?<![\p{L}])(?:in|tra|fra|через|בעוד)\s+(\d{1,2})\s+(?:days?|giorni|giorno|дн(?:я|ей|ь)|ימים)(?![\p{L}])/iu;
const PRIORITY = [
  ["urgent|urgently|asap|as soon as possible|top priority|high priority|urgente|subito|срочно|срочная|срочный|דחוף", 3],
  ["important|importante|важно|важная|важный|חשוב", 2],
  ["low priority|not urgent|whenever|non urgente|не срочно|לא דחוף", 1],
];
// Small words left hanging once a date or domain is cut out.
const DANGLING = /(?<![\p{L}])(?:on|by|for|in|at|due|per|entro|nel|nella|in|di|для|в|во|на|к|до|ב|ל|עד)(?![\p{L}])\s*$/iu;
const LEADING = /^(?:(?:please|remind me to|remember to|i need to|i have to|need to|add( a)? task( to)?|new task|ricordami di|devo|напомни(?:ть)?|нужно|надо|задача|תזכיר לי)[\s,:]+)+/iu;

function cut(text, re) {
  const m = text.match(re);
  if (!m) return { text, hit: false };
  // Also drop a preposition that introduced the cut phrase ("on Friday", "в пятницу", "per domani").
  const before = text.slice(0, m.index).replace(/(?<![\p{L}])(?:on|by|for|due|until|per|entro|в|во|на|до|к|ב|עד)\s*$/iu, "");
  return { text: (before + " " + text.slice(m.index + m[0].length)).replace(/\s{2,}/g, " ").trim(), hit: true, match: m };
}

/**
 * parseTask("Call the notary tomorrow, urgent, in Real estate", domains)
 * → { title: "Call the notary", dueDate: "2026-12-11", priority: 3, domainId: 4, found: [...] }
 */
export function parseTask(spoken, domains = [], now = new Date()) {
  let text = ` ${String(spoken || "").trim()} `.replace(/\s+/g, " ");
  const found = [];
  let dueDate = null;
  let priority = 0;
  let domainId = null;

  // Domain: the longest domain name heard, with an optional "in / for / в / per" before it.
  const byLength = [...domains].sort((a, b) => b.name.length - a.name.length);
  for (const d of byLength) {
    const name = d.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(?<![\\p{L}])(?:(?:in|into|for|to|under|per|nel|nella|in|для|в|во|ב|ל)\\s+)?(?:the\\s+)?${name}(?:\\s+(?:domain|project|list|progetto|проект(?:е)?|домен(?:е)?))?(?![\\p{L}])`, "iu");
    const r = cut(text, re);
    if (r.hit) { text = r.text; domainId = d.id; found.push({ kind: "domain", label: d.name }); break; }
  }

  // Due date.
  let r = cut(text, IN_DAYS);
  if (r.hit) { text = r.text; dueDate = ymd(plus(now, Number(r.match[1]))); }
  if (!dueDate) {
    r = cut(text, word(NEXT_WEEK));
    if (r.hit) { text = r.text; dueDate = ymd(nextWeekday(now, 1)); }
  }
  if (!dueDate) {
    for (const [src, off] of DAY_WORDS) {
      r = cut(text, word(src));
      if (r.hit) { text = r.text; dueDate = ymd(plus(now, off)); break; }
    }
  }
  if (!dueDate) {
    for (const [src, wd] of WEEKDAYS) {
      r = cut(text, word(`(?:next |this |coming |prossimo |prossima |следующ(?:ий|ую|ее) )?(?:${src})`));
      if (r.hit) { text = r.text; dueDate = ymd(nextWeekday(now, wd)); break; }
    }
  }
  if (dueDate) found.push({ kind: "due", value: dueDate });

  // Priority.
  for (const [src, p] of PRIORITY) {
    r = cut(text, word(src));
    if (r.hit) { text = r.text; priority = p; found.push({ kind: "priority", value: p }); break; }
  }

  let title = text
    .replace(/[,;.!]+(?=\s|$)/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .replace(LEADING, "");
  for (let i = 0; i < 3; i++) title = title.replace(DANGLING, "").trim();
  title = title.replace(/^[,;:\-–—\s]+|[,;:\-–—\s]+$/g, "");
  if (title) title = title.charAt(0).toUpperCase() + title.slice(1);
  return { title: title || String(spoken || "").trim(), dueDate, priority, domainId, found };
}
