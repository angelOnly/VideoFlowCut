import { projectCommandResult } from "../command-receipt.js";
import { toolErrorResult } from "../tool-error.js";

export const asFullText = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

export const asText = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(projectCommandResult(value), null, 2) }] });

export const asError = toolErrorResult;
