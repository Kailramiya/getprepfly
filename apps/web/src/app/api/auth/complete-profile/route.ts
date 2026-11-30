import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import {
  grantCentreSeat,
  getCentreActiveSeats,
  withCentreSeatLock,
  withStudentAndCentreSeatLock,
  __runRegistrationPreLockHook,
} from "@/lib/centre-access";
import { getCurrentUser } from "@/lib/auth-utils";

const CompleteProfileSchema = z.object({
  phone: z
    .string()
    .trim()
    .transform((v) => v.replace(/[^\d+]/g, ""))
    .refine((v) => /^\+?\d{10,15}$/.test(v), "Enter a valid phone number (10–15 digits)"),
  role: z.string().optional(),
  centreName: z.string().trim().max(120).optional(),
  centreReferralCode: z.string().trim().max(60).optional(),
  inviteToken: z.string().trim().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const parsed = CompleteProfileSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ success: false, error: parsed.error.issues[0].message }, { status: 400 });
    }

    const { phone, role, centreName, centreReferralCode, inviteToken } = parsed.data;

    // Only plain student accounts may be converted or attached to a centre here.
    // Staff (SUPER_ADMIN / CENTRE_ADMIN / TEACHER) just record a phone number; their
    // role must never be overwritten by this form.
    const account = await db.user.findUnique({
      where: { id: user.id },
      select: { role: true, email: true, centreId: true },
    });
    if (!account) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
    }
    if (account.role !== "STUDENT") {
      const taken = await db.user.findUnique({ where: { phone } });
      if (taken && taken.id !== user.id) {
        return NextResponse.json({ success: false, error: "This phone number is already registered" }, { status: 409 });
      }
      await db.user.update({ where: { id: user.id }, data: { phone } });
      return NextResponse.json({ success: true, message: "Profile updated successfully" });
    }

    const emailLower = (account.email || user.email || "").toLowerCase().trim();
    const isCentre = role === "centre" && !inviteToken;

    // Check phone uniqueness
    const existingPhone = await db.user.findUnique({ where: { phone } });
    if (existingPhone && existingPhone.id !== user.id) {
      return NextResponse.json({ success: false, error: "This phone number is already registered" }, { status: 409 });
    }

    let referralSlug: string | undefined;
    if (isCentre) {
      if (account.centreId) {
        return NextResponse.json(
          { success: false, error: "You are already associated with a centre." },
          { status: 409 }
        );
      }

      if (!centreName?.trim() || !centreReferralCode?.trim()) {
        return NextResponse.json({ success: false, error: "Centre name and referral code are required" }, { status: 400 });
      }

      const existingCentreName = await db.centre.findFirst({
        where: { name: { equals: centreName.trim(), mode: "insensitive" } },
      });
      if (existingCentreName) {
        return NextResponse.json({ success: false, error: "A centre with this name already exists." }, { status: 409 });
      }

      referralSlug = centreReferralCode
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");

      const existingSlug = await db.centre.findUnique({ where: { slug: referralSlug } });
      if (existingSlug) {
        return NextResponse.json({ success: false, error: "This referral code is already taken." }, { status: 409 });
      }

      await db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'student:' + user.id}))`;
        const currentStudent = await tx.user.findUnique({
          where: { id: user.id },
          select: { centreId: true },
        });
        if (currentStudent?.centreId) {
          throw new Error("ALREADY_IN_CENTRE");
        }

        const newCentre = await tx.centre.create({
          data: {
            name: centreName!.trim(),
            slug: referralSlug!,
            email: emailLower || user.email!,
            phone: phone,
          },
        });
        await tx.user.update({
          where: { id: user.id },
          data: {
            phone,
            role: "CENTRE_ADMIN",
            centreId: newCentre.id,
          },
        });
      });

      return NextResponse.json({ success: true, message: "Profile updated successfully" });
    }

    // Student profile completion
    let centreId: string | undefined;
    let inviteLinkId: string | undefined;
    let invitationId: string | undefined;

    // 1. Process Invite Token (single-use invite link takes precedence)
    if (inviteToken) {
      const link = await db.centreInviteLink.findUnique({ where: { token: inviteToken } });
      if (!link || link.usedAt || link.expiresAt < new Date()) {
        return NextResponse.json({ success: false, error: "Invite link invalid or expired." }, { status: 400 });
      }
      centreId = link.centreId;
      inviteLinkId = link.id;
    }

    // 2. Process Email Invitation (if no inviteToken)
    if (!centreId && emailLower) {
      const invitation = await db.centreInvitation.findFirst({
        where: { email: emailLower, status: "PENDING" },
        orderBy: { createdAt: "desc" },
      });
      if (invitation && invitation.expiresAt > new Date()) {
        centreId = invitation.centreId;
        invitationId = invitation.id;
      }
    }

    const isInvited = !!centreId;

    // Prevent cross-centre reassignment if student is already attached to another centre
    if (isInvited && account.centreId && account.centreId !== centreId) {
      return NextResponse.json(
        { success: false, error: "You are already associated with another centre." },
        { status: 409 }
      );
    }

    if (isInvited) {
      // Deterministic test hook between lookup and transaction lock
      if (process.env.NODE_ENV !== "production") {
        await __runRegistrationPreLockHook({ invitationId, centreId, email: emailLower });
      }

      await withStudentAndCentreSeatLock(user.id, centreId!, async (tx) => {
        // 0. Verify current student centre association inside transaction to prevent concurrent reassignment
        const currentStudent = await tx.user.findUnique({
          where: { id: user.id },
          select: { centreId: true },
        });
        if (currentStudent?.centreId && currentStudent.centreId !== centreId!) {
          throw new Error("ALREADY_IN_DIFFERENT_CENTRE");
        }

        // 1. If using an invite link, re-verify inside transaction
        if (inviteLinkId) {
          const currentLink = await tx.centreInviteLink.findUnique({
            where: { id: inviteLinkId },
          });
          if (!currentLink || currentLink.usedAt || currentLink.expiresAt < new Date()) {
            throw new Error("INVITE_LINK_TAKEN");
          }
        }

        // 2. If using an email invitation, re-verify inside transaction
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

        // 3. Fetch latest ACTIVE CentreSubscription
        const sub = await tx.centreSubscription.findFirst({
          where: { centreId: centreId!, status: "ACTIVE" },
          orderBy: { createdAt: "desc" },
        });

        // 4. Count active, unexpired seats using the transaction client
        const activeSeats = await getCentreActiveSeats(centreId!, tx);

        // 5. Enforce maxStudents, treating -1 as unlimited
        if (sub && sub.maxStudents !== -1 && activeSeats >= sub.maxStudents) {
          throw new Error("CENTRE_SEAT_LIMIT_REACHED");
        }

        // 6. Update user's profile and centre association
        await tx.user.update({
          where: { id: user.id },
          data: {
            phone,
            role: "STUDENT",
            centreId: centreId!,
          },
        });

        // 7. Atomically consume invite link or accept email invitation
        if (inviteLinkId) {
          const claim = await tx.centreInviteLink.updateMany({
            where: { id: inviteLinkId, usedAt: null, expiresAt: { gt: new Date() } },
            data: { usedById: user.id, usedAt: new Date() },
          });
          if (claim.count !== 1) {
            throw new Error("INVITE_LINK_TAKEN");
          }
        }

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
        }

        // 8. Grant centre seat atomically
        await grantCentreSeat(centreId!, user.id, tx);
      });
    } else {
      // Normal student profile completion without a centre
      await db.user.update({
        where: { id: user.id },
        data: {
          phone,
          role: "STUDENT",
        },
      });
    }

    return NextResponse.json({ success: true, message: "Profile updated successfully" });
  } catch (error: any) {
    if (error?.message === "CENTRE_SEAT_LIMIT_REACHED") {
      return NextResponse.json({ success: false, error: "Centre reached its student limit." }, { status: 403 });
    }
    if (error?.message === "ALREADY_IN_DIFFERENT_CENTRE") {
      return NextResponse.json(
        { success: false, error: "You are already associated with another centre." },
        { status: 409 }
      );
    }
    if (error?.message === "ALREADY_IN_CENTRE") {
      return NextResponse.json(
        { success: false, error: "You are already associated with a centre." },
        { status: 409 }
      );
    }
    if (error?.message === "INVITE_LINK_TAKEN") {
      return NextResponse.json({ success: false, error: "Invite link has just been used." }, { status: 409 });
    }
    if (error?.message === "INVITATION_INVALID_OR_CLAIMED") {
      return NextResponse.json(
        { success: false, error: "This invitation is no longer valid or has already been claimed." },
        { status: 409 }
      );
    }
    console.error("Complete Profile error:", error);
    return NextResponse.json({ success: false, error: "Something went wrong." }, { status: 500 });
  }
}
