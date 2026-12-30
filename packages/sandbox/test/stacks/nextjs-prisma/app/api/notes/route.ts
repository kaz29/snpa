import { prisma } from "../../../lib/prisma";

export async function POST(request: Request) {
  const { body } = (await request.json()) as { body: string };
  return Response.json(await prisma.note.create({ data: { body } }), { status: 201 });
}
