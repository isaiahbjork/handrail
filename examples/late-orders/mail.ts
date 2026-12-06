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
  /** The From header as displayed, e.g. "Rita Novak <orders@kessler-fasteners.example>". */
  from: string;
  /** The bare From address, lowercased. Suppliers are matched on this, never on the display name. */
  address: string;
  date: Date;
  subject: string;
  text: string;
  /**
   * From the topmost Authentication-Results header (the one your own mail server added): true on
   * dmarc=pass or on a dkim=pass signed by the From domain, false otherwise. Unset when the
   * message has no such header, as in the local sample Maildir.
   */
  authenticated?: boolean;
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

/**
 * Whether the receiving server vouched for the From domain. Only the topmost header counts: a
 * sender can put any Authentication-Results lines into its own message, below the one your server
 * prepends. SPF alone proves nothing about the From domain, so it is not enough.
 */
function authenticated(parsed: ParsedMail, address: string): boolean | undefined {
  const top = parsed.headerLines.find((h) => h.key === "authentication-results");
  if (!top) return undefined;
  const line = top.line.toLowerCase();
  const domain = address.split("@")[1] ?? "";
  if (/\bdmarc=pass\b/.test(line)) return true;
  for (const m of line.matchAll(/\bdkim=pass\b[^;]*?header\.d=([a-z0-9.-]+)/g)) {
    if (domain === m[1] || domain.endsWith(`.${m[1]}`)) return true;
  }
  return false;
}

function toInbound(parsed: ParsedMail, fallbackId: string): InboundMessage {
  const address = (parsed.from?.value[0]?.address ?? "").toLowerCase();
  const auth = authenticated(parsed, address);
  return {
    id: parsed.messageId ?? fallbackId,
    from: parsed.from?.text ?? "",
    address,
    date: parsed.date ?? new Date(0),
    subject: parsed.subject ?? "",
    text: (parsed.text ?? "").replace(/\r\n/g, "\n").trimEnd(),
    ...(auth === undefined ? {} : { authenticated: auth }),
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
              .map(async (f) =>
                toInbound(await simpleParser(readFileSync(join(this.dir, sub, f))), `<${f}@maildir>`),
              )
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

/**
 * IMAP, opened read-only: the agent can read the inbox but never move, flag or delete mail. It
 * fetches only mail from the given supplier domains, from `since` on, and keeps the result for the
 * rest of the run instead of downloading the inbox for every tool call.
 */
export class ImapMailbox implements Mailbox {
  private readonly url: URL;
  private readonly domains: string[];
  private readonly since: Date;
  private cache: { before: number; messages: Promise<InboundMessage[]> } | undefined;

  constructor(url: string, opts: { domains: string[]; since: Date }) {
    this.url = new URL(url);
    this.domains = opts.domains;
    this.since = opts.since;
  }

  list(before: Date): Promise<InboundMessage[]> {
    if (this.cache?.before !== before.getTime())
      this.cache = { before: before.getTime(), messages: this.fetch(before) };
    return this.cache.messages;
  }

  private async fetch(before: Date): Promise<InboundMessage[]> {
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
      const out: InboundMessage[] = [];
      const query = { since: this.since, before, or: this.domains.map((d) => ({ from: `@${d}` })) };
      for await (const msg of client.fetch(query, { source: true, uid: true })) {
        if (msg.source)
          out.push(toInbound(await simpleParser(msg.source), `<imap-${msg.uid}@${this.url.hostname}>`));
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
