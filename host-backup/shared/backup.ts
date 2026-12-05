import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const snapshotId = z.string().regex(/^\d{8}T\d{9}Z-[a-f0-9]{8}$/);
const snapshot = z.object({
  id: snapshotId,
  createdAt: z.string(),
  projects: z.number(),
  nativeSessions: z.number(),
  missing: z.array(z.string()),
});

export const backupStatus = defineRpc({
  name: "backup.status",
  input: z.object({}),
  output: z.object({
    directory: z.string(),
    snapshots: z.array(snapshot),
    backingUp: z.boolean(),
    backupError: z.string().nullable(),
    restore: z
      .object({ phase: z.enum(["waiting", "restoring", "done", "failed"]), message: z.string() })
      .nullable(),
  }),
});

export const createBackup = defineRpc({
  name: "backup.create",
  input: z.object({}),
  output: z.object({}),
});

export const prepareRestore = defineRpc({
  name: "backup.restore",
  input: z.object({ id: snapshotId }),
  output: z.object({}),
});
