// „Ausführen, wenn das Kontingent zurück ist“: hält eine Nachricht je Chat zurück und schickt sie zur Rücksetzzeit ab.
import type { ConfigOption, Mention, PromptExtras, QuotaWait, UsageGroup } from "../shared/protocol";
import { checkModelQuota, resetTime } from "../shared/quota";

const RETRY_MS = 10 * 60_000;
const SLACK_MS = 60_000; // nach der Rücksetzung kurz warten, bis agy das neue Kontingent meldet
const NEXT_MS = 5_000; // Abstand zwischen mehreren zurückgehaltenen Nachrichten
const MAX_TIMER_MS = 2_147_000_000;

export interface QuotaQueueTarget {
  configOptions: ConfigOption[];
  post(msg: { type: "quotaWait"; wait: QuotaWait | null } | { type: "sendPrompt"; text: string; mentions?: Mention[]; extras?: PromptExtras }): void;
}

interface Message { text: string; mentions?: Mention[]; extras?: PromptExtras }
interface Waiting { messages: Message[]; timer: NodeJS.Timeout; wait: QuotaWait }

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

  /** Weitere Nachrichten desselben Chats reihen sich hinten ein. */
  queue(target: QuotaQueueTarget, text: string, mentions?: Mention[], extras?: PromptExtras): void {
    const earlier = this.waits.get(target)?.messages ?? [];
    this.cancel(target, false);
    this.schedule(target, [...earlier, { text, mentions, extras }], this.usage());
  }

  private schedule(target: QuotaQueueTarget, messages: Message[], usage: UsageGroup[] | undefined, delayMs?: number): void {
    const check = checkModelQuota(modelOption(target.configOptions), usage);
    const reset = check ? resetTime(check.group) : undefined;
    const delay = delayMs ?? waitDelay(reset);
    const more = messages.length > 1 ? ` (+${messages.length - 1})` : "";
    const wait: QuotaWait = { text: messages[0].text + more, group: check?.group.name, resetAt: new Date(Date.now() + delay).toISOString() };
    const timer = setTimeout(() => void this.fire(target), delay);
    this.waits.set(target, { messages, timer, wait });
    target.post({ type: "quotaWait", wait });
  }

  private async fire(target: QuotaQueueTarget): Promise<void> {
    const w = this.waits.get(target);
    if (!w) return;
    const usage = await this.freshUsage().catch(() => undefined);
    if (this.waits.get(target) !== w) return; // inzwischen abgebrochen
    if (!usage || checkModelQuota(modelOption(target.configOptions), usage)) {
      this.schedule(target, w.messages, usage ?? this.usage()); // Fehler oder noch leer: später erneut
      return;
    }
    this.waits.delete(target);
    const [next, ...rest] = w.messages;
    if (rest.length) this.schedule(target, rest, usage, NEXT_MS); // einzeln, damit die Webview keine verschluckt
    else target.post({ type: "quotaWait", wait: null });
    target.post({ type: "sendPrompt", text: next.text, mentions: next.mentions, extras: next.extras });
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
