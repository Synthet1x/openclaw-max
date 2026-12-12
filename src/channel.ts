import { resolvePayloadKeyboardButtons, toInlineKeyboardAttachment } from "./keyboards.js";
/**
 * MAX channel plugin for OpenClaw.
 *
 * Supports two delivery modes:
 *  - Webhook (recommended for production): configure `channels.max.webhookUrl`
 *  - Long polling (default, works everywhere)
 *
 * MAX Bot API: https://dev.max.ru/docs-api
 */

import {
  buildChannelConfigSchema,
  DEFAULT_ACCOUNT_ID,
  setAccountEnabledInConfigSection,
} from "openclaw/plugin-sdk/core";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { z } from "zod";
import { listAccountIds, resolveAccount } from "./accounts.js";
import {
  sendMessageWithKeyboard,
  setMyCommands,
  sendDm,
  sendToChat,
  sendMessageWithAttachment,
  editMessage,
  deleteMessage,
  sendTypingAction,
  getUpdates,
  subscribeWebhook,
  deleteWebhook,
  getBotInfo,
  getUploadUrl,
  uploadFile,
  configureMaxTransport,
} from "./client.js";
import { getMaxRuntime } from "./runtime.js";
import { createWebhookHandler, handleUpdate } from "./webhook-handler.js";
import { renderTaskList } from "./tasklist.js";
import {
  StageAnimator,
  extractPlan,
  extractPlanHeader,
  hasAnimatablePlan,
  substitutePlan,
  isAnimatableCorePlan,
  renderCorePlan,
  type CorePlanStep,
} from "./plan.js";
import type { ResolvedMaxAccount, WebhookDeliverMsg } from "./types.js";
import { t, resolveLang, DEFAULT_LANG, type Lang } from "./i18n.js";

const CHANNEL_ID = "max";

/** Active typing-stop callbacks keyed by unique instance id — lets sendMedia stop all typing */
const activeTypingStops = new Map<string, () => void>();
let typingStopSeq = 0;

/**
 * Monotonic inbound counter per account+chat, bumped for every user message
 * (or button callback) dispatched into a turn. A streaming deliverer snapshots
 * it when it opens a draft; a higher value at finalization means the user
 * wrote while the draft was alive, so the draft is buried above their messages
 * and the answer must be re-sent at the bottom instead of edited in place.
 * Exported for unit tests.
 */
const inboundSeqByChat = new Map<string, number>();

export function bumpInboundSeq(accountId: string, chatId: string): void {
  const key = `${accountId}:${chatId}`;
  inboundSeqByChat.set(key, (inboundSeqByChat.get(key) ?? 0) + 1);
}

export function inboundSeqFor(accountId: string, chatId: string): number {
  return inboundSeqByChat.get(`${accountId}:${chatId}`) ?? 0;
}

/**
 * Fold one streamed chunk into the answer accumulated so far.
 *
 * The core can deliver the same reply in three shapes:
 *   - a growing full frame (chunk starts with what we already have);
 *   - a shorter re-project of it (we already have more);
 *   - a separate piece of the same answer (long replies are split by paragraph,
 *     and the blank line between pieces is dropped).
 * Older code treated the third shape as a full frame and replaced everything,
 * which is exactly how a long answer ended up as only its last paragraph.
 * Exported for unit tests.
 */
export function mergeAnswerChunk(acc: string, chunk: string, isDelta = false): string {
  if (!acc) return chunk;
  if (isDelta) return acc + chunk;
  if (!chunk) return acc;
  if (chunk === acc) return acc;
  if (chunk.startsWith(acc)) return chunk; // growth: full frame
  if (acc.startsWith(chunk)) return acc; // stale/shorter replay: keep the longer text

  // If chunk is already wholly contained inside acc (e.g. core delivers block
  // slices after onPartialToken already streamed the full answer, such as
  // paragraph 2/3 of the same reply), keep acc without duplicating the tail.
  if (acc.includes(chunk)) return acc;

  // Whitespace differs between frames (the core drops/keeps the paragraph break
  // depending on the frame), so compare normalized text before deciding that a
  // chunk is a separate piece of the answer.
  const na = normalizeForCompare(acc);
  const nc = normalizeForCompare(chunk);
  if (!nc) return acc;
  if (na === nc) return acc.length >= chunk.length ? acc : chunk;
  if (na.startsWith(nc)) return acc;
  if (nc.startsWith(na)) return chunk.length >= acc.length ? chunk : acc;
  if (nc.length >= 24 && na.includes(nc)) return acc;
  if (na.length >= 24 && nc.includes(na)) return chunk;

  // A large shared prefix means this is the same answer re-projected with a
  // slightly different tail (code fence, trailing spaces). Treat it as a frame,
  // not as an extra piece — otherwise the answer is appended to itself.
  const minLen = Math.min(na.length, nc.length);
  let same = 0;
  while (same < minLen && na[same] === nc[same]) same += 1;
  if (same >= Math.max(24, Math.floor(minLen * 0.6))) {
    return chunk.length >= acc.length ? chunk : acc;
  }

  // Partial suffix-prefix overlap (e.g. chunk overlaps with the tail of acc
  // and extends slightly beyond it): append only the unseen suffix.
  const maxOverlap = Math.min(acc.length, chunk.length);
  for (let k = maxOverlap; k >= 24; k -= 1) {
    if (acc.endsWith(chunk.slice(0, k))) {
      return acc + chunk.slice(k);
    }
  }

  // A separate piece of the same answer: restore the paragraph break the core
  // dropped, unless one side already carries a newline.
  const sep = acc.endsWith("\n") || chunk.startsWith("\n") ? "" : "\n\n";
  return acc + sep + chunk;
}

/** Collapse whitespace so two projections of the same text compare equal. */
export function normalizeForCompare(text: string): string {
  return (text || "").replace(/\s+/g, " ").trim();
}

const MaxAccountSchema = z
  .object({
    token: z.string().optional().describe("MAX Bot API token (from business.max.ru)"),
    enabled: z.boolean().optional().default(true).describe("Enable or disable this channel"),
    dmPolicy: z
      .enum(["open", "allowlist", "closed"])
      .optional()
      .default("allowlist")
      .describe("Who can send DMs"),
    allowFrom: z
      .array(z.string())
      .optional()
      .describe("Allowed MAX user IDs (when dmPolicy=allowlist)"),
    groupPolicy: z
      .enum(["open", "allowlist", "closed"])
      .optional()
      .default("allowlist")
      .describe("Group chat access policy"),
    groupAllowFrom: z
      .array(z.string())
      .optional()
      .describe("Allowed MAX user IDs in group chats"),
    webhookUrl: z
      .string()
      .optional()
      .describe("Webhook URL for production mode (optional, uses long polling if not set)"),
    webhookSecret: z
      .string()
      .optional()
      .describe("Webhook secret for verifying MAX requests"),
    inboxDir: z
      .string()
      .optional()
      .describe("Custom inbox directory for downloaded files"),
    httpProxy: z
      .string()
      .optional()
      .describe("HTTP(S) proxy URL for MAX API traffic"),
    progress: z
      .boolean()
      .optional()
      .default(true)
      .describe("Show a live 'working' draft with tool activity (like Telegram)"),
    language: z
      .enum(["ru", "en"])
      .optional()
      .describe("Interface language: ru (default) or en. Per-account override supported."),
  })
  .passthrough();

const MaxConfigSchema = buildChannelConfigSchema(
  MaxAccountSchema.extend({
    accounts: z.record(z.string(), MaxAccountSchema.optional()).optional(),
    defaultAccount: z.string().optional(),
  }).passthrough(),
);

// Track active webhook route unregisters per account
const activeRouteUnregisters = new Map<string, () => void>();

function waitUntilAbort(signal?: AbortSignal, onAbort?: () => void): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      onAbort?.();
      resolve();
    };
    if (!signal) return;
    if (signal.aborted) {
      done();
      return;
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Language for command keyboards built by the core (/commands, /models).
 * The core passes no account context to these builders, so they use the
 * channel-level language from the current runtime config (default "ru").
 */
function commandsLang(): Lang {
  try {
    const rt = getMaxRuntime();
    const cfg = typeof rt.config?.current === "function" ? rt.config.current() : null;
    return resolveLang(undefined, cfg?.channels?.max?.language);
  } catch {
    return DEFAULT_LANG;
  }
}

/** Minimum interval between streaming edits (ms) to avoid rate limits */
const STREAM_EDIT_INTERVAL_MS = 800;

/**
 * Send a reply to the user based on chat type.
 * Returns the message_id (for streaming edits).
 */
async function sendReply(
  account: ResolvedMaxAccount,
  chatId: string,
  chatType: string,
  text: string,
): Promise<string | null> {
  const numericId = parseInt(chatId, 10);
  if (isNaN(numericId)) return null;

  const body = renderTaskList(text);
  if (chatType === "direct") {
    return sendDm(account.token, numericId, body);
  } else {
    return sendToChat(account.token, numericId, body);
  }
}

/**
 * Create a streaming deliverer:
 * - onPartialToken(text): called per streaming token → sends/edits message with ▌ cursor
 * - deliver(payload): called once at end with full text → final clean edit (no cursor)
 */
export function createStreamingDeliver(
  account: ResolvedMaxAccount,
  chatId: string,
  dialogChatId: string,
  chatType: string,
  log?: any,
  progressEnabled = true,
): {
  onPartialToken: (text: string, isReplace?: boolean) => Promise<void>;
  onToolProgress: (text: string) => Promise<void>;
  onPlanUpdate: (payload: { steps?: CorePlanStep[]; title?: string }) => Promise<void>;
  startDraft: () => Promise<void>;
  sealDraft: () => Promise<void>;
  deliver: (
    payload: { text?: string; body?: string; textMode?: "delta"; replace?: boolean },
    info?: { kind?: "tool" | "block" | "final" },
  ) => Promise<void>;
} {
  let messageId: string | null = null;
  /** Guards the start draft so repeated onReplyStart keepalives create it once. */
  let startDraftDone = false;
  let accumulated = "";
  let lastEditAt = 0;
  let pendingEdit: ReturnType<typeof setTimeout> | null = null;
  /** Once real answer text starts streaming, the draft belongs to the answer. */
  let answerStarted = false;
  /** True once a tool result arrived in the current assistant segment. */
  let segmentHadTool = false;
  /** Set once a final answer is delivered; the next work segment opens a new draft. */
  let answerDelivered = false;
  /** Rolling tool-activity lines shown in the "working" draft. */
  let progressLines: string[] = [];
  /** Live stage animation captured from the plan the model narrated. */
  let animator: StageAnimator | null = null;
  /** Latest step list emitted by the core plan stream (authoritative when present). */
  let corePlanSteps: CorePlanStep[] | null = null;
  /** Title accompanying the core plan stream. */
  let corePlanTitle = "";
  /** Title line belonging to the captured plan (empty when absent). */
  let planHeader = "";
  /**
   * True once the plan can no longer change.
   *
   * The model streams a plan line by line, so an early capture sees only the
   * first couple of stages. Until real work advances the plan we keep accepting
   * a longer version, otherwise a 4-step plan would animate as 2 steps.
   */
  let planSealed = false;
  /** Consecutive edit failures, used to surface a stuck draft instead of silence. */
  let editFailures = 0;
  /**
   * Inbound sequence snapshot taken when the current draft was created.
   * Initialized to "now" so the message that triggered this turn does not
   * count as activity during work. Re-captured on every new draft, so each
   * work segment gets a fresh "user wrote since" baseline.
   */
  let inboundSeqAtDraft = inboundSeqFor(account.accountId, chatId);

  const numericDialogChatId = parseInt(dialogChatId, 10);
  let typingInterval: ReturnType<typeof setInterval> | null = null;
  if (!isNaN(numericDialogChatId)) {
    sendTypingAction(account.token, numericDialogChatId).catch(() => {});
    typingInterval = setInterval(() => {
      sendTypingAction(account.token, numericDialogChatId).catch(() => {});
    }, 4000);
  }

  const instanceKey = String(++typingStopSeq);

  const safetyTimer = setTimeout(() => stopTyping(), 90_000);

  function stopTyping() {
    clearTimeout(safetyTimer);
    if (typingInterval) {
      clearInterval(typingInterval);
      typingInterval = null;
    }
    activeTypingStops.delete(instanceKey);
  }

  activeTypingStops.set(instanceKey, stopTyping);

  /**
   * Apply one edit, tolerating network failure.
   *
   * A failed edit used to be swallowed by `.catch(() => {})`, which left the
   * draft frozen on a stale frame while the turn kept running — the exact
   * "бот подвис" symptom. Counting consecutive failures lets the draft say so
   * instead of silently lying about progress.
   */
  async function applyEdit(text: string): Promise<void> {
    if (!messageId) return;
    const ok = await editMessage(account.token, messageId, renderTaskList(text)).catch(() => false);
    if (ok) {
      if (editFailures >= 3) {
        log?.info?.(`[openclaw-max] Draft edits recovered after ${editFailures} failures`);
      }
      editFailures = 0;
    } else {
      editFailures += 1;
      if (editFailures === 3) {
        log?.warn?.(`[openclaw-max] Draft edits failing (${editFailures}x); draft may be stale`);
      }
    }
    lastEditAt = Date.now();
  }

  async function throttledEdit(text: string) {
    if (!messageId) return;
    const elapsed = Date.now() - lastEditAt;
    if (pendingEdit) clearTimeout(pendingEdit);
    if (elapsed >= STREAM_EDIT_INTERVAL_MS) {
      await applyEdit(text);
      if (typingInterval !== null) {
        sendTypingAction(account.token, numericDialogChatId).catch(() => {});
      }
    } else {
      pendingEdit = setTimeout(async () => {
        if (messageId) {
          await applyEdit(text);
          if (typingInterval !== null) {
            sendTypingAction(account.token, numericDialogChatId).catch(() => {});
          }
        }
      }, STREAM_EDIT_INTERVAL_MS - elapsed) as unknown as ReturnType<typeof setTimeout>;
    }
  }

  let creationPromise: Promise<void> | null = null;

  /** True when the user wrote after the current draft was created. */
  function draftIsBuried(): boolean {
    return inboundSeqFor(account.accountId, chatId) > inboundSeqAtDraft;
  }

  /**
   * Open a draft message and snapshot the inbound sequence at creation time.
   * Every draft (start-of-turn, tool progress, plan, streaming) goes through
   * here so the burial check always compares against the right baseline.
   */
  async function openDraft(body: string): Promise<string | null> {
    const mid = await sendReply(account, chatId, chatType, body);
    if (mid) {
      messageId = mid;
      inboundSeqAtDraft = inboundSeqFor(account.accountId, chatId);
      lastEditAt = Date.now();
    }
    return mid;
  }

  /**
   * Send the final answer as a brand-new message so it lands at the bottom of
   * the chat, under everything the user wrote while the draft was alive.
   * One retry on failure: when this runs after a successful draft deletion,
   * a lost send would lose the answer entirely.
   */
  async function sendFinalFresh(
    finalBody: string,
    keyboardButtons: ReturnType<typeof resolvePayloadKeyboardButtons>,
  ): Promise<void> {
    let mid: string | null = null;
    if (keyboardButtons && keyboardButtons.length > 0) {
      const numericId = parseInt(chatId, 10);
      const target = chatType === "direct" ? { user_id: numericId } : { chat_id: numericId };
      const rendered = renderTaskList(finalBody);
      mid = await sendMessageWithKeyboard(account.token, target, rendered, keyboardButtons);
      if (!mid) mid = await sendMessageWithKeyboard(account.token, target, rendered, keyboardButtons);
    } else {
      mid = await sendReply(account, chatId, chatType, finalBody);
      if (!mid) mid = await sendReply(account, chatId, chatType, finalBody);
    }
    if (!mid) {
      log?.error?.(`[openclaw-max] Final answer send failed after draft deletion; answer lost`);
    }
  }

  /**
   * Turn one raw tool-activity line into a short, plain-text line.
   * MAX auto-generates link previews for anything that looks like a path or URL,
   * which produced a huge card in the progress draft. Collapse whitespace, drop
   * filesystem paths down to their basename, and cap the length.
   */
  function sanitizeProgressLine(raw: string): string {
    let line = (raw || "").replace(/\s+/g, " ").trim();
    if (!line) return "";
    // Strip protocol URLs down to their host first (before path collapsing).
    line = line.replace(/https?:\/\/([^\s/]+)\S*/g, "$1");
    // Replace long filesystem paths (home dirs, absolute, relative) with the last segment.
    line = line.replace(/(?:~|\/|\.\/)[\w.@-]*\/([\w.@-]+)/g, "$1");
    // Remove characters MAX may treat as link anchors.
    line = line.replace(/[<>]/g, "");
    if (line.length > 120) line = line.slice(0, 117) + "…";
    return line;
  }

  /** Render the current "working" draft body from collected tool lines. */
  function renderProgress(): string {
    // A core-emitted plan is authoritative: it carries real statuses, so it can
    // never disagree with what the agent actually did.
    if (corePlanSteps && corePlanSteps.length >= 2) {
      return renderCorePlan(corePlanSteps, corePlanTitle);
    }
    // A plan captured from the model's narration owns the draft otherwise:
    // showing the animated checklist makes the work legible stage by stage
    // instead of a wall of tool names.
    if (animator) return animator.render(planHeader);
    const lines = progressLines.slice(-6);
    if (lines.length === 0) return t(account.language, "working");
    return [t(account.language, "working"), "", ...lines].join("\n");
  }

  /**
   * Open the "⏳ Работаю…" draft as soon as the turn starts, not only on the
   * first tool result. Without this the user stares at an empty chat while the
   * model thinks (a long silent first token), which reads as a hung bot.
   * The first tool result or answer token then edits this same message.
   */
  async function startDraft() {
    if (!progressEnabled || startDraftDone) return;
    if (messageId || creationPromise) return;
    startDraftDone = true;
    // A new turn starts with no answer text. Stale text from the previous
    // answer would make the first block of this reply look like a mid-answer
    // chunk and get merged into the old text (or overwrite it).
    accumulated = "";
    answerStarted = false;
    answerDelivered = false;
    const attempt = (async () => {
      const mid = await openDraft(renderProgress());
      if (mid) {
        log?.info?.(`[openclaw-max] Start draft created mid=${mid}`);
      } else {
        // Send failed: allow a later tool/answer event to retry the draft.
        creationPromise = null;
        startDraftDone = false;
      }
    })();
    creationPromise = attempt;
    await attempt;
  }

  /**
   * Called on each tool result. Keeps one editable status message alive so the
   * user can see the agent is actually working (tool name + detail), mirroring
   * Telegram's "progress" streaming mode.
   */
  async function onToolProgress(text: string) {
    const line = sanitizeProgressLine((text || "").split("\n")[0] ?? "");
    if (!line) return;
    // A new work segment after a delivered answer: open a fresh draft so the
    // user sees "⏳ Работаю…" again instead of silence while tools run.
    if (answerDelivered) await finalizeCurrentDraft();
    if (progressLines[progressLines.length - 1] !== line) progressLines.push(line);
    if (progressLines.length > 20) progressLines = progressLines.slice(-20);
    // Pre-tool narration: some models (Grok) stream a sentence before their
    // first tool call. That text is commentary, not the answer — roll it back
    // into the "⏳ Работаю…" draft instead of leaving it in the chat as a reply.
    if (answerStarted && !answerDelivered && !segmentHadTool) {
      await demoteAnswerToDraft();
    }
    segmentHadTool = true;
    // The answer preview owns the message once it starts streaming.
    if (answerStarted) return;

    // Each new tool result is one unit of work: retire the current stage and
    // promote the next so the checklist visibly advances while the turn runs.
    if (animator && !animator.finished) {
      // Real work starting freezes the plan: a later stream cannot add stages.
      planSealed = true;
      animator.advance();
    }

    if (!messageId) {
      if (!creationPromise) {
        creationPromise = (async () => {
          const mid = await openDraft(renderProgress());
          log?.info?.(`[openclaw-max] Progress draft started mid=${mid}`);
        })();
      }
      await creationPromise;
      return;
    }

    await throttledEdit(renderProgress());
  }

  /**
   * True when `next` is a brand-new answer block rather than a growth of the
   * one currently shown in the draft. With steering, a follow-up message can be
   * injected mid-turn, so a single run may emit several final answers; without
   * this check the second answer edits over the first inside the same message.
   */
  function isNewAnswerBlock(next: string, isReplace = false): boolean {
    if (!answerStarted || !messageId || !accumulated) return false;
    // A re-projection of the current answer is never a new block.
    if (isReplace) return false;
    const prev = accumulated.trim();
    const cand = (next || "").trim();
    if (!cand || !prev) return false;
    // A growth of the current answer, or a shorter re-projection of it.
    if (cand.startsWith(prev) || prev.startsWith(cand)) return false;
    // Whitespace-only differences are the same answer, not a new block.
    const np = normalizeForCompare(prev);
    const nc = normalizeForCompare(cand);
    if (np === nc || np.startsWith(nc) || nc.startsWith(np)) return false;
    // A large shared prefix is the same answer re-projected, not a new block.
    const minLen = Math.min(np.length, nc.length);
    let same = 0;
    while (same < minLen && np[same] === nc[same]) same += 1;
    if (same >= Math.max(80, Math.floor(minLen * 0.6))) return false;
    return true;
  }

  /**
   * The streamed text turned out to be pre-tool narration. Reuse its message
   * as the progress draft instead of leaving commentary in the chat as if it
   * were the reply.
   */
  async function demoteAnswerToDraft(): Promise<void> {
    accumulated = "";
    answerStarted = false;
    if (messageId) {
      await editMessage(account.token, messageId, renderTaskList(renderProgress())).catch(() => {});
      lastEditAt = Date.now();
    }
  }

  /** Close the current draft message and forget it, so the next answer opens a new one. */
  async function sealDraft(): Promise<void> {
    if (!messageId || !accumulated || answerDelivered) return;
    if (pendingEdit) {
      clearTimeout(pendingEdit);
      pendingEdit = null;
    }
    await editMessage(account.token, messageId, renderTaskList(accumulated)).catch(() => {});
  }

  async function finalizeCurrentDraft(): Promise<void> {
    if (pendingEdit) {
      clearTimeout(pendingEdit);
      pendingEdit = null;
    }
    // When the message already holds a delivered answer, leave it as-is.
    if (messageId && accumulated && !answerDelivered) {
      // A partial answer frozen mid-turn gets the same burial treatment as a
      // final one: if the user wrote while it streamed, move it to the bottom.
      let sentFresh = false;
      if (draftIsBuried()) {
        const oldId = messageId;
        messageId = null; // detach before deleting: no late edit may touch it
        if (await deleteMessage(account.token, oldId)) {
          sentFresh = true;
        } else {
          messageId = oldId; // deletion failed → keep it and edit in place
        }
      }
      if (sentFresh) {
        await sendFinalFresh(accumulated, null);
      } else if (messageId) {
        await editMessage(account.token, messageId, renderTaskList(accumulated)).catch(() => {});
      }
    }
    messageId = null;
    accumulated = "";
    answerStarted = false;
    answerDelivered = false;
    segmentHadTool = false;
    progressLines = [];
    // A new work segment gets a new plan; never animate the previous one.
    animator = null;
    corePlanSteps = null;
    corePlanTitle = "";
    planHeader = "";
    planSealed = false;
    editFailures = 0;
    // Let the next work segment open its own "⏳ Работаю…" draft.
    startDraftDone = false;
    creationPromise = null;
  }

  /**
   * Capture the checklist the model narrates into an animator, once per turn.
   *
   * MAX renders a markdown task list as static glyphs, so the only way to make
   * stages visibly progress is to own the list and rewrite it as work happens.
   * Capture is idempotent: the first plan seen wins, and a later re-wording of
   * the same list does not restart the animation.
   */
  function capturePlan(text: string, isReplace: boolean): void {
    if (planSealed) return;
    if (isReplace) return;
    if (!hasAnimatablePlan(text)) return;
    const stages = extractPlan(text);
    if (stages.length < 2) return;
    // While the plan is still streaming in, labels can be truncated mid-line and
    // later stages can be missing. Adopt any changed version until real work
    // seals it, otherwise a half-written stage would freeze under the wrong text.
    if (animator && animator.matches(stages)) return;
    animator = new StageAnimator(stages);
    planHeader = extractPlanHeader(text);
    log?.info?.(`[openclaw-max] Plan captured: ${stages.length} stages`);
  }

  /**
   * Handle a structured plan emitted by the core (`onPlanUpdate`).
   *
   * This is the reliable path: the core sends the agent's own step list with
   * real statuses, so there is no text parsing, no wording drift, and no
   * dependency on block streaming being enabled for the channel. The draft is
   * redrawn on every update, which is what produces the visible stage movement.
   */
  async function onPlanUpdate(payload: { steps?: CorePlanStep[]; title?: string }): Promise<void> {
    const steps = payload?.steps;
    if (!isAnimatableCorePlan(steps)) return;
    corePlanSteps = steps as CorePlanStep[];
    if (payload?.title) corePlanTitle = payload.title;
    log?.info?.(`[openclaw-max] Plan update: ${steps?.length} steps`);

    // A plan arriving after an answer is a new work segment.
    if (answerDelivered) await finalizeCurrentDraft();

    if (!messageId) {
      if (!creationPromise) {
        creationPromise = (async () => {
          const mid = await openDraft(renderProgress());
          log?.info?.(`[openclaw-max] Plan draft created mid=${mid}`);
        })();
      }
      await creationPromise;
      return;
    }

    await throttledEdit(renderProgress());
  }

  /**
   * Body for one streaming frame.
   *
   * While a plan is being animated the checklist inside the streamed text is
   * replaced by the animator's marks, so the stages move even though the model
   * only ever emitted a static list. Everything outside the checklist streams
   * verbatim.
   */
  function streamBody(text: string): string {
    // No trailing "…" here: the core does not always send a final frame for this
    // channel, so a draft that is never finalized would keep the ellipsis in the
    // delivered message. Typing activity already shows that the bot is working.
    if (animator && animator.size >= 2) return substitutePlan(text, animator);
    return text;
  }

  async function onPartialToken(text: string, isReplace = false) {
    if (!text) return;
    if (process.env.MAX_DELIVER_DEBUG) {
      log?.info?.(
        `[openclaw-max][dbg] partial replace=${isReplace} len=${text.length} accLen=${accumulated.length} startsWithAcc=${text.startsWith(accumulated)} head=${JSON.stringify(text.slice(0, 60))} tail=${JSON.stringify(text.slice(-60))} msgId=${messageId ?? "-"}`,
      );
    }
    // A steered follow-up starts a fresh answer block: give it its own message
    // instead of overwriting the previous answer in the same draft.
    if (answerDelivered || isNewAnswerBlock(text, isReplace)) {
      await finalizeCurrentDraft();
    }
    if (!answerStarted) segmentHadTool = false;
    answerStarted = true;
    accumulated = isReplace ? text : mergeAnswerChunk(accumulated, text, false);

    // Capture the plan the first time the model narrates one, so every later
    // frame can animate the same checklist instead of showing raw tool noise.
    capturePlan(text, isReplace);

    if (!messageId) {
      if (!creationPromise) {
        creationPromise = (async () => {
          const mid = await openDraft(streamBody(accumulated));
          log?.info?.(`[openclaw-max] Streaming started mid=${mid}`);
        })();
      }
      await creationPromise;
      return;
    }

    await throttledEdit(streamBody(accumulated));
  }

  async function deliver(payload: any, info?: { kind?: "tool" | "block" | "final" }) {
    if (pendingEdit) {
      clearTimeout(pendingEdit);
      pendingEdit = null;
    }

    if (process.env.MAX_DELIVER_DEBUG) {
      const dbgText = payload?.text ?? payload?.body ?? "";
      log?.info?.(
        `[openclaw-max][dbg] deliver kind=${info?.kind ?? "final"} textMode=${payload?.textMode ?? "-"} replace=${payload?.replace === true} len=${dbgText.length} accLen=${accumulated.length} startsWithAcc=${dbgText.startsWith(accumulated)} head=${JSON.stringify(dbgText.slice(0, 60))} tail=${JSON.stringify(dbgText.slice(-60))} msgId=${messageId ?? "-"} delivered=${answerDelivered}`,
      );
    }

    // Block previews are streaming frames, not the finished answer. Older core
    // builds only sent `deliver` once, at the end of the turn, so treating every
    // payload as final was harmless. Current cores deliver each block with
    // kind="block" (and often textMode="delta"); finalizing each one left the
    // previous message frozen and opened a new one, producing 2–3 copies of the
    // same answer in the chat. Preview frames now edit the live draft in place
    // and never flip `answerDelivered`.
    if (info?.kind === "block") {
      const chunk = payload?.text ?? payload?.body ?? "";
      if (!chunk) return;
      const next = mergeAnswerChunk(accumulated, chunk, payload?.textMode === "delta");
      accumulated = next;
      answerStarted = true;
      capturePlan(next, payload?.replace === true);
      if (!messageId) {
        if (!creationPromise) {
          creationPromise = (async () => {
            const mid = await openDraft(streamBody(accumulated));
            log?.info?.(`[openclaw-max] Streaming started mid=${mid}`);
          })();
        }
        await creationPromise;
        return;
      }
      await throttledEdit(streamBody(accumulated));
      return;
    }

    stopTyping();
    const finalText = payload?.text ?? payload?.body ?? accumulated;
    if (!finalText) return;

    // A repeated final callback for the answer already delivered must not
    // duplicate it (neither as an edit nor as a fresh message).
    if (answerDelivered && finalText.trim() === accumulated.trim()) return;

    // Steering can make one run emit several final blocks; each gets its own
    // message instead of editing over the previous answer.
    if (isNewAnswerBlock(finalText)) {
      await finalizeCurrentDraft();
    }

    const keyboardButtons = resolvePayloadKeyboardButtons(payload);

    // The turn is finished, so every stage of the captured plan is complete.
    // Without this the last stage would sit on 🔄 forever, which reads as a
    // checklist that never finished.
    let finalBody = finalText;
    if (animator) {
      animator.complete();
      const answerPlan = extractPlan(finalText);
      if (answerPlan.length >= 2 && animator.matches(answerPlan)) {
        finalBody = substitutePlan(finalText, animator);
      }
    }

    if (messageId) {
      // The user wrote while this draft was alive: editing in place would
      // leave the answer buried above their messages. Delete the draft and
      // re-send the final at the bottom. If deletion fails, edit in place —
      // a buried answer beats a lost or duplicated one.
      let sentFresh = false;
      const buried = draftIsBuried();
      if (process.env.MAX_DELIVER_DEBUG) {
        log?.info?.(
          `[openclaw-max][dbg] final branch: buried=${buried} seq=${inboundSeqFor(account.accountId, chatId)} seqAtDraft=${inboundSeqAtDraft} msgId=${messageId} finalLen=${finalBody.length} accLen=${accumulated.length} finalStartsWithAcc=${finalBody.startsWith(accumulated)}`,
        );
      }
      if (buried) {
        const oldId = messageId;
        messageId = null; // detach first: no late edit may resurrect the mid
        const deleted = await deleteMessage(account.token, oldId);
        if (process.env.MAX_DELIVER_DEBUG) {
          log?.info?.(`[openclaw-max][dbg] final: delete draft mid=${oldId} ok=${deleted}`);
        }
        if (deleted) {
          sentFresh = true;
        } else {
          messageId = oldId; // deletion failed → fall back to editing in place
        }
      }
      if (sentFresh) {
        await sendFinalFresh(finalBody, keyboardButtons);
      } else if (messageId) {
        // If we have inline buttons, edit with buttons
        await editMessage(account.token, messageId, renderTaskList(finalBody), keyboardButtons ? [toInlineKeyboardAttachment(keyboardButtons)] : undefined);
      }
    } else {
      if (process.env.MAX_DELIVER_DEBUG) {
        log?.info?.(`[openclaw-max][dbg] final branch: no draft, sending fresh (finalLen=${finalBody.length})`);
      }
      await sendFinalFresh(finalBody, keyboardButtons);
    }

    // Remember what this message now shows, so a following block is detected as
    // new (and opens its own message) instead of overwriting this answer.
    accumulated = finalText;
    answerStarted = true;
    // Mark the segment done: the next tool activity opens a fresh "работает" draft.
    answerDelivered = true;
  }

  return { onPartialToken, onToolProgress, onPlanUpdate, startDraft, deliver, sealDraft };
}

/**
 * Dispatch an inbound message to the OpenClaw agent and send reply back.
 */
async function deliverMessage(
  msg: WebhookDeliverMsg,
  account: ResolvedMaxAccount,
  cfg: unknown,
  log?: any,
): Promise<void> {
  const {
    text,
    senderId,
    senderName,
    chatId,
    dialogChatId,
    chatType,
    accountId,
    images,
    files,
  } = msg;
  // Count this inbound message so any live draft can detect that the user
  // wrote during work (the "buried final answer" fix).
  bumpInboundSeq(accountId, chatId);
  const rt = getMaxRuntime();
  const targetAddress = chatType === "direct" ? `max:${senderId}` : `max:group:${chatId}`;
  let agentId = accountId;
  const configObj = cfg as any;
  if (Array.isArray(configObj?.bindings)) {
    const match = configObj.bindings.find((b: any) => b.match?.channel === "max" && b.match?.accountId === accountId)
      ?? configObj.bindings.find((b: any) => b.match?.channel === "max" && b.match?.accountId === "*");
    if (match?.agentId) agentId = match.agentId;
  }
  if (!agentId || agentId === "default") agentId = (accountId === "orli") ? "orli" : "iri";
  const sessionKey = `agent:${agentId}:${targetAddress}`;

  const lang = account.language;
  const fileLines = (files ?? []).map((f) => {
    const fwd = f.isForwarded ? t(lang, "fileForwarded") : "";
    return t(lang, "fileMarker", {
      filename: f.filename,
      forwarded: fwd,
      type: f.attachmentType || "?",
      size: formatBytes(f.size),
      mime: f.mimeType,
      path: f.path,
    });
  });

  const fullText = [...fileLines, text].filter(Boolean).join("\n");

  const msgCtx = rt.channel.reply.finalizeInboundContext({
    Body: fullText,
    RawBody: fullText,
    CommandBody: fullText,
    From: targetAddress,
    To: targetAddress,
    SessionKey: sessionKey,
    AgentId: agentId,
    AccountId: accountId,
    OriginatingChannel: CHANNEL_ID,
    OriginatingTo: targetAddress,
    ChatType: chatType === "direct" ? "direct" : "group",
    SenderName: senderName,
    SenderId: senderId,
    Provider: CHANNEL_ID,
    Surface: CHANNEL_ID,
    ConversationLabel: senderName || senderId,
    Timestamp: Date.now(),
    CommandAuthorized: true,
    MediaPath: files && files.length === 1 ? files[0].path : undefined,
    MediaPaths: files && files.length > 1 ? files.map((f) => f.path) : undefined,
    MediaType: files && files.length === 1 ? files[0].mimeType : undefined,
    MediaTypes: files && files.length > 1 ? files.map((f) => f.mimeType) : undefined,
  });

  // Live "working" draft with tool activity, like Telegram's progress mode.
  // Disable per account with `progress: false`.
  const progressEnabled = (account as any).progress !== false;

  const { onPartialToken, onToolProgress, onPlanUpdate, startDraft, deliver, sealDraft } = createStreamingDeliver(
    account,
    chatId,
    dialogChatId,
    chatType,
    log,
    progressEnabled,
  );

  // Minimal turn-adoption lifecycle.
  // The core only treats an inbound turn as steerable when `turnAdoptionLifecycle`
  // is present in replyOptions: its presence opens the `allowActiveResolution`
  // gate in dispatch-from-config, so a second message arriving mid-run can be
  // injected into the active turn instead of waiting behind it (steering).
  // Without a durable ingress drain we keep the callbacks side-effect free;
  // they exist to satisfy the adoption contract, not to own a claim.
  const adoptionAbort = new AbortController();
  const turnAdoptionLifecycle = {
    admission: "exclusive" as const,
    abortSignal: adoptionAbort.signal,
    onAdopted: () => {
      log?.info?.(`[openclaw-max] Turn adopted for ${senderName}`);
    },
    onDeferred: () => {
      log?.info?.(`[openclaw-max] Turn deferred (queued behind active run) for ${senderName}`);
    },
    onDeferredHeartbeat: () => {},
    onAbandoned: () => {
      log?.info?.(`[openclaw-max] Turn abandoned for ${senderName}`);
    },
    onSettled: () => {
      log?.info?.(`[openclaw-max] Turn settled for ${senderName}`);
      // The core does not always send a final frame on this channel: the turn
      // can settle with the answer still living in the streamed draft. Seal the
      // draft text here (no state reset) so a late final can still edit it.
      void sealDraft();
    },
  };

  await rt.channel.reply.dispatchReplyWithBufferedBlockDispatcher({
    ctx: msgCtx,
    cfg,
    dispatcherOptions: {
      deliver,
      onReplyStart: async () => {
        // Fires at turn start (and on typing keepalives); startDraft() is
        // idempotent, so the "working" draft is opened exactly once per turn.
        await startDraft();
      },
    },
    replyOptions: {
      turnAdoptionLifecycle,
      // Block streaming must be ON for this channel, even though
      // `agents.defaults.blockStreamingDefault` defaults to "off".
      //
      // Without it the core never invokes `onPartialReply`, so the whole answer
      // (including any checklist the model narrates) arrives only at the end
      // via `deliver()`. That leaves the stage animator with no intermediate
      // frames to render — the checkboxes would appear once, already final.
      // Setting the flag here scopes streaming to MAX instead of flipping it
      // globally for every channel on the gateway.
      disableBlockStreaming: false,
      onPartialReply: async (payload: { text?: string; replace?: boolean }) => {
        if (payload?.text) await onPartialToken(payload.text, payload.replace === true);
      },
      // Structured plan stream from the core. This is the reliable animation
      // source: real step statuses, no text parsing, and it fires even when
      // answer streaming is unavailable for the account.
      //
      // `suppressDefaultToolProgressMessages` is required alongside it: the core
      // gates plan/approval callbacks behind `requiresToolSummaryVisibility`, so
      // when tool summaries are hidden (verbose off, the default) the plan event
      // is dropped before it ever reaches this channel. Declaring that this
      // channel owns its own progress UI is what lets the plan through.
      suppressDefaultToolProgressMessages: true,
      onPlanUpdate: async (payload: { steps?: CorePlanStep[]; title?: string }) => {
        await onPlanUpdate(payload);
      },
      ...(progressEnabled
        ? {
            // Force tool-progress callbacks even without /verbose, and keep the
            // tool results inside the draft instead of separate chat messages.
            forceToolResultProgress: true,
            onToolResult: async (payload: { text?: string }) => {
              if (payload?.text) await onToolProgress(payload.text);
            },
          }
        : {}),
      images: images?.map((img) => ({
        type: "image" as const,
        mimeType: img.mimeType,
        data: img.data,
      })),
    },
  });
}

// eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
export function createMaxPlugin(): any {
  return {
    id: CHANNEL_ID,

    meta: {
      id: CHANNEL_ID,
      label: "MAX",
      selectionLabel: "MAX (Bot API)",
      detailLabel: "MAX Bot",
      docsPath: "/channels/max",
      docsLabel: "max",
      blurb: "Connect OpenClaw to MAX messenger (max.ru) via Bot API. Supports DMs, group chats, documents, and voice/audio.",
      order: 80,
    },

    commands: {
      nativeCommandsAutoEnabled: true,
      nativeSkillsAutoEnabled: true,
      buildCommandsListChannelData: (params: { currentPage: number; totalPages: number; agentId?: string }) => {
        if (params.totalPages <= 1) return null;
        const lang = commandsLang();
        const buttons: any[] = [];
        if (params.currentPage > 1) {
          buttons.push({
            type: "callback",
            text: t(lang, "prevPage"),
            payload: `/commands ${params.currentPage - 1}`,
          });
        }
        buttons.push({
          type: "callback",
          text: `${params.currentPage}/${params.totalPages}`,
          payload: `/commands ${params.currentPage}`,
        });
        if (params.currentPage < params.totalPages) {
          buttons.push({
            type: "callback",
            text: t(lang, "nextPage"),
            payload: `/commands ${params.currentPage + 1}`,
          });
        }
        return {
          max: {
            buttons: [buttons],
          },
        };
      },
      buildModelsProviderChannelData: ({ providers }: { providers: Array<{ id: string; count: number }> }) => {
        if (!providers || providers.length === 0) return null;
        const rows: any[][] = [];
        let row: any[] = [];
        for (const p of providers) {
          row.push({
            type: "callback",
            text: `${p.id} (${p.count})`,
            payload: `/models ${p.id}`,
          });
          if (row.length === 2) {
            rows.push(row);
            row = [];
          }
        }
        if (row.length > 0) rows.push(row);
        return {
          max: {
            buttons: rows,
          },
        };
      },
      buildModelsMenuChannelData: ({ providers }: { providers: Array<{ id: string; count: number }> }) => {
        if (!providers || providers.length === 0) return null;
        const rows: any[][] = [];
        let row: any[] = [];
        for (const p of providers) {
          row.push({
            type: "callback",
            text: `${p.id} (${p.count})`,
            payload: `/models ${p.id}`,
          });
          if (row.length === 2) {
            rows.push(row);
            row = [];
          }
        }
        if (row.length > 0) rows.push(row);
        return {
          max: {
            buttons: rows,
          },
        };
      },
      buildModelsListChannelData: (params: {
        provider: string;
        models: string[];
        currentModel?: string;
        currentPage: number;
        totalPages: number;
        pageSize: number;
        modelNames?: Map<string, string>;
      }) => {
        const { provider, models, currentModel, currentPage, totalPages, modelNames, pageSize = 8 } = params;
        const lang = commandsLang();
        const rows: any[][] = [];
        if (!models || models.length === 0) {
          return {
            max: {
              buttons: [
                [{ type: "callback", text: t(lang, "backToProviders"), payload: "/models" }]
              ]
            }
          };
        }

        const startIndex = (currentPage - 1) * pageSize;
        const endIndex = Math.min(startIndex + pageSize, models.length);
        const pageModels = models.slice(startIndex, endIndex);

        for (const model of pageModels) {
          const fullModel = model.includes("/") ? model : `${provider}/${model}`;
          const isCurrent = currentModel && (currentModel === fullModel || currentModel.endsWith(`/${model}`));
          const label = modelNames?.get(fullModel) || model;
          const displayText = isCurrent ? `${label} ✓` : label;

          rows.push([
            {
              type: "callback",
              text: displayText,
              payload: `/model ${fullModel}`,
            }
          ]);
        }

        // Pagination row
        if (totalPages > 1) {
          const paginationRow: any[] = [];
          if (currentPage > 1) {
            paginationRow.push({
              type: "callback",
              text: t(lang, "prevPage"),
              payload: `/models ${provider} ${currentPage - 1}`,
            });
          }
          paginationRow.push({
            type: "callback",
            text: `${currentPage}/${totalPages}`,
            payload: `/models ${provider} ${currentPage}`,
          });
          if (currentPage < totalPages) {
            paginationRow.push({
              type: "callback",
              text: t(lang, "nextPage"),
              payload: `/models ${provider} ${currentPage + 1}`,
            });
          }
          rows.push(paginationRow);
        }

        // Back button
        rows.push([
          {
            type: "callback",
            text: t(lang, "backToProviders"),
            payload: "/models",
          }
        ]);

        return {
          max: {
            buttons: rows,
          },
        };
      },
      buildModelBrowseChannelData: () => {
        return {
          max: {
            buttons: [
              [{ type: "callback", text: t(commandsLang(), "chooseModel"), payload: "/models" }]
            ]
          }
        };
      },
    },
    capabilities: {
      chatTypes: ["direct" as const, "group" as const],
      media: true,
      threads: false,
      interactiveReplies: true,
      inlineKeyboards: true,
      reactions: false,
      edit: false,
      unsend: false,
      reply: false,
      effects: false,
      blockStreaming: false,
    },

    reload: { configPrefixes: [`channels.${CHANNEL_ID}`] },

    configSchema: MaxConfigSchema,

    config: {
      listAccountIds: (cfg: any) => listAccountIds(cfg),
      resolveAccount: (cfg: any, accountId?: string | null) => resolveAccount(cfg, accountId),
      defaultAccountId: (_cfg: any) => DEFAULT_ACCOUNT_ID,

      setAccountEnabled: ({ cfg, accountId, enabled }: any) => {
        const channelConfig = cfg?.channels?.[CHANNEL_ID] ?? {};
        if (accountId === DEFAULT_ACCOUNT_ID) {
          return {
            ...cfg,
            channels: { ...cfg.channels, [CHANNEL_ID]: { ...channelConfig, enabled } },
          };
        }
        return setAccountEnabledInConfigSection({
          cfg,
          sectionKey: `channels.${CHANNEL_ID}`,
          accountId,
          enabled,
        });
      },
    },

    pairing: {
      idLabel: "maxUserId",
      normalizeAllowEntry: (entry: string) => entry.replace(/^max:(?:user:)?/i, "").trim(),
      notifyApproval: async ({ cfg, id }: { cfg: any; id: string }) => {
        const account = resolveAccount(cfg);
        if (!account.token) return;
        const numericId = parseInt(id, 10);
        if (!isNaN(numericId)) {
          await sendDm(account.token, numericId, t(account.language, "accessGranted"));
        }
      },
    },

    security: {
      resolveDmPolicy: ({ cfg, accountId, account: resolvedAccount }: any) => {
        const account: ResolvedMaxAccount = resolvedAccount ?? resolveAccount(cfg, accountId);
        return {
          policy: account.dmPolicy,
          allowFrom: account.allowFrom,
          policyPath: `channels.max.dmPolicy`,
          allowFromPath: `channels.max.allowFrom`,
          approveHint: "openclaw pairing approve max <code>",
        };
      },
    },

    directory: {
      self: async () => null,
      listPeers: async () => [],
      listGroups: async () => [],
    },

    outbound: {
      deliveryMode: "gateway" as const,
      textChunkLimit: 4000,

      sendText: async ({ to, text, accountId, cfg }: any) => {
        const account = resolveAccount(cfg ?? {}, accountId);
        if (!account.token) throw new Error("MAX token not configured");

        const numericId = parseInt(to.replace(/^max:(?:user:|group:)?/i, ""), 10);
        if (isNaN(numericId)) throw new Error(`Invalid MAX recipient ID: ${to}`);

        const ok = await sendDm(account.token, numericId, renderTaskList(text));
        if (!ok) throw new Error("Failed to send MAX message");
        return { channel: CHANNEL_ID, messageId: `max-${Date.now()}`, chatId: to };
      },

      sendMedia: async ({
        to,
        buffer,
        mimeType,
        filename,
        caption,
        accountId,
        cfg,
        chatType,
      }: any) => {
        const account = resolveAccount(cfg ?? {}, accountId);
        if (!account.token) throw new Error("MAX token not configured");

        const numericId = parseInt(to.replace(/^max:(?:user:|group:)?/i, ""), 10);
        if (isNaN(numericId)) throw new Error(`Invalid MAX recipient ID: ${to}`);

        // Determine media type: image, video, audio, or general file
        const mediaType = mimeType?.startsWith("image/")
          ? "image"
          : mimeType?.startsWith("video/")
            ? "video"
            : mimeType?.startsWith("audio/")
              ? "audio"
              : "file";

        const text = caption ?? "";
        const target =
          chatType === "direct" || !chatType ? { user_id: numericId } : { chat_id: numericId };
        const isDirect = chatType === "direct" || !chatType;

        // Media delivery is best-effort: a failed upload or attachment send must
        // not kill the whole turn — the caption text still has to reach the chat.
        let uploaded: { token: string } | null = null;
        try {
          const uploadUrl = await getUploadUrl(
            account.token,
            mediaType as "image" | "video" | "audio" | "file",
          );
          if (uploadUrl) {
            uploaded = await uploadFile(
              uploadUrl,
              buffer,
              mimeType ?? "application/octet-stream",
              filename ?? "file",
            );
          }
        } catch (err) {
          console.warn(
            `[openclaw-max] media upload failed: ${err instanceof Error ? err.message : err}`,
          );
        }

        let mid: string | null = null;
        if (uploaded) {
          try {
            mid = await sendMessageWithAttachment(
              account.token,
              target,
              text,
              mediaType as "image" | "video" | "audio" | "file",
              uploaded.token,
            );
          } catch (err) {
            console.warn(
              `[openclaw-max] attachment send failed: ${err instanceof Error ? err.message : err}`,
            );
          }
        }

        if (!mid) {
          // Text-only fallback so the turn still delivers something.
          const fallbackText = text || t(account.language, "attachmentFallback", { name: filename ?? mediaType });
          const renderedFallback = renderTaskList(fallbackText);
          mid = isDirect
            ? await sendDm(account.token, numericId, renderedFallback)
            : await sendToChat(account.token, numericId, renderedFallback);
        }

        // Stop active typing indicators
        for (const stopFn of activeTypingStops.values()) stopFn();
        activeTypingStops.clear();

        return { channel: CHANNEL_ID, messageId: mid ?? `max-${Date.now()}`, chatId: to };
      },
    },

    gateway: {
      startAccount: async (ctx: any) => {
        const { cfg, accountId, log } = ctx;
        const account = resolveAccount(cfg, accountId);

        if (!account.enabled) {
          log?.info?.(`[openclaw-max] Account ${accountId} disabled, skipping`);
          return waitUntilAbort(ctx.abortSignal);
        }

        if (!account.token) {
          log?.warn?.(`[openclaw-max] Account ${accountId} missing token, skipping`);
          return waitUntilAbort(ctx.abortSignal);
        }

        configureMaxTransport({ httpProxy: account.httpProxy });
        if (account.httpProxy) {
          log?.info?.(`[openclaw-max] Using HTTP proxy for MAX API traffic`);
        }

        try {
          const info = await getBotInfo(account.token);
          log?.info?.(`[openclaw-max] Connected as bot: ${info.name} (@${info.username})`);

          // Register bot commands menu in MAX Bot API so users see popup menu when typing /
          const defaultCommands = [
            { name: "models", description: t(account.language, "cmdModels") },
            { name: "model", description: t(account.language, "cmdModel") },
            { name: "new", description: t(account.language, "cmdNew") },
            { name: "status", description: t(account.language, "cmdStatus") },
            { name: "help", description: t(account.language, "cmdHelp") },
            { name: "commands", description: t(account.language, "cmdCommands") },
            { name: "tools", description: t(account.language, "cmdTools") },
            { name: "compact", description: t(account.language, "cmdCompact") },
            { name: "think", description: t(account.language, "cmdThink") },
            { name: "reset", description: t(account.language, "cmdReset") },
            { name: "stop", description: t(account.language, "cmdStop") },
            { name: "restart", description: t(account.language, "cmdRestart") },
            { name: "usage", description: t(account.language, "cmdUsage") },
            { name: "tts", description: t(account.language, "cmdTts") },
            { name: "voice", description: t(account.language, "cmdVoice") },
            { name: "fast", description: t(account.language, "cmdFast") },
            { name: "reasoning", description: t(account.language, "cmdReasoning") },
            { name: "verbose", description: t(account.language, "cmdVerbose") },
            { name: "whoami", description: t(account.language, "cmdWhoami") },
            { name: "context", description: t(account.language, "cmdContext") },
            { name: "tasks", description: t(account.language, "cmdTasks") },
            { name: "subagents", description: t(account.language, "cmdSubagents") },
            { name: "skills", description: t(account.language, "cmdSkills") },
            { name: "weather", description: t(account.language, "cmdWeather") },
            { name: "humanizer", description: t(account.language, "cmdHumanizer") },
            { name: "notion", description: t(account.language, "cmdNotion") },
            { name: "gog", description: t(account.language, "cmdGog") },
          ];
          await setMyCommands(account.token, defaultCommands).catch(() => {});
        } catch (err) {
          log?.error?.(
            `[openclaw-max] Token verification failed: ${err instanceof Error ? err.message : err}`,
          );
          return waitUntilAbort(ctx.abortSignal);
        }

        if (account.webhookUrl) {
          return startWebhookMode(ctx, account, cfg, log);
        } else {
          return startLongPollingMode(ctx, account, cfg, log);
        }
      },

      stopAccount: async (ctx: any) => {
        ctx.log?.info?.(`[openclaw-max] Account ${ctx.accountId} stopped`);
      },
    },

    agentPrompt: {
      messageToolHints: () => [
        "",
        "### MAX Messenger Formatting",
        "MAX supports Markdown formatting:",
        "",
        "- **bold**: `**text**` or `__text__`",
        "- *italic*: `*text*` or `_text_`",
        "- ~~strikethrough~~: `~~text~~`",
        "- `inline code`: backtick",
        "- [links](url): `[display text](https://url)`",
        "- lists: `- item` or `1. item`",
        "- checklists: `- [ ] todo`, `- [x] done`, `- [~] in progress`, `- [-] skipped`",
        "  (they render as ⬜ / ✅ / 🔄 / ⏭️ — use these for step-by-step plans)",
        "",
        "No tables and no fenced code blocks: use aligned plain lines instead.",
        "`progress_card` does NOT reach a MAX chat — never use it to show a checklist or status here; post a checklist message instead.",
        "",
        "Keep messages under 4000 characters.",
        "No emoji reactions, no message editing after send.",
      ],
    },
  };
}

// ─── Webhook mode ─────────────────────────────────────────────────────────────

async function startWebhookMode(ctx: any, account: ResolvedMaxAccount, _cfg: unknown, log: any) {
  log?.info?.(`[openclaw-max] Starting in webhook mode → ${account.webhookUrl}`);

  try {
    await subscribeWebhook(account.token, account.webhookUrl!, account.webhookSecret);
    log?.info?.(`[openclaw-max] Webhook registered: ${account.webhookUrl}`);
  } catch (err) {
    log?.error?.(
      `[openclaw-max] Failed to register webhook: ${err instanceof Error ? err.message : err}`,
    );
    return waitUntilAbort(ctx.abortSignal);
  }

  const handler = createWebhookHandler({
    account,
    deliver: async (msg) => {
      const rt = getMaxRuntime(); const currentCfg = (typeof rt.config?.current === 'function' ? rt.config.current() : (typeof rt.config?.loadConfig === 'function' ? await rt.config.loadConfig() : _cfg)) ?? _cfg;
      await deliverMessage(msg, account, currentCfg, log);
      return null;
    },
    log,
  });

  const routeKey = `${account.accountId}:${account.webhookPath}`;
  const prev = activeRouteUnregisters.get(routeKey);
  if (prev) {
    log?.info?.(`[openclaw-max] Deregistering stale webhook route`);
    prev();
    activeRouteUnregisters.delete(routeKey);
  }

  const unregister = registerPluginHttpRoute({
    path: account.webhookPath,
    auth: "plugin",
    replaceExisting: true,
    pluginId: CHANNEL_ID,
    accountId: account.accountId,
    log: (msg: string) => log?.info?.(msg),
    handler,
  });
  activeRouteUnregisters.set(routeKey, unregister);
  log?.info?.(`[openclaw-max] Webhook route registered: ${account.webhookPath}`);

  return waitUntilAbort(ctx.abortSignal, async () => {
    log?.info?.(`[openclaw-max] Stopping webhook mode for account ${account.accountId}`);
    unregister?.();
    activeRouteUnregisters.delete(routeKey);
    try {
      await deleteWebhook(account.token);
    } catch {
      // best-effort cleanup
    }
  });
}

// ─── Long polling mode ──────────────────────────��─────────────────────────────

async function startLongPollingMode(
  ctx: any,
  account: ResolvedMaxAccount,
  _cfg: unknown,
  log: any,
) {
  log?.info?.(`[openclaw-max] Starting in long polling mode for account ${account.accountId}`);

  const signal: AbortSignal = ctx.abortSignal;
  let marker: number | null | undefined = undefined;
  let consecutiveErrors = 0;

  while (!signal?.aborted) {
    try {
      const result = await getUpdates(account.token, marker, 30, signal);
      consecutiveErrors = 0;

      // Immediately advance marker to prevent reprocessing loops
      if (result.marker != null) {
        marker = result.marker;
      }

      if (result.updates.length > 0) {
        log?.info?.(`[openclaw-max] Received ${result.updates.length} update(s) for ${account.accountId}`);
        const rt = getMaxRuntime();
        const currentCfg =
          (typeof rt.config?.current === "function"
            ? rt.config.current()
            : typeof rt.config?.loadConfig === "function"
              ? await rt.config.loadConfig()
              : _cfg) ?? _cfg;

        for (const update of result.updates) {
          if (signal?.aborted) break;
          try {
            await handleUpdate(
              update,
              account,
              async (msg) => {
                await deliverMessage(msg, account, currentCfg, log);
                return null;
              },
              log,
            );
          } catch (itemErr) {
            log?.error?.(
              `[openclaw-max] Error processing update for ${account.accountId}: ${itemErr instanceof Error ? itemErr.message : String(itemErr)}`,
            );
          }
        }
      }
    } catch (err) {
      if (signal?.aborted) break;
      consecutiveErrors++;
      const errMsg = err instanceof Error ? err.message : String(err);
      log?.warn?.(
        `[openclaw-max] Long polling error (${consecutiveErrors}) for ${account.accountId}: ${errMsg}`,
      );

      // Never give up — exponential backoff up to 15 seconds
      const delay = Math.min(1000 * Math.pow(1.5, Math.min(consecutiveErrors - 1, 8)), 15_000);
      await new Promise((r) => setTimeout(r, delay));
    }
  }

  log?.info?.(`[openclaw-max] Long polling loop ended for account ${account.accountId}`);
}
