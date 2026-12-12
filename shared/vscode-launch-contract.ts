import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const VscodeLaunchStatusSchema = z.enum([
  "already_running",
  "started",
  "requested",
  "unsupported",
  "failed",
]);
export type VscodeLaunchStatus = z.infer<typeof VscodeLaunchStatusSchema>;

// Starts VS Code on the daemon's own PC; it takes no arguments, so a client can never choose what runs.
export const launchVscodeRpc = defineRpc({
  name: "vsc.vscode.launch",
  input: z.object({}),
  output: z.object({
    status: VscodeLaunchStatusSchema,
    method: z.enum(["keepalive", "task", "exe"]).nullable(),
    message: z.string(),
  }),
});
