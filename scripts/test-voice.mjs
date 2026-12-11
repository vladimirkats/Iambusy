// Voice input: a phrase said in two parts with a pause, where the browser ends the first
// recognition session by itself (Safari on iPhone does). The text must be joined and
// listening must end about SILENCE_MS after the last word, not at the first pause.
let sessions = 0;
class FakeRec {
  start() {
    const n = ++sessions;
    const say = (t, final, at) => setTimeout(() => this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: t }], { isFinal: final })] }), at);
    if (n === 1) { say("Call the", false, 200); say("Call the notary", true, 600); setTimeout(() => this.onend?.(), 1500); }
    if (n === 2) { say("tomorrow urgent", true, 400); }
  }
  stop() { setTimeout(() => this.onend?.(), 10); }
  abort() {}
}
globalThis.window = { SpeechRecognition: FakeRec };
globalThis.localStorage = { getItem: () => null, setItem() {} };
Object.defineProperty(globalThis, "navigator", { value: { language: "en" }, configurable: true });
const { listen } = await import(new URL("../public/voice.js", import.meta.url).href);
const t0 = Date.now();
const texts = [];
const l = listen({ onText: (t) => texts.push(t) });
const out = await l.promise;
const ms = Date.now() - t0;
console.log(JSON.stringify(out), "sessions:", sessions, "ended after ms:", ms);
if (out !== "Call the notary tomorrow urgent") throw new Error("wrong text");
if (ms < 3500 || ms > 4600) throw new Error("wrong timing");
console.log("voice: ok");
