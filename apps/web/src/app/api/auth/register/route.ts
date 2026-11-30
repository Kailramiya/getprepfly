import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { grantCentreSeat, getCentreActiveSeats, withCentreSeatLock, __runRegistrationPreLockHook } from "@/lib/centre-access";
import { enforceRateLimit, clientIp } from "@/lib/rate-limit";
import { parseBody, passwordSchema, emailSchema } from "@/lib/validation";
import { sendVerificationEmail } from "@/lib/email-verification";

const RegisterSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  email: emailSchema,
  password: passwordSchema,
  // Phone is mandatory. Normalize to digits (with optional leading +) so the
  // unique constraint can't be bypassed by inconsistent formatting.
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/[^\d+]/g, ""))
    .refine((v) => /^\+?\d{10,15}$/.test(v), "Enter a valid phone number (10–15 digits)"),
  role: z.string().optional(),
  centreName: z.string().trim().max(120).optional(),
  centreReferralCode: z.string().trim().max(60).optional(),
  // Single-use centre invite link token (joins the student to that centre).
  inviteToken: z.string().trim().optional(),
});

export async function POST(req: NextRequest) {
  // Per-IP throttle — prevents automated mass account creation.
  const limited = await enforceRateLimit("auth", clientIp(req));
  if (limited) return limited;

  try {
    const parsed = await parseBody(req, RegisterSchema);
    if (!parsed.ok) return parsed.response;
    const { name, email, password, phone, role, centreName, centreReferralCode, inviteToken } = parsed.data;

    const emailLower = email; // normalized (trimmed + lowercased) by the schema
    // An invite-link registration is always a student joining a centre.
    const isCentre = role === "centre" && !inviteToken;

    // Centre-specific validation
    if (isCentre) {
      if (!centreName?.trim()) {
        return NextResponse.json(
          { success: false, error: "Centre name is required" },
          { status: 400 }
        );
      }
      if (!centreReferralCode?.trim()) {
        return NextResponse.json(
          { success: false, error: "Referral code is required" },
          { status: 400 }
        );
      }
      if (centreReferralCode.length < 3) {
        return NextResponse.json(
          { success: false, error: "Referral code must be at least 3 characters" },
          { status: 400 }
        );
      }
    }

    // Check if user already exists
    const existingUser = await db.user.findUnique({
      where: { email: emailLower },
    });

    if (existingUser) {
      return NextResponse.json(
        { success: false, error: "An account with this email already exists" },
        { status: 409 }
      );
    }

    // Check phone uniqueness if provided
    if (phone) {
      const existingPhone = await db.user.findUnique({
        where: { phone },
      });
      if (existingPhone) {
        return NextResponse.json(
          { success: false, error: "This phone number is already registered" },
          { status: 409 }
        );
      }
    }

    // For centre registration: check duplicate centre name + referral code
    let referralSlug: string | undefined;
    if (isCentre) {
      const centreNameTrimmed = centreName!.trim();
      const existingCentreName = await db.centre.findFirst({
        where: {
          name: { equals: centreNameTrimmed, mode: "insensitive" },
        },
      });
      if (existingCentreName) {
        return NextResponse.json(
          { success: false, error: "A centre with this name already exists. Please use a different name." },
          { status: 409 }
        );
      }

      referralSlug = centreReferralCode!
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");

      const existingSlug = await db.centre.findUnique({
        where: { slug: referralSlug },
      });
      if (existingSlug) {
        return NextResponse.json(
          { success: false, error: "This referral code is already taken. Please choose a different one." },
          { status: 409 }
        );
      }
    }

    // Determine the centre this student joins, if any.
    let centreId: string | undefined;
    let inviteLinkId: string | undefined;
    let invitationId: string | undefined;

    // 1. Single-use invite link (takes precedence over email invitations).
    if (inviteToken && !isCentre) {
      const link = await db.centreInviteLink.findUnique({ where: { token: inviteToken } });
      if (!link || link.usedAt || link.expiresAt < new Date()) {
        return NextResponse.json(
          { success: false, error: "This invite link is invalid or has expired. Please ask your centre for a new one." },
          { status: 400 }
        );
      }
      centreId = link.centreId;
      inviteLinkId = link.id;
    }

    // 2. Otherwise, honor a pending email invitation for this address.
    if (!centreId && !isCentre) {
      const invitation = await db.centreInvitation.findFirst({
        where: { email: emailLower, status: "PENDING" },
        orderBy: { createdAt: "desc" },
      });
      if (invitation && invitation.expiresAt > new Date()) {
        centreId = invitation.centreId;
        invitationId = invitation.id;
      }
    }

    // Deterministic test hook between initial lookup and transaction lock
    if (process.env.NODE_ENV !== "production") {
      await __runRegistrationPreLockHook({ invitationId, centreId, email: emailLower });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 12);

    // Admin-invited students (link or email) are vouched for — auto-verify them.
    // Everyone else (self-registered students and centre admins) verifies by email.
    const isInvited = !!centreId && !isCentre;

    // Create user in transaction.
    // If joining a centre, all capacity checks, seat grants, link consumption, and
    // invitation updates occur atomically under the centre's seat advisory lock.
    const user = isInvited
      ? await withCentreSeatLock(centreId!, async (tx) => {
          // 1. If using an invite link, verify it is still valid and unconsumed
          if (inviteLinkId) {
            const currentLink = await tx.centreInviteLink.findUnique({
              where: { id: inviteLinkId },
            });
            if (!currentLink || currentLink.usedAt || currentLink.expiresAt < new Date()) {
              throw new Error("INVITE_LINK_TAKEN");
            }
          }

          // 2. If using an email invitation, verify it is still valid, unexpired, and pending
          if (invitationId) {
            const currentInvite = await tx.centreInvitation.findUnique({
              where: { id: invitationId },
            });
            if (
              !currentInvite ||
              currentInvite.email !== emailLower ||
              currentInvite.centreId !== centreId! ||
              currentInvite.status !== "PENDING" ||
              currentInvite.expiresAt <= new Date()
            ) {
              throw new Error("INVITATION_INVALID_OR_CLAIMED");
            }
          }

          // 3. Fetch the latest ACTIVE CentreSubscription for this centre
          const sub = await tx.centreSubscription.findFirst({
            where: { centreId: centreId!, status: "ACTIVE" },
            orderBy: { createdAt: "desc" },
          });

          // 4. Count active, unexpired seats using the transaction client
          const activeSeats = await getCentreActiveSeats(centreId!, tx);

          // 5. Enforce maxStudents when it is not -1
          if (sub && sub.maxStudents !== -1 && activeSeats >= sub.maxStudents) {
            throw new Error("CENTRE_SEAT_LIMIT_REACHED");
          }

          // 6. Create student account
          const created = await tx.user.create({
            data: {
              name: name.trim(),
              email: emailLower,
              phone: phone || null,
              passwordHash,
              role: "STUDENT",
              centreId: centreId!,
              emailVerified: new Date(),
              studentPlan: {
                create: { planType: "FREE" },
              },
            },
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          });

          // 7. For invite-link registration, atomically consume the single-use invite link
          if (inviteLinkId) {
            const claim = await tx.centreInviteLink.updateMany({
              where: { id: inviteLinkId, usedAt: null, expiresAt: { gt: new Date() } },
              data: { usedById: created.id, usedAt: new Date() },
            });
            if (claim.count !== 1) {
              throw new Error("INVITE_LINK_TAKEN");
            }
          }

          // 8. Grant the centre seat using grantCentreSeat(centreId, userId, tx)
          await grantCentreSeat(centreId!, created.id, tx);

          // 9. Mark the relevant email invitation ACCEPTED inside the transaction
          if (invitationId) {
            const claimInvite = await tx.centreInvitation.updateMany({
              where: {
                id: invitationId,
                email: emailLower,
                centreId: centreId!,
                status: "PENDING",
                expiresAt: { gt: new Date() },
              },
              data: { status: "ACCEPTED" },
            });
            if (claimInvite.count !== 1) {
              throw new Error("INVITATION_INVALID_OR_CLAIMED");
            }
          } else if (inviteLinkId) {
            // Also mark any matching pending email invitation accepted as a courtesy
            await tx.centreInvitation.updateMany({
              where: { email: emailLower, centreId: centreId!, status: "PENDING" },
              data: { status: "ACCEPTED" },
            });
          }

          return created;
        })
      : await db.$transaction(async (tx) => {
          let newCentreId = centreId;

          if (isCentre) {
            const newCentre = await tx.centre.create({
              data: {
                name: centreName!.trim(),
                slug: referralSlug!,
                email: emailLower,
                phone: phone || null,
              },
            });
            newCentreId = newCentre.id;
          }

          const created = await tx.user.create({
            data: {
              name: name.trim(),
              email: emailLower,
              phone: phone || null,
              passwordHash,
              role: isCentre ? "CENTRE_ADMIN" : "STUDENT",
              centreId: newCentreId || null,
              emailVerified: new Date(),
              studentPlan: {
                create: { planType: "FREE" },
              },
            },
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
            },
          });

          return created;
        });

    if (!isInvited) {
      // Send the verification email (best-effort — never fail registration on it).
      sendVerificationEmail(emailLower, user.name).catch((e) =>
        console.error("[register] verification email failed:", e)
      );
    }

    return NextResponse.json(
      {
        success: true,
        data: user,
        requiresVerification: !isInvited,
        message: isInvited
          ? "Account created successfully"
          : "Account created. Please check your email to verify your account before logging in.",
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof Error && error.message === "INVITE_LINK_TAKEN") {
      return NextResponse.json(
        { success: false, error: "This invite link has just been used. Please ask your centre for a new one." },
        { status: 409 }
      );
    }
    if (error instanceof Error && error.message === "INVITATION_INVALID_OR_CLAIMED") {
      return NextResponse.json(
        { success: false, error: "This invitation is invalid, expired, or has already been claimed." },
        { status: 409 }
      );
    }
    if (error instanceof Error && error.message === "CENTRE_SEAT_LIMIT_REACHED") {
      return NextResponse.json(
        { success: false, error: "This centre has reached its student limit. Please contact your centre." },
        { status: 403 }
      );
    }
    console.error("Registration error:", error);
    return NextResponse.json(
      { success: false, error: "Something went wrong. Please try again." },
      { status: 500 }
    );
  }
}
