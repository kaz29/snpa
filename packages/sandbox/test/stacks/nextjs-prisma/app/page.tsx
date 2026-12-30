import { prisma } from "../lib/prisma";

export const dynamic = "force-dynamic";

export default async function Page() {
  const notes = await prisma.note.findMany({ orderBy: { id: "asc" } });
  return (
    <ul>
      {notes.map((n) => (
        <li key={n.id}>{n.body}</li>
      ))}
    </ul>
  );
}
