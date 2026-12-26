/**
 * Server-only commerce engine: price recalculation, order creation, payment
 * session creation (Stripe, Razorpay, Slice) and webhook fulfilment. Prices
 * always come from the database — never from the client payload.
 */
import { z } from "zod";

import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database } from "@/integrations/supabase/types";
import { LOG_EVENTS, logEvent } from "./logger.server";
import { createCheckoutSession, stripeRequest, type StripeEvent } from "./stripe.server";
import { fromMinor, getRate, toMinor } from "./fx.server";
import {
  createOrder as createRazorpayOrder,
  refundPayment as refundRazorpayPayment,
} from "./razorpay.server";
import {
  createOrder as createSliceOrder,
  refundPayment as refundSlicePayment,
} from "./slice.server";
import type { RazorpayEvent } from "./razorpay.server";
import type { SliceEvent } from "./slice.server";
import {
  orderConfirmationEmail,
  sendEmail,
  type LegalFooter,
  type OrderEmailData,
} from "./email.server";

export const paymentProviderSchema = z.enum(["stripe", "razorpay", "slice"]);
export type PaymentProvider = z.infer<typeof paymentProviderSchema>;

export const cartItemSchema = z.object({
  product_id: z.string().uuid(),
  quantity: z.number().int().min(1).max(20),
  size: z.string().trim().max(20).optional(),
  color: z.string().trim().max(40).optional(),
});

export const addressSchema = z.object({
  first_name: z.string().trim().min(1).max(80),
  last_name: z.string().trim().min(1).max(80),
  line1: z.string().trim().min(1).max(160),
  line2: z.string().trim().max(160).optional(),
  postal_code: z.string().trim().min(1).max(20),
  city: z.string().trim().min(1).max(80),
  state: z.string().trim().max(80).optional(),
  country: z.string().trim().min(2).max(2),
  phone: z.string().trim().max(40).optional(),
});

export const orderInputSchema = z.object({
  items: z.array(cartItemSchema).min(1).max(50),
  email: z.string().trim().email().max(255),
  shipping_address: addressSchema,
  billing_address: addressSchema.optional(),
  discount_code: z.string().trim().max(40).optional(),
  newsletter_opt_in: z.boolean().optional(),
  gdpr_consent_text: z.string().trim().max(500).optional(),
  utm_source: z.string().trim().max(100).optional(),
  utm_medium: z.string().trim().max(100).optional(),
  utm_campaign: z.string().trim().max(100).optional(),
  utm_content: z.string().trim().max(100).optional(),
});

export const checkoutSchema = orderInputSchema.extend({
  success_url: z.string().url().max(500),
  cancel_url: z.string().url().max(500),
  payment_provider: paymentProviderSchema.default("stripe"),
  /** The shopper's display currency. Stripe charges in it when possible. */
  currency: z.string().trim().toUpperCase().length(3).optional(),
});

export type OrderInput = z.infer<typeof orderInputSchema>;
export type CheckoutInput = z.infer<typeof checkoutSchema>;

const round = (n: number) => Math.round(n * 100) / 100;

const descriptionOf = (l: { size: string | null; color: string | null }) =>
  [l.size, l.color].filter(Boolean).join(" · ");

export async function getStoreSettings() {
  const { data, error } = await supabaseAdmin
    .from("store_settings")
    .select("*")
    .eq("singleton", true)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error("Store settings are not configured");
  return data;
}

export function legalFooter(settings: Awaited<ReturnType<typeof getStoreSettings>>): LegalFooter {
  return {
    legal_company_name: settings.legal_company_name,
    vat_id: settings.vat_id,
    support_email: settings.support_email,
    withdrawal_window_days: settings.withdrawal_window_days,
  };
}

/** Recalculate the whole basket from database prices, stock and discounts. */
export async function priceCart(input: OrderInput) {
  const settings = await getStoreSettings();

  const ids = [...new Set(input.items.map((i) => i.product_id))];
  const { data: products, error } = await supabaseAdmin
    .from("products")
    .select("id, name, code, price, stock, is_active, deleted_at, card_image")
    .in("id", ids);
  if (error) throw new Error(error.message);

  const lines = input.items.map((item) => {
    const product = products?.find((p) => p.id === item.product_id);
    if (!product || !product.is_active || product.deleted_at) {
      throw new Error(`Product ${item.product_id} is not available`);
    }
    if (product.stock < item.quantity) {
      throw new Error(`Not enough stock for ${product.name}`);
    }
    const unit_price = Number(product.price);
    return {
      product_id: product.id,
      product_code: product.code ?? "",
      product_name: product.name,
      product_image: product.card_image ?? null,
      quantity: item.quantity,
      size: item.size ?? null,
      color: item.color ?? null,
      unit_price,
      subtotal: round(unit_price * item.quantity),
    };
  });

  const subtotal = round(lines.reduce((sum, l) => sum + l.subtotal, 0));

  // Discount
  let discount_amount = 0;
  let discount_code: string | null = null;
  if (input.discount_code) {
    const { data: code } = await supabaseAdmin
      .from("discount_codes")
      .select("*")
      .ilike("code", input.discount_code)
      .is("deleted_at", null)
      .eq("is_active", true)
      .maybeSingle();
    const expired = code?.expires_at ? new Date(code.expires_at) < new Date() : false;
    const exhausted = code?.max_uses != null && code.uses_so_far >= code.max_uses;
    if (code && !expired && !exhausted && subtotal >= Number(code.min_order)) {
      discount_amount =
        code.type === "percent"
          ? round((subtotal * Number(code.value)) / 100)
          : Math.min(round(Number(code.value)), subtotal);
      discount_code = code.code;
    } else {
      throw new Error("Discount code is not valid for this order");
    }
  }

  // Auto-apply the best eligible active Promotion (admin-run site-wide/
  // category offers, distinct from a customer-entered discount code).
  // A promotion and a manual code don't stack — whichever discounts more
  // wins — but free shipping is a separate benefit and always applies when
  // eligible. "buy_x_get_y" promotions are excluded from auto-apply (needs
  // per-line-item matching this pricing pass doesn't attempt) but still
  // show up via the public active-promotions endpoint for display.
  const now = new Date();
  const { data: activePromotions } = await supabaseAdmin
    .from("promotions")
    .select("*")
    .eq("status", "active");
  const productIds = new Set(lines.map((l) => l.product_id));
  // category_ids is typed uuid[], but products.category is a plain enum
  // (no separate categories table exists in this schema) — there is no
  // meaningful way to match the two, so category-scoped promotions are not
  // auto-applied. Only "all" and explicit "products" scoping are supported.
  const eligible = (activePromotions ?? []).filter((p) => {
    if (p.start_at && new Date(p.start_at) > now) return false;
    if (p.end_at && new Date(p.end_at) < now) return false;
    if (p.min_order != null && subtotal < Number(p.min_order)) return false;
    if (p.applies_to === "all") return true;
    if (p.applies_to === "products") return (p.product_ids ?? []).some((id) => productIds.has(id));
    return false;
  });

  let promotion_id: string | null = null;
  const monetary = eligible.filter((p) => p.type === "percent" || p.type === "fixed");
  const bestMonetary = monetary.reduce<{ id: string; amount: number } | null>((best, p) => {
    const amount =
      p.type === "percent"
        ? round((subtotal * Number(p.value ?? 0)) / 100)
        : Math.min(round(Number(p.value ?? 0)), subtotal);
    return !best || amount > best.amount ? { id: p.id, amount } : best;
  }, null);
  if (bestMonetary && bestMonetary.amount > discount_amount) {
    discount_amount = bestMonetary.amount;
    discount_code = null;
    promotion_id = bestMonetary.id;
  }
  const freeShippingPromotion = eligible.find((p) => p.type === "free_shipping");
  if (freeShippingPromotion && !promotion_id) promotion_id = freeShippingPromotion.id;

  const netAfterDiscount = round(subtotal - discount_amount);
  const threshold = settings.free_shipping_threshold;
  const shipping_cost =
    freeShippingPromotion || (threshold != null && netAfterDiscount >= Number(threshold))
      ? 0
      : Number(settings.shipping_cost);

  const total = round(netAfterDiscount + shipping_cost);
  // Prices are gross (VAT included), as required for EU consumer pricing.
  const rate = Number(settings.default_vat_rate);
  const vat_rate = rate > 1 ? rate : round(rate * 100);
  const vat_amount = round(total - total / (1 + vat_rate / 100));

  return {
    settings,
    lines,
    subtotal,
    discount_amount,
    discount_code,
    promotion_id,
    shipping_cost,
    vat_rate,
    vat_amount,
    total,
  };
}

/** Create a pending order + its line items from a freshly priced cart. */
export async function createOrderRecord(
  input: OrderInput,
  priced: Awaited<ReturnType<typeof priceCart>>,
  // "manual" is used by the plain POST /api/v1/orders endpoint (createOrder
  // in handlers.server.ts), which creates a pending order with no payment
  // session at all — distinct from the three real gateways, and never
  // reaches fulfilOrder/PAYMENT_REFERENCE_COLUMN since it has no checkout.
  paymentMethod: PaymentProvider | "manual" = "stripe",
) {
  const customer_name =
    `${input.shipping_address.first_name} ${input.shipping_address.last_name}`.trim();
  const now = new Date().toISOString();

  // Upsert customer record
  const { data: customer } = await supabaseAdmin
    .from("customers")
    .upsert(
      {
        email: input.email,
        first_name: input.shipping_address.first_name,
        last_name: input.shipping_address.last_name,
        phone: input.shipping_address.phone ?? null,
        newsletter_opt_in: input.newsletter_opt_in ?? false,
        gdpr_consent_at: now,
        gdpr_consent_text: input.gdpr_consent_text ?? "Checkout privacy policy accepted",
        // A customer deleted in the admin reappears when they order again.
        deleted_at: null,
      },
      { onConflict: "email" },
    )
    .select("id")
    .maybeSingle();

  const { data: numberRow, error: numberError } = await supabaseAdmin.rpc("generate_order_number");
  if (numberError) throw new Error(numberError.message);

  const { data: order, error: orderError } = await supabaseAdmin
    .from("orders")
    .insert({
      order_number: numberRow as unknown as string,
      customer_id: customer?.id ?? null,
      customer_email: input.email,
      customer_name,
      customer_phone: input.shipping_address.phone ?? null,
      shipping_address: input.shipping_address,
      billing_address: input.billing_address ?? input.shipping_address,
      subtotal: priced.subtotal,
      discount_amount: priced.discount_amount,
      discount_code: priced.discount_code,
      promotion_id: priced.promotion_id,
      utm_source: input.utm_source ?? null,
      utm_medium: input.utm_medium ?? null,
      utm_campaign: input.utm_campaign ?? null,
      utm_content: input.utm_content ?? null,
      shipping_cost: priced.shipping_cost,
      // orders.vat_rate is numeric(5,4) — stored as a fraction (0.19), not 19.
      vat_rate: round((priced.vat_rate / 100) * 10000) / 10000,
      vat_amount: priced.vat_amount,
      total: priced.total,
      currency: "EUR",
      status: "pending",
      payment_status: "pending",
      payment_method: paymentMethod,
      gdpr_consent_at: now,
      gdpr_consent_text: input.gdpr_consent_text ?? "Checkout privacy policy accepted",
    })
    .select("*")
    .single();
  if (orderError) throw new Error(orderError.message);

  const { error: itemsError } = await supabaseAdmin.from("order_items").insert(
    priced.lines.map((l) => ({
      order_id: order.id,
      product_id: l.product_id,
      product_code: l.product_code,
      product_name: l.product_name,
      product_image: l.product_image,
      quantity: l.quantity,
      size: l.size,
      color: l.color,
      unit_price: l.unit_price,
      subtotal: l.subtotal,
    })),
  );
  if (itemsError) throw new Error(itemsError.message);

  return order;
}

/** Fixed rupee prices set in the admin, by product id. Empty when none are set or the column does not exist yet. */
export async function inrPrices(ids: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (!ids.length) return map;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabaseAdmin as any).from("products").select("id, price_inr").in("id", ids);
    if (error) return map;
    for (const r of (data ?? []) as Array<{ id: string; price_inr: number | string | null }>) {
      const v = Number(r.price_inr);
      if (r.price_inr != null && Number.isFinite(v) && v > 0) map.set(r.id, v);
    }
  } catch {
    // No rupee prices available: everything is converted from euros.
  }
  return map;
}

/** Create a pending order + its items, then open a payment session with the chosen provider. */
export async function startCheckout(input: CheckoutInput) {
  const priced = await priceCart(input);
  const { settings } = priced;
  const provider = input.payment_provider;
  const order = await createOrderRecord(input, priced, provider);

  const totals = {
    order_id: order.id,
    order_number: order.order_number,
    payment_provider: provider,
    subtotal: priced.subtotal,
    total: priced.total,
    currency: "EUR",
    vat_rate: priced.vat_rate,
    vat_amount: priced.vat_amount,
    shipping_cost: priced.shipping_cost,
    discount_amount: priced.discount_amount,
    support_email: settings.support_email,
  };

  if (provider === "razorpay") {
    // Razorpay charges in rupees: the admin's fixed rupee price for a product, otherwise its euro price converted.
    const fx = await getRate("INR");
    if (!fx) throw new Error("Razorpay payments are unavailable right now");
    const fixed = await inrPrices(priced.lines.map((l) => l.product_id));
    const ratio = priced.subtotal > 0 ? (priced.subtotal - priced.discount_amount) / priced.subtotal : 1;
    const itemsInr = priced.lines.reduce((sum, l) => {
      const unit = fixed.get(l.product_id) ?? l.unit_price * fx;
      return sum + Math.round(unit * ratio) * l.quantity;
    }, 0);
    const totalInr = itemsInr + Math.round(priced.shipping_cost * fx);

    // Save what will be charged before the customer can pay (refunds and the payment check depend on it).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: saveError } = await (supabaseAdmin as any)
      .from("orders")
      .update({ charge_currency: "INR", charge_total: totalInr, fx_rate: fx })
      .eq("id", order.id);
    if (saveError) throw new Error(saveError.message);

    const rpOrder = await createRazorpayOrder({
      amountCents: totalInr * 100,
      currency: "INR",
      receipt: order.order_number,
      notes: { order_id: order.id, order_number: order.order_number },
    });
    await supabaseAdmin.from("orders").update({ razorpay_order_id: rpOrder.id }).eq("id", order.id);
    return {
      ...totals,
      checkout_url: null,
      razorpay_order_id: rpOrder.id,
      razorpay_key_id: process.env["RAZORPAY_KEY_ID"] ?? "",
      razorpay_amount: totalInr * 100,
      razorpay_currency: "INR",
      charge_currency: "INR",
      charge_total: totalInr,
    };
  }

  if (provider === "slice") {
    const sliceOrder = await createSliceOrder({
      amountCents: Math.round(priced.total * 100),
      currency: "EUR",
      receipt: order.order_number,
      customerEmail: input.email,
      successUrl: input.success_url,
      cancelUrl: input.cancel_url,
      notes: { order_id: order.id, order_number: order.order_number },
    });
    await supabaseAdmin.from("orders").update({ slice_order_id: sliceOrder.id }).eq("id", order.id);
    return { ...totals, checkout_url: sliceOrder.checkout_url ?? null };
  }

  // Default: Stripe.
  const discountRatio =
    priced.subtotal > 0 ? (priced.subtotal - priced.discount_amount) / priced.subtotal : 1;

  const lines = priced.lines.map((l) => ({
    name: l.product_name,
    ...(descriptionOf(l) ? { description: descriptionOf(l) } : {}),
    quantity: l.quantity,
    // Discount is spread proportionally so the Stripe total matches ours.
    eur: l.unit_price * discountRatio,
  }));

  // Charge in the shopper's currency, but only once what will be charged is saved on the order
  // (refunds depend on it). Otherwise charge in EUR.
  let currency = "EUR";
  let rate = 1;
  let charged: { charge_currency: string; charge_total: number } | null = null;
  if (input.currency && input.currency !== "EUR") {
    const wanted = input.currency;
    const fx = await getRate(wanted);
    if (fx) {
      const minor = lines.reduce(
        (sum, l) => sum + toMinor(l.eur, wanted, fx) * l.quantity,
        toMinor(priced.shipping_cost, wanted, fx),
      );
      const record = { charge_currency: wanted, charge_total: fromMinor(minor, wanted) };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (supabaseAdmin as any)
        .from("orders")
        .update({ ...record, fx_rate: fx })
        .eq("id", order.id);
      if (!error) {
        currency = wanted;
        rate = fx;
        charged = record;
      }
    }
  }

  const session = await createCheckoutSession({
    currency,
    customerEmail: input.email,
    successUrl: input.success_url,
    cancelUrl: input.cancel_url,
    metadata: { order_id: order.id, order_number: order.order_number },
    shippingCents: toMinor(priced.shipping_cost, currency, rate),
    discountCents: toMinor(priced.discount_amount, currency, rate),
    lineItems: lines.map(({ eur, ...l }) => ({ ...l, amountCents: toMinor(eur, currency, rate) })),
  });

  await supabaseAdmin.from("orders").update({ stripe_session_id: session.id }).eq("id", order.id);

  return { ...totals, ...charged, checkout_url: session.url };
}

/** Which order column stores a given provider's payment reference id. */
const PAYMENT_REFERENCE_COLUMN = {
  stripe: "payment_intent_id",
  razorpay: "razorpay_payment_id",
  slice: "slice_payment_id",
} as const satisfies Record<PaymentProvider, string>;

/** Mark an order paid, decrement stock, count discount use, send confirmation. */
export async function fulfilOrder(
  orderId: string,
  paymentReferenceId: string | null,
  provider: PaymentProvider = "stripe",
) {
  const { data: order, error } = await supabaseAdmin
    .from("orders")
    .select("*, order_items(*)")
    .eq("id", orderId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!order) throw new Error(`Order ${orderId} not found`);
  if (order.payment_status === "paid") return { alreadyProcessed: true };

  // Built as two steps rather than one object literal with a computed key:
  // TS treats a union-typed computed key in an object literal as a generic
  // index signature rather than expanding it per-key, which conflicts with
  // exactOptionalPropertyTypes on the generated Update type.
  const patch: Record<string, unknown> = { payment_status: "paid", status: "confirmed" };
  patch[PAYMENT_REFERENCE_COLUMN[provider]] = paymentReferenceId;
  await supabaseAdmin
    .from("orders")
    .update(patch as Database["public"]["Tables"]["orders"]["Update"])
    .eq("id", order.id);

  for (const item of order.order_items) {
    if (!item.product_id) continue;
    const { data: product } = await supabaseAdmin
      .from("products")
      .select("stock")
      .eq("id", item.product_id)
      .maybeSingle();
    if (product) {
      await supabaseAdmin
        .from("products")
        .update({ stock: Math.max(0, product.stock - item.quantity) })
        .eq("id", item.product_id);
    }
  }

  if (order.discount_code) {
    const { data: code } = await supabaseAdmin
      .from("discount_codes")
      .select("id, uses_so_far")
      .eq("code", order.discount_code)
      .maybeSingle();
    if (code) {
      await supabaseAdmin
        .from("discount_codes")
        .update({ uses_so_far: code.uses_so_far + 1 })
        .eq("id", code.id);
    }
  }

  if (order.promotion_id) {
    const { data: promotion } = await supabaseAdmin
      .from("promotions")
      .select("id, usage_count")
      .eq("id", order.promotion_id)
      .maybeSingle();
    if (promotion) {
      await supabaseAdmin
        .from("promotions")
        .update({ usage_count: promotion.usage_count + 1 })
        .eq("id", promotion.id);
    }
  }

  const settings = await getStoreSettings();
  const emailData: OrderEmailData = {
    order_number: order.order_number,
    customer_name: order.customer_name,
    customer_email: order.customer_email,
    items: order.order_items.map((i) => ({
      product_name: i.product_name,
      quantity: i.quantity,
      subtotal: Number(i.subtotal),
    })),
    subtotal: Number(order.subtotal),
    shipping_cost: Number(order.shipping_cost),
    discount_amount: Number(order.discount_amount),
    vat_amount: Number(order.vat_amount),
    total: Number(order.total),
    currency: order.currency,
    charge_currency: (order as { charge_currency?: string | null }).charge_currency ?? null,
    charge_total: Number((order as { charge_total?: number | null }).charge_total ?? 0),
  };
  const mail = orderConfirmationEmail(emailData, legalFooter(settings));
  // A failed email (for example while the sender domain is unverified) must not undo a paid order.
  // sendEmail already records the failure in the event log.
  await sendEmail({ to: order.customer_email, ...mail }).catch(() => undefined);

  await logEvent(LOG_EVENTS.checkoutCompleted, {
    message: `Order ${order.order_number} paid`,
    orderId: order.id,
    context: { total: Number(order.total), provider, payment_reference_id: paymentReferenceId },
  });

  return { alreadyProcessed: false };
}

export async function markPaymentFailed(orderId: string) {
  await logEvent(LOG_EVENTS.paymentFailed, {
    level: "warn",
    message: "Payment failed or session expired",
    orderId,
  });
  await supabaseAdmin
    .from("orders")
    .update({
      payment_status: "failed",
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
    })
    .eq("id", orderId);
}

export async function markRefunded(
  paymentReferenceId: string,
  provider: PaymentProvider = "stripe",
) {
  await logEvent(LOG_EVENTS.refund, {
    message: `${provider} reported a refund`,
    context: { provider, payment_reference_id: paymentReferenceId },
  });
  await supabaseAdmin
    .from("orders")
    .update({ payment_status: "refunded" })
    .eq(PAYMENT_REFERENCE_COLUMN[provider], paymentReferenceId);
}

/** Route a verified Stripe event to the right fulfilment action. */
export async function handleStripeEvent(event: StripeEvent) {
  const object = event.data.object as Record<string, unknown>;
  const metadata = (object["metadata"] ?? {}) as Record<string, string>;

  switch (event.type) {
    case "checkout.session.completed": {
      const orderId = metadata["order_id"];
      if (!orderId) return { handled: false };
      const paymentIntent =
        typeof object["payment_intent"] === "string" ? (object["payment_intent"] as string) : null;
      await fulfilOrder(orderId, paymentIntent, "stripe");
      return { handled: true };
    }
    case "checkout.session.expired":
    case "payment_intent.payment_failed": {
      const orderId = metadata["order_id"];
      if (orderId) await markPaymentFailed(orderId);
      return { handled: Boolean(orderId) };
    }
    case "charge.refunded": {
      const paymentIntent =
        typeof object["payment_intent"] === "string" ? (object["payment_intent"] as string) : null;
      if (paymentIntent) await markRefunded(paymentIntent, "stripe");
      return { handled: Boolean(paymentIntent) };
    }
    default:
      return { handled: false };
  }
}

/** Route a verified Razorpay event to the right fulfilment action. */
export async function handleRazorpayEvent(event: RazorpayEvent) {
  switch (event.event) {
    case "payment.captured": {
      const payment = event.payload.payment?.entity;
      const notes = (payment?.["notes"] ?? {}) as Record<string, string>;
      const orderId = notes["order_id"];
      const paymentId = typeof payment?.["id"] === "string" ? (payment["id"] as string) : null;
      if (!orderId) return { handled: false };
      // Only mark an order paid when the captured amount and currency are what we asked for.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: expected } = await (supabaseAdmin as any)
        .from("orders")
        .select("charge_currency, charge_total")
        .eq("id", orderId)
        .maybeSingle();
      if (expected?.charge_currency === "INR") {
        const wanted = Math.round(Number(expected.charge_total) * 100);
        if (Number(payment?.["amount"]) !== wanted || String(payment?.["currency"]) !== "INR") {
          await logEvent(LOG_EVENTS.paymentFailed, {
            level: "error",
            message: "Razorpay payment does not match the order amount",
            orderId,
            context: { expected_paise: wanted, got_paise: Number(payment?.["amount"]), currency: String(payment?.["currency"]) },
          });
          return { handled: false };
        }
      }
      await fulfilOrder(orderId, paymentId, "razorpay");
      return { handled: true };
    }
    case "payment.failed": {
      const payment = event.payload.payment?.entity;
      const notes = (payment?.["notes"] ?? {}) as Record<string, string>;
      const orderId = notes["order_id"];
      if (orderId) await markPaymentFailed(orderId);
      return { handled: Boolean(orderId) };
    }
    case "refund.processed": {
      const refund = event.payload.refund?.entity;
      const paymentId =
        typeof refund?.["payment_id"] === "string" ? (refund["payment_id"] as string) : null;
      if (paymentId) await markRefunded(paymentId, "razorpay");
      return { handled: Boolean(paymentId) };
    }
    default:
      return { handled: false };
  }
}

/** Route a verified Slice event to the right fulfilment action (see slice.server.ts's ASSUMPTION note). */
export async function handleSliceEvent(event: SliceEvent) {
  const data = event.data;
  const orderId = typeof data["order_id"] === "string" ? (data["order_id"] as string) : undefined;
  const paymentId = typeof data["payment_id"] === "string" ? (data["payment_id"] as string) : null;

  switch (event.event) {
    case "payment.completed":
    case "payment.captured": {
      if (!orderId) return { handled: false };
      await fulfilOrder(orderId, paymentId, "slice");
      return { handled: true };
    }
    case "payment.failed": {
      if (orderId) await markPaymentFailed(orderId);
      return { handled: Boolean(orderId) };
    }
    case "refund.processed": {
      if (paymentId) await markRefunded(paymentId, "slice");
      return { handled: Boolean(paymentId) };
    }
    default:
      return { handled: false };
  }
}

/** Issue a refund for an order through whichever provider it was paid with. */
export async function refundOrder(orderId: string, amount?: number) {
  const { data: order } = await supabaseAdmin
    .from("orders")
    .select("*")
    .eq("id", orderId)
    .maybeSingle();
  if (!order) throw new Error("Order not found");

  const provider = (order.payment_method as PaymentProvider | null) ?? "stripe";
  const amountCents = Math.round((amount ?? Number(order.total)) * 100);

  if (provider === "razorpay") {
    if (!order.razorpay_payment_id) throw new Error("This order has no Razorpay payment to refund");
    const paid = order as { charge_currency?: string | null; charge_total?: number | null; fx_rate?: number | null };
    let refundPaise = amountCents;
    if (paid.charge_currency === "INR") {
      const partial = amount != null && amount < Number(order.total);
      refundPaise = partial
        ? toMinor(amount, "INR", Number(paid.fx_rate))
        : Math.round(Number(paid.charge_total) * 100);
    }
    await refundRazorpayPayment(order.razorpay_payment_id, refundPaise);
  } else if (provider === "slice") {
    if (!order.slice_payment_id) throw new Error("This order has no Slice payment to refund");
    await refundSlicePayment(order.slice_payment_id, amountCents);
  } else {
    if (!order.payment_intent_id) throw new Error("This order has no Stripe payment to refund");
    const paid = order as { charge_currency?: string | null; fx_rate?: number | null };
    let refundMinor: number | undefined = amountCents;
    if (paid.charge_currency && paid.charge_currency !== "EUR") {
      // Leaving the amount out refunds the whole payment, with no rounding difference.
      const partial = amount != null && amount < Number(order.total);
      refundMinor = partial ? toMinor(amount, paid.charge_currency, Number(paid.fx_rate)) : undefined;
    }
    await stripeRequest("/refunds", {
      payment_intent: order.payment_intent_id,
      amount: refundMinor,
    });
  }

  await supabaseAdmin.from("orders").update({ payment_status: "refunded" }).eq("id", orderId);
  await logEvent(LOG_EVENTS.refund, {
    message: "Refund issued from the admin panel",
    orderId,
    context: { provider, amount: amount ?? Number(order.total) },
  });
  return { ok: true };
}
