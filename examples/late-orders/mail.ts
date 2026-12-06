import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { simpleParser, type ParsedMail } from "mailparser";

/**
 * Mail goes through two small interfaces. The sample run uses a Maildir folder and a local
 * outbox; live runs can swap in IMAP (read-only) and SMTP without touching the agent.
 */

export interface InboundMessage {
  id: string;
  from: string;
  date: Date;
  subject: string;
  text: string;
}

export interface Mailbox {
  /** Every message that arrived before `before`, oldest first. */
  list(before: Date): Promise<InboundMessage[]>;
}

export interface OutgoingMail {
  from: string;
  to: string;
  subject: string;
  text: string;
  /** When it is sent. Part of the message id, so the same text sent twice gets two ids. */
  date: Date;
}

export interface Transport {
  send(mail: OutgoingMail): Promise<{ messageId: string }>;
}

function toInbound(parsed: ParsedMail, fallbackId: string): InboundMessage {
  return {
    id: parsed.messageId ?? fallbackId,
    from: parsed.from?.text ?? "",
    date: parsed.date ?? new Date(0),
    subject: parsed.subject ?? "",
    text: (parsed.text ?? "").replace(/\r\n/g, "\n").trimEnd(),
  };
}

export class MaildirMailbox implements Mailbox {
  private cache: Promise<InboundMessage[]> | undefined;
  private readonly dir: string;

  constructor(dir: string) {
    if (!existsSync(join(dir, "cur"))) throw new Error(`${dir} is not a Maildir (no cur/ folder).`);
    this.dir = dir;
  }

  private all(): Promise<InboundMessage[]> {
    this.cache ??= Promise.all(
      ["new", "cur"].flatMap((sub) =>
        existsSync(join(this.dir, sub))
          ? readdirSync(join(this.dir, sub))
              .filter((f) => !f.startsWith("."))
              .map(async (f) => toInbound(await simpleParser(readFileSync(join(this.dir, sub, f))), `<${f}@maildir>`))
          : [],
      ),
    ).then((msgs) => msgs.sort((a, b) => a.date.getTime() - b.date.getTime() || a.id.localeCompare(b.id)));
    return this.cache;
  }

  async list(before: Date): Promise<InboundMessage[]> {
    return (await this.all()).filter((m) => m.date < before);
  }
}

/**
 * Writes each sent message as an .eml file. The message id is derived from the content, so a
 * replayed run produces the same id and the same tool result.
 */
export class OutboxTransport implements Transport {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async send(mail: OutgoingMail): Promise<{ messageId: string }> {
    const digest = createHash("sha256").update(JSON.stringify(mail)).digest("hex").slice(0, 12);
    const domain = mail.from.match(/@([^>\s]+)/)?.[1] ?? "localhost";
    const messageId = `<${digest}@${domain}>`;
    mkdirSync(this.dir, { recursive: true });
    const eml = [
      `Message-ID: ${messageId}`,
      `Date: ${mail.date.toUTCString()}`,
      `From: ${mail.from}`,
      `To: ${mail.to}`,
      `Subject: ${mail.subject}`,
      "Content-Type: text/plain; charset=utf-8",
      "",
      mail.text,
      "",
    ];
    writeFileSync(join(this.dir, `${digest}.eml`), eml.join("\n"));
    return { messageId };
  }
}

/** IMAP, opened read-only: the agent can read the inbox but never move, flag or delete mail. */
export class ImapMailbox implements Mailbox {
  private readonly url: URL;

  constructor(url: string) {
    this.url = new URL(url);
  }

  async list(before: Date): Promise<InboundMessage[]> {
    const { ImapFlow } = await import("imapflow");
    const client = new ImapFlow({
      host: this.url.hostname,
      port: Number(this.url.port || 993),
      secure: this.url.protocol === "imaps:",
      auth: { user: decodeURIComponent(this.url.username), pass: decodeURIComponent(this.url.password) },
      logger: false,
    });
    await client.connect();
    try {
      await client.mailboxOpen("INBOX", { readOnly: true });
      const since = new Date(before.getTime() - 14 * 86_400_000);
      const out: InboundMessage[] = [];
      for await (const msg of client.fetch({ since, before }, { source: true, uid: true })) {
        if (msg.source) out.push(toInbound(await simpleParser(msg.source), `<imap-${msg.uid}@${this.url.hostname}>`));
      }
      return out.filter((m) => m.date < before).sort((a, b) => a.date.getTime() - b.date.getTime());
    } finally {
      await client.logout();
    }
  }
}

export class SmtpTransport implements Transport {
  private readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  async send(mail: OutgoingMail): Promise<{ messageId: string }> {
    const nodemailer = await import("nodemailer");
    const info = await nodemailer.createTransport(this.url).sendMail(mail);
    return { messageId: info.messageId };
  }
}
