import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const { searchParams } = new URL(request.url);
    const voucherId = searchParams.get("voucherId");
    const operator = searchParams.get("operator");
    const limit = Math.min(500, Math.max(1, parseInt(searchParams.get("limit") || "100", 10) || 100));

    const where: any = {};
    if (voucherId && voucherId !== "ALL") where.voucherId = voucherId;
    if (operator && operator !== "ALL") {
      where.voucher = { operator };
    }

    const movements = await prisma.voucherMovement.findMany({
      where,
      include: {
        voucher: {
          select: {
            id: true,
            operator: true,
            nominal: true,
            costPrice: true,
            sellingPrice: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    const isOwner = session.role === "OWNER";
    const sanitizedMovements = isOwner
      ? movements
      : movements.map((m) => ({
          ...m,
          voucher: m.voucher ? { ...m.voucher, costPrice: 0 } : m.voucher,
        }));

    return NextResponse.json({ movements: sanitizedMovements });
  } catch (error) {
    console.error("GET Voucher Movements Error:", error);
    return NextResponse.json({ error: "Gagal mengambil log mutasi voucher" }, { status: 500 });
  }
}
