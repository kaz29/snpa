import { Body, Controller, Get, Injectable, Module, Post } from "@nestjs/common";
import { PrismaService } from "./prisma.service";

@Injectable()
export class NotesService {
  constructor(private readonly prisma: PrismaService) {}

  add(body: string) {
    return this.prisma.note.create({ data: { body } });
  }

  async list() {
    return (await this.prisma.note.findMany({ orderBy: { id: "asc" } })).map((n) => n.body);
  }
}

@Controller("notes")
export class NotesController {
  constructor(private readonly notes: NotesService) {}

  @Post()
  add(@Body("body") body: string) {
    return this.notes.add(body);
  }

  @Get()
  list() {
    return this.notes.list();
  }
}

@Module({ controllers: [NotesController], providers: [PrismaService, NotesService] })
export class NotesModule {}
