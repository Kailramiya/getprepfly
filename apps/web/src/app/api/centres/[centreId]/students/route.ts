import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { requireRole } from "@/lib/auth-utils";

// GET /api/centres/:centreId/students — list students of a centre
export async function GET(
  req: NextRequest,
  { params }: { params: { centreId: string } }
) {
  const { user, error } = await requireRole(["SUPER_ADMIN", "CENTRE_ADMIN", "TEACHER"]);
  if (error) return error;

  if (user!.role !== "SUPER_ADMIN" && user!.centreId !== params.centreId) {
    return NextResponse.json(
      { success: false, error: "Access denied" },
      { status: 403 }
    );
  }

  const url = new URL(req.url);
  const page = parseInt(url.searchParams.get("page") || "1");
  const pageSize = parseInt(url.searchParams.get("pageSize") || "20");
  const search = url.searchParams.get("search") || "";
  const batchId = url.searchParams.get("batchId");

  const where: any = {
    centreId: params.centreId,
    role: "STUDENT",
    ...(search && {
      OR: [
        { name: { contains: search, mode: "insensitive" } },
        { email: { contains: search, mode: "insensitive" } },
      ],
    }),
    ...(batchId && {
      batchMemberships: { some: { batchId } },
    }),
  };

  // Centre-wide, unfiltered by search/batchId — the admin analytics page
  // used to compute these from whatever page of students it happened to
  // fetch (capped at 100), silently under-reporting totals for any centre
  // over that size. Plain centre-scoped aggregates here are correct
  // regardless of how many students there are or what page/search is active.
  const centreWhere = { centreId: params.centreId, role: "STUDENT" as const };

  const [students, total, seats, totalStudents, activeStudents, totalAttempts, totalMockTests, vipStudents, avgScoreAgg] = await Promise.all([
    db.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        avatar: true,
        isActive: true,
        createdAt: true,
        studentPlan: { select: { planType: true, status: true } },
        moduleAccess: {
          where: {
            isActive: true,
            expiresAt: { gt: new Date() },
          },
          select: { section: true, isActive: true, expiresAt: true },
        },
        batchMemberships: {
          include: { batch: { select: { id: true, name: true } } },
        },
        _count: { select: { attempts: true, mockTests: true } },
      },
      skip: (page - 1) * pageSize,
      take: pageSize,
      orderBy: { createdAt: "desc" },
    }),
    db.user.count({ where }),
    // Fetched alongside the page query (not after it) to save a network round trip;
    // bounded by the centre's size and matched to the page below.
    db.centreStudentSeat.findMany({
      where: { centreId: params.centreId, user: where },
      select: { userId: true, status: true, startDate: true, endDate: true },
    }),
    db.user.count({ where: centreWhere }),
    db.user.count({ where: { ...centreWhere, attempts: { some: {} } } }),
    db.attempt.count({ where: { user: centreWhere } }),
    db.mockTest.count({ where: { user: centreWhere } }),
    db.user.count({
      where: {
        ...centreWhere,
        OR: [
          {
            centreSeats: {
              some: {
                centreId: params.centreId,
                status: "ACTIVE",
                endDate: { gt: new Date() },
              },
            },
          },
          {
            moduleAccess: {
              some: {
                isActive: true,
                expiresAt: { gt: new Date() },
              },
            },
          },
          {
            studentPlan: { planType: { not: "FREE" } },
          },
        ],
      },
    }),
    // A plain AVG over individual attempt rows is already attempt-weighted
    // by construction — no need to average per-type averages and recombine.
    db.attempt.aggregate({ where: { user: centreWhere, overallScore: { not: null } }, _avg: { overallScore: true } }),
  ]);

  const seatMap: Record<string, { status: string; startDate: Date; endDate: Date } | null> = {};
  seats.forEach(s => { seatMap[s.userId] = s; });

  return NextResponse.json({
    success: true,
    data: {
      items: students.map((s: any) => ({ ...s, centreSeats: seatMap[s.id] ? [seatMap[s.id]] : [] })),
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
      centreStats: {
        totalStudents,
        activeStudents,
        inactiveStudents: totalStudents - activeStudents,
        totalAttempts,
        totalMockTests,
        vipStudents,
        avgScore: avgScoreAgg._avg.overallScore != null ? Math.round(avgScoreAgg._avg.overallScore * 10) / 10 : null,
      },
    },
  });
}
