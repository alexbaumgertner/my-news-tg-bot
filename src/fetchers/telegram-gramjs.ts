import { Api, TelegramClient } from "telegram";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";
import { StringSession } from "telegram/sessions/index.js";
import type {
  ChannelInfo,
  DialogFilterLike,
  MessageLike,
  PeerLike,
  TelegramFolderConfig,
  TelegramSession,
} from "./telegram-folder.js";

/** Connect to Telegram with a user session (GramJS). Throws when the session is not valid. */
export async function connectGramJs(config: TelegramFolderConfig): Promise<TelegramSession> {
  const client = new TelegramClient(
    new StringSession(config.session),
    config.apiId,
    config.apiHash,
    {
      connectionRetries: 3,
      // The fetcher handles FLOOD_WAIT itself, so it can log it and stop on a long wait.
      floodSleepThreshold: 0,
      baseLogger: new Logger(LogLevel.NONE),
    },
  );
  await client.connect();
  try {
    if (!(await client.checkAuthorization())) {
      throw new Error("The Telegram session is not valid. Run `pnpm tg:login` again.");
    }
  } catch (error) {
    await stop(client);
    throw error;
  }
  return {
    async getDialogFilters() {
      const result = await client.invoke(new Api.messages.GetDialogFilters());
      return result.filters as unknown as DialogFilterLike[];
    },
    async resolveChannels(peers: PeerLike[]) {
      const result = await client.invoke(
        new Api.channels.GetChannels({ id: peers as unknown as Api.TypeInputChannel[] }),
      );
      const channels: ChannelInfo[] = [];
      for (const chat of result.chats) {
        if (!(chat instanceof Api.Channel)) continue;
        channels.push({
          id: chat.id.toString(),
          title: chat.title,
          username: chat.username ?? chat.usernames?.find((u) => u.active)?.username ?? null,
          broadcast: chat.broadcast === true,
          peer: new Api.InputPeerChannel({ channelId: chat.id, accessHash: chat.accessHash! }),
        });
      }
      return channels;
    },
    async getMessages(channel, options) {
      const messages = await client.getMessages(channel.peer as Api.TypeInputPeer, {
        limit: options.limit,
        // Oldest first: `offsetId` is exclusive, so this reads the ids right after `minId`.
        ...(options.oldestFirst
          ? { reverse: true, offsetId: options.minId }
          : { minId: options.minId }),
      });
      return messages as unknown as MessageLike[];
    },
    disconnect: () => stop(client),
  };
}

/** Stop the connection and the update loop, so the process can exit. */
async function stop(client: TelegramClient): Promise<void> {
  await client.disconnect();
  await client.destroy();
}
