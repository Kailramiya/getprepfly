import crypto from "crypto";
import { db } from "@/lib/db";
import { isCentrePlanKey, MODULE_PRICING, CENTRE_PLANS, fulfillPayment } from "@/lib/access";

export interface RazorpayPaymentEntity {
  id: string;
  entity: "payment";
  amount: number;
  currency: string;
  status: "created" | "authorized" | "captured" | "refunded" | "failed";
  order_id: string;
  captured: boolean;
  notes?: Record<string, string>;
  method?: string;
  error_code?: string | null;
  error_description?: string | null;
}

export interface RazorpayOrderEntity {
  id: string;
  entity: "order";
  amount: number;
  amount_paid: number;
  amount_due: number;
  currency: string;
  receipt?: string;
  status: "created" | "attempted" | "paid";
  attempts: number;
  notes?: Record<string, string>;
}

export interface ValidationSuccess {
  valid: true;
  orderOwner: { userId: string; centreId: string | null };
  paymentEntity: RazorpayPaymentEntity;
  orderEntity: RazorpayOrderEntity;
}

export interface ValidationFailure {
  valid: false;
  error: string;
  statusCode: number;
  logMessage: string;
}

export type ValidationResult = ValidationSuccess | ValidationFailure;

/**
 * Constant-time safe string equality comparison to prevent timing attacks.
 */
export function safeTimingCompare(a: string, b: unknown): boolean {
  if (typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verify Razorpay payment signature from client checkout:
 * HMAC_SHA256(order_id + "|" + payment_id, key_secret) === signature
 */
export function verifyPaymentSignature(
  orderId: string,
  paymentId: string,
  signature: string,
  keySecret: string
): boolean {
  if (!orderId || !paymentId || !signature || !keySecret) return false;
  const expectedSignature = crypto
    .createHmac("sha256", keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest("hex");
  return safeTimingCompare(expectedSignature, signature);
}

/**
 * Verify Razorpay webhook signature from request body:
 * HMAC_SHA256(request_body, webhook_secret) === x-razorpay-signature
 */
export function verifyWebhookSignature(
  rawBody: string,
  signature: string,
  webhookSecret: string
): boolean {
  if (!rawBody || !signature || !webhookSecret) return false;
  const expectedSignature = crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBody)
    .digest("hex");
  return safeTimingCompare(expectedSignature, signature);
}

/**
 * Retrieve a payment directly from Razorpay API.
 */
export async function fetchRazorpayPayment(
  paymentId: string,
  keyId: string,
  keySecret: string
): Promise<{ ok: true; data: RazorpayPaymentEntity } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
      headers: {
        Authorization: "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64"),
      },
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      return {
        ok: false,
        status: res.status,
        error: errBody.error?.description || `Failed to fetch payment (${res.status})`,
      };
    }

    const data = await res.json();
    return { ok: true, data };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      error: `Network error connecting to payment gateway: ${err?.message || "Unknown error"}`,
    };
  }
}

/**
 * Retrieve an order directly from Razorpay API.
 */
export async function fetchRazorpayOrder(
  orderId: string,
  keyId: string,
  keySecret: string
): Promise<{ ok: true; data: RazorpayOrderEntity } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetch(`https://api.razorpay.com/v1/orders/${orderId}`, {
      headers: {
        Authorization: "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64"),
      },
    });

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      return {
        ok: false,
        status: res.status,
        error: errBody.error?.description || `Failed to fetch order (${res.status})`,
      };
    }

    const data = await res.json();
    return { ok: true, data };
  } catch (err: any) {
    return {
      ok: false,
      status: 502,
      error: `Network error connecting to payment gateway: ${err?.message || "Unknown error"}`,
    };
  }
}

/**
 * Verify complete payment and order details against server record and authenticated caller.
 * Used by browser verify endpoint.
 */
export async function verifyAndValidatePaymentDetails(params: {
  payment: {
    id: string;
    amount: number;
    currency: string;
    status: string;
    razorpayOrderId: string | null;
    userId: string | null;
    planType: string | null;
    user?: { centreId?: string | null } | null;
    centreSubscription?: { centreId?: string | null } | null;
  };
  submittedPaymentId: string;
  submittedOrderId: string;
  authenticatedUser: {
    id: string;
    role: string;
    centreId?: string | null;
  };
  keyId: string;
  keySecret: string;
  dbClient?: any;
}): Promise<ValidationResult> {
  const { payment, submittedPaymentId, submittedOrderId, authenticatedUser, keyId, keySecret } = params;
  const client = params.dbClient || db;

  // 1. Order ID consistency
  if (!payment.razorpayOrderId || payment.razorpayOrderId !== submittedOrderId) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order ID mismatch",
      logMessage: `Order ID mismatch: expected ${payment.razorpayOrderId}, received ${submittedOrderId}`,
    };
  }

  // 2. Check if this razorpay payment ID is already assigned to another payment record
  const existingPayment = await client.payment.findFirst({
    where: {
      razorpayPaymentId: submittedPaymentId,
      id: { not: payment.id },
    },
    select: { id: true },
  });
  if (existingPayment) {
    return {
      valid: false,
      statusCode: 409,
      error: "Payment identifier already consumed",
      logMessage: `Razorpay payment ID ${submittedPaymentId} is already associated with payment ${existingPayment.id}`,
    };
  }

  // 3. Retrieve payment from Razorpay API
  const paymentFetch = await fetchRazorpayPayment(submittedPaymentId, keyId, keySecret);
  if (!paymentFetch.ok) {
    return {
      valid: false,
      statusCode: paymentFetch.status,
      error: "Failed to verify payment with gateway",
      logMessage: `Gateway payment fetch failed: ${paymentFetch.error}`,
    };
  }
  const rzpPayment = paymentFetch.data;

  // 4. Validate payment entity properties
  if (rzpPayment.id !== submittedPaymentId) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment verification failed",
      logMessage: `Razorpay payment ID mismatch: expected ${submittedPaymentId}, got ${rzpPayment.id}`,
    };
  }

  if (rzpPayment.order_id !== payment.razorpayOrderId) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment does not belong to this order",
      logMessage: `Payment order ID mismatch: expected ${payment.razorpayOrderId}, got ${rzpPayment.order_id}`,
    };
  }

  if (rzpPayment.status !== "captured" || rzpPayment.captured !== true) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment is not captured",
      logMessage: `Payment capture status invalid: status=${rzpPayment.status}, captured=${rzpPayment.captured}`,
    };
  }

  if (rzpPayment.amount !== payment.amount) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment amount mismatch",
      logMessage: `Payment amount mismatch: expected ${payment.amount} paise, received ${rzpPayment.amount} paise`,
    };
  }

  if (rzpPayment.currency.toUpperCase() !== payment.currency.toUpperCase()) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment currency mismatch",
      logMessage: `Payment currency mismatch: expected ${payment.currency}, received ${rzpPayment.currency}`,
    };
  }

  // 5. Retrieve order from Razorpay API
  const orderFetch = await fetchRazorpayOrder(payment.razorpayOrderId, keyId, keySecret);
  if (!orderFetch.ok) {
    return {
      valid: false,
      statusCode: orderFetch.status,
      error: "Failed to verify order with gateway",
      logMessage: `Gateway order fetch failed: ${orderFetch.error}`,
    };
  }
  const rzpOrder = orderFetch.data;

  // 6. Validate order entity properties
  if (rzpOrder.id !== payment.razorpayOrderId) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order verification failed",
      logMessage: `Razorpay order ID mismatch: expected ${payment.razorpayOrderId}, got ${rzpOrder.id}`,
    };
  }

  if (rzpOrder.amount !== payment.amount) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order amount mismatch",
      logMessage: `Order amount mismatch: expected ${payment.amount} paise, order has ${rzpOrder.amount} paise`,
    };
  }

  if (rzpOrder.currency.toUpperCase() !== payment.currency.toUpperCase()) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order currency mismatch",
      logMessage: `Order currency mismatch: expected ${payment.currency}, order has ${rzpOrder.currency}`,
    };
  }

  // 7. Validate plan type validity
  const planType = payment.planType;
  if (!planType || (!MODULE_PRICING[planType] && !CENTRE_PLANS[planType])) {
    return {
      valid: false,
      statusCode: 400,
      error: "Invalid plan type on payment record",
      logMessage: `Invalid planType: ${planType}`,
    };
  }

  const isCentre = isCentrePlanKey(planType);

  // 8. Validate Ownership & Attribution
  if (isCentre) {
    // Centre plan ownership validation:
    // 1. Caller must be CENTRE_ADMIN or SUPER_ADMIN
    if (authenticatedUser.role !== "CENTRE_ADMIN" && authenticatedUser.role !== "SUPER_ADMIN") {
      return {
        valid: false,
        statusCode: 403,
        error: "Only centre administrators can verify centre subscriptions",
        logMessage: `User ${authenticatedUser.id} with role ${authenticatedUser.role} denied centre verification`,
      };
    }

    // 2. Centre ID from order notes must be present
    const orderCentreId = rzpOrder.notes?.centreId || rzpPayment.notes?.centreId;
    if (!orderCentreId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Centre order metadata is missing",
        logMessage: `Centre order ${rzpOrder.id} is missing centreId in notes`,
      };
    }

    // 3. Payment entity notes vs order notes consistency (if both present)
    if (rzpPayment.notes?.centreId && rzpOrder.notes?.centreId && rzpPayment.notes.centreId !== rzpOrder.notes.centreId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Centre attribution mismatch between payment and order metadata",
        logMessage: `Payment notes centreId (${rzpPayment.notes.centreId}) !== order notes centreId (${rzpOrder.notes.centreId})`,
      };
    }

    // 4. Local Payment record consistency: if local payment has an associated centre, it MUST match orderCentreId
    const localCentreId = payment.centreSubscription?.centreId || payment.user?.centreId;
    if (localCentreId && localCentreId !== orderCentreId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Payment attribution mismatch: local centre does not match order centre",
        logMessage: `Local record centre (${localCentreId}) does not match order centre (${orderCentreId})`,
      };
    }

    // 5. If caller is CENTRE_ADMIN, caller's centreId must match order centreId
    if (authenticatedUser.role === "CENTRE_ADMIN" && authenticatedUser.centreId !== orderCentreId) {
      return {
        valid: false,
        statusCode: 403,
        error: "You are not authorized for this centre's order",
        logMessage: `User ${authenticatedUser.id} centre ${authenticatedUser.centreId} does not match order centre ${orderCentreId}`,
      };
    }

    // 6. Recipient user attribution: never use fallback "system"
    const effectiveUserId = payment.userId || rzpOrder.notes?.userId || rzpPayment.notes?.userId || (authenticatedUser.role === "CENTRE_ADMIN" ? authenticatedUser.id : null);
    if (!effectiveUserId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Missing centre owner attribution",
        logMessage: `Centre order ${rzpOrder.id} has no valid user attribution`,
      };
    }

    return {
      valid: true,
      orderOwner: {
        userId: effectiveUserId,
        centreId: orderCentreId,
      },
      paymentEntity: rzpPayment,
      orderEntity: rzpOrder,
    };
  } else {
    // Individual student plan ownership validation:
    // 1. Payment must have a designated userId on server record
    if (!payment.userId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Payment record has no associated user",
        logMessage: `Payment ${payment.id} has null userId`,
      };
    }

    // 2. Caller must match payment.userId (or SUPER_ADMIN)
    if (authenticatedUser.id !== payment.userId && authenticatedUser.role !== "SUPER_ADMIN") {
      return {
        valid: false,
        statusCode: 403,
        error: "You are not authorized to verify this payment",
        logMessage: `User ${authenticatedUser.id} attempted to claim payment owned by ${payment.userId}`,
      };
    }

    // 3. Order notes userId must match server payment.userId
    const orderUserId = rzpOrder.notes?.userId || rzpPayment.notes?.userId;
    if (!orderUserId || orderUserId !== payment.userId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Order attribution mismatch",
        logMessage: `Order notes userId (${orderUserId}) does not match server payment userId (${payment.userId})`,
      };
    }

    // 4. Notes consistency between payment entity and order entity
    if (rzpPayment.notes?.userId && rzpOrder.notes?.userId && rzpPayment.notes.userId !== rzpOrder.notes.userId) {
      return {
        valid: false,
        statusCode: 400,
        error: "User attribution mismatch between payment and order metadata",
        logMessage: `Payment notes userId (${rzpPayment.notes.userId}) !== order notes userId (${rzpOrder.notes.userId})`,
      };
    }

    return {
      valid: true,
      orderOwner: {
        userId: payment.userId,
        centreId: null,
      },
      paymentEntity: rzpPayment,
      orderEntity: rzpOrder,
    };
  }
}

/**
 * Validate payment entity, order entity, and ownership from webhook payload and gateway.
 */
export async function validateWebhookPayment(params: {
  payment: {
    id: string;
    amount: number;
    currency: string;
    status: string;
    razorpayOrderId: string | null;
    userId: string | null;
    planType: string | null;
    user?: { centreId?: string | null } | null;
    centreSubscription?: { centreId?: string | null } | null;
  };
  paymentEntity: RazorpayPaymentEntity;
  orderEntity: RazorpayOrderEntity;
  dbClient?: any;
}): Promise<ValidationResult> {
  const { payment, paymentEntity, orderEntity } = params;
  const client = params.dbClient || db;

  // 1. Order ID consistency
  if (!payment.razorpayOrderId || payment.razorpayOrderId !== paymentEntity.order_id) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order ID mismatch",
      logMessage: `Webhook order ID mismatch: expected ${payment.razorpayOrderId}, received ${paymentEntity.order_id}`,
    };
  }

  if (orderEntity.id !== payment.razorpayOrderId) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order ID mismatch on fetched order",
      logMessage: `Webhook fetched order ID mismatch: expected ${payment.razorpayOrderId}, got ${orderEntity.id}`,
    };
  }

  // 2. Check if payment ID is already consumed by another payment record
  const existingPayment = await client.payment.findFirst({
    where: {
      razorpayPaymentId: paymentEntity.id,
      id: { not: payment.id },
    },
    select: { id: true },
  });
  if (existingPayment) {
    return {
      valid: false,
      statusCode: 409,
      error: "Payment identifier already consumed",
      logMessage: `Webhook: Razorpay payment ID ${paymentEntity.id} already associated with ${existingPayment.id}`,
    };
  }

  // 3. Payment entity status and captured flag
  if (paymentEntity.status !== "captured" || paymentEntity.captured !== true) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment is not captured",
      logMessage: `Webhook: Payment capture status invalid: status=${paymentEntity.status}, captured=${paymentEntity.captured}`,
    };
  }

  // 4. Amount and currency validation against Payment record AND fetched Order
  if (paymentEntity.amount !== payment.amount) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment amount mismatch",
      logMessage: `Webhook: Payment amount mismatch: expected ${payment.amount}, received ${paymentEntity.amount}`,
    };
  }

  if (orderEntity.amount !== payment.amount) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order amount mismatch",
      logMessage: `Webhook: Fetched order amount mismatch: expected ${payment.amount}, order has ${orderEntity.amount}`,
    };
  }

  if (paymentEntity.amount !== orderEntity.amount) {
    return {
      valid: false,
      statusCode: 400,
      error: "Amount mismatch between payment and order entities",
      logMessage: `Webhook: payment amount ${paymentEntity.amount} !== order amount ${orderEntity.amount}`,
    };
  }

  if (paymentEntity.currency.toUpperCase() !== payment.currency.toUpperCase()) {
    return {
      valid: false,
      statusCode: 400,
      error: "Payment currency mismatch",
      logMessage: `Webhook: Payment currency mismatch: expected ${payment.currency}, received ${paymentEntity.currency}`,
    };
  }

  if (orderEntity.currency.toUpperCase() !== payment.currency.toUpperCase()) {
    return {
      valid: false,
      statusCode: 400,
      error: "Order currency mismatch",
      logMessage: `Webhook: Order currency mismatch: expected ${payment.currency}, order has ${orderEntity.currency}`,
    };
  }

  // 5. Plan type
  const planType = payment.planType;
  if (!planType || (!MODULE_PRICING[planType] && !CENTRE_PLANS[planType])) {
    return {
      valid: false,
      statusCode: 400,
      error: "Invalid plan type on payment record",
      logMessage: `Webhook: Invalid planType: ${planType}`,
    };
  }

  const isCentre = isCentrePlanKey(planType);

  // 6. Ownership & attribution validation
  if (isCentre) {
    const centreId = orderEntity.notes?.centreId || paymentEntity.notes?.centreId;
    if (!centreId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Missing centre attribution in notes",
        logMessage: `Webhook: Missing centreId in notes for order ${paymentEntity.order_id}`,
      };
    }

    // Check notes consistency between payment entity and order entity
    if (paymentEntity.notes?.centreId && orderEntity.notes?.centreId && paymentEntity.notes.centreId !== orderEntity.notes.centreId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Centre attribution mismatch between payment and order metadata",
        logMessage: `Webhook: payment centreId (${paymentEntity.notes.centreId}) !== order centreId (${orderEntity.notes.centreId})`,
      };
    }

    // Consistency with local Payment data (if local payment has an associated centre)
    const localCentreId = payment.centreSubscription?.centreId || payment.user?.centreId;
    if (localCentreId && localCentreId !== centreId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Payment attribution mismatch: local centre does not match order centre",
        logMessage: `Webhook: Local centre (${localCentreId}) does not match order centre (${centreId})`,
      };
    }

    // Recipient user attribution: never use fallback "system"
    const effectiveUserId = payment.userId || orderEntity.notes?.userId || paymentEntity.notes?.userId;
    if (!effectiveUserId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Missing centre owner attribution",
        logMessage: `Webhook: Missing user attribution for centre order ${paymentEntity.order_id}`,
      };
    }

    return {
      valid: true,
      orderOwner: {
        userId: effectiveUserId,
        centreId,
      },
      paymentEntity,
      orderEntity,
    };
  } else {
    const orderNotesUserId = orderEntity.notes?.userId;
    const paymentNotesUserId = paymentEntity.notes?.userId;

    // Check notes consistency between payment entity and order entity
    if (paymentNotesUserId && orderNotesUserId && paymentNotesUserId !== orderNotesUserId) {
      return {
        valid: false,
        statusCode: 400,
        error: "User attribution mismatch between payment and order metadata",
        logMessage: `Webhook: payment userId (${paymentNotesUserId}) !== order userId (${orderNotesUserId})`,
      };
    }

    const notesUserId = orderNotesUserId || paymentNotesUserId;
    const effectiveUserId = payment.userId || notesUserId;
    if (!effectiveUserId) {
      return {
        valid: false,
        statusCode: 400,
        error: "Missing user attribution",
        logMessage: `Webhook: Missing userId in both server record and notes for order ${paymentEntity.order_id}`,
      };
    }

    if (payment.userId && notesUserId && payment.userId !== notesUserId) {
      return {
        valid: false,
        statusCode: 400,
        error: "User attribution mismatch",
        logMessage: `Webhook: Server payment userId (${payment.userId}) does not match notes userId (${notesUserId})`,
      };
    }

    return {
      valid: true,
      orderOwner: {
        userId: effectiveUserId,
        centreId: null,
      },
      paymentEntity,
      orderEntity,
    };
  }
}

/**
 * Record a payment failure event from Razorpay (webhook payment.failed).
 * Reusable across the webhook route handler and integration tests.
 *
 * Safeguards:
 * 1. Checks that order_id is present.
 * 2. Fetches payment record from DB.
 * 3. CRITICAL: Never downgrades an already SUCCESS payment.
 * 4. If payment is already associated with a different payment ID (e.g. another attempt was captured), ignores the failure.
 * 5. Uses atomic conditional update (`updateMany` where `status: "PENDING"`) to prevent race conditions.
 *
 * Supports passing an optional dbClient (e.g. specific transaction or connection).
 */
export async function recordPaymentFailure(
  paymentEntity: { id?: string; order_id?: string },
  dbClient: any = db
): Promise<{ status: string; updated: boolean }> {
  if (!paymentEntity?.order_id) {
    return { status: "ignored: no order id", updated: false };
  }

  const payment = await dbClient.payment.findUnique({
    where: { razorpayOrderId: paymentEntity.order_id },
  });

  if (!payment) {
    return { status: "ignored: order not found", updated: false };
  }

  // CRITICAL: An older failure event must NEVER overwrite an already captured/successful payment.
  if (payment.status === "SUCCESS") {
    return { status: "ignored: payment already successful", updated: false };
  }

  // If local payment was already associated with a different successful payment ID, ignore failure
  if (payment.razorpayPaymentId && payment.razorpayPaymentId !== paymentEntity.id) {
    return { status: "ignored: different attempt", updated: false };
  }

  // Only update if currently PENDING (atomic conditional update)
  const result = await dbClient.payment.updateMany({
    where: { id: payment.id, status: "PENDING" },
    data: { status: "FAILED" },
  });

  if (result.count === 0) {
    return { status: "ignored: payment already successful or not pending", updated: false };
  }

  return { status: "recorded failure", updated: true };
}

export interface ExecutePaymentVerificationParams {
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
  authenticatedUser: {
    id: string;
    role: string;
    centreId: string | null;
  };
  keyId: string;
  keySecret: string;
  dbClient?: any;
}

export interface ExecutionVerificationResult {
  success: boolean;
  statusCode: number;
  error?: string;
  message?: string;
  data?: any;
}

/**
 * Execute full verification and fulfillment of a payment.
 * Shared production service called by both /api/payments/verify route and integration tests.
 */
export async function executePaymentVerification({
  razorpayOrderId,
  razorpayPaymentId,
  razorpaySignature,
  authenticatedUser,
  keyId,
  keySecret,
  dbClient = db,
}: ExecutePaymentVerificationParams): Promise<ExecutionVerificationResult> {
  const payment = await dbClient.payment.findUnique({
    where: { razorpayOrderId },
    include: {
      user: { select: { centreId: true } },
      centreSubscription: { select: { centreId: true } },
    },
  });

  if (!payment) {
    return { success: false, error: "Payment record not found", statusCode: 404 };
  }

  // Idempotency: an already SUCCESS payment is never downgraded or re-verified.
  if (payment.status === "SUCCESS") {
    const isCentre = isCentrePlanKey(payment.planType);
    if (isCentre) {
      const intendedCentreId = payment.centreSubscription?.centreId || payment.user?.centreId;
      if (authenticatedUser.role === "CENTRE_ADMIN") {
        if (!intendedCentreId || authenticatedUser.centreId !== intendedCentreId) {
          return { success: false, error: "You are not authorized for this centre's payment", statusCode: 403 };
        }
      } else if (authenticatedUser.role !== "SUPER_ADMIN") {
        return { success: false, error: "Only centre administrators can access centre payments", statusCode: 403 };
      }
    } else {
      if (authenticatedUser.role !== "SUPER_ADMIN" && payment.userId !== authenticatedUser.id) {
        return { success: false, error: "You are not authorized to access this payment", statusCode: 403 };
      }
    }

    return {
      success: true,
      statusCode: 200,
      message: "Payment already verified",
      data: { planType: payment.planType },
    };
  }

  // Verify HMAC signature using constant-time comparison
  const isSignatureValid = verifyPaymentSignature(
    razorpayOrderId,
    razorpayPaymentId,
    razorpaySignature,
    keySecret
  );

  if (!isSignatureValid) {
    return { success: false, error: "Invalid signature — payment verification failed", statusCode: 400 };
  }

  // Gateway API verification: status, captured, amount, currency, notes, ownership
  const validation = await verifyAndValidatePaymentDetails({
    payment,
    submittedPaymentId: razorpayPaymentId,
    submittedOrderId: razorpayOrderId,
    authenticatedUser,
    keyId,
    keySecret,
  });

  if (!validation.valid) {
    console.error("[Razorpay Verify Error]", validation.logMessage);
    return { success: false, error: validation.error, statusCode: validation.statusCode };
  }

  const planType = payment.planType;
  try {
    const { claimed } = await fulfillPayment(
      payment.id,
      validation.orderOwner,
      { razorpayPaymentId, razorpaySignature }
    );
    if (!claimed) {
      return {
        success: true,
        statusCode: 200,
        message: "Payment already verified",
        data: { planType },
      };
    }
  } catch (err) {
    console.error("[Payment Fulfillment Error]", err);
    return {
      success: false,
      statusCode: 500,
      error: "Could not activate your plan. Contact support.",
    };
  }

  if (planType && isCentrePlanKey(planType)) {
    const centrePlan = CENTRE_PLANS[planType];
    return {
      success: true,
      statusCode: 200,
      message: `${centrePlan?.label || planType} activated for your centre`,
      data: { planType, label: centrePlan?.label, daysGranted: centrePlan?.days, isCentrePlan: true },
    };
  }

  const plan = planType ? MODULE_PRICING[planType] : null;
  return {
    success: true,
    statusCode: 200,
    message: `Access granted for ${plan?.label || planType}`,
    data: { planType, label: plan?.label, daysGranted: plan?.days, isCentrePlan: false },
  };
}
