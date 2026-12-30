import { describe, expect, it, vi, afterEach } from "vitest";
import {
  getDatabaseUrl,
  getGroqApiKey,
  getSupabaseAuthConfig,
  isSupabaseAuthConfigured,
} from "@/lib/env";
import { resolveOrCreateUserBySupabaseId } from "@/lib/auth/identity";
import {
  checkPgvectorAvailability,
  searchSimilarDocumentChunks,
} from "@/lib/db/vector";
import type {
  UpsertUserBySupabaseAuthIdInput,
  UserRecord,
  UserRepository,
} from "@/lib/repositories/types";

class InMemoryUserRepository implements UserRepository {
  public users = new Map<string, UserRecord>();

  async findById(id: string): Promise<UserRecord | null> {
    return Array.from(this.users.values()).find((u) => u.id === id) ?? null;
  }

  async findBySupabaseAuthId(supabaseAuthId: string): Promise<UserRecord | null> {
    return this.users.get(supabaseAuthId) ?? null;
  }

  async upsertBySupabaseAuthId(
    input: UpsertUserBySupabaseAuthIdInput
  ): Promise<UserRecord> {
    const existing = this.users.get(input.supabaseAuthId);
    const now = new Date();
    if (existing) {
      const updated: UserRecord = {
        ...existing,
        email: input.email,
        displayName:
          input.displayName !== undefined
            ? input.displayName
            : existing.displayName,
        updatedAt: now,
      };
      this.users.set(input.supabaseAuthId, updated);
      return updated;
    }

    const created: UserRecord = {
      id: input.supabaseAuthId,
      supabaseAuthId: input.supabaseAuthId,
      firebaseUid: null,
      email: input.email,
      displayName: input.displayName ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(input.supabaseAuthId, created);
    return created;
  }
}

describe("Phase 2.5: Environment Configuration Validation", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("throws a clear error when DATABASE_URL is missing", () => {
    delete process.env.DATABASE_URL;
    expect(() => getDatabaseUrl()).toThrow(/DATABASE_URL/);
  });

  it("returns DATABASE_URL when configured", () => {
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5432/db";
    expect(getDatabaseUrl()).toBe("postgresql://user:pass@localhost:5432/db");
  });

  it("throws a clear error when GROQ_API_KEY is missing", () => {
    delete process.env.GROQ_API_KEY;
    expect(() => getGroqApiKey()).toThrow(/GROQ_API_KEY/);
  });

  it("validates required NEXT_PUBLIC_SUPABASE_* variables", () => {
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    expect(isSupabaseAuthConfigured()).toBe(false);
    expect(() => getSupabaseAuthConfig()).toThrow(/NEXT_PUBLIC_SUPABASE_ANON_KEY/);
  });
});

describe("Phase 2.5: Supabase Auth Identity Mapping", () => {
  it("creates and reuses PostgreSQL user records by Supabase Auth UUID", async () => {
    const userRepo = new InMemoryUserRepository();

    const first = await resolveOrCreateUserBySupabaseId(
      {
        id: "11111111-1111-1111-1111-111111111111",
        email: "counsel@example.com",
        displayName: "Counsel",
      },
      userRepo
    );
    expect(first.id).toBe("11111111-1111-1111-1111-111111111111");
    expect(first.supabaseAuthId).toBe("11111111-1111-1111-1111-111111111111");
    expect(first.email).toBe("counsel@example.com");

    const second = await resolveOrCreateUserBySupabaseId(
      {
        id: "11111111-1111-1111-1111-111111111111",
        email: "counsel@example.com",
      },
      userRepo
    );
    expect(second.id).toBe(first.id);
    expect(userRepo.users.size).toBe(1);
  });

  it("rejects empty Supabase Auth ID", async () => {
    const userRepo = new InMemoryUserRepository();
    await expect(
      resolveOrCreateUserBySupabaseId({ id: "" }, userRepo)
    ).rejects.toThrow(/Supabase Auth user ID is required/);
  });
});

describe("Phase 2.5: pgvector Availability & Parameterized Query Guard", () => {
  it("detects pgvector availability and installed version", async () => {
    const mockPrisma = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ name: "vector", default_version: "0.8.2" }])
        .mockResolvedValueOnce([{ extname: "vector", extversion: "0.8.2" }]),
    };

    const status = await checkPgvectorAvailability(mockPrisma);
    expect(status).toEqual({
      available: true,
      installed: true,
      availableVersion: "0.8.2",
      installedVersion: "0.8.2",
    });
  });

  it("rejects empty embedding vectors before querying", async () => {
    const mockPrisma = { $queryRaw: vi.fn() };
    await expect(
      searchSimilarDocumentChunks(mockPrisma, {
        userId: "00000000-0000-0000-0000-000000000000",
        queryEmbedding: [],
      })
    ).rejects.toThrow(/must not be empty/);
  });
});
