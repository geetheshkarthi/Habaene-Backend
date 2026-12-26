import { createHash } from "node:crypto";

/**
 * Mailchimp audience sync. Enabled when MAILCHIMP_API_KEY (e.g. "abc123-us21")
 * and MAILCHIMP_LIST_ID are set; otherwise a silent no-op so the site keeps working.
 */
function cfg() {
  const key = process.env["MAILCHIMP_API_KEY"];
  const list = process.env["MAILCHIMP_LIST_ID"];
  if (!key || !list) return null;
  const dc = key.split("-")[1];
  if (!dc) return null;
  return { key, list, base: `https://${dc}.api.mailchimp.com/3.0` };
}

async function put(email: string, status: "pending" | "unsubscribed", extra?: Record<string, unknown>) {
  const c = cfg();
  if (!c) return { skipped: true as const };
  const hash = createHash("md5").update(email.toLowerCase()).digest("hex");
  const res = await fetch(`${c.base}/lists/${c.list}/members/${hash}`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Basic ${Buffer.from(`habane:${c.key}`).toString("base64")}`,
    },
    // A new signup starts as "pending": Mailchimp emails a confirmation link (double opt-in).
    // An existing contact keeps its current status, so an unsubscribed or cleaned address is never revived.
    body: JSON.stringify({
      email_address: email,
      status_if_new: status,
      ...(status === "unsubscribed" ? { status } : {}),
      ...extra,
    }),
  });
  if (!res.ok) throw new Error(`Mailchimp ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return { skipped: false as const };
}

export const mailchimpSubscribe = (email: string, source?: string) =>
  put(email, "pending", source ? { tags: [source] } : undefined);
export const mailchimpUnsubscribe = (email: string) => put(email, "unsubscribed");
