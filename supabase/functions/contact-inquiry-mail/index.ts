import nodemailer from "npm:nodemailer@10.6.2";

const mailbox = "harante@baseeredgeai.tech";
const team = new Set([mailbox, "yali@baseeredgeai.tech", "yhasan@baseeredgeai.tech"]);

type Delivery = {
  inquiry_id: string;
  recipient: string;
  lease_token: string;
  sender_name: string;
  reply_email: string;
  message: string;
};

async function rpc(name: string, body: Record<string, unknown>) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const response = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/" + name, {
    method: "POST",
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Mail queue unavailable");
  return await response.json();
}

function inquiryMessage(row: Delivery) {
  if (!team.has(row.recipient)) throw new Error("Unknown team mailbox");
  // Only a single ordinary mailbox goes in the Reply-To header. Preserve the
  // original visitor input in plain text even when it contains address syntax.
  const simpleAddress = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
  return {
    from: { name: "Baseer Edge AI", address: mailbox },
    to: { address: row.recipient, name: "" },
    replyTo: simpleAddress.test(row.reply_email) ? { address: row.reply_email, name: "" } : undefined,
    subject: "Website contact inquiry #" + row.inquiry_id,
    messageId: "<inquiry-" + row.inquiry_id + "-" + row.recipient + ">",
    text: "A visitor sent an inquiry through the Baseer Edge AI contact form.\n\n" +
      row.sender_name + "\n" + row.reply_email + "\n\n" + row.message,
  };
}

Deno.serve(async (request) => {
  const token = Deno.env.get("CONTACT_MAIL_DISPATCH_TOKEN");
  if (!token || request.headers.get("X-Dispatch-Token") !== token) return new Response(null, { status: 403 });
  if (request.method !== "POST") return new Response(null, { status: 405 });

  const verify = new URL(request.url).searchParams.get("check") === "smtp";
  const password = Deno.env.get("CONTACT_SMTP_PASSWORD");
  if (!password && !verify) return Response.json({ error: "Sender setup pending" }, { status: 503 });
  const transport = nodemailer.createTransport({
    host: "mail.privateemail.com", port: 465, secure: true,
    auth: password ? { user: mailbox, pass: password } : undefined,
    connectionTimeout: 7000, greetingTimeout: 7000, socketTimeout: 12000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  let accepted = 0;
  try {
    if (verify) {
      await transport.verify();
      return Response.json({ smtp_connected: true, authenticated: Boolean(password) });
    }
    // Bound each invocation. Other invocations can only claim unleased rows.
    const deadline = Date.now() + 45000;
    for (let i = 0; i < 9 && Date.now() < deadline; i++) {
      const [row]: Delivery[] = await rpc("claim_contact_email", {});
      if (!row) break;
      let error: string | null = null;
      try {
        const result = await transport.sendMail(inquiryMessage(row));
        if (!result.accepted.includes(row.recipient)) error = "smtp_failure";
      } catch (e) {
        error = (e as { code?: string }).code === "EAUTH" ? "smtp_auth" : "smtp_failure";
      }
      const saved = await rpc("finish_contact_email", {
        p_inquiry_id: row.inquiry_id, p_recipient: row.recipient, p_lease_token: row.lease_token, p_error: error,
      });
      if (!saved) throw new Error("Delivery lease expired");
      if (error) return Response.json({ accepted, error }, { status: 502 });
      accepted++;
    }
    return Response.json({ accepted });
  } catch {
    return Response.json({ accepted, error: verify ? "SMTP verification failed" : "Mail queue unavailable" }, { status: 502 });
  } finally {
    transport.close();
  }
});
