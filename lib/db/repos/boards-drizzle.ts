/**
 * Boards repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/boards.ts: Excalidraw whiteboards per
 * tenant; the list path never selects scene_json. The libsql functions stay
 * the live path — nothing here is called by production code yet
 * (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, desc, eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { boards } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { Board, BoardScene } from "@/lib/domain";
import type { BoardWithScene } from "./boards";

function toBoard(row: Pick<typeof boards.$inferSelect, "id" | "name" | "createdAt" | "updatedAt">): Board {
  return normalizeRowTimestamps({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function parseScene(raw: string): BoardScene {
  if (!raw) return { elements: [] };
  try {
    const parsed = JSON.parse(raw) as BoardScene;
    return {
      elements: Array.isArray(parsed.elements) ? parsed.elements : [],
      appState: parsed.appState,
      files: parsed.files,
    };
  } catch {
    return { elements: [] };
  }
}

export async function listBoardsDrizzle(userId: string): Promise<Board[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      id: boards.id,
      name: boards.name,
      createdAt: boards.createdAt,
      updatedAt: boards.updatedAt,
    })
    .from(boards)
    .where(eq(boards.userId, userId))
    .orderBy(desc(boards.updatedAt), desc(boards.id));
  return rows.map(toBoard);
}

export async function getBoardDrizzle(userId: string, id: string): Promise<Board | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(boards)
    .where(and(eq(boards.userId, userId), eq(boards.id, id)));
  return rows[0] ? toBoard(rows[0]) : undefined;
}

/** Board including its full scene — used only by the editor page. */
export async function getBoardWithSceneDrizzle(
  userId: string,
  id: string,
): Promise<BoardWithScene | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(boards)
    .where(and(eq(boards.userId, userId), eq(boards.id, id)));
  const row = rows[0];
  if (!row) return undefined;
  return { ...toBoard(row), scene: parseScene(row.sceneJson) };
}

export async function insertBoardDrizzle(userId: string, name: string): Promise<Board> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.insert(boards).values({ id, userId, name, sceneJson: "{}", createdAt: now, updatedAt: now });
  const board = await getBoardDrizzle(userId, id);
  if (!board) throw new Error(`Board ${id} could not be read after insert.`);
  return board;
}

export async function renameBoardDrizzle(
  userId: string,
  id: string,
  name: string,
): Promise<Board | undefined> {
  const db = getDrizzleDb();
  await db
    .update(boards)
    .set({ name, updatedAt: new Date().toISOString() })
    .where(and(eq(boards.userId, userId), eq(boards.id, id)));
  return getBoardDrizzle(userId, id);
}

export async function updateBoardSceneDrizzle(
  userId: string,
  id: string,
  scene: BoardScene,
): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: boards.id })
    .from(boards)
    .where(and(eq(boards.userId, userId), eq(boards.id, id)));
  if (existing.length === 0) return false;
  await db
    .update(boards)
    .set({ sceneJson: JSON.stringify(scene), updatedAt: new Date().toISOString() })
    .where(and(eq(boards.userId, userId), eq(boards.id, id)));
  return true;
}

export async function deleteBoardDrizzle(userId: string, id: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: boards.id })
    .from(boards)
    .where(and(eq(boards.userId, userId), eq(boards.id, id)));
  if (existing.length === 0) return false;
  await db.delete(boards).where(and(eq(boards.userId, userId), eq(boards.id, id)));
  return true;
}
