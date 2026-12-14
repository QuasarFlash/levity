// Dezenter, abhängigkeitsfreier Benachrichtigungston per Web Audio API (opt-in).
let ctx: AudioContext | null = null;

export function playChime(kind: "done" | "approval"): void {
  try {
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return;
    if (!ctx) ctx = new Ctor();
    const audio = ctx;
    const play = () => {
      try {
        const now = audio.currentTime;
        const notes = kind === "approval" ? [659.25, 880] : [523.25, 659.25];
        notes.forEach((freq, i) => {
          const osc = audio.createOscillator();
          const gain = audio.createGain();
          osc.type = "sine";
          osc.frequency.value = freq;
          const t0 = now + i * 0.11;
          gain.gain.setValueAtTime(0.0001, t0);
          gain.gain.exponentialRampToValueAtTime(0.06, t0 + 0.02);
          gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.22);
          osc.connect(gain);
          gain.connect(audio.destination);
          osc.start(t0);
          osc.stop(t0 + 0.24);
        });
      } catch {
        // Audio blockiert oder nicht verfügbar
      }
    };
    if (audio.state === "suspended") void audio.resume().then(play, () => {});
    else play();
  } catch {
    // Audio blockiert oder nicht verfügbar → still ignorieren
  }
}
