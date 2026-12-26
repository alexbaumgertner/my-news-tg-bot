// One-off login for the `telegram_folder` source. Run it on your own machine: `pnpm tg:login`.
// It asks for the phone number, the code and the 2FA password. It prints the session string.
// It never writes the session to a file. Put the string in TELEGRAM_SESSION in the env file.
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { TelegramClient } from "telegram";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";
import { StringSession } from "telegram/sessions/index.js";

const rl = createInterface({ input: stdin, output: stdout });
const ask = (question: string) => rl.question(question);

async function main(): Promise<void> {
  const apiId = Number(process.env.TELEGRAM_API_ID || (await ask("api_id (my.telegram.org): ")));
  const apiHash = process.env.TELEGRAM_API_HASH || (await ask("api_hash: "));
  if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
    throw new Error("api_id must be a positive number and api_hash must not be empty.");
  }
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, {
    connectionRetries: 3,
    baseLogger: new Logger(LogLevel.NONE),
  });
  try {
    await client.start({
      phoneNumber: () => ask("Phone number (international format): "),
      phoneCode: () => ask("Code from Telegram: "),
      password: () => ask("2FA password (leave empty if none): "),
      onError: (error) => console.error(`Login error: ${error.message}`),
    });
    console.log("\nSession string. Keep it secret: it gives full access to the account.\n");
    console.log(client.session.save());
  } finally {
    await client.disconnect();
    await client.destroy();
    rl.close();
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
