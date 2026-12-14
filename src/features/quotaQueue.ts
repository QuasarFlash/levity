// „Ausführen, wenn das Kontingent zurück ist“: hält eine Nachricht je Chat zurück und schickt sie zur Rücksetzzeit ab.
import type { ConfigOption, Mention, QuotaWait, UsageGroup } from "../shared/protocol";
import { checkModelQuota, resetTime } from "../shared/quota";

const RETRY_MS = 10 * 60_000;
const SLACK_MS = 60_000; // nach der Rücksetzung kurz warten, bis agy das neue Kontingent meldet
const MAX_TIMER_MS = 2_147_000_000;

export interface QuotaQueueTarget {
  configOptions: ConfigOption[];
  post(msg: { type: "quotaWait"; wait: QuotaWait | null } | { type: "sendPrompt"; text: string; mentions?: Mention[] }): void;
}

interface Waiting { text: string; mentions?: Mention[]; timer: NodeJS.Timeout; wait: QuotaWait }

/** Wartezeit bis zur nächsten Prüfung. */
export function waitDelay(resetAt: string | undefined, now = Date.now()): number {
  const t = resetAt ? Date.parse(resetAt) : NaN;
  if (!Number.isFinite(t)) return RETRY_MS;
  return Math.min(MAX_TIMER_MS, Math.max(SLACK_MS, t - now + SLACK_MS));
}

const modelOption = (opts: ConfigOption[]) => opts.find((o) => o.id === "model" || o.category === "model");

export class QuotaQueue {
  private waits = new Map<QuotaQueueTarget, Waiting>();

  constructor(
    private readonly usage: () => UsageGroup[] | undefined,
    private readonly freshUsage: () => Promise<UsageGroup[] | undefined>,
    private readonly onSent: (target: QuotaQueueTarget) => void,
  ) {}

  queue(target: QuotaQueueTarget, text: string, mentions?: Mention[]): void {
    this.cancel(target, false);
    this.schedule(target, text, mentions, this.usage());
  }

  private schedule(target: QuotaQueueTarget, text: string, mentions: Mention[] | undefined, usage: UsageGroup[] | undefined): void {
    const check = checkModelQuota(modelOption(target.configOptions), usage);
    const reset = check ? resetTime(check.group) : undefined;
    const delay = waitDelay(reset);
    const wait: QuotaWait = { text, group: check?.group.name, resetAt: new Date(Date.now() + delay).toISOString() };
    const timer = setTimeout(() => void this.fire(target), delay);
    this.waits.set(target, { text, mentions, timer, wait });
    target.post({ type: "quotaWait", wait });
  }

  private async fire(target: QuotaQueueTarget): Promise<void> {
    const w = this.waits.get(target);
    if (!w) return;
    const usage = await this.freshUsage().catch(() => undefined);
    if (this.waits.get(target) !== w) return; // inzwischen abgebrochen
    if (!usage || checkModelQuota(modelOption(target.configOptions), usage)) {
      this.schedule(target, w.text, w.mentions, usage ?? this.usage()); // Fehler oder noch leer: später erneut
      return;
    }
    this.waits.delete(target);
    target.post({ type: "quotaWait", wait: null });
    target.post({ type: "sendPrompt", text: w.text, mentions: w.mentions });
    this.onSent(target);
  }

  cancel(target: QuotaQueueTarget, notify = true): void {
    const w = this.waits.get(target);
    if (!w) return;
    clearTimeout(w.timer);
    this.waits.delete(target);
    if (notify) target.post({ type: "quotaWait", wait: null });
  }

  dispose(): void {
    for (const w of this.waits.values()) clearTimeout(w.timer);
    this.waits.clear();
  }
}
