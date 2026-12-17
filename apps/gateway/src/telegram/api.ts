import type { Bot } from "grammy";

export interface InlineButton {
  text: string;
  data: string;
}

export interface SendOptions {
  parseMode?: "HTML";
  /** Inline keyboard, one array per row. */
  keyboard?: InlineButton[][];
}

/** The slice of the Telegram Bot API the adapter uses; tests inject a fake that records calls. */
export interface TelegramApi {
  sendMessage(chatId: number, text: string, options?: SendOptions): Promise<{ message_id: number }>;
  editMessageText(chatId: number, messageId: number, text: string, options?: SendOptions): Promise<void>;
  sendChatAction(chatId: number, action: "typing"): Promise<void>;
  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void>;
  setWebhook(input: { url: string; secretToken: string }): Promise<void>;
}

/** Bot API client backed by grammY's `bot.api`. Links in answers are citations, so previews are off. */
export function grammyApi(bot: Bot): TelegramApi {
  const extra = (o?: SendOptions) => ({
    ...(o?.parseMode ? { parse_mode: o.parseMode } : {}),
    ...(o?.keyboard
      ? { reply_markup: { inline_keyboard: o.keyboard.map((row) => row.map((b) => ({ text: b.text, callback_data: b.data }))) } }
      : {}),
    link_preview_options: { is_disabled: true },
  });
  return {
    async sendMessage(chatId, text, options) {
      const sent = await bot.api.sendMessage(chatId, text, extra(options));
      return { message_id: sent.message_id };
    },
    async editMessageText(chatId, messageId, text, options) {
      await bot.api.editMessageText(chatId, messageId, text, extra(options));
    },
    async sendChatAction(chatId, action) {
      await bot.api.sendChatAction(chatId, action);
    },
    async answerCallbackQuery(callbackQueryId, text) {
      await bot.api.answerCallbackQuery(callbackQueryId, text === undefined ? undefined : { text });
    },
    async setWebhook({ url, secretToken }) {
      await bot.api.setWebhook(url, {
        secret_token: secretToken,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      });
    },
  };
}
