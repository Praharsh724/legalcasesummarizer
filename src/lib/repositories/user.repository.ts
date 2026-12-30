import type { PrismaClient } from "@prisma/client";
import type {
  UpsertUserBySupabaseAuthIdInput,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";

export class PrismaUserRepository implements UserRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async findById(id: string): Promise<UserRecord | null> {
    return this.prisma.user.findUnique({ where: { id } });
  }

  async findBySupabaseAuthId(supabaseAuthId: string): Promise<UserRecord | null> {
    return this.prisma.user.findUnique({ where: { supabaseAuthId } });
  }

  async upsertBySupabaseAuthId(
    input: UpsertUserBySupabaseAuthIdInput
  ): Promise<UserRecord> {
    return this.prisma.user.upsert({
      where: { supabaseAuthId: input.supabaseAuthId },
      create: {
        id: input.supabaseAuthId,
        supabaseAuthId: input.supabaseAuthId,
        email: input.email,
        displayName: input.displayName ?? null,
      },
      update: {
        email: input.email,
        ...(input.displayName !== undefined
          ? { displayName: input.displayName }
          : {}),
      },
    });
  }
}
